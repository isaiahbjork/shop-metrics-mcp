/**
 * Runtime settings, from the environment (and a .env file in the project root,
 * if there is one). Paths default to the project folder, so a Claude Desktop
 * config only has to point at dist/cli.js.
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { isIsoDate } from './dates.js';

/** The project root: the folder holding package.json, whether running from src/ or dist/. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const Env = z.object({
  SHOP_METRICS_WAREHOUSE: z.string().min(1).optional(),
  SHOP_METRICS_METRICS: z.string().min(1).optional(),
  SHOP_METRICS_AS_OF: z.string().refine(isIsoDate, 'must be a date like 2026-11-22').optional(),
  SHOP_METRICS_AUDIT_LOG: z.string().min(1).optional(),
  SHOP_METRICS_HTTP_TOKEN: z.string().min(24, 'use at least 24 characters (e.g. `openssl rand -hex 24`)').optional(),
});

export interface Config {
  warehouse: string;
  metrics: string;
  asOf?: string;
  /** JSONL file that records every tool call, or null when turned off. */
  auditLog: string | null;
  httpToken?: string;
}

export function loadDotEnv(root = ROOT): void {
  const file = join(root, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Bad environment:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  const e = parsed.data;
  const warehouse = resolve(e.SHOP_METRICS_WAREHOUSE ?? join(ROOT, 'warehouse.duckdb'));
  const audit = e.SHOP_METRICS_AUDIT_LOG ?? join(dirname(warehouse), 'audit.jsonl');
  return {
    warehouse,
    metrics: resolve(e.SHOP_METRICS_METRICS ?? join(ROOT, 'metrics.yml')),
    asOf: e.SHOP_METRICS_AS_OF,
    auditLog: audit === 'off' ? null : resolve(audit),
    httpToken: e.SHOP_METRICS_HTTP_TOKEN,
  };
}
