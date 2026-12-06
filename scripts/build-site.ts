/**
 * Builds the GitHub Pages site into _site/: the Monday report and a page of
 * real tool answers, both from the sample data. Every answer on the page is
 * the server's own output for that call, produced at build time.
 *
 *   npx tsx src/cli.ts build --sample && npx tsx scripts/build-site.ts
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, ROOT } from '../src/config.js';
import { MetricsEngine, UserError } from '../src/metrics/engine.js';
import { presentExplain, presentList, presentMetric, presentMovers } from '../src/mcp/present.js';
import { renderReportHtml } from '../src/report/html.js';
import { replayNarrative } from '../src/report/narrative.js';
import { buildWeeklyReport } from '../src/report/weekly.js';
import { claudePage, parseTranscript } from './claude-page.js';
import { BASE_CSS, esc, FONTS, head, inline, sqlHtml } from './html.js';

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
        return { text: presentList(await engine.listMetrics()), error: false };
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

function markdown(md: string): string {
  const out: string[] = [];
  const blocks = md.split(/\n\n(?=[^\n])/);
  for (const block of blocks) {
    const fence = /^```(\w*)\n([\s\S]*?)\n```$/.exec(block.trim());
    if (fence) {
      out.push(`<pre class="sql"><code>${fence[1] === 'sql' ? sqlHtml(fence[2]!) : esc(fence[2]!)}</code></pre>`);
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
${head({
  title: 'shop-metrics-mcp: ask Claude about your store\'s numbers, see the SQL',
  description: 'An MCP server over a read-only metrics layer for Shopify, QuickBooks Online and ad spend. Every answer shows the SQL it ran, and a Monday report flags what moved.',
  path: '',
})}
${FONTS}
<style>
${BASE_CSS}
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
.sqlhead{font:12px var(--mono)!important;color:var(--soft)!important;margin:6px 0 8px!important}
@media (max-width:860px){main{grid-template-columns:minmax(0,1fr)}nav{position:static;flex-direction:row;overflow-x:auto;padding-bottom:6px}nav button{flex:0 0 260px}}
@media (max-width:520px){main{padding-left:16px;padding-right:16px}.answer{padding:18px 16px}}
</style></head>
<body>
<header>
  <div>
    <div class="brand">shop-metrics-mcp</div>
    <h1>Ask Claude about the numbers. <em>Every answer shows its SQL.</em></h1>
    <p class="lede">An MCP server over a read-only metrics layer for Shopify, QuickBooks Online and ad spend. Claude picks a defined metric, a split and a period; the server writes the SQL from <code>metrics.yml</code> and hands it back with the numbers.</p>
  </div>
  <div class="links">
    <a class="btn primary" href="claude.html">Claude session</a>
    <a class="btn" href="${reportHref}">Monday report</a>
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
    const transcript = join(ROOT, 'docs', 'recording', 'transcript.jsonl');
    if (existsSync(transcript)) {
      const turns = parseTranscript(readFileSync(transcript, 'utf8'));
      writeFileSync(join(out, 'claude.html'), claudePage(turns, { css: BASE_CSS, fonts: FONTS, indexHref: './', reportHref: reportFile, asOf: engine.asOf }));
    }
    writeFileSync(join(out, '.nojekyll'), '');
    copyFileSync(join(ROOT, 'docs', 'og.png'), join(out, 'og.png'));
    console.log(`Built _site/index.html (${items.length} answers) and _site/${reportFile} (summary: ${narrative.source}).`);
  } finally {
    engine.close();
  }
}

await main();
