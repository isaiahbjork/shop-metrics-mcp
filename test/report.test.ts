import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import nodemailer from 'nodemailer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MetricsEngine } from '../src/metrics/engine.js';
import { sendReport } from '../src/report/email.js';
import { renderReportHtml, renderReportText } from '../src/report/html.js';
import { checkSummary, promptFor, recordNarrative, replayNarrative } from '../src/report/narrative.js';
import { buildWeeklyReport, type WeeklyReport } from '../src/report/weekly.js';
import { DuckDBInstance } from '@duckdb/node-api';
import { copyFileSync } from 'node:fs';
import { MetricsEngine as Engine } from '../src/metrics/engine.js';
import { METRICS, sampleEngine, sampleWarehouse } from './helpers.js';

let engine: MetricsEngine;
let report: WeeklyReport;
beforeAll(async () => {
  engine = await sampleEngine();
  report = await buildWeeklyReport(engine, { week: '2026-W47' });
});
afterAll(() => engine.close());

const context = () => promptFor(report).split('\n')[0]!;
/** The id of the fact about Dew Theory's refund rate, wherever it lands in the list. */
const dewRefunds = () => report.facts.find((f) => f.text.startsWith('Dew Theory, refund rate:'))!.id;

describe('weekly report', () => {
  it('says where each source ends, and leads with a source that stopped before the week did', async () => {
    expect(report.data.every((d) => d.to === '2026-11-22' && !d.stale)).toBe(true);
    expect(renderReportHtml(report, replayNarrative(report, '/nonexistent'))).toContain('Data through: Shopify orders 22 Nov');

    // The week's ad export never arrived.
    const path = await sampleWarehouse();
    const noAds = join(mkdtempSync(join(tmpdir(), 'shop-metrics-noads-')), 'w.duckdb');
    copyFileSync(path, noAds);
    const db = await DuckDBInstance.create(noAds);
    const conn = await db.connect();
    await conn.run("DELETE FROM ad_spend WHERE date > DATE '2026-11-15'");
    conn.closeSync();
    db.closeSync();
    const e = await Engine.open({ warehouse: noAds, metrics: METRICS });
    try {
      const r = await buildWeeklyReport(e, { week: '2026-W47' });
      const ads = r.data.find((d) => d.label.startsWith('Ad spend'))!;
      expect(ads).toMatchObject({ to: '2026-11-15', stale: true });
      expect(r.summary.points[0]!.text).toMatch(/^Ad spend .* stops on 2026-11-15/);
      expect(r.summary.points[0]!.facts).toEqual([ads.fact]);
    } finally {
      e.close();
    }
  });

  it('flags the planted problems, each with a driver', () => {
    expect(report.summary.headline).toBe('8 unusual moves across 3 of 3 stores in 2026-W47');
    const drivers = Object.fromEntries(report.flags.map((f) => [`${f.store}: ${f.metric.name}`, f.why.driver?.segment ?? f.why.partDriver?.segment]));
    expect(drivers['Dew Theory: refund_rate']).toBe('SPF 40 Fluid');
    expect(drivers['Hearthwood Coffee: orders']).toBe('FRIENDS40');
    expect(drivers['Tangent Tonic: ad_spend']).toBe('Prospecting - Advantage+');
    expect(report.flags.every((f) => f.series.length === 9)).toBe(true);
  });

  it("doesn't call it good news when the same cause cost margin, and leads with bad news", () => {
    const hw = report.flags.filter((f) => f.store === 'Hearthwood Coffee');
    expect(hw.find((f) => f.metric.name === 'orders')).toMatchObject({ verdict: 'neutral', linkedTo: ['gross margin'] });
    expect(hw.find((f) => f.metric.name === 'gross_margin')!.verdict).toBe('bad');
    expect(report.summary.points.map((p) => p.text.split(':')[0])).toEqual(['Dew Theory', 'Hearthwood Coffee', 'Tangent Tonic', 'Receivables']);
    expect(report.summary.points[1]!.text).toBe(
      'Hearthwood Coffee: discount code FRIENDS40 drove new customers 178 (usually 63), orders 400 (usually 259) and net sales $11,464 ' +
        '(usually $8,617), but took gross margin to 56.4% (usually 59.2%).',
    );
  });

  it('reports receivables aging, with the account that stopped paying', () => {
    expect(report.receivables?.late[0]).toMatchObject({ customer: 'Blue Fern Market', oldest: '61-90 days' });
    expect(report.receivables!.buckets.reduce((s, b) => s + b.value, 0)).toBeCloseTo(report.receivables!.total, 2);
  });

  it('only covers complete ISO weeks', async () => {
    await expect(buildWeeklyReport(engine, { week: '2026-11' })).rejects.toThrow('one complete ISO week');
  });

  it('builds a template summary that passes its own number check', () => {
    expect(checkSummary(report.summary, report.facts, context())).toEqual([]);
  });
});

describe('number check on a written summary', () => {
  it('rejects a number that no cited fact contains', () => {
    const bad = { headline: 'Refunds spiked', points: [{ text: 'Dew Theory refunds tripled to $9,999.', facts: [dewRefunds()] }] };
    expect(checkSummary(bad, report.facts, context())[0]).toContain('"$9,999"');
  });

  it('rejects a number taken from a fact the point does not cite', () => {
    const wrongCite = { headline: 'x', points: [{ text: 'Refund rate hit 13.9%.', facts: ['F1'] }] };
    expect(checkSummary(wrongCite, report.facts, context())).toHaveLength(1);
  });

  it('rejects unknown fact ids', () => {
    expect(checkSummary({ headline: 'x', points: [{ text: 'ok', facts: ['F99'] }] }, report.facts, context())).toEqual(['unknown fact ids F99']);
  });
});

describe('recording and replay', () => {
  // Test double: stands in for the Anthropic client. Its output is written here, not recorded from a model.
  const stubClient = (summary: unknown, seen: { params?: any }) =>
    ({
      beta: {
        messages: {
          parse: async (params: unknown) => {
            seen.params = params;
            return { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', parsed_output: summary, usage: { input_tokens: 3000, output_tokens: 800 }, content: [] };
          },
        },
      },
    }) as unknown as Anthropic;

  it('records one call with its request, usage and cost, then replays it without a client', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-rec-'));
    const summary = { headline: 'Dew Theory refunds jumped', points: [{ text: 'Dew Theory refund rate was 13.9% against a usual 2.8%.', facts: [dewRefunds()] }] };
    const seen: { params?: any } = {};
    const rec = await recordNarrative(report, dir, { client: stubClient(summary, seen) });
    expect(seen.params).toMatchObject({ model: 'claude-sonnet-5-5', fallbacks: 'default', output_config: { effort: 'medium' } });
    expect(seen.params.messages[0].content).toContain(`${dewRefunds()}: Dew Theory, refund rate: 13.9%`);
    expect(rec.cost_usd).toBe(0.014); // 3,000 x $2/M + 800 x $10/M

    const replay = replayNarrative(report, dir);
    expect(replay.source).toBe('recording');
    expect(replay.summary.headline).toBe('Dew Theory refunds jumped');

    const changed = { ...report, facts: [...report.facts, { id: 'F99', text: 'new data' }] };
    const stale = replayNarrative(changed, dir);
    expect(stale.source).toBe('template');
    expect(stale.source === 'template' && stale.reason).toContain('different numbers');
  });

  it('keeps the template when the model writes a number the facts do not have', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shop-metrics-rec-'));
    const invented = { headline: 'x', points: [{ text: 'Sales will reach $50,000 next week.', facts: ['F1'] }] };
    await expect(recordNarrative(report, dir, { client: stubClient(invented, {}) })).rejects.toThrow('failed the number check');
    const replay = replayNarrative(report, dir);
    expect(replay.source).toBe('template');
  });

  it('falls back to the template when nothing is recorded', () => {
    const r = replayNarrative(report, mkdtempSync(join(tmpdir(), 'shop-metrics-rec-')));
    expect(r.source === 'template' && r.reason).toContain('node dist/cli.js record --week 2026-W47');
  });
});

describe('output', () => {
  it('renders HTML with the summary, the flags, the facts and the SQL', () => {
    const html = renderReportHtml(report, replayNarrative(report, mkdtempSync(join(tmpdir(), 'x-'))));
    expect(html).toContain('Week of 16–22 Nov 2026');
    expect(html).toContain(`id="${dewRefunds()}"`);
    expect(html).toContain('WITH sales_totals AS');
    expect(html).not.toMatch(/undefined|NaN|\[object Object\]/);
  });

  it('builds an email with HTML and text parts (sent to a local JSON transport, not over SMTP)', async () => {
    const narrative = replayNarrative(report, mkdtempSync(join(tmpdir(), 'x-')));
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const id = await sendReport(
      { from: 'reports@example.com', to: ['owner@example.com'], subject: 'Monday report', html: renderReportHtml(report, narrative), text: renderReportText(report, narrative) },
      transport,
    );
    expect(id).toBeTruthy();
    await expect(sendReport({ from: 'a@b.c', to: [], subject: '', html: '', text: '' }, transport)).rejects.toThrow('No recipients');
  });
});
