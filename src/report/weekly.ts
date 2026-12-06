/**
 * The Monday report, as data. Every number in it comes from the same engine the
 * MCP tools use, and every number gets a fact id, so the written summary (by a
 * template, or by Claude) can be checked claim by claim.
 */
import type { Driver, ExplainAnswer, MetricInfo, Mover, Window } from '../metrics/engine.js';
import { UserError, type MetricsEngine } from '../metrics/engine.js';
import { addDays } from '../dates.js';
import { meaningful } from '../metrics/explain.js';
import { formatChange, formatPct, formatValue, lowerFirst } from '../metrics/format.js';
import type { Params } from '../warehouse/db.js';

export interface Fact {
  id: string;
  text: string;
}

export interface Flag {
  fact: string;
  store: string;
  metric: MetricInfo;
  value: number;
  median: number;
  z: number;
  /** Move from the median, already formatted: "+55.0%" or "+11.1 pts". */
  vsMedian: string;
  verdict: Mover['verdict'];
  /** Bad moves in the same store with the same cause (set when a "good" move is downgraded to neutral). */
  linkedTo: string[];
  /** Baseline weeks then this week, for the sparkline. */
  series: (number | null)[];
  why: { summary: string; driver: Driver | null; partDriver: Driver | null; partLabel: string | null };
}

export interface ScorecardRow {
  metric: MetricInfo;
  cells: { store: string; value: number | null; change: string; unusual: boolean; verdict: Mover['verdict'] }[];
}

export interface Receivables {
  asOf: string;
  total: number;
  overdue: number;
  buckets: { bucket: string; value: number }[];
  /** Customers with money 61+ days past due: everything they owe past due, and the oldest bucket. */
  late: { customer: string; overdue: number; oldest: string; oldestValue: number; fact: string }[];
  fact: string;
}

export interface Summary {
  headline: string;
  points: { text: string; facts: string[] }[];
}

export interface WeeklyReport {
  week: Window;
  /** The flag threshold from metrics.yml, for the report's own explanation. */
  minZ: number;
  compare: Window;
  baseline: Window[];
  stores: string[];
  totals: { metric: MetricInfo; value: number | null; compare_value: number | null; change: string; fact: string }[];
  flags: Flag[];
  scorecard: ScorecardRow[];
  receivables: Receivables | null;
  /** How far each source's data reaches. A source that stops before the week ends is `stale` and is said first. */
  data: { label: string; to: string; stale: boolean; fact: string | null }[];
  facts: Fact[];
  summary: Summary;
  appendix: { label: string; sql: string; params: Params }[];
}


export async function buildWeeklyReport(engine: MetricsEngine, opts: { week?: string } = {}): Promise<WeeklyReport> {
  const period = opts.week ?? 'last_week';
  await engine.refresh();
  const resolved = engine.resolve(period);
  if (resolved.unit !== 'week' || resolved.toDate) {
    throw new UserError(`The Monday report covers one complete ISO week (e.g. 2026-W47 or last_week), not '${period}'.`);
  }
  const cfg = engine.defs.report;
  const facts: Fact[] = [];
  const fact = (text: string) => {
    const id = `F${facts.length + 1}`;
    facts.push({ id, text });
    return id;
  };
  const appendix: WeeklyReport['appendix'] = [];

  // A missing ad export or a stuck sync is said up front, not found later in a short week.
  // A source is stale when its last row is more than two days before the week's last day.
  const lastDay = addDays(resolved.end, -1);
  const reach = new Map<string, string>();
  for (const [name, c] of Object.entries(engine.coverage)) {
    const label = engine.defs.sources[name]?.label ?? name;
    if (!reach.has(label) || c.to < reach.get(label)!) reach.set(label, c.to);
  }
  const data: WeeklyReport['data'] = [...reach].map(([label, to]) => {
    const stale = to < addDays(lastDay, -2);
    return { label, to, stale, fact: stale ? fact(`Data: ${label} ends ${to}, before ${resolved.label} ended on ${lastDay}, so this week's numbers from it are incomplete.`) : null };
  });

  // Business-wide totals.
  const totals: WeeklyReport['totals'] = [];
  let week: Window | null = null;
  let compare: Window | null = null;
  for (const name of cfg.metrics) {
    const a = await engine.metric({ name, period });
    week = a.period;
    compare = a.compare;
    const row = a.rows[0];
    const f = a.metric.format;
    const value = row?.value ?? null;
    const prev = row?.compare_value ?? null;
    const change = formatChange(value, prev, f);
    const id = fact(`All stores, ${lowerFirst(a.metric.label)}: ${formatValue(value, f)} in ${a.period.label}, ${formatValue(prev, f)} in ${a.compare!.label} (${change}).`);
    totals.push({ metric: a.metric, value, compare_value: prev, change, fact: id });
    appendix.push({ label: `${a.metric.label}, all stores`, sql: a.sql, params: a.params });
  }

  // Per store, scored against each store's own last 8 weeks.
  const movers = await engine.topMovers({ period, by: 'store', limit: 1000 });
  const stores = [...new Set(movers.movers.map((m) => m.segment))].sort();
  const scorecard: ScorecardRow[] = cfg.metrics.map((name) => {
    const info = engine.info(engine.requireMetric(name));
    return {
      metric: info,
      cells: stores.map((store) => {
        const m = movers.movers.find((x) => x.metric.name === name && x.segment === store);
        return {
          store,
          value: m?.value ?? null,
          change: m ? formatChange(m.value, m.compare_value, info.format) : '-',
          unusual: m?.unusual ?? false,
          verdict: m?.verdict ?? 'neutral',
        };
      }),
    };
  });

  const flags: Flag[] = [];
  for (const m of movers.movers.filter((x) => x.unusual && x.baseline && x.value !== null)) {
    const f = m.metric.format;
    const b = m.baseline!;
    const x: ExplainAnswer = await engine.explain({ name: m.metric.name, period, filters: { store: m.segment } });
    appendix.push({ label: `${m.metric.label}, ${m.segment}`, sql: x.sql[0]!, params: x.params });
    const focus = x.parts?.focus;
    flags.push({
      fact: '',
      store: m.segment,
      metric: m.metric,
      value: m.value!,
      median: b.median,
      z: b.z,
      vsMedian: f === 'percent' ? formatChange(m.value, b.median, 'percent') : formatPct(b.change),
      verdict: m.verdict,
      linkedTo: (m.linked_to ?? []).map((n) => lowerFirst(engine.requireMetric(n).label)),
      series: [...m.history, m.value],
      why: { summary: x.summary, driver: meaningful(x.drivers[0]), partDriver: meaningful(focus?.driver), partLabel: focus ? x.parts![focus.part].label : null },
    });
  }

  // Bad news first, then the rest, each by how unusual it is.
  flags.sort((a, b) => Number(b.verdict === 'bad') - Number(a.verdict === 'bad') || Math.abs(b.z) - Math.abs(a.z));

  for (const fl of flags) {
    const f = fl.metric.format;
    const name = (d: Driver) => `${d.dimension.replaceAll('_', ' ')} ${d.segment}`;
    const { driver, partDriver, partLabel } = fl.why;
    const driverText = driver ? ` Largest driver: ${name(driver)} (${Math.round(driver.share! * 100)}% of the change from ${movers.compare?.label}).` : '';
    const partText = partDriver && partLabel ? ` ${partLabel} moved mostly through ${name(partDriver)} (${Math.round(partDriver.share! * 100)}%).` : '';
    const verdict = fl.linkedTo.length
      ? `good by itself, but the same cause moved ${fl.linkedTo.join(' and ')} the wrong way`
      : fl.verdict === 'neutral' ? 'neither good nor bad by itself' : `${fl.verdict} news`;
    fl.fact = fact(
      `${fl.store}, ${lowerFirst(fl.metric.label)}: ${formatValue(fl.value, f)} in ${movers.period.label} against a median of ` +
        `${formatValue(fl.median, f)} over the previous ${fl.series.length - 1} weeks (${fl.vsMedian}; robust z ${fl.z.toFixed(1)}; ${verdict}).${driverText}${partText}`,
    );
  }

  const receivables = await buildReceivables(engine, period, fact, appendix);
  return {
    week: week!,
    minZ: cfg.min_z,
    compare: compare!,
    baseline: movers.baseline,
    stores,
    totals,
    flags,
    scorecard,
    receivables,
    data,
    facts,
    summary: templateSummary(flags, receivables, week!, stores.length, data),
    appendix,
  };
}

async function buildReceivables(
  engine: MetricsEngine,
  period: string,
  fact: (t: string) => string,
  appendix: WeeklyReport['appendix'],
): Promise<Receivables | null> {
  if (!engine.defs.metrics.ar_outstanding || !engine.defs.metrics.ar_overdue) return null;
  const aging = await engine.metric({ name: 'ar_outstanding', by: ['aging_bucket'], period, compare_to: 'none' });
  if (!aging.rows.length) return null;
  const overdue = await engine.metric({ name: 'ar_overdue', period, compare_to: 'none' });
  const byCustomer = await engine.metric({ name: 'ar_outstanding', by: ['customer', 'aging_bucket'], period, compare_to: 'none' });
  appendix.push({ label: 'Accounts receivable aging', sql: aging.sql, params: aging.params });

  const buckets = aging.rows.map((r) => ({ bucket: String(r.aging_bucket), value: r.value ?? 0 })).sort((a, b) => a.bucket.localeCompare(b.bucket));
  const total = buckets.reduce((s, b) => s + b.value, 0);
  const overdueTotal = overdue.rows[0]?.value ?? 0;
  const id = fact(`Accounts receivable as of ${aging.period.end}: ${formatValue(total, 'currency')} open, ${formatValue(overdueTotal, 'currency')} of it past due.`);
  const overdueBy = await engine.metric({ name: 'ar_overdue', by: ['customer'], period, compare_to: 'none' });
  const oldest = new Map<string, { bucket: string; value: number }>();
  for (const r of byCustomer.rows) {
    const bucket = String(r.aging_bucket);
    const prev = oldest.get(String(r.customer));
    if (/^(61|90)/.test(bucket) && (!prev || bucket > prev.bucket)) oldest.set(String(r.customer), { bucket, value: r.value ?? 0 });
  }
  const late = [...oldest.entries()]
    .map(([customer, o]) => {
      const overdueAmount = overdueBy.rows.find((r) => r.customer === customer)?.value ?? o.value;
      return {
        customer,
        overdue: overdueAmount,
        oldest: o.bucket,
        oldestValue: o.value,
        fact: fact(`${customer} owes ${formatValue(overdueAmount, 'currency')} past due; the oldest ${formatValue(o.value, 'currency')} is ${o.bucket} past due.`),
      };
    })
    .sort((x, y) => y.overdue - x.overdue);
  return { asOf: aging.period.end, total, overdue: overdueTotal, buckets, late, fact: id };
}

/** The segments that explain a flag: its own largest driver and, for ratios, its part's driver. */
const causes = (f: Flag) => [f.why.driver, f.why.partDriver].filter((d): d is Driver => d !== null).map((d) => `${d.dimension}\u0000${d.segment}`);

/** A cause every one of these flags shares, if there is one. */
function sharedCause(list: Flag[]): Driver | null {
  const [first, ...rest] = list;
  for (const key of causes(first!)) {
    if (rest.every((f) => causes(f).includes(key))) {
      return [first!.why.driver, first!.why.partDriver].find((d) => d && `${d.dimension}\u0000${d.segment}` === key)!;
    }
  }
  return null;
}

/**
 * The summary when no model is involved: one line per store, stores with bad news
 * first, and one cause named when the facts give one.
 */
export function templateSummary(flags: Flag[], ar: Receivables | null, week: Window, storeCount: number, data: WeeklyReport['data'] = []): Summary {
  const byStore = new Map<string, Flag[]>();
  for (const f of flags) byStore.set(f.store, [...(byStore.get(f.store) ?? []), f]);
  const worst = (list: Flag[]) => Math.max(0, ...list.filter((f) => f.verdict === 'bad').map((f) => Math.abs(f.z)));
  const stores = [...byStore.entries()].sort((a, b) => worst(b[1]) - worst(a[1]));

  const points: Summary['points'] = data
    .filter((d) => d.stale)
    .map((d) => ({ text: `${d.label} stops on ${d.to}, so this week's numbers from it are incomplete. Check that sync or import first.`, facts: [d.fact!] }));
  for (const [store, list] of stores) {
    const v = (f: Flag, to = false) => `${lowerFirst(f.metric.label)} ${to ? 'to ' : ''}${formatValue(f.value, f.metric.format)} (usually ${formatValue(f.median, f.metric.format)})`;
    const bad = list.filter((f) => f.verdict === 'bad');
    const rest = list.filter((f) => f.verdict !== 'bad');
    const cause = sharedCause(list);
    let text: string;
    if (cause) {
      const who = `${cause.dimension.replaceAll('_', ' ')} ${cause.segment}`;
      const drove = rest.length ? `drove ${joinList(rest.map((f) => v(f)))}` : '';
      const took = bad.length ? `took ${joinList(bad.map((f) => v(f, true)))}` : '';
      text = `${store}: ${who} ${[drove, took].filter(Boolean).join(', but ')}.`;
    } else {
      const d = list.map((f) => f.why.driver ?? f.why.partDriver).find(Boolean);
      text = `${store}: ${joinList([...bad, ...rest].map((f) => v(f)))}.${d ? ` Largest driver: ${d.dimension.replaceAll('_', ' ')} ${d.segment}.` : ''}`;
    }
    points.push({ text, facts: [...bad, ...rest].map((f) => f.fact) });
  }
  if (ar?.late.length) {
    const l = ar.late[0]!;
    points.push({ text: `Receivables: ${l.customer} owes ${formatValue(l.overdue, 'currency')} past due, the oldest ${l.oldest} late.`, facts: [l.fact] });
  }
  const headline = flags.length
    ? `${flags.length} unusual move${flags.length === 1 ? '' : 's'} across ${byStore.size} of ${storeCount} stores in ${week.label}`
    : `A quiet week: nothing unusual across ${storeCount} stores in ${week.label}`;
  return { headline, points };
}

const joinList = (xs: string[]) => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
