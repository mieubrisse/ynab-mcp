# YNAB MCP Server

An MCP server for YNAB with batch operations, deterministic analysis tools, and robust undo support.

> **This is a fork.** It diverges from upstream `Maronato/ynab-mcp` in three
> ways that matter, all driven by running against a real budget:
>
> - **No filesystem access.** Undo history is held in memory and the
>   methodology documents are compiled in, so the server needs no read, write
>   or home-directory access. It runs with network access to `api.ynab.com`
>   and nothing else, which is what bounds the blast radius of every
>   dependency in the tree. The trade: undo history does not survive a
>   restart.
> - **Editing a split's category or subtransactions is refused.** YNAB has no
>   way to do it in place; the only mechanism is delete-and-recreate, which
>   cannot be undone, changes the transaction id, and severs the link to the
>   imported bank record. That is a deletion, and it should not happen inside
>   a routine batch update.
> - **Split parts are checked locally** before a request is spent, and the
>   error names both totals.
>
> - **A shared read-only server.** `serve-http` runs one long-lived server on
>   loopback, signed in to YNAB with OAuth's `read-only` scope, for agents that
>   may read a budget but must not hold a credential that can change it. See
>   [Shared read-only server](#shared-read-only-server).
>
> The token variable is `YNAB_ACCESS_TOKEN` here, not `YNAB_API_TOKEN`.


> [!NOTE]
> **AI Disclosure:** This project was built with Claude Code and Cursor. It works and is tested, but the code is largely clanker-made.

## Highlights

- **26 tools** covering budgets, accounts, transactions, categories, targets, scheduled transactions, and spending analysis
- **Deterministic analysis** — spending aggregation, trends, income vs expense, recurring-charge and anomaly detection, and a one-call budget health snapshot. Judgment calls (forecasting, reallocation, prioritization) are deliberately left to the calling agent, which has the exact data and more context
- **Batch operations** — create, update, and delete multiple transactions in a single call, with per-item API costs documented where the YNAB API has no bulk endpoint
- **Undo support** — every write operation is recorded and reversible
- **Smart categorization** — transaction category suggestions from payee history and scheduled-transaction matching, with confidence gating so only high-confidence suggestions land in the ready-to-apply actions
- **Built-in knowledge base** — YNAB methodology docs (credit cards, targets, overspending, reconciliation) served as MCP resources
- **5 workflow prompts** — monthly reviews, spending reports, unapproved triage, budget optimization, and subscription audits
- **Read-only mode** — write tools are not even registered, so clients only see tools they can use
- **Efficient caching** — delta sync with YNAB's server knowledge system, configurable TTLs, and client-side rate-limit tracking

## Setup

### Prerequisites

- Node.js >= 20
- A YNAB [personal access token](https://app.ynab.com/settings/developer)

### Usage

Run directly with `npx`:

```bash
YNAB_ACCESS_TOKEN=your-token npx @maro-org/ynab-mcp
```

Or install globally:

```bash
npm install -g @maro-org/ynab-mcp
YNAB_ACCESS_TOKEN=your-token ynab-mcp
```

### MCP Client Configuration

Add the server to your MCP client config. For example, in Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "ynab": {
      "command": "npx",
      "args": ["-y", "@maro-org/ynab-mcp"],
      "env": {
        "YNAB_ACCESS_TOKEN": "your-token"
      }
    }
  }
}
```

For Cursor, add the same structure to `.cursor/mcp.json` in your project or `~/.cursor/mcp.json` globally.

## Configuration

All configuration is done through environment variables.

| Variable                    | Description                                                        | Default       |
| --------------------------- | ------------------------------------------------------------------ | ------------- |
| `YNAB_ACCESS_TOKEN`            | YNAB personal access token                                         | **required**  |
| `YNAB_API_URL`              | Override the YNAB API base URL                                     | YNAB default  |
| `YNAB_READ_ONLY`            | Hide and disable all write operations (`true`/`false`/`1`/`0`)     | `false`       |
| `YNAB_CACHE_TTL`            | Cache TTL in seconds for live data                                 | `3600`        |
| `YNAB_PAST_MONTH_CACHE_TTL` | Cache TTL in seconds for completed past months                     | `86400`       |
| `YNAB_UNDO_HISTORY_LIMIT`   | Undo entries kept per budget (oldest are dropped beyond this)      | `2000`        |

## Shared read-only server

`serve-http` serves MCP over HTTP at `http://localhost:<port>/mcp`, for a
machine where agents may read a budget but must not be able to read the
credential. Run it as a separate system user that owns the files below.

Three things keep it from writing, and each holds without the others:

1. **YNAB refuses.** The token carries OAuth's `read-only` scope. `login` proves
   it before storing anything: it refreshes once, attempts a write against a
   plan that does not exist, and keeps the sign-in only if YNAB answers
   `403.3 unauthorized_scope`.
2. **The write tools are absent**, as with `YNAB_READ_ONLY=true`. This command
   has no switch to turn them on.
3. **Only `GET` leaves.** In read-only mode any other request to the YNAB API is
   refused before it is sent. The one `POST` is the token refresh, which goes to
   `app.ynab.com/oauth/token`.

It listens on `127.0.0.1` only, and turns away requests that carry an `Origin`
or a foreign `Host`, so a web page open on the same machine cannot call it.

| Variable                         | Description                                                   | Used by             |
| -------------------------------- | ------------------------------------------------------------- | ------------------- |
| `YNAB_OAUTH_CLIENT_ID_FILE`      | File holding the OAuth application's client ID                | both                |
| `YNAB_OAUTH_CLIENT_SECRET_FILE`  | File holding its client secret                                | both                |
| `YNAB_OAUTH_REFRESH_TOKEN_FILE`  | Where the sign-in is stored (written by `login`, then rotated) | both                |
| `YNAB_OAUTH_REDIRECT_URI`        | A redirect URI registered for the application                 | `login`             |
| `YNAB_MCP_HTTP_PORT`             | Port to serve on                                              | `serve-http`        |

The `YNAB_MCP_DATA_DIR`, cache and `YNAB_API_URL` variables work as above;
`YNAB_OAUTH_URL` overrides the sign-in host for testing.

`login` needs no listener at the redirect URI: it prints a link, you approve in
a browser, and you paste back the address the browser ends on.

`npm run bundle` builds `build/ynab-mcp.mjs`, the server and all its
dependencies in one file. With Deno, the network can be limited to the two YNAB
hosts and the listening port:

```bash
deno run --no-prompt --cached-only \
  --allow-net=api.ynab.com,app.ynab.com,127.0.0.1:8001 \
  --allow-env --allow-read=<secrets>,<state> --allow-write=<state> \
  ynab-mcp.mjs serve-http
```

## Tools

### Budgets

| Tool               | Description                                                              |
| ------------------ | ------------------------------------------------------------------------ |
| `list_budgets`     | List all budgets with metadata                                           |
| `sync_budget_data` | Force-refresh cached data from YNAB                                      |

### Accounts

| Tool           | Description                                                       |
| -------------- | ----------------------------------------------------------------- |
| `get_accounts` | List accounts with balances, filterable by type and on/off budget |

### Transactions

| Tool                  | Description                                                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `search_transactions` | Search with filters (dates, amounts, accounts, categories, payees, flags, cleared status) — supports multiple queries in one call |
| `create_transactions` | Batch create transactions with optional splits (one bulk API call)                                                                 |
| `update_transactions` | Batch update existing transactions (one bulk API call; split changes are replaced via delete+recreate)                             |
| `delete_transactions` | Batch delete transactions (one API call per transaction)                                                                           |

### Categories

| Tool                   | Description                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `list_categories`      | Category group hierarchy with IDs and names                                          |
| `get_targets`          | Target details: type, amounts, underfunded, percent complete, cadence, and deadlines |
| `get_monthly_budget`   | Month-level budgeted/activity/balance per category                                   |
| `set_category_budgets` | Batch set budgeted amounts (up to two API calls per category/month pair, max 50)     |
| `set_category_targets` | Set or clear a category's target amount and date (the API does not expose target type) |

### Spending Analysis & Diagnostics

| Tool                         | Description                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `get_spending_analysis`      | Spending aggregates by category/payee with top-N ranking; optional `time_granularity` buckets spending over time   |
| `get_spending_trends`        | Multi-month time series by category, payee, or group; the partial current month is marked and excluded from trends |
| `get_income_expense_summary` | Income vs expense totals with savings rate; partial current month excluded from averages                           |
| `get_budget_health`          | Single-call snapshot: net worth, month totals, overspending, target gaps, credit card payment gaps, RTA, issues    |
| `detect_recurring_charges`   | Subscription and recurring charge detection from transaction history                                               |
| `detect_anomalies`           | Flag unusual transactions with leave-one-out statistical baselines                                                 |
| `get_money_movements`        | Audit feed of budget moves between categories or Ready to Assign, including moves made in the YNAB apps            |

All analysis tools are deterministic — no LLM sampling involved. They report facts and clearly-labeled statistical estimates; forecasting and reallocation decisions are left to the calling agent (the workflow prompts walk it through that reasoning using `get_targets`, `get_monthly_budget`, and `get_scheduled_transactions`).

### Scheduled Transactions

| Tool                            | Description                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------- |
| `get_scheduled_transactions`    | List scheduled transactions with optional filters                            |
| `create_scheduled_transactions` | Batch create with any of the 13 YNAB frequencies (one API call per item)     |
| `update_scheduled_transactions` | Batch update scheduled transactions (one API call per item)                  |
| `delete_scheduled_transactions` | Batch delete scheduled transactions (one API call per item)                  |

### Smart Tools

| Tool                             | Description                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------- |
| `suggest_transaction_categories` | Suggest categories for uncategorized transactions based on payee history and patterns |

Suggestions carry confidence levels; only those at or above `action_confidence` (default `high`) are included in the ready-to-apply `update_actions`, and approval is opt-in.

### Undo

| Tool                | Description                                      |
| ------------------- | ------------------------------------------------ |
| `list_undo_history` | List recorded undo entries                       |
| `undo_operations`   | Undo one or more previous write operations by ID |

## Resources

Knowledge base resources for YNAB methodology. Workflow prompts reference these automatically.

| URI                               | Topic                              |
| --------------------------------- | ---------------------------------- |
| `ynab://knowledge/terminology`    | Core YNAB concepts and terminology |
| `ynab://knowledge/credit-cards`   | Credit card handling               |
| `ynab://knowledge/targets`        | Target types and behavior          |
| `ynab://knowledge/overspending`   | Overspending mechanics             |
| `ynab://knowledge/reconciliation` | Reconciliation workflow            |
| `ynab://knowledge/api-quirks`     | API quirks and limitations         |

## Prompts

| Prompt                 | Description                                      |
| ---------------------- | ------------------------------------------------ |
| `monthly-review`       | Guided monthly budget review                     |
| `spending-report`      | Spending report for a date range                 |
| `triage-unapproved`    | Batch review and approve unapproved transactions |
| `budget-optimization`  | Analyze budget for optimization opportunities    |
| `subscription-audit`   | Review recurring charges and manage subscriptions |

## Key Concepts

**Currency units** — All monetary amounts in tool inputs and outputs use standard currency units (e.g., `12.50`), not YNAB's native milliunits. Most tools also echo a top-level `currency` ISO code; `get_spending_analysis` additionally reports raw `*_milliunits` totals alongside them.

**Transaction provenance** — Transactions returned by `search_transactions`, `create_transactions`, and `update_transactions` carry a `provenance` object holding whichever of YNAB's origin fields it reported for that transaction: `import_id`, `import_payee_name`, `import_payee_name_original`, `matched_transaction_id`, `transfer_account_id`, and `transfer_transaction_id` (plus `transfer_account_name`, this server's name lookup rather than a YNAB field). Only the fields YNAB reported are present, and the object is omitted entirely when it reported none of them — so a transaction with no `provenance` key has all of them null. Subtransactions carry the same object with the two transfer fields. These are passed through as YNAB returns them; the server does not interpret them.

**`budget_id`** — Most tools accept an optional `budget_id`. Omit it or pass `"last-used"` to target the most recently accessed budget.

**Undo** — Every write operation records an undo entry. Use `list_undo_history` and `undo_operations` to review or revert changes. The most recent 2000 entries per budget are kept (tunable via `YNAB_UNDO_HISTORY_LIMIT`). History lives in memory only, so it is scoped to a single server process and does not survive a restart.

**Read-only mode** — Set `YNAB_READ_ONLY=true` to hide and block all write operations. Useful for exploring your budget safely or restricting an MCP client to read-only access.

**Rate limiting** — The YNAB API allows 200 requests per rolling hour. The server tracks usage locally and reports when capacity frees up if the limit is reached. (The API used to expose an `X-Rate-Limit` header the tracker reconciled against; the live API no longer sends it, so the local tracker is the sole signal until a 429 confirms exhaustion.) Tools that cost one API call per item say so in their descriptions.

## Development

```bash
npm install
npm run dev        # run with tsx watch
npm run build      # compile TypeScript
npm test           # run tests (vitest)
npm run typecheck  # type-check without emitting
npm run lint       # lint with Biome
npm run ci         # typecheck + lint + test
```

## License

[MIT](LICENSE)
