import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createIntegrationHarness,
  type IntegrationHarness,
} from "./harness.js";
import { dateStr, seedStandardBudget } from "./seed.js";

// YNAB can accept an update and return no record for it. `undo_operations`
// used to call that "undone", so an undo YNAB had dropped read as one that
// worked.

interface UndoResult {
  results: Array<{ status: string; message: string }>;
  summary: Record<string, number>;
}

let harness: IntegrationHarness;

beforeEach(async () => {
  harness = await createIntegrationHarness({ seed: seedStandardBudget });
});

afterEach(async () => {
  await harness.close();
});

async function createThenChangeMemo(
  shape: Record<string, unknown>,
): Promise<{ transactionId: string; undoIds: string[] }> {
  const created = (await harness.callTool("create_transactions", {
    budget_id: "budget-1",
    transactions: [
      {
        account_id: "acct-checking",
        date: dateStr(0, 15),
        amount: -100.0,
        memo: "original memo",
        ...shape,
      },
    ],
  })) as { transactions: Array<{ id: string }> };
  const transactionId = created.transactions[0].id;

  const updated = (await harness.callTool("update_transactions", {
    budget_id: "budget-1",
    transactions: [{ transaction_id: transactionId, memo: "changed memo" }],
  })) as { undo_history_ids: string[] };

  return { transactionId, undoIds: updated.undo_history_ids };
}

describe.each([
  ["a plain transaction", { category_id: "cat-groceries" }],
  [
    "a split",
    {
      subtransactions: [
        { amount: -60.0, category_id: "cat-groceries" },
        { amount: -40.0, category_id: "cat-dining" },
      ],
    },
  ],
])("undoing a change to %s when YNAB returns no record", (_name, shape) => {
  it("reports unknown, says how to find out, and keeps the entry", async () => {
    const { transactionId, undoIds } = await createThenChangeMemo(shape);
    harness.state.idsOmittedFromUpdateResponse.add(transactionId);

    const undo = (await harness.callTool("undo_operations", {
      undo_history_ids: undoIds,
    })) as UndoResult;

    expect(undo.results[0].status).toBe("unknown");
    expect(undo.results[0].message).toMatch(/unknown/);
    expect(undo.results[0].message).toContain("sync_budget_data");
    expect(undo.results[0].message).toContain("search_transactions");
    expect(undo.summary).toMatchObject({ undone: 0, unknown: 1 });

    const history = (await harness.callTool("list_undo_history", {
      budget_id: "budget-1",
    })) as {
      entries: Array<{ id: string; status: string }>;
      pending_operations?: Array<{ note?: string }>;
    };
    expect(history.entries.find((e) => e.id === undoIds[0])?.status).toBe(
      "active",
    );
    expect(history.pending_operations?.[0].note).toMatch(/no record/);

    // The advice works: here the undo had been applied, and it shows.
    await harness.callTool("sync_budget_data", { budget_id: "budget-1" });
    const reread = (await harness.callTool("search_transactions", {
      budget_id: "budget-1",
      queries: [{ memo_contains: "original memo" }],
    })) as { result_sets: Array<{ transactions: Array<{ id: string }> }> };
    expect(reread.result_sets[0].transactions.map((t) => t.id)).toEqual([
      transactionId,
    ]);
  });
});
