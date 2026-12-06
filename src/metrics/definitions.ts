/**
 * Loads metrics.yml and checks it: shape (zod), then meaning (references exist,
 * no cycles, formulas only add things that can be added). A bad file fails at
 * startup with the path to the problem, not on the first question.
 */
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const name = z.string().regex(/^[a-z][a-z0-9_]*$/, 'use lower_snake_case');
const FORMATS = ['currency', 'count', 'percent', 'multiple'] as const;
export type Format = (typeof FORMATS)[number];

const SourceSchema = z
  .object({
    /** How the report names this source's data, e.g. "Shopify orders". */
    label: z.string().optional(),
    from: z.string().optional(),
    time: z.string().optional(),
    where: z.string().optional(),
    snapshot: z.string().optional(),
    dimensions: z.record(name, z.string().min(1)),
  })
  .strict()
  .refine((s) => (s.snapshot ? !s.from && !s.time && !s.where : Boolean(s.from && s.time)), {
    message: 'a source needs either `from` and `time`, or `snapshot` (with $as_of) on its own',
  })
  .refine((s) => !s.snapshot || s.snapshot.includes('$as_of'), { message: 'a snapshot query must use $as_of' });

const common = {
  label: z.string().min(1),
  description: z.string().min(1),
  format: z.enum(FORMATS),
  good: z.enum(['up', 'down', 'neutral']),
};

const MetricSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sum'), source: name, sql: z.string().min(1), additive: z.boolean().default(true), ...common }).strict(),
  z.object({ kind: z.literal('snapshot'), source: name, sql: z.string().min(1), ...common }).strict(),
  z
    .object({
      kind: z.literal('formula'),
      expr: z.string().regex(/^(\{[a-z][a-z0-9_]*\}|[\s\d.+\-*/()])+$/, 'only {metric} references, numbers and + - * / ( )'),
      ...common,
    })
    .strict(),
  z.object({ kind: z.literal('ratio'), numerator: name, denominator: name, ...common }).strict(),
]);

const FileSchema = z
  .object({
    sources: z.record(name, SourceSchema),
    metrics: z.record(name, MetricSchema),
    report: z
      .object({
        metrics: z.array(name).min(1),
        baseline_weeks: z.number().int().min(4).max(26),
        min_z: z.number().positive(),
        min_change: z.record(z.enum(FORMATS), z.number().nonnegative()),
        noise_floor: z.record(z.enum(FORMATS), z.number().positive()),
      })
      .strict(),
  })
  .strict();

export type SourceDef = z.infer<typeof SourceSchema> & { name: string };
export type MetricDef = z.infer<typeof MetricSchema> & {
  name: string;
  /** The sum/snapshot metrics this one is computed from (itself, for a sum or snapshot). */
  leaves: string[];
  /** Dimensions shared by every leaf's source: what this metric can be split or filtered by. */
  dimensions: string[];
  additive: boolean;
};
export type ReportConfig = z.infer<typeof FileSchema>['report'];

export interface Definitions {
  sources: Record<string, SourceDef>;
  metrics: Record<string, MetricDef>;
  report: ReportConfig;
}

export class DefinitionError extends Error {}

/** The source a sum or snapshot metric reads from. */
export function sourceOf(defs: Definitions, leaf: string): SourceDef {
  const m = defs.metrics[leaf];
  if (!m || (m.kind !== 'sum' && m.kind !== 'snapshot')) throw new Error(`'${leaf}' is not a sum or snapshot metric`);
  return defs.sources[m.source]!;
}

export const references = (expr: string) => [...expr.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map((m) => m[1]!);

export function loadDefinitions(path: string): Definitions {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new DefinitionError(`${path}: ${(err as Error).message}`);
  }
  return parseDefinitions(raw, path);
}

export function parseDefinitions(raw: unknown, file = 'metrics.yml'): Definitions {
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new DefinitionError(`${file} is not valid:\n${issues.join('\n')}`);
  }
  const { sources: rawSources, metrics: rawMetrics, report } = parsed.data;
  const problems: string[] = [];
  const sources: Record<string, SourceDef> = {};
  for (const [n, s] of Object.entries(rawSources)) sources[n] = { ...s, name: n };

  const metrics: Record<string, MetricDef> = {};
  const resolving = new Set<string>();

  const resolve = (n: string, path: string): MetricDef | undefined => {
    if (metrics[n]) return metrics[n];
    const m = rawMetrics[n];
    if (!m) {
      problems.push(`${path}: unknown metric '${n}'`);
      return undefined;
    }
    if (resolving.has(n)) {
      problems.push(`metrics.${n}: refers back to itself through ${[...resolving].join(' -> ')}`);
      return undefined;
    }
    resolving.add(n);
    let def: MetricDef | undefined;

    if (m.kind === 'sum' || m.kind === 'snapshot') {
      const src = sources[m.source];
      if (!src) problems.push(`metrics.${n}.source: unknown source '${m.source}'`);
      else if (Boolean(src.snapshot) !== (m.kind === 'snapshot'))
        problems.push(`metrics.${n}: a ${m.kind} metric needs a ${m.kind === 'snapshot' ? 'snapshot' : 'from/time'} source`);
      else
        def = { ...m, name: n, leaves: [n], dimensions: Object.keys(src.dimensions), additive: m.kind === 'sum' ? m.additive : true };
    } else {
      const parts = m.kind === 'formula' ? references(m.expr) : [m.numerator, m.denominator];
      const resolved = parts.map((p) => resolve(p, `metrics.${n}`));
      if (resolved.every(Boolean)) {
        const comps = resolved as MetricDef[];
        if (comps.some((c) => c.kind === 'ratio')) problems.push(`metrics.${n}: build on sums and formulas, not on another ratio`);
        const kinds = new Set(comps.flatMap((c) => c.leaves.map((l) => rawMetrics[l]!.kind)));
        if (kinds.size > 1) problems.push(`metrics.${n}: mixes period sums with point-in-time snapshots`);
        if (m.kind === 'formula' && comps.some((c) => !c.additive))
          problems.push(`metrics.${n}: a formula can't add a non-additive metric (${comps.filter((c) => !c.additive).map((c) => c.name)})`);
        const leaves = [...new Set(comps.flatMap((c) => c.leaves))];
        const dims = leaves
          .map((l) => Object.keys(sources[(rawMetrics[l] as { source: string }).source]!.dimensions))
          .reduce((a, b) => a.filter((d) => b.includes(d)));
        def = { ...m, name: n, leaves, dimensions: dims, additive: m.kind === 'formula' };
      }
    }
    resolving.delete(n);
    if (def) metrics[n] = def;
    return def;
  };

  for (const n of Object.keys(rawMetrics)) resolve(n, `metrics.${n}`);
  for (const n of report.metrics) if (!rawMetrics[n]) problems.push(`report.metrics: unknown metric '${n}'`);
  for (const f of FORMATS) {
    if (report.min_change[f] === undefined) problems.push(`report.min_change.${f}: missing`);
    if (report.noise_floor[f] === undefined) problems.push(`report.noise_floor.${f}: missing`);
  }

  if (problems.length) throw new DefinitionError(`${file} is not valid:\n${[...new Set(problems)].map((p) => `  ${p}`).join('\n')}`);
  return { sources, metrics, report };
}
