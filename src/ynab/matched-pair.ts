/**
 * Telling apart the two halves of a matched pair.
 *
 * When YNAB matches an import to a transaction that already exists, it links
 * the two records through `matched_transaction_id`. Usually only one of them
 * is still returned afterwards, and it takes writes like any other
 * transaction. Occasionally YNAB keeps returning both: the register shows one,
 * the other is hidden, and a write to the hidden one may or may not be applied
 * and returns no record either way.
 *
 * This is observed behaviour, not documented: YNAB's API spec says only that
 * the field is "the id of the matched transaction".
 */

export interface MatchedPairRecord {
  matched_transaction_id?: string | null;
  import_payee_name?: string | null;
}

/**
 * The text found in the hidden half's `import_payee_name`, where the visible
 * half has a plain payee name.
 */
const PENDING_IMPORT_MARKER = "ImportedPending";

function isMarkedPendingImport(record: MatchedPairRecord): boolean {
  return record.import_payee_name?.includes(PENDING_IMPORT_MARKER) ?? false;
}

/**
 * Where a write to `record` would land:
 *   - "writable": not matched, or its partner is no longer returned, or it is
 *     the half the register shows.
 *   - "hidden": both halves are live and this is the one the register hides.
 *   - "ambiguous": both halves are live and nothing tells them apart.
 *
 * `partner` is the live record `matched_transaction_id` names, if there is one.
 */
export function classifyMatchedWriteTarget(
  record: MatchedPairRecord,
  partner: MatchedPairRecord | undefined,
): "writable" | "hidden" | "ambiguous" {
  if (record.matched_transaction_id == null || !partner) return "writable";

  const recordIsMarked = isMarkedPendingImport(record);
  if (recordIsMarked === isMarkedPendingImport(partner)) return "ambiguous";
  return recordIsMarked ? "hidden" : "writable";
}
