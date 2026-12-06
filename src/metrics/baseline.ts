/**
 * "Is this week unusual for this store?" A robust z-score against the store's own
 * recent history: median and MAD instead of mean and standard deviation, so one
 * past spike (a sale, a stock-out) doesn't hide the next one.
 */
import type { Format, ReportConfig } from './definitions.js';

export interface BaselineScore {
  median: number;
  /** Robust spread: 1.4826 x MAD, floored at the configured noise floor. */
  scale: number;
  min: number;
  max: number;
  /** Weeks (or periods) of history used. */
  n: number;
  z: number;
  /** Move from the median: relative for amounts and counts, absolute (in rate units) for percents. */
  change: number;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function scoreAgainstBaseline(
  current: number | null,
  history: (number | null)[],
  format: Format,
  cfg: Pick<ReportConfig, 'noise_floor'>,
): BaselineScore | null {
  const xs = history.filter((x): x is number => x !== null && Number.isFinite(x));
  if (current === null || !Number.isFinite(current) || xs.length < 4) return null;
  const med = median(xs);
  const mad = median(xs.map((x) => Math.abs(x - med)));
  const nf = cfg.noise_floor[format] ?? 0;
  const floor = format === 'percent' ? nf : Math.max(Math.abs(med) * nf, 1e-9);
  const scale = Math.max(1.4826 * mad, floor);
  return {
    median: med,
    scale,
    min: Math.min(...xs),
    max: Math.max(...xs),
    n: xs.length,
    z: (current - med) / scale,
    change: format === 'percent' ? current - med : med === 0 ? 0 : (current - med) / Math.abs(med),
  };
}

export function isUnusual(score: BaselineScore | null, format: Format, cfg: ReportConfig): boolean {
  return score !== null && Math.abs(score.z) >= cfg.min_z && Math.abs(score.change) >= (cfg.min_change[format] ?? 0);
}
