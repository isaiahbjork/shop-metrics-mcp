/**
 * The one fixed warehouse schema. Every connector (Shopify, QuickBooks, ad CSVs,
 * the sample generator) produces rows for these tables, and metrics.yml reads
 * only these tables. Amounts are in the store's currency, dates in store-local time.
 */

export type ColumnType = 'VARCHAR' | 'DATE' | 'TIMESTAMP' | 'BOOLEAN' | 'INTEGER' | 'BIGINT' | 'DOUBLE' | 'DECIMAL(12,2)';

export interface Table {
  columns: Record<string, ColumnType>;
  /** Column(s) that identify a row. A later load replaces an earlier row with the same key. */
  key: string[];
}

export const SCHEMA = {
  stores: {
    columns: { store_id: 'VARCHAR', name: 'VARCHAR', platform: 'VARCHAR', currency: 'VARCHAR', timezone: 'VARCHAR' },
    key: ['store_id'],
  },
  orders: {
    columns: {
      order_id: 'VARCHAR',
      store_id: 'VARCHAR',
      order_number: 'VARCHAR',
      created_at: 'TIMESTAMP',
      order_date: 'DATE',
      channel: 'VARCHAR',
      customer_id: 'VARCHAR',
      customer_type: 'VARCHAR', // 'new' | 'returning'
      discount_code: 'VARCHAR',
      gross_sales: 'DECIMAL(12,2)',
      discounts: 'DECIMAL(12,2)',
      shipping: 'DECIMAL(12,2)',
      tax: 'DECIMAL(12,2)',
      cancelled: 'BOOLEAN',
    },
    key: ['order_id'],
  },
  order_lines: {
    columns: {
      line_id: 'VARCHAR',
      order_id: 'VARCHAR',
      store_id: 'VARCHAR',
      order_date: 'DATE',
      product: 'VARCHAR',
      product_type: 'VARCHAR',
      quantity: 'INTEGER',
      gross_sales: 'DECIMAL(12,2)',
      discounts: 'DECIMAL(12,2)',
      cogs: 'DECIMAL(12,2)',
    },
    key: ['line_id'],
  },
  refunds: {
    columns: {
      refund_id: 'VARCHAR',
      order_id: 'VARCHAR',
      store_id: 'VARCHAR',
      refund_date: 'DATE',
      product: 'VARCHAR',
      product_type: 'VARCHAR',
      amount: 'DECIMAL(12,2)',
      reason: 'VARCHAR',
    },
    key: ['refund_id'],
  },
  ad_spend: {
    columns: {
      date: 'DATE',
      store_id: 'VARCHAR',
      platform: 'VARCHAR', // 'meta' | 'google'
      campaign: 'VARCHAR',
      spend: 'DECIMAL(12,2)',
      impressions: 'BIGINT',
      clicks: 'BIGINT',
      conversions: 'DOUBLE',
      conversion_value: 'DECIMAL(12,2)',
    },
    key: ['date', 'store_id', 'platform', 'campaign'],
  },
  invoices: {
    columns: {
      invoice_id: 'VARCHAR',
      store_id: 'VARCHAR',
      customer: 'VARCHAR',
      doc_number: 'VARCHAR',
      txn_date: 'DATE',
      due_date: 'DATE',
      total: 'DECIMAL(12,2)',
    },
    key: ['invoice_id'],
  },
  invoice_payments: {
    columns: { payment_id: 'VARCHAR', invoice_id: 'VARCHAR', txn_date: 'DATE', amount: 'DECIMAL(12,2)' },
    key: ['payment_id', 'invoice_id'],
  },
} as const satisfies Record<string, Table>;

export type TableName = keyof typeof SCHEMA;
export const TABLES = Object.keys(SCHEMA) as TableName[];

type TsType<T extends ColumnType> = T extends 'BOOLEAN'
  ? boolean
  : T extends 'INTEGER' | 'BIGINT' | 'DOUBLE' | 'DECIMAL(12,2)'
    ? number
    : string;

/** A row of table T as plain JS values: dates as 'YYYY-MM-DD', timestamps as 'YYYY-MM-DD HH:MM:SS'. */
export type Row<T extends TableName> = {
  -readonly [C in keyof (typeof SCHEMA)[T]['columns']]: TsType<(typeof SCHEMA)[T]['columns'][C]> | null;
};

/** Everything one connector run produced, grouped by table. */
export type Rows = { [T in TableName]?: Row<T>[] };

export function ddl(table: TableName): string {
  const t: Table = SCHEMA[table];
  const cols = Object.entries(t.columns).map(([name, type]) => `  ${name} ${type}`);
  return `CREATE TABLE ${table} (\n${cols.join(',\n')},\n  PRIMARY KEY (${t.key.join(', ')})\n);`;
}
