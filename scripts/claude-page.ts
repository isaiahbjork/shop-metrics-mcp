/**
 * Renders docs/recording/transcript.jsonl (a Claude Code session recorded by
 * scripts/record-claude.ts) as _site/claude.html: each question, every tool
 * call with its arguments and the result the model received, and Claude's
 * reply. Nothing is written here but the page around the transcript.
 */
import { esc, head, inline, sqlHtml } from './html.js';

interface Call { kind: 'call'; id: string; tool: string; input: Record<string, unknown>; result?: string; error?: boolean }
interface Reply { kind: 'reply'; text: string }
interface Turn { question: string; items: (Call | Reply)[]; model?: string; version?: string; ms?: number; at?: string }

type Line = Record<string, any>;

export function parseTranscript(jsonl: string): Turn[] {
  const turns: Turn[] = [];
  const calls = new Map<string, Call>();
  for (const raw of jsonl.split('\n')) {
    if (!raw.trim()) continue;
    const m = JSON.parse(raw) as Line;
    if (m.type === 'prompt') {
      turns.push({ question: m.text, items: [] });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) throw new Error('transcript: a line came before the first prompt line');
    if (m.type === 'system' && m.subtype === 'init') turn.version = m.claude_code_version;
    if (m.type === 'result') turn.ms = m.duration_ms;
    if (m.type === 'assistant') {
      turn.model ??= m.message.model;
      for (const c of m.message.content as Line[]) {
        if (c.type === 'text' && c.text.trim()) turn.items.push({ kind: 'reply', text: c.text });
        if (c.type === 'tool_use') {
          const call: Call = { kind: 'call', id: c.id, tool: String(c.name).replace(/^mcp__shop-metrics__/, ''), input: c.input };
          calls.set(c.id, call);
          turn.items.push(call);
        }
      }
    }
    if (m.type === 'user') {
      turn.at ??= m.timestamp;
      for (const c of m.message.content as Line[]) {
        if (c.type !== 'tool_result') continue;
        const call = calls.get(c.tool_use_id);
        if (!call) continue;
        call.result = typeof c.content === 'string' ? c.content : (c.content as Line[]).map((x) => x.text ?? '').join('\n');
        call.error = Boolean(c.is_error);
      }
    }
  }
  return turns;
}

// ---------------------------------------------------------------- one tool call

const args = (input: Record<string, unknown>) =>
  Object.entries(input).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ');

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function preview(call: Call, data: Line | null): string {
  if (!data) return call.result?.split('\n')[0] ?? 'no result';
  const sql = Array.isArray(data.sql) ? data.sql.length : data.sql ? 1 : 0;
  const queries = sql ? ` · ${plural(sql, 'query', 'queries')}` : '';
  const vs = data.compare ? ` vs ${data.compare.label}` : '';
  if (call.tool === 'list_metrics') return `${plural(data.metrics?.length ?? 0, 'metric')}, data through ${data.as_of}`;
  if (call.tool === 'top_movers') return `${plural(data.movers.length, 'mover')}, ${data.period.label}${vs}${queries}`;
  if (call.tool === 'explain') return `${data.summary}${queries}`;
  return `${plural(data.rows.length, 'row')}, ${data.period.label}${vs}${queries}`;
}

function renderCall(call: Call): string {
  let data: Line | null = null;
  try {
    data = call.result ? (JSON.parse(call.result) as Line) : null;
  } catch {
    data = null;
  }
  const statements: string[] = data ? (Array.isArray(data.sql) ? data.sql : data.sql ? [data.sql] : []) : [];
  const shown = data ? JSON.stringify({ ...data, ...(statements.length ? { sql: `(${plural(statements.length, 'statement')}, below)` } : {}) }, null, 2) : (call.result ?? '');
  return `<li class="item call${call.error ? ' error' : ''}"><details>
  <summary><span class="dot" aria-hidden="true"></span><span class="sig"><span class="tool">${esc(call.tool)}</span><span class="args">(${esc(args(call.input))})</span></span>
  <span class="pv">${esc(preview(call, data))}</span></summary>
  <div class="result"><p class="rl">What the tool returned to Claude</p><pre class="json">${esc(shown)}</pre>
  ${statements.map((s, i) => `<p class="rl">SQL ${statements.length > 1 ? `${i + 1} of ${statements.length}` : ''}</p><pre class="sql"><code>${sqlHtml(s)}</code></pre>`).join('\n  ')}</div>
</details></li>`;
}

// ---------------------------------------------------------------- Claude's reply (the Markdown it writes)

function table(lines: string[]): string {
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const [head, align, ...body] = lines.map(cells);
  const right = (align ?? []).map((a) => /^:?-+:$/.test(a));
  const cell = (tag: string, c: string, i: number) => `<${tag}${right[i] ? ' class="r"' : ''}>${inline(c)}</${tag}>`;
  return `<div class="table"><table><thead><tr>${head!.map((c, i) => cell('th', c, i)).join('')}</tr></thead><tbody>${body
    .map((r) => `<tr>${r.map((c, i) => cell('td', c, i)).join('')}</tr>`)
    .join('')}</tbody></table></div>`;
}

function list(lines: string[]): string {
  const ordered = /^\d+\.\s/.test(lines[0]!);
  const items: { text: string; sub: string[] }[] = [];
  for (const l of lines) {
    if (/^\s{2,}[-*]\s/.test(l)) items.at(-1)?.sub.push(l.trim().replace(/^[-*]\s/, ''));
    else items.push({ text: l.replace(/^(\d+\.|[-*])\s/, ''), sub: [] });
  }
  const tag = ordered ? 'ol' : 'ul';
  return `<${tag}>${items
    .map((it) => `<li>${inline(it.text)}${it.sub.length ? `<ul>${it.sub.map((s) => `<li>${inline(s)}</li>`).join('')}</ul>` : ''}</li>`)
    .join('')}</${tag}>`;
}

export function replyHtml(md: string): string {
  const out: string[] = [];
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; ) {
    const l = lines[i]!;
    const run = (test: (s: string) => boolean) => {
      const start = i;
      while (i < lines.length && test(lines[i]!)) i++;
      return lines.slice(start, i);
    };
    if (!l.trim()) i++;
    else if (/^#{1,4}\s/.test(l)) {
      out.push(`<h3>${inline(l.replace(/^#+\s/, ''))}</h3>`);
      i++;
    } else if (l.startsWith('|')) out.push(table(run((s) => s.startsWith('|'))));
    else if (/^(\d+\.|[-*])\s/.test(l)) out.push(list(run((s) => /^(\d+\.|[-*])\s/.test(s) || /^\s{2,}[-*]\s/.test(s))));
    else if (/^\*\*[^*]+\*\*$/.test(l.trim())) {
      out.push(`<h4>${esc(l.trim().slice(2, -2))}</h4>`);
      i++;
    } else out.push(`<p>${inline(run((s) => Boolean(s.trim()) && !/^(#|\||\d+\.\s|[-*]\s)/.test(s)).join(' '))}</p>`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- page

export const RECORD_COMMAND = `claude -p "What moved last week across our three stores?" --session-id <uuid> \\
  --mcp-config mcp.json --strict-mcp-config --tools "" --allowedTools mcp__shop-metrics \\
  --output-format stream-json --verbose
claude -p "Why did Dew Theory's refund rate jump?" --resume <uuid> ...same flags
claude -p "Who owes us money, and how late is it?" --resume <uuid> ...same flags`;

export function claudePage(turns: Turn[], opts: { css: string; fonts: string; indexHref: string; reportHref: string; asOf: string }): string {
  const first = turns[0];
  const model = first?.model ?? 'Claude';
  const date = first?.at?.slice(0, 10) ?? '';
  const calls = turns.flatMap((t) => t.items).filter((x) => x.kind === 'call').length;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${head({
  title: 'Three questions to Claude, answered through shop-metrics-mcp',
  description: `A recorded Claude Code session: what moved last week, why a refund rate jumped, who owes money. ${plural(calls, 'tool call')}, each with the result Claude received and its SQL.`,
  path: 'claude.html',
})}
${opts.fonts}
<style>
${opts.css}
header,.badge,footer{max-width:1000px}
.session{max-width:1000px;margin:0 auto;padding:0 24px 56px}
.cmd{margin:0 0 22px;border:1px solid var(--line);border-radius:10px;background:var(--panel2)}
.cmd summary{cursor:pointer;padding:12px 16px;font:12.5px var(--mono);color:var(--soft)}
.cmd pre{margin:0;padding:0 16px 14px;font:12.5px/1.6 var(--mono);color:#d4d4d4;overflow-x:auto}
.turn{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:22px 24px 16px;margin:0 0 18px}
.prompt{margin:0 0 16px;font:500 16px/1.45 var(--mono);color:var(--text);display:flex;gap:12px}
.prompt span{color:var(--accent)}
.items{list-style:none;margin:0;padding:0}
.call{margin:0 0 6px}
.call summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:14px minmax(0,1fr);column-gap:10px;padding:6px 8px;margin:0 -8px;border-radius:8px;font:13px/1.5 var(--mono)}
.call summary::-webkit-details-marker{display:none}
.call summary:hover{background:rgba(255,255,255,.03)}
.call summary:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--good);margin-top:6px}
.call.error .dot{background:var(--bad)}
.tool{color:var(--text);font-weight:500}
.args{color:var(--soft);word-break:break-word}
.pv{grid-column:2;color:var(--soft);font-size:12.5px;padding-left:14px;border-left:1px solid var(--line2);margin-top:2px}
.result{margin:8px 0 14px 24px}
.rl{margin:12px 0 6px;font:11.5px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--soft)}
pre.json,.result pre.sql{max-height:360px;overflow:auto}
pre.json{margin:0;overflow:auto;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:12px 14px;font:12px/1.55 var(--mono);color:#cfcfcf}
.reply{margin:14px 0 6px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted)}
.reply p,.reply ul,.reply ol{margin:0 0 12px}
.reply ul,.reply ol{padding-left:22px}
.reply ul{list-style:disc}.reply ol{list-style:decimal}
.reply li{margin:0 0 6px}
.reply li ul{margin:6px 0 0}
.reply strong{color:var(--text);font-weight:600}
.reply h3{font-size:17px;font-weight:600;letter-spacing:-.01em;color:var(--text);margin:20px 0 8px}
.reply h4{font-size:15px;font-weight:600;color:var(--text);margin:18px 0 6px}
.reply h3:first-child,.reply h4:first-child{margin-top:0}
.reply .table{margin:4px 0 16px}
.reply td{white-space:normal;min-width:90px}
.reply code{font:12.5px var(--mono)}
.foot{margin:8px 0 0;font:12px var(--mono);color:var(--soft)}
@media (max-width:520px){.session{padding-left:16px;padding-right:16px}.turn{padding:18px 16px 12px}.result{margin-left:0}}
</style></head>
<body>
<header>
  <div>
    <div class="brand">shop-metrics-mcp · recorded run</div>
    <h1>Three questions to Claude. <em>Every number came through the tools.</em></h1>
    <p class="lede">A Claude Code session over the sample data, run headless as one conversation. This server was its only tool source and Claude Code's own tools were turned off, so Claude could only call <code>list_metrics</code>, <code>metric</code>, <code>top_movers</code> and <code>explain</code>. Open any call to see what it returned and the SQL behind it.</p>
  </div>
  <div class="links">
    <a class="btn primary" href="${opts.indexHref}">Tool answers</a>
    <a class="btn" href="${opts.reportHref}">Monday report</a>
    <a class="btn" href="https://github.com/isaiahbjork/shop-metrics-mcp">GitHub</a>
  </div>
</header>
<div class="badge"><b>Recorded ${esc(date)}</b> · ${esc(model)} in Claude Code ${esc(first?.version ?? '')} · ${plural(calls, 'tool call')} · sample data through ${esc(opts.asOf)} · rendered from <a href="https://github.com/isaiahbjork/shop-metrics-mcp/blob/main/docs/recording/transcript.jsonl">docs/recording/transcript.jsonl</a></div>
<main class="session">
<details class="cmd"><summary>The commands (scripts/record-claude.ts)</summary><pre>${esc(RECORD_COMMAND)}</pre></details>
${turns
  .map(
    (t) => `<section class="turn">
  <p class="prompt item"><span aria-hidden="true">&gt;</span>${esc(t.question)}</p>
  <ol class="items">
${t.items.map((it) => (it.kind === 'call' ? renderCall(it) : `<li class="item reply">${replyHtml(it.text)}</li>`)).join('\n')}
  </ol>
  <p class="foot">${plural(t.items.filter((x) => x.kind === 'call').length, 'tool call')} · ${((t.ms ?? 0) / 1000).toFixed(1)} s</p>
</section>`,
  )
  .join('\n')}
</main>
<footer>The numbers are generated sample data (three stores, deterministic seed), not a client's books. Claude's replies are shown as it wrote them.</footer>
</body></html>
`;
}
