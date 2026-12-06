/**
 * Records Claude Code answering three questions through this server, as one
 * headless conversation. Each turn is one `claude -p` call that can see only
 * this MCP server (--strict-mcp-config) and none of Claude Code's own tools
 * (--tools ""), so every number in the answers came through the four tools.
 *
 *   npm run build && npm run warehouse && npx tsx scripts/record-claude.ts
 *
 * Needs Claude Code installed and logged in. Writes docs/recording/:
 *   transcript.jsonl  Claude Code's stream-json output for the three turns. The
 *                     changes, all made here: each turn starts with a
 *                     {"type":"prompt"} line holding the question passed to
 *                     `claude -p` (stream-json doesn't echo it); the init line
 *                     keeps only the model, tools, MCP server status and version;
 *                     progress lines (thinking-token counts, account rate-limit
 *                     status) are dropped; this folder's path is written as ".".
 *   audit.jsonl       the server's own log of the same tool calls, with the SQL.
 *
 * Each turn runs once. If one fails, look at the output rather than re-running.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from '../src/config.js';

const QUESTIONS = [
  'What moved last week across our three stores?',
  "Why did Dew Theory's refund rate jump?",
  'Who owes us money, and how late is it?',
];

const OUT = join(ROOT, 'docs', 'recording');
mkdirSync(OUT, { recursive: true });
rmSync(join(OUT, 'transcript.jsonl'), { force: true });
rmSync(join(OUT, 'audit.jsonl'), { force: true });

// The same shape as claude_desktop_config.json, with the real path filled in.
const tmp = mkdtempSync(join(tmpdir(), 'shop-metrics-'));
const mcpConfig = join(tmp, 'mcp.json');
writeFileSync(
  mcpConfig,
  JSON.stringify({
    mcpServers: {
      'shop-metrics': { command: process.execPath, args: [join(ROOT, 'dist', 'cli.js'), 'serve'], env: { SHOP_METRICS_AUDIT_LOG: join(OUT, 'audit.jsonl') } },
    },
  }),
);

const DROPPED = new Set(['rate_limit_event', 'system/thinking_tokens']);

const trim = (line: string): string | null => {
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (DROPPED.has(String(msg.type)) || DROPPED.has(`${msg.type}/${msg.subtype}`)) return null;
  if (msg.type === 'system' && msg.subtype === 'init') {
    const { type, subtype, session_id, model, tools, mcp_servers, claude_code_version } = msg as Record<string, unknown>;
    return JSON.stringify({ type, subtype, session_id, model, tools, mcp_servers, claude_code_version });
  }
  return line.split(ROOT).join('.');
};

const session = randomUUID();
const lines: string[] = [];
try {
  QUESTIONS.forEach((question, i) => {
    const args = [
      '-p', question,
      ...(i === 0 ? ['--session-id', session] : ['--resume', session]),
      '--mcp-config', mcpConfig, '--strict-mcp-config',
      '--tools', '',
      '--allowedTools', 'mcp__shop-metrics',
      '--output-format', 'stream-json', '--verbose',
    ];
    console.error(`turn ${i + 1}: ${question}`);
    lines.push(JSON.stringify({ type: 'prompt', turn: i + 1, text: question }));
    const out = execFileSync('claude', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 10 * 60_000 });
    for (const line of out.split('\n')) {
      const kept = line.trim() ? trim(line) : null;
      if (kept) lines.push(kept);
    }
    writeFileSync(join(OUT, 'transcript.jsonl'), `${lines.join('\n')}\n`);
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.error(`wrote ${lines.length} lines to docs/recording/transcript.jsonl`);
