/**
 * Answers as Markdown: what Claude reads in a tool result, and what `shop-metrics
 * ask` prints. Numbers first, then the SQL that produced them.
 */
import type { ExplainAnswer, MetricAnswer, MetricsEngine, MoversAnswer } from '../metrics/engine.js';
import { formatChange, formatPct, formatValue, lowerFirst, markdownTable } from '../metrics/format.js';
import type { Params } from '../warehouse/db.js';

const range = (w: { label: string; start: string; end: string }) =>
  w.start === w.end ? w.label : w.label.includes('..') ? w.label : `${w.label} (${w.start} to ${w.end})`;

export function sqlBlock(sql: string, params: Params): string {
  const p = Object.entries(params).map(([k, v]) => `$${k} = ${typeof v === 'string' ? `'${v}'` : v}`);
  return `SQL (DuckDB, read-only${p.length ? `; ${p.join(', ')}` : ''}):\n\`\`\`sql\n${sql}\n\`\`\``;
}

export function presentMetric(a: MetricAnswer): string {
  const f = a.metric.format;
  const head = [
    `**${a.metric.label}**${a.by.length ? ` by ${a.by.join(' and ')}` : ''}`,
    range(a.period) + (a.compare ? ` vs ${range(a.compare)}` : '') + (a.grain ? `, by ${a.grain}` : ''),
    ...(Object.keys(a.filters).length ? [Object.entries(a.filters).map(([k, v]) => `${k} = ${v}`).join(', ')] : []),
  ].join(' · ');

  const keys = [...(a.grain ? [a.grain] : []), ...a.by];
  const parts = a.parts;
  const header = [
    ...(keys.length ? keys : ['']),
    a.compare ? a.period.label : a.metric.label,
    ...(a.compare ? [a.compare.label, 'change'] : []),
    ...(parts ? [parts.numerator.label, parts.denominator.label] : []),
  ];
  const rows = a.rows.map((r) => [
    ...(keys.length ? keys.map((k) => String(r[k])) : ['Total']),
    formatValue(r.value, f),
    ...(a.compare ? [formatValue(r.compare_value ?? null, f), formatChange(r.value, r.compare_value ?? null, f)] : []),
    ...(parts ? [formatValue(r.numerator ?? null, parts.numerator.format), formatValue(r.denominator ?? null, parts.denominator.format)] : []),
  ]);

  return [
    head,
    a.rows.length ? markdownTable(header, rows) : '_No rows._',
    ...(a.truncated ? ['_Showing the first 500 rows._'] : []),
    ...a.notes.map((n) => `Note: ${n}`),
    sqlBlock(a.sql, a.params),
  ].join('\n\n');
}

/** a, b and c */
const listOf = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

export function presentMovers(m: MoversAnswer, engine: MetricsEngine): string {
  const cfg = engine.defs.report;
  const base = m.baseline.length ? `${m.baseline[0]!.label} to ${m.baseline.at(-1)!.label}` : 'previous periods';
  const rows = m.movers.map((x) => [
    x.unusual ? (x.verdict === 'neutral' ? 'check' : x.verdict) : '',
    x.metric.label,
    x.segment,
    formatValue(x.value, x.metric.format),
    formatValue(x.baseline?.median ?? null, x.metric.format),
    x.baseline ? (x.metric.format === 'percent' ? formatChange(x.value, x.baseline.median, 'percent') : formatPct(x.baseline.change)) : '-',
    x.baseline ? x.baseline.z.toFixed(1) : '-',
    m.compare ? formatChange(x.value, x.compare_value, x.metric.format) : '-',
  ]);
  const top = m.sql.slice(0, 2);
  const label = (name: string) => lowerFirst(engine.requireMetric(name).label);
  const linked = new Map<string, { moves: string[]; causes: Set<string> }>();
  for (const x of m.movers.filter((x) => x.linked_to?.length)) {
    const entry = linked.get(x.segment) ?? { moves: [], causes: new Set<string>() };
    entry.moves.push(lowerFirst(x.metric.label));
    for (const n of x.linked_to!) entry.causes.add(label(n));
    linked.set(x.segment, entry);
  }
  const linkNotes = [...linked].map(
    ([segment, e]) => `Note: ${segment}: ${listOf(e.moves)} ${e.moves.length > 1 ? 'are' : 'is'} marked "check", not good: the same cause moved ${listOf([...e.causes])} the wrong way.`,
  );
  return [
    `**What moved** · ${range(m.period)}${m.by ? `, by ${m.by}` : ''}`,
    `Each row is compared with its own median over ${base}. A row is unusual (good, bad, or "check": neither by itself, or good news that shares its cause with bad news) when |z| >= ${cfg.min_z} on a robust (median/MAD) scale and it moved at least ` +
      `${Math.round((cfg.min_change.currency ?? 0) * 100)}% (${((cfg.min_change.percent ?? 0) * 100).toFixed(1)} pts for rates).`,
    markdownTable(['unusual', 'metric', m.by ?? 'scope', m.period.label, 'median', 'vs median', 'z', m.compare ? `vs ${m.compare.label.replace(/^\d{4}-(W\d+)$/, '$1')}` : 'vs prior'], rows),
    ...linkNotes,
    ...m.notes.map((n) => `Note: ${n}`),
    `SQL: ${m.sql.length} read-only statements ran (all are in the structured result). The first metric's two:`,
    ...top.map((s) => `\`\`\`sql\n${s}\n\`\`\``),
  ].join('\n\n');
}

export function presentExplain(x: ExplainAnswer): string {
  const f = x.metric.format;
  const scope = Object.entries(x.filters).map(([k, v]) => `${k} = ${v}`).join(', ');
  const rows = x.drivers.map((d) => [
    d.dimension,
    d.segment,
    formatValue(d.value, f),
    formatValue(d.compare_value, f),
    f === 'percent' ? `${d.contribution >= 0 ? '+' : '-'}${Math.abs(d.contribution * 100).toFixed(2)} pts` : `${d.contribution >= 0 ? '+' : ''}${formatValue(d.contribution, f)}`,
    d.share === null ? '-' : `${Math.round(d.share * 100)}%`,
    d.rate_effect === undefined ? '' : rateMix(d.rate_effect, d.mix_effect!, f),
  ]);
  return [
    `**Why ${x.metric.label.toLowerCase()} moved**${scope ? ` · ${scope}` : ''} · ${range(x.period)} vs ${x.compare.label}`,
    x.summary,
    rows.length
      ? markdownTable(['dimension', 'segment', x.period.label, x.compare.label, 'contribution', 'share', ...(rows[0]![6] ? ['rate / mix'] : [])], rows.map((r) => (r[6] ? r : r.slice(0, 6))))
      : Object.keys(x.by_dimension).length
        ? "_No single segment stands out: each one's share of the change is close to its share of the business._"
        : '_No dimension left to split by; see the numerator and denominator above._',
    'Contributions within one dimension add up to the total change. For ratios, "rate" is the segment\'s own rate moving and "mix" is its weight moving.',
    ...x.notes.map((n) => `Note: ${n}`),
    `SQL: ${x.sql.length} read-only statements ran (all are in the structured result). The total:`,
    `\`\`\`sql\n${x.sql[0]}\n\`\`\``,
  ].join('\n\n');
}

function rateMix(rate: number, mix: number, f: string): string {
  const fmt = (v: number) => {
    const text = Math.abs(f === 'percent' ? v * 100 : v).toFixed(2);
    return text === '0.00' ? '0.00' : `${v >= 0 ? '+' : '-'}${text}`;
  };
  return `${fmt(rate)} / ${fmt(mix)}`;
}

export function presentList(l: Awaited<ReturnType<MetricsEngine['listMetrics']>>): string {
  const rows = l.metrics.map((m) => [m.name, m.label, m.formula ?? m.kind, m.format, m.dimensions.join(', ') || '-']);
  const cov = Object.entries(l.coverage).map(([s, c]) => `${s} ${c.from} to ${c.to}`).join('; ');
  return [
    `**${l.metrics.length} metrics.** Ask with \`metric(name, by, period, compare_to)\`. Latest data: ${l.as_of}.`,
    markdownTable(['name', 'label', 'definition', 'format', 'can split by'], rows),
    `Periods: ${l.periods}`,
    `Data coverage: ${cov}.`,
    'Definitions (full descriptions are in the structured result) live in metrics.yml; the model cannot write its own SQL.',
  ].join('\n\n');
}
