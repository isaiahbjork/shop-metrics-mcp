/**
 * End to end: start the server exactly as claude_desktop_config.json says
 * (node dist/cli.js serve, over stdio), connect a real MCP client, call every
 * tool. Then the same over Streamable HTTP with a bearer token.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MetricsEngine } from '../src/metrics/engine.js';
import { startHttp } from '../src/mcp/http.js';
import { METRICS, ROOT, sampleWarehouse } from './helpers.js';

type Text = { content: { type: string; text: string }[]; isError?: boolean; structuredContent?: any };
let warehouse: string;

beforeAll(async () => {
  execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { cwd: ROOT, stdio: 'inherit' });
  warehouse = await sampleWarehouse();
});

describe('stdio, as Claude Desktop runs it', () => {
  let client: Client;
  let audit: string;

  beforeAll(async () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, 'claude_desktop_config.json'), 'utf8')).mcpServers['shop-metrics'];
    const args = (cfg.args as string[]).map((a) => a.replace('/ABSOLUTE/PATH/TO/shop-metrics-mcp', ROOT));
    expect(existsSync(args[0]!)).toBe(true);
    audit = join(dirname(warehouse), 'audit.jsonl');
    client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: cfg.command === 'node' ? process.execPath : cfg.command,
        args,
        env: { ...(process.env as Record<string, string>), SHOP_METRICS_WAREHOUSE: warehouse },
        stderr: 'pipe',
      }),
    );
  });
  afterAll(async () => client?.close());

  it('offers four read-only tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['explain', 'list_metrics', 'metric', 'top_movers']);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
  });

  it('answers a metric question with the numbers and the SQL', async () => {
    const r = (await client.callTool({ name: 'metric', arguments: { name: 'net_sales', by: ['store'], period: '2026-W47' } })) as Text;
    const text = r.content[0]!.text;
    expect(text).toContain('| Dew Theory | $14,478 | $16,299 | -$1,821 (-11.2%) |');
    expect(text).toContain('```sql\nWITH sales_totals AS');
    expect(r.structuredContent.rows).toHaveLength(3);
  });

  it('explains a move', async () => {
    const r = (await client.callTool({ name: 'explain', arguments: { name: 'refund_rate', period: '2026-W47', filters: { store: 'Dew Theory' } } })) as Text;
    expect(r.content[0]!.text).toContain('Largest driver: product = SPF 40 Fluid');
    // The model gets the total's statement and a count, not a dozen statements it can't run.
    expect(r.structuredContent.sql).toHaveLength(1);
    expect(r.structuredContent.sql_statements).toBeGreaterThan(5);
  });

  it('ranks what moved', async () => {
    const r = (await client.callTool({ name: 'top_movers', arguments: { period: '2026-W47' } })) as Text;
    expect(r.structuredContent.movers.filter((m: any) => m.unusual)).toHaveLength(8);
  });

  it('returns mistakes as tool errors the model can act on', async () => {
    const r = (await client.callTool({ name: 'metric', arguments: { name: 'aov', by: ['product'] } })) as Text;
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain('can be split by: store, channel');
    const bad = (await client.callTool({ name: 'metric', arguments: { name: 'revenue' } })) as Text;
    expect(bad.isError).toBe(true); // rejected by the input schema: only defined metric names
  });

  it('writes every call to the audit log, with its SQL', async () => {
    const lines = readFileSync(audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const metricCall = lines.find((l) => l.tool === 'metric' && l.ok);
    expect(metricCall).toMatchObject({ transport: 'stdio', args: { name: 'net_sales' }, rows: 3 });
    expect(metricCall.sql[0]).toContain('WITH sales_totals AS');
    expect(lines.some((l) => l.ok === false && /isn't a dimension/.test(l.error))).toBe(true);
  });
});

describe('Streamable HTTP', () => {
  const token = 'test-token-0123456789abcdef0123';
  let engine: MetricsEngine;
  let http: Server;
  let url: URL;

  beforeAll(async () => {
    engine = await MetricsEngine.open({ warehouse, metrics: METRICS });
    http = await startHttp(engine, { host: '127.0.0.1', port: 0, token, auditLog: null });
    const addr = http.address();
    url = new URL(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/mcp`);
  });
  afterAll(() => {
    http?.close();
    engine?.close();
  });

  it('rejects a request without the token', async () => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('serves the same tools to a client with the token', async () => {
    const client = new Client({ name: 'e2e-http', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const r = (await client.callTool({ name: 'metric', arguments: { name: 'orders', period: '2026-W47', compare_to: 'none' } })) as Text;
    expect(r.structuredContent.rows[0].value).toBe(778);
    await client.close();
  });
});

afterAll(() => {
  if (warehouse) rmSync(dirname(warehouse), { recursive: true, force: true });
});
