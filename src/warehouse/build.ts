/**
 * Builds warehouse.duckdb from staging CSVs. The new file is written next to the
 * old one and renamed into place, so a running MCP server never sees half a load.
 */
import { DuckDBInstance } from '@duckdb/node-api';
import { existsSync, globSync, renameSync, rmSync } from 'node:fs';
import { SCHEMA, TABLES, ddl, type TableName } from './schema.js';

export interface BuildSummary {
  path: string;
  rows: Record<TableName, number>;
  files: string[];
  coverage: { from: string | null; to: string | null };
  warnings: string[];
}

/** Orders a connector couldn't classify: new if it's the customer's earliest order we have, else returning. */
const FILL_CUSTOMER_TYPE = `
  UPDATE orders SET customer_type = f.t
  FROM (SELECT order_id,
               CASE WHEN row_number() OVER (PARTITION BY store_id, customer_id ORDER BY created_at, order_id) = 1
                    THEN 'new' ELSE 'returning' END AS t
        FROM orders WHERE customer_id IS NOT NULL) f
  WHERE orders.order_id = f.order_id AND orders.customer_type IS NULL`;

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

export function stagingFiles(dirs: string[], table: TableName): string[] {
  return dirs.flatMap((dir) => globSync(`**/${table}.csv{,.gz}`, { cwd: dir }).sort().map((f) => `${dir}/${f}`));
}

export async function buildWarehouse(dirs: string[], out: string): Promise<BuildSummary> {
  const missing = dirs.filter((d) => !existsSync(d));
  if (missing.length) throw new Error(`Staging folder not found: ${missing.join(', ')}`);

  const tmp = `${out}.building`;
  rmSync(tmp, { force: true });
  rmSync(`${tmp}.wal`, { force: true });
  const instance = await DuckDBInstance.create(tmp);
  const conn = await instance.connect();
  const files: string[] = [];
  const rows = {} as Record<TableName, number>;

  try {
    for (const table of TABLES) {
      await conn.run(ddl(table));
      const columns = Object.entries(SCHEMA[table].columns).map(([c, t]) => `${quote(c)}: ${quote(t)}`).join(', ');
      for (const file of stagingFiles(dirs, table)) {
        // INSERT OR REPLACE: a re-sync of the same order replaces the earlier copy.
        await conn.run(
          `INSERT OR REPLACE INTO ${table} SELECT * FROM read_csv(${quote(file)}, header = true, auto_detect = false, ` +
            `nullstr = '', columns = {${columns}})`,
        );
        files.push(file);
      }
      if (table === 'orders') await conn.run(FILL_CUSTOMER_TYPE);
      const count = await conn.runAndReadAll(`SELECT count(*)::INTEGER AS n FROM ${table}`);
      rows[table] = Number(count.getRowObjectsJson()[0]!.n);
    }

    const warnings: string[] = [];
    const orphans = await conn.runAndReadAll(`
      SELECT 'orders' AS t, count(*)::INTEGER AS n FROM orders WHERE store_id NOT IN (SELECT store_id FROM stores)
      UNION ALL SELECT 'order_lines', count(*)::INTEGER FROM order_lines WHERE order_id NOT IN (SELECT order_id FROM orders)
      UNION ALL SELECT 'ad_spend', count(*)::INTEGER FROM ad_spend WHERE store_id NOT IN (SELECT store_id FROM stores)
      UNION ALL SELECT 'invoices', count(*)::INTEGER FROM invoices WHERE store_id NOT IN (SELECT store_id FROM stores)`);
    for (const r of orphans.getRowObjectsJson()) {
      if (Number(r.n) > 0) warnings.push(`${r.n} ${r.t} rows point at a store or order that isn't loaded.`);
    }
    const cov = await conn.runAndReadAll(`SELECT min(order_date)::VARCHAR AS f, max(order_date)::VARCHAR AS t FROM orders`);
    const c = cov.getRowObjectsJson()[0]!;
    await conn.run('CHECKPOINT');
    conn.closeSync();
    instance.closeSync();
    renameSync(tmp, out);
    return { path: out, rows, files, coverage: { from: (c.f as string) ?? null, to: (c.t as string) ?? null }, warnings };
  } catch (err) {
    conn.closeSync();
    instance.closeSync();
    rmSync(tmp, { force: true });
    throw err;
  }
}
