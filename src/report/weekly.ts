/**
 * The Monday report, as data. Every number in it comes from the same engine the
 * MCP tools use, and every number gets a fact id, so the written summary (by a
 * template, or by Claude) can be checked claim by claim.
 */
import type { Driver, ExplainAnswer, MetricInfo, Mover, Window } from '../metrics/engine.js';
import type { MetricsEngine } from '../metrics/engine.js';
import { formatChange, formatPct, formatValue } from '../metrics/format.js';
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
  facts: Fact[];
  summary: Summary;
  appendix: { label: string; sql: string; params: Params }[];
}

/** "Net sales" -> "net sales", but "ROAS ..." keeps its capitals. */
export const lowerFirst = (label: string) => (/^[A-Z][a-z]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label);
/** A driver worth naming carries at least half of the move. */
const meaningful = (d: Driver | null | undefined) => (d && d.share !== null && d.share >= 0.5 ? d : null);

export async function buildWeeklyReport(engine: MetricsEngine, opts: { week?: string } = {}): Promise<WeeklyReport> {
  const period = opts.week ?? 'last_week';
  const resolved = engine.resolve(period);
  if (resolved.unit !== 'week' || resolved.toDate) {
    throw new Error(`The Monday report covers one complete ISO week (e.g. 2026-W47 or last_week), not '${period}'.`);
  }
  const cfg = engine.defs.report;
  const facts: Fact[] = [];
  const fact = (text: string) => {
    const id = `F${facts.length + 1}`;
    facts.push({ id, text });
    return id;
  };
  const appendix: WeeklyReport['appendix'] = [];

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
    const vsMedian = f === 'percent' ? formatChange(m.value, b.median, 'percent') : formatPct(b.change);
    const x: ExplainAnswer = await engine.explain({ name: m.metric.name, period, filters: { store: m.segment } });
    appendix.push({ label: `${m.metric.label}, ${m.segment}`, sql: x.sql[0]!, params: x.params });
    const driver = meaningful(x.drivers[0]);
    const focus = x.parts?.focus;
    const partDriver = meaningful(focus?.driver);
    const partLabel = focus ? x.parts![focus.part].label : null;
    const name = (d: Driver) => `${d.dimension.replaceAll('_', ' ')} ${d.segment}`;
    const driverText = driver ? ` Largest driver: ${name(driver)} (${Math.round(driver.share! * 100)}% of the change from ${movers.compare?.label}).` : '';
    const partText = partDriver && partLabel ? ` ${partLabel} moved mostly through ${name(partDriver)} (${Math.round(partDriver.share! * 100)}%).` : '';
    const id = fact(
      `${m.segment}, ${lowerFirst(m.metric.label)}: ${formatValue(m.value, f)} in ${movers.period.label} against a median of ` +
        `${formatValue(b.median, f)} over the previous ${b.n} weeks (${vsMedian}; robust z ${b.z.toFixed(1)}; ` +
        `${m.verdict === 'neutral' ? 'neither good nor bad by itself' : `${m.verdict} news`}).${driverText}${partText}`,
    );
    flags.push({
      fact: id,
      store: m.segment,
      metric: m.metric,
      value: m.value!,
      median: b.median,
      z: b.z,
      vsMedian,
      verdict: m.verdict,
      series: [...m.history, m.value],
      why: { summary: x.summary, driver, partDriver, partLabel },
    });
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
    facts,
    summary: templateSummary(flags, receivables, week!, stores.length),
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

/** The summary when no model is involved: one line per store with flags, built from the facts. */
export function templateSummary(flags: Flag[], ar: Receivables | null, week: Window, storeCount: number): Summary {
  const byStore = new Map<string, Flag[]>();
  for (const f of flags) byStore.set(f.store, [...(byStore.get(f.store) ?? []), f]);
  const points: Summary['points'] = [];
  for (const [store, list] of byStore) {
    const parts = list.map((f) => `${lowerFirst(f.metric.label)} ${formatValue(f.value, f.metric.format)} (usually ${formatValue(f.median, f.metric.format)})`);
    const d = list.map((f) => f.why.driver ?? f.why.partDriver).find(Boolean);
    const driver = d ? ` Driver: ${d.dimension.replaceAll('_', ' ')} ${d.segment}.` : '';
    points.push({ text: `${store}: ${parts.join(', ')}.${driver}`, facts: list.map((f) => f.fact) });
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
