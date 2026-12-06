/**
 * Turns a metric request into one SQL statement. This is the only code that
 * writes SQL for a question, and it only assembles pieces from metrics.yml:
 * metric and dimension names are checked against the definitions before they
 * get here, and every value (dates, filter values) is a bound parameter.
 *
 * Shape of the output, for net_sales by store against the previous week:
 *
 *   WITH sales_totals AS (...one scan, both periods...),
 *        returns_totals AS (...),
 *        combined AS (SELECT period, store, <expr> AS value FROM sales_totals FULL JOIN returns_totals USING (period, store))
 *   SELECT store, value (current), compare_value FROM combined ...
 */
import type { Params } from '../warehouse/db.js';
import { references, sourceOf, type Definitions, type MetricDef } from './definitions.js';
import { addDays } from '../dates.js';
import type { Period } from './periods.js';

export type Grain = 'day' | 'week' | 'month';

export interface CompileRequest {
  metric: string;
  by: string[];
  period: Period;
  compare: Period | null;
  grain: Grain | null;
  filters: Record<string, string>;
}

export interface Compiled {
  sql: string;
  params: Params;
  /** Columns that identify a row: the time bucket (if any) and the `by` dimensions. */
  keys: string[];
  /** Ratio metrics also return their numerator and denominator. */
  components: boolean;
}

export const MAX_ROWS = 500;

const indent = (text: string, n: number) => text.split('\n').map((l) => ' '.repeat(n) + l).join('\n');
/** A select-list item whose continuation lines line up under the first. */
const item = (expr: string) => expr.trim().split('\n').map((l, i) => (i ? `         ${l.trim()}` : l)).join('\n');

export function compile(defs: Definitions, req: CompileRequest): Compiled {
  const metric = defs.metrics[req.metric];
  if (!metric) throw new Error(`compile: unknown metric '${req.metric}'`);
  for (const d of [...req.by, ...Object.keys(req.filters)]) {
    if (!metric.dimensions.includes(d)) throw new Error(`compile: '${d}' is not a dimension of ${metric.name}`);
  }
  const isSnapshot = metric.leaves.some((l) => defs.metrics[l]!.kind === 'snapshot');
  if (isSnapshot && req.grain) throw new Error(`compile: ${metric.name} is a balance; it has no time grain`);
  if (req.grain && req.compare) throw new Error('compile: a time series has no comparison period');
  if (req.grain && !['day', 'week', 'month'].includes(req.grain)) throw new Error(`compile: unknown grain '${req.grain}'`);

  const params: Params = {};
  const keys = [...(req.grain ? [req.grain] : []), ...req.by];
  const withPeriod = req.compare !== null;
  const joinKeys = [...(withPeriod ? ['period'] : []), ...keys];

  // One CTE per source, computing every leaf metric that lives on it in a single scan.
  const bySource = new Map<string, MetricDef[]>();
  for (const leaf of metric.leaves) {
    const src = sourceOf(defs, leaf).name;
    bySource.set(src, [...(bySource.get(src) ?? []), defs.metrics[leaf]!]);
  }

  const ctes: string[] = [];
  for (const [srcName, leaves] of bySource) {
    const src = defs.sources[srcName]!;
    const dimCols = req.by.map((d) => `${item(src.dimensions[d]!)} AS ${d}`);
    const filters = Object.entries(req.filters).map(([d, v]) => {
      params[`filter_${d}`] = v;
      return `${src.dimensions[d]!.trim()} = $filter_${d}`;
    });
    const aggs = leaves.map((l) => `${(l as { sql: string }).sql.trim()} AS ${l.name}`);

    let body: string;
    if (src.snapshot) {
      const one = (which: 'period' | 'compare', p: Period) => {
        params[`${which}_as_of`] = addDays(p.end, -1);
        const select = [...(withPeriod ? [`'${which === 'period' ? 'current' : 'compare'}' AS period`] : []), ...dimCols, ...aggs];
        return [
          `SELECT ${select.join(',\n       ')}`,
          `FROM (\n${indent(src.snapshot!.trim().replaceAll('$as_of', `$${which}_as_of`), 2)}\n) AS ${srcName}`,
          ...(filters.length ? [`WHERE ${filters.join('\n  AND ')}`] : []),
          'GROUP BY ALL',
        ].join('\n');
      };
      body = one('period', req.period) + (req.compare ? `\nUNION ALL\n${one('compare', req.compare)}` : '');
    } else {
      const t = src.time!.trim();
      params.period_start = req.period.start;
      params.period_end = req.period.end;
      const inCurrent = `${t} >= $period_start AND ${t} < $period_end`;
      const where = [...(src.where ? [src.where.trim()] : [])];
      if (req.compare) {
        params.compare_start = req.compare.start;
        params.compare_end = req.compare.end;
        where.push(`(${inCurrent}\n    OR ${t} >= $compare_start AND ${t} < $compare_end)`);
      } else where.push(inCurrent);
      where.push(...filters);

      const bucket = req.grain === 'day' ? `${t} AS day` : req.grain ? `date_trunc('${req.grain}', ${t})::DATE AS ${req.grain}` : null;
      const select = [
        ...(withPeriod ? [`CASE WHEN ${inCurrent} THEN 'current' ELSE 'compare' END AS period`] : []),
        ...(bucket ? [bucket] : []),
        ...dimCols,
        ...aggs,
      ];
      body = [`SELECT ${select.join(',\n       ')}`, `FROM ${src.from!.trim()}`, `WHERE ${where.join('\n  AND ')}`, 'GROUP BY ALL'].join('\n');
    }
    ctes.push(`${srcName}_totals AS (\n${indent(body, 2)}\n)`);
  }

  const names = [...bySource.keys()].map((s) => `${s}_totals`);
  const from =
    names.length === 1
      ? names[0]!
      : names.reduce((acc, n) => `${acc}\n${joinKeys.length ? `FULL JOIN ${n} USING (${joinKeys.join(', ')})` : `CROSS JOIN ${n}`}`);
  const multi = names.length > 1;
  const expr = (m: MetricDef): string => valueExpr(defs, m, multi);
  const components = metric.kind === 'ratio';
  const outputs = [`${expr(metric)} AS value`];
  if (metric.kind === 'ratio') {
    outputs.push(`${expr(defs.metrics[metric.numerator]!)} AS numerator`, `${expr(defs.metrics[metric.denominator]!)} AS denominator`);
  }

  let sql: string;
  if (!withPeriod) {
    const order = req.grain ? `${req.grain}, value DESC NULLS LAST` : ['value DESC NULLS LAST', ...req.by].join(', ');
    sql = [
      `WITH ${ctes.join(',\n')}`,
      `SELECT ${[...keys, ...outputs].join(',\n       ')}`,
      `FROM ${from}`,
      `ORDER BY ${order}`,
      `LIMIT ${MAX_ROWS}`,
    ].join('\n');
  } else {
    ctes.push(`combined AS (\n${indent(`SELECT ${[...joinKeys, ...outputs].join(',\n       ')}\nFROM ${from}`, 2)}\n)`);
    const cols = ['value', ...(components ? ['numerator', 'denominator'] : [])];
    const pivot = [
      ...cols.map((c) => `max(${c}) FILTER (WHERE period = 'current') AS ${c}`),
      ...cols.map((c) => `max(${c}) FILTER (WHERE period = 'compare') AS compare_${c === 'value' ? 'value' : c}`),
    ];
    sql = [
      `WITH ${ctes.join(',\n')}`,
      `SELECT ${[...keys, ...pivot].join(',\n       ')}`,
      'FROM combined',
      'GROUP BY ALL',
      `ORDER BY ${['value DESC NULLS LAST', ...keys].join(', ')}`,
      `LIMIT ${MAX_ROWS}`,
    ].join('\n');
  }
  return { sql, params, keys, components };
}

/** SQL for a metric's value over the joined *_totals CTEs. Missing leaves count as 0 once sources are joined. */
function valueExpr(defs: Definitions, m: MetricDef, multi: boolean): string {
  switch (m.kind) {
    case 'sum':
    case 'snapshot':
      return multi ? `coalesce(${m.name}, 0)` : m.name;
    case 'formula':
      return m.expr.replace(/\{([a-z][a-z0-9_]*)\}/g, (_, n: string) => {
        const part = defs.metrics[n]!;
        const sql = valueExpr(defs, part, true);
        return part.kind === 'formula' ? `(${sql})` : sql;
      });
    case 'ratio': {
      const num = defs.metrics[m.numerator]!;
      const den = defs.metrics[m.denominator]!;
      const wrap = (x: MetricDef) => (x.kind === 'formula' && references(x.expr).length > 1 ? `(${valueExpr(defs, x, multi)})` : valueExpr(defs, x, multi));
      return `${wrap(num)} / nullif(${wrap(den)}, 0)`;
    }
  }
}
