import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importAdsCsv, parseDate, parseNumber } from '../src/connectors/ads-csv.js';
import { ROOT } from './helpers.js';

const file = (name: string) => readFileSync(join(ROOT, 'test/fixtures/ads', name));

describe('Meta Ads Manager export', () => {
  it('reads a daily campaign export, quoted names and blank cells included', () => {
    const r = importAdsCsv(file('meta-ads-daily.csv'), 'tangent-tonic');
    expect(r.platform).toBe('meta');
    expect(r.rows).toHaveLength(5);
    expect(r.rows[1]).toEqual({
      date: '2026-11-17', store_id: 'tangent-tonic', platform: 'meta', campaign: 'Prospecting - Advantage+',
      spend: 523.4, impressions: 40115, clicks: 402, conversions: 6, conversion_value: 388.1,
    });
    expect(r.rows.find((x) => x.campaign === 'Retargeting - DPA' && x.date === '2026-11-17')!.clicks).toBe(0);
    expect(r.rows.some((x) => x.campaign === 'Holiday gift guide, carousel')).toBe(true);
  });

  it('refuses a summary export with one row for the whole week', () => {
    expect(() => importAdsCsv(file('meta-ads-weekly.csv'), 'x')).toThrow('Breakdown → By time → Day');
  });
});

describe('Google Ads report', () => {
  it('reads the UTF-16 tab-separated export, skipping the title and Total rows', () => {
    const r = importAdsCsv(file('google-ads-campaigns.csv'), 'tangent-tonic');
    expect(r.platform).toBe('google');
    expect(r.rows.map((x) => [x.date, x.campaign, x.spend, x.impressions, x.conversion_value])).toEqual([
      ['2026-11-16', 'Brand Search', 41.2, 702, 351.4],
      ['2026-11-16', 'Shopping - PMax', 96.85, 7412, 372.9],
      ['2026-11-17', 'Brand Search', 39.95, 688, 263],
      ['2026-11-17', 'Shopping - PMax', 1012.4, 70118, 3904.15],
      ['2026-11-17', 'Non-brand Search', 0, 0, 0],
    ]);
    expect(r.skipped).toBe(2);
  });
});

describe('cells', () => {
  it('reads the number and date formats the platforms use', () => {
    expect(['1,012.40', '--', '', '$41.20', '12%'].map(parseNumber)).toEqual([1012.4, 0, 0, 41.2, 12]);
    expect(['2026-11-16', 'Nov 16, 2026', 'November 6, 2026', '11/16/2026'].map(parseDate)).toEqual(['2026-11-16', '2026-11-16', '2026-11-06', '2026-11-16']);
    expect(() => parseDate('16.11.2026')).toThrow("Can't read the date");
  });

  it('says what it expected when the file is not an ad export', () => {
    expect(() => importAdsCsv(Buffer.from('order,total\n1,20\n'), 'x')).toThrow('No Meta or Google Ads header found');
  });
});
