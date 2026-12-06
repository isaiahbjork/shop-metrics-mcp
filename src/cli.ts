#!/usr/bin/env node
/**
 * shop-metrics: one entry point for the warehouse, the MCP server, the report
 * and the connectors. Output for people goes to stdout; logs go to stderr, which
 * keeps stdout clean for the MCP stdio transport.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig, loadDotEnv, ROOT, type Config } from './config.js';
import { MetricsEngine, UserError } from './metrics/engine.js';
import { startHttp } from './mcp/http.js';
import { presentExplain, presentList, presentMetric, presentMovers } from './mcp/present.js';
import { createServer, VERSION } from './mcp/server.js';
import { sendReport } from './report/email.js';
import { renderReportHtml, renderReportText } from './report/html.js';
import { recordNarrative, replayNarrative } from './report/narrative.js';
import { buildWeeklyReport } from './report/weekly.js';
import { generateSample } from './sample/generate.js';
import { buildWarehouse } from './warehouse/build.js';
import { writeStaging } from './warehouse/staging.js';

const HELP = `shop-metrics ${VERSION}: ask Claude about your store's numbers, with the SQL beside every answer.

Warehouse
  build [--sample]                 Load staging CSVs into warehouse.duckdb (data/live, or data/sample with --sample)
  sample                           Regenerate the sample data in data/sample (deterministic)

Ask (the same answers the MCP tools give)
  list                             List the metrics
  ask <metric> [--by d1,d2] [--period P] [--compare previous_period|same_period_last_year|none]
               [--grain day|week|month] [--filter dim=value ...]
  movers [--period P] [--by store]  What moved, scored against the previous 8 periods
  explain <metric> [--period P] [--filter dim=value ...]

Monday report
  report [--week 2026-W47] [--out out] [--email a@x.com,b@y.com]
                                   Write out/report-<week>.html (+ .json); with --email, send it over SMTP_URL
  record [--week 2026-W47] [--model claude-opus-5-5]
                                   One live Claude call that writes the summary to recordings/ (needs ANTHROPIC_API_KEY)

MCP server
  serve                            stdio (Claude Desktop, Claude Code)
  serve --http [--port 3333] [--host 127.0.0.1]   Streamable HTTP; needs SHOP_METRICS_HTTP_TOKEN

Environment: SHOP_METRICS_WAREHOUSE, SHOP_METRICS_METRICS, SHOP_METRICS_AS_OF, SHOP_METRICS_AUDIT_LOG (or "off").
Periods: 2026-W47, 2026-11, 2026-Q3, 2026, 2026-10-01..2026-10-31, last_week, last_month, last_28_days, ...`;

async function withEngine<T>(cfg: Config, fn: (e: MetricsEngine) => Promise<T>): Promise<T> {
  const engine = await MetricsEngine.open({ warehouse: cfg.warehouse, metrics: cfg.metrics, asOf: cfg.asOf });
  try {
    return await fn(engine);
  } finally {
    engine.close();
  }
}

function filtersFrom(values: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values ?? []) {
    const i = v.indexOf('=');
    if (i < 1) throw new UserError(`--filter takes dim=value, got '${v}'`);
    out[v.slice(0, i)] = v.slice(i + 1);
  }
  return out;
}

export async function main(argv: string[]): Promise<void> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      sample: { type: 'boolean' },
      by: { type: 'string' },
      period: { type: 'string' },
      compare: { type: 'string' },
      grain: { type: 'string' },
      filter: { type: 'string', multiple: true },
      http: { type: 'boolean' },
      port: { type: 'string', default: '3333' },
      host: { type: 'string', default: '127.0.0.1' },
      week: { type: 'string' },
      out: { type: 'string', default: 'out' },
      email: { type: 'string' },
      model: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...args] = positionals;
  if (!command || o.help) return void console.log(HELP);

  loadDotEnv();
  const cfg = loadConfig();
  const print = (s: string) => console.log(s);

  switch (command) {
    case 'sample': {
      const files = writeStaging(join(ROOT, 'data/sample'), generateSample(), { gzip: true });
      return print(`Wrote ${files.length} files to data/sample.`);
    }
    case 'build': {
      const dirs = [join(ROOT, o.sample ? 'data/sample' : 'data/live')];
      const s = await buildWarehouse(dirs, cfg.warehouse);
      print(`Built ${s.path} from ${s.files.length} files. Orders cover ${s.coverage.from} to ${s.coverage.to}.`);
      for (const [t, n] of Object.entries(s.rows)) print(`  ${t.padEnd(17)} ${n.toLocaleString('en-US')}`);
      for (const w of s.warnings) print(`  warning: ${w}`);
      return;
    }
    case 'list':
      return withEngine(cfg, async (e) => print(presentList(e.listMetrics())));
    case 'ask': {
      if (!args[0]) throw new UserError('ask needs a metric name. Try `shop-metrics list`.');
      const name = args[0];
      return withEngine(cfg, async (e) =>
        print(
          presentMetric(
            await e.metric({
              name,
              by: o.by ? o.by.split(',').map((s) => s.trim()) : [],
              period: o.period,
              compare_to: (o.compare as 'previous_period' | undefined) ?? (o.grain ? 'none' : undefined),
              grain: (o.grain as 'week' | undefined) ?? null,
              filters: filtersFrom(o.filter),
            }),
          ),
        ),
      );
    }
    case 'movers':
      return withEngine(cfg, async (e) => print(presentMovers(await e.topMovers({ period: o.period, by: o.by ?? 'store' }), e)));
    case 'explain': {
      if (!args[0]) throw new UserError('explain needs a metric name.');
      const name = args[0];
      return withEngine(cfg, async (e) => print(presentExplain(await e.explain({ name, period: o.period, filters: filtersFrom(o.filter) }))));
    }
    case 'report':
      return withEngine(cfg, async (e) => {
        const report = await buildWeeklyReport(e, { week: o.week });
        const narrative = replayNarrative(report, join(ROOT, 'recordings'));
        const out = resolve(o.out!);
        mkdirSync(out, { recursive: true });
        const html = renderReportHtml(report, narrative);
        const file = join(out, `report-${report.week.label}.html`);
        writeFileSync(file, html);
        writeFileSync(join(out, `report-${report.week.label}.json`), JSON.stringify({ ...report, narrative }, null, 2) + '\n');
        print(report.summary.headline);
        print(`Wrote ${file}`);
        print(narrative.source === 'recording' ? `Summary: recorded by ${narrative.recording.model}.` : `Summary: template. ${narrative.reason}`);
        if (o.email) {
          const id = await sendReport({
            from: process.env.REPORT_FROM ?? 'reports@localhost',
            to: o.email.split(',').map((x) => x.trim()).filter(Boolean),
            subject: `Monday report, week of ${report.week.start}: ${narrative.summary.headline}`,
            html,
            text: renderReportText(report, narrative),
          });
          print(`Emailed (${id}).`);
        }
      });
    case 'record':
      return withEngine(cfg, async (e) => {
        if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
          throw new UserError('record makes one paid Claude API call: set ANTHROPIC_API_KEY in .env first. Reports work without it (template summary).');
        }
        const report = await buildWeeklyReport(e, { week: o.week });
        const rec = await recordNarrative(report, join(ROOT, 'recordings'), { model: o.model });
        print(`Recorded recordings/narrative-${rec.week}.json: ${rec.usage.input_tokens} input + ${rec.usage.output_tokens} output tokens, $${rec.cost_usd}.`);
        print(rec.summary.headline);
      });
    case 'serve': {
      const engine = await MetricsEngine.open({ warehouse: cfg.warehouse, metrics: cfg.metrics, asOf: cfg.asOf });
      if (o.http) {
        if (!cfg.httpToken) throw new UserError('serve --http needs SHOP_METRICS_HTTP_TOKEN (24+ characters, e.g. `openssl rand -hex 24`).');
        const port = Number(o.port);
        await startHttp(engine, { host: o.host!, port, token: cfg.httpToken, auditLog: cfg.auditLog });
        console.error(`[shop-metrics] MCP over HTTP at http://${o.host}:${port}/mcp (data as of ${engine.asOf})`);
        return;
      }
      await createServer(engine, { auditLog: cfg.auditLog, transport: 'stdio' }).connect(new StdioServerTransport());
      console.error(`[shop-metrics] MCP over stdio, warehouse ${cfg.warehouse}, data as of ${engine.asOf}`);
      return;
    }
    default:
      throw new UserError(`Unknown command '${command}'. Run \`shop-metrics --help\`.`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof UserError || (err instanceof Error && /^(No warehouse|Bad environment|.*is not valid)/.test(err.message)) ? err.message : err);
  process.exit(1);
});
