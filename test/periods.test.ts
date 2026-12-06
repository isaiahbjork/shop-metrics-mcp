import { describe, expect, it } from 'vitest';
import { comparePeriod, resolvePeriod } from '../src/metrics/periods.js';

const SUNDAY = '2026-11-22'; // the sample data's last day
const r = (expr: string, asOf = SUNDAY) => {
  const p = resolvePeriod(expr, asOf);
  return [p.start, p.end, p.label];
};

describe('resolvePeriod', () => {
  it('reads calendar periods as half-open windows', () => {
    expect(r('2026-W47')).toEqual(['2026-11-16', '2026-11-23', '2026-W47']);
    expect(r('2026-11')).toEqual(['2026-11-01', '2026-12-01', '2026-11']);
    expect(r('2026-Q3')).toEqual(['2026-07-01', '2026-10-01', '2026-Q3']);
    expect(r('2026')).toEqual(['2026-01-01', '2027-01-01', '2026']);
    expect(r('2026-11-16')).toEqual(['2026-11-16', '2026-11-17', '2026-11-16']);
    expect(r('2026-10-01..2026-10-31')).toEqual(['2026-10-01', '2026-11-01', '2026-10-01..2026-10-31']);
  });

  it('handles ISO weeks that cross a year boundary', () => {
    expect(r('2026-W01')).toEqual(['2025-12-29', '2026-01-05', '2026-W01']);
    expect(r('2026-W53')).toEqual(['2026-12-28', '2027-01-04', '2026-W53']);
    expect(() => r('2025-W53')).toThrow('2025 has ISO weeks 1-52');
  });

  it('anchors relative periods on the as-of date, not the clock', () => {
    expect(r('last_week')).toEqual(['2026-11-16', '2026-11-23', '2026-W47']); // Sunday: this week just finished
    expect(r('last_week', '2026-11-18')).toEqual(['2026-11-09', '2026-11-16', '2026-W46']); // Wednesday
    expect(r('this_week', '2026-11-18')).toEqual(['2026-11-16', '2026-11-19', '2026-W47']);
    expect(r('last_month')).toEqual(['2026-10-01', '2026-11-01', '2026-10']);
    expect(r('this_month')).toEqual(['2026-11-01', '2026-11-23', '2026-11']);
    expect(r('last_28_days')).toEqual(['2026-10-26', '2026-11-23', 'last_28_days']);
    expect(r('last_8_weeks')).toEqual(['2026-09-28', '2026-11-23', 'last_8_weeks']);
    expect(r('last_quarter')).toEqual(['2026-07-01', '2026-10-01', '2026-Q3']);
    expect(r('yesterday')).toEqual(['2026-11-21', '2026-11-22', '2026-11-21']);
  });

  it('explains what it accepts when it cannot read a period', () => {
    expect(() => r('2026-13')).toThrow('month must be 01-12');
    expect(() => r('2026-02-30..2026-03-01')).toThrow('real dates');
    expect(() => r('2026-11-20..2026-11-01')).toThrow('ends before it starts');
    expect(() => r('fortnight')).toThrow(/Unknown period 'fortnight'.*ISO week/);
  });
});

describe('comparePeriod', () => {
  const c = (expr: string, mode: 'previous_period' | 'same_period_last_year') => {
    const p = comparePeriod(resolvePeriod(expr, SUNDAY), mode)!;
    return [p.start, p.end, p.label];
  };

  it('steps back one calendar unit', () => {
    expect(c('2026-W47', 'previous_period')).toEqual(['2026-11-09', '2026-11-16', '2026-W46']);
    expect(c('2026-W01', 'previous_period')).toEqual(['2025-12-22', '2025-12-29', '2025-W52']);
    expect(c('2026-03', 'previous_period')).toEqual(['2026-02-01', '2026-03-01', '2026-02']);
    expect(c('2026-Q1', 'previous_period')).toEqual(['2025-10-01', '2026-01-01', '2025-Q4']);
    expect(c('last_28_days', 'previous_period')).toEqual(['2026-09-28', '2026-10-26', '2026-09-28..2026-10-25']);
  });

  it('compares to-date periods with the same elapsed days, never past the previous unit', () => {
    expect(c('this_month', 'previous_period')).toEqual(['2026-10-01', '2026-10-23', '2026-10 (same days)']);
    const cmp = (expr: string, asOf: string) => {
      const p = comparePeriod(resolvePeriod(expr, asOf), 'previous_period')!;
      return [p.start, p.end, p.label];
    };
    // Monday-Wednesday against last Monday-Wednesday.
    expect(cmp('this_week', '2026-11-18')).toEqual(['2026-11-09', '2026-11-12', '2026-W46 (same days)']);
    // March 1-31 against all of February, not February plus three days of March.
    expect(cmp('this_month', '2026-03-31')).toEqual(['2026-02-01', '2026-03-01', '2026-02']);
    expect(cmp('this_month', '2026-05-31')).toEqual(['2026-04-01', '2026-05-01', '2026-04']);
    expect(cmp('this_quarter', '2026-05-31')).toEqual(['2026-01-01', '2026-03-03', '2026-Q1 (same days)']);
  });

  it('compares weeks with the same weekdays last year, and months with the same month', () => {
    expect(c('2026-W47', 'same_period_last_year')).toEqual(['2025-11-17', '2025-11-24', '2025-W47']);
    expect(c('2026-11', 'same_period_last_year')).toEqual(['2025-11-01', '2025-12-01', '2025-11']);
  });

  it('returns nothing for compare_to none', () => {
    expect(comparePeriod(resolvePeriod('2026-W47', SUNDAY), 'none')).toBeNull();
  });
});
