import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { existsSync, statSync } from 'node:fs';

export type Params = Record<string, string | number | boolean>;
export type ResultRow = Record<string, string | number | boolean | null>;

const NUMERIC = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|FLOAT|DOUBLE|DECIMAL)/;

export class QueryTimeout extends Error {}

/**
 * The warehouse as the query side sees it. The file is opened READ_ONLY, so no
 * statement from this process can change data, whatever SQL reaches it.
 *
 * `build` swaps in a new file by rename; the next query notices the new inode
 * and reopens, so a long-running server picks up fresh data without a restart.
 * `generation` counts those reopens, for callers that cache anything derived
 * from the data (the engine's as-of date and coverage).
 */
export class Warehouse {
  private instance!: DuckDBInstance;
  private conn!: DuckDBConnection;
  private inode = 0;
  /** Bumped every time the file is (re)opened. */
  generation = 0;

  private constructor(
    readonly path: string,
    private readonly timeoutMs: number,
  ) {}

  static async open(path: string, opts: { timeoutMs?: number } = {}): Promise<Warehouse> {
    const w = new Warehouse(path, opts.timeoutMs ?? 10_000);
    await w.connect();
    return w;
  }

  private async connect(): Promise<void> {
    if (!existsSync(this.path)) {
      throw new Error(
        `No warehouse at ${this.path}. Build one first: \`node dist/cli.js build --sample\` (sample data) ` +
          'or `node dist/cli.js build` (synced data).',
      );
    }
    this.inode = statSync(this.path).ino;
    this.instance = await DuckDBInstance.create(this.path, { access_mode: 'READ_ONLY' });
    this.conn = await this.instance.connect();
    this.generation++;
  }

  /** Reopen if `build` has swapped in a new file since the last query. */
  async reopenIfSwapped(): Promise<void> {
    if (existsSync(this.path) && statSync(this.path).ino !== this.inode) {
      this.close();
      await this.connect();
    }
  }

  async query(sql: string, params: Params = {}): Promise<ResultRow[]> {
    await this.reopenIfSwapped();
    const timer = setTimeout(() => this.conn.interrupt(), this.timeoutMs);
    try {
      const reader = await this.conn.runAndReadAll(sql, params);
      const types = reader.columnTypes();
      const numeric = reader.columnNames().filter((_, i) => NUMERIC.test(types[i]!.toString()));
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
