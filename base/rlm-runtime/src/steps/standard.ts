// ══════════════════════════════════════════════════════════
// ── The standard-platform steps, as values ─────────────────
// ══════════════════════════════════════════════════════════
//
// Each step of the reference flow that is tagged "Standard platform" appears here as a `FlowStep`:
// its number, what it needs, what it produces, how to run it, how to check it. They are values, so a
// caller composes a list — add one, drop one, reorder — instead of editing a hard-coded sequence.
//
// Custom-build steps (4, 6, 8, 9, 10 on this engagement) are NOT here and never will be: they belong
// to one org, so they live in `custom/{client}/` and implement the same interface. The base
// stays ignorant of which custom steps exist, which is what lets the same standard list run against
// any Revenue Cloud org.
//
// The keys in `produced` are the contract between steps. They are named after what they are, not
// after the step that made them, so a replacement implementation of step 2 can satisfy step 3.

import type { CsvRow } from "@rlm/infra";
import {
  addressLine,
  createAccountAndOpportunity,
  createQuote,
  verifyAccountAndOpportunity,
  verifyQuote,
  type AccountOpportunity,
  type QuoteMade,
  type TestAddress,
} from "../quote-chain";
import { placeProducts, priceQuote, verifyProducts, type ProductChoice } from "../products";
import { createRecipients, verifyRecipients } from "../recipients";
import { syncQuote, verifySync } from "../sync";
import { createOrderFromQuote, verifyOrder } from "../orders";
import { revertOrderToDraft, submitForFulfillment, verifyFulfillment } from "../fulfillment";
import { awaitAssetization, verifyAssets } from "../assets";
import { isoDate } from "../context";
import { FIELD, LOGICAL } from "./declared";
import { asPayload, makePrerequisites, planForm, quoteValues, readBackFills } from "./form-plan";
import { RESOLVED_FROM_THE_ORG, required, type FlowContext, type FlowStep } from "./step";

/** Scenario keys these steps read. Documented here because `scenario` is deliberately opaque. */
export interface StandardScenario {
  /**
   * Client fields on the Quote (step 2), by API name — the ONE declaration both doors use: the API door sends
   * them, the UI door enters each by the label and control kind describe gives it (`quoteValues`).
   */
  quoteFields?: Record<string, unknown>;
  /** Parsed location rows (step 3). Absent → step 3 is not applicable and reports as skipped. */
  sites?: readonly CsvRow[];
  /** Where the rows came from, for an error naming the file. */
  sitesSource?: string;
  /**
   * The CSV **on disk**, absolute — what a UI run uploads.
   *
   * Distinct from `sitesSource`, which is a label for a reader (it can read *"supplied by the caller"*), and
   * from `sites`, which is the parsed rows. Both doors need the rows to assert against; only the UI door
   * needs the FILE, because a person adds locations by choosing a file in a dialog. So the API steps ignore
   * this key entirely and the UI step refuses BY NAME when rows arrived without one.
   */
  sitesFile?: string;
  /**
   * The postal address this run's quote is bound to. Independent of `sites`: a run with no locations
   * still has an address, and a run WITH locations has both — the site addresses say where service is
   * delivered, this one says which address the quote belongs to.
   */
  address?: TestAddress;
  /**
   * Products for step 5, chosen by the CALLER from a capture — by role, never a pinned code
   * (hard rule #2). The orchestrator reads the capture; this module only places what it is given.
   */
  products?: readonly ProductChoice[];
  /**
   * No longer used, and kept only so an existing scenario does not fail to type-check.
   *
   * Step 5 prices through `PlaceSalesTransaction`, which resolves the procedure from the transaction
   * itself — so the engagement no longer has to name one. It was a client fact the base needed; now
   * it is a client fact the base reads. Delete the field from scenarios and then from here.
   *
   * @deprecated the platform resolves the pricing procedure; naming it here changes nothing
   */
  pricingProcedure?: string;
}

/**
 * Read the scenario's typed keys.
 *
 * Exported because the UI steps read the SAME scenario: the same scenarios are assembled for both doors,
 * because they are parts of one flow. A scenario is DATA and the executor is orthogonal to it, so a second
 * copy of this cast in
 * the UI directory would be two variants of one pattern, and the first divergence would be a UI step reading
 * a key the API step spells differently.
 */
export const scenarioOf = (f: FlowContext): StandardScenario => f.scenario as StandardScenario;

/**
 * The naming inputs a chain function needs, lifted out of the context in ONE place.
 *
 * Both call sites below used to spell the triple out, and the moment naming grew `method` and
 * `scenarioCode` the compiler found both — which is the good outcome. Collecting it here means the
 * next step to create a record cannot half-adopt the shape.
 */
const namingOf = (f: FlowContext) => ({
  ctx: f.ctx,
  naming: f.naming,
  runShort: f.runShort,
  now: f.now,
  method: f.method,
  ...(f.scenarioCode ? { scenario: f.scenarioCode } : {}),
});

/** Step 1 — Account, then a related Opportunity carrying a price book. */
export const stepAccountOpportunity: FlowStep = {
  id: "1",
  name: "Account + Opportunity",
  creates: ["Account", "Opportunity"],
  createsFormPrerequisites: true,
  tag: "standard",
  ...LOGICAL.accountOpportunity,
  params: [FIELD.address, FIELD.fieldValues],
  effects: [
    { op: "create", object: "Account", when: "always" },
    { op: "create", object: "Opportunity", when: "always" },
    {
      op: "create",
      object: RESOLVED_FROM_THE_ORG,
      decidedBy: "the org's own Opportunity create form — a required lookup it demands is created first",
      when: "the Opportunity create form requires a lookup to a record that does not exist yet",
    },
  ],
  provides: ["accountId", "opportunityId", "accountName", "opportunityName", "accountFormPlan", "opportunityFormPlan"],

  async run(f) {
    const address = scenarioOf(f).address;
    // The same create-form plans the UI door enters, read BEFORE anything is created: a field nothing can
    // supply refuses with the org untouched. An API insert does not enforce a layout, so without this the
    // two doors created different records — measured: the API door passed with the fields the UI form
    // refused to save without. The Account's plan takes no prerequisite: nothing exists yet to hang one on.
    const account = await planForm(f, "Account", "API", { who: "Account", address: !!address, prerequisites: false });
    const opportunity = await planForm(f, "Opportunity", "API", { who: "Opportunity" });

    const made = await createAccountAndOpportunity(f.session, {
      ...namingOf(f),
      ...(address ? { address } : {}),
      ...(account.fills.length ? { accountExtra: asPayload(account.fills) } : {}),
      opportunityExtra: async (accountId) => {
        await makePrerequisites(f, opportunity, accountId, "Opportunity");
        return asPayload(opportunity.fills);
      },
    });
    f.produced["accountId"] = made.accountId;
    f.produced["opportunityId"] = made.opportunityId;
    f.produced["accountName"] = made.names.account;
    f.produced["opportunityName"] = made.names.opportunity;
    f.log?.(`Account ${made.accountId} "${made.names.account}"`);
    f.log?.(`Opportunity ${made.opportunityId} "${made.names.opportunity}"`);
    if (address) f.log?.(`Account address ${addressLine(address)}`);
  },

  async verify(f) {
    const made: AccountOpportunity = {
      accountId: required(f, "accountId"),
      opportunityId: required(f, "opportunityId"),
      names: {
        account: required(f, "accountName"),
        opportunity: required(f, "opportunityName"),
      },
    };
    const address = scenarioOf(f).address;
    const checks = await verifyAccountAndOpportunity(f.session, made, f.ctx, address);
    checks.push(...(await readBackFills(f, "Account", made.accountId, "API", { address: !!address })));
    checks.push(...(await readBackFills(f, "Opportunity", made.opportunityId, "API")));
    return checks;
  },
};

/** Step 2 — the Quote, created from that Opportunity. */
export const stepQuote: FlowStep = {
  id: "2",
  name: "Quote creation",
  creates: ["Quote"],
  createsFormPrerequisites: true,
  tag: "standard",
  ...LOGICAL.quote,
  params: [FIELD.quoteFields, FIELD.fieldValues, FIELD.address],
  effects: [
    { op: "create", object: "Quote", when: "always" },
    {
      op: "create",
      object: RESOLVED_FROM_THE_ORG,
      decidedBy: "the org's own Quote create form — a required lookup it demands is created first",
      when: "the Quote create form requires a lookup to a record that does not exist yet",
    },
    { op: "update", object: "Quote", when: "the insert did not keep the price book, or the Quote inherited no address from the Account" },
  ],
  requires: ["opportunityId"],
  // `quoteAddress` is produced so the REPORT can state which address the quote ended up bound to —
  // the owner's ask, and a fact no other step can answer once this one has finished.
  provides: ["quoteId", "quoteName", "quoteAddress", "quoteFormPlan"],

  async run(f) {
    const opportunityId = required<string>(f, "opportunityId");
    const address = scenarioOf(f).address;
    // The Quote's create form, planned like the Opportunity's. The address and the engagement's `quoteFields`
    // are this step's own values — `quoteValues`, the same declaration the UI door enters — so the plan never
    // second-guesses them, and a field describe does not offer refuses before anything is created.
    const values = quoteValues(f);
    const quote = await planForm(f, "Quote", "API", { who: "Quote", values });
    const accountId = f.produced["accountId"] as string | undefined;
    if (accountId) await makePrerequisites(f, quote, accountId, "Quote");
    const quoteFields = { ...asPayload(quote.fills), ...values.fields };
    const made = await createQuote(f.session, {
      ...namingOf(f),
      opportunityId,
      ...(address ? { address } : {}),
      ...(Object.keys(quoteFields).length ? { quoteFields } : {}),
    });
    f.produced["quoteId"] = made.quoteId;
    f.produced["quoteName"] = made.name;
    if (made.address) f.produced["quoteAddress"] = made.address;
    f.log?.(`Quote ${made.quoteId} "${made.name}"`);
    if (made.address) {
      f.log?.(
        `Quote address ${addressLine(made.address.value)} (${made.address.how === "inherited" ? "inherited from the Account" : "set by the tool"})`,
      );
    }
  },

  async verify(f) {
    const made: QuoteMade = {
      quoteId: required(f, "quoteId"),
      name: required(f, "quoteName"),
      ...(f.ctx.currency ? { currency: f.ctx.currency } : {}),
      ...(f.produced["quoteAddress"]
        ? { address: f.produced["quoteAddress"] as NonNullable<QuoteMade["address"]> }
        : {}),
    };
    const checks = await verifyQuote(f.session, made, required(f, "opportunityId"));
    // The plan's fills and the engagement's declared fields, one row each; the address is `verifyQuote`'s row.
    checks.push(...(await readBackFills(f, "Quote", made.quoteId, "API", { values: quoteValues(f) })));
    return checks;
  },
};

/** Step 3 — the customer's sites, as one `QuoteLineItemRecipient` each. */
export const stepLocations: FlowStep = {
  id: "3",
  name: "Locations upload",
  creates: ["QuoteLineItemRecipient"],
  tag: "standard",
  ...LOGICAL.locations,
  params: [FIELD.sites, FIELD.sitesSource],
  effects: [{ op: "create", object: "QuoteLineItemRecipient", when: "always — one per location row" }],
  requires: ["quoteId"],
  provides: ["recipientIds"],

  // No fixture means nothing to load. Locations are OPTIONAL in the flow — products can be added
  // with no location at all — so this is a legitimate skip, and the runner reports it as one rather
  // than passing a step that did nothing.
  applicable: (f) => (scenarioOf(f).sites?.length ?? 0) > 0,

  async run(f) {
    const s = scenarioOf(f);
    const out = await createRecipients(f.session, {
      quoteId: required(f, "quoteId"),
      rows: s.sites!,
      ...(s.sitesSource ? { source: s.sitesSource } : {}),
    });
    f.produced["recipientIds"] = out.ids;
    f.log?.(`${out.ids.length} × QuoteLineItemRecipient (${out.recipientType}): ${out.names.join(", ")}`);
  },

  async verify(f) {
    return verifyRecipients(f.session, required(f, "quoteId"), scenarioOf(f).sites ?? []);
  },
};

/** Step 5 — the product on the quote, one line per selected location. */
export const stepProducts: FlowStep = {
  id: "5",
  name: "Products on the quote",
  creates: ["QuoteLineItem"],
  tag: "standard",
  ...LOGICAL.products,
  params: [FIELD.products],
  effects: [
    { op: "create", object: "QuoteLineItem", when: "always — one per product, per location when there are locations" },
    { op: "update", object: "Quote", when: "always — the pricing run writes totals onto the quote" },
    { op: "update", object: "QuoteLineItem", when: "always — the pricing run writes prices onto the lines" },
  ],
  requires: ["quoteId"],
  provides: ["lineIds"],

  // No product chosen means nothing to place. Reported as a skip rather than passing empty, because
  // a pricing step with no line proves nothing about pricing.
  applicable: (f) => (scenarioOf(f).products?.length ?? 0) > 0,

  async run(f) {
    const s = scenarioOf(f);
    const recipientIds = f.produced["recipientIds"];
    const out = await placeProducts(f.session, {
      quoteId: required(f, "quoteId"),
      products: s.products!,
      // The run's own date. Needed by the ORDER, not by the quote — see `PlaceProductsInput`.
      serviceDate: isoDate(f.now),
      // Locations are optional in the flow. When step 3 ran, every product goes on EVERY location —
      // which is what the UI does and why this is N lines, not one.
      ...(Array.isArray(recipientIds) && recipientIds.length
        ? { recipientIds: recipientIds as string[] }
        : {}),
    });
    f.produced["lineIds"] = out.ids;
    f.log?.(
      `${out.ids.length} × QuoteLineItem: ` +
        Object.entries(out.perProduct).map(([code, n]) => `${code} × ${n}`).join(", "),
    );

    // Then PRICE. An insert leaves the negotiated prices empty and *Reprice All* is what fills them;
    // `priceQuote` now does what that button does. No procedure name is needed — the platform resolves
    // it from the transaction — so there is no "not configured" path left to skip through.
    //
    // A pricing failure is a FINDING, not a crash. The lines exist either way, and the difference
    // between "priced wrongly" and "the pricing call would not run" is exactly what a report has to
    // say, so the org's own reason is captured and surfaced as a check by `verify`.
    try {
      await priceQuote(f.session, { quoteId: required(f, "quoteId") });
      f.produced["pricingRan"] = true;
      f.log?.("priced via PlaceSalesTransaction (graph updateQuote · pricing Force)");
    } catch (e) {
      f.produced["pricingError"] = (e as Error).message;
      f.log?.(`pricing FAILED: ${(e as Error).message}`);
    }
  },

  async verify(f) {
    const s = scenarioOf(f);
    const recipientIds = f.produced["recipientIds"];
    const pricingError = f.produced["pricingError"];
    const checks = pricingError
      ? [
          {
            step: "5",
            what: "pricing call ran",
            status: "FAIL" as const,
            expected: "a pricing run",
            actual: String(pricingError),
          },
        ]
      : [];
    return [...checks, ...(await verifyProducts(f.session, required(f, "quoteId"), {
      quoteId: required(f, "quoteId"),
      products: s.products!,
      // This door INSERTS its lines (`placeProducts`: one `QuoteLineItem` per product per recipient), so
      // a bundle is one line here — its components arrive only through the Configure panel, which is the
      // UI step's mechanism. Stated rather than defaulted, so the arithmetic names its door.
      placedVia: "insert",
      // For the REPORT only: a bare number is not a price on an org selling through two books, so the
      // check rows state the code beside the figure. From the CONTEXT, which resolved it for the records —
      // reading it a second way here is how one report comes to state two currencies.
      ...(f.ctx.currency ? { currency: f.ctx.currency } : {}),
      ...(Array.isArray(recipientIds) && recipientIds.length
        ? { recipientIds: recipientIds as string[] }
        : {}),
    }))];
  },
};

/**
 * Step 7 — sync the quote to its Opportunity.
 *
 * One field (`Opportunity.SyncedQuoteId`); the platform copies the lines. The UI's own button is two
 * clicks and calls a Lightning-internal controller — see `sync.ts` for the trace and why the field is
 * the better interface.
 *
 * It does NOT require prices. A sync of an unpriced quote is a real sync of a zero-value quote, and
 * the verification compares the two sides rather than expecting an amount, so it stays honest either
 * way. That is what makes this step buildable while pricing is still open — unlike the margin and
 * approval steps, which compute from net prices and would measure nothing.
 */
export const stepSync: FlowStep = {
  id: "7",
  name: "Sync to Opportunity",
  creates: [],
  tag: "standard",
  ...LOGICAL.sync,
  params: [],
  effects: [
    { op: "update", object: "Opportunity", when: "always — its synced quote is set" },
    { op: "create", object: "OpportunityLineItem", when: "by the platform, as a result of the sync" },
  ],
  requires: ["quoteId", "opportunityId"],
  provides: ["syncedQuote"],

  async run(f) {
    const quoteId = required<string>(f, "quoteId");
    const opportunityId = required<string>(f, "opportunityId");
    await syncQuote(f.session, { quoteId, opportunityId });
    f.produced["syncedQuote"] = true;
    f.log?.(`Opportunity.SyncedQuoteId → ${quoteId} (the platform copies the lines)`);
  },

  async verify(f) {
    // The expected count comes from what step 5 actually placed, not from the scenario's intent: if
    // fewer lines landed than were asked for, this step must compare against reality or it would
    // report a sync mismatch for a problem that happened earlier.
    const lineIds = f.produced["lineIds"];
    const quoteLineCount = Array.isArray(lineIds) ? lineIds.length : 0;
    return verifySync(
      f.session,
      { quoteId: required(f, "quoteId"), opportunityId: required(f, "opportunityId") },
      quoteLineCount,
    );
  },
};

/**
 * Step 11 — the Order, created from the priced Quote.
 *
 * One standard action. It REFUSES an unpriced quote (measured), so this step depends on step 5 having
 * priced rather than merely placed lines — which is why it requires `lineIds` and not just a quote.
 *
 * `adopts` covers the half the action does not report: it hands back the Order id (recorded straight
 * into the ledger) but says nothing about the `OrderItem` rows the platform creates alongside. Those
 * are adopted by querying `OrderId` while the order still exists, so cleanup removes them by recorded
 * id like everything else.
 */
export const stepOrder: FlowStep = {
  id: "11",
  name: "Order from quote",
  creates: ["Order"],
  tag: "standard",
  ...LOGICAL.order,
  params: [],
  effects: [
    { op: "update", object: "Quote", when: "always — it is re-priced before ordering" },
    { op: "update", object: "QuoteLineItem", when: "always — the re-price writes prices onto the lines" },
    { op: "create", object: "Order", when: "always" },
    { op: "create", object: "OrderItem", when: "by the platform, with the Order" },
  ],
  requires: ["quoteId", "accountId", "opportunityId", "lineIds"],
  provides: ["orderId", "orderNumber"],

  // No lines means an unpriced, empty quote, which the action refuses. Reported as a skip rather than
  // as a failure about the wrong thing.
  applicable: (f) => Array.isArray(f.produced["lineIds"]) && f.produced["lineIds"].length > 0,

  adopts: [{ sobject: "OrderItem", foreignKey: "OrderId", parentKey: "orderId" }],

  async run(f) {
    // ── Re-price first, and the reason is measured ──
    //
    // Any update to a quote line AFTER pricing invalidates it, and the steps between 5 and 11 do exactly
    // that: `QuoteMarginService.calculate` writes cost and per-line margin back onto every line. So the
    // order action refuses with *"the prices aren't updated. Click Reprice All and try again."* — even
    // though step 5 priced successfully. Bisected: with steps 6–8 skipped the refusal does not occur.
    //
    // Re-pricing here is the UI's own remedy, in the place the UI would apply it. It is NOT a retry
    // wrapped around a flaky call: the pricing state is genuinely stale by this point, by design.
    await priceQuote(f.session, { quoteId: required(f, "quoteId") });
    f.log?.("re-priced before ordering (line updates since step 5 invalidate the pricing state)");

    const made = await createOrderFromQuote(f.session, required(f, "quoteId"));
    f.produced["orderId"] = made.orderId;
    f.produced["orderNumber"] = made.orderNumber;
    f.log?.(`Order ${made.orderId} "${made.orderNumber}" (createOrderFromQuote)`);
  },

  async verify(f) {
    const lineIds = f.produced["lineIds"];
    return verifyOrder(
      f.session,
      {
        orderId: required(f, "orderId"),
        quoteId: required(f, "quoteId"),
        accountId: required(f, "accountId"),
        opportunityId: required(f, "opportunityId"),
      },
      Array.isArray(lineIds) ? lineIds.length : 0,
    );
  },
};

/**
 * Step 12 — submit the Order for fulfillment.
 *
 * `submitSalesTransaction`, Synchronous, so the plan exists when the verification looks.
 *
 * The plan is recorded from the action's own response; the steps are adopted. Neither is optional
 * bookkeeping: `FulfillmentPlan.SourceIdentifier` is a **string**, so a plan does not cascade when its
 * Order is deleted and would outlive the run unrecorded.
 */
export const stepFulfillment: FlowStep = {
  id: "12",
  name: "Submit for fulfillment",
  creates: ["FulfillmentPlan"],
  tag: "standard",
  ...LOGICAL.fulfillment,
  params: [],
  effects: [
    { op: "update", object: "Order", when: "always — it is activated, which fulfillment requires" },
    { op: "create", object: "FulfillmentPlan", when: "by the platform, on submit" },
    { op: "create", object: "FulfillmentStep", when: "by the platform, with the plan" },
    { op: "create", object: "Asset", when: "by the platform, as the fulfillment this step started completes" },
    { op: "update", object: "Order", when: "after the run — put back to Draft so the chain can be deleted" },
  ],
  requires: ["orderId"],
  provides: ["fulfillmentPlanId"],

  adopts: [
    { sobject: "FulfillmentStep", foreignKey: "FulfillmentPlanId", parentKey: "fulfillmentPlanId" },
  ],

  // ── Without this, one fulfillment run leaves NINE records permanently in the org ──
  //
  // Submitting requires an Activated Order, and an activated Order makes its whole chain undeletable:
  // measured, `OrderItem`, `Order`, the `FulfillmentPlan` and even the **Account** all refused
  // ("unable to modify activated or superseded order" / "associated with the following active orders").
  // Reverting to Draft is accepted, and then every one of them deletes.
  //
  // It is a teardown rather than something cleanup infers, because only this step knows it changed the
  // status — and only it knows what the status was before.
  async teardown(f) {
    const orderId = f.produced["orderId"];
    if (typeof orderId !== "string" || !orderId) return;
    await revertOrderToDraft(f.session, orderId);
    f.log?.("order reverted to Draft so the chain can be deleted");
  },

  async run(f) {
    const out = await submitForFulfillment(f.session, required(f, "orderId"));
    f.produced["fulfillmentPlanId"] = out.fulfillmentPlanId;
    f.log?.(`FulfillmentPlan ${out.fulfillmentPlanId} · submitStatus ${out.submitStatus || "—"}`);
  },

  async verify(f) {
    return verifyFulfillment(f.session, {
      orderId: required(f, "orderId"),
      fulfillmentPlanId: required(f, "fulfillmentPlanId"),
    });
  },
};

/**
 * Step 13 — the Assets fulfillment produced. The only step that INVOKES nothing.
 *
 * `adopts` covers the assets: the platform creates them, they hang off the Account, and they are
 * deletable — so they belong in the trail like everything else. What CANNOT be cleaned up is the
 * `SalesTransactionFulfillReq` row, which is `deletable = false` on this platform; step 12 says so in
 * its own report rather than leaving it to be discovered.
 */
export const stepAssets: FlowStep = {
  id: "13",
  name: "Assets from fulfillment",
  creates: [],
  tag: "standard",
  ...LOGICAL.assets,
  params: [],
  // It waits and reads. The Assets it checks are caused by `order.submit`, and are declared there.
  effects: [],
  requires: ["orderId", "accountId", "fulfillmentPlanId"],
  provides: ["assetIds"],

  adopts: [{ sobject: "Asset", foreignKey: "AccountId", parentKey: "accountId" }],

  async run(f) {
    // Assetization lags the submit even with a synchronous intake, so wait for a TERMINAL status. The
    // status reached is stored for `verify` — a timeout must be reported as a timeout, not as a failure
    // to find assets.
    const request = await awaitAssetization(f.session, required(f, "orderId"));
    f.produced["fulfillRequest"] = request;
    f.log?.(
      request
        ? `assetization ${request.AssetizationStatus ?? "—"} (request ${request.Name ?? request.Id})`
        : "no fulfillment request row found for this order",
    );
  },

  async verify(f) {
    const request = (f.produced["fulfillRequest"] ?? null) as Parameters<typeof verifyAssets>[2];
    const out = await verifyAssets(
      f.session,
      { orderId: required(f, "orderId"), accountId: required(f, "accountId") },
      request,
    );
    f.produced["assetIds"] = out.assetIds;
    return out.checks;
  },
};

/**
 * The standard path in document order. An engagement splices its custom steps into a copy of this
 * list; nothing here knows they exist.
 */
export const STANDARD_STEPS: readonly FlowStep[] = [
  stepAccountOpportunity,
  stepQuote,
  stepLocations,
  stepProducts,
  stepSync,
  stepOrder,
  stepFulfillment,
  stepAssets,
];
