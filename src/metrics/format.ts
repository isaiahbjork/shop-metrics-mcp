import type { Format } from './definitions.js';

/** A finite number, or null for anything else (SQL NULL, NaN). */
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const n0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const n2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatValue(v: number | null | undefined, format: Format): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  const sign = v < 0 ? '-' : '';
  const a = Math.abs(v);
  switch (format) {
    case 'currency':
      return `${sign}$${a >= 100 ? n0.format(a) : n2.format(a)}`;
    case 'count':
      return `${sign}${n0.format(a)}`;
    case 'percent':
      return `${sign}${(a * 100).toFixed(1)}%`;
    case 'multiple':
      return `${sign}${a.toFixed(2)}x`;
  }
}

export function formatPct(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return '-';
  return `${p >= 0 ? '+' : '-'}${Math.abs(p * 100).toFixed(1)}%`;
}

/** A change, in the metric's own terms: "+$1,204 (+9.8%)", "+11.0 pts", "-0.92x (-27.4%)". */
export function formatChange(cur: number | null, prev: number | null, format: Format): string {
  if (cur === null || prev === null || !Number.isFinite(cur) || !Number.isFinite(prev)) return '-';
  const d = cur - prev;
  const sign = d >= 0 ? '+' : '-';
  if (format === 'percent') return `${sign}${Math.abs(d * 100).toFixed(1)} pts`;
  const abs = formatValue(Math.abs(d), format);
  return prev === 0 ? `${sign}${abs}` : `${sign}${abs} (${formatPct(d / Math.abs(prev))})`;
}

export function markdownTable(header: string[], rows: string[][]): string {
  const esc = (s: string) => s.replaceAll('|', '\\|');
  const numeric = (c: string) => /^[-+$\d]/.test(c);
  const right = header.map((_, i) => i > 0 && rows.length > 0 && rows.every((r) => numeric(r[i] ?? '')));
  return [
    `| ${header.map(esc).join(' | ')} |`,
    `|${header.map((_, i) => (right[i] ? ' ---: ' : ' --- ')).join('|')}|`,
    ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`),
  ].join('\n');
}

/** Closest names first, for "did you mean" hints. */
export function closest(input: string, options: string[], max = 3): string[] {
  const dist = (a: string, b: string) => {
    const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = dp[0]!;
      dp[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = dp[j]!;
        dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return dp[b.length]!;
  };
  const q = input.toLowerCase();
  return options
    .map((o) => ({ o, d: o.includes(q) || q.includes(o) ? 0 : dist(q, o) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(q.length / 3)))
    .sort((a, b) => a.d - b.d)
    .slice(0, max)
    .map((x) => x.o);
}

/** "Net sales" -> "net sales", but "Platform ROAS" -> "platform ROAS" and "ROAS" stays. */
export const lowerFirst = (label: string) => (/^[A-Z][a-z]/.test(label) ? label[0]!.toLowerCase() + label.slice(1) : label);

export const pct = (share: number) => `${Math.round(share * 100)}%`;
