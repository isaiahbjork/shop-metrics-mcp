/**
 * QuickBooks Online, read-only: invoices and the payments applied to them,
 * which is what AR aging needs. Written against Intuit's Accounting API
 * (v3 query endpoint, minor version 75) and OAuth 2.0 refresh flow. It needs
 * the client's own QuickBooks app credentials (client id and secret from the
 * Intuit developer portal, a refresh token, and the company's realm id).
 */
import { z } from 'zod';
import type { Row, Rows } from '../warehouse/schema.js';

export const QBO_MINOR_VERSION = 75;
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const BASE = { production: 'https://quickbooks.api.intuit.com', sandbox: 'https://sandbox-quickbooks.api.intuit.com' } as const;
const PAGE = 1000; // the API's maximum MAXRESULTS

export class QuickBooksError extends Error {}

export interface QboCredentials {
  realmId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  environment: keyof typeof BASE;
}

// ---------------------------------------------------------------- response types (the fields this connector reads)

const Ref = z.object({ value: z.string(), name: z.string().optional() });
const LinkedTxn = z.object({ TxnId: z.string(), TxnType: z.string() });

export const QboInvoice = z.object({
  Id: z.string(),
  DocNumber: z.string().optional(),
  TxnDate: z.string(),
  DueDate: z.string().optional(),
  TotalAmt: z.number(),
  Balance: z.number(),
  CustomerRef: Ref,
  ClassRef: Ref.optional(),
  DepartmentRef: Ref.optional(),
  LinkedTxn: z.array(LinkedTxn).optional(),
  MetaData: z.object({ CreateTime: z.string(), LastUpdatedTime: z.string() }),
});
export const QboPayment = z.object({
  Id: z.string(),
  TxnDate: z.string(),
  TotalAmt: z.number(),
  UnappliedAmt: z.number().optional(),
  CustomerRef: Ref,
  Line: z.array(z.object({ Amount: z.number(), LinkedTxn: z.array(LinkedTxn) })).default([]),
  MetaData: z.object({ CreateTime: z.string(), LastUpdatedTime: z.string() }),
});
export type QboInvoice = z.infer<typeof QboInvoice>;
export type QboPayment = z.infer<typeof QboPayment>;

const QueryResponse = <T extends z.ZodType>(entity: string, item: T) =>
  z.object({
    QueryResponse: z.object({ [entity]: z.array(item).optional(), startPosition: z.number().optional(), maxResults: z.number().optional() }),
    time: z.string(),
  });

/** Intuit's error bodies: "Fault"/"Error" for most errors, lowercase "fault"/"error" for authentication. */
const Fault = z.object({
  Fault: z.object({ Error: z.array(z.object({ Message: z.string(), Detail: z.string().optional(), code: z.string() })), type: z.string() }).optional(),
  fault: z.object({ error: z.array(z.object({ message: z.string(), detail: z.string().optional(), code: z.string() })), type: z.string() }).optional(),
});

export function faultMessage(body: unknown): string | null {
  const f = Fault.safeParse(body);
  if (!f.success) return null;
  if (f.data.Fault) return f.data.Fault.Error.map((e) => `${e.Message}${e.Detail ? ` (${e.Detail})` : ''} [${f.data.Fault!.type} ${e.code}]`).join('; ');
  if (f.data.fault) return f.data.fault.error.map((e) => `${e.detail ?? e.message} [${f.data.fault!.type} ${e.code}]`).join('; ');
  return null;
}

// ---------------------------------------------------------------- client

export class QuickBooksClient {
  private accessToken: string | null = null;

  constructor(
    private readonly creds: QboCredentials,
    private readonly opts: {
      fetch?: typeof fetch;
      /** Intuit rotates refresh tokens; persist the new one or the next sync can't sign in. */
      onRefreshToken?: (token: string) => void;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    for (const [k, v] of Object.entries(creds)) if (!v) throw new QuickBooksError(`QuickBooks ${k} is not set.`);
  }

  private get fetch() {
    return this.opts.fetch ?? fetch;
  }

  async refresh(): Promise<void> {
    const res = await this.fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${this.creds.clientId}:${this.creds.clientSecret}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.creds.refreshToken }).toString(),
    });
    const body = (await res.json()) as { access_token?: string; refresh_token?: string; error?: string; error_description?: string };
    if (!res.ok || !body.access_token) {
      throw new QuickBooksError(
        `QuickBooks sign-in failed (${res.status} ${body.error ?? ''}${body.error_description ? `: ${body.error_description}` : ''}). ` +
          'Refresh tokens expire after 100 days unused; reconnect the app to get a new one.',
      );
    }
    this.accessToken = body.access_token;
    if (body.refresh_token && body.refresh_token !== this.creds.refreshToken) {
      this.creds.refreshToken = body.refresh_token;
      this.opts.onRefreshToken?.(body.refresh_token);
    }
  }

  /** One query-language statement, e.g. "SELECT * FROM Invoice STARTPOSITION 1 MAXRESULTS 1000". */
  async query(statement: string): Promise<unknown> {
    if (!/^\s*select\b/i.test(statement)) throw new QuickBooksError('Only SELECT statements: this connector is read-only.');
    const url = `${BASE[this.creds.environment]}/v3/company/${encodeURIComponent(this.creds.realmId)}/query?` +
      new URLSearchParams({ query: statement, minorversion: String(QBO_MINOR_VERSION) }).toString();
    for (let attempt = 0; ; attempt++) {
      if (!this.accessToken) await this.refresh();
      const res = await this.fetch(url, { headers: { authorization: `Bearer ${this.accessToken}`, accept: 'application/json' } });
      if (res.status === 401 && attempt === 0) {
        this.accessToken = null; // expired (they last an hour): refresh once and retry
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        await (this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(2 ** attempt * 1000);
        continue;
      }
      const body = await res.json().catch(() => null);
      const fault = faultMessage(body);
      if (!res.ok || fault) throw new QuickBooksError(`QuickBooks query failed (${res.status}): ${fault ?? 'no error body'}`);
      return body;
    }
  }

  /** Every row of an entity, paged. `where` is a QBO query-language condition built by this module, never user text. */
  async all<T extends z.ZodType>(entity: 'Invoice' | 'Payment', item: T, where: string): Promise<z.infer<T>[]> {
    const schema = QueryResponse(entity, item);
    const out: z.infer<T>[] = [];
    for (let start = 1; ; start += PAGE) {
      const body = await this.query(`SELECT * FROM ${entity} WHERE ${where} STARTPOSITION ${start} MAXRESULTS ${PAGE}`);
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        throw new QuickBooksError(`Unexpected ${entity} response: ${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`);
      }
      const rows = (parsed.data.QueryResponse[entity] ?? []) as z.infer<T>[];
      out.push(...rows);
      if (rows.length < PAGE) return out;
    }
  }
}

// ---------------------------------------------------------------- mapping

/** Which store an invoice belongs to: by QuickBooks class, by location (department), or one store for everything. */
export interface StoreMapping {
  by: 'class' | 'department' | 'none';
  stores: Record<string, string>;
  default?: string;
}

export function mapReceivables(invoices: QboInvoice[], payments: QboPayment[], mapping: StoreMapping) {
  const warnings: string[] = [];
  const unmapped = new Set<string>();
  const rows: Row<'invoices'>[] = [];
  for (const inv of invoices) {
    const key = mapping.by === 'class' ? inv.ClassRef?.name : mapping.by === 'department' ? inv.DepartmentRef?.name : undefined;
    const store = (key && mapping.stores[key]) || mapping.default;
    if (!store) {
      unmapped.add(key ?? '(none)');
      continue;
    }
    rows.push({
      invoice_id: inv.Id,
      store_id: store,
      customer: inv.CustomerRef.name ?? `Customer ${inv.CustomerRef.value}`,
      doc_number: inv.DocNumber ?? null,
      txn_date: inv.TxnDate,
      due_date: inv.DueDate ?? inv.TxnDate,
      total: inv.TotalAmt,
    });
  }
  if (unmapped.size) warnings.push(`Skipped invoices with no store for ${mapping.by} ${[...unmapped].join(', ')}; add them to quickbooks.stores in stores.yml or set default_store.`);

  // Every payment applied to an invoice is kept, including invoices an earlier sync loaded:
  // staging files merge, and the warehouse joins payments to whatever invoices it has.
  const applied: Row<'invoice_payments'>[] = [];
  for (const p of payments) {
    for (const line of p.Line) {
      for (const t of line.LinkedTxn) {
        if (t.TxnType === 'Invoice') applied.push({ payment_id: p.Id, invoice_id: t.TxnId, txn_date: p.TxnDate, amount: line.Amount });
      }
    }
  }
  return { rows: { invoices: rows, invoice_payments: applied } satisfies Rows, warnings };
}

/**
 * Invoices dated on or after `since`, plus every invoice still open however old
 * (the oldest debts are the point of AR aging), and every payment applied to
 * them: those dated in the window, and older ones the invoices link to.
 */
export async function syncQuickBooks(client: QuickBooksClient, mapping: StoreMapping, opts: { since: string }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.since)) throw new QuickBooksError(`since must be YYYY-MM-DD, got '${opts.since}'.`);
  const byId = new Map<string, QboInvoice>();
  for (const inv of await client.all('Invoice', QboInvoice, `TxnDate >= '${opts.since}'`)) byId.set(inv.Id, inv);
  for (const inv of await client.all('Invoice', QboInvoice, "Balance > '0'")) byId.set(inv.Id, inv);
  const invoices = [...byId.values()];

  const payments = await client.all('Payment', QboPayment, `TxnDate >= '${opts.since}'`);
  const have = new Set(payments.map((p) => p.Id));
  const older = [...new Set(invoices.flatMap((i) => (i.LinkedTxn ?? []).filter((t) => t.TxnType === 'Payment').map((t) => t.TxnId)))]
    .filter((id) => !have.has(id) && /^\d+$/.test(id));
  for (let i = 0; i < older.length; i += 100) {
    const ids = older.slice(i, i + 100).map((id) => `'${id}'`).join(', ');
    payments.push(...(await client.all('Payment', QboPayment, `Id IN (${ids})`)));
  }
  return { ...mapReceivables(invoices, payments, mapping), counts: { invoices: invoices.length, payments: payments.length } };
}
