/**
 * The four questions the MCP server answers: what metrics exist, what a metric
 * was, what moved, and why it moved. Each answer carries the SQL that produced it.
 */
import { addDays, addMonths, daysBetween, isoWeekday } from '../dates.js';
import { Warehouse, type Params, type ResultRow } from '../warehouse/db.js';
import { isUnusual, scoreAgainstBaseline, type BaselineScore } from './baseline.js';
import { compile, MAX_ROWS, type Grain } from './compile.js';
import { loadDefinitions, sourceOf, type Definitions, type Format, type MetricDef } from './definitions.js';
import { closest, num } from './format.js';
import { causesOf, explainChange, type ExplainAnswer, type ExplainQuery } from './explain.js';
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
  /**
   * Whether the move is good news, given the metric's `good` direction. A good move
   * with the same cause as a bad one in the same segment is 'neutral' (shown as
   * "check"): a leaked discount code brings orders and costs margin.
   */
  verdict: 'good' | 'bad' | 'neutral';
  /** The bad moves (metric names) that share this move's cause, when that downgraded it. */
  linked_to?: string[];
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

const GRAINS = ['day', 'week', 'month'] as const;
const COMPARES = ['previous_period', 'same_period_last_year', 'none'] as const;

/** The engine is the trust boundary for every caller (MCP, CLI, library), not just the MCP schema. */
function checkOneOf(field: string, value: unknown, allowed: readonly string[]): void {
  if (value !== undefined && value !== null && !allowed.includes(value as string)) {
    throw new UserError(`${field} must be one of ${allowed.join(', ')}; got '${String(value)}'.`);
  }
}

const alignedTo = (grain: Grain, p: Period) =>
  grain === 'day' ||
  (grain === 'week' ? isoWeekday(p.start) === 1 && isoWeekday(p.end) === 1 : p.start.endsWith('-01') && p.end.endsWith('-01'));
const toWindow = (p: Period): Window => ({ label: p.label, start: p.start, end: addDays(p.end, -1) });
/** Six decimals: exact for money, plenty for rates, and no 0.30000000000000004 in answers. */
const round = (x: number) => Math.round(x * 1e6) / 1e6;

type Coverage = Record<string, { from: string; to: string }>;

/** What the engine derives from the data itself: the latest date ("today" for relative periods) and each source's range. */
async function readState(defs: Definitions, db: Warehouse, pinnedAsOf?: string): Promise<{ generation: number; asOf: string; coverage: Coverage }> {
  const coverage: Coverage = {};
  for (const src of Object.values(defs.sources)) {
    if (src.snapshot) continue;
    const [r] = await db.query(
      `SELECT min(${src.time})::VARCHAR AS f, max(${src.time})::VARCHAR AS t FROM ${src.from}${src.where ? ` WHERE ${src.where}` : ''}`,
    );
    if (r?.f && r.t) coverage[src.name] = { from: String(r.f), to: String(r.t) };
  }
  const asOf = pinnedAsOf ?? Object.values(coverage).map((c) => c.to).sort().at(-1);
  if (!asOf) throw new Error(`The warehouse at ${db.path} has no rows yet. Run a sync, or \`node dist/cli.js build --sample\`.`);
  return { generation: db.generation, asOf, coverage };
}

export class MetricsEngine {
  private constructor(
    readonly defs: Definitions,
    private readonly db: Warehouse,
    private readonly pinnedAsOf: string | undefined,
    private state: { generation: number; asOf: string; coverage: Coverage },
  ) {}

  static async open(opts: { warehouse: string; metrics: string; asOf?: string }): Promise<MetricsEngine> {
    const defs = loadDefinitions(opts.metrics);
    const db = await Warehouse.open(opts.warehouse);
    try {
      return new MetricsEngine(defs, db, opts.asOf, await readState(defs, db, opts.asOf));
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** The latest date in the data (or SHOP_METRICS_AS_OF): what `last_week` and `this_month` are relative to. */
  get asOf(): string {
    return this.state.asOf;
  }

  get coverage(): Coverage {
    return this.state.coverage;
  }

  /**
   * A long-running server outlives many builds. When `build` swaps in a new
   * warehouse, move "today" and the coverage with it, so Monday's "last week"
   * is the week that just ended. Every request starts here.
   */
  async refresh(): Promise<void> {
    await this.db.reopenIfSwapped();
    if (this.db.generation !== this.state.generation) this.state = await readState(this.defs, this.db, this.pinnedAsOf);
  }

  close(): void {
    this.db.close();
  }

  info(m: MetricDef): MetricInfo {
    return { name: m.name, label: m.label, description: m.description, format: m.format, good: m.good };
  }

  async listMetrics() {
    await this.refresh();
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
    await this.refresh();
    const m = this.requireMetric(q.name);
    checkOneOf('grain', q.grain, GRAINS);
    checkOneOf('compare_to', q.compare_to, COMPARES);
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
    const src = sourceOf(this.defs, m.leaves[0]!);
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
      const srcName = sourceOf(this.defs, leaf).name;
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
    await this.refresh();
    checkOneOf('compare_to', q.compare_to, COMPARES.filter((c) => c !== 'none'));
    const period = this.resolve(q.period ?? 'last_week');
    const compareTo = (q.compare_to ?? 'previous_period') as Exclude<CompareTo, 'none'>; // 'none' was refused above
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
    await this.linkSharedCauses(movers, q.period ?? 'last_week', compareTo);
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

  /**
   * Good news with the same cause as bad news in the same segment isn't good news.
   * Only segments with both an unusual good move and an unusual bad one are explained,
   * so an ordinary week costs no extra queries.
   */
  private async linkSharedCauses(movers: Mover[], period: string, compareTo: Exclude<CompareTo, 'none'>): Promise<void> {
    const unusual = movers.filter((m) => m.unusual);
    for (const segment of new Set(unusual.map((m) => m.segment))) {
      const here = unusual.filter((m) => m.segment === segment);
      if (!here.some((m) => m.verdict === 'good') || !here.some((m) => m.verdict === 'bad')) continue;
      const causes = new Map<Mover, string[]>();
      for (const m of here) {
        const filters = m.dimension ? { [m.dimension]: segment } : {};
        causes.set(m, causesOf(await explainChange(this, { name: m.metric.name, period, compare_to: compareTo, filters })));
      }
      for (const good of here.filter((m) => m.verdict === 'good')) {
        const bad = here.filter((m) => m.verdict === 'bad' && causes.get(m)!.some((c) => causes.get(good)!.includes(c)));
        if (bad.length) {
          good.verdict = 'neutral';
          good.linked_to = bad.map((b) => b.metric.name);
        }
      }
    }
  }

  /** Why a metric changed: see explain.ts. */
  async explain(q: ExplainQuery): Promise<ExplainAnswer> {
    await this.refresh();
    return explainChange(this, q);
  }

}

export type { Driver, ExplainAnswer } from './explain.js';
