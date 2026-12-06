import { describe, expect, it } from 'vitest';
import { compile } from '../src/metrics/compile.js';
import { loadDefinitions } from '../src/metrics/definitions.js';
import { comparePeriod, resolvePeriod } from '../src/metrics/periods.js';
import { METRICS } from './helpers.js';

const defs = loadDefinitions(METRICS);
const week = resolvePeriod('2026-W47', '2026-11-22');
const req = (over: Partial<Parameters<typeof compile>[1]> = {}) => ({
  metric: 'net_sales', by: [], period: week, compare: comparePeriod(week, 'previous_period'), grain: null, filters: {}, ...over,
});

describe('compile', () => {
  it('binds every value as a parameter, never as SQL text', () => {
    const evil = "Dew'; DROP TABLE orders; --";
    const c = compile(defs, req({ by: ['product'], filters: { store: evil } }));
    expect(c.sql).not.toContain(evil);
    expect(c.sql).not.toContain('2026-11-16');
    expect(c.sql).toContain('s.name = $filter_store');
    expect(c.params).toEqual({
      filter_store: evil, period_start: '2026-11-16', period_end: '2026-11-23', compare_start: '2026-11-09', compare_end: '2026-11-16',
    });
  });

  it('scans each source once and joins sources on the requested dimensions', () => {
    const c = compile(defs, req({ by: ['store'] }));
    expect(c.sql.match(/FROM order_lines/g)).toHaveLength(1);
    expect(c.sql.match(/FROM refunds/g)).toHaveLength(1);
    expect(c.sql).toContain('FULL JOIN returns_totals USING (period, store)');
    expect(c.sql).toContain('coalesce(gross_sales, 0) - coalesce(discounts, 0) - coalesce(returns, 0) AS value');
  });

  it('returns the numerator and denominator of a ratio', () => {
    const c = compile(defs, req({ metric: 'aov' }));
    expect(c.components).toBe(true);
    expect(c.sql).toContain('order_revenue / nullif(orders, 0) AS value');
    expect(c.sql).toContain("max(denominator) FILTER (WHERE period = 'compare') AS compare_denominator");
  });

  it('evaluates balances as of the last day of each period', () => {
    const c = compile(defs, req({ metric: 'ar_outstanding', by: ['aging_bucket'] }));
    expect(c.params).toMatchObject({ period_as_of: '2026-11-22', compare_as_of: '2026-11-15' });
    expect(c.sql).not.toContain('$as_of');
  });

  it('refuses requests the definitions do not allow', () => {
    expect(() => compile(defs, req({ metric: 'aov', by: ['product'] }))).toThrow("'product' is not a dimension of aov");
    expect(() => compile(defs, req({ metric: 'ar_outstanding', grain: 'week', compare: null }))).toThrow('balance');
    expect(() => compile(defs, req({ grain: 'week' }))).toThrow('no comparison');
  });
});
