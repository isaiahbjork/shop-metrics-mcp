/**
 * stores.yml: which stores to sync and how QuickBooks invoices map to them.
 * Secrets never go here; they come from the environment (.env):
 *   SHOPIFY_TOKEN_<STORE_ID>   Admin API access token, e.g. SHOPIFY_TOKEN_DEW_THEORY
 *   QBO_REALM_ID, QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_REFRESH_TOKEN
 */
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const StoresFile = z
  .object({
    stores: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'use lowercase letters, digits and dashes'),
            shopify: z.object({ shop: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/, 'must be a myshopify.com domain') }).strict().optional(),
          })
          .strict(),
      )
      .min(1),
    quickbooks: z
      .object({
        environment: z.enum(['production', 'sandbox']).default('production'),
        store_by: z.enum(['class', 'department', 'none']).default('none'),
        stores: z.record(z.string(), z.string()).default({}),
        default_store: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type StoresConfig = z.infer<typeof StoresFile>;

export const shopifyTokenEnv = (storeId: string) => `SHOPIFY_TOKEN_${storeId.toUpperCase().replaceAll('-', '_')}`;

export function loadStores(path: string): StoresConfig {
  if (!existsSync(path)) throw new Error(`No ${path}. Copy stores.example.yml to stores.yml and list your stores.`);
  const parsed = StoresFile.safeParse(parse(readFileSync(path, 'utf8')));
  if (!parsed.success) {
    throw new Error(`${path} is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  const cfg = parsed.data;
  const ids = new Set(cfg.stores.map((s) => s.id));
  const problems: string[] = [];
  if (ids.size !== cfg.stores.length) problems.push('stores: each id must be unique');
  for (const [k, v] of Object.entries(cfg.quickbooks?.stores ?? {})) if (!ids.has(v)) problems.push(`quickbooks.stores.${k}: unknown store '${v}'`);
  if (cfg.quickbooks?.default_store && !ids.has(cfg.quickbooks.default_store)) problems.push(`quickbooks.default_store: unknown store '${cfg.quickbooks.default_store}'`);
  if (cfg.quickbooks?.store_by === 'none' && !cfg.quickbooks.default_store && ids.size > 1) {
    problems.push('quickbooks: with store_by none, set default_store (or map invoices by class or department)');
  }
  if (problems.length) throw new Error(`${path} is not valid:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return cfg;
}
