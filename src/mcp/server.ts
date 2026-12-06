/**
 * The MCP server: four read-only tools over the metrics layer. Claude picks the
 * metric, dimensions and period; the server compiles the SQL from metrics.yml,
 * runs it on a read-only warehouse, and returns the numbers with the SQL.
 */
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { UserError, type MetricsEngine } from '../metrics/engine.js';
import { PERIOD_HELP } from '../metrics/periods.js';
import { presentExplain, presentList, presentMetric, presentMovers } from './present.js';

export const VERSION = '0.1.0';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export interface ServerOptions {
  /** JSONL file: one line per tool call (arguments, SQL, row count, time, error). */
  auditLog: string | null;
  transport: 'stdio' | 'http';
}

/**
 * top_movers and explain run one statement per metric and dimension. Clients such as
 * Claude Code hand the model the structured result, where those statements were
 * half to four fifths of the payload; the model can't run them, so it gets the first `keep` and a
 * count. The text answer shows the same ones, and the audit log keeps every statement.
 */
function trimSql<T extends { sql: string[] }>(answer: T, keep: number): Omit<T, 'sql'> & { sql: string[]; sql_statements: number } {
  return { ...answer, sql: answer.sql.slice(0, keep), sql_statements: answer.sql.length };
}

export function createServer(engine: MetricsEngine, opts: ServerOptions): McpServer {
  const server = new McpServer(
    { name: 'shop-metrics', version: VERSION },
    {
      instructions:
        'Read-only metrics for the business: Shopify sales, ad spend from Meta and Google, and QuickBooks receivables. ' +
        'Call list_metrics first to see the defined metrics and how each can be split. Every answer includes the SQL that ran; ' +
        'quote numbers from the answer exactly, and say which period and comparison they cover.',
    },
  );
  const metricNames = Object.keys(engine.defs.metrics) as [string, ...string[]];
  const dimensionNames = [...new Set(Object.values(engine.defs.metrics).flatMap((m) => m.dimensions))] as [string, ...string[]];
  const metric = z.enum(metricNames).describe('A metric name from list_metrics.');
  const period = z.string().default('last_week').describe(PERIOD_HELP);
  const filters = z
    .record(z.string(), z.string())
    .optional()
    .describe(`Exact dimension values to keep, e.g. {"store": "Dew Theory"}. Keys are dimensions (${dimensionNames.join(', ')}).`);

  const call = <A>(tool: string, run: (args: A) => Promise<{ text: string; data: object; sql: string[]; rows?: number }>) =>
    async (args: A) => {
      const started = Date.now();
      try {
        const out = await run(args);
        audit({ tool, args, ok: true, ms: Date.now() - started, rows: out.rows, sql: out.sql });
        return { content: [{ type: 'text' as const, text: out.text }], structuredContent: out.data as Record<string, unknown> };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        audit({ tool, args, ok: false, ms: Date.now() - started, error: message });
        if (!(err instanceof UserError)) console.error(`[shop-metrics] ${tool} failed:`, err);
        return { isError: true, content: [{ type: 'text' as const, text: err instanceof UserError ? message : `Internal error: ${message}` }] };
      }
    };

  const audit = (entry: Record<string, unknown>) => {
    if (!opts.auditLog) return;
    try {
      appendFileSync(opts.auditLog, `${JSON.stringify({ ts: new Date().toISOString(), transport: opts.transport, ...entry })}\n`);
    } catch (err) {
      console.error(`[shop-metrics] could not write audit log ${opts.auditLog}:`, (err as Error).message);
    }
  };

  server.registerTool(
    'list_metrics',
    {
      title: 'List metrics',
      description: 'Every defined metric with its definition, format and the dimensions it can be split by, plus the period syntax and data coverage.',
      annotations: READ_ONLY,
    },
    call('list_metrics', async () => {
      const l = await engine.listMetrics();
      return { text: presentList(l), data: l, sql: [] };
    }),
  );

  server.registerTool(
    'metric',
    {
      title: 'Get a metric',
      description:
        'One metric for a period, optionally split by up to two dimensions and compared with an earlier period, or as a time series (grain). ' +
        'Returns the numbers and the exact SQL that produced them.',
      inputSchema: {
        name: metric,
        by: z.array(z.enum(dimensionNames)).max(2).default([]).describe('Dimensions to split by (0-2). Each metric lists the ones it supports.'),
        period,
        compare_to: z.enum(['previous_period', 'same_period_last_year', 'none']).default('previous_period'),
        grain: z.enum(['day', 'week', 'month']).optional().describe('Return a series over the period instead of one total. Use with compare_to "none".'),
        filters,
      },
      annotations: READ_ONLY,
    },
    call('metric', async (a: { name: string; by: string[]; period: string; compare_to: 'previous_period' | 'same_period_last_year' | 'none'; grain?: 'day' | 'week' | 'month'; filters?: Record<string, string> }) => {
      const answer = await engine.metric({ ...a, compare_to: a.grain ? 'none' : a.compare_to });
      return { text: presentMetric(answer), data: answer, sql: [answer.sql], rows: answer.rows.length };
    }),
  );

  server.registerTool(
    'top_movers',
    {
      title: 'What moved',
      description:
        'Which metrics moved most in a period, per segment (by store by default), each scored against its own previous 8 periods with a robust z-score. ' +
        'Flags the unusual moves the Monday report would flag.',
      inputSchema: {
        period,
        compare_to: z.enum(['previous_period', 'same_period_last_year']).default('previous_period'),
        by: z.enum(dimensionNames).nullable().default('store').describe('Segment to rank within, or null for business-wide totals.'),
        metrics: z.array(metric).optional().describe('Defaults to the Monday report set.'),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: READ_ONLY,
    },
    call('top_movers', async (a: { period: string; compare_to: 'previous_period' | 'same_period_last_year'; by: string | null; metrics?: string[]; limit: number }) => {
      const answer = await engine.topMovers(a);
      return { text: presentMovers(answer, engine), data: trimSql(answer, 2), sql: answer.sql, rows: answer.movers.length };
    }),
  );

  server.registerTool(
    'explain',
    {
      title: 'Explain a change',
      description:
        "Why a metric changed between two periods: each segment's contribution in every dimension (contributions add up to the total), " +
        'split into rate and mix for ratios, plus which part of a ratio moved and what drove that part.',
      inputSchema: {
        name: metric,
        period,
        compare_to: z.enum(['previous_period', 'same_period_last_year']).default('previous_period'),
        filters,
      },
      annotations: READ_ONLY,
    },
    call('explain', async (a: { name: string; period: string; compare_to: 'previous_period' | 'same_period_last_year'; filters?: Record<string, string> }) => {
      const answer = await engine.explain(a);
      return { text: presentExplain(answer), data: trimSql(answer, 1), sql: answer.sql, rows: answer.drivers.length };
    }),
  );

  return server;
}
