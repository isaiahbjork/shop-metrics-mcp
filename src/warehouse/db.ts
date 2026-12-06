import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { existsSync } from 'node:fs';

export type Params = Record<string, string | number | boolean>;
export type ResultRow = Record<string, string | number | boolean | null>;

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|FLOAT|DOUBLE|DECIMAL)/;

export class QueryTimeout extends Error {}

/**
 * The warehouse as the query side sees it. The file is opened READ_ONLY, so no
 * statement from this process can change data, whatever SQL reaches it.
 */
export class Warehouse {
  private constructor(
    readonly path: string,
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection,
    private readonly timeoutMs: number,
  ) {}

  static async open(path: string, opts: { timeoutMs?: number } = {}): Promise<Warehouse> {
    if (path !== ':memory:' && !existsSync(path)) {
      throw new Error(`No warehouse at ${path}. Build one first: \`npx shop-metrics build --sample\` (sample data) or \`npx shop-metrics build\` (synced data).`);
    }
    const instance = await DuckDBInstance.create(path, path === ':memory:' ? {} : { access_mode: 'READ_ONLY' });
    return new Warehouse(path, instance, await instance.connect(), opts.timeoutMs ?? 10_000);
  }

  async query(sql: string, params: Params = {}): Promise<ResultRow[]> {
    const timer = setTimeout(() => this.conn.interrupt(), this.timeoutMs);
    try {
      const reader = await this.conn.runAndReadAll(sql, params);
      const numeric = reader
        .columnNames()
        .filter((_, i) => NUMERIC.test(reader.columnTypes()[i]!.toString()));
      return reader.getRowObjectsJson().map((row) => {
        const out = row as ResultRow;
        for (const c of numeric) if (out[c] !== null) out[c] = Number(out[c]);
        return out;
      });
    } catch (err) {
      if (err instanceof Error && /interrupt/i.test(err.message)) {
        throw new QueryTimeout(`Query took longer than ${this.timeoutMs} ms and was stopped.`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.conn.closeSync();
    this.instance.closeSync();
  }
}
