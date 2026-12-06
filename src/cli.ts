#!/usr/bin/env node
/**
 * shop-metrics: one entry point for the warehouse, the MCP server, the report
 * and the connectors. Output for people goes to stdout; logs go to stderr, which
 * keeps stdout clean for the MCP stdio transport.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { importAdsCsv, type Platform } from './connectors/ads-csv.js';
import { QuickBooksClient, syncQuickBooks } from './connectors/quickbooks.js';
import { adminApi, checkShopify, syncShopify, type GraphQL } from './connectors/shopify.js';
import { cliTransport } from './connectors/shopify-cli.js';
import { loadStores, shopifyTokenEnv } from './connectors/stores.js';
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

Connectors (write staging CSVs to data/live; then run build)
  check shopify [--store id] [--via-cli]   Can the token see the store? Which read scopes are missing?
  sync shopify [--store id] [--since 2025-11-24] [--via-cli] [--include-test]
  sync quickbooks [--since 2025-11-24]     Invoices and payments, for AR aging
  import-ads <export.csv> --store id [--platform meta|google]

Ask (the same answers the MCP tools give)
  list                             List the metrics
  ask <metric> [--by d1,d2] [--period P] [--compare previous_period|same_period_last_year|none]
               [--grain day|week|month] [--filter dim=value ...]
  movers [--period P] [--by store]  What moved, scored against the previous 8 periods
  explain <metric> [--period P] [--filter dim=value ...]

Monday report
  report [--week 2026-W47] [--out out] [--email a@x.com,b@y.com]
                                   Write out/report-<week>.html (+ .json); with --email, send it over SMTP_URL
  record [--week 2026-W47] [--model claude-sonnet-5-5]
                                   One live Claude call that writes the summary to recordings/ (needs ANTHROPIC_API_KEY)

MCP server
  serve                            stdio (Claude Desktop, Claude Code)
  serve --http [--port 3333] [--host 127.0.0.1]   Streamable HTTP; needs SHOP_METRICS_HTTP_TOKEN

Environment: SHOP_METRICS_WAREHOUSE, SHOP_METRICS_METRICS, SHOP_METRICS_AS_OF, SHOP_METRICS_AUDIT_LOG (or "off").
Periods: 2026-W47, 2026-11, 2026-Q3, 2026, 2026-10-01..2026-10-31, last_week, last_month, last_28_days, ...`;

function oneYearAgo(): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString().slice(0, 10);
}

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
      store: { type: 'string' },
      since: { type: 'string' },
      'via-cli': { type: 'boolean' },
      'include-test': { type: 'boolean' },
      platform: { type: 'string' },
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
    case 'check':
    case 'sync': {
      const what = args[0];
      const live = join(ROOT, 'data/live');
      const since = o.since ?? oneYearAgo();
      if (what === 'shopify') {
        const stores = loadStores(join(ROOT, 'stores.yml')).stores.filter((st) => st.shopify && (!o.store || st.id === o.store));
        if (!stores.length) throw new UserError(o.store ? `No Shopify store '${o.store}' in stores.yml.` : 'No Shopify stores in stores.yml.');
        for (const st of stores) {
          const shop = st.shopify!.shop;
          const api: GraphQL = o['via-cli'] ? cliTransport({ shop }) : adminApi({ shop, token: process.env[shopifyTokenEnv(st.id)] ?? '' });
          if (command === 'check') {
            const c = await checkShopify(api);
            print(`${st.id}: ${c.shop.name} (${c.shop.myshopifyDomain}, ${c.shop.ianaTimezone}, ${c.shop.currencyCode})`);
            print(c.missing.length ? `  missing scopes: ${c.missing.join(', ')}` : '  all read scopes present');
            continue;
          }
          // Incremental by default: from the last sync's high-water mark, else --since, else a year back.
          const dir = join(live, `shopify-${st.id}`);
          const mark = join(dir, '.synced-through');
          const from = o.since ?? (existsSync(mark) ? readFileSync(mark, 'utf8').trim() : since);
          const r = await syncShopify(api, st.id, { updatedSince: from, includeTest: o['include-test'] });
          const files = writeStaging(dir, r.rows, { merge: true });
          if (r.syncedThrough) writeFileSync(mark, r.syncedThrough);
          print(`${st.id}: ${r.orders} orders updated since ${from} -> ${files.length} files in data/live/shopify-${st.id}`);
          for (const w of r.warnings) print(`  warning: ${w}`);
        }
        return;
      }
      if (what === 'quickbooks' && command === 'sync') {
        const qbo = loadStores(join(ROOT, 'stores.yml')).quickbooks;
        if (!qbo) throw new UserError('Add a quickbooks section to stores.yml first.');
        const tokenFile = join(live, 'quickbooks/.refresh-token');
        const client = new QuickBooksClient(
          {
            realmId: process.env.QBO_REALM_ID ?? '',
            clientId: process.env.QBO_CLIENT_ID ?? '',
            clientSecret: process.env.QBO_CLIENT_SECRET ?? '',
            refreshToken: existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : (process.env.QBO_REFRESH_TOKEN ?? ''),
            environment: qbo.environment,
          },
          {
            onRefreshToken: (t) => {
              mkdirSync(join(live, 'quickbooks'), { recursive: true });
              writeFileSync(tokenFile, t, { mode: 0o600 });
            },
          },
        );
        const r = await syncQuickBooks(client, { by: qbo.store_by, stores: qbo.stores, default: qbo.default_store }, { since });
        writeStaging(join(live, 'quickbooks'), r.rows, { merge: true });
        print(`QuickBooks: ${r.counts.invoices} invoices, ${r.counts.payments} payments since ${since} -> data/live/quickbooks`);
        for (const w of r.warnings) print(`  warning: ${w}`);
        return;
      }
      throw new UserError(`Use \`${command} shopify\`${command === 'sync' ? ' or `sync quickbooks`' : ''}.`);
    }
    case 'import-ads': {
      const file = args[0];
      if (!file || !o.store) throw new UserError('import-ads <export.csv> --store <store id>');
      const r = importAdsCsv(readFileSync(file), o.store, o.platform as Platform | undefined);
      const dir = join(ROOT, 'data/live', `${r.platform}-${o.store}`);
      writeStaging(dir, { ad_spend: r.rows }, { merge: true });
      const dates = r.rows.map((x) => x.date!).sort();
      print(`${r.platform}: ${r.rows.length} day-campaign rows (${dates[0]} to ${dates.at(-1)}) -> data/live/${r.platform}-${o.store}`);
      return;
    }
    case 'list':
      return withEngine(cfg, async (e) => print(presentList(await e.listMetrics())));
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
  // Messages are written to be read; stacks only when asked for.
  console.error(process.env.DEBUG || !(err instanceof Error) ? err : err.message);
  process.exit(1);
});
