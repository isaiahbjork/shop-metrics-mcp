import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { loadDefinitions, parseDefinitions } from '../src/metrics/definitions.js';
import { METRICS } from './helpers.js';

const base = () => parse(readFileSync(METRICS, 'utf8'));

describe('metrics.yml', () => {
  it('loads, and works out which dimensions each metric can use', () => {
    const defs = loadDefinitions(METRICS);
    expect(defs.metrics.net_sales!.leaves).toEqual(['gross_sales', 'discounts', 'returns']);
    expect(defs.metrics.net_sales!.dimensions).toEqual(['store', 'product', 'product_type', 'channel', 'customer_type', 'discount_code']);
    expect(defs.metrics.aov!.dimensions).toEqual(['store', 'channel', 'customer_type', 'discount_code']);
    expect(defs.metrics.mer!.dimensions).toEqual(['store']);
    expect(defs.metrics.ar_outstanding!.dimensions).toEqual(['store', 'customer', 'aging_bucket']);
  });

  const broken = (mutate: (f: any) => void) => {
    const f = base();
    mutate(f);
    return () => parseDefinitions(f);
  };

  it('rejects a reference to a metric that does not exist', () => {
    expect(broken((f) => (f.metrics.aov.numerator = 'order_revnue'))).toThrow("metrics.aov: unknown metric 'order_revnue'");
  });

  it('rejects cycles', () => {
    expect(broken((f) => (f.metrics.net_sales.expr = '{gross_profit} - {discounts}'))).toThrow('refers back to itself');
  });

  it('rejects a ratio of a ratio, and formulas over non-additive counts', () => {
    expect(broken((f) => (f.metrics.mer.numerator = 'aov'))).toThrow('not on another ratio');
    expect(broken((f) => (f.metrics.gross_profit.expr = '{net_sales} - {new_customers}'))).toThrow("can't add a non-additive");
  });

  it('rejects mixing period totals with balances', () => {
    expect(broken((f) => (f.metrics.gross_profit.expr = '{net_sales} - {ar_outstanding}'))).toThrow('point-in-time');
  });

  it('only allows references, numbers and arithmetic in a formula', () => {
    expect(broken((f) => (f.metrics.net_sales.expr = '{gross_sales}; DROP TABLE orders'))).toThrow('metrics.net_sales.expr');
  });

  it('checks sources', () => {
    expect(broken((f) => (f.metrics.orders.source = 'order'))).toThrow("unknown source 'order'");
    expect(broken((f) => (f.sources.receivables.snapshot = 'SELECT * FROM invoices'))).toThrow('must use $as_of');
    expect(broken((f) => delete f.sources.sales.time)).toThrow('needs either `from` and `time`');
  });

  it('checks the report section', () => {
    expect(broken((f) => f.report.metrics.push('revenue'))).toThrow("report.metrics: unknown metric 'revenue'");
  });
});
