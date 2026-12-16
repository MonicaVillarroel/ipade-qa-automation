// ══════════════════════════════════════════════════════════
// ── Step 11: the Order, created from the Quote ─────────────
// ══════════════════════════════════════════════════════════
//
// Standard platform, so Zone A. `createOrderFromQuote` is a documented standard action, which is why
// this step went from "a screen flow, probably UI-only" to one call — found by enumerating
// `/actions/standard` rather than by guessing at REST paths.
//
//     createOrderFromQuote(quoteRecordId) → { orderId, orderNumber, requestId }
//
// ── It refuses an unpriced quote, and that is the platform enforcing the flow's order ──
//
// Measured before pricing was solved:
//
//     INVALID_OPERATION — "We couldn't create the order because the prices aren't updated.
//                          Click Reprice All and try again."
//
// So the reference document's 5-before-11 is not a convention, it is a precondition. Skipping ahead to
// step 11 to avoid the pricing question was never an option — and the refusal is worth keeping in mind
// as a NEGATIVE test: an unpriced quote must still be refused, and a run that starts passing there
// means something changed about pricing enforcement.
//
// ── The Order is created BY THE PLATFORM, and the ledger has to learn its id ──
//
// This is the adopt-before-delete problem in its easiest form: the action TELLS us the id. So the id
// goes into the ledger directly — recorded, not inferred, which is the standard this project holds
// deletion to. The `OrderItem` rows are the harder half: the platform creates one per quote line and
// names none of them, so those are adopted by querying `OrderId` while the parent still exists.
//
// The ledger is consumed in reverse creation order, so an Order appended after the Quote is deleted
// BEFORE it — which is the direction that works, because the Order points at the Quote.

import type { ChainCheck } from "./quote-chain";
import type { WriteSession } from "./write";
import { moneyEqual } from "@rlm/contracts";

export interface OrderFromQuote {
  orderId: string;
  orderNumber: string;
}

/**
 * Create an Order from a priced Quote and RECORD IT.
 *
 * The ledger append is not optional bookkeeping: without it the Order survives cleanup as an orphan on
 * a client-facing org, and the only remaining way to find it would be a name- or prefix-scoped sweep,
 * which this engagement bans outright.
 */
export async function createOrderFromQuote(
  session: WriteSession,
  quoteId: string,
): Promise<OrderFromQuote> {
  const res = await session.invokeAction("createOrderFromQuote", { quoteRecordId: quoteId });
  const first = (Array.isArray(res) ? res[0] : res) as Record<string, unknown> | undefined;
  const out = (first?.["outputValues"] ?? {}) as Record<string, unknown>;

  const orderId = typeof out["orderId"] === "string" ? out["orderId"] : "";
  const orderNumber = typeof out["orderNumber"] === "string" ? out["orderNumber"] : "";
  if (!orderId) {
    throw new Error(
      `createOrderFromQuote returned no orderId (outputs: ${JSON.stringify(out)}) — ` +
        "refusing to continue against an order that may or may not exist",
    );
  }

  // Recorded the instant we know it, for the same reason `create` appends before judging success: an
  // id we have seen is a record that may exist, and an unrecorded record is one cleanup cannot remove.
  session.recordPlatformCreated("Order", orderId, { Name: orderNumber || orderId });
  return { orderId, orderNumber };
}

interface OrderRow {
  Id: string;
  OrderNumber: string | null;
  Status: string | null;
  QuoteId: string | null;
  AccountId: string | null;
  OpportunityId: string | null;
  Pricebook2Id: string | null;
  TotalAmount: number | null;
  CalculationStatus: string | null;
}

/**
 * The `CalculationStatus` values that mean pricing reached the order — an explicit set, never a prefix.
 *
 * `startsWith("CompletedWith")` read as the same thing and was not: it also matches
 * `CompletedWithoutPricing`, the one terminal state that means NOTHING was priced — so an order with no
 * prices passed the very check written to catch it. A status this set does not name fails, which is the
 * safe direction for a value added in a later release.
 */
export const PRICED_ORDER_STATUSES: ReadonlySet<string> = new Set(["CompletedWithPricing", "CompletedWithTax"]);

interface QuoteTotalRow {
  Id: string;
  GrandTotal: number | null;
  TotalPrice: number | null;
}

/**
 * Verify the Order against the QUOTE it came from — never against a typed-in figure.
 *
 * The interesting failures are all relational: an order on the wrong account, a line count that does
 * not match, a total that drifted from the quote it was supposed to copy.
 */
export async function verifyOrder(
  session: WriteSession,
  input: { orderId: string; quoteId: string; accountId: string; opportunityId: string },
  quoteLineCount: number,
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = [];

  const order = await session.readBack<OrderRow>("Order", input.orderId, [
    "Id",
    "OrderNumber",
    "Status",
    "QuoteId",
    "AccountId",
    "OpportunityId",
    "Pricebook2Id",
    "TotalAmount",
    "CalculationStatus",
  ]);
  if (!order) {
    return [
      {
        step: "11",
        what: "order exists",
        status: "FAIL",
        expected: input.orderId,
        actual: "not readable",
      },
    ];
  }

  checks.push({ step: "11", what: `order ${order.OrderNumber ?? order.Id} exists`, status: "PASS" });

  // The whole chain, from the order's end. Each of these is a different way for the action to have
  // built the order against the wrong parent.
  for (const [what, actual, expected] of [
    ["order → Quote", order.QuoteId, input.quoteId],
    ["order → Account", order.AccountId, input.accountId],
    ["order → Opportunity", order.OpportunityId, input.opportunityId],
  ] as const) {
    checks.push({
      step: "11",
      what,
      status: actual === expected ? "PASS" : "FAIL",
      expected,
      actual: actual ?? "—",
    });
  }

  // One order line per quote line — the same relative shape step 7 uses, and for the same reason: a
  // count typed into the test would be a fact about one quote.
  const orderItems = await session.queryChildren<{ Id: string }>(
    "OrderItem",
    ["Id"],
    "OrderId",
    input.orderId,
  );
  checks.push({
    step: "11",
    what: "one order line per quote line",
    status: orderItems.length === quoteLineCount ? "PASS" : "FAIL",
    expected: `${quoteLineCount}`,
    actual: `${orderItems.length}`,
  });

  // The total must match the quote's NET total. Compared in cents — two objects, and float equality on
  // currency is already a do-not-undo row.
  const quote = await session.readBack<QuoteTotalRow>("Quote", input.quoteId, [
    "Id",
    "GrandTotal",
    "TotalPrice",
  ]);
  const quoteTotal = quote?.GrandTotal ?? quote?.TotalPrice ?? null;
  // `moneyEqual`, not a local `round((n ?? 0) * 100)`: that copy made a MISSING Order total equal a zero
  // Quote total — "no value" passed as "zero", the conflation the shared rule exists to refuse.
  checks.push({
    step: "11",
    what: "order total equals the quote NET total",
    status: moneyEqual(order.TotalAmount, quoteTotal) ? "PASS" : "FAIL",
    expected: String(quoteTotal ?? "—"),
    actual: String(order.TotalAmount ?? "—"),
  });

  // `CalculationStatus` is the order's own account of whether pricing reached it. An order that exists
  // with nothing priced is the failure this step would otherwise report as a success — and it is
  // exactly the state the action refuses to create, so a `CompletedWithoutPricing` here would mean the
  // refusal stopped working.
  checks.push({
    step: "11",
    what: "pricing reached the order",
    status: PRICED_ORDER_STATUSES.has(order.CalculationStatus ?? "") ? "PASS" : "FAIL",
    expected: [...PRICED_ORDER_STATUSES].join(" / "),
    actual: order.CalculationStatus ?? "—",
  });

  // Reported, not asserted. The status an order starts in is a client's configuration, and the
  // reference document is already known to be wrong about the later ones on this org — so the run
  // states what it saw and leaves the judgement to the engagement.
  checks.push({
    step: "11",
    what: "order status at creation",
    status: "INFO",
    actual: order.Status ?? "—",
  });

  return checks;
}
