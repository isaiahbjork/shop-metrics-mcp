/**
 * Deterministic sample data: 52 weeks (2025-11-24 to 2026-11-22) for three Shopify
 * stores that share one QuickBooks company. Same seed, byte-identical CSVs.
 *
 * Three things go wrong in the last week (2026-W47, Nov 16-22), for the Monday
 * report to find without being told:
 *   - Hearthwood Coffee: the FRIENDS40 influencer code leaks to a coupon site.
 *   - Dew Theory: a bad batch of SPF 40 Fluid comes back as refunds.
 *   - Tangent Tonic: a Meta prospecting budget is set to roughly 3x by mistake.
 * And one wholesale account, Blue Fern Market, stops paying in August.
 */
import { addDays, daysBetween, isoWeekday } from '../dates.js';
import type { Row, Rows } from '../warehouse/schema.js';
import { STORES, type Product, type StoreProfile } from './catalog.js';
import { Random } from './random.js';

export const SAMPLE_START = '2025-11-24';
export const SAMPLE_END = '2026-11-22';
const SEED = 20261123;
const DAYS = daysBetween(SAMPLE_START, SAMPLE_END) + 1;

const LEAK = { start: '2026-11-16', end: '2026-11-22', code: 'FRIENDS40', extraPerDay: 15 };
const SPF_BATCH = { ordersFrom: '2026-10-19', ordersTo: '2026-11-15', refundFrom: '2026-11-16', refundTo: '2026-11-22', rate: 0.38 };
const META_TYPO = { start: '2026-11-17', end: '2026-11-22', budget: 3.2, roas: 0.75 };
const BLUE_FERN_STOPS = '2026-08-01';

const BFCM: Record<string, number> = {
  '2025-11-24': 1.2, '2025-11-25': 1.2, '2025-11-26': 1.3, '2025-11-27': 1.15,
  '2025-11-28': 2.7, '2025-11-29': 1.9, '2025-11-30': 1.6, '2025-12-01': 2.3, '2025-12-02': 1.3,
};

const RETURN_REASONS = [
  { reason: 'unwanted', w: 45 },
  { reason: 'not as described', w: 20 },
  { reason: 'defective', w: 15 },
  { reason: 'wrong item', w: 10 },
  { reason: 'other', w: 10 },
];

const cents = (x: number) => Math.round(x * 100) / 100;
const between = (d: string, from: string, to: string) => d >= from && d <= to;

/** Monthly factors are anchored on the 15th and interpolated, so demand never jumps at a month boundary. */
function season(profile: StoreProfile, date: string): number {
  const year = +date.slice(0, 4);
  const month = +date.slice(5, 7) - 1;
  const anchor = (y: number, m: number) => `${y + Math.floor(m / 12)}-${String(((m % 12) + 12) % 12 + 1).padStart(2, '0')}-15`;
  const here = anchor(year, month);
  const [a, b] = date >= here ? [month, month + 1] : [month - 1, month];
  const from = anchor(year, a);
  const to = anchor(year, b);
  const t = daysBetween(from, date) / daysBetween(from, to);
  const f = (m: number) => profile.season[((m % 12) + 12) % 12]!;
  return f(a) * (1 - t) + f(b) * t;
}

/** Expected demand multiplier for a day, before noise. */
function demand(profile: StoreProfile, date: string, day: number): number {
  const trend = 0.88 + (0.24 * day) / DAYS;
  return trend * season(profile, date) * profile.weekday[isoWeekday(date) - 1]! * (BFCM[date] ?? 1);
}

function expectedAov(profile: StoreProfile): number {
  const w = profile.products.reduce((s, p) => s + p.weight, 0);
  const avgPrice = profile.products.reduce((s, p) => s + p.price * p.weight, 0) / w;
  return avgPrice * 1.54 * 1.24 * 0.93;
}

function productWeight(p: Product, date: string): number {
  return p.weight * (p.months?.[+date.slice(5, 7)] ?? 1);
}

function discountFor(profile: StoreProfile, date: string, channel: string, isNew: boolean, rng: Random) {
  if (channel === 'subscription') return { code: null, pct: 0.1 };
  if (channel === 'pos') return { code: null, pct: 0 };
  if (between(date, '2025-11-28', '2025-12-01') && rng.chance(0.65)) return { code: 'BFCM25', pct: 0.25 };
  if (between(date, '2025-11-24', '2025-11-27') && rng.chance(0.3)) return { code: 'BFCM25', pct: 0.25 };
  if (profile.id !== 'tangent-tonic' && between(date, '2025-12-02', '2025-12-20') && rng.chance(0.18))
    return { code: 'HOLIDAY15', pct: 0.15 };
  if (profile.id === 'tangent-tonic' && between(date, '2026-07-01', '2026-07-14') && rng.chance(0.2))
    return { code: 'SUMMER15', pct: 0.15 };
  if (isNew && rng.chance(0.25)) return { code: 'WELCOME10', pct: 0.1 };
  return { code: null, pct: 0 };
}

interface StoreRows {
  orders: Row<'orders'>[];
  order_lines: Row<'order_lines'>[];
  refunds: Row<'refunds'>[];
  ad_spend: Row<'ad_spend'>[];
}

function generateStore(profile: StoreProfile, rng: Random): StoreRows {
  const out: StoreRows = { orders: [], order_lines: [], refunds: [], ad_spend: [] };
  const customers: string[] = [];
  let orderNumber = 1001;
  let customerNumber = 1;
  const aov = expectedAov(profile);
  const subscriptionProducts = profile.products.filter((p) =>
    ['Single Origin', 'Blend', 'Serum', 'Cleanser', 'Sparkling tonic', 'Bundle'].includes(p.type) && p.price >= 17,
  );
  const leakProducts = profile.products.filter((p) => p.price <= 24);

  const placeOrder = (date: string, opts: { channel?: string; forceNew?: boolean; code?: { code: string; pct: number } } = {}) => {
    const channel = opts.channel ?? rng.weighted(Object.keys(profile.channels), (c) => profile.channels[c]!);
    const pNew = channel === 'subscription' ? 0.04 : channel === 'pos' ? 0.22 : 0.36;
    const isNew = opts.forceNew || customers.length < 40 || rng.chance(pNew);
    let customer: string;
    if (isNew) {
      customer = `${profile.id}-c${String(customerNumber++).padStart(5, '0')}`;
      customers.push(customer);
    } else customer = rng.pick(customers);

    const orderId = `${profile.id}-${orderNumber}`;
    const discount = opts.code ?? discountFor(profile, date, channel, isNew, rng);
    const lineCount = channel === 'subscription' || opts.code ? 1 : rng.weighted([1, 2, 3], (k) => [0.58, 0.3, 0.12][k - 1]!);
    const pool = channel === 'subscription' ? subscriptionProducts : opts.code ? leakProducts : profile.products;
    const chosen: Product[] = [];
    while (chosen.length < lineCount) {
      const p = rng.weighted(pool, (x) => productWeight(x, date));
      if (!chosen.includes(p)) chosen.push(p);
    }

    let gross = 0;
    let disc = 0;
    chosen.forEach((p, i) => {
      const qty = opts.code ? 1 : rng.weighted([1, 2, 3], (q) => [0.8, 0.16, 0.04][q - 1]!);
      const lineGross = cents(p.price * qty);
      const lineDisc = cents(lineGross * discount.pct);
      gross += lineGross;
      disc += lineDisc;
      const lineId = `${orderId}-${i + 1}`;
      out.order_lines.push({
        line_id: lineId, order_id: orderId, store_id: profile.id, order_date: date, product: p.title,
        product_type: p.type, quantity: qty, gross_sales: lineGross, discounts: lineDisc, cogs: cents(p.cost * qty),
      });

      const spfBatch = p.title === 'SPF 40 Fluid' && between(date, SPF_BATCH.ordersFrom, SPF_BATCH.ordersTo);
      if (spfBatch && rng.chance(SPF_BATCH.rate)) {
        const span = daysBetween(SPF_BATCH.refundFrom, SPF_BATCH.refundTo);
        out.refunds.push({
          refund_id: `${lineId}-r`, order_id: orderId, store_id: profile.id,
          refund_date: addDays(SPF_BATCH.refundFrom, rng.int(0, span)), product: p.title, product_type: p.type,
          amount: cents(lineGross - lineDisc), reason: 'defective',
        });
      } else if (rng.chance(profile.refundRate * (isNew ? 1.3 : 0.85))) {
        const refundDate = addDays(date, rng.int(4, 21));
        if (refundDate <= SAMPLE_END) {
          const partial = qty > 1 && rng.chance(0.5);
          out.refunds.push({
            refund_id: `${lineId}-r`, order_id: orderId, store_id: profile.id, refund_date: refundDate,
            product: p.title, product_type: p.type, amount: cents((lineGross - lineDisc) / (partial ? qty : 1)),
            reason: rng.weighted(RETURN_REASONS, (r) => r.w).reason,
          });
        }
      }
    });

    const shipping = channel === 'pos' || gross - disc >= profile.freeShippingOver ? 0 : 6;
    const hour = rng.weighted([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22], (h) => (h >= 19 && h <= 21 ? 1.6 : h < 9 ? 0.6 : 1));
    const time = `${String(hour).padStart(2, '0')}:${String(rng.int(0, 59)).padStart(2, '0')}:${String(rng.int(0, 59)).padStart(2, '0')}`;
    out.orders.push({
      order_id: orderId, store_id: profile.id, order_number: `#${orderNumber}`, created_at: `${date} ${time}`,
      order_date: date, channel, customer_id: customer, customer_type: isNew ? 'new' : 'returning',
      discount_code: discount.code, gross_sales: cents(gross), discounts: cents(disc), shipping,
      tax: cents((gross - disc + shipping) * 0.07), cancelled: rng.chance(0.006),
    });
    orderNumber++;
  };

  for (let day = 0; day < DAYS; day++) {
    const date = addDays(SAMPLE_START, day);
    const expected = demand(profile, date, day);
    const actual = expected * rng.jitter(0.07);
    const n = rng.poisson(profile.ordersPerDay * actual);
    const boost = BFCM[date] ?? 1; // the Black Friday lift is all online, first-time and returning shoppers
    for (let i = 0; i < n; i++) placeOrder(date, rng.chance(1 - 1 / boost) ? { channel: 'online_store' } : {});

    if (profile.id === 'hearthwood') {
      // FRIENDS40 belongs to one creator's audience: a trickle of orders, until it leaks.
      const leaked = between(date, LEAK.start, LEAK.end);
      const extra = date >= '2026-09-01' ? rng.poisson(leaked ? LEAK.extraPerDay : 0.4) : 0;
      for (let i = 0; i < extra; i++) placeOrder(date, { channel: 'online_store', forceNew: true, code: { code: LEAK.code, pct: 0.4 } });
    }

    // Ad budgets follow the season and the trend, not the day-to-day noise.
    const budget = profile.adShare * profile.ordersPerDay * aov * (expected / profile.weekday[isoWeekday(date) - 1]!);
    for (const c of profile.campaigns) {
      const typo = profile.id === 'tangent-tonic' && c.name.startsWith('Prospecting') && between(date, META_TYPO.start, META_TYPO.end);
      const spend = cents(budget * c.share * rng.jitter(0.06) * (typo ? META_TYPO.budget : 1));
      const roas = c.roas * rng.jitter(0.16) * Math.sqrt(actual / expected) * (typo ? META_TYPO.roas : 1);
      const value = cents(spend * roas);
      const impressions = Math.round((spend / c.cpm) * 1000 * rng.jitter(0.08));
      const conversions = value / aov;
      out.ad_spend.push({
        date, store_id: profile.id, platform: c.platform, campaign: c.name, spend, impressions,
        clicks: Math.round(impressions * c.ctr * rng.jitter(0.1)),
        conversions: c.platform === 'google' ? Math.round(conversions * 10) / 10 : Math.round(conversions),
        conversion_value: value,
      });
    }
  }
  return out;
}

function generateReceivables(rng: Random): { invoices: Row<'invoices'>[]; invoice_payments: Row<'invoice_payments'>[] } {
  const drafts: { store: StoreProfile; account: string; date: string; total: number; terms: number; payLag: number }[] = [];
  for (const store of STORES) {
    for (const a of store.wholesale) {
      for (let day = rng.int(0, a.every - 1); day < DAYS; day += a.every + rng.int(-1, 1)) {
        const date = addDays(SAMPLE_START, day);
        drafts.push({ store, account: a.name, date, total: cents(a.min + rng.next() * (a.max - a.min)), terms: a.terms, payLag: a.payLag });
      }
    }
  }
  drafts.sort((x, y) => (x.date === y.date ? x.account.localeCompare(y.account) : x.date.localeCompare(y.date)));

  const invoices: Row<'invoices'>[] = [];
  const payments: { invoice_id: string; txn_date: string; amount: number }[] = [];
  let blueFernPartial = false;
  drafts.forEach((d, i) => {
    const id = String(130 + i);
    const due = addDays(d.date, d.terms);
    invoices.push({ invoice_id: id, store_id: d.store.id, customer: d.account, doc_number: String(1001 + i), txn_date: d.date, due_date: due, total: d.total });

    if (d.account === 'Blue Fern Market' && d.date >= BLUE_FERN_STOPS) {
      // One partial payment on the oldest unpaid invoice, then nothing.
      if (!blueFernPartial) payments.push({ invoice_id: id, txn_date: '2026-10-06', amount: cents(d.total * 0.4) });
      blueFernPartial = true;
      return;
    }
    const paid = addDays(due, Math.round(rng.normal(d.payLag, 4)));
    if (rng.chance(0.08)) {
      const first = cents(d.total * 0.6);
      if (paid <= SAMPLE_END) payments.push({ invoice_id: id, txn_date: paid, amount: first });
      const rest = addDays(paid, rng.int(10, 20));
      if (rest <= SAMPLE_END) payments.push({ invoice_id: id, txn_date: rest, amount: cents(d.total - first) });
    } else if (paid <= SAMPLE_END) payments.push({ invoice_id: id, txn_date: paid, amount: d.total });
  });

  payments.sort((x, y) => x.txn_date.localeCompare(y.txn_date) || +x.invoice_id - +y.invoice_id);
  return {
    invoices,
    invoice_payments: payments.map((p, i) => ({ payment_id: String(4001 + i), ...p })),
  };
}

export function generateSample(): Rows {
  const rows: Required<Pick<Rows, 'stores' | 'orders' | 'order_lines' | 'refunds' | 'ad_spend'>> = {
    stores: [], orders: [], order_lines: [], refunds: [], ad_spend: [],
  };
  STORES.forEach((profile, i) => {
    rows.stores.push({ store_id: profile.id, name: profile.name, platform: 'shopify', currency: 'USD', timezone: profile.timezone });
    const r = generateStore(profile, new Random(SEED + i * 7919));
    rows.orders.push(...r.orders);
    rows.order_lines.push(...r.order_lines);
    rows.refunds.push(...r.refunds.sort((a, b) => a.refund_date!.localeCompare(b.refund_date!) || a.refund_id!.localeCompare(b.refund_id!)));
    rows.ad_spend.push(...r.ad_spend);
  });
  return { ...rows, ...generateReceivables(new Random(SEED + 104729)) };
}
