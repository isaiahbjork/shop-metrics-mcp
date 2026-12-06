import { describe, expect, it } from 'vitest';
import { decomposeRatio, decomposeSum } from '../src/metrics/decompose.js';

const sum = (xs: { contribution: number }[]) => xs.reduce((s, x) => s + x.contribution, 0);

describe('decomposeSum', () => {
  it('gives each segment its own change, adding up to the total', () => {
    const out = decomposeSum('store', [
      { segment: 'A', value: 120, compare_value: 100 },
      { segment: 'B', value: 50, compare_value: 80 },
      { segment: 'C', value: 10, compare_value: null },
    ], 0);
    expect(out.map((x) => [x.segment, x.contribution])).toEqual([['B', -30], ['A', 20], ['C', 10]]);
    expect(sum(out)).toBe(0);
  });
});

describe('decomposeRatio', () => {
  // AOV by discount code: a cheap code grows from 2 orders to 100.
  const seg = (segment: string, value: number | null, compare_value: number | null, d1: number, d0: number) => ({
    segment, value, compare_value, denominator: d1, compare_denominator: d0,
    numerator: (value ?? 0) * d1, compare_numerator: (compare_value ?? 0) * d0,
  });
  const rows = [seg('(none)', 36, 35, 280, 290), seg('LEAK40', 13, 14, 100, 2), seg('NEW', 30, null, 20, 0)];
  const ratio = (num: number[], den: number[]) => num.reduce((a, b) => a + b, 0) / den.reduce((a, b) => a + b, 0);
  const r1 = ratio([36 * 280, 13 * 100, 30 * 20], [280, 100, 20]);
  const r0 = ratio([35 * 290, 14 * 2], [290, 2]);

  it('adds up exactly to the change in the overall ratio, new segments included', () => {
    const out = decomposeRatio('discount_code', rows, r1 - r0, r0)!;
    expect(sum(out)).toBeCloseTo(r1 - r0, 10);
    for (const x of out) expect(x.rate_effect! + x.mix_effect!).toBeCloseTo(x.contribution, 12);
  });

  it('pins a drop in the average on the cheap segment that grew, as mix', () => {
    const [top] = decomposeRatio('discount_code', rows, r1 - r0, r0)!;
    expect(top!.segment).toBe('LEAK40');
    expect(top!.contribution).toBeLessThan(0);
    expect(Math.abs(top!.mix_effect!)).toBeGreaterThan(Math.abs(top!.rate_effect!));
  });

  it('still adds up when a segment has a numerator but no denominator', () => {
    // Refund rate: SPF refunds $10 per $100 of sales both weeks, plus $5 of order-level refunds this week.
    const refunds = [
      { segment: 'SPF', value: 0.1, compare_value: 0.1, numerator: 10, compare_numerator: 10, denominator: 100, compare_denominator: 100 },
      { segment: '(order level)', value: null, compare_value: null, numerator: 5, compare_numerator: 0, denominator: 0, compare_denominator: 0 },
    ];
    const out = decomposeRatio('product', refunds, 0.05, 0.1)!;
    expect(sum(out)).toBeCloseTo(0.05, 12);
    expect(out[0]).toMatchObject({ segment: '(order level)', share: 1 });
  });

  it('declines to split when a segment has a negative denominator', () => {
    const refundsOutranSales = [...rows, seg('X', 2, 1, -5, 10)];
    expect(decomposeRatio('product', refundsOutranSales, 0, r0)).toBeNull();
  });
});
