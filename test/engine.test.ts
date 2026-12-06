/**
 * The metrics layer against the committed sample data. Expected numbers come
 * from hand-written SQL, not from the compiler under test.
 */
import { DuckDBInstance } from '@duckdb/node-api';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetricsEngine, UserError } from '../src/metrics/engine.js';
import { buildWarehouse } from '../src/warehouse/build.js';
import { Warehouse } from '../src/warehouse/db.js';
import { writeStaging } from '../src/warehouse/staging.js';
import { METRICS, sampleWarehouse } from './helpers.js';

let path: string;
let engine: MetricsEngine;
let ref: Warehouse;
beforeAll(async () => {
  path = await sampleWarehouse();
  engine = await MetricsEngine.open({ warehouse: path, metrics: METRICS });
  ref = await Warehouse.open(path);
});
afterAll(() => {
  engine.close();
  ref.close();
});

const W47 = { start: '2026-11-16', end: '2026-11-23' };
const one = async (sql: string) => Number((await ref.query(sql))[0]!.v);

describe('metric', () => {
  it('matches hand-written SQL for net sales (gross - discounts - returns on the refund date)', async () => {
    const expected = await one(`
      SELECT (SELECT sum(l.gross_sales - l.discounts) FROM order_lines l JOIN orders o USING (order_id)
              WHERE NOT o.cancelled AND l.order_date >= '${W47.start}' AND l.order_date < '${W47.end}')
           - (SELECT sum(r.amount) FROM refunds r JOIN orders o USING (order_id)
              WHERE NOT o.cancelled AND r.refund_date >= '${W47.start}' AND r.refund_date < '${W47.end}') AS v`);
    const a = await engine.metric({ name: 'net_sales', period: '2026-W47', compare_to: 'none' });
    expect(a.rows[0]!.value).toBeCloseTo(expected, 2);
    expect(a.period).toEqual({ label: '2026-W47', start: '2026-11-16', end: '2026-11-22' });
  });

  it('matches hand-written SQL for AOV per store, numerator and denominator included', async () => {
    const expected = await ref.query(`
      SELECT s.name AS store, sum(gross_sales - discounts) / count(*) AS aov, count(*)::INTEGER AS n
      FROM orders o JOIN stores s USING (store_id)
      WHERE NOT cancelled AND order_date >= '${W47.start}' AND order_date < '${W47.end}' GROUP BY 1`);
    const a = await engine.metric({ name: 'aov', by: ['store'], period: '2026-W47' });
    for (const e of expected) {
      const row = a.rows.find((r) => r.store === e.store)!;
      expect(row.value).toBeCloseTo(Number(e.aov), 4);
      expect(row.denominator).toBe(Number(e.n));
    }
    expect(a.compare?.label).toBe('2026-W46');
  });

  it('rebuilds AR aging as of a past date', async () => {
    const a = await engine.metric({ name: 'ar_outstanding', by: ['aging_bucket'], period: '2026-W47', compare_to: 'none' });
    const total = a.rows.reduce((s, r) => s + (r.value ?? 0), 0);
    const expected = await one(`
      SELECT sum(i.total - coalesce((SELECT sum(amount) FROM invoice_payments p
                                     WHERE p.invoice_id = i.invoice_id AND p.txn_date <= DATE '2026-11-22'), 0)) AS v
      FROM invoices i WHERE i.txn_date <= DATE '2026-11-22'`);
    expect(total).toBeCloseTo(expected, 2);
    expect(a.rows.map((r) => r.aging_bucket)).toContain('61-90 days'); // Blue Fern Market
  });

  it('returns SQL that gives the same answer when run on its own', async () => {
    const a = await engine.metric({ name: 'refund_rate', by: ['store'], period: '2026-W47' });
    const instance = await DuckDBInstance.create(path, { access_mode: 'READ_ONLY' });
    const conn = await instance.connect();
    const rows = (await conn.runAndReadAll(a.sql, a.params)).getRowObjectsJson();
    conn.closeSync();
    instance.closeSync();
    expect(rows.map((r) => [r.store, Number(r.value).toFixed(6)])).toEqual(a.rows.map((r) => [r.store, r.value!.toFixed(6)]));
  });

  it('notes when a period runs past the data', async () => {
    const a = await engine.metric({ name: 'orders', period: '2025-W48' });
    expect(a.notes.join(' ')).toMatch(/covers 2025-11-24 to 2026-11-22; 2025-W47/);
  });
});

describe('cancelled orders', () => {
  it('leave sales and returns alike', async () => {
    const cancelledRefunds = await one(`SELECT count(*) AS v FROM refunds r JOIN orders o USING (order_id) WHERE o.cancelled`);
    expect(cancelledRefunds).toBeGreaterThan(0); // the sample has some, so this test means something
    const a = await engine.metric({ name: 'returns', period: '2025-11-24..2026-11-22', compare_to: 'none' });
    const expected = await one(`SELECT sum(r.amount) AS v FROM refunds r JOIN orders o USING (order_id) WHERE NOT o.cancelled`);
    expect(a.rows[0]!.value).toBeCloseTo(expected, 2);
  });
});

describe('mistakes get useful errors', () => {
  it('suggests close metric names', async () => {
    await expect(engine.metric({ name: 'refund_rat' })).rejects.toThrow("Did you mean 'refund_rate'");
  });

  it('names the dimensions a metric does have, and the metrics that have the asked-for one', async () => {
    const err = await engine.metric({ name: 'aov', by: ['product'] }).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain('can be split by: store, channel, customer_type, discount_code');
    expect(err.message).toContain('Metrics that can be split by product: gross_sales');
  });

  it('checks grain and compare_to itself, for callers that skip the MCP schema', async () => {
    await expect(engine.metric({ name: 'net_sales', grain: 'fortnight' as never })).rejects.toThrow("grain must be one of day, week, month; got 'fortnight'");
    await expect(engine.metric({ name: 'net_sales', compare_to: 'yoy' as never })).rejects.toThrow(UserError);
  });

  it('treats an unknown filter value as a mistake, not as zero sales', async () => {
    await expect(engine.metric({ name: 'net_sales', filters: { store: 'Hearthwood' } })).rejects.toThrow(
      "No store called 'Hearthwood'. Did you mean 'Hearthwood Coffee'?",
    );
  });
});

describe('explain', () => {
  it("finds the bad SPF batch behind Dew Theory's refund rate", async () => {
    const x = await engine.explain({ name: 'refund_rate', period: '2026-W47', filters: { store: 'Dew Theory' } });
    expect(x.drivers[0]).toMatchObject({ dimension: 'product', segment: 'SPF 40 Fluid' });
    expect(x.drivers[0]!.share).toBeGreaterThan(0.8);
    expect(x.parts?.focus.driver).toMatchObject({ dimension: 'reason', segment: 'defective' });
    expect(x.summary).toMatch(/^Refund rate at Dew Theory rose: 3\.3% to 13\.9%/);
  });

  it('splits every dimension so contributions add up to the total change', async () => {
    const x = await engine.explain({ name: 'aov', period: '2026-W47', filters: { store: 'Hearthwood Coffee' } });
    const total = x.total.change!;
    for (const [dim, list] of Object.entries(x.by_dimension)) {
      const all = await engine.metric({ name: 'aov', by: [dim], period: '2026-W47', filters: { store: 'Hearthwood Coffee' } });
      if (all.rows.length <= 5) expect(list.reduce((s, d) => s + d.contribution, 0)).toBeCloseTo(total, 5);
    }
    expect(x.parts?.focus.driver).toMatchObject({ dimension: 'discount_code', segment: 'FRIENDS40' });
  });

  it("doesn't call a segment that moved with everyone else a driver", async () => {
    // Returning customers are about two thirds of Dew Theory's sales and carried about two thirds of its margin drop.
    const x = await engine.explain({ name: 'gross_margin', period: '2026-W47', filters: { store: 'Dew Theory' } });
    expect(x.drivers.map((d) => d.dimension)).not.toContain('customer_type');
    expect(x.parts!.focus.driver).toMatchObject({ dimension: 'product', segment: 'SPF 40 Fluid' });
  });

  it("traces Tangent Tonic's ROAS drop to one Meta campaign", async () => {
    const x = await engine.explain({ name: 'roas', period: '2026-W47', filters: { store: 'Tangent Tonic' } });
    expect(x.drivers[0]).toMatchObject({ dimension: 'campaign', segment: 'Prospecting - Advantage+' });
  });
});

describe('top_movers', () => {
  it('flags the planted problems in 2026-W47 and nothing from ordinary noise', async () => {
    const m = await engine.topMovers({ period: '2026-W47', by: 'store', limit: 50 });
    const flagged = m.movers.filter((x) => x.unusual).map((x) => `${x.segment}: ${x.metric.name}`).sort();
    expect(flagged).toEqual([
      'Dew Theory: gross_margin',
      'Dew Theory: refund_rate',
      'Hearthwood Coffee: gross_margin',
      'Hearthwood Coffee: net_sales',
      'Hearthwood Coffee: new_customers',
      'Hearthwood Coffee: orders',
      'Tangent Tonic: ad_spend',
      'Tangent Tonic: roas',
    ]);
    expect(m.baseline.map((w) => w.label)).toEqual(['2026-W39', '2026-W40', '2026-W41', '2026-W42', '2026-W43', '2026-W44', '2026-W45', '2026-W46']);
  });

  it("doesn't call the leaked code's extra orders good news when the same code cost margin", async () => {
    const a = await engine.topMovers({ period: '2026-W47', by: 'store', limit: 50 });
    const at = (metric: string) => a.movers.find((m) => m.metric.name === metric && m.segment === 'Hearthwood Coffee')!;
    for (const metric of ['new_customers', 'orders', 'net_sales']) {
      expect(at(metric)).toMatchObject({ unusual: true, verdict: 'neutral', linked_to: ['gross_margin'] });
    }
    expect(at('gross_margin').verdict).toBe('bad');
  });

  it('stays quiet in ordinary weeks: at most 16 flags in the 40 weeks before', async () => {
    let flags = 0;
    for (let w = 7; w <= 46; w++) {
      const m = await engine.topMovers({ period: `2026-W${String(w).padStart(2, '0')}`, by: 'store', limit: 100 });
      flags += m.movers.filter((x) => x.unusual).length;
    }
    expect(flags).toBeLessThanOrEqual(16);
  });
});

describe('read-only', () => {
  it('cannot change the warehouse, even with hand-written SQL', async () => {
    await expect(ref.query('DELETE FROM orders')).rejects.toThrow(/read-only/i);
  });
});

describe('a long-running server', () => {
  it('moves "today" when build swaps in newer data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-swap-'));
    const store = { store_id: 's1', name: 'Store One', platform: 'shopify', currency: 'USD', timezone: 'America/Chicago' };
    const order = (id: string, date: string) => ({
      order_id: id, store_id: 's1', order_number: `#${id}`, created_at: `${date} 10:00:00`, order_date: date, channel: 'online_store',
      customer_id: `c${id}`, customer_type: 'new', discount_code: null, gross_sales: 50, discounts: 0, shipping: 0, tax: 0, cancelled: false,
    });
    const build = async (dates: string[]) => {
      writeStaging(join(dir, 'live/a'), { stores: [store], orders: dates.map((d, i) => order(String(i), d)) });
      await buildWarehouse([join(dir, 'live')], join(dir, 'w.duckdb'));
    };
    await build(['2026-11-10', '2026-11-15']);
    const running = await MetricsEngine.open({ warehouse: join(dir, 'w.duckdb'), metrics: METRICS });
    expect((await running.metric({ name: 'orders' })).period.label).toBe('2026-W46');

    await build(['2026-11-10', '2026-11-15', '2026-11-18', '2026-11-22']);
    const after = await running.metric({ name: 'orders' });
    expect(after.period.label).toBe('2026-W47');
    expect(after.rows[0]!.value).toBe(2);
    expect((await running.listMetrics()).as_of).toBe('2026-11-22');
    running.close();
  });
});
