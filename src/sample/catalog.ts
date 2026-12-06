/**
 * The three stores in the sample data. Catalogs, prices and unit costs come from
 * three Shopify development stores built alongside this project; demand curves,
 * ad budgets and wholesale accounts are generated, with their settings here.
 */

export interface Product {
  title: string;
  type: string;
  price: number;
  cost: number;
  /** Relative popularity. */
  weight: number;
  /** Optional month-of-year (1-12) multipliers on popularity. */
  months?: Partial<Record<number, number>>;
}

export interface Campaign {
  platform: 'meta' | 'google';
  name: string;
  /** Share of the store's ad budget. */
  share: number;
  /** Typical platform-reported ROAS. */
  roas: number;
  cpm: number;
  ctr: number;
}

export interface WholesaleAccount {
  name: string;
  /** Days between invoices. */
  every: number;
  min: number;
  max: number;
  terms: number;
  /** Mean days paid after the due date (negative = early). */
  payLag: number;
}

export interface StoreProfile {
  id: string;
  name: string;
  timezone: string;
  /** Mean orders per day before seasonality. */
  ordersPerDay: number;
  /** Order mix by channel. */
  channels: Record<string, number>;
  /** Monthly demand multipliers, January = index 0. Interpolated between mid-months. */
  season: number[];
  /** Monday-first weekday multipliers. */
  weekday: number[];
  freeShippingOver: number;
  refundRate: number;
  /** Ad spend as a share of expected net sales. */
  adShare: number;
  campaigns: Campaign[];
  products: Product[];
  wholesale: WholesaleAccount[];
}

export const STORES: StoreProfile[] = [
  {
    id: 'hearthwood',
    name: 'Hearthwood Coffee',
    timezone: 'America/New_York',
    ordersPerDay: 34,
    channels: { online_store: 0.55, subscription: 0.35, pos: 0.1 },
    season: [0.86, 0.9, 0.95, 0.97, 0.98, 0.93, 0.9, 0.92, 1.0, 1.04, 1.06, 1.3],
    weekday: [1.1, 1.05, 1.0, 1.0, 0.95, 0.9, 1.0],
    freeShippingOver: 40,
    refundRate: 0.015,
    adShare: 0.17,
    campaigns: [
      { platform: 'meta', name: 'Prospecting - Advantage+', share: 0.38, roas: 2.4, cpm: 11, ctr: 0.011 },
      { platform: 'meta', name: 'Retargeting - DPA', share: 0.17, roas: 5.6, cpm: 16, ctr: 0.018 },
      { platform: 'google', name: 'Brand Search', share: 0.1, roas: 9.5, cpm: 60, ctr: 0.09 },
      { platform: 'google', name: 'Shopping - PMax', share: 0.35, roas: 3.9, cpm: 14, ctr: 0.012 },
    ],
    products: [
      { title: 'Ethiopia Guji Hambela', type: 'Single Origin', price: 22, cost: 8.36, weight: 14 },
      { title: 'Kenya Nyeri Gatomboya AA', type: 'Single Origin', price: 24, cost: 9.12, weight: 10 },
      { title: 'Colombia Huila El Mirador', type: 'Single Origin', price: 19, cost: 7.22, weight: 13 },
      { title: 'Guatemala Huehuetenango La Libertad', type: 'Single Origin', price: 18, cost: 6.84, weight: 9 },
      { title: 'Hearthside House Blend', type: 'Blend', price: 17, cost: 6.46, weight: 22 },
      { title: 'The Tasting Flight', type: 'Sampler', price: 24, cost: 9.5, weight: 6, months: { 12: 2.2 } },
      { title: 'The Pour-Over Kit', type: 'Brew Gear', price: 64, cost: 29, weight: 3, months: { 11: 1.6, 12: 3 } },
      { title: 'Hand Burr Grinder', type: 'Brew Gear', price: 65, cost: 28, weight: 2.5, months: { 11: 1.6, 12: 3 } },
      { title: 'Unbleached Cone Filters, 100', type: 'Brew Gear', price: 8, cost: 2.4, weight: 7 },
      { title: 'Fern Hill Stoneware Mug', type: 'Brew Gear', price: 22, cost: 9, weight: 4, months: { 12: 2.4 } },
    ],
    wholesale: [
      { name: 'Juniper & Rye Cafe', every: 7, min: 380, max: 720, terms: 30, payLag: -3 },
      { name: 'Lowlight Coffee Bar', every: 7, min: 300, max: 560, terms: 30, payLag: 2 },
      { name: 'Grove Street Bakery', every: 14, min: 260, max: 480, terms: 15, payLag: 4 },
      { name: 'Asheville Food Co-op', every: 14, min: 640, max: 1180, terms: 30, payLag: 9 },
      { name: 'The Reading Room Cafe', every: 14, min: 220, max: 410, terms: 30, payLag: 0 },
    ],
  },
  {
    id: 'dew-theory',
    name: 'Dew Theory',
    timezone: 'America/Los_Angeles',
    ordersPerDay: 26,
    channels: { online_store: 0.8, subscription: 0.2 },
    season: [1.04, 0.96, 1.1, 1.05, 1.08, 1.1, 1.1, 1.05, 0.98, 0.98, 1.04, 1.24],
    weekday: [1.08, 1.02, 0.98, 0.97, 0.95, 0.94, 1.06],
    freeShippingOver: 50,
    refundRate: 0.032,
    adShare: 0.22,
    campaigns: [
      { platform: 'meta', name: 'Prospecting - Advantage+', share: 0.42, roas: 2.2, cpm: 13, ctr: 0.01 },
      { platform: 'meta', name: 'UGC Creative Test', share: 0.12, roas: 1.6, cpm: 12, ctr: 0.009 },
      { platform: 'meta', name: 'Retargeting - DPA', share: 0.14, roas: 5.1, cpm: 18, ctr: 0.017 },
      { platform: 'google', name: 'Brand Search', share: 0.08, roas: 10.5, cpm: 58, ctr: 0.1 },
      { platform: 'google', name: 'Shopping - PMax', share: 0.24, roas: 3.4, cpm: 15, ctr: 0.011 },
    ],
    products: [
      { title: 'Oat Milk Cleanser', type: 'Cleanser', price: 28, cost: 6.72, weight: 16 },
      { title: 'Ceramide Serum', type: 'Serum', price: 46, cost: 11.04, weight: 18 },
      { title: 'Barrier Cream', type: 'Moisturiser', price: 38, cost: 9.12, weight: 15, months: { 1: 1.3, 2: 1.3, 12: 1.2 } },
      { title: 'SPF 40 Fluid', type: 'Sunscreen', price: 34, cost: 8.16, weight: 11, months: { 5: 1.6, 6: 1.9, 7: 1.9, 8: 1.5, 12: 0.6, 1: 0.6 } },
      { title: 'Overnight Mask', type: 'Mask', price: 42, cost: 10.08, weight: 7 },
      { title: 'The Routine', type: 'Bundle', price: 124, cost: 29.76, weight: 4, months: { 11: 1.5, 12: 2.6 } },
      { title: 'The Repair Duo', type: 'Bundle', price: 74, cost: 17.76, weight: 4, months: { 12: 1.8 } },
      { title: 'Ceramide Serum Travel Size', type: 'Serum', price: 16, cost: 3.84, weight: 5 },
      { title: '7-Day Trial Kit', type: 'Kit', price: 24, cost: 5.76, weight: 6 },
    ],
    wholesale: [
      { name: 'Saltwater Spa', every: 28, min: 520, max: 980, terms: 30, payLag: 1 },
      { name: 'Petal & Pine Boutique', every: 28, min: 380, max: 760, terms: 30, payLag: 6 },
      { name: 'Kinfolk Wellness Studio', every: 21, min: 300, max: 640, terms: 30, payLag: -2 },
      { name: 'Linden Apothecary', every: 28, min: 640, max: 1260, terms: 45, payLag: 3 },
    ],
  },
  {
    id: 'tangent-tonic',
    name: 'Tangent Tonic',
    timezone: 'America/Chicago',
    ordersPerDay: 19,
    channels: { online_store: 0.7, subscription: 0.3 },
    season: [0.8, 0.8, 0.88, 0.98, 1.15, 1.38, 1.46, 1.36, 1.14, 0.98, 0.92, 0.88],
    weekday: [0.96, 0.95, 0.98, 1.06, 1.1, 1.0, 0.95],
    freeShippingOver: 45,
    refundRate: 0.02,
    adShare: 0.2,
    campaigns: [
      { platform: 'meta', name: 'Prospecting - Advantage+', share: 0.4, roas: 2.3, cpm: 10, ctr: 0.012 },
      { platform: 'meta', name: 'Retargeting - DPA', share: 0.15, roas: 5.0, cpm: 15, ctr: 0.017 },
      { platform: 'google', name: 'Brand Search', share: 0.1, roas: 8.8, cpm: 55, ctr: 0.085 },
      { platform: 'google', name: 'Shopping - PMax', share: 0.25, roas: 3.6, cpm: 13, ctr: 0.012 },
      { platform: 'google', name: 'Non-brand Search', share: 0.1, roas: 2.0, cpm: 48, ctr: 0.05 },
    ],
    products: [
      { title: 'Blood Orange Yuzu', type: 'Sparkling tonic', price: 19, cost: 6.65, weight: 14 },
      { title: 'Grapefruit Rosemary', type: 'Sparkling tonic', price: 19, cost: 6.65, weight: 12 },
      { title: 'Lime Ginger', type: 'Sparkling tonic', price: 19, cost: 6.65, weight: 13 },
      { title: 'Cherry Cola Bitters', type: 'Sparkling tonic', price: 19, cost: 6.65, weight: 9 },
      { title: 'Variety pack', type: 'Sparkling tonic', price: 36, cost: 12.6, weight: 12 },
      { title: 'Build-a-box (12 cans)', type: 'Bundle', price: 36, cost: 12.6, weight: 8 },
      { title: '4-can sampler', type: 'Sparkling tonic', price: 14, cost: 4.9, weight: 7 },
      { title: 'The can glass', type: 'Accessory', price: 14, cost: 4.2, weight: 2, months: { 12: 2.5 } },
    ],
    wholesale: [
      { name: 'Blue Fern Market', every: 14, min: 820, max: 1460, terms: 30, payLag: 5 },
      { name: 'Northside Grocers', every: 14, min: 960, max: 2280, terms: 30, payLag: 3 },
      { name: 'Corner Pantry Co.', every: 21, min: 540, max: 980, terms: 30, payLag: 11 },
      { name: 'Harvest Moon Market', every: 14, min: 700, max: 1340, terms: 30, payLag: -1 },
    ],
  },
];
