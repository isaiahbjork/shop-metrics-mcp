import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { toCsv } from '../src/csv.js';
import { generateSample } from '../src/sample/generate.js';
import { SCHEMA, TABLES } from '../src/warehouse/schema.js';
import { ROOT } from './helpers.js';

describe('sample data', () => {
  it('is what the generator produces: the committed files are reproducible', () => {
    const rows = generateSample();
    for (const table of TABLES) {
      const committed = gunzipSync(readFileSync(join(ROOT, 'data/sample', `${table}.csv.gz`))).toString('utf8');
      expect(toCsv(Object.keys(SCHEMA[table].columns), rows[table]!), table).toBe(committed);
    }
  });

  it('covers 52 full weeks for three stores', () => {
    const rows = generateSample();
    const dates = rows.orders!.map((o) => o.order_date!).sort();
    expect([dates[0], dates.at(-1)]).toEqual(['2025-11-24', '2026-11-22']);
    expect(rows.stores!.map((s) => s.name)).toEqual(['Hearthwood Coffee', 'Dew Theory', 'Tangent Tonic']);
  });
});
