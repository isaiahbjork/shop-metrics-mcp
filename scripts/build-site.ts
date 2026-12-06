/**
 * Builds the GitHub Pages site into _site/: the Monday report and a page of
 * real tool answers, both from the sample data. Every answer on the page is
 * the server's own output for that call, produced at build time.
 *
 *   npx tsx src/cli.ts build --sample && npx tsx scripts/build-site.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, ROOT } from '../src/config.js';
import { MetricsEngine, UserError } from '../src/metrics/engine.js';
import { presentExplain, presentList, presentMetric, presentMovers } from '../src/mcp/present.js';
import { renderReportHtml } from '../src/report/html.js';
import { replayNarrative } from '../src/report/narrative.js';
import { buildWeeklyReport } from '../src/report/weekly.js';

type Call = { tool: 'list_metrics' | 'metric' | 'top_movers' | 'explain'; args: Record<string, unknown> };
const QUESTIONS: { q: string; call: Call }[] = [
  { q: 'How did net sales do last week, by store?', call: { tool: 'metric', args: { name: 'net_sales', by: ['store'], period: 'last_week' } } },
  { q: 'What moved last week?', call: { tool: 'top_movers', args: { period: 'last_week', by: 'store' } } },
  { q: "Why did Dew Theory's refund rate jump?", call: { tool: 'explain', args: { name: 'refund_rate', period: 'last_week', filters: { store: 'Dew Theory' } } } },
  { q: "Is a discount code dragging Hearthwood's order value down?", call: { tool: 'metric', args: { name: 'aov', by: ['discount_code'], period: 'last_week', filters: { store: 'Hearthwood Coffee' } } } },
  { q: 'Which campaign is losing money at Tangent Tonic?', call: { tool: 'metric', args: { name: 'roas', by: ['campaign'], period: 'last_week', filters: { store: 'Tangent Tonic' } } } },
  { q: 'Who owes us money, and how late is it?', call: { tool: 'metric', args: { name: 'ar_outstanding', by: ['customer', 'aging_bucket'], period: 'last_week', compare_to: 'none' } } },
  { q: 'Month to date against the same days last month', call: { tool: 'metric', args: { name: 'net_sales', by: ['store'], period: 'this_month' } } },
  { q: 'Net sales by month this year', call: { tool: 'metric', args: { name: 'net_sales', period: 'this_year', grain: 'month', compare_to: 'none' } } },
  { q: 'Show me AOV by product', call: { tool: 'metric', args: { name: 'aov', by: ['product'] } } },
  { q: 'What can you answer?', call: { tool: 'list_metrics', args: {} } },
];

async function answer(engine: MetricsEngine, call: Call): Promise<{ text: string; error: boolean }> {
  try {
    const a = call.args as never;
    switch (call.tool) {
      case 'list_metrics':
        return { text: presentList(engine.listMetrics()), error: false };
      case 'metric':
        return { text: presentMetric(await engine.metric(a)), error: false };
      case 'top_movers':
        return { text: presentMovers(await engine.topMovers(a), engine), error: false };
      case 'explain':
        return { text: presentExplain(await engine.explain(a)), error: false };
    }
  } catch (err) {
    if (err instanceof UserError) return { text: err.message, error: true };
    throw err;
  }
}

// ---------------------------------------------------------------- the small Markdown subset the presenters write

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const inline = (s: string) =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/(^|\s)_(.+?)_(\s|$)/g, '$1<em>$2</em>$3');

const SQL_WORDS = /\b(WITH|AS|SELECT|FROM|WHERE|AND|OR|NOT|JOIN|LEFT|FULL|CROSS|USING|ON|GROUP BY ALL|GROUP BY|ORDER BY|LIMIT|CASE|WHEN|THEN|ELSE|END|UNION ALL|FILTER|DESC|NULLS LAST|DISTINCT)\b/g;
const sql = (code: string) =>
  esc(code)
    .replace(/(\$[a-z_]+)/g, '<span class="p">$1</span>')
    .replace(/('[^']*')/g, '<span class="s">$1</span>')
    .replace(SQL_WORDS, '<span class="k">$1</span>');

function markdown(md: string): string {
  const out: string[] = [];
  const blocks = md.split(/\n\n(?=[^\n])/);
  for (const block of blocks) {
    const fence = /^```(\w*)\n([\s\S]*?)\n```$/.exec(block.trim());
    if (fence) {
      out.push(`<pre class="sql"><code>${fence[1] === 'sql' ? sql(fence[2]!) : esc(fence[2]!)}</code></pre>`);
    } else if (block.startsWith('|')) {
      const rows = block.trim().split('\n').filter((l, i) => i !== 1).map((l) => l.slice(2, -2).split(/ (?<!\\)\| /).map((c) => c.replaceAll('\\|', '|')));
      const [head, ...body] = rows;
      const num = (c: string) => /^[-+$\d(]/.test(c) || c === '-';
      // A column is right-aligned when its cells are numbers.
      const right = head!.map((_, i) => i > 0 && body.length > 0 && body.every((r) => num(r[i] ?? '')));
      out.push(
        `<div class="table"><table><thead><tr>${head!.map((h, i) => `<th${right[i] ? ' class="r"' : ''}>${inline(h)}</th>`).join('')}</tr></thead><tbody>` +
          body.map((r) => `<tr>${r.map((c, i) => `<td${right[i] ? ' class="r"' : ''}>${inline(c)}</td>`).join('')}</tr>`).join('') +
          '</tbody></table></div>',
      );
    } else if (/^SQL[ :(]/.test(block)) {
      const [first, ...rest] = block.split('\n');
      out.push(`<p class="sqlhead">${inline(first!)}</p>`, rest.length ? markdown(rest.join('\n')) : '');
    } else if (block.startsWith('Note:')) {
      out.push(`<p class="note">${inline(block.slice(6))}</p>`);
    } else {
      out.push(`<p>${inline(block)}</p>`);
    }
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- page

function page(items: { q: string; call: Call; html: string; error: boolean }[], asOf: string, reportHref: string): string {
  const callText = (c: Call) => `${c.tool}(${Object.entries(c.args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')})`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>shop-metrics-mcp</title>
<meta name="description" content="Ask Claude about your store's numbers through a read-only metrics layer. Every answer shows the SQL it ran.">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root{--bg:#111;--panel:#151515;--panel2:#0d0d0d;--line:#232323;--line2:#2e2e2e;--text:#ededed;--muted:rgba(237,237,237,.62);--soft:rgba(237,237,237,.42);
--accent:#ec5c13;--accent-soft:rgba(236,92,19,.12);--good:#22c55e;--bad:#f87171;--sans:'Geist',ui-sans-serif,system-ui,sans-serif;--mono:'Geist Mono',ui-monospace,Menlo,monospace}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 var(--sans);-webkit-font-smoothing:antialiased;font-feature-settings:"tnum" 1}
a{color:inherit}
header{max-width:1240px;margin:0 auto;padding:40px 24px 28px;display:flex;flex-wrap:wrap;gap:20px 40px;align-items:flex-end;justify-content:space-between}
.brand{font:500 12px var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--soft)}
h1{font-weight:600;font-size:clamp(28px,4vw,44px);line-height:1.05;letter-spacing:-.035em;margin:10px 0 12px;max-width:720px}
h1 em{font-style:normal;color:var(--accent)}
.lede{color:var(--muted);max-width:640px;margin:0}
.links{display:flex;gap:10px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:8px;height:38px;padding:0 14px;border-radius:8px;border:1px solid var(--line2);background:var(--panel);text-decoration:none;font-weight:500;font-size:14px}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff6f0}
.btn:hover{border-color:#444}.btn.primary:hover{background:#f07832}
.badge{max-width:1240px;margin:0 auto;padding:0 24px 18px;color:var(--soft);font:12.5px var(--mono)}
.badge b{color:var(--accent);font-weight:500}
main{max-width:1240px;margin:0 auto;padding:0 24px 64px;display:grid;grid-template-columns:minmax(0,340px) minmax(0,1fr);gap:20px;align-items:start}
nav{position:sticky;top:16px;display:flex;flex-direction:column;gap:6px}
nav button{all:unset;cursor:pointer;display:block;padding:12px 14px;border-radius:10px;border:1px solid transparent;color:var(--muted)}
nav button:hover{background:var(--panel)}
nav button[aria-selected=true]{background:var(--panel);border-color:var(--line2);color:var(--text)}
nav button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
nav .q{display:block;font-weight:500;font-size:14.5px}
nav .c{display:block;margin-top:4px;font:12px/1.45 var(--mono);color:var(--soft);word-break:break-word}
nav button[aria-selected=true] .c{color:rgba(236,92,19,.85)}
.answer{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:22px 24px;min-width:0}
.answer[hidden]{display:none}
.answer .call{font:12.5px/1.5 var(--mono);color:var(--soft);margin:0 0 16px;padding-bottom:14px;border-bottom:1px solid var(--line);word-break:break-word}
.answer .call b{color:var(--accent);font-weight:500}
.answer p{margin:0 0 14px;color:var(--muted)}
.answer p strong{color:var(--text);font-weight:600}
.answer.error .body p{color:var(--bad)}
.answer .note{font-size:13.5px;color:var(--soft);border-left:2px solid var(--line2);padding-left:10px}
.answer code{font:12.5px var(--mono);background:var(--panel2);border:1px solid var(--line);border-radius:5px;padding:1px 5px}
.table{overflow-x:auto;margin:0 0 18px;border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%;font-size:13.5px}
th{font:500 11.5px var(--mono);text-transform:uppercase;letter-spacing:.06em;color:var(--soft);text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);white-space:nowrap;background:var(--panel2)}
td{padding:9px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
tr:last-child td{border-bottom:0}
.r{text-align:right}
td.r{font-family:var(--mono);font-size:13px}
.sqlhead{font:12px var(--mono)!important;color:var(--soft)!important;margin:6px 0 8px!important}
pre.sql{margin:0 0 14px;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:14px 16px;overflow-x:auto;font:12.5px/1.6 var(--mono);color:#d4d4d4}
pre.sql code{background:none;border:0;padding:0;font:inherit}
.k{color:#ec8a52}.s{color:#9fd39b}.p{color:#e5c07b}
footer{max-width:1240px;margin:0 auto;padding:0 24px 48px;color:var(--soft);font-size:13px}
@media (max-width:860px){main{grid-template-columns:1fr}nav{position:static;flex-direction:row;overflow-x:auto;padding-bottom:6px}nav button{flex:0 0 260px}header{padding-top:28px}}
@media (max-width:520px){header,main,.badge,footer{padding-left:16px;padding-right:16px}.answer{padding:18px 16px}}
</style></head>
<body>
<header>
  <div>
    <div class="brand">shop-metrics-mcp</div>
    <h1>Ask Claude about the numbers. <em>Every answer shows its SQL.</em></h1>
    <p class="lede">An MCP server over a read-only metrics layer for Shopify, QuickBooks Online and ad spend. Claude picks a defined metric, a split and a period; the server writes the SQL from <code style="font:13px var(--mono)">metrics.yml</code> and hands it back with the numbers.</p>
  </div>
  <div class="links">
    <a class="btn primary" href="${reportHref}">Monday report</a>
    <a class="btn" href="https://github.com/isaiahbjork/shop-metrics-mcp">GitHub</a>
  </div>
</header>
<div class="badge"><b>Sample data</b> · three stores, 52 weeks to ${asOf} · each answer below is the server's output for that call, generated when this page was built</div>
<main>
  <nav role="tablist" aria-label="Questions">
${items.map((it, i) => `    <button role="tab" id="t${i}" aria-controls="a${i}" aria-selected="${i === 0}"><span class="q">${esc(it.q)}</span><span class="c">${esc(callText(it.call))}</span></button>`).join('\n')}
  </nav>
  <div>
${items
  .map(
    (it, i) => `  <section class="answer${it.error ? ' error' : ''}" id="a${i}" role="tabpanel" aria-labelledby="t${i}"${i ? ' hidden' : ''}>
    <p class="call"><b>${it.call.tool}</b> ${esc(JSON.stringify(it.call.args))}${it.error ? ' · returned as a tool error' : ''}</p>
    <div class="body">${it.html}</div>
  </section>`,
  )
  .join('\n')}
  </div>
</main>
<footer>MIT licensed. The numbers are generated sample data (three stores, deterministic seed), not a client's books.</footer>
<script>
const tabs=[...document.querySelectorAll('[role=tab]')];
function show(i){tabs.forEach((t,j)=>{t.setAttribute('aria-selected',String(i===j));document.getElementById('a'+j).hidden=i!==j});history.replaceState(null,'','#'+(i+1))}
tabs.forEach((t,i)=>{t.addEventListener('click',()=>show(i));t.addEventListener('keydown',e=>{if(e.key==='ArrowDown'||e.key==='ArrowRight'){e.preventDefault();tabs[(i+1)%tabs.length].focus();show((i+1)%tabs.length)}if(e.key==='ArrowUp'||e.key==='ArrowLeft'){e.preventDefault();const k=(i-1+tabs.length)%tabs.length;tabs[k].focus();show(k)}})});
function fromHash(){const n=parseInt(location.hash.slice(1),10);if(n>=1&&n<=tabs.length)show(n-1)}
fromHash();addEventListener('hashchange',fromHash);
</script>
</body></html>
`;
}

async function main() {
  const cfg = loadConfig();
  const engine = await MetricsEngine.open({ warehouse: cfg.warehouse, metrics: cfg.metrics });
  const out = join(ROOT, '_site');
  mkdirSync(join(out, 'report'), { recursive: true });
  try {
    const items = [];
    for (const { q, call } of QUESTIONS) {
      const a = await answer(engine, call);
      items.push({ q, call, html: a.error ? `<p>${esc(a.text)}</p>` : markdown(a.text), error: a.error });
    }
    const report = await buildWeeklyReport(engine, { week: 'last_week' });
    const narrative = replayNarrative(report, join(ROOT, 'recordings'));
    const reportFile = `report/${report.week.label}.html`;
    writeFileSync(join(out, reportFile), renderReportHtml(report, narrative));
    writeFileSync(join(out, 'index.html'), page(items, engine.asOf, reportFile));
    writeFileSync(join(out, '.nojekyll'), '');
    console.log(`Built _site/index.html (${items.length} answers) and _site/${reportFile} (summary: ${narrative.source}).`);
  } finally {
    engine.close();
  }
}

await main();
