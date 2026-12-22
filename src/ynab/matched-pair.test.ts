import { describe, expect, it } from "vitest";
import { classifyMatchedWriteTarget } from "./matched-pair.js";

const PENDING_BLOB = '{"type":"ImportedPending","payee":"Example Cafe"}';

const plainHalf = {
  matched_transaction_id: "tx-other",
  import_payee_name: "Example Cafe",
};
const markedHalf = {
  matched_transaction_id: "tx-other",
  import_payee_name: PENDING_BLOB,
};

describe("classifyMatchedWriteTarget", () => {
  it("leaves an unmatched record writable", () => {
    expect(
      classifyMatchedWriteTarget(
        { import_payee_name: "Example Cafe" },
        undefined,
      ),
    ).toBe("writable");
  });

  it.each([
    ["plain", plainHalf],
    ["marked", markedHalf],
  ])("leaves a %s matched record writable when its partner is gone", (_, half) => {
    expect(classifyMatchedWriteTarget(half, undefined)).toBe("writable");
  });

  it("calls the marked half hidden and the plain half writable", () => {
    expect(classifyMatchedWriteTarget(markedHalf, plainHalf)).toBe("hidden");
    expect(classifyMatchedWriteTarget(plainHalf, markedHalf)).toBe("writable");
  });

  it("calls a live pair ambiguous when neither or both halves are marked", () => {
    expect(classifyMatchedWriteTarget(plainHalf, plainHalf)).toBe("ambiguous");
    expect(classifyMatchedWriteTarget(markedHalf, markedHalf)).toBe(
      "ambiguous",
    );
    expect(
      classifyMatchedWriteTarget(
        { matched_transaction_id: "tx-other" },
        { matched_transaction_id: "tx-1" },
      ),
    ).toBe("ambiguous");
  });
});
