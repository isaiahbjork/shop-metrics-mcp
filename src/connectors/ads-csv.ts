/**
 * Ad spend from the CSV exports people already download: Meta Ads Manager and
 * Google Ads reports, broken down by day and campaign. Handles the quirks of
 * real exports: Google's title rows and "Total:" rows, its UTF-16 tab-separated
 * "Excel" variant, thousands separators, "--" for empty cells, and both ISO and
 * "Nov 16, 2026" dates.
 */
import { parseCsv } from '../csv.js';
import type { Row } from '../warehouse/schema.js';

export class AdsCsvError extends Error {}

export type Platform = 'meta' | 'google';

/** Bytes to text: UTF-16LE when the file starts with its byte-order mark, else UTF-8. */
export function decode(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  return bytes.toString('utf8').replace(/^﻿/, '');
}

const COLUMNS = {
  meta: {
    date: ['Day', 'Reporting starts'],
    end: ['Reporting ends'],
    campaign: ['Campaign name'],
    spend: [/^Amount spent( \([A-Z]{3}\))?$/],
    impressions: ['Impressions'],
    clicks: ['Link clicks', 'Clicks (all)'],
    conversions: ['Purchases', 'Website purchases', 'Results'],
    value: ['Purchases conversion value', 'Website purchases conversion value'],
  },
  google: {
    date: ['Day', 'Date'],
    end: [],
    campaign: ['Campaign'],
    spend: ['Cost'],
    impressions: ['Impr.', 'Impressions'],
    clicks: ['Clicks'],
    conversions: ['Conversions'],
    value: ['Conv. value', 'Conversion value'],
  },
} satisfies Record<Platform, Record<string, (string | RegExp)[]>>;

function find(header: string[], names: (string | RegExp)[]): number {
  for (const n of names) {
    const i = header.findIndex((h) => (typeof n === 'string' ? h.trim().toLowerCase() === n.toLowerCase() : n.test(h.trim())));
    if (i >= 0) return i;
  }
  return -1;
}

export function detectPlatform(header: string[]): Platform | null {
  if (find(header, COLUMNS.meta.spend) >= 0 && find(header, COLUMNS.meta.campaign) >= 0) return 'meta';
  if (find(header, COLUMNS.google.spend) >= 0 && find(header, COLUMNS.google.campaign) >= 0) return 'google';
  return null;
}

const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

export function parseDate(s: string): string {
  const t = s.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return t;
  m = /^([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4})$/.exec(t);
  if (m && MONTHS[m[1]!.toLowerCase()]) return `${m[3]}-${MONTHS[m[1]!.toLowerCase()]}-${m[2]!.padStart(2, '0')}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t); // US exports
  if (m) return `${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`;
  throw new AdsCsvError(`Can't read the date '${s}'. Expected 2026-11-16 or Nov 16, 2026.`);
}

export function parseNumber(s: string | undefined): number {
  const t = (s ?? '').trim();
  if (t === '' || t === '--' || t === '-') return 0;
  const n = Number(t.replace(/[$€£,\s%]/g, ''));
  if (!Number.isFinite(n)) throw new AdsCsvError(`Can't read the number '${s}'.`);
  return n;
}

export interface ImportResult {
  platform: Platform;
  rows: Row<'ad_spend'>[];
  skipped: number;
}

export function importAdsCsv(bytes: Buffer, storeId: string, platform?: Platform): ImportResult {
  const text = decode(bytes);
  const firstLines = text.split(/\r?\n/, 5).join('\n');
  const delimiter = (firstLines.match(/\t/g)?.length ?? 0) > (firstLines.match(/,/g)?.length ?? 0) ? '\t' : ',';
  const table = parseCsv(text, delimiter);

  // Google puts a report title and a date range above the header; find the header row.
  const headerAt = table.findIndex((r) => detectPlatform(r) !== null);
  if (headerAt < 0) throw new AdsCsvError('No Meta or Google Ads header found. Expected columns like "Campaign name, Day, Amount spent (USD)" or "Day, Campaign, Cost".');
  const header = table[headerAt]!;
  const p = platform ?? detectPlatform(header)!;
  const cols = COLUMNS[p];
  const idx = Object.fromEntries(Object.entries(cols).map(([k, names]) => [k, find(header, names)])) as Record<keyof typeof cols, number>;
  for (const k of ['date', 'campaign', 'spend'] as const) {
    if (idx[k] < 0) throw new AdsCsvError(`The ${p} export has no ${k} column (looked for ${cols[k].join(' / ')}).`);
  }

  const byKey = new Map<string, Row<'ad_spend'>>();
  let skipped = 0;
  for (const r of table.slice(headerAt + 1)) {
    const dateCell = r[idx.date]?.trim() ?? '';
    const campaign = r[idx.campaign]?.trim() ?? '';
    if (!dateCell || !campaign || /^total/i.test(dateCell) || /^total/i.test(campaign) || dateCell === ' --') {
      skipped++;
      continue;
    }
    if (idx.end >= 0 && r[idx.end] && r[idx.end]!.trim() !== dateCell) {
      throw new AdsCsvError('This Meta export covers more than one day per row. Export with Breakdown → By time → Day.');
    }
    const date = parseDate(dateCell);
    const key = `${date}\u0000${campaign}`;
    const prev = byKey.get(key);
    const add = (a: number | null | undefined, b: number) => Math.round(((a ?? 0) + b) * 100) / 100;
    byKey.set(key, {
      date,
      store_id: storeId,
      platform: p,
      campaign,
      spend: add(prev?.spend, parseNumber(r[idx.spend])),
      impressions: add(prev?.impressions, idx.impressions >= 0 ? parseNumber(r[idx.impressions]) : 0),
      clicks: add(prev?.clicks, idx.clicks >= 0 ? parseNumber(r[idx.clicks]) : 0),
      conversions: add(prev?.conversions, idx.conversions >= 0 ? parseNumber(r[idx.conversions]) : 0),
      conversion_value: add(prev?.conversion_value, idx.value >= 0 ? parseNumber(r[idx.value]) : 0),
    });
  }
  if (!byKey.size) throw new AdsCsvError('The export has a header but no rows.');
  return { platform: p, rows: [...byKey.values()], skipped };
}
