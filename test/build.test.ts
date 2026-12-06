import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Warehouse } from '../src/warehouse/db.js';
import { buildWarehouse } from '../src/warehouse/build.js';
import type { Row } from '../src/warehouse/schema.js';
import { writeStaging } from '../src/warehouse/staging.js';

const order = (id: string, customer: string | null, created: string, type: string | null, gross = 20): Row<'orders'> => ({
  order_id: id, store_id: 's1', order_number: `#${id}`, created_at: `${created} 10:00:00`, order_date: created, channel: 'pos',
  customer_id: customer, customer_type: type, discount_code: null, gross_sales: gross, discounts: 0, shipping: 0, tax: 0, cancelled: false,
});
const store: Row<'stores'> = { store_id: 's1', name: 'Store One', platform: 'shopify', currency: 'USD', timezone: 'America/Chicago' };

describe('buildWarehouse', () => {
  it("classifies orders a connector couldn't, from each customer's earliest order", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-build-'));
    writeStaging(join(dir, 'live/a'), {
      stores: [store],
      orders: [order('1', 'c1', '2026-11-02', null), order('2', 'c1', '2026-11-09', null), order('3', 'c2', '2026-11-09', 'returning'), order('4', null, '2026-11-10', 'new')],
    });
    await buildWarehouse([join(dir, 'live')], join(dir, 'w.duckdb'));
    const db = await Warehouse.open(join(dir, 'w.duckdb'));
    const rows = await db.query('SELECT order_id, customer_type FROM orders ORDER BY order_id');
    db.close();
    expect(rows.map((r) => [r.order_id, r.customer_type])).toEqual([['1', 'new'], ['2', 'returning'], ['3', 'returning'], ['4', 'new']]);
  });

  it('lets a later sync replace an earlier copy of the same row, and warns about orphans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-build-'));
    writeStaging(join(dir, 'live/a'), { stores: [store], orders: [order('1', 'c1', '2026-11-02', 'new', 20)] });
    writeStaging(join(dir, 'live/a'), { orders: [order('1', 'c1', '2026-11-02', 'new', 35), order('9', 'c9', '2026-11-03', 'new')] }, { merge: true });
    writeStaging(join(dir, 'live/b'), { order_lines: [{ line_id: 'x', order_id: 'missing', store_id: 's1', order_date: '2026-11-02', product: 'P', product_type: 'T', quantity: 1, gross_sales: 5, discounts: 0, cogs: 1 }] });
    const s = await buildWarehouse([join(dir, 'live')], join(dir, 'w.duckdb'));
    expect(s.rows.orders).toBe(2);
    expect(s.warnings).toEqual(["1 order_lines rows point at a store or order that isn't loaded."]);
    expect(existsSync(join(dir, 'w.duckdb.building'))).toBe(false);
    const db = await Warehouse.open(join(dir, 'w.duckdb'));
    expect((await db.query("SELECT gross_sales FROM orders WHERE order_id = '1'"))[0]!.gross_sales).toBe(35);
    db.close();
  });

  it('says which staging folder is missing', async () => {
    await expect(buildWarehouse(['/nonexistent/live'], join(tmpdir(), 'x.duckdb'))).rejects.toThrow('Staging folder not found: /nonexistent/live');
  });
});
