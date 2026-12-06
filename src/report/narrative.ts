/**
 * The one step that uses a model: Claude turns the report's facts into a short
 * plain-English summary. It runs once per report (`node dist/cli.js record`), and
 * the request, the raw response, the token usage and the cost are saved to
 * recordings/. Reports replay the recording, so a report never calls the API
 * by accident and the summary shown is always one a person can audit.
 *
 * Every point must cite fact ids, and every number in the text must appear in
 * a cited fact. A summary that fails that check is not shown.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { Fact, Summary, WeeklyReport } from './weekly.js';

/** A short, fact-bound summary doesn't need Opus; Sonnet writes it well at half the price. `--model` overrides. */
export const DEFAULT_MODEL = 'claude-sonnet-5-5';
/** USD per million tokens (input, output). */
const PRICES: Record<string, [number, number]> = { 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10] };

export const SummarySchema = z.object({
  headline: z
    .string()
    .describe('One line, at most 16 words, naming the most important thing that happened. Each claim names its store and its metric as the facts do, and is stated in a point below.'),
  points: z
    .array(z.object({ text: z.string(), facts: z.array(z.string()).min(1) }))
    .min(1)
    .max(6)
    .describe('2 to 5 short points, most important first. Each cites the fact ids its numbers come from.'),
});

const SYSTEM = `You write the summary at the top of a weekly report for the owner of a small group of online stores.

You get numbered facts. Write a headline and 2 to 5 points:
- Lead with what needs attention this week and the likely cause the facts give. Then good news. Skip what didn't change.
- Use only numbers that appear in the facts, written exactly as they appear. Do not calculate new numbers.
- Every point lists the ids of the facts it uses.
- Name every metric the way its fact does: "refund rate", "gross margin", "platform ROAS", "blended ROAS", "net sales", "average order value". Never write a bare "returns", "return" or "performance": a reader can't tell refunds from ad return.
- Say only what the facts state. A store's number belongs to the store: when a fact names a campaign, product or discount code as the largest driver, call it the driver of the store's change, not the owner of the number. Don't add causes the facts don't give.
- The headline follows the same rules. Each claim in it names the store, the metric as its fact names it, and the direction, and is also stated in a point. Don't join different metrics under one verb.
- Plain words a store owner uses. No jargon like "z-score" or "MAD"; say "usual" for the median of recent weeks.
- If a fact says a move is neither good nor bad by itself, say what it caused instead of judging it.`;

export interface Recording {
  week: string;
  model: string;
  recorded_at: string;
  facts_sha256: string;
  request: { system: string; user: string };
  response: unknown;
  summary: Summary;
  usage: { input_tokens: number; output_tokens: number };
  cost_usd: number;
}

export type NarrativeResult =
  | { source: 'recording'; summary: Summary; recording: Recording }
  | { source: 'template'; summary: Summary; reason: string };

export const factsHash = (facts: Fact[]) => createHash('sha256').update(JSON.stringify(facts)).digest('hex');

export function promptFor(report: WeeklyReport): string {
  return [
    `Week: ${report.week.label} (${report.week.start} to ${report.week.end}), compared with ${report.compare.label} and each store's previous ` +
      `${report.baseline.length} weeks. ${report.stores.length} stores: ${report.stores.join(', ')}. ${report.flags.length} unusual moves flagged.`,
    '',
    'Facts:',
    ...report.facts.map((f) => `${f.id}: ${f.text}`),
  ].join('\n');
}

/** Numbers in prose, as written: $1,234.56, 13.9%, 4.20x, +11.1 pts, 400. */
const NUMBER = /[-+]?\$?\d[\d,]*(?:\.\d+)?(?:%|x| pts)?/g;
const norm = (s: string) => s.replace(/^[+-]/, '').replace(/,/g, '');

/** Problems with a summary: unknown fact ids, or numbers no cited fact contains. Empty means it passes. */
export function checkSummary(summary: Summary, facts: Fact[], context: string): string[] {
  const byId = new Map(facts.map((f) => [f.id, f.text]));
  const problems: string[] = [];
  const allowed = (text: string, sources: string) => {
    const have = new Set((sources.match(NUMBER) ?? []).map(norm));
    for (const n of text.match(NUMBER) ?? []) {
      if (!have.has(norm(n))) problems.push(`"${n}" in "${text.slice(0, 80)}" is not in its cited facts`);
    }
  };
  for (const p of summary.points) {
    const unknown = p.facts.filter((id) => !byId.has(id));
    if (unknown.length) problems.push(`unknown fact ids ${unknown.join(', ')}`);
    allowed(p.text, [context, ...p.facts.map((id) => byId.get(id) ?? '')].join(' '));
  }
  allowed(summary.headline, [context, ...facts.map((f) => f.text)].join(' '));
  return problems;
}

export function recordingPath(dir: string, week: string): string {
  return `${dir}/narrative-${week}.json`;
}

/** Use the recorded summary for this week if it exists, matches today's facts, and passes the number check. */
export function replayNarrative(report: WeeklyReport, dir: string): NarrativeResult {
  const path = recordingPath(dir, report.week.label);
  const template = (reason: string): NarrativeResult => ({ source: 'template', summary: report.summary, reason });
  if (!existsSync(path)) return template(`No recorded summary for ${report.week.label}. Run \`node dist/cli.js record --week ${report.week.label}\` with an Anthropic API key.`);
  const rec = JSON.parse(readFileSync(path, 'utf8')) as Recording;
  if (rec.facts_sha256 !== factsHash(report.facts)) return template(`The recorded summary for ${report.week.label} was written from different numbers; record it again.`);
  const problems = checkSummary(rec.summary, report.facts, promptFor(report).split('\n')[0]!);
  if (problems.length) return template(`The recorded summary failed the number check: ${problems[0]}.`);
  return { source: 'recording', summary: rec.summary, recording: rec };
}

/** One live call. Needs ANTHROPIC_API_KEY (or another credential the SDK finds). Writes the recording. */
export async function recordNarrative(report: WeeklyReport, dir: string, opts: { model?: string; client?: Anthropic } = {}): Promise<Recording> {
  const model = opts.model ?? DEFAULT_MODEL;
  const client = opts.client ?? new Anthropic();
  const user = promptFor(report);
  const response = await client.beta.messages.parse({
    model,
    max_tokens: 16000,
    // If a safety classifier declines, the API retries on a fallback model in the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: SYSTEM,
    messages: [{ role: 'user', content: user }],
    output_config: { format: betaZodOutputFormat(SummarySchema), effort: 'medium' },
  });
  if (response.stop_reason === 'refusal') throw new Error('The model declined to write this summary; the report keeps the template summary.');
  const summary = response.parsed_output;
  if (!summary) throw new Error(`No structured summary came back (stop_reason ${response.stop_reason}).`);

  const problems = checkSummary(summary, report.facts, user.split('\n')[0]!);
  const [inPrice, outPrice] = PRICES[model] ?? [0, 0];
  const usage = { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens };
  const rec: Recording = {
    week: report.week.label,
    model: response.model,
    recorded_at: new Date().toISOString(),
    facts_sha256: factsHash(report.facts),
    request: { system: SYSTEM, user },
    response,
    summary,
    usage,
    cost_usd: Math.round(((usage.input_tokens * inPrice + usage.output_tokens * outPrice) / 1e6) * 10000) / 10000,
  };
  const path = recordingPath(dir, report.week.label);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(rec, null, 2)}\n`);
  if (problems.length) throw new Error(`Recorded to ${path}, but the summary failed the number check, so reports won't show it:\n  ${problems.join('\n  ')}`);
  return rec;
}
