// ══════════════════════════════════════════════════════════
// ── Step 12: submitting the Order for fulfillment ──────────
// ══════════════════════════════════════════════════════════
//
// Standard platform, so Zone A. `submitSalesTransaction` is a documented standard action:
//
//     submitSalesTransaction(salesTransactionId) → { fulfillmentPlanId, submitStatus, errorCode }
//
// ── The reference document is wrong here, and so was our first note about it ──
//
// The document describes step 12 as Order Management / DRO fulfillment. **DRO is not on this org** —
// confirmed by the owner, and `FulfillmentOrder` holds 0 rows.
//
// But an earlier note went one step too far and recorded fulfillment as absent altogether. Measured:
// `FulfillmentPlan` has **76 rows** and `FulfillmentStep` **957** on this org. Native ARM fulfillment is
// live and busy; what is absent is the DRO-style `FulfillmentOrder` path and the Vlocity-style
// orchestration objects. Those are different mechanisms with confusingly similar names, and conflating
// them turned "a different fulfillment engine" into "no fulfillment" — which would have written step 12
// off as untestable.
//
// ── How a plan points back at its Order, and why that matters for cleanup ──
//
// Read from real rows rather than assumed:
//
//     FulfillmentPlan.SourceType       = "StandardOrder"
//     FulfillmentPlan.SourceIdentifier = <orderId>          ← a STRING field, not a lookup
//
// So a plan cannot cascade when its Order is deleted: nothing in the schema connects them. That is the
// same shape as `DocumentGenerationProcess` pointing at a Quote, which is the measured need `adopts`
// exists for. The plan id comes back from the action, so it is RECORDED; the steps hang off
// `FulfillmentPlanId` (a real lookup) and are adopted.
//
// ── Synchronous on purpose ──
//
// `intakeRequestType` accepts `Synchronous` or `Asynchronous`. A test asks for Synchronous so the plan
// exists when the verification looks — an async submit would make "no steps yet" indistinguishable from
// "no steps ever", and the fix for that is a poll with a timeout, which is a flaky test waiting to be
// written.

import type { ChainCheck } from "./quote-chain";
import type { WriteSession } from "./write";

/** What the platform calls an Order in `FulfillmentPlan.SourceType`. Read from live rows. */
const STANDARD_ORDER = "StandardOrder";

/**
 * The adapter this org fulfils Orders through, and the status an Order must reach first.
 *
 * `fulfillmentAdapter` is documented as optional and is NOT: omitting it answers "Fulfillment Adapter
 * cannot be null". The vocabulary was measured — `StandardOrder` is accepted, `GenericAdapter` is a real
 * value the platform refuses for an Order ("cannot be processed using the GenericAdapter"), and anything
 * else answers "fulfillmentAdapter is not valid". All 357 fulfillment requests on this org used
 * `StandardOrder`, which is how the right one was found rather than guessed.
 */
const FULFILLMENT_ADAPTER = "StandardOrder";
const ACTIVATED = "Activated";
const DRAFT = "Draft";

export interface SubmittedForFulfillment {
  fulfillmentPlanId: string;
  submitStatus: string;
}

/**
 * Submit an Order for fulfillment and RECORD the plan the platform creates.
 *
 * The ledger append is the point: a `FulfillmentPlan` has no lookup to its Order, so nothing removes it
 * when the Order goes. Unrecorded, it would outlive the run — and on a `clientFacing` org the only way
 * left to find it would be a prefix or name sweep, which is banned here.
 */
export async function submitForFulfillment(
  session: WriteSession,
  orderId: string,
): Promise<SubmittedForFulfillment> {
  // ── The Order must leave Draft first, and the document never says so ──
  //
  // Measured refusal on a Draft order:
  //   INVALID_FIELD_FOR_INSERT_UPDATE, fields=[OrchestrationSbmsStatus]
  //   "You can't change Orchestration Submission Status on draft Revenue Lifecycle Management Orders."
  //
  // So submitting sets `OrchestrationSbmsStatus`, and the platform forbids that on a draft. Activating
  // is a real business action rather than a technical workaround — it is the step the reference document
  // omits between 11 and 12 — so it is done here explicitly and logged, not hidden in a retry.
  await session.update("Order", orderId, { Status: ACTIVATED });

  const res = await session.invokeAction("submitSalesTransaction", {
    salesTransactionId: orderId,
    // Deterministic on purpose — see the header.
    intakeRequestType: "Synchronous",
    fulfillmentAdapter: FULFILLMENT_ADAPTER,
  });
  const first = (Array.isArray(res) ? res[0] : res) as Record<string, unknown> | undefined;
  const out = (first?.["outputValues"] ?? {}) as Record<string, unknown>;

  const fulfillmentPlanId = typeof out["fulfillmentPlanId"] === "string" ? out["fulfillmentPlanId"] : "";
  const submitStatus = typeof out["submitStatus"] === "string" ? out["submitStatus"] : "";
  const errorCode = typeof out["errorCode"] === "string" ? out["errorCode"] : "";

  // Record before judging, exactly as `create` does: an id we have seen is a record that may exist.
  if (fulfillmentPlanId) {
    session.recordPlatformCreated("FulfillmentPlan", fulfillmentPlanId, {
      Name: submitStatus || "submitted",
    });
  }
  if (errorCode) {
    throw new Error(
      `submitSalesTransaction reported ${errorCode} (status ${submitStatus || "—"}) — ` +
        "the order was not accepted for fulfillment",
    );
  }
  if (!fulfillmentPlanId) {
    throw new Error(
      `submitSalesTransaction returned no fulfillmentPlanId (outputs: ${JSON.stringify(out)})`,
    );
  }
  return { fulfillmentPlanId, submitStatus };
}

/**
 * Put an Order back to Draft so its chain can be deleted.
 *
 * Measured: an Activated order refuses deletion of itself, its `OrderItem`s, the `FulfillmentPlan` that
 * references it, and the **Account** it belongs to. `Status = 'Draft'` is accepted (`Canceled` is not
 * even a valid value for this picklist), and after it every one of those deletes succeeds.
 *
 * Only the step that activated the order should call this — see `stepFulfillment.teardown`.
 */
export async function revertOrderToDraft(session: WriteSession, orderId: string): Promise<void> {
  await session.update("Order", orderId, { Status: DRAFT });
}

interface PlanRow {
  Id: string;
  State: string | null;
  SourceType: string | null;
  SourceIdentifier: string | null;
}

/**
 * Verify the fulfillment plan against the ORDER it came from.
 *
 * The status the Order ends in is REPORTED, not asserted: the reference document says `activated` and
 * this org was already measured ending elsewhere, so a hardcoded expectation would encode the wrong
 * source. What is asserted is that the plan exists and points back at our order.
 */
export async function verifyFulfillment(
  session: WriteSession,
  input: { orderId: string; fulfillmentPlanId: string },
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = [];

  const plan = await session.readBack<PlanRow>("FulfillmentPlan", input.fulfillmentPlanId, [
    "Id",
    "State",
    "SourceType",
    "SourceIdentifier",
  ]);
  if (!plan) {
    return [
      {
        step: "12",
        what: "fulfillment plan exists",
        status: "FAIL",
        expected: input.fulfillmentPlanId,
        actual: "not readable",
      },
    ];
  }
  checks.push({ step: "12", what: "fulfillment plan exists", status: "PASS" });

  // The link, through the string field. Asserted because it is the only thing tying the plan to our
  // order — and because a plan built against the wrong source is invisible to a count of our own calls.
  checks.push({
    step: "12",
    what: "plan points back at our order",
    status: plan.SourceIdentifier === input.orderId ? "PASS" : "FAIL",
    expected: input.orderId,
    actual: plan.SourceIdentifier ?? "—",
  });
  checks.push({
    step: "12",
    what: `plan source type is ${STANDARD_ORDER}`,
    status: plan.SourceType === STANDARD_ORDER ? "PASS" : "FAIL",
    expected: STANDARD_ORDER,
    actual: plan.SourceType ?? "—",
  });

  const steps = await session.queryChildren<{ Id: string; State: string | null }>(
    "FulfillmentStep",
    ["Id", "State"],
    "FulfillmentPlanId",
    input.fulfillmentPlanId,
  );
  // Reported rather than asserted: how many steps a plan decomposes into is the client's fulfillment
  // configuration, and on this org some existing plans carry none at all. A count typed in here would
  // be a fact about one org's step definitions.
  checks.push({
    step: "12",
    what: "fulfillment steps on the plan",
    status: "INFO",
    actual: steps.length
      ? `${steps.length} — states: ${[...new Set(steps.map((s) => s.State ?? "—"))].join(", ")}`
      : "0 — this org's step definitions produced none for this order",
  });

  const order = await session.readBack<{ Id: string; Status: string | null }>("Order", input.orderId, [
    "Id",
    "Status",
  ]);
  // ── Disclosed, because it cannot be cleaned up ──
  //
  // `SalesTransactionFulfillReq` is `deletable = false` on this platform. Every submit therefore leaves
  // ONE permanent audit row, and on a client-facing org that accumulates one per test run. It is not a
  // defect and there is nothing to fix in code — but a run that stays silent about permanent residue is
  // making the owner's decision for them.
  const requests = await session.queryChildren<{ Id: string; Name: string | null }>(
    "SalesTransactionFulfillReq",
    ["Id", "Name"],
    "ReferenceObjectId",
    input.orderId,
  );
  checks.push({
    step: "12",
    what: "permanent residue this step leaves",
    status: "INFO",
    actual:
      `${requests.length} × SalesTransactionFulfillReq (${requests.map((r) => r.Name ?? r.Id).join(", ") || "—"}) ` +
      "— deletable = false on this platform, so cleanup CANNOT remove it. One row per submit, forever.",
  });

  checks.push({
    step: "12",
    what: "order status after submit",
    status: "INFO",
    actual: `${order?.Status ?? "—"} · plan state ${plan.State ?? "—"}`,
  });

  return checks;
}
