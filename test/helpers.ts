import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MetricsEngine } from '../src/metrics/engine.js';
import { buildWarehouse } from '../src/warehouse/build.js';

export const ROOT = resolve(import.meta.dirname, '..');
export const METRICS = join(ROOT, 'metrics.yml');

/** Builds the committed sample data into a fresh warehouse file for this test file. */
export async function sampleWarehouse(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-test-'));
  const path = join(dir, 'warehouse.duckdb');
  await buildWarehouse([join(ROOT, 'data/sample')], path);
  return path;
}

export async function sampleEngine(): Promise<MetricsEngine> {
  return MetricsEngine.open({ warehouse: await sampleWarehouse(), metrics: METRICS });
}
