import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeBudgetBuilder } from "./fake-ynab/builder.js";
import {
  createIntegrationHarness,
  type IntegrationHarness,
} from "./harness.js";
import { dateStr, seedStandardBudget } from "./seed.js";

// A card charge approved while pending can gain a second, posted record. YNAB
// links the two through `matched_transaction_id`, shows only the first in the
// register, and keeps returning both. A write to the hidden one was answered
// without a record, which this server used to report as a plain error although
// the write had been applied.

const PENDING_BLOB = '{"type":"ImportedPending","payee":"Example Cafe"}';
const IMPORT_ID = `YNAB:-20000:${dateStr(1, 12)}:1`;

function seedMatchedRecords(builder: FakeBudgetBuilder): void {
  seedStandardBudget(builder);

  const charge = {
    account_id: "acct-checking",
    amount: -20000,
    category_id: "cat-dining",
    cleared: "cleared" as const,
  };
  builder
    .withTransaction("tx-visible", {
      ...charge,
      date: dateStr(1, 10),
      import_id: IMPORT_ID,
      import_payee_name: "Example Cafe",
      matched_transaction_id: "tx-hidden",
    })
    .withTransaction("tx-hidden", {
      ...charge,
      date: dateStr(1, 12),
      approved: false,
      import_id: IMPORT_ID,
      import_payee_name: PENDING_BLOB,
      matched_transaction_id: "tx-visible",
    })
    .withTransaction("tx-twin-a", {
      ...charge,
      date: dateStr(1, 14),
      import_payee_name: "Example Books",
      matched_transaction_id: "tx-twin-b",
    })
    .withTransaction("tx-twin-b", {
      ...charge,
      date: dateStr(1, 15),
      import_payee_name: "Example Books",
      matched_transaction_id: "tx-twin-a",
    })
    // The usual case: YNAB no longer returns the partner.
    .withTransaction("tx-partner-gone", {
      ...charge,
      date: dateStr(1, 16),
      approved: false,
      import_payee_name: "Example Grocer",
      matched_transaction_id: "tx-merged-away",
    })
    .withTransaction("tx-plain", { ...charge, date: dateStr(1, 17) });
}

interface UpdateResult {
  results: Array<{
    transaction_id: string;
    status: string;
    matched_transaction_id?: string;
    error?: string;
    message?: string;
    transaction?: { id: string; memo: string | null };
  }>;
  undo_history_ids: string[];
}

let harness: IntegrationHarness;

beforeEach(async () => {
  harness = await createIntegrationHarness({ seed: seedMatchedRecords });
});

afterEach(async () => {
  await harness.close();
});

async function update(
  ...transactions: Array<Record<string, unknown>>
): Promise<UpdateResult> {
  return (await harness.callTool("update_transactions", {
    budget_id: "budget-1",
    transactions,
  })) as UpdateResult;
}

function stored(id: string) {
  return harness.state.transactions.get("budget-1")?.get(id);
}

describe("updating a matched transaction", () => {
  it("refuses the hidden half, names its partner and writes nothing", async () => {
    const result = await update({
      transaction_id: "tx-hidden",
      approved: true,
      subtransactions: [
        { amount: -10, category_id: "cat-dining" },
        { amount: -10, category_id: "cat-groceries" },
      ],
    });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      transaction_id: "tx-hidden",
      status: "refused",
      matched_transaction_id: "tx-visible",
    });
    expect(result.results[0].error).toContain("tx-visible");
    expect(result.undo_history_ids).toEqual([]);
    expect(stored("tx-hidden")).toMatchObject({
      approved: false,
      subtransactions: [],
    });
  });

  it("updates the visible half and returns the resulting record", async () => {
    const result = await update({
      transaction_id: "tx-visible",
      memo: "Lunch",
    });

    expect(result.results[0]).toMatchObject({
      status: "updated",
      transaction: { id: "tx-visible", memo: "Lunch" },
    });
    expect(result.undo_history_ids).toHaveLength(1);
  });

  it("updates a matched transaction whose partner YNAB no longer returns", async () => {
    const result = await update({
      transaction_id: "tx-partner-gone",
      approved: true,
    });

    expect(result.results[0].status).toBe("updated");
    expect(stored("tx-partner-gone")?.approved).toBe(true);
  });

  it("treats a deleted partner as gone", async () => {
    const partner = stored("tx-twin-b");
    if (!partner) throw new Error("seed is missing tx-twin-b");
    partner.deleted = true;

    const result = await update({ transaction_id: "tx-twin-a", memo: "Book" });

    expect(result.results[0].status).toBe("updated");
  });

  it("refuses either half when nothing tells them apart", async () => {
    const result = await update(
      { transaction_id: "tx-twin-a", memo: "Book" },
      { transaction_id: "tx-twin-b", memo: "Book" },
    );

    expect(
      result.results.map((r) => [r.status, r.matched_transaction_id]),
    ).toEqual([
      ["refused", "tx-twin-b"],
      ["refused", "tx-twin-a"],
    ]);
    expect(stored("tx-twin-a")?.memo).toBeNull();
    expect(stored("tx-twin-b")?.memo).toBeNull();
  });

  it("finds the partner among more transactions than one search returns", async () => {
    const transactions = harness.state.transactions.get("budget-1");
    const plain = stored("tx-plain");
    if (!transactions || !plain) throw new Error("seed is missing tx-plain");
    for (let i = 0; i < 60; i++) {
      transactions.set(`tx-filler-${i}`, { ...plain, id: `tx-filler-${i}` });
    }

    const result = await update({ transaction_id: "tx-hidden", memo: "Lunch" });

    expect(result.results[0].status).toBe("refused");
  });

  it("applies the rest of the batch around a refused half", async () => {
    const result = await update(
      { transaction_id: "tx-hidden", memo: "Lunch" },
      { transaction_id: "tx-plain", memo: "Dinner" },
    );

    const statusById = Object.fromEntries(
      result.results.map((r) => [r.transaction_id, r.status]),
    );
    expect(statusById).toEqual({
      "tx-hidden": "refused",
      "tx-plain": "updated",
    });
    expect(stored("tx-plain")?.memo).toBe("Dinner");
  });
});

describe("an update YNAB returns no record for", () => {
  it("is reported as unknown, with the way to find out", async () => {
    harness.state.idsOmittedFromUpdateResponse.add("tx-plain");
    // Fill the cache first, so that the stale read below is a real one.
    await harness.callTool("search_transactions", {
      budget_id: "budget-1",
      queries: [{ since_date: dateStr(2, 1) }],
    });

    const result = await update({ transaction_id: "tx-plain", memo: "Dinner" });

    expect(result.results[0].status).toBe("unknown");
    expect(result.results[0].message).toMatch(/unknown/);
    expect(result.results[0].message).toContain("sync_budget_data");
    expect(result.results[0].message).toContain("search_transactions");
    expect(result.undo_history_ids).toEqual([]);

    // The advice works: here the write had been applied, and it shows.
    await harness.callTool("sync_budget_data", { budget_id: "budget-1" });
    const reread = (await harness.callTool("search_transactions", {
      budget_id: "budget-1",
      queries: [{ since_date: dateStr(2, 1), memo_contains: "Dinner" }],
    })) as { result_sets: Array<{ transactions: Array<{ id: string }> }> };
    expect(reread.result_sets[0].transactions.map((t) => t.id)).toEqual([
      "tx-plain",
    ]);
  });

  it("is not followed by writes or undos based on the state before it", async () => {
    harness.state.idsOmittedFromUpdateResponse.add("tx-plain");
    await harness.callTool("search_transactions", {
      budget_id: "budget-1",
      queries: [{ since_date: dateStr(2, 1) }],
    });
    await update({
      transaction_id: "tx-plain",
      memo: "Dinner",
      subtransactions: [
        { amount: -10, category_id: "cat-dining" },
        { amount: -10, category_id: "cat-groceries" },
      ],
    });
    harness.state.idsOmittedFromUpdateResponse.clear();

    // The split had been applied, so this must meet the split refusal.
    const recategorized = await update({
      transaction_id: "tx-plain",
      category_id: "cat-groceries",
    });
    expect(recategorized.results[0].status).toBe("refused");

    // Undoing a later change must not take the unreported one with it.
    const flagged = await update({
      transaction_id: "tx-plain",
      flag_color: "red",
    });
    await harness.callTool("undo_operations", {
      undo_history_ids: flagged.undo_history_ids,
    });
    expect(stored("tx-plain")).toMatchObject({
      memo: "Dinner",
      flag_color: null,
    });
  });
});
