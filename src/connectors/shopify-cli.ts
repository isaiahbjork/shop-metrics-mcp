/**
 * Runs the connector's queries through `shopify store execute` instead of HTTP,
 * using the Shopify CLI's own store login. Handy for a quick look at a store
 * you already work on without creating a custom app token. The CLI refuses
 * mutations unless --allow-mutations is passed, and this never passes it.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SHOPIFY_API_VERSION, ShopifyError, type GraphQL, type GraphQLResponse } from './shopify.js';

const exec = promisify(execFile);

/** The CLI prints progress lines, then one JSON document: the response, or {"error": {...}} wrapping it. */
export function parseCliOutput(stdout: string): GraphQLResponse {
  const start = stdout.search(/^\{\s*$|^\{"error"/m);
  if (start < 0) throw new ShopifyError(`Unexpected Shopify CLI output: ${stdout.slice(-400)}`);
  const doc = JSON.parse(stdout.slice(start)) as GraphQLResponse & { error?: { message?: string; details?: GraphQLResponse } };
  if (doc.error) {
    if (doc.error.details?.errors) return doc.error.details;
    throw new ShopifyError(`Shopify CLI: ${doc.error.message ?? 'failed'}`);
  }
  return doc;
}

export function cliTransport(opts: { shop: string; cli?: string; version?: string }): GraphQL {
  const cli = opts.cli ?? process.env.SHOPIFY_CLI ?? 'shopify';
  return async (query, variables = {}) => {
    if (/^\s*mutation\b/.test(query)) throw new ShopifyError('This connector is read-only; it does not send mutations.');
    const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-cli-'));
    try {
      writeFileSync(join(dir, 'q.graphql'), query);
      writeFileSync(join(dir, 'v.json'), JSON.stringify(variables));
      const args = ['store', 'execute', '-s', opts.shop, '--no-input', '-j', '--version', opts.version ?? SHOPIFY_API_VERSION,
        '--query-file', join(dir, 'q.graphql'), '--variable-file', join(dir, 'v.json')];
      const { stdout } = await exec(cli, args, { env: { ...process.env, CI: '1' }, maxBuffer: 64 * 1024 * 1024 }).catch(
        (err: { stdout?: string; message: string }) => {
          if (err.stdout) return { stdout: err.stdout };
          throw new ShopifyError(`Could not run the Shopify CLI (${cli}): ${err.message}`);
        },
      );
      return parseCliOutput(stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
