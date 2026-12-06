/**
 * Staging files: every connector writes plain CSVs, one folder per source run,
 * and `build` loads them all. A person can open any file to see exactly what a
 * connector produced.
 *
 *   data/live/shopify-hearthwood/orders.csv
 *   data/live/quickbooks/invoices.csv
 *   data/live/meta-hearthwood/ad_spend.csv
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseCsv, toCsv } from '../csv.js';
import { SCHEMA, TABLES, type Rows, type TableName } from './schema.js';

/**
 * Writes one CSV per table. With `merge`, rows already in the folder are kept
 * and rows with the same key are replaced, so an incremental sync adds to what
 * the last one wrote.
 */
export function writeStaging(dir: string, rows: Rows, opts: { gzip?: boolean; merge?: boolean } = {}): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const table of TABLES) {
    const data = rows[table];
    if (!data?.length) continue;
    const columns = Object.keys(SCHEMA[table].columns);
    const existing = opts.merge ? readStaging(join(dir, `${table}.csv`), columns) : [];
    const csv = toCsv(columns, dedupe(table, [...existing, ...data]));
    const file = join(dir, `${table}.csv${opts.gzip ? '.gz' : ''}`);
    writeFileSync(file, opts.gzip ? gzipSync(csv, { level: 9 }) : csv);
    written.push(file);
  }
  return written;
}

function readStaging(file: string, columns: string[]): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  const [header, ...body] = parseCsv(readFileSync(file, 'utf8'));
  if (!header || header.join(',') !== columns.join(',')) throw new Error(`${file} has different columns than the schema; move it aside and sync again.`);
  return body.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] === '' ? null : r[i]])));
}

/** Last row wins for a repeated key, matching how `build` treats rows across files. */
function dedupe<T extends TableName>(table: T, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const key = SCHEMA[table].key as readonly string[];
  const byKey = new Map<string, Record<string, unknown>>();
  for (const r of rows) byKey.set(key.map((k) => String(r[k])).join('\u0000'), r);
  return [...byKey.values()];
}
