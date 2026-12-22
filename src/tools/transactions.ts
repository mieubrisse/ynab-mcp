import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AppContext } from "../context.js";
import { addDaysToDateString } from "../shared/dates.js";
import { errorToolResult, jsonToolResult } from "../shared/mcp.js";
import {
  recordUndoAndGetIds,
  withPendingOperation,
} from "../shared/undo-helpers.js";
import { extractErrorMessage } from "../ynab/errors.js";
import {
  asMilliunits,
  formatCurrency,
  formatTransactionForOutput,
  type Milliunits,
  milliunitsToCurrency,
  snapshotTransaction,
} from "../ynab/format.js";
import { classifyMatchedWriteTarget } from "../ynab/matched-pair.js";
import type {
  CreateTransactionInput,
  TransactionSearchQuery,
  UpdateTransactionInput,
} from "../ynab/types.js";
import { assertSplitPartsSumToParent } from "./split-sum.js";

/** Brand a YNAB API transaction's amounts as Milliunits for the format helpers. */
function brandAmounts<
  T extends { amount: number; subtransactions?: Array<{ amount: number }> },
>(
  tx: T,
): Omit<T, "amount" | "subtransactions"> & {
  amount: Milliunits;
  subtransactions?: Array<
    Omit<T["subtransactions"] extends Array<infer U> ? U : never, "amount"> & {
      amount: Milliunits;
    }
  >;
} {
  const { subtransactions, ...rest } = tx;
  return {
    ...rest,
    amount: asMilliunits(tx.amount),
    ...(subtransactions && {
      subtransactions: subtransactions.map((s) => ({
        ...s,
        amount: asMilliunits(s.amount),
      })),
    }),
  } as ReturnType<typeof brandAmounts<T>>;
}

const searchQuerySchema = z.object({
  since_date: z.string().optional().describe("Date in YYYY-MM-DD format."),
  until_date: z.string().optional().describe("Date in YYYY-MM-DD format."),
  account_id: z.string().optional(),
  category_id: z.string().optional(),
  payee_id: z.string().optional(),
  amount_min: z
    .number()
    .optional()
    .describe("Minimum amount in currency units (e.g., -10.00)."),
  amount_max: z
    .number()
    .optional()
    .describe("Maximum amount in currency units (e.g., 50.00)."),
  memo_contains: z
    .string()
    .optional()
    .describe("Case-insensitive substring match on memo."),
  payee_name_contains: z
    .string()
    .optional()
    .describe(
      "Case-insensitive substring match on payee name (e.g., 'uber'). No need to resolve payee IDs first.",
    ),
  category_name_contains: z
    .string()
    .optional()
    .describe("Case-insensitive substring match on category name."),
  flag_color: z
    .enum(["red", "orange", "yellow", "green", "blue", "purple"])
    .optional()
    .describe("Filter by flag color."),
  exclude_transfers: z
    .boolean()
    .optional()
    .describe("Exclude internal account transfers from results."),
  type: z.enum(["uncategorized", "unapproved"]).optional(),
  cleared: z
    .enum(["cleared", "uncleared", "reconciled"])
    .optional()
    .describe(
      "Filter by cleared status. 'cleared' = confirmed by bank, 'uncleared' = pending, 'reconciled' = verified and locked.",
    ),
  approved: z.boolean().optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Maximum results per query. Defaults to 50."),
  sort: z.enum(["date_asc", "date_desc"]).optional(),
});

const searchTransactionsSchema = z.object({
  budget_id: z
    .string()
    .optional()
    .describe("Budget ID. Omit to use the last-used budget."),
  queries: z.array(searchQuerySchema).min(1).max(10),
});

const transactionFlagColors = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
] as const;

const clearedStatuses = ["cleared", "uncleared", "reconciled"] as const;

const subtransactionSchema = z.object({
  amount: z
    .number()
    .describe(
      "Amount in currency units (e.g., -5.55 for negative five dollars and fifty-five cents). Do NOT use milliunits.",
    ),
  payee_id: z.string().nullable().optional(),
  payee_name: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  memo: z.string().nullable().optional(),
});

const createTransactionItemSchema = z.object({
  account_id: z.string(),
  date: z.string().describe("Date in YYYY-MM-DD format."),
  amount: z
    .number()
    .describe(
      "Amount in currency units (e.g., -5.55 for negative five dollars and fifty-five cents). Do NOT use milliunits.",
    ),
  payee_name: z.string().nullable().optional(),
  payee_id: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  memo: z.string().nullable().optional(),
  cleared: z.enum(clearedStatuses).optional(),
  approved: z.boolean().optional(),
  flag_color: z.union([z.enum(transactionFlagColors), z.null()]).optional(),
  subtransactions: z
    .array(subtransactionSchema)
    .optional()
    .describe(
      "Split this transaction across multiple categories. Subtransaction amounts must sum to the parent amount. " +
        "When subtransactions are provided, the parent category_id is typically omitted.",
    ),
});

const createTransactionsSchema = z.object({
  budget_id: z
    .string()
    .optional()
    .describe("Budget ID. Omit to use the last-used budget."),
  transactions: z.array(createTransactionItemSchema).min(1).max(100),
});

const updateTransactionItemSchema = z.object({
  transaction_id: z.string(),
  account_id: z.string().optional(),
  date: z.string().optional().describe("Date in YYYY-MM-DD format."),
  amount: z
    .number()
    .optional()
    .describe(
      "Amount in currency units (e.g., -5.55 for negative five dollars and fifty-five cents). Do NOT use milliunits.",
    ),
  payee_name: z.string().nullable().optional(),
  payee_id: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  memo: z.string().nullable().optional(),
  cleared: z.enum(clearedStatuses).optional(),
  approved: z.boolean().optional(),
  flag_color: z.union([z.enum(transactionFlagColors), z.null()]).optional(),
  subtransactions: z
    .array(subtransactionSchema)
    .optional()
    .describe(
      "Replace existing subtransactions with these splits. Amounts must sum to the parent amount.",
    ),
});

const updateTransactionsSchema = z.object({
  budget_id: z
    .string()
    .optional()
    .describe("Budget ID. Omit to use the last-used budget."),
  transactions: z.array(updateTransactionItemSchema).min(1).max(100),
});

const deleteTransactionsSchema = z.object({
  budget_id: z
    .string()
    .optional()
    .describe("Budget ID. Omit to use the last-used budget."),
  transaction_ids: z.array(z.string()).min(1).max(100),
});

/**
 * Appended to the description of every tool that returns transaction records,
 * so an agent reading a response knows that a missing `provenance` key means
 * "YNAB reported none of these fields" rather than "this server drops them".
 *
 * Field wording is YNAB's own, from the transaction schema in its OpenAPI
 * spec. Deliberately descriptive only: it says what each field is, never what
 * a given combination of them implies about how a record was created.
 */
const PROVENANCE_OUTPUT_NOTE =
  "Returned transactions carry a `provenance` object holding whichever of " +
  "YNAB's origin fields it reported for that transaction. The object is " +
  "omitted entirely when YNAB reported none of them, so its absence means " +
  "every one of these is null. As YNAB defines them: `import_id` — if the " +
  "transaction was imported, a unique (by account) import identifier; a " +
  "transaction imported through File Based Import or Direct Import rather " +
  "than through the API has the format " +
  "'YNAB:[milliunit_amount]:[iso_date]:[occurrence]', whereas one imported " +
  "through the API carries whatever import_id the API caller sent. " +
  "`import_payee_name` — if imported, the payee name used when importing, " +
  "before any payee rename rules were applied. `import_payee_name_original` " +
  "— if imported, the original payee name as it appeared on the statement. " +
  "`matched_transaction_id` — if the transaction is matched, the id of the " +
  "matched transaction. `transfer_account_id` — if a transfer transaction, " +
  "the account to which it transfers (`transfer_account_name` beside it is " +
  "this server's name lookup, not a YNAB field). `transfer_transaction_id` " +
  "— if a transfer transaction, the id of the transaction on the other side " +
  "of the transfer. Subtransactions carry the same object, with the two " +
  "transfer fields.";

/**
 * For an update YNAB accepted without returning the record. The cached copy
 * still shows the state from before the write, which is why the message asks
 * for a sync before the re-read.
 */
const UNKNOWN_OUTCOME_MESSAGE =
  "YNAB accepted the request but returned no record for this transaction, so " +
  "whether the change was applied is unknown. Do not retry and do not assume " +
  "it failed: call `sync_budget_data`, then re-read the transaction with " +
  "`search_transactions`, before deciding anything. No undo entry was " +
  "recorded for it.";

/**
 * How far before a matched transaction's own date to look for its partner.
 * YNAB matches an import to a transaction dated within 10 days of it; the rest
 * is margin for a date edited after the match.
 */
const MATCHED_PARTNER_LOOKBACK_DAYS = 30;

function matchedPairRefusalMessage(
  target: "hidden" | "ambiguous",
  partnerId: string,
): string {
  if (target === "hidden") {
    return (
      `YNAB has matched this transaction to ${partnerId}, and this is the ` +
      "half of the pair that YNAB's register does not show. YNAB may apply or " +
      "drop a write to it without saying which, so nothing was sent. Make the " +
      `change on ${partnerId} instead. The two records are one movement: do ` +
      "not delete either of them."
    );
  }
  return (
    `YNAB has matched this transaction to ${partnerId}, both records are ` +
    "still present, and nothing in them says which one YNAB's register " +
    "shows. YNAB may apply or drop a write to the hidden one without saying " +
    "which, so nothing was sent, and a write to the other one is refused for " +
    "the same reason. Make this change in the YNAB app. The two records are " +
    "one movement: do not delete either of them."
  );
}

const PROVENANCE_POINTER_NOTE =
  "Returned transactions carry the same `provenance` object documented on " +
  "search_transactions.";

export function registerTransactionTools(
  server: McpServer,
  context: AppContext,
): void {
  server.registerTool(
    "search_transactions",
    {
      title: "Search Transactions",
      description:
        "Run one or more transaction searches in a single call with rich filters and sorted results. " +
        PROVENANCE_OUTPUT_NOTE,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: searchTransactionsSchema,
    },
    async ({ budget_id: budgetId, queries }) => {
      try {
        const [lookups, settings] = await Promise.all([
          context.ynabClient.getNameLookup(budgetId),
          context.ynabClient.getBudgetSettings(budgetId),
        ]);

        const resultSets = await Promise.all(
          queries.map(async (query, index) => {
            const transactions = await context.ynabClient.searchTransactions(
              budgetId,
              query as TransactionSearchQuery,
            );

            return {
              query_index: index,
              query,
              count: transactions.length,
              transactions: transactions.map((transaction) =>
                formatTransactionForOutput(brandAmounts(transaction), lookups),
              ),
            };
          }),
        );

        return jsonToolResult({
          budget_id: context.ynabClient.resolveBudgetId(budgetId),
          currency: settings.currency_format?.iso_code ?? null,
          result_sets: resultSets,
        });
      } catch (error) {
        return errorToolResult(
          extractErrorMessage(error, "Failed to search transactions."),
        );
      }
    },
  );

  server.registerTool(
    "create_transactions",
    {
      title: "Create Transactions",
      description:
        "Create one or more transactions in a single call. Each successful creation is undoable. " +
        PROVENANCE_POINTER_NOTE,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: createTransactionsSchema,
    },
    async ({ budget_id: budgetId, transactions }) => {
      try {
        // Checked before anything is sent: YNAB would reject a non-summing
        // split too, but without naming the numbers and at the cost of a
        // request against the 200/hour limit.
        for (const transaction of transactions) {
          assertSplitPartsSumToParent(
            transaction.amount,
            transaction.subtransactions ?? [],
          );
        }

        const resolvedBudgetId =
          await context.ynabClient.resolveRealBudgetId(budgetId);
        return await withPendingOperation(
          context.undoEngine,
          resolvedBudgetId,
          `Creating ${transactions.length} transaction${transactions.length === 1 ? "" : "s"}`,
          async () => {
            const created = await context.ynabClient.createTransactions(
              resolvedBudgetId,
              transactions as CreateTransactionInput[],
            );
            context.payeeProfileAnalyzer.invalidate(resolvedBudgetId);
            const [lookups, settings] = await Promise.all([
              context.ynabClient.getNameLookup(resolvedBudgetId),
              context.ynabClient.getBudgetSettings(resolvedBudgetId),
            ]);

            for (let i = 0; i < created.length; i++) {
              const payeeId = created[i].payee_id;
              if (payeeId && !lookups.payeeById.has(payeeId)) {
                const inputPayeeName = transactions[i]?.payee_name;
                if (inputPayeeName) {
                  lookups.payeeById.set(payeeId, inputPayeeName);
                }
              }
            }

            const formatted = created.map((transaction) =>
              formatTransactionForOutput(brandAmounts(transaction), lookups),
            );

            const undoEntries = created.map((transaction) => ({
              operation: "create_transaction" as const,
              description: `Created transaction ${transaction.id} (${formatCurrency(asMilliunits(transaction.amount), settings.currency_format)}).`,
              undo_action: {
                type: "delete" as const,
                entity_type: "transaction" as const,
                entity_id: transaction.id,
                expected_state: snapshotTransaction(transaction),
                restore_state: {},
              },
            }));

            const undoHistoryIds = await recordUndoAndGetIds(
              context.undoEngine,
              resolvedBudgetId,
              undoEntries,
            );

            return jsonToolResult({
              budget_id: resolvedBudgetId,
              currency: settings.currency_format?.iso_code ?? null,
              created_count: created.length,
              transactions: formatted,
              undo_history_ids: undoHistoryIds,
            });
          },
        );
      } catch (error) {
        return errorToolResult(
          extractErrorMessage(error, "Failed to create transactions."),
        );
      }
    },
  );

  server.registerTool(
    "update_transactions",
    {
      title: "Update Transactions",
      description:
        "Update one or more existing transactions in a single call. Each successful update is undoable. " +
        "Every item gets its own `status`: `updated`; `refused`, meaning " +
        "nothing was sent for it and `error` says why; `unknown`, meaning YNAB " +
        "did not say whether the change was applied, so sync and re-read " +
        "before acting on it; or `error`. " +
        "A transaction YNAB has matched to another that is still present is " +
        "refused when it is the half the register hides, and the refusal " +
        "names the one to update instead. " +
        PROVENANCE_POINTER_NOTE,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: updateTransactionsSchema,
    },
    async ({ budget_id: budgetId, transactions }) => {
      try {
        const resolvedBudgetId =
          await context.ynabClient.resolveRealBudgetId(budgetId);
        return await withPendingOperation(
          context.undoEngine,
          resolvedBudgetId,
          `Updating ${transactions.length} transaction${transactions.length === 1 ? "" : "s"}`,
          // No ambiguity tracker here: this handler no longer catches per-item
          // write errors. The single batch call either succeeds or throws to the
          // outer handler, and a refusal is a decision, not a failed write.
          async () => {
            const beforeById = new Map<
              string,
              ReturnType<typeof snapshotTransaction>
            >();
            const missingIds = new Set<string>();

            const prefetchResults = await Promise.all(
              transactions.map(async (update) => ({
                id: update.transaction_id,
                transaction: await context.ynabClient.getTransactionById(
                  resolvedBudgetId,
                  update.transaction_id,
                ),
              })),
            );

            const prefetchedTransactions = new Map<
              string,
              NonNullable<(typeof prefetchResults)[number]["transaction"]>
            >();

            for (const result of prefetchResults) {
              if (!result.transaction) {
                missingIds.add(result.id);
              } else {
                beforeById.set(
                  result.id,
                  snapshotTransaction(result.transaction),
                );
                prefetchedTransactions.set(result.id, result.transaction);
              }
            }

            // The partner is looked up in the transaction list, not fetched by
            // id: a partner that YNAB no longer lists has been merged away, and
            // the remaining record is then an ordinary one. One list request at
            // most, however many matched records the batch holds.
            const matchedDates = [...prefetchedTransactions.values()]
              .filter((transaction) => transaction.matched_transaction_id)
              .map((transaction) => transaction.date)
              .sort();
            const listedTransactions = matchedDates.length
              ? await context.ynabClient.searchTransactions(resolvedBudgetId, {
                  since_date: addDaysToDateString(
                    matchedDates[0],
                    -MATCHED_PARTNER_LOOKBACK_DAYS,
                  ),
                  limit: 0,
                })
              : [];
            const listedById = new Map(
              listedTransactions.map((transaction) => [
                transaction.id,
                transaction,
              ]),
            );

            const results: Array<Record<string, unknown>> = [];
            const regularUpdates: (typeof transactions)[number][] = [];
            const refusedUpdates: (typeof transactions)[number][] = [];

            for (const update of transactions) {
              if (missingIds.has(update.transaction_id)) continue;
              const existing = prefetchedTransactions.get(
                update.transaction_id,
              );
              if (!existing) continue;

              const partnerId = existing.matched_transaction_id;
              const partner = partnerId ? listedById.get(partnerId) : undefined;
              const matchedTarget = classifyMatchedWriteTarget(
                existing,
                partner,
              );
              if (partner && matchedTarget !== "writable") {
                results.push({
                  transaction_id: update.transaction_id,
                  status: "refused",
                  matched_transaction_id: partner.id,
                  error: matchedPairRefusalMessage(matchedTarget, partner.id),
                });
                continue;
              }

              const isSplit =
                (existing.subtransactions?.filter((s) => !s.deleted)?.length ??
                  0) > 0;
              const touchesFrozenFields =
                update.category_id !== undefined ||
                update.subtransactions !== undefined;

              if (isSplit && touchesFrozenFields) {
                refusedUpdates.push(update);
                continue;
              }

              // Converting a non-split transaction into a split: the parts must
              // sum to whatever the amount will be after this update.
              if (update.subtransactions !== undefined) {
                const parentAmount =
                  update.amount ??
                  milliunitsToCurrency(asMilliunits(existing.amount));
                try {
                  assertSplitPartsSumToParent(
                    parentAmount,
                    update.subtransactions,
                  );
                } catch (error) {
                  results.push({
                    transaction_id: update.transaction_id,
                    status: "refused",
                    error: extractErrorMessage(
                      error,
                      "Split parts do not sum to the parent amount.",
                    ),
                  });
                  continue;
                }
              }

              regularUpdates.push(update);
            }

            const updated = regularUpdates.length
              ? await context.ynabClient.updateTransactions(
                  resolvedBudgetId,
                  regularUpdates as UpdateTransactionInput[],
                )
              : [];

            const [lookups, settings] = await Promise.all([
              context.ynabClient.getNameLookup(resolvedBudgetId),
              context.ynabClient.getBudgetSettings(resolvedBudgetId),
            ]);

            const afterById = new Map(
              updated.map((transaction) => [transaction.id, transaction]),
            );
            const undoEntries: Array<{
              operation: "update_transaction";
              description: string;
              undo_action: {
                type: "update";
                entity_type: "transaction";
                entity_id: string;
                expected_state: Record<string, unknown>;
                restore_state: Record<string, unknown>;
              };
            }> = [];
            const idMappings: Array<{
              sourceEntityId: string;
              targetEntityId: string;
            }> = [];

            let anyMutated = false;

            for (const update of regularUpdates) {
              const after = afterById.get(update.transaction_id);
              const before = beforeById.get(update.transaction_id);

              if (!after || !before) {
                // YNAB accepted the request but returned no record under this
                // id. That is not evidence of failure: it has been observed
                // both when the write had applied and when it had not. So the
                // outcome is reported as unknown rather than as an error, and
                // caches derived from transactions are dropped as if it had
                // applied. No undo entry is recorded, because there is no
                // resulting state to record.
                anyMutated = true;
                results.push({
                  transaction_id: update.transaction_id,
                  status: "unknown",
                  message: UNKNOWN_OUTCOME_MESSAGE,
                });
                continue;
              }

              anyMutated = true;
              results.push({
                transaction_id: update.transaction_id,
                current_transaction_id: after.id,
                status: "updated",
                transaction: formatTransactionForOutput(
                  brandAmounts(after),
                  lookups,
                ),
              });

              undoEntries.push({
                operation: "update_transaction",
                description: `Updated transaction ${update.transaction_id}.`,
                undo_action: {
                  type: "update",
                  entity_type: "transaction",
                  entity_id: update.transaction_id,
                  expected_state: snapshotTransaction(after),
                  restore_state: before,
                },
              });
            }

            // YNAB cannot edit a split's category or subtransactions in place.
            // The only mechanism is delete-and-recreate, which is destructive:
            // YNAB has no undelete, the transaction returns under a new id, and
            // its import_id link to the bank feed cannot be reconstructed. Doing
            // that silently inside a routine batch update means a
            // categorization can annihilate a record nobody agreed to delete,
            // so this refuses and hands the decision back to the caller.
            for (const update of refusedUpdates) {
              results.push({
                transaction_id: update.transaction_id,
                status: "refused",
                error:
                  "This transaction is already a split, and YNAB offers no way " +
                  "to change a split's category or subtransactions in place. " +
                  "The only mechanism is to delete it and create a replacement, " +
                  "which cannot be undone, gives the transaction a new id, and " +
                  "permanently severs its link to the imported bank record. " +
                  "That is a deletion, so it needs an explicit decision rather " +
                  "than happening inside a batch update. To proceed, delete and " +
                  "recreate it deliberately, or edit the split in the YNAB app. " +
                  "Other fields on a split — memo, approval, cleared status, " +
                  "flag — can still be updated here.",
              });
            }

            if (anyMutated) {
              context.payeeProfileAnalyzer.invalidate(resolvedBudgetId);
            }

            for (const missingId of missingIds.values()) {
              results.push({
                transaction_id: missingId,
                status: "error",
                message: "Transaction not found.",
              });
            }

            const undoHistoryIds = await recordUndoAndGetIds(
              context.undoEngine,
              resolvedBudgetId,
              undoEntries,
              idMappings,
            );

            return jsonToolResult({
              budget_id: resolvedBudgetId,
              currency: settings.currency_format?.iso_code ?? null,
              results,
              undo_history_ids: undoHistoryIds,
            });
          },
        );
      } catch (error) {
        return errorToolResult(
          extractErrorMessage(error, "Failed to update transactions."),
        );
      }
    },
  );

  server.registerTool(
    "delete_transactions",
    {
      title: "Delete Transactions",
      description:
        "Delete one or more transactions. YNAB has no undelete: undoing a " +
        "deletion here CREATES A NEW TRANSACTION rather than restoring the " +
        "original. The replacement has a different id and cannot carry the " +
        "original import_id, so its link to the imported bank record is lost " +
        "permanently and reconciliation against the bank feed will no longer " +
        "match it. Treat deletion as irreversible and confirm with the user " +
        "first — do not call this to fix a mistake that an ordinary update " +
        "could correct. Costs one YNAB API call per transaction against the " +
        "200/hour rate limit.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: deleteTransactionsSchema,
    },
    async ({ budget_id: budgetId, transaction_ids: transactionIds }) => {
      try {
        const resolvedBudgetId =
          await context.ynabClient.resolveRealBudgetId(budgetId);
        return await withPendingOperation(
          context.undoEngine,
          resolvedBudgetId,
          `Deleting ${transactionIds.length} transaction${transactionIds.length === 1 ? "" : "s"}`,
          async (ambiguity) => {
            const prefetchResults = await Promise.all(
              transactionIds.map(async (id) => ({
                id,
                transaction: await context.ynabClient.getTransactionById(
                  resolvedBudgetId,
                  id,
                ),
              })),
            );

            const results: Array<Record<string, unknown>> = [];
            const undoEntries: Array<{
              operation: "delete_transaction";
              description: string;
              undo_action: {
                type: "create";
                entity_type: "transaction";
                entity_id: string;
                expected_state: Record<string, unknown>;
                restore_state: Record<string, unknown>;
              };
            }> = [];

            for (const {
              id: transactionId,
              transaction: before,
            } of prefetchResults) {
              if (!before) {
                results.push({
                  transaction_id: transactionId,
                  status: "error",
                  message: "Transaction not found.",
                });
                continue;
              }

              try {
                const deleted = await context.ynabClient.deleteTransaction(
                  resolvedBudgetId,
                  transactionId,
                );

                if (!deleted) {
                  results.push({
                    transaction_id: transactionId,
                    status: "error",
                    message: "Delete request failed.",
                  });
                  continue;
                }

                results.push({
                  transaction_id: transactionId,
                  status: "deleted",
                });
                undoEntries.push({
                  operation: "delete_transaction",
                  description: `Deleted transaction ${transactionId}.`,
                  undo_action: {
                    type: "create",
                    entity_type: "transaction",
                    entity_id: transactionId,
                    expected_state: {},
                    restore_state: snapshotTransaction(before),
                  },
                });
              } catch (error) {
                ambiguity.note(error);
                results.push({
                  transaction_id: transactionId,
                  status: "error",
                  message: extractErrorMessage(
                    error,
                    "Failed to delete transaction.",
                  ),
                });
              }
            }

            if (undoEntries.length > 0) {
              context.payeeProfileAnalyzer.invalidate(resolvedBudgetId);
            }

            const undoHistoryIds = await recordUndoAndGetIds(
              context.undoEngine,
              resolvedBudgetId,
              undoEntries,
            );

            return jsonToolResult({
              budget_id: resolvedBudgetId,
              results,
              undo_history_ids: undoHistoryIds,
            });
          },
        );
      } catch (error) {
        return errorToolResult(
          extractErrorMessage(error, "Failed to delete transactions."),
        );
      }
    },
  );
}
