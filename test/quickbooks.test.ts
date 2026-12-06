/**
 * The QuickBooks Online adapter against fixtures shaped like Intuit's
 * documented Accounting API payloads (query responses, faults, OAuth token
 * responses). A stub fetch (a test double) serves them; no Intuit account is involved.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { faultMessage, mapReceivables, QboInvoice, QboPayment, QuickBooksClient, syncQuickBooks } from '../src/connectors/quickbooks.js';
import { ROOT } from './helpers.js';

const fixture = (name: string) => JSON.parse(readFileSync(join(ROOT, 'test/fixtures/quickbooks', `${name}.json`), 'utf8'));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const creds = () => ({ realmId: '9341453050298145', clientId: 'ABcid', clientSecret: 'secret', refreshToken: 'AB11-old', environment: 'production' as const });
const mapping = { by: 'class' as const, stores: { Hearthwood: 'hearthwood', 'Tangent Tonic': 'tangent-tonic' }, default: 'dew-theory' };

function stubIntuit(script: { tokenStatus?: number; firstQuery401?: boolean } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  let expired = script.firstQuery401 ?? false;
  const f = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (url.startsWith('https://oauth.platform.intuit.com/')) {
      return script.tokenStatus ? json(fixture('token-invalid-grant'), script.tokenStatus) : json(fixture('token'));
    }
    if (expired) {
      expired = false;
      return json(fixture('fault-401'), 401);
    }
    const q = new URL(url).searchParams.get('query') ?? '';
    if (q.startsWith("SELECT * FROM Invoice WHERE Balance > '0'")) return json(fixture('open-invoice-query'));
    if (q.startsWith('SELECT * FROM Invoice')) return json(fixture('invoice-query'));
    if (q.startsWith('SELECT * FROM Payment WHERE Id IN')) return json(fixture('older-payment-query'));
    if (q.startsWith('SELECT * FROM Payment')) return json(fixture('payment-query'));
    return json(fixture('fault-validation'), 400);
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe('QuickBooksClient', () => {
  it('signs in with the refresh token and queries the v3 endpoint at minor version 75', async () => {
    const stub = stubIntuit();
    const rotated: string[] = [];
    const client = new QuickBooksClient(creds(), { fetch: stub.fetch, onRefreshToken: (t) => rotated.push(t) });
    const r = await syncQuickBooks(client, mapping, { since: '2026-08-01' });

    const [token, invoices] = stub.calls;
    expect(token!.init.headers).toMatchObject({ authorization: `Basic ${Buffer.from('ABcid:secret').toString('base64')}` });
    expect(String(token!.init.body)).toBe('grant_type=refresh_token&refresh_token=AB11-old');
    const url = new URL(invoices!.url);
    expect(url.origin + url.pathname).toBe('https://quickbooks.api.intuit.com/v3/company/9341453050298145/query');
    expect(url.searchParams.get('minorversion')).toBe('75');
    expect(url.searchParams.get('query')).toBe("SELECT * FROM Invoice WHERE TxnDate >= '2026-08-01' STARTPOSITION 1 MAXRESULTS 1000");
    expect(invoices!.init.headers).toMatchObject({ authorization: `Bearer ${fixture('token').access_token}`, accept: 'application/json' });
    // Intuit rotated the refresh token; the new one is handed back to be saved.
    expect(rotated).toEqual(['AB11780000000rotatedRefreshTokenForTests']);
    expect(r.counts).toEqual({ invoices: 4, payments: 3 });
  });

  it('keeps open invoices older than the window, with the older payments they link to', async () => {
    const stub = stubIntuit();
    const r = await syncQuickBooks(new QuickBooksClient(creds(), { fetch: stub.fetch }), mapping, { since: '2026-08-01' });
    const queries = stub.calls.filter((c) => c.url.includes('/query')).map((c) => new URL(c.url).searchParams.get('query'));
    expect(queries).toContain("SELECT * FROM Invoice WHERE Balance > '0' STARTPOSITION 1 MAXRESULTS 1000");
    expect(queries).toContain("SELECT * FROM Payment WHERE Id IN ('3990') STARTPOSITION 1 MAXRESULTS 1000");
    const old = r.rows.invoices.find((i) => i.invoice_id === '61')!;
    expect(old).toMatchObject({ customer: 'Corner Pantry Co.', txn_date: '2025-06-02', total: 940 });
    const paid = r.rows.invoice_payments.filter((p) => p.invoice_id === '61').reduce((s, p) => s + (p.amount ?? 0), 0);
    expect(940 - paid).toBe(640); // the Balance QuickBooks reports for it
  });

  it('refreshes an expired access token once and retries', async () => {
    const stub = stubIntuit({ firstQuery401: true });
    const client = new QuickBooksClient(creds(), { fetch: stub.fetch });
    await client.query('SELECT * FROM Invoice STARTPOSITION 1 MAXRESULTS 1');
    expect(stub.calls.filter((c) => c.url.includes('oauth')).length).toBe(2);
  });

  it('turns Intuit errors into readable messages', async () => {
    const bad = new QuickBooksClient(creds(), { fetch: stubIntuit({ tokenStatus: 400 }).fetch });
    await expect(bad.query('SELECT * FROM Invoice')).rejects.toThrow('QuickBooks sign-in failed (400 invalid_grant: Incorrect or invalid refresh token)');
    const client = new QuickBooksClient(creds(), { fetch: stubIntuit().fetch });
    await expect(client.query('SELECT * FROM Bill')).rejects.toThrow('Error parsing query (QueryParserError');
    expect(faultMessage(fixture('fault-401'))).toContain('Token expired');
  });

  it('only sends SELECT statements and needs every credential', async () => {
    const client = new QuickBooksClient(creds(), { fetch: stubIntuit().fetch });
    await expect(client.query("UPDATE Invoice SET Balance = 0")).rejects.toThrow('read-only');
    expect(() => new QuickBooksClient({ ...creds(), realmId: '' })).toThrow('QuickBooks realmId is not set');
  });

  it('pages until a short page', async () => {
    const page = (n: number) => ({ QueryResponse: { Invoice: Array.from({ length: n }, (_, i) => ({ ...fixture('invoice-query').QueryResponse.Invoice[0], Id: String(i) })) }, time: 'x' });
    const starts: string[] = [];
    const f = (async (url: string) => {
      if (url.includes('oauth')) return json(fixture('token'));
      const q = new URL(url).searchParams.get('query')!;
      starts.push(/STARTPOSITION (\d+)/.exec(q)![1]!);
      return json(starts.length === 1 ? page(1000) : page(7));
    }) as unknown as typeof fetch;
    const rows = await new QuickBooksClient(creds(), { fetch: f }).all('Invoice', QboInvoice, "TxnDate >= '2026-01-01'");
    expect(rows).toHaveLength(1007);
    expect(starts).toEqual(['1', '1001']);
  });
});

describe('mapReceivables', () => {
  const invoices = fixture('invoice-query').QueryResponse.Invoice.map((i: unknown) => QboInvoice.parse(i));
  const payments = fixture('payment-query').QueryResponse.Payment.map((p: unknown) => QboPayment.parse(p));

  it('maps invoices to stores by class, with a fallback, and links payments to invoices', () => {
    const { rows, warnings } = mapReceivables(invoices, payments, mapping);
    expect(rows.invoices.map((i) => [i.invoice_id, i.store_id, i.customer, i.due_date, i.total])).toEqual([
      ['379', 'tangent-tonic', 'Blue Fern Market', '2026-09-23', 1049.26],
      ['380', 'hearthwood', 'Juniper & Rye Cafe', '2026-09-24', 512.4],
      ['381', 'dew-theory', 'Saltwater Spa', '2026-09-25', 880],
    ]);
    // Only Invoice links count; the credit-memo line on payment 4102 is ignored.
    expect(rows.invoice_payments).toEqual([
      { payment_id: '4101', invoice_id: '380', txn_date: '2026-09-21', amount: 512.4 },
      { payment_id: '4102', invoice_id: '381', txn_date: '2026-09-30', amount: 528 },
    ]);
    expect(warnings).toEqual([]);
  });

  it('agrees with the balance QuickBooks reports on each invoice', () => {
    const { rows } = mapReceivables(invoices, payments, mapping);
    for (const inv of invoices) {
      const paid = rows.invoice_payments.filter((p) => p.invoice_id === inv.Id).reduce((s, p) => s + (p.amount ?? 0), 0);
      expect(Math.round((inv.TotalAmt - paid) * 100) / 100).toBe(inv.Balance);
    }
  });

  it('skips invoices it cannot place, and says which', () => {
    const { rows, warnings } = mapReceivables(invoices, payments, { by: 'class', stores: { Hearthwood: 'hearthwood' } });
    expect(rows.invoices).toHaveLength(1);
    expect(warnings[0]).toContain('class Tangent Tonic, (none)');
  });
});
