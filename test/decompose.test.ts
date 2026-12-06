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
  const rows = [
    { segment: '(none)', value: 36, compare_value: 35, denominator: 280, compare_denominator: 290 },
    { segment: 'LEAK40', value: 13, compare_value: 14, denominator: 100, compare_denominator: 2 },
    { segment: 'NEW', value: 30, compare_value: 31, denominator: 20, compare_denominator: 0 },
  ];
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

  it('declines to split when a segment has a negative denominator', () => {
    const refundsOutranSales = [...rows, { segment: 'X', value: 2, compare_value: 1, denominator: -5, compare_denominator: 10 }];
    expect(decomposeRatio('product', refundsOutranSales, 0, r0)).toBeNull();
  });
});
