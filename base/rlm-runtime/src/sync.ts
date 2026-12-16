// ══════════════════════════════════════════════════════════
// ── Step 7: syncing the quote to its Opportunity ───────────
// ══════════════════════════════════════════════════════════
//
// Standard platform, so Zone A. Learned by driving the button in a browser and capturing the call —
// then finding that the documented field does the same job better.
//
// ── The UI is TWO clicks, and the API is one field ──
//
// *Start Sync* does not sync. It opens a confirmation dialog — "you'll replace all opportunity
// products with the quote line items" — and the second click is what acts. It then calls
// `ui.quotes.components.actions.SyncQuoteActionController/ACTION$syncQuote` with
// `{quoteId, opportunityId, isSyncing}`: a Lightning-internal Aura controller, unreachable from
// outside.
//
// That would normally leave a step UI-only (it is what blocks document generation). Here it does not,
// because the EFFECT is a single standard, documented, writable field:
//
//     Opportunity.SyncedQuoteId = quoteId
//
// Measured in both directions on a live org: setting it turns `Quote.IsSyncing` true, creates one
// `OpportunityLineItem` per quote line, and sets `Opportunity.Amount` to the quote's NET total
// (`GrandTotal`) — not its `Subtotal`, which a discounted quote proved are different numbers.
// Clearing it (`null`) stops the sync and LEAVES the opportunity lines in place. Setting it again
// brings the SAME line ids back rather than recreating them.
//
// So this step writes one field and then asserts what the platform did with it — which is the right
// division: the field is the interface, the line-copying is the platform's job to get right.
//
// ── What it asserts, and why not a hardcoded total ──
//
// The dialog's own wording is the specification: "replace all opportunity products with the quote
// line items", and "opportunity products and quote line items are updated automatically". So the
// checks are RELATIVE to the quote — one opportunity line per quote line, and `Opportunity.Amount`
// equal to the quote's own NET total. An absolute figure would be a fact about one quote of one org.
//
// Note the ordering consequence: `Amount` mirrors whatever the quote totals at the time. If the lines
// are unpriced the sync still happens and the total is zero — a true sync of a zero-value quote, not a
// failure. The check compares the two sides, so it stays honest either way, and a separate INFO line
// says which case this run was.

import type { ChainCheck } from "./quote-chain";
import type { WriteSession } from "./write";
import { moneyEqual } from "@rlm/contracts";

/** The field that IS the interface. Standard, documented, and the only thing this step writes. */
const SYNC_FIELD = "SyncedQuoteId";

export interface SyncQuoteInput {
  quoteId: string;
  opportunityId: string;
}

/**
 * Sync the quote to its Opportunity by setting `Opportunity.SyncedQuoteId`.
 *
 * The platform then copies the lines. This is asynchronous in effect even though the update returns
 * immediately, which is why verification READS the org rather than trusting the write's success.
 */
export async function syncQuote(session: WriteSession, input: SyncQuoteInput): Promise<void> {
  await session.update("Opportunity", input.opportunityId, { [SYNC_FIELD]: input.quoteId });
}

/** Stop syncing. Measured: the opportunity lines REMAIN — clearing the link does not remove them. */
export async function stopSyncingQuote(
  session: WriteSession,
  opportunityId: string,
): Promise<void> {
  await session.update("Opportunity", opportunityId, { [SYNC_FIELD]: null });
}

interface QuoteTotals {
  Id: string;
  IsSyncing: boolean | null;
  /** Pre-discount. Read only to REPORT the difference — never to compare against the Opportunity. */
  Subtotal: number | null;
  TotalPrice: number | null;
  GrandTotal: number | null;
}

interface OpportunityAfterSync {
  Id: string;
  Amount: number | null;
  SyncedQuoteId: string | null;
}

/**
 * Verify the sync from the ORG's own records, on both sides of it.
 *
 * Deliberately not "did the update succeed": a PATCH that returns 204 says the field was accepted,
 * not that the platform copied anything. Every claim below is read back.
 */
export async function verifySync(
  session: WriteSession,
  input: SyncQuoteInput,
  quoteLineCount: number,
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = [];

  const quote = await session.readBack<QuoteTotals>("Quote", input.quoteId, [
    "Id",
    "IsSyncing",
    "Subtotal",
    "TotalPrice",
    "GrandTotal",
  ]);
  const opp = await session.readBack<OpportunityAfterSync>("Opportunity", input.opportunityId, [
    "Id",
    "Amount",
    SYNC_FIELD,
  ]);

  // The link, from each end. Both, because they are set by different mechanisms: we write the
  // Opportunity's field and the platform derives the Quote's flag. One of them agreeing is not proof.
  checks.push({
    step: "7",
    what: "Opportunity points at this quote",
    status: opp?.SyncedQuoteId === input.quoteId ? "PASS" : "FAIL",
    expected: input.quoteId,
    actual: opp?.SyncedQuoteId ?? "—",
  });
  checks.push({
    step: "7",
    what: "Quote reports itself as syncing",
    status: quote?.IsSyncing === true ? "PASS" : "FAIL",
    expected: "true",
    actual: String(quote?.IsSyncing ?? "—"),
  });

  // "Replace all opportunity products with the quote line items" — the dialog's own words, so the
  // count is compared against the QUOTE's lines rather than against a number.
  const oppLines = await session.queryChildren<{ Id: string }>(
    "OpportunityLineItem",
    ["Id"],
    "OpportunityId",
    input.opportunityId,
  );
  checks.push({
    step: "7",
    what: "one opportunity line per quote line",
    status: oppLines.length === quoteLineCount ? "PASS" : "FAIL",
    expected: `${quoteLineCount}`,
    actual: `${oppLines.length}`,
  });

  // Money compared as cents: the totals come from two different objects and float equality on
  // currency is the defect this project already banned once (settled — do not reintroduce it).
  // ── GrandTotal, and the reason it is not `Subtotal` ──
  //
  // The first version compared `Subtotal`, and it passed — because on a full-price quote `Subtotal` and
  // `GrandTotal` are the same number. A DISCOUNTED quote separated them: measured, `Subtotal` 16.20 is
  // the pre-discount total while `Opportunity.Amount` mirrors the NET, 8.10. So the check was only ever
  // correct by coincidence, and a discount scenario is what exposed it — a check that compares two
  // fields which happen to coincide is not a check.
  const quoteTotal = quote?.GrandTotal ?? quote?.TotalPrice ?? null;
  checks.push({
    step: "7",
    what: "Opportunity amount equals the quote NET total",
    // The shared rule (`moneyEqual`): a missing amount is not a zero one.
    status: moneyEqual(opp?.Amount, quoteTotal) ? "PASS" : "FAIL",
    expected: String(quoteTotal ?? "—"),
    actual: String(opp?.Amount ?? "—"),
  });

  // Says WHICH case this run measured. A sync of an unpriced quote is a real sync of a zero-value
  // quote — correct, and worth nothing as evidence about amounts, so the report should not be silent
  // about having been in that state.
  const discounted = !moneyEqual(quote?.Subtotal, quoteTotal);
  checks.push({
    step: "7",
    what: "value synced",
    status: "INFO",
    actual:
      (quoteTotal ?? 0) > 0
        ? `${quoteTotal} — a priced quote, so the amount is real evidence` +
          (discounted ? ` (net; list subtotal is ${quote?.Subtotal})` : "")
        : "0 — the quote is unpriced, so this run proves the LINK and not the amount",
  });

  return checks;
}
