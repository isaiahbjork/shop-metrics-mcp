/**
 * The report as one self-contained HTML file: inline styles and table layout so
 * it survives email clients, small inline SVG sparklines for browsers.
 */
import { formatValue } from '../metrics/format.js';
import type { NarrativeResult } from './narrative.js';
import type { Flag, WeeklyReport } from './weekly.js';

const C = {
  ink: '#16181d',
  body: '#3d424d',
  muted: '#6b7280',
  line: '#e6e7eb',
  wash: '#f6f7f9',
  bad: '#b42318',
  badWash: '#fdf0ee',
  good: '#067647',
  goodWash: '#ecf8f1',
  neutral: '#475467',
  neutralWash: '#f1f3f6',
};
const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;
const MONO = `ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const tone = (v: Flag['verdict']): [string, string] =>
  v === 'bad' ? [C.bad, C.badWash] : v === 'good' ? [C.good, C.goodWash] : [C.neutral, C.neutralWash];
const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dateLabel = (start: string, end: string) => {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  const day = (s: string) => d(s).getUTCDate();
  const month = (s: string) => d(s).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  return `${day(start)}${month(start) === month(end) ? '' : ` ${month(start)}`}–${day(end)} ${month(end)} ${end.slice(0, 4)}`;
};

function sparkline(series: (number | null)[], median: number, color: string): string {
  const pts = series.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (pts.length < 2) return '';
  const w = 132;
  const h = 34;
  const values = [...pts.map((p) => p[1]), median];
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const x = (i: number) => 3 + (i / (series.length - 1)) * (w - 6);
  const y = (v: number) => (hi === lo ? h / 2 : h - 4 - ((v - lo) / (hi - lo)) * (h - 8));
  const path = pts.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const [li, lv] = pts[pts.length - 1]!;
  return (
    `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="last ${series.length} weeks" style="display:block">` +
    `<line x1="3" x2="${w - 3}" y1="${y(median).toFixed(1)}" y2="${y(median).toFixed(1)}" stroke="${C.line}" stroke-width="1" stroke-dasharray="3 3"/>` +
    `<path d="${path}" fill="none" stroke="#9aa1ad" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<circle cx="${x(li).toFixed(1)}" cy="${y(lv).toFixed(1)}" r="3.2" fill="${color}"/></svg>`
  );
}

const factChip = (id: string) =>
  `<a href="#${id}" style="font:500 11px ${MONO};color:${C.muted};text-decoration:none;border:1px solid ${C.line};border-radius:4px;padding:0 4px;margin-left:4px;white-space:nowrap">${id}</a>`;

const h2 = (text: string, note = '') =>
  `<tr><td style="padding:34px 0 10px"><div style="font:600 12px ${FONT};letter-spacing:.08em;text-transform:uppercase;color:${C.muted}">${esc(text)}</div>` +
  (note ? `<div style="font:13px/1.5 ${FONT};color:${C.muted};margin-top:4px">${note}</div>` : '') +
  '</td></tr>';

export function renderReportHtml(r: WeeklyReport, narrative: NarrativeResult): string {
  const s = narrative.summary;
  const byClaude = narrative.source === 'recording';
  const summaryNote = byClaude
    ? `Written by Claude (${esc(narrative.recording.model)}) from the facts at the bottom of this report. Every number was checked against the facts it cites.`
    : 'Summary built from the facts below.';

  const flagRows = r.flags
    .map((f) => {
      const [fg, bg] = tone(f.verdict);
      const name = (d: NonNullable<Flag['why']['driver']>) =>
        `<b style="color:${C.ink}">${esc(d.dimension.replaceAll('_', ' '))} = ${esc(d.segment)}</b> (${Math.round((d.share ?? 0) * 100)}% of the change)`;
      const driver = [
        f.why.driver ? `Largest driver: ${name(f.why.driver)}.` : '',
        f.why.partDriver ? `${esc(f.why.partLabel ?? '')} moved mostly through ${name(f.why.partDriver)}.` : '',
      ].join(' ');
      return `<tr><td style="padding:14px 0;border-top:1px solid ${C.line}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="vertical-align:top">
  <div style="font:13px ${FONT};color:${C.muted}">${esc(f.store)}${factChip(f.fact)}</div>
  <div style="font:600 16px/1.35 ${FONT};color:${C.ink};margin-top:2px">${esc(f.metric.label)} ${formatValue(f.value, f.metric.format)}
    <span style="font:500 12px ${FONT};color:${fg};background:${bg};border-radius:4px;padding:2px 6px;margin-left:6px;vertical-align:2px">${esc(f.vsMedian)} vs usual</span></div>
  <div style="font:13px/1.5 ${FONT};color:${C.body};margin-top:4px">Usually ${formatValue(f.median, f.metric.format)} (median of the previous ${f.series.length - 1} weeks). ${driver}${f.linkedTo.length ? ` Not good news on its own: the same cause moved ${esc(f.linkedTo.join(' and '))} the wrong way.` : ''}</div>
</td>
<td style="vertical-align:middle;width:140px;padding-left:12px" align="right">${sparkline(f.series, f.median, fg)}</td>
</tr></table></td></tr>`;
    })
    .join('');

  const scoreHead = r.stores.map((st) => `<th align="right" style="font:600 12px ${FONT};color:${C.muted};padding:8px 8px;border-bottom:1px solid ${C.line}">${esc(st)}</th>`).join('');
  const scoreRows = r.scorecard
    .map((row) => {
      const cells = row.cells
        .map((c) => {
          const [fg, bg] = c.unusual ? tone(c.verdict) : [C.muted, 'transparent'];
          return `<td align="right" style="padding:8px;border-bottom:1px solid ${C.line};background:${bg}">
<div style="font:600 13px ${FONT};color:${C.ink}">${formatValue(c.value, row.metric.format)}</div>
<div style="font:12px ${FONT};color:${fg}">${esc(c.change)}</div></td>`;
        })
        .join('');
      return `<tr><td style="font:13px ${FONT};color:${C.body};padding:8px 8px 8px 0;border-bottom:1px solid ${C.line}">${esc(row.metric.label)}</td>${cells}</tr>`;
    })
    .join('');

  const totalRows = r.totals
    .map(
      (t) => `<tr><td style="font:13px ${FONT};color:${C.body};padding:7px 0;border-bottom:1px solid ${C.line}">${esc(t.metric.label)}${factChip(t.fact)}</td>
<td align="right" style="font:600 13px ${FONT};color:${C.ink};padding:7px 0;border-bottom:1px solid ${C.line}">${formatValue(t.value, t.metric.format)}</td>
<td align="right" style="font:12px ${FONT};color:${C.muted};padding:7px 0 7px 12px;border-bottom:1px solid ${C.line}">${esc(t.change)}</td></tr>`,
    )
    .join('');

  const ar = r.receivables;
  const arBlock = ar
    ? `${h2('Receivables', `QuickBooks Online, as of ${ar.asOf}: ${formatValue(ar.total, 'currency')} open, ${formatValue(ar.overdue, 'currency')} past due.${factChip(ar.fact)}`)}
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${ar.buckets
  .map((b) => {
    const late = /^(61|90)/.test(b.bucket);
    return `<tr><td style="font:13px ${FONT};color:${late ? C.bad : C.body};padding:6px 0;border-bottom:1px solid ${C.line}">${esc(b.bucket.replace(/^0 /, ''))}</td>
<td align="right" style="font:600 13px ${FONT};color:${late ? C.bad : C.ink};padding:6px 0;border-bottom:1px solid ${C.line}">${formatValue(b.value, 'currency')}</td></tr>`;
  })
  .join('')}
</table>
${ar.late.map((l) => `<div style="font:13px/1.5 ${FONT};color:${C.body};margin-top:10px"><b style="color:${C.bad}">${esc(l.customer)}</b> owes ${formatValue(l.overdue, 'currency')} past due; the oldest ${formatValue(l.oldestValue, 'currency')} is ${esc(l.oldest)} late.${factChip(l.fact)}</div>`).join('')}
</td></tr>`
    : '';

  const facts = r.facts
    .map((f) => `<tr id="${f.id}"><td style="font:500 12px ${MONO};color:${C.muted};padding:5px 10px 5px 0;vertical-align:top;white-space:nowrap">${f.id}</td><td style="font:13px/1.5 ${FONT};color:${C.body};padding:5px 0">${esc(f.text)}</td></tr>`)
    .join('');

  const sql = r.appendix
    .map(
      (a) => `<details style="margin:0 0 8px"><summary style="font:13px ${FONT};color:${C.body};cursor:pointer">${esc(a.label)}</summary>
<div style="font:12px ${FONT};color:${C.muted};margin:6px 0 4px">${esc(Object.entries(a.params).map(([k, v]) => `$${k} = ${v}`).join(', '))}</div>
<pre style="font:12px/1.5 ${MONO};color:${C.ink};background:${C.wash};border:1px solid ${C.line};border-radius:6px;padding:12px;overflow-x:auto;white-space:pre">${esc(a.sql)}</pre></details>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Monday report, ${esc(r.week.label)}</title>
<meta name="color-scheme" content="light"></head>
<body style="margin:0;background:${C.wash};color:${C.body}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.wash}"><tr><td align="center" style="padding:28px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;background:#fff;border:1px solid ${C.line};border-radius:10px">
<tr><td style="padding:32px 32px 36px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">

<tr><td>
  <div style="font:600 12px ${FONT};letter-spacing:.08em;text-transform:uppercase;color:${C.muted}">Monday report</div>
  <div style="font:700 26px/1.2 ${FONT};color:${C.ink};margin-top:6px;letter-spacing:-.01em">Week of ${dateLabel(r.week.start, r.week.end)}</div>
  <div style="font:13px/1.5 ${FONT};color:${C.muted};margin-top:6px">${esc(r.week.label)} against ${esc(r.compare.label)} and each store's previous ${r.baseline.length} weeks · ${r.stores.map(esc).join(', ')}</div>
  <div style="font:12px/1.5 ${FONT};color:${C.muted};margin-top:4px">Data through: ${r.data.map((d) => `${esc(d.label)} ${dayLabel(d.to)}`).join(' · ')}</div>
</td></tr>
${r.data
  .filter((d) => d.stale)
  .map(
    (d) => `<tr><td style="padding-top:16px"><div style="background:#fdf2f2;border:1px solid #f3c7c7;border-radius:8px;padding:12px 16px;font:14px/1.5 ${FONT};color:${C.ink}"><strong>${esc(d.label)} stops on ${dayLabel(d.to)}.</strong> This week's numbers from it are incomplete; check that sync or import before acting on them.${factChip(d.fact!)}</div></td></tr>`,
  )
  .join('\n')}

<tr><td style="padding-top:24px">
  <div style="background:${C.wash};border:1px solid ${C.line};border-radius:8px;padding:18px 20px">
    <div style="font:600 17px/1.4 ${FONT};color:${C.ink}">${esc(s.headline)}</div>
    <ul style="margin:10px 0 0;padding-left:18px">
      ${s.points.map((p) => `<li style="font:14px/1.55 ${FONT};color:${C.body};margin:6px 0">${esc(p.text)}${p.facts.map(factChip).join('')}</li>`).join('')}
    </ul>
    <div style="font:12px/1.5 ${FONT};color:${C.muted};margin-top:12px">${summaryNote}</div>
  </div>
</td></tr>

${r.flags.length ? h2('Needs a look', `Moves at least ${r.minZ}× the usual week-to-week spread away from each store's own median, and large enough to matter.`) + flagRows : h2('Needs a look', 'Nothing unusual this week.')}

${h2('By store', `${esc(r.week.label)} and the change from ${esc(r.compare.label)}. Shaded cells are the unusual moves above.`)}
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><th align="left" style="font:600 12px ${FONT};color:${C.muted};padding:8px 8px 8px 0;border-bottom:1px solid ${C.line}"></th>${scoreHead}</tr>
${scoreRows}
</table></td></tr>

${h2('All stores')}
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><colgroup><col><col width="120"><col width="150"></colgroup>${totalRows}</table></td></tr>

${arBlock}

${h2('Facts', 'Every number above, with the id the summary cites.')}
<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${facts}</table></td></tr>

${h2('SQL', 'The read-only queries behind the numbers, compiled from metrics.yml.')}
<tr><td>${sql}</td></tr>

<tr><td style="padding-top:28px;font:12px/1.5 ${FONT};color:${C.muted}">Generated by shop-metrics-mcp. Definitions live in metrics.yml; the warehouse is opened read-only.</td></tr>
</table>
</td></tr></table>
</td></tr></table>
</body></html>
`;
}

/** Plain-text part for the email. */
export function renderReportText(r: WeeklyReport, narrative: NarrativeResult): string {
  const s = narrative.summary;
  return [
    `Monday report, week of ${dateLabel(r.week.start, r.week.end)} (${r.week.label})`,
    `Data through: ${r.data.map((d) => `${d.label} ${dayLabel(d.to)}`).join(' · ')}`,
    '',
    s.headline,
    ...s.points.map((p) => `- ${p.text} [${p.facts.join(', ')}]`),
    '',
    'Facts:',
    ...r.facts.map((f) => `${f.id}  ${f.text}`),
  ].join('\n');
}
