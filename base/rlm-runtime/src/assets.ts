// ══════════════════════════════════════════════════════════
// ── Step 13: the Assets fulfillment produced ───────────────
// ══════════════════════════════════════════════════════════
//
// Standard platform, so Zone A. The last step of the reference flow, and the only one that is a QUERY
// rather than a call: nothing is invoked here. Fulfillment assetizes on its own and this step asks the
// org what came out.
//
// ── What proves assetization happened, and what does not ──
//
// Two independent facts, and the step wants both:
//
//   1. `SalesTransactionFulfillReq.AssetizationStatus = Completed` — the platform's own verdict on the
//      order we submitted;
//   2. one `Asset` per order line on the Account.
//
// (1) without (2) means the platform believes it finished and produced nothing. (2) without (1) means
// assets exist from somewhere else. Measured on a real run: `Fulfilled` / plan `Completed` / decomp
// `Completed` / asset `Completed`, and three assets for three order lines.
//
// ── Assetization can lag the submit, so this polls ──
//
// `intakeRequestType: Synchronous` makes the plan appear immediately; the asset chain still moves through
// composition → decomposition → assetization. A single read can catch `InProgress`, which is neither a
// pass nor a failure. So this waits for a TERMINAL status and reports whichever one it reached — a
// timeout is reported as a timeout, never as a pass.

import type { ChainCheck } from "./quote-chain";
import type { WriteSession } from "./write";

/** Statuses that mean the platform has stopped working on it, whatever the outcome. */
const TERMINAL = new Set(["Completed", "Failed", "Rejected", "NotApplicable", "NotSubmitted"]);
const COMPLETED = "Completed";

export interface FulfillRequestRow {
  Id: string;
  Name: string | null;
  Status: string | null;
  PlanCompositionStatus: string | null;
  DecompositionStatus: string | null;
  AssetizationStatus: string | null;
}

const REQUEST_FIELDS = [
  "Id",
  "Name",
  "Status",
  "PlanCompositionStatus",
  "DecompositionStatus",
  "AssetizationStatus",
] as const;

/**
 * Wait until the order's fulfillment request reaches a terminal assetization status.
 *
 * Returns the last row seen, or null if the request never appeared. Never throws on a non-Completed
 * status: which status it reached is the finding, and a step that threw would lose it.
 */
export async function awaitAssetization(
  session: WriteSession,
  orderId: string,
  opts: { attempts?: number; waitMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<FulfillRequestRow | null> {
  const attempts = opts.attempts ?? 10;
  const waitMs = opts.waitMs ?? 3000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let last: FulfillRequestRow | null = null;
  for (let i = 0; i < attempts; i++) {
    const rows = await session.queryChildren<FulfillRequestRow>(
      "SalesTransactionFulfillReq",
      REQUEST_FIELDS,
      "ReferenceObjectId",
      orderId,
    );
    last = rows[rows.length - 1] ?? null;
    if (last && TERMINAL.has(last.AssetizationStatus ?? "")) return last;
    if (i < attempts - 1) await sleep(waitMs);
  }
  return last;
}

interface AssetRow {
  Id: string;
  Name: string | null;
  Product2Id: string | null;
  AccountId: string | null;
  Status: string | null;
  Quantity: number | null;
}

/**
 * Verify what fulfillment assetized, against the ORDER it came from.
 *
 * The asset COUNT is compared to the order's own line count — never to a number, for the same reason
 * every other count in this flow is relative.
 */
export async function verifyAssets(
  session: WriteSession,
  input: { orderId: string; accountId: string },
  request: FulfillRequestRow | null,
): Promise<{ checks: ChainCheck[]; assetIds: string[] }> {
  const checks: ChainCheck[] = [];

  if (!request) {
    return {
      checks: [
        {
          step: "13",
          what: "fulfillment request for this order",
          status: "FAIL",
          expected: "one row",
          actual: "none — nothing recorded the submit",
        },
      ],
      assetIds: [],
    };
  }

  // The platform's own verdict. A non-terminal status here means the poll timed out, which is reported
  // as itself: "still InProgress" and "Failed" are different findings and neither is a pass.
  checks.push({
    step: "13",
    what: "assetization completed",
    status: request.AssetizationStatus === COMPLETED ? "PASS" : "FAIL",
    expected: COMPLETED,
    actual: request.AssetizationStatus ?? "—",
  });
  checks.push({
    step: "13",
    what: "fulfillment request pipeline",
    status: "INFO",
    actual:
      `${request.Name ?? request.Id}: status ${request.Status ?? "—"} · ` +
      `composition ${request.PlanCompositionStatus ?? "—"} · decomposition ${request.DecompositionStatus ?? "—"}`,
  });

  const orderItems = await session.queryChildren<{ Id: string; Product2Id: string | null }>(
    "OrderItem",
    ["Id", "Product2Id"],
    "OrderId",
    input.orderId,
  );
  const assets = await session.queryChildren<AssetRow>(
    "Asset",
    ["Id", "Name", "Product2Id", "AccountId", "Status", "Quantity"],
    "AccountId",
    input.accountId,
  );

  checks.push({
    step: "13",
    what: "one asset per order line",
    status: assets.length === orderItems.length ? "PASS" : "FAIL",
    expected: `${orderItems.length}`,
    actual: `${assets.length}`,
  });

  // The assets must be the products that were ordered, AS A MULTISET: per product, as many assets as order
  // lines. A count plus set membership passed OrderItems A,B against Assets A,A — B never assetized — and an
  // asset with no product at all passed by being skipped. Each product's tally is compared, and a
  // product-less asset is a mismatch in its own right.
  const tally = (ids: Array<string | null>) => {
    const m = new Map<string, number>();
    for (const id of ids) m.set(id ?? "(no product)", (m.get(id ?? "(no product)") ?? 0) + 1);
    return m;
  };
  const ordered = tally(orderItems.map((i) => i.Product2Id));
  const made = tally(assets.map((a) => a.Product2Id));
  const mismatched = [...new Set([...ordered.keys(), ...made.keys()])]
    .filter((p) => p === "(no product)" ? made.has(p) : (ordered.get(p) ?? 0) !== (made.get(p) ?? 0))
    .sort();
  checks.push({
    step: "13",
    what: "the assets are the ordered products, one per order line of each",
    status: mismatched.length === 0 ? "PASS" : "FAIL",
    expected: "per product: assets = order lines",
    actual: mismatched.length
      ? mismatched.map((p) => `${p}: ordered ${ordered.get(p) ?? 0}, assets ${made.get(p) ?? 0}`).join(" · ")
      : "every product matches",
  });

  // Reported, not asserted: measured on this org, a freshly assetized `Asset` carries a null `Status`
  // and null `Quantity`. Asserting either would fail against a correctly working engine, and that
  // absence is worth recording rather than quietly dropping (the step-4 lat/long lesson).
  if (assets.length) {
    checks.push({
      step: "13",
      what: "asset detail as the platform left it",
      status: "INFO",
      actual: assets
        .slice(0, 3)
        .map((a) => `${a.Name ?? a.Id} (status ${a.Status ?? "null"}, qty ${a.Quantity ?? "null"})`)
        .join(" · "),
    });
  }

  return { checks, assetIds: assets.map((a) => a.Id) };
}
