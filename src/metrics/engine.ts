/**
 * The four questions the MCP server answers: what metrics exist, what a metric
 * was, what moved, and why it moved. Each answer carries the SQL that produced it.
 */
import { addDays, addMonths, daysBetween, isoWeekday } from '../dates.js';
import { Warehouse, type Params, type ResultRow } from '../warehouse/db.js';
import { isUnusual, scoreAgainstBaseline, type BaselineScore } from './baseline.js';
import { compile, MAX_ROWS, type Grain } from './compile.js';
import { loadDefinitions, type Definitions, type Format, type MetricDef } from './definitions.js';
import { closest, formatChange, formatValue } from './format.js';
import { decomposeRatio, decomposeSum, type Contribution } from './decompose.js';
import { comparePeriod, month, PeriodError, PERIOD_HELP, resolvePeriod, week, type CompareTo, type Period } from './periods.js';

/** A problem the caller can fix (unknown metric, bad period). The MCP server returns these as tool errors. */
export class UserError extends Error {}

export interface MetricQuery {
  name: string;
  by?: string[];
  period?: string;
  compare_to?: CompareTo;
  grain?: Grain | null;
  filters?: Record<string, string>;
}

export interface Window {
  label: string;
  start: string;
  /** Inclusive. */
  end: string;
}

export interface MetricInfo {
  name: string;
  label: string;
  description: string;
  format: Format;
  good: 'up' | 'down' | 'neutral';
}

export type MetricRow = ResultRow & {
  value: number | null;
  compare_value?: number | null;
  change?: number | null;
  change_pct?: number | null;
  numerator?: number | null;
  denominator?: number | null;
};

export interface MetricAnswer {
  metric: MetricInfo;
  /** Ratios: what the numerator and denominator columns are. */
  parts?: { numerator: MetricInfo; denominator: MetricInfo };
  period: Window;
  compare: Window | null;
  by: string[];
  grain: Grain | null;
  filters: Record<string, string>;
  rows: MetricRow[];
  truncated: boolean;
  sql: string;
  params: Params;
  notes: string[];
}

export interface Mover {
  metric: MetricInfo;
  dimension: string | null;
  segment: string;
  value: number | null;
  compare_value: number | null;
  change: number | null;
  change_pct: number | null;
  baseline: BaselineScore | null;
  /** The baseline values, oldest first (one per baseline period). */
  history: (number | null)[];
  unusual: boolean;
  /** Whether the move is good news, given the metric's `good` direction. */
  verdict: 'good' | 'bad' | 'neutral';
}

export interface MoversAnswer {
  period: Window;
  compare: Window | null;
  by: string | null;
  baseline: Window[];
  movers: Mover[];
  sql: string[];
  notes: string[];
}

export type Driver = Contribution;

type Part = MetricInfo & { value: number | null; compare_value: number | null };

export interface ExplainAnswer {
  metric: MetricInfo;
  period: Window;
  compare: Window;
  filters: Record<string, string>;
  total: MetricRow;
  /** Ratios: how the numerator and denominator moved, and what drove the one that moved more. */
  parts?: { numerator: Part; denominator: Part; focus: { part: 'numerator' | 'denominator'; driver: Driver | null } };
  drivers: Driver[];
  by_dimension: Record<string, Driver[]>;
  summary: string;
  sql: string[];
  /** Parameters shared by every statement in `sql`. */
  params: Params;
  notes: string[];
}

const alignedTo = (grain: Grain, p: Period) =>
  grain === 'day' ||
  (grain === 'week' ? isoWeekday(p.start) === 1 && isoWeekday(p.end) === 1 : p.start.endsWith('-01') && p.end.endsWith('-01'));
const toWindow = (p: Period): Window => ({ label: p.label, start: p.start, end: addDays(p.end, -1) });
/** Six decimals: exact for money, plenty for rates, and no 0.30000000000000004 in answers. */
const round = (x: number) => Math.round(x * 1e6) / 1e6;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class MetricsEngine {
  private constructor(
    readonly defs: Definitions,
    private readonly db: Warehouse,
    readonly asOf: string,
    readonly coverage: Record<string, { from: string; to: string }>,
  ) {}

  static async open(opts: { warehouse: string; metrics: string; asOf?: string }): Promise<MetricsEngine> {
    const defs = loadDefinitions(opts.metrics);
    const db = await Warehouse.open(opts.warehouse);
    const coverage: Record<string, { from: string; to: string }> = {};
    for (const src of Object.values(defs.sources)) {
      if (src.snapshot) continue;
      const [r] = await db.query(
        `SELECT min(${src.time})::VARCHAR AS f, max(${src.time})::VARCHAR AS t FROM ${src.from}${src.where ? ` WHERE ${src.where}` : ''}`,
      );
      if (r?.f && r.t) coverage[src.name] = { from: String(r.f), to: String(r.t) };
    }
    const latest = Object.values(coverage).map((c) => c.to).sort().at(-1);
    const asOf = opts.asOf ?? latest;
    if (!asOf) {
      db.close();
      throw new Error(`The warehouse at ${opts.warehouse} has no rows yet. Run a sync or \`shop-metrics build --sample\`.`);
    }
    return new MetricsEngine(defs, db, asOf, coverage);
  }

  close(): void {
    this.db.close();
  }

  info(m: MetricDef): MetricInfo {
    return { name: m.name, label: m.label, description: m.description, format: m.format, good: m.good };
  }

  listMetrics() {
    return {
      as_of: this.asOf,
      coverage: this.coverage,
      periods: PERIOD_HELP,
      metrics: Object.values(this.defs.metrics).map((m) => ({
        ...this.info(m),
        kind: m.kind,
        dimensions: m.dimensions,
        ...(m.kind === 'ratio' ? { formula: `${m.numerator} / ${m.denominator}` } : {}),
        ...(m.kind === 'formula' ? { formula: m.expr.replace(/[{}]/g, '') } : {}),
      })),
    };
  }

  requireMetric(name: string): MetricDef {
    const m = this.defs.metrics[name];
    if (m) return m;
    const hint = closest(name, Object.keys(this.defs.metrics));
    throw new UserError(
      `Unknown metric '${name}'.${hint.length ? ` Did you mean ${hint.map((h) => `'${h}'`).join(' or ')}?` : ''} ` +
        `Call list_metrics for all ${Object.keys(this.defs.metrics).length}.`,
    );
  }

  private requireDimension(m: MetricDef, d: string): void {
    if (m.dimensions.includes(d)) return;
    const others = Object.values(this.defs.metrics).filter((x) => x.dimensions.includes(d)).map((x) => x.name);
    throw new UserError(
      `'${d}' isn't a dimension of ${m.name}. ${m.label} can be split by: ${m.dimensions.join(', ') || '(nothing; totals only)'}.` +
        (others.length ? ` Metrics that can be split by ${d}: ${others.join(', ')}.` : ''),
    );
  }

  resolve(expr: string): Period {
    try {
      return resolvePeriod(expr, this.asOf);
    } catch (err) {
      if (err instanceof PeriodError) throw new UserError(err.message);
      throw err;
    }
  }

  async metric(q: MetricQuery): Promise<MetricAnswer> {
    const m = this.requireMetric(q.name);
    const by = q.by ?? [];
    const filters = q.filters ?? {};
    if (by.length > 2) throw new UserError('Split by at most two dimensions at a time.');
    if (new Set(by).size !== by.length) throw new UserError('Each dimension can appear in `by` only once.');
    for (const d of [...by, ...Object.keys(filters)]) this.requireDimension(m, d);
    const isSnapshot = m.kind === 'snapshot';
    const grain = q.grain ?? null;
    if (grain && isSnapshot) throw new UserError(`${m.name} is a balance on a date, not a total over time; ask for one period at a time.`);
    if (grain && q.compare_to && q.compare_to !== 'none')
      throw new UserError('A time series (grain) has no compare_to. Drop grain, or set compare_to to "none".');

    const period = this.resolve(q.period ?? 'last_week');
    const compare = comparePeriod(period, grain ? 'none' : (q.compare_to ?? 'previous_period'));
    const compiled = compile(this.defs, { metric: m.name, by, period, compare, grain, filters });
    const raw = await this.db.query(compiled.sql, compiled.params);
    // A total over no rows comes back as one row of nulls; that is "no data", not a value.
    const rows: MetricRow[] = raw.filter((r) => r.value !== null || (r.compare_value ?? null) !== null).map((r) => {
      const row = r as MetricRow;
      for (const [k, v] of Object.entries(row)) if (typeof v === 'number') row[k] = round(v);
      if (compare) {
        const [v, c] = [num(row.value), num(row.compare_value)];
        row.change = v !== null && c !== null ? round(v - c) : null;
        row.change_pct = v !== null && c !== null && c !== 0 ? round((v - c) / Math.abs(c)) : null;
      }
      return row;
    });

    if (rows.length === 0 && Object.keys(filters).length) await this.checkFilterValues(m, filters);
    return {
      metric: this.info(m),
      ...(m.kind === 'ratio'
        ? { parts: { numerator: this.info(this.requireMetric(m.numerator)), denominator: this.info(this.requireMetric(m.denominator)) } }
        : {}),
      period: toWindow(period),
      compare: compare ? toWindow(compare) : null,
      by,
      grain,
      filters,
      rows,
      truncated: raw.length >= MAX_ROWS,
      sql: compiled.sql,
      params: compiled.params,
      notes: [
        ...this.coverageNotes(m, [period, ...(compare ? [compare] : [])]),
        ...(grain && !alignedTo(grain, period) ? [`The first and/or last ${grain} only partly overlaps ${period.label}, so those buckets are partial.`] : []),
        ...(rows.length ? [] : ['No rows matched: nothing was recorded for this period and filter.']),
      ],
    };
  }

  /** An empty answer because of a typo would read as "zero sales", so name the values that do exist. */
  private async checkFilterValues(m: MetricDef, filters: Record<string, string>): Promise<void> {
    for (const [d, v] of Object.entries(filters)) {
      const values = await this.dimensionValues(m, d);
      if (!values.includes(v)) {
        const hint = values.filter((x) => x.toLowerCase().includes(v.toLowerCase()) || v.toLowerCase().includes(x.toLowerCase()));
        throw new UserError(
          `No ${d} called '${v}'.${hint.length ? ` Did you mean '${hint[0]}'?` : ''} ` +
            `Values: ${values.slice(0, 30).join(', ')}${values.length > 30 ? `, and ${values.length - 30} more` : ''}.`,
        );
      }
    }
  }

  async dimensionValues(m: MetricDef, d: string): Promise<string[]> {
    const src = this.defs.sources[(this.defs.metrics[m.leaves[0]!] as { source: string }).source]!;
    const from = src.snapshot ? `(${src.snapshot}) AS s` : src.from;
    const rows = await this.db.query(
      `SELECT DISTINCT ${src.dimensions[d]!.trim()} AS v FROM ${from} ORDER BY 1 LIMIT 500`,
      src.snapshot ? { as_of: this.asOf } : {},
    );
    return rows.map((r) => String(r.v));
  }

  private coverageNotes(m: MetricDef, periods: Period[]): string[] {
    const notes: string[] = [];
    for (const leaf of m.leaves) {
      const srcName = (this.defs.metrics[leaf] as { source: string }).source;
      const cov = this.coverage[srcName];
      if (!cov) continue;
      for (const p of periods) {
        const last = addDays(p.end, -1);
        if (p.start < cov.from || last > cov.to) {
          notes.push(`${srcName} data covers ${cov.from} to ${cov.to}; ${p.label} (${p.start} to ${last}) is only partly inside it, so its values are partial.`);
        }
      }
    }
    return [...new Set(notes)];
  }

  /**
   * A metric over the `n` periods before `period`, per segment. Weeks and months
   * come from one bucketed query; other periods step back by their own length
   * (single days step back a week, so Mondays compare with Mondays).
   */
  async history(name: string, by: string[], period: Period, n: number, filters: Record<string, string> = {}) {
    const m = this.requireMetric(name);
    const series = new Map<string, (number | null)[]>();
    const sql: string[] = [];
    const key = (r: ResultRow) => (by.length ? by.map((d) => String(r[d])).join(' / ') : 'All');
    const put = (k: string, i: number, v: number | null) => {
      if (!series.has(k)) series.set(k, Array(n).fill(null));
      series.get(k)![i] = v;
    };

    let windows: Period[];
    if ((period.unit === 'week' || period.unit === 'month') && !period.toDate && m.kind !== 'snapshot') {
      const grain = period.unit;
      windows = Array.from({ length: n }, (_, i) =>
        grain === 'week' ? week(addDays(period.start, -7 * (n - i))) : month(addMonths(period.start, -(n - i))),
      );
      const span: Period = { start: windows[0]!.start, end: period.start, label: 'history', unit: 'range', toDate: false };
      const c = compile(this.defs, { metric: name, by, period: span, compare: null, grain, filters });
      sql.push(c.sql);
      const index = new Map(windows.map((w, i) => [w.start, i]));
      for (const r of await this.db.query(c.sql, c.params)) {
        const i = index.get(String(r[grain]));
        if (i !== undefined) put(key(r), i, num(r.value));
      }
    } else {
      const step = period.unit === 'day' ? 7 : daysBetween(period.start, period.end);
      windows = Array.from({ length: n }, (_, i) => {
        const back = step * (n - i);
        return { ...period, start: addDays(period.start, -back), end: addDays(period.end, -back), label: `${addDays(period.start, -back)}..${addDays(period.end, -back - 1)}` };
      });
      for (const [i, w] of windows.entries()) {
        const c = compile(this.defs, { metric: name, by, period: w, compare: null, grain: null, filters });
        if (i === 0) sql.push(c.sql);
        for (const r of await this.db.query(c.sql, c.params)) put(key(r), i, num(r.value));
      }
    }
    return { windows: windows.map(toWindow), series, sql };
  }

  async topMovers(q: { period?: string; compare_to?: CompareTo; by?: string | null; metrics?: string[]; limit?: number }): Promise<MoversAnswer> {
    const period = this.resolve(q.period ?? 'last_week');
    const compareTo = q.compare_to ?? 'previous_period';
    const names = q.metrics?.length ? q.metrics : this.defs.report.metrics;
    const n = this.defs.report.baseline_weeks;
    const movers: Mover[] = [];
    const sql: string[] = [];
    const notes: string[] = [];
    let baseline: Window[] = [];

    for (const name of names) {
      const m = this.requireMetric(name);
      if (m.kind === 'snapshot') continue;
      const by = q.by && m.dimensions.includes(q.by) ? [q.by] : [];
      if (q.by && !by.length) {
        notes.push(`${name} can't be split by ${q.by}; shown as a total.`);
      }
      const answer = await this.metric({ name, by, period: q.period ?? 'last_week', compare_to: compareTo });
      const hist = await this.history(name, by, period, n);
      baseline = hist.windows;
      sql.push(answer.sql, ...hist.sql);
      for (const row of answer.rows) {
        const segment = by.length ? String(row[by[0]!]) : 'All';
        const value = num(row.value);
        const score = scoreAgainstBaseline(value, hist.series.get(segment) ?? [], m.format, this.defs.report);
        const delta = score ? score.z : (row.change ?? 0);
        movers.push({
          metric: this.info(m),
          dimension: by[0] ?? null,
          segment,
          value,
          compare_value: num(row.compare_value),
          change: num(row.change),
          change_pct: num(row.change_pct),
          baseline: score,
          history: hist.series.get(segment) ?? Array(n).fill(null),
          unusual: isUnusual(score, m.format, this.defs.report),
          verdict: m.good === 'neutral' || delta === 0 ? 'neutral' : (delta > 0) === (m.good === 'up') ? 'good' : 'bad',
        });
      }
    }
    const strength = (x: Mover) => (x.baseline ? Math.abs(x.baseline.z) : Math.abs(x.change_pct ?? 0));
    movers.sort((a, b) => Number(b.unusual) - Number(a.unusual) || strength(b) - strength(a));
    const compare = comparePeriod(period, compareTo);
    return {
      period: toWindow(period),
      compare: compare ? toWindow(compare) : null,
      by: q.by ?? null,
      baseline,
      movers: movers.slice(0, q.limit ?? 10),
      sql,
      notes: [...new Set(notes)],
    };
  }

  async explain(q: { name: string; period?: string; compare_to?: Exclude<CompareTo, 'none'>; filters?: Record<string, string> }): Promise<ExplainAnswer> {
    const m = this.requireMetric(q.name);
    const filters = q.filters ?? {};
    const base = { period: q.period ?? 'last_week', compare_to: q.compare_to ?? ('previous_period' as const), filters };
    const totalAnswer = await this.metric({ ...base, name: m.name });
    const total = totalAnswer.rows[0] ?? ({ value: null, compare_value: null, change: null, change_pct: null } as MetricRow);
    const sql = [totalAnswer.sql];
    const change = num(total.change) ?? 0;

    const notes = [...totalAnswer.notes];
    const contributions = async (metric: MetricDef, totalChange: number, compareTotal: number | null) => {
      const out: Record<string, Driver[]> = {};
      for (const d of metric.dimensions.filter((x) => !(x in filters))) {
        const a = await this.metric({ ...base, name: metric.name, by: [d] });
        sql.push(a.sql);
        const rows = a.rows.map((r) => ({
          segment: String(r[d]),
          value: num(r.value),
          compare_value: num(r.compare_value),
          numerator: num(r.numerator),
          denominator: num(r.denominator),
          compare_numerator: num(r.compare_numerator),
          compare_denominator: num(r.compare_denominator),
        }));
        if (metric.kind !== 'ratio') out[d] = decomposeSum(d, rows, totalChange);
        else if (compareTotal !== null) {
          const split = decomposeRatio(d, rows, totalChange, compareTotal);
          if (split) out[d] = split;
          else notes.push(`Not split by ${d}: a ${d} has a negative ${this.requireMetric(metric.denominator).label.toLowerCase()} in one period, so its weight in the ratio means nothing.`);
        }
      }
      return out;
    };
    // A driver moved the same way as the total and wasn't most of the business to begin
    // with ("orders with no discount code" carrying 94% of a change explains nothing).
    // The best driver is the segment whose contribution comes closest to the whole
    // change; among near-ties, the smaller (more specific) segment.
    const fit = (x: Driver) => Math.floor(Math.abs(x.share! - 1) / 0.15);
    const rank = (byDim: Record<string, Driver[]>) =>
      Object.values(byDim)
        .flatMap((list) => (list.length > 1 ? list.slice(0, 3) : []))
        .filter((x) => x.share !== null && x.share > 0 && x.weight <= 0.75)
        .sort((x, y) => fit(x) - fit(y) || x.weight - y.weight);

    const byDimension = await contributions(m, change, num(total.compare_value));
    const drivers = rank(byDimension);

    let parts: ExplainAnswer['parts'];
    if (m.kind === 'ratio') {
      const pn = this.requireMetric(m.numerator);
      const pd = this.requireMetric(m.denominator);
      const numerator = { ...this.info(pn), value: num(total.numerator), compare_value: num(total.compare_numerator) };
      const denominator = { ...this.info(pd), value: num(total.denominator), compare_value: num(total.compare_denominator) };
      const rel = (p: Part) => (p.value !== null && p.compare_value ? Math.abs(p.value / p.compare_value - 1) : 0);
      const which = rel(denominator) > rel(numerator) ? 'denominator' : 'numerator';
      const focus = which === 'numerator' ? { def: pn, part: numerator } : { def: pd, part: denominator };
      const partChange = (focus.part.value ?? 0) - (focus.part.compare_value ?? 0);
      const driver = rank(await contributions(focus.def, partChange, null))[0] ?? null;
      parts = { numerator, denominator, focus: { part: which, driver } };
    }

    return {
      metric: this.info(m),
      period: totalAnswer.period,
      compare: totalAnswer.compare!,
      filters,
      total,
      parts,
      drivers: drivers.slice(0, 6),
      by_dimension: Object.fromEntries(Object.entries(byDimension).map(([d, list]) => [d, list.slice(0, 5)])),
      summary: summarize(m, total, parts, drivers, filters),
      sql,
      params: totalAnswer.params,
      notes,
    };
  }
}

const lowerFirst = (label: string) => (/^[A-Z][a-z]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label);
const pct = (share: number) => `${Math.round(share * 100)}%`;

function summarize(m: MetricDef, total: MetricRow, parts: ExplainAnswer['parts'], drivers: Driver[], filters: Record<string, string>): string {
  const cur = num(total.value);
  const prev = num(total.compare_value);
  const scope = Object.values(filters).length ? ` at ${Object.values(filters).join(', ')}` : '';
  if (cur === null || prev === null) return `${m.label}${scope}: not enough data in one of the two periods to explain a change.`;
  const dir = cur > prev ? 'rose' : cur < prev ? 'fell' : 'was flat';
  const out = [`${m.label}${scope} ${dir}: ${formatValue(prev, m.format)} to ${formatValue(cur, m.format)} (${formatChange(cur, prev, m.format)}).`];
  if (parts) {
    const { numerator: n, denominator: d } = parts;
    out.push(`${n.label} ${formatChange(n.value, n.compare_value, n.format)}; ${d.label} ${formatChange(d.value, d.compare_value, d.format)}.`);
  }
  const top = drivers[0];
  if (top && top.share !== null && Math.abs(cur - prev) > 0) {
    let line = `Largest driver: ${top.dimension} = ${top.segment}, ${pct(top.share)} of the change`;
    if (top.rate_effect !== undefined && top.mix_effect !== undefined && top.contribution !== 0) {
      const rateShare = top.rate_effect / top.contribution;
      line += rateShare >= 0.6 ? ' (its own rate moved)' : rateShare <= 0.4 ? ' (its share of the mix moved)' : ' (both its rate and its share moved)';
    }
    out.push(`${line}.`);
    // Skip a parent or child of the top driver (SPF 40 Fluid and Sunscreen carry the same change).
    const second = drivers.find(
      (x) => x.dimension !== top.dimension && x.share !== null && x.share >= 0.5 && x.weight <= 0.5 && Math.abs(x.contribution - top.contribution) > Math.abs(top.contribution) * 0.01,
    );
    if (second) out.push(`Also: ${second.dimension} = ${second.segment} (${pct(second.share!)}).`);
  }
  const f = parts?.focus.driver;
  if (parts && f && f.share !== null && f.share >= 0.5) {
    out.push(`Most of the ${lowerFirst(parts[parts.focus.part].label)} move is ${f.dimension} = ${f.segment} (${pct(f.share)}).`);
  }
  return out.join(' ');
}
