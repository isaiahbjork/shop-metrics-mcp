/**
 * Shopify Admin GraphQL, read-only. Pulls orders (lines, discounts, refunds,
 * return reasons) and the variant unit costs behind COGS, and maps them onto
 * the warehouse schema. Takes a standard Admin API access token with read
 * scopes; it never sends a mutation.
 *
 * Scopes: read_orders (+ read_all_orders for orders older than 60 days),
 * read_customers (the order's customer), read_products, read_inventory (unit
 * costs), read_returns (return reasons).
 */
import { z } from 'zod';
import type { Row, Rows } from '../warehouse/schema.js';

export const SHOPIFY_API_VERSION = '2026-10';

export interface GraphQLResponse {
  data?: unknown;
  errors?: { message: string; extensions?: { code?: string } }[];
  extensions?: { cost?: { requestedQueryCost: number; throttleStatus?: { currentlyAvailable: number; restoreRate: number } } };
}

/** Anything that runs a GraphQL document against one store: the HTTP client below, or the Shopify CLI. */
export type GraphQL = (query: string, variables?: Record<string, unknown>) => Promise<GraphQLResponse>;

export class ShopifyError extends Error {}

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function adminApi(opts: {
  shop: string;
  token: string;
  version?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}): GraphQL {
  if (!SHOP_DOMAIN.test(opts.shop)) throw new ShopifyError(`'${opts.shop}' isn't a myshopify.com domain (e.g. my-store.myshopify.com).`);
  if (!opts.token) throw new ShopifyError(`No Admin API access token for ${opts.shop}.`);
  const url = `https://${opts.shop}/admin/api/${opts.version ?? SHOPIFY_API_VERSION}/graphql.json`;
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 5;

  return async (query, variables = {}) => {
    if (/^\s*mutation\b/.test(query)) throw new ShopifyError('This connector is read-only; it does not send mutations.');
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': opts.token },
        body: JSON.stringify({ query, variables }),
      });
      if (res.status === 401) throw new ShopifyError(`Shopify rejected the access token for ${opts.shop} (401).`);
      if (res.status === 402 || res.status === 423) throw new ShopifyError(`${opts.shop} is frozen or locked (${res.status}).`);
      const retryable = res.status === 429 || res.status >= 500;
      const body = retryable ? null : ((await res.json()) as GraphQLResponse);
      const throttled = body?.errors?.some((e) => e.extensions?.code === 'THROTTLED');
      if ((retryable || throttled) && attempt < maxRetries) {
        // Wait for the leaky bucket to refill enough for this query, or back off.
        const cost = body?.extensions?.cost;
        const need = cost?.throttleStatus ? (cost.requestedQueryCost - cost.throttleStatus.currentlyAvailable) / cost.throttleStatus.restoreRate : 0;
        await sleep(Math.max(need * 1000, 2 ** attempt * 500));
        continue;
      }
      if (!body) throw new ShopifyError(`Shopify returned HTTP ${res.status} for ${opts.shop} after ${attempt + 1} attempts.`);
      return body;
    }
  };
}

/** Throws on GraphQL errors, with the fix for the common ones. */
export async function run<T>(api: GraphQL, schema: z.ZodType<T>, query: string, variables?: Record<string, unknown>): Promise<T> {
  const res = await api(query, variables);
  if (res.errors?.length) {
    const denied = res.errors.find((e) => e.extensions?.code === 'ACCESS_DENIED');
    if (denied) {
      throw new ShopifyError(
        `${denied.message} The token needs ${REQUIRED_SCOPES.join(', ')} (read_all_orders for orders older than 60 days).`,
      );
    }
    throw new ShopifyError(`Shopify GraphQL error: ${res.errors.map((e) => e.message).join('; ')}`);
  }
  const parsed = schema.safeParse(res.data);
  if (!parsed.success) throw new ShopifyError(`Unexpected response shape from Shopify: ${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

// ---------------------------------------------------------------- queries

export const SHOP_QUERY = `query Shop { shop { name ianaTimezone currencyCode myshopifyDomain } }`;
export const SCOPES_QUERY = `query Scopes { currentAppInstallation { accessScopes { handle } } }`;
export const REQUIRED_SCOPES = ['read_orders', 'read_all_orders', 'read_customers', 'read_products', 'read_inventory', 'read_returns'] as const;

const LINE_FIELDS = `id title quantity
  originalTotalSet { shopMoney { amount } }
  discountAllocations { allocatedAmountSet { shopMoney { amount } } }
  product { title productType }
  variant { inventoryItem { unitCost { amount } } }`;

export const ORDERS_QUERY = `query Orders($cursor: String, $query: String) {
  orders(first: 25, after: $cursor, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt cancelledAt sourceName discountCodes test
      customer { id }
      customerJourneySummary { customerOrderIndex }
      totalShippingPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      lineItems(first: 20) { pageInfo { hasNextPage endCursor } nodes { ${LINE_FIELDS} } }
      refunds(first: 5) {
        id createdAt
        totalRefundedSet { shopMoney { amount } }
        return { returnLineItems(first: 1) { nodes { ... on ReturnLineItem { returnReasonDefinition { name } } } } }
        refundLineItems(first: 20) { nodes { id quantity subtotalSet { shopMoney { amount } } lineItem { id title product { title productType } } } }
      }
    }
  }
}`;

/** The rest of the lines for an order with more than 20. */
export const ORDER_LINES_QUERY = `query OrderLines($id: ID!, $cursor: String) {
  order(id: $id) { lineItems(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ${LINE_FIELDS} } } }
}`;

// ---------------------------------------------------------------- response types

const Money = z.object({ shopMoney: z.object({ amount: z.string() }) });
const PageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const LineItem = z.object({
  id: z.string(),
  title: z.string(),
  quantity: z.number().int(),
  originalTotalSet: Money,
  discountAllocations: z.array(z.object({ allocatedAmountSet: Money })),
  product: z.object({ title: z.string(), productType: z.string() }).nullable(),
  variant: z.object({ inventoryItem: z.object({ unitCost: z.object({ amount: z.string() }).nullable() }) }).nullable(),
});
const Refund = z.object({
  id: z.string(),
  createdAt: z.string(),
  totalRefundedSet: Money,
  return: z
    .object({ returnLineItems: z.object({ nodes: z.array(z.object({ returnReasonDefinition: z.object({ name: z.string() }).nullable().optional() })) }) })
    .nullable(),
  refundLineItems: z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        quantity: z.number().int(),
        subtotalSet: Money,
        lineItem: z.object({ id: z.string(), title: z.string(), product: z.object({ title: z.string(), productType: z.string() }).nullable() }),
      }),
    ),
  }),
});
export const OrderNode = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  cancelledAt: z.string().nullable(),
  sourceName: z.string().nullable(),
  discountCodes: z.array(z.string()),
  test: z.boolean(),
  customer: z.object({ id: z.string() }).nullable(),
  customerJourneySummary: z.object({ customerOrderIndex: z.number().int().nullable() }).nullable(),
  totalShippingPriceSet: Money,
  totalTaxSet: Money,
  lineItems: z.object({ pageInfo: PageInfo, nodes: z.array(LineItem) }),
  refunds: z.array(Refund),
});
export type OrderNode = z.infer<typeof OrderNode>;

const ShopData = z.object({ shop: z.object({ name: z.string(), ianaTimezone: z.string(), currencyCode: z.string(), myshopifyDomain: z.string() }) });
const OrdersData = z.object({ orders: z.object({ pageInfo: PageInfo, nodes: z.array(OrderNode) }) });
const OrderLinesData = z.object({ order: z.object({ lineItems: z.object({ pageInfo: PageInfo, nodes: z.array(LineItem) }) }).nullable() });

// ---------------------------------------------------------------- mapping

const amount = (m: { shopMoney: { amount: string } }) => Number(m.shopMoney.amount);
const cents = (x: number) => Math.round(x * 100) / 100;

/** A UTC timestamp as wall-clock time in the store's timezone: 'YYYY-MM-DD HH:MM:SS'. */
export function toLocal(utc: string, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(utc))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Shopify's sourceName, in the channel names the metrics use. */
export function channelOf(sourceName: string | null): string {
  switch (sourceName) {
    case 'web':
      return 'online_store';
    case 'pos':
      return 'pos';
    case 'shopify_draft_order':
      return 'draft_order';
    case 'subscription_contract':
    case 'subscription_contract_checkout_one':
      return 'subscription';
    case null:
    case '':
      return 'other';
    default:
      return /^\d+$/.test(sourceName) ? 'app' : sourceName;
  }
}

export interface MappedOrder {
  order: Row<'orders'>;
  lines: Row<'order_lines'>[];
  refunds: Row<'refunds'>[];
  missingCost: number;
}

export function mapOrder(o: OrderNode, storeId: string, timeZone: string, allLines = o.lineItems.nodes): MappedOrder {
  const createdLocal = toLocal(o.createdAt, timeZone);
  const orderDate = createdLocal.slice(0, 10);
  let missingCost = 0;
  const lines: Row<'order_lines'>[] = allLines.map((l) => {
    const unitCost = l.variant?.inventoryItem.unitCost?.amount;
    if (unitCost === undefined) missingCost++;
    return {
      line_id: l.id,
      order_id: o.id,
      store_id: storeId,
      order_date: orderDate,
      product: l.product?.title ?? l.title,
      product_type: l.product?.productType || '(none)',
      quantity: l.quantity,
      gross_sales: amount(l.originalTotalSet),
      discounts: cents(l.discountAllocations.reduce((s, d) => s + amount(d.allocatedAmountSet), 0)),
      cogs: unitCost === undefined ? 0 : cents(Number(unitCost) * l.quantity),
    };
  });

  const refunds: Row<'refunds'>[] = [];
  for (const r of o.refunds) {
    const date = toLocal(r.createdAt, timeZone).slice(0, 10);
    const reason = r.return?.returnLineItems.nodes[0]?.returnReasonDefinition?.name?.toLowerCase() ?? null;
    if (r.refundLineItems.nodes.length) {
      for (const rl of r.refundLineItems.nodes) {
        refunds.push({
          refund_id: `${r.id}#${rl.id}`, order_id: o.id, store_id: storeId, refund_date: date,
          product: rl.lineItem.product?.title ?? rl.lineItem.title, product_type: rl.lineItem.product?.productType || '(none)',
          amount: amount(rl.subtotalSet), reason,
        });
      }
    } else if (amount(r.totalRefundedSet) > 0) {
      // A refund with no line items (an appeasement, say): order level.
      refunds.push({ refund_id: r.id, order_id: o.id, store_id: storeId, refund_date: date, product: null, product_type: null, amount: amount(r.totalRefundedSet), reason });
    }
  }

  const index = o.customerJourneySummary?.customerOrderIndex;
  return {
    order: {
      order_id: o.id,
      store_id: storeId,
      order_number: o.name,
      created_at: createdLocal,
      order_date: orderDate,
      channel: channelOf(o.sourceName),
      customer_id: o.customer?.id ?? null,
      // Online-store orders carry their position in the customer's history. POS, draft and
      // subscription orders don't; `build` works those out from the customer's earliest order.
      // A guest checkout has no customer and counts as new.
      customer_type: typeof index === 'number' ? (index <= 1 ? 'new' : 'returning') : o.customer ? null : 'new',
      discount_code: o.discountCodes[0] ?? null,
      gross_sales: cents(lines.reduce((s, l) => s + (l.gross_sales ?? 0), 0)),
      discounts: cents(lines.reduce((s, l) => s + (l.discounts ?? 0), 0)),
      shipping: amount(o.totalShippingPriceSet),
      tax: amount(o.totalTaxSet),
      cancelled: o.cancelledAt !== null,
    },
    lines,
    refunds,
    missingCost,
  };
}

const ScopesData = z.object({ currentAppInstallation: z.object({ accessScopes: z.array(z.object({ handle: z.string() })) }) });

/** Before a sync: can this token see the store, and which read scopes is it missing? */
export async function checkShopify(api: GraphQL) {
  const { shop } = await run(api, ShopData, SHOP_QUERY);
  const scopes = (await run(api, ScopesData, SCOPES_QUERY)).currentAppInstallation.accessScopes.map((s) => s.handle);
  // A write scope implies its read scope.
  const has = (s: string) => scopes.includes(s) || scopes.includes(s.replace(/^read_/, 'write_'));
  return { shop, scopes, missing: REQUIRED_SCOPES.filter((s) => !has(s)) };
}

export interface SyncResult {
  rows: Rows;
  shop: z.infer<typeof ShopData>['shop'];
  orders: number;
  /** The latest updatedAt seen: pass it as `updatedSince` next time to fetch only what changed. */
  syncedThrough: string | null;
  warnings: string[];
}

const REFUND_CAP = 5;
const REFUND_LINE_CAP = 20;

/**
 * Every order updated at or after `updatedSince` (a date or an ISO timestamp), so
 * refunds and cancellations on older orders come through too. Test orders are
 * skipped unless asked for.
 */
export async function syncShopify(api: GraphQL, storeId: string, opts: { updatedSince: string; includeTest?: boolean }): Promise<SyncResult> {
  const { shop } = await run(api, ShopData, SHOP_QUERY);
  const rows = { stores: [] as Row<'stores'>[], orders: [] as Row<'orders'>[], order_lines: [] as Row<'order_lines'>[], refunds: [] as Row<'refunds'>[] };
  rows.stores.push({ store_id: storeId, name: shop.name, platform: 'shopify', currency: shop.currencyCode, timezone: shop.ianaTimezone });
  const search = `updated_at:>='${opts.updatedSince}'${opts.includeTest ? '' : ' AND test:false'}`;
  let cursor: string | null = null;
  let missingCost = 0;
  let syncedThrough: string | null = null;
  const capped: string[] = [];

  do {
    const page: z.infer<typeof OrdersData> = await run(api, OrdersData, ORDERS_QUERY, { cursor, query: search });
    for (const o of page.orders.nodes) {
      let lines = o.lineItems.nodes;
      let more = o.lineItems.pageInfo;
      while (more.hasNextPage) {
        const extra: z.infer<typeof OrderLinesData> = await run(api, OrderLinesData, ORDER_LINES_QUERY, { id: o.id, cursor: more.endCursor });
        if (!extra.order) break;
        lines = [...lines, ...extra.order.lineItems.nodes];
        more = extra.order.lineItems.pageInfo;
      }
      if (o.refunds.length >= REFUND_CAP || o.refunds.some((r) => r.refundLineItems.nodes.length >= REFUND_LINE_CAP)) capped.push(o.name);
      const m = mapOrder(o, storeId, shop.ianaTimezone, lines);
      rows.orders.push(m.order);
      rows.order_lines.push(...m.lines);
      rows.refunds.push(...m.refunds);
      missingCost += m.missingCost;
      if (!syncedThrough || o.updatedAt > syncedThrough) syncedThrough = o.updatedAt;
    }
    cursor = page.orders.pageInfo.hasNextPage ? page.orders.pageInfo.endCursor : null;
  } while (cursor);

  const warnings: string[] = [];
  if (missingCost) warnings.push(`${missingCost} line items have no unit cost in Shopify, so their COGS counts as 0 (set Cost per item on those variants).`);
  if (capped.length) {
    warnings.push(`${capped.join(', ')}: ${REFUND_CAP}+ refunds or ${REFUND_LINE_CAP}+ refunded lines; only the first ones were read. Check those orders in Shopify.`);
  }
  return { rows, shop, orders: rows.orders.length, syncedThrough, warnings };
}
