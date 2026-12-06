# shop-metrics-mcp

Ask Claude about your store's numbers, and get the SQL beside every answer.

An MCP server over a small, read-only metrics layer. Shopify orders, QuickBooks Online receivables and Meta/Google ad spend land in one DuckDB file. Claude can ask for a defined metric, split it by up to two dimensions, and compare periods. It can't write SQL. The server compiles the query from `metrics.yml`, runs it on a warehouse opened read-only, and returns the numbers with the exact SQL and parameters. A Monday report flags what moved against each store's own last 8 weeks and says what drove it.

**[Claude session](https://isaiahbjork.github.io/shop-metrics-mcp/claude.html)** · **[Tool answers](https://isaiahbjork.github.io/shop-metrics-mcp/)** · **[Monday report](https://isaiahbjork.github.io/shop-metrics-mcp/report/2026-W47.html)** · all on the bundled sample data

![A recorded Claude Code session: three questions about the stores, each answered through the server's tools, with every call and its arguments shown](docs/claude.gif)

A recorded run, not a staged one: Claude Code with this server as its only tool source answered three questions on the sample data, replayed here from its transcript. [How it was recorded](#recorded-run-claude-code), the [transcript](docs/recording/transcript.jsonl) and the server's own [audit log](docs/recording/audit.jsonl) of the same calls.

## Quickstart

Node 22. No accounts or API keys needed: the sample data covers three stores for 52 weeks.

```bash
git clone https://github.com/isaiahbjork/shop-metrics-mcp && cd shop-metrics-mcp
npm install && npm run build && node dist/cli.js build --sample
node dist/cli.js ask net_sales --by store --period last_week
```

Then add it to Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS) and restart:

```json
{
  "mcpServers": {
    "shop-metrics": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/shop-metrics-mcp/dist/cli.js", "serve"]
    }
  }
}
```

That is [`claude_desktop_config.json`](claude_desktop_config.json) in this repo, and the end-to-end test starts the server from exactly that file. If you use nvm, put the full path to Node 22 in `command`; Claude Desktop doesn't load your shell profile. For Claude Code: `claude mcp add shop-metrics -- node /ABSOLUTE/PATH/TO/shop-metrics-mcp/dist/cli.js serve`.

Ask things like "what moved last week?", "why did Dew Theory's refund rate jump?" or "who owes us money, and how late is it?".

## Recorded run: Claude Code

On 2026-12-06, Claude Code (`claude-opus-5-5`, Claude Code 2.1.309) answered three questions as one headless conversation. Its own tools were turned off (`--tools ""`) and this server was the only MCP server it could see (`--strict-mcp-config`), so every number in the answers came back from `list_metrics`, `metric`, `top_movers` or `explain`. One command makes the recording:

```bash
npm run build && npm run warehouse && npx tsx scripts/record-claude.ts
```

which runs these three, with `mcp.json` holding the same server entry as `claude_desktop_config.json`:

```bash
claude -p "What moved last week across our three stores?" --session-id <uuid> \
  --mcp-config mcp.json --strict-mcp-config --tools "" --allowedTools mcp__shop-metrics \
  --output-format stream-json --verbose
claude -p "Why did Dew Theory's refund rate jump?" --resume <uuid> ...same flags
claude -p "Who owes us money, and how late is it?" --resume <uuid> ...same flags
```

What Claude did with them, in 16 tool calls:

- **What moved:** `top_movers`, then `explain` on each flagged store. It found all three planted problems and named their causes (SPF 40 Fluid refunded as defective, FRIENDS40 bringing 107 extra orders at a 36.6% margin, a Meta Advantage+ budget that rose without sales following), put the two bad ones first, and asked whether FRIENDS40 was a planned launch.
- **Why the refund rate jumped:** weekly and daily series for the one product, then returns by product and reason. It worked out that refunds outran that week's sales, so bottles bought earlier were coming back, and said what the tools can't show (the order dates behind each refund) and where in Shopify to look.
- **Who owes money:** AR by customer and aging bucket, then overdue by store. It led with Blue Fern Market, 77% of everything past due, and suggested holding its orders until it pays.
- It also noticed the data ends on 2026-11-22, two weeks before the run, and said the sync looked stuck. With frozen sample data that is the right reading.

[`claude.html`](https://isaiahbjork.github.io/shop-metrics-mcp/claude.html) renders the transcript with every call's result and SQL. The script makes three changes to Claude Code's stream-json output, all in [`scripts/record-claude.ts`](scripts/record-claude.ts): a line before each turn holding the question (stream-json doesn't echo it), the init line cut to model, tools, server status and version, and progress lines (thinking-token counts, account rate-limit status) dropped. One thing the transcript showed: Claude Code passes the model each tool's structured result (the JSON), not the Markdown text, and for `top_movers` and `explain` most of that JSON was SQL the model can't run. Since this run, those two tools put only the first statement or two in the structured result, with a count, and the audit log keeps every statement. That cuts `top_movers` results by about half and `explain` results by two thirds to three quarters.

## What Claude can call

| Tool | Does |
| --- | --- |
| `list_metrics` | Every metric with its definition, format and the dimensions it can be split by, plus period syntax and data coverage. |
| `metric(name, by, period, compare_to, grain, filters)` | One metric, split by 0-2 dimensions, against the previous period or the same period last year, or as a daily/weekly/monthly series. |
| `top_movers(period, by, metrics)` | Each metric per store, scored against that store's previous 8 periods with a robust z-score. The same flags the Monday report raises. |
| `explain(name, period, filters)` | Why a metric changed: each segment's contribution in every dimension (they add up to the total change), split into rate and mix for ratios, and what drove whichever side of a ratio moved more. |

All four are marked read-only. A mistake comes back as a tool error Claude can act on: "'product' isn't a dimension of aov. Average order value can be split by: store, channel, customer_type, discount_code. Metrics that can be split by product: gross_sales, ..." A typo in a filter value ("Hearthwood") is reported as a typo with the real values, not answered as zero sales.

Periods are calendar (`2026-W47`, `2026-11`, `2026-Q3`), ranges (`2026-10-01..2026-10-31`) or relative to the latest data (`last_week`, `this_month`, `last_28_days`, `last_12_weeks`). Month-to-date compares with the same number of days last month; weeks compare with the same weekdays last year (364 days back).

## The metrics layer

[`metrics.yml`](metrics.yml) is the only place SQL for the model lives. A metric is a sum over a source, a formula over other metrics, a ratio, or a balance as of a date:

```yaml
metrics:
  net_sales:
    kind: formula
    expr: "{gross_sales} - {discounts} - {returns}"   # Shopify's definition; returns count on the refund date
  refund_rate:
    kind: ratio
    numerator: returns
    denominator: gross_sales
  ar_outstanding:
    kind: snapshot                                    # open invoices as of the period's last day
    source: receivables
    sql: sum(open_balance)
```

18 metrics ship: gross sales, discounts, returns, net sales, COGS, gross profit, gross margin, orders, order revenue, AOV, new customers, refund rate, ad spend, attributed revenue, platform ROAS, blended ROAS (MER), accounts receivable and overdue receivables. A formula or ratio can only be split by dimensions every part shares, which the loader works out and checks at startup, along with cycles, unknown references and formulas that would add non-additive counts. One deliberate difference from Shopify's reports: a cancelled order is left out entirely, sale and refund alike, where Shopify books the sale and then a return. So a later cancellation restates the week the order was placed in.

For `net_sales by store` against the previous week, the compiler scans each source once, joins on the requested dimensions, and pivots the two periods:

```sql
WITH sales_totals AS (
  SELECT CASE WHEN l.order_date >= $period_start AND l.order_date < $period_end THEN 'current' ELSE 'compare' END AS period,
         s.name AS store,
         sum(l.gross_sales) AS gross_sales,
         sum(l.discounts) AS discounts
  FROM order_lines l JOIN orders o USING (order_id) JOIN stores s ON s.store_id = l.store_id
  WHERE NOT o.cancelled
    AND (l.order_date >= $period_start AND l.order_date < $period_end
      OR l.order_date >= $compare_start AND l.order_date < $compare_end)
  GROUP BY ALL
),
returns_totals AS ( ... same shape over refunds ... ),
combined AS (
  SELECT period, store, coalesce(gross_sales, 0) - coalesce(discounts, 0) - coalesce(returns, 0) AS value
  FROM sales_totals FULL JOIN returns_totals USING (period, store)
)
SELECT store,
       max(value) FILTER (WHERE period = 'current') AS value,
       max(value) FILTER (WHERE period = 'compare') AS compare_value
FROM combined GROUP BY ALL ORDER BY value DESC NULLS LAST, store LIMIT 500
```

## Why it's built this way

- **Three locks on the data.** Metric and dimension names are checked against `metrics.yml` before any SQL exists. Every value (dates, filter values) is a bound parameter; a test passes `Dew'; DROP TABLE orders; --` as a store name and checks it never appears in the SQL. And the warehouse is opened with DuckDB's `READ_ONLY` access mode, so even a compiler bug can't write.
- **The SQL is the answer.** Each response carries the statement and its parameters. A test runs the returned SQL on its own and gets the same numbers; others check the compiler against hand-written SQL.
- **Explanations add up.** `explain` splits a change exactly: contributions in a dimension sum to the total. For ratios like AOV it separates a segment's own rate moving from its weight in the mix moving, measured against the old average, so a cheap discount code that suddenly takes a quarter of orders shows up as the thing pulling AOV down.
- **Flags a person can trust.** A flag needs a robust z-score of 3.5 or more against the store's own previous 8 weeks (median and MAD, so last month's sale doesn't hide this week's problem) and a move big enough to matter. On the sample data that's 8 flags in the week with three planted problems and 16 across the 40 ordinary weeks before it; a test holds that line.
- **Claude writes the summary; the numbers are checked.** Every report number is a numbered fact. The written summary must cite fact ids, and every number in it must appear in a fact it cites, or the report falls back to the template summary.
- **A log of every call.** Each tool call is appended to `audit.jsonl`: arguments, the SQL that ran, row count, time and any error.
- **Plain files in between.** Connectors write CSVs to `data/live/`, one folder per source, that anyone can open. `build` loads them into a new warehouse file and swaps it in by rename; a running server sees the new data on its next query, never half a load.

```mermaid
flowchart LR
  S[Shopify Admin GraphQL<br/>read scopes] --> C
  Q[QuickBooks Online<br/>invoices + payments] --> C
  A[Meta / Google Ads<br/>CSV exports] --> C
  G[Sample generator<br/>seeded, 52 weeks] --> C
  C[staging CSVs] --> B[build<br/>atomic swap] --> W[(warehouse.duckdb<br/>one fixed schema)]
  Y[metrics.yml] --> K[compiler<br/>names to SQL,<br/>bound parameters]
  W -- READ_ONLY --> E[engine<br/>metric · top_movers · explain]
  K --> E
  E --> M[MCP server<br/>stdio · Streamable HTTP] --> D[Claude Desktop<br/>Claude Code]
  E --> R[Monday report<br/>flags · facts · HTML · email]
  R -. one recorded call .-> L[Claude writes the summary<br/>checked against the facts]
```

## The Monday report

```bash
node dist/cli.js report --week 2026-W47                    # out/report-2026-W47.html and .json
node dist/cli.js report --email owner@example.com          # sends over SMTP_URL
```

[![The Monday report for 2026-W47 on the sample data](docs/report.png)](https://isaiahbjork.github.io/shop-metrics-mcp/report/2026-W47.html)

It says how far each source's data reaches and leads with any source that stopped before the week ended (a missed ad export, a stuck sync). It checks nine metrics per store, flags unusual moves with the likely driver, shows a store-by-metric scorecard, AR aging from QuickBooks with the accounts that are 61+ days late, the numbered facts, and the SQL behind each number. The HTML is table-based with inline styles so it survives email clients. Run it from cron on Monday mornings:

```cron
0 7 * * 1  cd /srv/shop-metrics && node dist/cli.js sync shopify && node dist/cli.js sync quickbooks && node dist/cli.js build && (node dist/cli.js record || true) && node dist/cli.js report --email ops@example.com
```

Ad spend has no API sync: someone runs `import-ads` on the week's Meta and Google CSV exports before Monday (both platforms can email a scheduled export). If they don't, the report says so at the top instead of showing a quiet week. `record` writes that week's summary; if it fails, the report goes out with the template summary.

The plain-English summary at the top is the one step that uses the Claude API. `node dist/cli.js record --week 2026-W47` makes one call (`claude-sonnet-5-5`, structured output, about a cent) and saves the request, raw response, token usage and cost to `recordings/`. Reports replay the recording, so a report never calls the API on its own, and a recording made from different numbers is ignored. The sample report's summary is a real recording: one call on 2026-12-06, 2,537 input and 654 output tokens, $0.0116, saved in [`recordings/narrative-2026-W47.json`](recordings/narrative-2026-W47.json) and replayed by Pages. (It was recorded twice. The first headline said a discount code and an ad push "cut returns", meaning margin and ROAS but readable as refunds, so the prompt now requires each metric's exact name, and it was recorded again.)

## Connectors

```bash
cp stores.example.yml stores.yml && cp .env.example .env   # store domains here, tokens in .env
node dist/cli.js check shopify                            # can the token see the store? which scopes are missing?
node dist/cli.js sync shopify --since 2025-12-01
node dist/cli.js sync quickbooks --since 2025-12-01
node dist/cli.js import-ads meta-export.csv --store hearthwood
node dist/cli.js build
```

- **Shopify** (Admin GraphQL API 2026-10). Orders with line items, discount allocations, refunds and return reasons, plus each variant's unit cost for COGS, converted to the store's timezone. Takes a standard Admin API access token with read scopes (`read_orders`, `read_all_orders`, `read_customers`, `read_products`, `read_inventory`, `read_returns`) and refuses to send mutations. Syncs are incremental by `updated_at` from the last run's high-water mark, so refunds and cancellations on older orders come through. Paging is throttle-aware: on `THROTTLED` it waits for the leaky bucket to refill the query's cost. POS, draft and subscription orders carry no customer-journey index, so `build` classifies them as new or returning from the customer's earliest order. `--via-cli` runs the same queries through the Shopify CLI's own store login instead of a token.
  *Checked against a live dev store on 2026-12-05:* the shop and scope check worked, and the orders query validated against the 2026-10 schema (requested cost 320 of 1,000). That store's CLI login doesn't have `read_orders` or `read_customers`, so no orders were read; the mapping is tested on fixtures shaped like API responses, including a recorded CLI response from that store.
- **QuickBooks Online** (Accounting API v3, minor version 75). Invoices in the window plus every invoice still open however old, and every payment applied to them (including older payments those invoices link to), which is what AR aging needs, so last month's aging can be rebuilt exactly. OAuth 2.0 refresh with Intuit's rotating refresh tokens (the new one is saved), paged queries, readable faults. Invoices map to stores by QuickBooks class or location. **It needs the client's own QuickBooks app credentials** (client id and secret from the Intuit developer portal, a refresh token, the company's realm id); it has not been run against a live company. Tests use fixtures shaped like Intuit's documented payloads and check the computed balances match the `Balance` QuickBooks reports.
- **Meta and Google Ads** from the CSV exports people already download (daily breakdown by campaign). Handles Google's report title rows and `Total:` rows, its UTF-16 tab-separated "Excel" export, thousands separators and `--` cells, and refuses a Meta export that isn't broken down by day.

## Remote MCP

```bash
SHOP_METRICS_HTTP_TOKEN=$(openssl rand -hex 24) node dist/cli.js serve --http --port 3333
```

Streamable HTTP at `/mcp`, stateless, behind a bearer token compared in constant time. It binds to 127.0.0.1 and rejects requests whose Host header isn't local. To expose it, put it behind TLS and your own sign-in; OAuth for remote MCP clients is not built in.

## Sample data

`data/sample/` is generated by [`src/sample/generate.ts`](src/sample/generate.ts) from a fixed seed: 52 weeks (2025-11-24 to 2026-11-22) for three stores sharing one QuickBooks company. The catalogs, prices and unit costs are those of three Shopify development stores built alongside this project (Hearthwood Coffee, Dew Theory, Tangent Tonic); the orders, customers and wholesale accounts are generated. Demand has seasons, weekdays, growth, Black Friday and noise. Three things go wrong in the last week, for the report to find without being told: an influencer discount code leaks to a coupon site, a bad batch of sunscreen comes back as refunds, and a Meta budget is set to roughly three times what was meant. One wholesale account stops paying in August. A test regenerates the data and compares it with the committed files.

## Tests

`npm test`: 95 tests, under 30 seconds. They cover the period parser (including to-date comparisons at month ends), the compiler (parameters, joins, refusals), every metric against hand-written SQL, the decomposition's exact sums (including segments with no denominator), driver ranking, the warehouse build and a running server picking up a rebuilt one, the anomaly flags, their shared-cause verdicts and their false-positive budget, a missing ad export, the report and the summary check (with a stub client standing in for the API), each connector on API-shaped fixtures, and end to end: the server started from `claude_desktop_config.json` over stdio, and over HTTP with and without the token. CI runs typecheck, tests, a sample build and report, and `npm audit`.

## Limits

- The sample data is generated, and its planted problems were written by the same person as the detector. Flagging them is a check that the pieces work together, not evidence of accuracy on real stores.
- Shopify sync pages through the GraphQL API, which suits stores with tens of thousands of orders a year. Larger stores should use bulk operations, which aren't implemented. Amounts are in the shop's currency only. Refund amounts are the line subtotal before tax; a refund with no line items is recorded at its full amount. An order with more than 5 refunds or 20 refunded lines is read only up to that point, with a warning naming it.
- QuickBooks: only payments count against invoices. Credit memos or journal entries applied to invoices aren't read, so AR would be overstated for a company that settles invoices that way.
- Ads are CSV only, and ROAS is whatever the platforms attribute (they overlap; MER is the honest number). Amazon and eBay would come in the same way, as CSV.
- The model can only ask what `metrics.yml` defines, by design. A new question means a reviewed change to that file.
- Anomaly baselines are weekly and have no seasonal model; 12 months of history isn't enough for year-over-year baselines.

## Layout

```
metrics.yml                 metric definitions and report thresholds
src/metrics/                periods, compiler, engine (metric, top_movers, explain), decomposition, baselines
src/mcp/                    MCP server, HTTP transport, Markdown answers
src/report/                 weekly facts, HTML, Claude summary (record/replay), email
src/connectors/             Shopify, Shopify CLI transport, QuickBooks Online, ad CSVs, stores.yml
src/warehouse/              schema, staging CSVs, build, read-only query handle
src/sample/                 the seeded sample generator
scripts/build-site.ts       the Pages site (tool answers, the report, the Claude session page)
scripts/record-claude.ts    records the Claude Code session in docs/recording/
test/                       unit, connector and end-to-end tests, fixtures
```

## License

MIT
