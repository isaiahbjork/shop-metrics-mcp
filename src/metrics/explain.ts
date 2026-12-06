/**
 * explain(): why a metric changed between two periods. Splits the change across
 * the segments of every dimension (see decompose.ts for the exact arithmetic),
 * picks the segment that best accounts for it, and for ratios also says which
 * side moved and what drove that side.
 */
import type { Params } from '../warehouse/db.js';
import type { MetricDef } from './definitions.js';
import { decomposeRatio, decomposeSum, type Contribution } from './decompose.js';
import { UserError, type MetricInfo, type MetricRow, type MetricsEngine, type Window } from './engine.js';
import { formatChange, formatValue, lowerFirst, num, pct } from './format.js';
import type { CompareTo } from './periods.js';

export interface ExplainQuery {
  name: string;
  period?: string;
  compare_to?: Exclude<CompareTo, 'none'>;
  filters?: Record<string, string>;
}

export type Driver = Contribution;

/** A driver worth naming carries at least half of the move. */
export const meaningful = (d: Driver | null | undefined): Driver | null => (d && d.share !== null && d.share >= 0.5 ? d : null);

/** The segments that explain a change: its largest driver and, for a ratio, the driver of the side that moved more. */
export const causesOf = (x: ExplainAnswer): string[] =>
  [meaningful(x.drivers[0]), meaningful(x.parts?.focus.driver)].filter((d): d is Driver => d !== null).map((d) => `${d.dimension}=${d.segment}`);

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

export async function explainChange(engine: MetricsEngine, q: ExplainQuery): Promise<ExplainAnswer> {
  const m = engine.requireMetric(q.name);
  if (q.compare_to !== undefined && !['previous_period', 'same_period_last_year'].includes(q.compare_to)) {
    throw new UserError(`compare_to must be previous_period or same_period_last_year; got '${q.compare_to}'.`);
  }
  const filters = q.filters ?? {};
  const base = { period: q.period ?? 'last_week', compare_to: q.compare_to ?? ('previous_period' as const), filters };
  const totalAnswer = await engine.metric({ ...base, name: m.name });
  const total = totalAnswer.rows[0] ?? ({ value: null, compare_value: null, change: null, change_pct: null } as MetricRow);
  const sql = [totalAnswer.sql];
  const change = num(total.change) ?? 0;

  const notes = [...totalAnswer.notes];
  const contributions = async (metric: MetricDef, totalChange: number, compareTotal: number | null) => {
    const out: Record<string, Driver[]> = {};
    for (const d of metric.dimensions.filter((x) => !(x in filters))) {
      const a = await engine.metric({ ...base, name: metric.name, by: [d] });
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
        else notes.push(`Not split by ${d}: a ${d} has a negative ${engine.requireMetric(metric.denominator).label.toLowerCase()} in one period, so its weight in the ratio means nothing.`);
      }
    }
    return out;
  };
  // A driver moved the same way as the total and carries clearly more of the change
  // than its weight: returning customers who are 68% of sales carrying 65% of a margin
  // drop moved with everyone else, so they explain nothing. Nor does a segment that was
  // most of the business to begin with. Among drivers, the best is the one whose
  // contribution comes closest to the whole change; among near-ties, the smaller one.
  const fit = (x: Driver) => Math.floor(Math.abs(x.share! - 1) / 0.15);
  const rank = (byDim: Record<string, Driver[]>) =>
    Object.values(byDim)
      .flatMap((list) => (list.length > 1 ? list.slice(0, 3) : []))
      .filter((x) => x.share !== null && x.share > 0 && x.weight <= 0.75 && x.share - x.weight >= 0.25)
      .sort((x, y) => fit(x) - fit(y) || x.weight - y.weight);

  const byDimension = await contributions(m, change, num(total.compare_value));
  const drivers = rank(byDimension);

  let parts: ExplainAnswer['parts'];
  if (m.kind === 'ratio') {
    const pn = engine.requireMetric(m.numerator);
    const pd = engine.requireMetric(m.denominator);
    const numerator = { ...engine.info(pn), value: num(total.numerator), compare_value: num(total.compare_numerator) };
    const denominator = { ...engine.info(pd), value: num(total.denominator), compare_value: num(total.compare_denominator) };
    const rel = (p: Part) => (p.value !== null && p.compare_value ? Math.abs(p.value / p.compare_value - 1) : 0);
    const which = rel(denominator) > rel(numerator) ? 'denominator' : 'numerator';
    const focus = which === 'numerator' ? { def: pn, part: numerator } : { def: pd, part: denominator };
    const partChange = (focus.part.value ?? 0) - (focus.part.compare_value ?? 0);
    const driver = rank(await contributions(focus.def, partChange, null))[0] ?? null;
    parts = { numerator, denominator, focus: { part: which, driver } };
  }

  return {
    metric: engine.info(m),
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
