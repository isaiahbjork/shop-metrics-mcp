/**
 * Staging files: every connector writes plain CSVs, one folder per source run,
 * and `build` loads them all. A person can open any file to see exactly what a
 * connector produced.
 *
 *   data/live/shopify-hearthwood/orders.csv
 *   data/live/quickbooks/invoices.csv
 *   data/live/meta-hearthwood/ad_spend.csv
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { toCsv } from '../csv.js';
import { SCHEMA, TABLES, type Rows, type TableName } from './schema.js';

export function writeStaging(dir: string, rows: Rows, opts: { gzip?: boolean } = {}): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const table of TABLES) {
    const data = rows[table];
    if (!data?.length) continue;
    const csv = toCsv(Object.keys(SCHEMA[table].columns), dedupe(table, data));
    const file = join(dir, `${table}.csv${opts.gzip ? '.gz' : ''}`);
    writeFileSync(file, opts.gzip ? gzipSync(csv, { level: 9 }) : csv);
    written.push(file);
  }
  return written;
}

/** Last row wins for a repeated key, matching how `build` treats rows across files. */
function dedupe<T extends TableName>(table: T, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const key = SCHEMA[table].key as readonly string[];
  const byKey = new Map<string, Record<string, unknown>>();
  for (const r of rows) byKey.set(key.map((k) => String(r[k])).join('\u0000'), r);
  return [...byKey.values()];
}
