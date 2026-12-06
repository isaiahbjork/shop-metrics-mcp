/**
 * Streamable HTTP transport for remote clients. Stateless (every request gets a
 * fresh server object; the engine and warehouse are shared), behind a bearer
 * token compared in constant time. Binds to 127.0.0.1 unless told otherwise;
 * put it behind TLS and your own sign-in before exposing it.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { MetricsEngine } from '../metrics/engine.js';
import { createServer } from './server.js';

export interface HttpOptions {
  host: string;
  port: number;
  token: string;
  auditLog: string | null;
}

const MAX_BODY = 1_000_000;

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('Request body too large');
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
}

export function startHttp(engine: MetricsEngine, opts: HttpOptions): Promise<Server> {
  const local = opts.host === '127.0.0.1' || opts.host === 'localhost';
  const port = () => (http.address() as AddressInfo).port;
  const http = createHttpServer(async (req, res) => {
    const send = (status: number, body: object) => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/healthz') return send(200, { ok: true, as_of: engine.asOf });
    if (url.pathname !== '/mcp') return send(404, { error: 'Not found. The MCP endpoint is /mcp.' });
    if (!authorized(req, opts.token)) {
      res.setHeader('www-authenticate', 'Bearer');
      return send(401, { error: 'Missing or wrong bearer token.' });
    }
    if (req.method !== 'POST') return send(405, { error: 'This server is stateless: POST JSON-RPC to /mcp.' });

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (err) {
      return send(400, { error: (err as Error).message });
    }
    const server = createServer(engine, { auditLog: opts.auditLog, transport: 'http' });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      // Local only: refuse requests whose Host header isn't this machine (DNS rebinding).
      ...(local ? { enableDnsRebindingProtection: true, allowedHosts: ['127.0.0.1', 'localhost'].map((h) => `${h}:${port()}`) } : {}),
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error('[shop-metrics] http request failed:', err);
      if (!res.headersSent) send(500, { error: 'Internal error' });
    }
  });
  return new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port, opts.host, () => resolve(http));
  });
}
