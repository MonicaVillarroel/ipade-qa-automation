// ══════════════════════════════════════════════════════════
// ── Step 5: products on the quote ──────────────────────────
// ══════════════════════════════════════════════════════════
//
// "Standard platform", so Zone A. What it does was learned by READING A LINE THE UI CREATED on the
// build author's own quote — not from the object model, and not from the reference document.
//
// ── One product with N locations selected is N LINES, not one ──
//
// Measured against a real quote built through the UI: three recipients produced three
// `QuoteLineItem` rows — the same product and the same price on each, differing only in
// `QuoteLineItemRecipientId`. (The codes and site names are in the engagement's notes, not here: a
// product code is a fact about one org, and the leak gate caught exactly this comment quoting them.)
//
//     <code>  qty 1  <price>  <site A>   <selling model>
//     <code>  qty 1  <price>  <site B>   <selling model>
//     <code>  qty 1  <price>  <site C>   <selling model>
//
// So selecting N locations and adding ONE product yields N lines. An API test that inserts one line
// would be testing something the business never does. With no locations the product is still
// sellable, and then it is one line with no recipient.
//
// ── Four fields, and PRICES ARE NOT AMONG THEM ──
//
// `QuoteLineItem` requires exactly `QuoteId`, `Product2Id`, `PricebookEntryId`, `Quantity` (measured
// from `describe`). Everything else on that UI-created line was filled by the platform:
// `UnitPrice`/`ListPrice`/`Subtotal` from the price-book entry, `NetUnitPrice`/`TotalPrice` after
// adjustments, `ProductSellingModelId`, `PricingTerm`, `BillingFrequency`, `ProrationPolicyId`,
// `PeriodBoundary`, `StartDate`, and a `PriceWaterfallIdentifier` from the pricing engine.
//
// So this step SENDS FOUR FIELDS AND ASSERTS THE REST — but "the rest" splits in two, and the split
// was learned by tracing the UI rather than by reading the object model:
//
//   on insert, the platform fills   `ListPrice`, `ProductSellingModelId` — from the price-book entry
//   only a PRICING CALL fills       `UnitPrice`, `NetUnitPrice`, `TotalPrice`
//
// The line grid's "Instant Pricing ● Active" badge does NOT mean insert prices. It means the grid
// calls a pricing service for you; an API insert has no grid. That is the whole of the pricing
// problem, and it is described where it is solved — see the pricing section below.
//
// ── What to place is a SEPARATE decision, and it has its own module ──
//
// `selectProducts` (select-products.ts) chooses by role from a capture and takes the revenue kind as
// a stated input. It is separate because it was NOT separate: as four lines inside the run script it
// chose a One-Time product, which zeroes MRR and makes every margin assertion downstream vacuous.

import type { ChainCheck } from "./quote-chain";
import type { WriteSession } from "./write";

// ══════════════════════════════════════════════════════════
// ── Pricing — SOLVED, and only one route actually writes ───
// ══════════════════════════════════════════════════════════
//
// An API insert resolves `ListPrice` and the selling model from the price-book entry, and leaves
// `UnitPrice`, `NetUnitPrice`, `NetTotalPrice` and `TotalPrice` empty. The grid's "Instant Pricing"
// badge is not a trigger on insert — it is the grid calling a pricing service for you. So pricing is
// a separate call, and finding one that WRITES took measuring two routes to their ends.
//
// ── Route A — buildContext + runSalesforcePricing: prices, cannot persist ──
//
// It works further than it looks. `buildContext` (a documented standard action) returns a context,
// and `runSalesforcePricing` inside it answers `isSuccess = true` with an `executionId` — the prices
// ARE computed. But `persistContext` then fails, and the reason is structural rather than a
// permission to grant: on `QuoteLineItem`, `NetUnitPrice`, `NetTotalPrice`, `TotalPrice`, `Subtotal`
// and `ListPrice` are all **`updateable = false`** (read from `describe`). No profile can write them,
// so no context mapping can persist them. Route A can price in memory and never land it.
//
// Two further traps on that route, both measured, both silent:
//   · the context id from `buildContext` is **REQUEST-scoped** — a second HTTP call gets
//     `NO_CONTEXT_RUNTIME_FOUND`. The whole lifecycle must be ONE transaction.
//   · without `skipDiscovery` the platform resolves a default discovery procedure BY LABEL and
//     fails on a name that exists as a DeveloperName.
//
// ── Route B — `RevSalesTrxn.PlaceSalesTransactionExecutor`: what the grid itself does ──
//
// This is the mechanism behind *Reprice All*, and it is a **documented public Apex API**, not a back
// door: `RevSalesTrxn` is a published namespace. Because those price fields are not writable by any
// profile, a privileged platform path is the only thing that can set them — which is exactly what
// this is. It priced our API-created lines identically to the button.
//
// The shape mirrors the captured UI payload one for one: graph id `updateQuote`, a Quote **PATCH**,
// `pricingPreference = Force`, `configurationExecution = Skip`.
//
// It is invoked as anonymous Apex because there is no action or REST twin — and note this is not the
// thing `apex.ts` warns against. That warning is about reaching past a published interface; here the
// Apex class IS the published interface, and it creates nothing, so the ledger still sees everything.
//
// **The one non-obvious detail, and it cost two attempts:** for a `PATCH` the record id goes in the
// `RecordResource` CONSTRUCTOR, not into `fieldValues`. Putting it in `fieldValues` returns
// `INVALID_API_INPUT: id is required for record with method PATCH/DELETE` — an error that reads like
// the id is missing when it is merely in the wrong place.

import { soqlIn } from "@rlm/infra";
import { apexString } from "./apex";

/**
 * The one selling-model type that carries an extra ordering requirement, and the boundary it needs.
 * Both are standard platform values; the requirement is quoted at the call site.
 */
const EVERGREEN = "Evergreen";
const ANNIVERSARY = "Anniversary";

export interface PriceQuoteInput {
  quoteId: string;
}

/**
 * Price a quote the way the line grid does.
 *
 * Changes records but creates none, so it does not touch the ledger — it fills fields on lines the
 * ledger already knows about. Still behind the write gate like everything else here.
 *
 * No pricing-procedure name is needed: the platform resolves the procedure from the transaction
 * itself. That is one less client fact for an engagement to declare, and one less thing to get wrong.
 */
export async function priceQuote(session: WriteSession, input: PriceQuoteInput): Promise<void> {
  await session.executeApex(
    "step 5 — price the quote through PlaceSalesTransaction (the grid's own mechanism)",
    [
      // `qid` rather than `quote`: Apex is case-insensitive, so a variable named `quote` shadows the
      // `Quote` type and `Quote.getSobjectType()` stops compiling. Measured the hard way.
      `String qid = ${apexString(input.quoteId)};`,
      `RevSalesTrxn.RecordResource rec =`,
      `  new RevSalesTrxn.RecordResource(Quote.getSobjectType(), 'PATCH', qid);`,
      `RevSalesTrxn.RecordWithReferenceRequest ref =`,
      `  new RevSalesTrxn.RecordWithReferenceRequest('refQuote', rec);`,
      `RevSalesTrxn.GraphRequest graph = new RevSalesTrxn.GraphRequest(`,
      `  'updateQuote', new List<RevSalesTrxn.RecordWithReferenceRequest>{ ref });`,
      `RevSalesTrxn.PlaceSalesTransactionResponse resp =`,
      `  RevSalesTrxn.PlaceSalesTransactionExecutor.execute(`,
      `    graph,`,
      `    RevSalesTrxn.PricingPreferenceEnum.Force,`,
      `    RevSalesTrxn.ConfigurationExecutionEnum.Skip,`,
      `    new RevSalesTrxn.ConfigurationOptionsInput(),`,
      `    null);`,
      // The response carries isSuccess and an errorResponse list. A failure there is NOT an Apex
      // exception, so without this throw the step would report success over an unpriced quote —
      // the same false-PASS shape this project keeps finding.
      `if (resp == null || resp.isSuccess != true) {`,
      `  throw new System.CalloutException('PlaceSalesTransaction failed: ' +`,
      `    (resp == null ? 'no response' : String.valueOf(resp.errorResponse)));`,
      `}`,
    ].join("\n"),
  );
}

/** A product to place, chosen by the caller from a capture — never a code pinned in the base. */
export interface ProductChoice {
  productId: string;
  pricebookEntryId: string;
  /** For messages only; the org is the authority on what this product is. */
  code: string;
  /**
   * The products NAME, read from the capture by `selectProducts`.
   *
   * For the REPORT, which a business audience reads: a row labelled with a bare SKU names nothing they
   * recognise. Both travel together on purpose — the code is what an etalon keys by and what a catalog
   * and a test agree on, the name is what a person reads. Optional, because a caller may hand-pick a
   * choice by Id, and inventing a name would be worse than printing the code.
   */
  name?: string;
  quantity?: number;
  /** Expected unit price from the capture, so a moved price is visible as a finding. */
  expectedUnitPrice?: number;
  /**
   * Manual line discount, as a percentage. Set at insert (`Discount` is createable) and the pricing
   * call computes the net from it.
   *
   * It exists so a scenario can drive the quote INTO a margin band. Cost is a percentage of LIST, so a
   * discount lowers net while cost stays put and the margin falls — which is the only lever available
   * for testing margin-tiered approval routing. Without it every quote prices at full margin and
   * auto-approves, leaving the routing and the REST approval permanently unexercised.
   */
  discountPercent?: number;
  /**
   * The selling model this choice was made ON, filled by `selectProducts`. Present so verification
   * can assert the line came back carrying THIS model — and specifically whether it is recurring.
   *
   * Why the identity is not enough: a check that a line has *some* selling model passes for a
   * One-Time product, and a One-Time line makes MRR zero, which makes every margin assertion
   * downstream vacuous. `recurring` is what those steps actually depend on, so it travels with the
   * choice instead of being re-derived at each of them.
   */
  sellingModel?: {
    id: string;
    name: string;
    /** The platform's `SellingModelType` — `OneTime` / `TermDefined` / `Evergreen`. */
    type: string;
    recurring: boolean;
  };
  /**
   * Required product attributes this choice carries a value for, resolved by `requiredAttributesFor`
   * (select-products.ts) from the SAME capture the product itself was chosen from — never hardcoded,
   * because an attribute's name and its allowed values are facts about one org.
   *
   * Absent or empty means either the product has no required attributes, or the capture's own answer
   * (`DefaultValue`, then a picklist value) resolved every one of them without a step needing to act.
   */
  attributes?: AttributeValue[];
  /**
   * Required attributes the capture could not answer — no `DefaultValue`, no usable picklist value,
   * and nothing supplied by the engagement's `attributeValues`. Carried alongside `attributes` rather
   * than silently dropped, so the UI step can REFUSE before adding a line the platform will only
   * accept in a `Warning` (incomplete) state — see `ValidationResult` on `QuoteLineItem`.
   */
  unresolvedAttributes?: string[];
  /**
   * How many `QuoteLineItem` rows adding this ONE product creates THROUGH THE CONFIGURE PANEL — itself
   * plus every required, default bundle component the panel adds alongside it.
   *
   * Measured live on the UI door: a `Type: "Bundle"` product with 4 components each
   * `IsDefaultComponent: true, IsComponentRequired: true` — adding it once creates 5 lines, not 1. A
   * plain product has no such row in the capture's `components` table and this is 1, which is why
   * every EXISTING scenario's line-count check never needed this: nothing it exercised was a bundle.
   *
   * A fact about ONE door. An API insert of the same product (`placeProducts`) creates exactly one row
   * and nothing adds the components — pricing then runs with `configurationExecution = Skip`. So this
   * is counted only where the lines were placed by the configurator: `verifyProducts` reads it behind
   * `placedVia: "configure"`, and the UI step's own wait-for-lines does the same. Absent (not merely 1)
   * is what a caller who never resolved this should read as "assume 1" — see `verifyProducts`.
   */
  expectedLineCount?: number;
}

/**
 * One required attribute, resolved to a value it can be set to — or a statement of where that value
 * came from, for a reader deciding whether to trust it.
 */
export interface AttributeValue {
  /** `AttributeDefinition.Code` — an org fact, read from the capture, never a literal in `base/`. */
  code: string;
  /** What the Configure panel labels this attribute — `AttributeNameOverride`, or the definition's own. */
  label: string;
  /**
   * What the ORG STORES — `AttributePicklistValue.Value`.
   *
   * This is what the API door would write and what an assertion compares against, because it is what
   * ends up on the record. Never hand this to a UI control.
   */
  stored: string;
  /**
   * What the PANEL SHOWS — `AttributePicklistValue.DisplayValue`.
   *
   * This is what the UI door selects by, because a picklist control is driven by the text it renders.
   *
   * ── Why this is two fields and not one, which was the whole defect ──
   *
   * Salesforce keeps these apart on purpose and they differ often: measured on one org, **48 of 135**
   * picklist values (36%) store one string and display another — `"2000Mbps"` → `"2000 Mbps"`,
   * `"100000"` → `"100 GB"`, `"PERC"` → `"Passivated Emitter and Rear Cell"`. The machine value goes
   * on the record; the human label goes on the screen.
   *
   * A single `value` field could therefore only ever be right for one door. It held the STORED form on
   * the `DefaultValue` path and the SHOWN form on both picklist paths, so which form a step received
   * depended on which branch had answered — and the UI step then searched the dropdown for a string
   * that was never in it. That is not a bug in one branch; it is a type that failed to model what the
   * platform models.
   *
   * For an attribute with no picklist (Text, Number, Date, Currency, Percent, Checkbox) there is
   * nothing to translate through and both fields carry the same string.
   *
   * The last example is also why no string rule can substitute for the join: a normaliser can insert a
   * space before `Mbps`, and nothing can derive `Passivated Emitter and Rear Cell` from `PERC`. The
   * answer is stored in the org, not derivable from the input — hard rule #2.
   */
  shown: string;
  /**
   * Where the value came from, so a report can say why this value was chosen rather than merely that
   * one was:
   *   `default`         — the product's own `DefaultValue`, resolved through the picklist to both forms
   *   `picklist-default` — the attribute's picklist carries a value flagged `IsDefault`
   *   `picklist-first`   — no default anywhere; the first ACTIVE picklist value, chosen deterministically
   *                        and ARBITRARILY (same doctrine as the Opportunity step's Forecast Category)
   *   `provided`         — the engagement supplied it via `scenario.attributeValues`, because neither
   *                        the capture nor the org named one
   */
  source: "default" | "picklist-default" | "picklist-first" | "provided";
}

export interface PlaceProductsInput {
  quoteId: string;
  products: readonly ProductChoice[];
  /**
   * Service start date (`YYYY-MM-DD`), written to both `ServiceDate` and `StartDate` on every line.
   *
   * **The quote does not need it; the ORDER does.** Both fields are nillable on `QuoteLineItem`, so a
   * line inserts happily without them — and then `createOrderFromQuote` answers
   * `REQUIRED_FIELD_MISSING: [ServiceDate]`, a failure that surfaces six steps later and names a field
   * nobody set. Measured on this org; setting it at insert is where it belongs.
   */
  serviceDate?: string;
  /**
   * Recipient ids to apply each product to — one line per recipient, which is what the UI does.
   * Empty means one line with no recipient, which the flow also supports.
   */
  recipientIds?: readonly string[];
  /**
   * The quotes currency, for the REPORT only — never for the insert, which takes it from the quote.
   *
   * A bare number in a check row is not a price on an org selling through two books: the same product can
   * be priced differently in each, so the figure without its code is ambiguous by exactly the amount that
   * matters. Absent → the number is stated bare, which is honest rather than decorated with a currency
   * nobody read.
   */
  currency?: string;
}

export interface PlacedLines {
  ids: string[];
  /** Lines per product code, for the report. */
  perProduct: Record<string, number>;
}

/**
 * What `verifyProducts` compares the quote against — the placed set, plus HOW it was placed.
 *
 * `placedVia` decides one number: the lines a bundle is expected to hold. The Configure panel adds a
 * bundle's required, default components as further lines; an API insert adds none. Stated by the caller
 * — the step knows which door it is — never inferred here from the shape of the lines, because the lines
 * are what is being checked. Absent reads as `"insert"`: the API step's mechanism, and the arithmetic
 * every existing scenario was measured against.
 */
export interface VerifyProductsInput extends PlaceProductsInput {
  placedVia?: "insert" | "configure";
}

export async function placeProducts(
  session: WriteSession,
  input: PlaceProductsInput,
): Promise<PlacedLines> {
  const { quoteId, products } = input;
  if (!products.length) {
    throw new Error("no product chosen — a pricing step with nothing on the quote is not a test");
  }
  // No recipients is a legitimate shape, so the loop runs once with `undefined` rather than zero
  // times. `[undefined]` is deliberate: the alternative is a branch that duplicates the create.
  const recipients: Array<string | undefined> = input.recipientIds?.length
    ? [...input.recipientIds]
    : [undefined];

  const ids: string[] = [];
  const perProduct: Record<string, number> = {};

  for (const p of products) {
    for (const recipientId of recipients) {
      const id = await session.create(
        "QuoteLineItem",
        {
          QuoteId: quoteId,
          Product2Id: p.productId,
          PricebookEntryId: p.pricebookEntryId,
          Quantity: p.quantity ?? 1,
          ...(input.serviceDate
            ? { ServiceDate: input.serviceDate, StartDate: input.serviceDate }
            : {}),
          // ── The platform's own requirement, quoted from its own refusal ──
          //
          // `createOrderFromQuote` answers *"Evergreen order products must have an Anniversary period
          // boundary."* — six steps after the line is inserted, naming a field the quote never asked
          // for. It is not an org fact and not a guess: the rule is the platform's, `Anniversary` is a
          // standard picklist value (confirmed in `describe`), and the condition is read from the
          // selling model this choice was made on rather than applied blindly.
          ...(p.sellingModel?.type === EVERGREEN ? { PeriodBoundary: ANNIVERSARY } : {}),
          ...(p.discountPercent != null ? { Discount: p.discountPercent } : {}),
          ...(recipientId ? { QuoteLineItemRecipientId: recipientId } : {}),
        },
        { Name: `${p.code}${recipientId ? ` @ ${recipientId}` : ""}` },
      );
      ids.push(id);
      perProduct[p.code] = (perProduct[p.code] ?? 0) + 1;
    }
  }
  return { ids, perProduct };
}

interface LineRow {
  Id: string;
  Product2Id: string | null;
  Quantity: number | null;
  UnitPrice: number | null;
  ListPrice: number | null;
  TotalPrice: number | null;
  NetUnitPrice: number | null;
  ProductSellingModelId: string | null;
  QuoteLineItemRecipientId: string | null;
}

/**
 * Verify what instant pricing produced. Asked of the QUOTE, not of our own creates: a line attached
 * to the wrong quote is invisible to a count of our successful inserts.
 *
 * The prices are the substance here. A line that exists with `UnitPrice` null means the product went
 * on the quote and nothing priced it — which is exactly the state the *Calculate Price* button was
 * supposed to fix and the state instant pricing is supposed to make impossible.
 */
export async function verifyProducts(
  session: WriteSession,
  quoteId: string,
  input: VerifyProductsInput,
): Promise<ChainCheck[]> {
  const checks: ChainCheck[] = [];
  // ── The row labels name the PRODUCT, and the values are PRICES rather than counts ──
  //
  // Read off a real report: the step-5 rows said `"<SKU>" unit price set | 1 priced line(s) | 1`. Three
  // things wrong for the audience that reads this — the product is a code, the assertion is phrased as an
  // internal count, and the one number a business reader came for (what it costs) is nowhere in the row.
  // The comparisons below are unchanged; what they SAY is not.
  const ccy = input.currency;
  /** A price as a business reader reads one. Bare when the currency is unknown — never a guessed symbol. */
  // Two decimals, the same way the report own money() states a price: `7.7` reads as an unfinished number
  // where `7.70` reads as money, and the two halves of one report must not disagree about that.
  const price = (v: number | null | undefined): string =>
    v == null ? "—" : ccy ? `${v.toFixed(2)} ${ccy}` : v.toFixed(2);
  /** What to call this product: its name when the capture had one, else the code it is keyed by. */
  const label = (p: ProductChoice): string => p.name ?? p.code;
  const lines = await session.queryChildren<LineRow>(
    "QuoteLineItem",
    [
      "Id",
      "Product2Id",
      "Quantity",
      "UnitPrice",
      "ListPrice",
      "TotalPrice",
      "NetUnitPrice",
      "ProductSellingModelId",
      "QuoteLineItemRecipientId",
    ],
    "QuoteId",
    quoteId,
  );

  // ══════════════════════════════════════════════════════════
  // ── Does the PLATFORM consider these lines complete? ──────
  // ══════════════════════════════════════════════════════════
  //
  // The one check that cannot be fooled by a control we failed to find. A product with a required
  // attribute left unset does not fail on insert — it lands with `ValidationResult` flagged and every
  // price, total and count check still passes, which is the exact state the attribute mechanism exists
  // to prevent and the exact state nothing here previously measured. So the platform is asked directly,
  // and the answer is asked of the QUOTE's lines rather than of what we believe we set: a UI run that
  // typed into the wrong control and a run that typed nothing are indistinguishable from this side, and
  // both must fail.
  //
  // ── Its own query, and PROVEN-or-INERT rather than a field bolted onto the one above ──
  //
  // Adding `ValidationResult` to the main projection would make an org that does not expose it fail the
  // WHOLE read, taking every price check down with it. So it is read separately and a failure to read is
  // reported as INFO naming itself — never silently absent, because "no Warning found" and "never asked"
  // must not both render as a green row.
  //
  // Measured: `"Warning"` on a line whose product needed Storage and Color and got neither. The full
  // value set is NOT measured, so anything non-empty other than `Success` fails and the row prints what
  // it actually saw — an unexpected value must surface rather than pass for lack of a matching branch.
  let validation: Array<{ Id: string; ValidationResult: string | null }> | null = null;
  let validationRefusal = "";
  try {
    validation = await session.queryChildren<{ Id: string; ValidationResult: string | null }>(
      "QuoteLineItem",
      ["Id", "ValidationResult"],
      "QuoteId",
      quoteId,
    );
  } catch (e) {
    validationRefusal = (e as Error).message.slice(0, 120);
  }
  if (!validation) {
    checks.push({
      step: "5",
      what: "Lines the platform considers complete",
      status: "INFO",
      expected: "no line flagged by ValidationResult",
      actual: `NOT CHECKED — QuoteLineItem.ValidationResult could not be read here: ${validationRefusal}`,
    });
  } else {
    const flagged = validation.filter((v) => {
      const r = (v.ValidationResult ?? "").trim();
      return r !== "" && r !== "Success";
    });
    const seen = [...new Set(flagged.map((v) => (v.ValidationResult ?? "").trim()))];
    checks.push({
      step: "5",
      what: "Lines the platform considers complete",
      status: flagged.length ? "FAIL" : "PASS",
      expected: `no line flagged by ValidationResult (${validation.length} line(s) read)`,
      actual: flagged.length
        ? `${flagged.length} of ${validation.length} flagged ${seen.map((s) => `"${s}"`).join(", ")} — a required ` +
          `attribute is unset, or the configuration is otherwise incomplete`
        : `none of ${validation.length}`,
    });
  }

  const recipientCount = input.recipientIds?.length ?? 0;
  const sites = Math.max(1, recipientCount);
  // Per product ONLY when the Configure panel placed the lines — it adds a bundle's required, default
  // components alongside the bundle, and those are lines the platform added, not a second product this
  // run chose. An API insert adds none of them, so on that door a bundle is one line like anything else;
  // counting its components there would fail every bundle for lines nobody created. The door states
  // which it is (`placedVia`), and the row SAYS which arithmetic it used, so a bundle passing with one
  // line on the API door reads as what it is rather than as a component count nobody checked.
  const configured = input.placedVia === "configure";
  const perProduct = configured
    ? input.products.reduce((sum, p) => sum + (p.expectedLineCount ?? 1), 0)
    : input.products.length;
  const expected = perProduct * sites;
  const bundles = input.products.filter((p) => (p.expectedLineCount ?? 1) > 1).length;
  const bundleNote = configured
    ? perProduct !== input.products.length
      ? ` — ${perProduct} line(s) once bundle components are counted`
      : ""
    : bundles
      ? ` — ${bundles} bundle(s); an API insert adds no components`
      : "";
  checks.push({
    step: "5",
    // ── ONE stable name, with the arithmetic in `expected` where a reader compares it ──
    //
    // The name used to carry the sum — `lines on the quote (1 product × 1 location)` — so the SAME
    // assertion arrived under a different name on every run, which makes it impossible to follow across
    // two reports. The sum belongs beside `actual`, which is what it is being compared with.
    what: "Lines on the quote",
    status: lines.length === expected ? "PASS" : "FAIL",
    expected: `${expected} (${input.products.length} product${input.products.length === 1 ? "" : "s"} × ${sites} location${sites === 1 ? "" : "s"}${bundleNote})`,
    actual: String(lines.length),
  });

  // One line per recipient, each to a DIFFERENT one — the UI's behaviour, and the thing a single
  // insert would silently get wrong.
  if (recipientCount) {
    const linked = new Set(lines.map((l) => l.QuoteLineItemRecipientId).filter(Boolean));
    checks.push({
      step: "5",
      what: "every location got its own line",
      status: linked.size === recipientCount ? "PASS" : "FAIL",
      expected: `${recipientCount} distinct recipients`,
      actual: `${linked.size}`,
    });
  }

  for (const p of input.products) {
    const mine = lines.filter((l) => l.Product2Id === p.productId);
    // ── A REQUESTED quantity is read back on every line ──
    //
    // `Quantity` was read and never compared, so a quantity lost on the way — the UI route dropped it, the
    // grid's spinbutton refused it — left the default 1 in place and every check still passed. Asserted only
    // when one was asked for: the default is the platform's, and a row about it on every report says nothing.
    if (p.quantity != null && mine.length) {
      const off = mine.filter((l) => l.Quantity !== p.quantity);
      checks.push({
        step: "5",
        what: `${label(p)} — quantity`,
        status: off.length ? "FAIL" : "PASS",
        expected: `${p.quantity}${mine.length > 1 ? ` on all ${mine.length} lines` : ""}`,
        actual: off.length ? [...new Set(mine.map((l) => String(l.Quantity ?? "—")))].join(" · ") : String(p.quantity),
      });
    }
    // `!= null` only — NOT `&& l.UnitPrice > 0`. Per this file's own header: `UnitPrice` is filled ONLY
    // by a pricing call, never defaulted on insert, so a null value already means "never priced" with
    // no help from a zero-check. The `> 0` used to also reject a LEGITIMATELY free product (measured:
    // "Self Installation Kit", catalog price USD 0) as if it were unpriced — a real line the pricing
    // call correctly computed at zero, reported as a failure. `unitPrices` two lines below already got
    // this right; only this count had the extra condition.
    const priced = mine.filter((l) => l.UnitPrice != null);

    // NOT "priced by instant pricing", which is what this check used to say. Tracing the UI
    // disproved that mechanism: the grid's Instant Pricing is the grid CALLING a pricing service,
    // not a trigger that fires on insert. A check naming a disproved cause sends the next reader to
    // investigate the wrong thing.
    // The prices actually ON the lines, distinct — one product across three sites is normally one price,
    // and the day it is not, saying so IS the finding.
    const unitPrices = [...new Set(mine.map((l) => l.UnitPrice).filter((v) => v != null))];
    const withNetLines = mine.filter((l) => l.NetUnitPrice != null);
    const netPrices = [...new Set(mine.map((l) => l.NetUnitPrice).filter((v) => v != null))];
    const unitOk = mine.length > 0 && priced.length === mine.length;
    const netOk = mine.length > 0 && withNetLines.length === mine.length;
    // ── ONE price row while unit and net AGREE, two when they do not ──
    //
    // They were always two rows — the unit price an insert resolves, the net price the pricing call
    // computes — and they fail for different reasons, which is why they were split in the first place.
    // But on a clean cart they are the SAME number, so a real report printed one figure twice under two
    // labels, and a reader takes the second for a duplicate. It is one.
    //
    // Folded on agreement, split on disagreement or on either failing: exactly the pattern the priced
    // comparator already uses, and it keeps the diagnosis available precisely when it is needed. A
    // discounted line has net below list, so the split is not a rare branch — it is what a discount
    // scenario produces on every run.
    const foldable =
      unitOk &&
      netOk &&
      unitPrices.length === 1 &&
      netPrices.length === 1 &&
      unitPrices[0] === netPrices[0];
    if (foldable) {
      checks.push({
        step: "5",
        what: `${label(p)} — price`,
        status: "PASS",
        // The operational gate stays in the EXPECTATION: an insert default is not a priced line, and a
        // run reaching an Order with unpriced lines is the failure this guards.
        expected: "set by the pricing call",
        actual: price(netPrices[0]),
      });
    } else {
      checks.push({
        step: "5",
        what: `${label(p)} — unit price`,
        status: unitOk ? "PASS" : "FAIL",
        expected: mine.length > 1 ? `a price on all ${mine.length} lines` : "a price on the line",
        // The PRICE, not the count of priced lines. On a partial failure the count is what explains it,
        // so the failing case keeps it — the row gets more informative when it fails, not less.
        actual:
          unitOk && unitPrices.length
            ? unitPrices.map(price).join(" · ")
            : `${priced.length} of ${mine.length} lines priced`,
      });
      checks.push({
        step: "5",
        what: `${label(p)} — net price`,
        status: netOk ? "PASS" : "FAIL",
        expected: "set by the pricing call",
        actual:
          netOk && netPrices.length
            ? netPrices.map(price).join(" · ")
            : `${withNetLines.length} of ${mine.length} lines priced`,
      });
    }

    // The capture said what this product costs; the quote should agree. This is the cross-layer
    // assertion the catalog side cannot make on its own — a `UnitPrice` of 0 in a capture is
    // indistinguishable from a placeholder a pricing rule overrides, and only a priced line tells
    // them apart.
    // Skipped when a discount was applied on purpose: the capture's price is the LIST price, and a
    // discounted line is supposed to differ from it. Asserting equality there would report the
    // scenario's own intent as a defect — so the discount gets its own check instead.
    // ── The price-book comparison does NOT live here, and that is a deliberate split ──
    //
    // Owner's call: comparing a price against the BOOK is a test of the CATALOG, and the catalog kind
    // already owns it (`compare --baseline`, the price-book-entry axis). A quote test asks a different
    // question — did the engine compute what it computed before — and its yardstick is the priced
    // etalon, in `rlm-run/etalon`.
    //
    // The reason this is not merely tidier: the book's figure is the right expectation for a CLEAN cart
    // only. With attributes, volume tiers or bundle adjustments, computed ≠ book is NORMAL, so a book
    // assertion inside a quote test becomes a generator of permanent false failures — which is how a
    // suite gets switched off. The etalon is invariant to pricing complexity, because both of its sides
    // went through the same rules.
    //
    // What remains here is the operational gate, and it is a different claim: a price was SET, and the
    // pricing call — not an insert default — set it. That is what must fail in place rather than let a
    // run reach the Order with unpriced lines. `expectedUnitPrice` is still carried, because the
    // SELECTION needs it and a report may show it as context.

    // A discount is only real if it MOVED the net price. `Discount` is a writable field, so it can sit
    // on a line while the pricing engine ignores it — and the whole point of setting it is the effect
    // on margin downstream. Checking the field's value would prove nothing.
    if (p.discountPercent != null && mine.length) {
      const line = mine[0]!;
      const net = line.NetUnitPrice;
      const list = line.ListPrice;
      checks.push({
        step: "5",
        what: `"${p.code}" ${p.discountPercent}% discount moved the net price below list`,
        status: net != null && list != null && net < list ? "PASS" : "FAIL",
        expected: `net < list (${list ?? "—"})`,
        actual: net == null ? "—" : String(net),
      });
    }

    // Two SEPARATE checks, because they fail for different reasons and the first version conflated
    // them: a line can carry its selling model (derived from the price-book entry on insert) while
    // having no net price (which needs the pricing call). One combined check reported both as broken
    // and hid which — a check must fail for one reason.
    //
    // And when the choice states WHICH model it was made on, the check is the strong one: the line
    // must carry THAT model. "A model is set" passes for a One-Time product, and a One-Time line
    // makes MRR zero — so the weak version let every margin assertion downstream pass vacuously.
    if (p.sellingModel) {
      const onChosen = mine.filter((l) => l.ProductSellingModelId === p.sellingModel!.id);
      const allOnChosen = mine.length > 0 && onChosen.length === mine.length;
      // The revenue-kind caveat rides on THIS row, because this row already names the model. A one-time
      // line makes MRR zero, so a reader has to know the run proved nothing about a margin band; on a
      // recurring line there is nothing to warn about, and printing a warning anyway is noise dressed as
      // rigour. It used to be a row of its own — the fact stays, the extra row does not.
      const oneTime = p.sellingModel.recurring
        ? ""
        : " — one-time, so MRR is 0 and this run measures no margin band";
      checks.push({
        step: "5",
        what: `${label(p)} — selling model`,
        status: allOnChosen ? "PASS" : "FAIL",
        expected: p.sellingModel.name,
        actual: allOnChosen
          ? `${p.sellingModel.name}${oneTime}`
          : `${onChosen.length} of ${mine.length} lines on ${p.sellingModel.name}`,
      });
      // The revenue-kind INFO row was HERE and is folded into the row above, which already names the
      // model. The fact a reader needs — that a one-time line makes MRR 0, so the run proved nothing
      // about a margin band — is the caveat on that row's `actual`. One fact, one row.
    } else {
      const withModel = mine.filter((l) => l.ProductSellingModelId != null);
      checks.push({
        step: "5",
        what: `${label(p)} — selling model derived on insert`,
        status: mine.length > 0 && withModel.length === mine.length ? "PASS" : "FAIL",
        // A bare pair of counts (`1` against `1`) reads as nothing. The expectation says what is being
        // claimed; the actual says how much of it held.
        expected: mine.length > 1 ? `a model on all ${mine.length} lines` : "a model on the line",
        actual: `${withModel.length} of ${mine.length}`,
      });
    }

    // The standalone net-price row was HERE. It is gone because the price row above already asserts it:
    // folded into one row while unit and net agree, split into an explicit `— net price` row when they do
    // not or when either fails. Keeping this one as well meant the same assertion appeared twice on a
    // clean cart and three times on a discounted one.
  }
  return checks;
}

/**
 * The chosen entries that no longer stand in the org as the CAPTURE recorded them — one reason each.
 *
 * ── Measured: a catalog reload replaced every price book entry, and the run read it as a pricing failure ──
 *
 * Products are chosen from a capture (DATA-LAYOUT §0 — the tool reads the org through it). The org's catalog
 * was reloaded after the capture: entries were deleted and re-created under new Ids. The run created an
 * Account, an Opportunity and a Quote, then the first line failed with "the price book entry is in a
 * different price book than the one assigned to the Quote" — true of an Id that no longer exists, and
 * pointing at pricing rather than at a stale capture. So the chosen entries are read LIVE before anything is
 * written: gone, inactive, re-pointed to another product or book, or re-priced. Any reason refuses the run,
 * and the remedy is the same one line — capture again.
 *
 * Read-only; one query. `pricebookId` is the book the run will put on the Quote.
 */
export async function staleChoices(
  read: (soql: string) => Promise<
    Array<{ Id: string; IsActive: boolean; Product2Id: string; Pricebook2Id: string; UnitPrice: number | null }>
  >,
  choices: readonly ProductChoice[],
  pricebookId: string,
): Promise<string[]> {
  if (!choices.length) return [];
  const ids = [...new Set(choices.map((c) => c.pricebookEntryId))];
  const rows = await read(
    // `soqlIn` — the one sanctioned way to put values into a statement here (rlm-infra/soql); it escapes.
    `SELECT Id, IsActive, Product2Id, Pricebook2Id, UnitPrice FROM PricebookEntry WHERE ${soqlIn("Id", ids)}`,
  );
  const byId = new Map(rows.map((r) => [r.Id, r]));
  const reasons: string[] = [];
  for (const c of choices) {
    const r = byId.get(c.pricebookEntryId);
    if (!r) reasons.push(`${c.code}: entry ${c.pricebookEntryId} no longer exists`);
    else if (!r.IsActive) reasons.push(`${c.code}: entry ${c.pricebookEntryId} is inactive now`);
    else if (r.Product2Id !== c.productId) reasons.push(`${c.code}: entry ${c.pricebookEntryId} now belongs to another product`);
    else if (r.Pricebook2Id !== pricebookId) reasons.push(`${c.code}: entry ${c.pricebookEntryId} is in another price book than the run's`);
    else if (c.expectedUnitPrice != null && r.UnitPrice !== c.expectedUnitPrice) {
      reasons.push(`${c.code}: entry ${c.pricebookEntryId} is priced ${r.UnitPrice} now, the capture recorded ${c.expectedUnitPrice}`);
    }
  }
  return reasons;
}
