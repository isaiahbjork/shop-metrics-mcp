/**
 * The Shopify connector against fixtures shaped like Admin API 2026-10
 * responses. A stub fetch (a test double) serves them, so nothing leaves the machine.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { adminApi, channelOf, run, ShopifyError, syncShopify, toLocal } from '../src/connectors/shopify.js';
import { parseCliOutput } from '../src/connectors/shopify-cli.js';
import { MetricsEngine } from '../src/metrics/engine.js';
import { buildWarehouse } from '../src/warehouse/build.js';
import { writeStaging } from '../src/warehouse/staging.js';
import { METRICS, ROOT } from './helpers.js';
import { z } from 'zod';

const fixture = (name: string) => JSON.parse(readFileSync(join(ROOT, 'test/fixtures/shopify', `${name}.json`), 'utf8'));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Stub fetch (test double): answers each query from the fixtures and records what was sent. */
function stubShopify(overrides: Partial<Record<'Orders', unknown[]>> = {}) {
  const calls: { url: string; headers: Record<string, string>; query: string; variables: Record<string, unknown> }[] = [];
  const queue = [...(overrides.Orders ?? [])];
  const f = (async (url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    calls.push({ url, headers: init.headers as Record<string, string>, query, variables });
    if (query.includes('query Shop')) return json(fixture('shop'));
    if (query.includes('query OrderLines')) return json(fixture('order-lines'));
    if (query.includes('query Orders')) {
      if (queue.length) return json(queue.shift());
      return json(variables.cursor ? fixture('orders-page-2') : fixture('orders-page-1'));
    }
    throw new Error(`unexpected query ${query.slice(0, 40)}`);
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe('syncShopify', () => {
  it('pages through orders and maps them onto the warehouse schema', async () => {
    const stub = stubShopify();
    const api = adminApi({ shop: 'hearthwood-coffee.myshopify.com', token: 'shpat_test', fetch: stub.fetch });
    const r = await syncShopify(api, 'hearthwood', { updatedSince: '2026-11-01' });

    expect(stub.calls[0]!.url).toBe('https://hearthwood-coffee.myshopify.com/admin/api/2026-10/graphql.json');
    expect(stub.calls[0]!.headers['x-shopify-access-token']).toBe('shpat_test');
    expect(stub.calls.find((c) => c.query.includes('query Orders'))!.variables.query).toBe("updated_at:>='2026-11-01' AND test:false");
    expect(r.orders).toBe(3);
    expect(r.syncedThrough).toBe('2026-11-21T17:40:03Z');

    const [o1, o2, o3] = r.rows.orders!;
    // 03:30 UTC on the 17th is 22:30 on the 16th in New York.
    expect(o1).toMatchObject({ order_number: '#1042', created_at: '2026-11-16 22:30:12', order_date: '2026-11-16', channel: 'online_store',
      customer_type: 'new', discount_code: 'FRIENDS40', gross_sales: 32, discounts: 12.8, shipping: 6, tax: 2.18, cancelled: false });
    expect(o2).toMatchObject({ channel: 'pos', customer_type: 'returning', gross_sales: 143 }); // 65 + 34 + the 44 fetched separately
    expect(o3).toMatchObject({ channel: 'subscription', customer_type: 'new', customer_id: null, cancelled: true });

    const o2Lines = r.rows.order_lines!.filter((l) => l.order_id === o2!.order_id);
    expect(o2Lines.map((l) => l.product)).toEqual(['Hand Burr Grinder', 'Hearthside House Blend', 'Fern Hill Stoneware Mug']);
    expect(o2Lines[1]).toMatchObject({ quantity: 2, cogs: 12.92 });

    expect(r.rows.refunds).toEqual([
      { refund_id: 'gid://shopify/Refund/990001#gid://shopify/RefundLineItem/880001', order_id: 'gid://shopify/Order/6123450002', store_id: 'hearthwood',
        refund_date: '2026-11-21', product: 'Hand Burr Grinder', product_type: 'Brew Gear', amount: 65, reason: 'defective' },
      { refund_id: 'gid://shopify/Refund/990002', order_id: 'gid://shopify/Order/6123450003', store_id: 'hearthwood',
        refund_date: '2026-11-20', product: null, product_type: null, amount: 5, reason: null },
    ]);
    expect(r.warnings[0]).toContain('1 line items have no unit cost');
  });

  it('produces rows the warehouse and the metrics layer accept', async () => {
    const api = adminApi({ shop: 'hearthwood-coffee.myshopify.com', token: 'shpat_test', fetch: stubShopify().fetch });
    const r = await syncShopify(api, 'hearthwood', { updatedSince: '2026-11-01' });
    const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-shopify-'));
    writeStaging(join(dir, 'live/shopify-hearthwood'), r.rows);
    const s = await buildWarehouse([join(dir, 'live')], join(dir, 'w.duckdb'));
    expect(s.warnings).toEqual([]);
    const engine = await MetricsEngine.open({ warehouse: join(dir, 'w.duckdb'), metrics: METRICS });
    const a = await engine.metric({ name: 'net_sales', period: '2026-W47', compare_to: 'none' });
    engine.close();
    // (32 - 12.80) + (143 - 0) - the $65 refund in W47. The cancelled order and its $5 refund are both left out.
    expect(a.rows[0]!.value).toBeCloseTo(32 - 12.8 + 143 - 65, 2);
  });
});

describe('adminApi', () => {
  it('waits for the rate-limit bucket and retries a throttled query', async () => {
    const sleeps: number[] = [];
    const stub = stubShopify({ Orders: [fixture('throttled')] });
    const api = adminApi({ shop: 'hearthwood-coffee.myshopify.com', token: 't', fetch: stub.fetch, sleep: async (ms) => void sleeps.push(ms) });
    const r = await syncShopify(api, 'hearthwood', { updatedSince: '2026-11-01' });
    expect(r.orders).toBe(3);
    expect(sleeps).toEqual([2000]); // (320 requested - 120 available) / 100 per second
  });

  it('explains a missing scope', async () => {
    const api = adminApi({ shop: 'a.myshopify.com', token: 't', fetch: (async () => json(fixture('access-denied'))) as unknown as typeof fetch });
    await expect(run(api, z.unknown(), 'query Orders { orders(first: 1) { nodes { id } } }')).rejects.toThrow(/Access denied for orders field\. The token needs read_orders/);
  });

  it('says so when the token is rejected', async () => {
    const api = adminApi({ shop: 'a.myshopify.com', token: 't', fetch: (async () => json({ errors: '[API] Invalid API key or access token' }, 401)) as unknown as typeof fetch });
    await expect(api('query Shop { shop { name } }')).rejects.toThrow('rejected the access token for a.myshopify.com (401)');
  });

  it('is read-only and checks the shop domain', async () => {
    const api = adminApi({ shop: 'a.myshopify.com', token: 't', fetch: stubShopify().fetch });
    await expect(api('mutation { orderCancel(orderId: "x") { job { id } } }')).rejects.toThrow(ShopifyError);
    expect(() => adminApi({ shop: 'https://a.myshopify.com', token: 't' })).toThrow("isn't a myshopify.com domain");
  });
});

describe('helpers', () => {
  it('converts UTC to store time across a DST change', () => {
    expect(toLocal('2026-03-08T06:59:59Z', 'America/New_York')).toBe('2026-03-08 01:59:59');
    expect(toLocal('2026-03-08T07:00:00Z', 'America/New_York')).toBe('2026-03-08 03:00:00');
  });

  it('names channels the way the metrics do', () => {
    expect(['web', 'pos', 'shopify_draft_order', 'subscription_contract', '580111', null].map(channelOf)).toEqual(['online_store', 'pos', 'draft_order', 'subscription', 'app', 'other']);
  });

  it('reads the Shopify CLI output, success and error (recorded from a live dev store)', () => {
    // The store's own subdomain is replaced with hearthwood-coffee in the recorded response.
    const ok = parseCliOutput(readFileSync(join(ROOT, 'test/fixtures/shopify/cli-shop.txt'), 'utf8'));
    expect(ok.data).toEqual({ shop: { name: 'Hearthwood Coffee', ianaTimezone: 'America/Phoenix', currencyCode: 'USD', myshopifyDomain: 'hearthwood-coffee.myshopify.com' } });
    const denied = parseCliOutput(readFileSync(join(ROOT, 'test/fixtures/shopify/cli-access-denied.txt'), 'utf8'));
    expect(denied.errors?.[0]?.extensions?.code).toBe('ACCESS_DENIED');
  });
});
