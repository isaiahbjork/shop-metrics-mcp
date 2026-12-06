/**
 * Splits a change in a metric into each segment's contribution. Contributions in
 * one dimension always add up to the total change, so "SPF 40 Fluid: 86%" means
 * what it says.
 *
 * Sums: contribution = the segment's own change.
 *
 * Ratios (AOV, refund rate, ROAS): the total is a weighted average of segment
 * rates, R = sum(w_i * r_i), with w_i the segment's share of the denominator.
 * Each segment's contribution splits into
 *   rate effect  w1_i * (r1_i - r0_i)        its own rate moved
 *   mix effect   (w1_i - w0_i) * (r0_i - R0)  its weight moved, measured against the old average
 * Measuring mix against the old average R0 means a cheap segment that grows
 * (a leaked discount code) shows up as pulling AOV down, instead of smearing the
 * drop across every other segment.
 */

export interface SegmentRow {
  segment: string;
  value: number | null;
  compare_value: number | null;
  denominator?: number | null;
  compare_denominator?: number | null;
}

export interface Contribution {
  dimension: string;
  segment: string;
  value: number | null;
  compare_value: number | null;
  /** This segment's part of the total change, in the metric's units. */
  contribution: number;
  /** contribution / total change (can pass 100% when other segments moved the other way). */
  share: number | null;
  /** The segment's size in the comparison period: its share of the total (sums) or of the denominator (ratios). */
  weight: number;
  rate_effect?: number;
  mix_effect?: number;
}

const byImpact = (a: Contribution, b: Contribution) => Math.abs(b.contribution) - Math.abs(a.contribution);

export function decomposeSum(dimension: string, rows: SegmentRow[], totalChange: number): Contribution[] {
  const size = rows.reduce((s, r) => s + Math.abs(r.compare_value ?? 0), 0);
  return rows
    .map((r) => {
      const contribution = (r.value ?? 0) - (r.compare_value ?? 0);
      return {
        dimension, segment: r.segment, value: r.value, compare_value: r.compare_value, contribution,
        share: totalChange ? contribution / totalChange : null, weight: size ? Math.abs(r.compare_value ?? 0) / size : 0,
      };
    })
    .sort(byImpact);
}

/**
 * Returns null when a segment's denominator is negative in either period (a
 * product whose refunds outran its sales, say): weights stop meaning anything.
 */
export function decomposeRatio(dimension: string, rows: SegmentRow[], totalChange: number, compareTotal: number): Contribution[] | null {
  if (rows.some((r) => (r.denominator ?? 0) < 0 || (r.compare_denominator ?? 0) < 0)) return null;
  const den1 = rows.reduce((s, r) => s + (r.denominator ?? 0), 0);
  const den0 = rows.reduce((s, r) => s + (r.compare_denominator ?? 0), 0);
  return rows
    .map((r) => {
      const w1 = den1 ? (r.denominator ?? 0) / den1 : 0;
      const w0 = den0 ? (r.compare_denominator ?? 0) / den0 : 0;
      const has1 = r.value !== null && w1 > 0;
      const has0 = r.compare_value !== null && w0 > 0;
      const ref = has0 ? r.compare_value! : has1 ? r.value! : compareTotal;
      const rate = has0 && has1 ? w1 * (r.value! - r.compare_value!) : 0;
      const mix = (w1 - w0) * (ref - compareTotal);
      const contribution = rate + mix;
      return {
        dimension, segment: r.segment, value: r.value, compare_value: r.compare_value, contribution,
        share: totalChange ? contribution / totalChange : null, weight: w0, rate_effect: rate, mix_effect: mix,
      };
    })
    .sort(byImpact);
}
