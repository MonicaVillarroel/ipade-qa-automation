// ══════════════════════════════════════════════════════════
// ── Choosing WHAT to put on the quote ──────────────────────
// ══════════════════════════════════════════════════════════
//
// Selection by ROLE over captured rows (hard rule #2): never a pinned product code, because a code
// is a fact about one org and this has to run against any of them. The capture is the tool's
// knowledge of the org (DATA-LAYOUT §0), so this reads rows rather than querying again.
//
// ── Why this is a module and not four lines in a script ──
//
// It was four lines in a script, and they were WRONG in a way nothing could see. The rule was "first
// active price-book entry with a price above zero", which on the first org it met chose a **One-Time**
// product. Everything downstream then measured nothing:
//
//     One-Time line  →  MRR 0  →  blended margin 0%  →  every margin band "passes"
//
// The steps that assert margin and approval thresholds would have gone green against a quote whose
// recurring revenue was zero by construction. Measured on that org: **376 of 593** sellable entries
// are One-Time, so the old rule was not unlucky — it was more likely wrong than right, and it had no
// test because logic inside a script has nowhere to put one.
//
// So the revenue kind is now something the CALLER STATES and this module PROVES from the data.
// There is deliberately no default: the whole defect was a silent assumption about which kind of
// product a test was measuring.

import type { CatalogRows, Row } from "@rlm/contracts";
import type { AttributeValue, ProductChoice } from "./products";

/**
 * What kind of revenue the chosen product must produce.
 *
 * `recurring` is what any margin, MRR or approval-threshold assertion needs. `one-time` is a real
 * scenario too (hardware, activation fees), so it is expressible rather than merely excluded.
 * `any` exists for a smoke test that only cares that a line can be placed at all — and it says so
 * in the run header, so nobody reads such a run as a margin test.
 */
export type RevenueKind = "recurring" | "one-time" | "any";

/**
 * A selling model as the platform declares it. Standard object, standard picklist — the same
 * category of knowledge as the object names in the axis registry, not an org fact.
 *
 * `SellingModelType` is the platform's own answer: `OneTime`, `TermDefined`, `Evergreen`.
 */
interface SellingModel {
  id: string;
  name: string;
  type: string;
  termUnit: string | null;
  active: boolean;
}

/** The platform's One-Time type. Everything recurring is defined against this, not listed. */
const ONE_TIME = "OneTime";

/**
 * Is this selling model recurring?
 *
 * **Two independent signals, and both must agree** — the same shape as the write gate, for the same
 * reason: either one alone can be true while the thing it stands for is false.
 *
 *   1. the platform's declared type is not `OneTime`
 *   2. there is a pricing term UNIT — the cadence MRR is actually computed from
 *
 * Testing only (1) trusts an enum this code does not own: a type added in a future release would be
 * classified as recurring by default. Testing only (2) trusts data that a misconfigured One-Time
 * model could carry. When they disagree the model is simply not selected, which is the conservative
 * answer for a test that needs revenue to be recurring *by construction* rather than probably.
 */
function isRecurring(m: SellingModel): boolean {
  return m.type !== ONE_TIME && m.termUnit !== null && m.termUnit !== "";
}

function matches(kind: RevenueKind, m: SellingModel): boolean {
  if (kind === "any") return true;
  return kind === "recurring" ? isRecurring(m) : !isRecurring(m);
}

export interface SelectProductsInput {
  /** Only entries in the price book THIS run resolved — a price in another book is not our price. */
  pricebookId: string;
  /** Stated, never defaulted. The silent assumption here is the defect this module exists to stop. */
  revenueKind: RevenueKind;
  /** How many distinct products to choose. Default 1 — one line per site is already N lines. */
  count?: number;
  /**
   * Which currency's entries to choose from. Pinned by the caller wins.
   *
   * It exists because a price book here carries entries in MORE THAN ONE currency for the same
   * product — measured on the org this was built on: 207 distinct products priced in USD and 193 in CAD, and 324 of
   * 649 product+book combos carry two ACTIVE entries. A quote has ONE currency, so mixing them makes
   * the platform refuse the line: *"The price book entry currency code is different than the one
   * assigned to the Quote"*. Found by the first 10-product sweep ever run.
   *
   * Absent → the currency with the most distinct sellable products in this book, stated in `because`.
   * That is deterministic and data-driven rather than lucky, but it is still the TOOL choosing: the
   * truly correct source is the org's own default currency, which belongs on `TransactionContext`
   * beside the price book it already reads. Named here so it is not rediscovered.
   */
  currency?: string;
  /**
   * Only choose products that are CATALOGUED — offered by some catalog.
   *
   * This one applies to BOTH doors, and the split from `requireUniqueName` is the whole point. Being in a
   * catalog is a business fact: it is what decides whether anyone can sell the product at all. Measured on this
   * org, **9 products have an active price-book entry and no category** — the API can put them on a quote and
   * no salesperson can reach them. Testing those through the API proves the platform prices what we insert; it
   * does not prove anything a seller could do.
   *
   * The ruling that the API must observe the SAME logic as the UI is about exactly this half: one pool, one
   * definition of sellable, so a scenario means the same thing whichever door runs it.
   */
  requireCatalogued?: boolean;
  /**
   * Additionally require a name UNIQUE among catalogued products — a UI limitation, not a business rule.
   *
   * ── Two requirements, both measured on a real org rather than reasoned about ──
   *
   * A UI run adds a product through the catalog browser, which can be searched **only by NAME** — a search
   * for a `ProductCode` returns nothing at all, measured both ways. So a product is UI-addressable only if:
   *
   *   1. it is **catalogued** (`categoryProducts` carries it). Measured: 9 products on this org have an
   *      active price-book entry and no category, so the API can add them and no catalog can offer them.
   *   2. its **name is unique** among catalogued products. Measured: **65 names are shared by two or more**,
   *      and one of those pairs cost a run — two active products called *"DaaS Poly - VVX 250 Desk Phone,
   *      w/ PSU, ext. warranty"*, one priced 5.4 and one priced 0. The selection chose the priced one; the
   *      catalog offered both under one name; the run added the free twin and every count-based check still
   *      passed, because there were three lines on three locations. Only the per-product check caught it.
   *
   * ── Why this belongs in SELECTION rather than in the UI step ──
   *
   * The ruling is that the API observes the SAME logic as the UI — both doors follow one. A product
   * only one door can reach makes the two runs incomparable, which is the single property
   * `method: "UI" | "API"` exists to protect. So the constraint narrows the POOL both doors draw from, and a
   * name a person cannot disambiguate is not a product this tool will silently guess at.
   *
   * ── Why this one is NOT applied to the API door ──
   *
   * The API addresses a product by Id, so a shared name costs it nothing. Excluding those products from an API
   * run would narrow its coverage for a reason that does not apply to it — and the gap between the two pools is
   * then stated in `because` rather than hidden by pretending both doors have the same limitation.
   *
   * It is a filter by RULE over captured data, never a pinned code — hard rule #2 still holds.
   */
  requireUniqueName?: boolean;
  /**
   * The product must carry a RECURRING cost in the cost book — `Cost > 0`.
   *
   * Without it a margin can be measured over a line whose cost is zero, and a margin over zero cost is
   * 100% however the quote is priced. Measured on the first org to carry cost data: only a minority of
   * active products are costed at all, and a minority of THOSE carry a recurring cost — so an
   * unfiltered recurring selection lands on an uncosted product most of the time, and every margin
   * assertion downstream then passes while measuring nothing. Exactly the shape the revenue-kind filter
   * above was written for, one layer further in.
   */
  requireCostedRecurring?: boolean;
  /**
   * The product must carry NO one-time cost — needs `oneTimeCostField` to be answerable.
   *
   * Separate from `requireCostedRecurring` because they are orthogonal facts and compose: "has a
   * recurring cost" and "carries no upfront cost" are asked together only by a caller that solves
   * backwards from a recurring margin, and that caller needs the second so its arithmetic is not
   * competing with an amortised upfront figure it cannot see. Everything else wants only the first.
   */
  requireNoOneTimeCost?: boolean;
  /**
   * The product MUST carry a one-time cost — the mirror of the flag above, and it exists for coverage
   * rather than for symmetry.
   *
   * Measured on the first live run of a dual-cost model: the product chosen carried no upfront cost, so
   * `monthly × term + upfront` and `(monthly + upfront) × term` produced the SAME number and an
   * absorb-once identity passed while discriminating nothing. A ✓ there meant "the check executed", not
   * "the form is right" — the same family as a fallback branch that never runs.
   *
   * Worse without this flag: `requireNoOneTimeCost` permanently excludes the dual-cost products from a
   * back-solve scenario, so nothing would ever select one and the whole dual-cost half of a margin step
   * would stay uncovered by construction. Where only a handful of products carry both costs, reaching
   * them has to be asked for.
   */
  requireOneTimeCost?: boolean;
  /**
   * API name of the field carrying a product's one-time cost.
   *
   * An argument and never a literal: the recurring cost is standard ARM, the one-time cost is a custom
   * field belonging to whichever engagement declares it. Zone A may know that such a cost exists; it may
   * not know what this client called it.
   */
  oneTimeCostField?: string;
  /**
   * The instant to judge a cost entry's effective window at — pass the run's own clock.
   *
   * Omitted → the window is not applied, and the reason it is not defaulted here is reproducibility: a
   * selection that reads the clock itself gives two answers for one capture.
   */
  costAsOf?: Date;
  /**
   * Manual discount to put on every chosen line, as a percentage.
   *
   * Selection does not decide this — a scenario does, to drive the quote into a margin band. It travels
   * with the choice so the step that places lines needs no second input.
   */
  discountPercent?: number;
  /**
   * Values for required attributes the capture itself cannot resolve — no `DefaultValue`, no picklist
   * value flagged `IsDefault`. Keyed exactly like the capture's own `attributes` rows,
   * `{productCode}|{attributeCode}`, so an engagement author reading `catalog.json` supplies the same
   * key back. See `requiredAttributesFor`.
   */
  attributeValues?: Record<string, string>;
  /**
   * Product fields a candidate must match, as data: field name → the values allowed. A product whose captured
   * row carries another value (or none) is left out of the pool before anything else is decided.
   *
   * It exists for an org rule the price book cannot express: a product can be active, priced and catalogued and
   * still be refused on a new quote by a validation rule over one of its own fields. The engagement names the
   * field and the values; nothing here knows which org or which field.
   */
  productWhere?: Readonly<Record<string, readonly string[]>>;
}

export interface SelectionResult {
  chosen: ProductChoice[];
  /** Sellable entries in the resolved price book, before the revenue-kind filter. */
  sellable: number;
  /** Of those, how many matched the requested kind — the pool the choice came from. */
  matching: number;
  /**
   * Entries whose selling model is not in the capture at all. NAMED rather than dropped: a shrunken
   * pool that reports itself as complete is how a selection silently narrows to nothing.
   */
  unresolvedModels: number;
  /** Which currency the chosen entries are priced in — stated, because a quote has only one. */
  currency: string;
  /**
   * The pool by ROLE, before any currency filter: distinct products per raw `CurrencyIsoCode`, `""` for
   * entries whose currency the capture does not carry.
   *
   * Reported because `currency` alone cannot answer "was the currency I asked for there at all": a pinned
   * currency the book does not carry yields an empty choice that reads exactly like "nothing of this kind is
   * sold here". The caller that named a currency needs to tell those apart BEFORE it creates anything.
   */
  poolCurrencies?: Record<string, number>;
  /**
   * The resolved price book by NAME, read off the entries that were chosen.
   *
   * The caller passes an Id in and cannot turn it back into a name without a query; a priced
   * baseline needs the name, because an Id neither survives a re-seed nor means anything on a
   * second org. Empty when the capture carries no `Pricebook2.Name` on its entries.
   */
  pricebook: string;
  /**
   * How many DISTINCT products the rule made available, after one-entry-per-product — i.e. the width
   * a full sweep would have. `chosen.length < available` means the caller asked for a slice.
   *
   * Recorded because a later comparison cannot reconstruct it, and the difference decides a verdict:
   * a product absent from a SLICE was never asked about, while a product absent from a full-width
   * sweep left the catalog.
   */
  available: number;
  /** One line for the run header, stating the rule that was applied and what it left. */
  because: string;
}

/** Numbers only when the value really is a number — a money field arriving as a string is a finding. */
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const str = (v: unknown): string => String(v ?? "");

/** Read the selling models out of a capture, indexed by the Id a price-book entry points at. */
function sellingModelsById(rows: CatalogRows): Map<string, SellingModel> {
  const out = new Map<string, SellingModel>();
  for (const r of rows["sellingModels"] ?? []) {
    const id = str(r["Id"]);
    if (!id) continue;
    out.set(id, {
      id,
      name: str(r["Name"]),
      type: str(r["SellingModelType"]),
      termUnit: (r["PricingTermUnit"] as string | null | undefined) ?? null,
      // An inactive model is one the org will refuse, so it never becomes a candidate.
      active: r["Status"] === "Active",
    });
  }
  return out;
}

// ══════════════════════════════════════════════════════════
// ── Cost, read ONCE and read the same way everywhere ──────
// ══════════════════════════════════════════════════════════
//
// The cost of a product lives on `CostBookEntry` — standard ARM, so this is a base fact and not a client
// one. The recurring cost is the standard `Cost` field. Any one-time cost is a CUSTOM field whose name
// belongs to an engagement, which is why the name is an argument and never a literal here.
//
// ── Two dimensions this must filter on, and why both are needed before either is exercised ──
//
// Measured on the first org to carry cost data: one entry per costed product, all in one currency, all
// one generation. So neither filter changes an answer there, and both would change one the day the data
// grows:
//
//   · CURRENCY. `CostBookEntry` carries `CurrencyIsoCode`, and a price book is not necessarily
//     single-currency — the same product can be priced in two. A cost read without matching the currency
//     of the PRICE it is compared against is the same class of error as diffing a baseline in one
//     currency against a capture in another, which the comparator already answers with NOT_COMPARABLE.
//     So the currency is an INVARIANT rather than a preference: it is the currency of the entry whose
//     price feeds the calculation, never the org's default and never the quote's.
//   · EFFECTIVE WINDOW. Non-overlapping succession is legal — that is how a cost is repriced over time —
//     so the same product legitimately has several entries, of which one is live. Picking a superseded
//     one produces a plausible number computed from history.
//
// A capture that carries neither field must not be filtered to nothing by them. That is not caution: the
// currency dedupe elsewhere in this file was once written to compare a raw field against a placeholder
// and excluded EVERY row on a capture without the field. Absent field means "cannot filter", not "no
// match".

/** A product's cost as the cost book states it. */
export interface CostEntry {
  /** Standard `Cost`. Required on the object, so `0` means "no recurring cost captured", not null. */
  recurring: number;
  /** The engagement's one-time cost field, when its name was supplied AND the row carries it. */
  oneTime: number | null;
  /** Empty when the capture carries no currency on cost entries. */
  currency: string;
}

/**
 * Why a cost lookup found nothing. Kept distinct because they are different findings: "no cost captured"
 * is the catalog's state, "wrong currency" is a comparison this tool must refuse, and "superseded" means
 * the data moved on. Reporting one number for all three would hide which.
 */
export type CostMiss = "none" | "currency" | "superseded";

export type CostLookup = { found: true; entry: CostEntry } | { found: false; reason: CostMiss };

export interface CostLookupOptions {
  /**
   * The currency the cost MUST be stated in — the currency of the price it will be compared with.
   * Omitted only when the caller genuinely has no price in hand.
   */
  currency?: string;
  /** The instant to judge the effective window at. Omitted → the window is not applied. */
  asOf?: Date;
  /** API name of the engagement's one-time cost field. Omitted → `oneTime` stays null. */
  oneTimeCostField?: string;
}

/**
 * The one place a cost is read out of a capture. Every caller uses it, because two places reading a cost
 * by slightly different rules is the defect this project treats as worse than either rule.
 */
export function costEntryFor(
  rows: CatalogRows,
  productId: string,
  opts: CostLookupOptions = {},
): CostLookup {
  const all = (rows["costBookEntries"] ?? []).filter((r) => str(r["ProductId"]) === productId);
  if (all.length === 0) return { found: false, reason: "none" };

  // Currency first, so a wrong-currency-only match is reported as such rather than as "none".
  const currencyKnown = all.some((r) => r["CurrencyIsoCode"] !== undefined);
  const byCurrency =
    opts.currency && currencyKnown
      ? all.filter((r) => str(r["CurrencyIsoCode"]) === opts.currency)
      : all;
  if (byCurrency.length === 0) return { found: false, reason: "currency" };

  const live = opts.asOf ? byCurrency.filter((r) => effectiveAt(r, opts.asOf!)) : byCurrency;
  if (live.length === 0) return { found: false, reason: "superseded" };

  // More than one survivor means the platform's own guarantee (no overlapping windows per product and
  // book) did not hold, or the capture spans two books. Deterministic rather than arbitrary: the latest
  // start wins, which is the one a repricing intends.
  const chosen = [...live].sort((a, b) =>
    str(b["EffectiveFrom"]).localeCompare(str(a["EffectiveFrom"])),
  )[0]!;

  const oneTimeRaw = opts.oneTimeCostField ? chosen[opts.oneTimeCostField] : undefined;
  return {
    found: true,
    entry: {
      recurring: num(chosen["Cost"]) ?? 0,
      oneTime: num(oneTimeRaw),
      currency: str(chosen["CurrencyIsoCode"]),
    },
  };
}

// ══════════════════════════════════════════════════════════
// ── Required product ATTRIBUTES — resolved, never hardcoded ──
// ══════════════════════════════════════════════════════════
//
// A required attribute with no value set is how a line lands on the quote silently `Warning` —
// measured on a real org: `ValidationResult = "Warning"` on a QuoteLineItem whose product needed
// Storage and Color and got neither, with every price/total check still green. The capture already
// has what a step needs to avoid that, on four axes:
//
//   attributes           key = `{productCode}|{attributeCode}`, IsRequired, AttributeNameOverride, DefaultValue —
//                         attributes declared on the PRODUCT itself
//   classAttributes       key = `{classificationCode}|{attributeCode}`, same shape — attributes the product
//                         INHERITS from its classification, joined through `products["BasedOn.Code"]`
//   attributeDefinitions  the attribute's own Label and its Picklist (by Code), keyed by the SAME attributeCode
//   picklistValues        key = `{picklistName}|{valueCode}`, the allowed values, IsDefault, Status
//
// Measured on a real product (`Apple iPhone 16 Pro`): the Configure panel asked for THREE fields —
// Storage and Color from `attributes`, and Brand from `classAttributes` alone. A resolver reading only
// `attributes` would silently miss Brand and every other classification-inherited requirement, which
// is exactly the kind of gap this project treats as worse than a loud failure.
//
// So the order is: the product's own `DefaultValue`, then a picklist value flagged `IsDefault`, then —
// deterministically, so two runs against one capture agree — the first ACTIVE picklist value, and
// only when none of those exist does the caller's own `attributeValues` get asked. Attribute CODES are
// the org fact this reads rather than assumes; nothing here is a name pinned to one org.

const isRequiredRow = (r: Row): boolean => r["IsRequired"] === true;
const activePicklistRow = (r: Row): boolean => r["Status"] === "Active";
const isReadOnlyRow = (r: Row): boolean => r["IsReadOnly"] === true;

/**
 * Both forms of one picklist row: what the org stores, and what it shows.
 *
 * `Value` is nillable on `AttributePicklistValue`, so `Code` is the fallback for the stored form — it is
 * REQUIRED there. `DisplayValue` falling back to the stored form is the honest answer for a row that
 * simply has no separate label.
 */
function formsOf(row: Row): { stored: string; shown: string } {
  const stored = str(row["Value"]) || str(row["Code"]);
  return { stored, shown: str(row["DisplayValue"]) || stored };
}

/**
 * Resolve a raw string — from `DefaultValue`, or from an engagement's `attributeValues` — to BOTH forms
 * by finding the picklist row it names.
 *
 * ── Why a join and not a string rule ──
 *
 * The two forms differ often and unpredictably: measured on one org, 48 of 135 picklist values store one
 * string and display another (`"2000Mbps"` → `"2000 Mbps"`, `"100000"` → `"100 GB"`, `"PERC"` →
 * `"Passivated Emitter and Rear Cell"`). No normaliser can bridge the last one, because the answer is
 * data the org holds rather than anything derivable from the input — hard rule #2. Both strings are
 * already in the capture on separate axes; this reads the second one instead of guessing it.
 *
 * All three columns are tried because a raw string can legitimately arrive in any of them: `DefaultValue`
 * carries the STORED form, while an engagement author reading `catalog.json` may reasonably copy back the
 * code or the label they saw. Order matters only when a picklist reuses one string across columns, and
 * stored-first is the form the platform itself writes.
 *
 * `null` means the picklist offers no such row — a finding, never a value to type. An attribute with NO
 * picklist (Text, Number, Date, Currency, Percent, Checkbox) has nothing to translate through, so the raw
 * string IS both forms.
 */
function bothForms(values: readonly Row[], raw: string): { stored: string; shown: string } | null {
  if (!values.length) return { stored: raw, shown: raw };
  const hit =
    values.find((v) => str(v["Value"]) === raw) ??
    values.find((v) => str(v["Code"]) === raw) ??
    values.find((v) => str(v["DisplayValue"]) === raw);
  return hit ? formsOf(hit) : null;
}

/** What the picklist DOES offer, for a refusal a reader can act on rather than merely read. */
function offerOf(values: readonly Row[]): string {
  const shown = values.map((v) => `"${formsOf(v).shown}"`);
  return shown.length
    ? `is not one of the ${shown.length} value(s) its picklist offers: ${shown.slice(0, 8).join(", ")}${shown.length > 8 ? ", …" : ""}`
    : "and its picklist offers nothing active";
}

/** `AttributeDefinition.Code`, or the code half of the row's own `{product}|{code}` key when the join is absent. */
const attributeCodeOf = (r: Row): string =>
  str(r["AttributeDefinition.Code"]) || str(r["key"]).split("|").slice(1).join("|");

/**
 * The attribute rows that apply to ONE product, merged from its two sources — the product's own
 * `attributes` rows and the rows its classification contributes (`classAttributes`, joined through the
 * product's `BasedOn.Code`) — with product-level winning a code collision.
 *
 * ONE definition, because `requiredAttributesFor` (what a RUN sets) and `configurableAttributesFor`
 * (what the PICKER shows) must agree on which row is "the" row for an attribute — and two copies of this
 * merge, each promising in a comment to apply the other's precedence, is how they would come to disagree.
 *
 * ── NOT filtered by `isRequiredRow` here — that used to be the bug ──
 *
 * Measured live: a product-level row overriding classification-inherited `IsRequired: true` down to
 * `false` (a fixed-spec hardware SKU whose attributes are read-only and not asked for) was silently
 * ignored — filtering `onProduct` to required-only rows BEFORE the override merge meant a NON-required
 * product override never entered the map at all, so the class-level `IsRequired: true` row won the
 * collision by default. The run then believed the product had required attributes it does not have, and
 * tried to configure a control that was never there to set. So the merge is done on EVERY row and the
 * caller filters afterwards.
 *
 * Product-level wins a code collision — it is the more specific of the two sources, the same precedence
 * Salesforce itself applies (`OverriddenInheritedAttributeId` on the class row exists for exactly this
 * override). Genuinely true in both directions: a product can make an inherited attribute required OR
 * relieve it of being required, and either way its own row is what's read. Keyed by `attributeCodeOf`,
 * not the bare join field: a row whose `AttributeDefinition.Code` is absent used to collapse onto the key
 * `""`, where one such row could evict another.
 *
 * A product not based on a classification (or absent from `products`) simply contributes no class rows,
 * which is the correct answer rather than an error.
 */
function mergedAttributeRows(rows: CatalogRows, productCode: string): { byCode: Map<string, Row>; onClass: Row[] } {
  const onProduct = (rows["attributes"] ?? []).filter((r) => str(r["key"]).startsWith(`${productCode}|`));
  const productRow = (rows["products"] ?? []).find((r) => str(r["ProductCode"]) === productCode);
  const classificationCode = str(productRow?.["BasedOn.Code"]);
  const onClass = classificationCode
    ? (rows["classAttributes"] ?? []).filter((r) => str(r["key"]).startsWith(`${classificationCode}|`))
    : [];
  const byCode = new Map<string, Row>();
  for (const r of onClass) byCode.set(attributeCodeOf(r), r);
  for (const r of onProduct) byCode.set(attributeCodeOf(r), r);
  return { byCode, onClass };
}

/**
 * Resolve this product's attributes to values, reading the capture the way `costEntryFor` reads cost —
 * one place, one rule, so two callers cannot silently disagree about which value an attribute gets.
 *
 * REQUIRED attributes are always resolved: a run cannot add the product without them. An OPTIONAL
 * attribute is resolved ONLY when the caller provided a value for it — an unattended run leaves optional
 * attributes alone, but a value a person typed into the picker (or a scenario named) must not be dropped
 * on the floor. Measured: the first manual picker collected optional values that nothing here ever read,
 * so the tick looked like it worked and did nothing. A provided key is therefore answered one of two
 * ways — SET (`source: "provided"`), or UNRESOLVED by name (the platform fixes the attribute, the
 * picklist does not offer the value, or the product has no such attribute) — and never silently ignored.
 *
 * `provided` is keyed exactly like the capture's own `attributes` rows — `{productCode}|{attributeCode}` —
 * so an engagement author reading `catalog.json` recognises the same key it would need to supply.
 */
export function requiredAttributesFor(
  rows: CatalogRows,
  productCode: string,
  provided: Record<string, string> = {},
): { attributes: AttributeValue[]; unresolved: string[]; because: string } {
  const { byCode, onClass } = mergedAttributeRows(rows, productCode);
  // Filtered to required AFTER the override is resolved, not before — see `mergedAttributeRows`.
  const allRequired = [...byCode.values()].filter(isRequiredRow);
  // A class-inherited requirement the product's own row RELIEVED. Counted, because with nothing else
  // on the product the result is empty, and "nothing to set" must not read like "we did not look".
  const relievedCount = onClass.filter(
    (r) => isRequiredRow(r) && !isRequiredRow(byCode.get(attributeCodeOf(r)) ?? r),
  ).length;
  // Only the keys addressed to THIS product; a picker sends every product's picks in one flat map.
  const providedHere = Object.entries(provided).filter(
    ([key, v]) => key.startsWith(`${productCode}|`) && v != null && v !== "",
  );

  // ── READ-ONLY required attributes are the platform's to fill, not a step's ──
  //
  // `IsRequired: true, IsReadOnly: true` means the value is fixed by the platform: the panel renders it
  // and offers no control, so a step that tries to set it can only fail at something nobody asked for.
  // Measured on one org this is not a rare shape — excluding them takes the required set from 63 to 37.
  // Counted rather than dropped, because "nothing to set here" and "we did not look" must not read alike.
  const readOnlyCount = allRequired.filter(isReadOnlyRow).length;
  const required = allRequired.filter((r) => !isReadOnlyRow(r));

  // Nothing required AND nothing provided → the empty answer, stated with its reason. With a provided
  // value in hand the loops below still run, because that value is a decision somebody made.
  if (required.length === 0 && providedHere.length === 0) {
    return {
      attributes: [],
      unresolved: [],
      because: readOnlyCount
        ? `${readOnlyCount} required attribute(s) on ${productCode} are READ-ONLY (the platform fixes ` +
          `their value) — nothing for this step to set`
        : relievedCount
          ? `${relievedCount} class-inherited requirement(s) on ${productCode} relieved by the product's ` +
            `own row — nothing required to set`
          : "",
    };
  }

  const definitions = rows["attributeDefinitions"] ?? [];
  const picklistValues = rows["picklistValues"] ?? [];

  /** The facts every branch below needs about one row, derived once and the same way for both loops. */
  const describe = (row: Row) => {
    const code = attributeCodeOf(row);
    const def = definitions.find((d) => str(d["Code"]) === code);
    const label = str(row["AttributeNameOverride"]) || str(def?.["Label"]) || str(def?.["Name"]) || code;
    const picklistName = str(def?.["Picklist.Name"]);
    const values = picklistName
      ? picklistValues
          .filter((v) => str(v["Picklist.Name"]) === picklistName && activePicklistRow(v))
          // Deterministic across two runs against the same capture — the same doctrine `selectProducts`
          // uses to order its own candidates, applied here because "first of whatever the capture
          // happened to list" is not reproducible.
          .sort((a, b) => str(a["Code"]).localeCompare(str(b["Code"])))
      : [];
    return { code, label, key: `${productCode}|${code}`, values };
  };

  let byDefault = 0;
  let byPicklistDefault = 0;
  let byPicklistFirst = 0;
  let byProvided = 0;
  let byProvidedOptional = 0;
  const attributes: AttributeValue[] = [];
  const unresolved: string[] = [];

  for (const row of required) {
    const { code, label, key, values } = describe(row);

    // ── The engagement's own value wins, and it is asked FIRST ──
    //
    // It used to be asked last, after the arbitrary pick, which made it unreachable: measured on one
    // org, 0 of 37 required attributes ever got that far, so the one escape hatch an engagement has
    // could not be exercised at all — and the three products that take an ARBITRARY value could not be
    // pinned to a real one. An explicit value a person typed must beat a coin-flip; `source` records
    // that it did, so a report never presents a pinned value as the org's own answer.
    const supplied = provided[key];
    if (supplied != null && supplied !== "") {
      const forms = bothForms(values, supplied);
      if (forms) {
        byProvided++;
        attributes.push({ code, label, ...forms, source: "provided" });
        continue;
      }
      // Refused rather than typed anyway: a value the picklist does not offer cannot be selected, and
      // the offer list is the one thing a reader needs to fix it.
      unresolved.push(`${label} (${key}) — scenario.attributeValues says "${supplied}", ${offerOf(values)}`);
      continue;
    }

    const defaultValue = row["DefaultValue"];
    if (defaultValue != null && defaultValue !== "") {
      const forms = bothForms(values, str(defaultValue));
      if (forms) {
        byDefault++;
        attributes.push({ code, label, ...forms, source: "default" });
        continue;
      }
      // `DefaultValue` on a PICKLIST attribute that matches none of its rows is an org finding, not a
      // string to hand a control — so it is reported rather than typed. (A non-picklist attribute has
      // no rows to match and never reaches here: `bothForms` answers it directly.)
      unresolved.push(`${label} (${key}) — DefaultValue "${str(defaultValue)}" ${offerOf(values)}`);
      continue;
    }

    const flaggedDefault = values.find((v) => v["IsDefault"] === true);
    if (flaggedDefault) {
      byPicklistDefault++;
      attributes.push({ code, label, ...formsOf(flaggedDefault), source: "picklist-default" });
      continue;
    }
    if (values.length) {
      byPicklistFirst++;
      attributes.push({ code, label, ...formsOf(values[0]!), source: "picklist-first" });
      continue;
    }

    unresolved.push(`${label} (${key})`);
  }

  // ── OPTIONAL attributes: only the ones a value was PROVIDED for ──
  //
  // Nothing forces an optional attribute to carry a value, so no default is invented for one. But a
  // value that WAS provided is a person's decision, and the picker's tick for it must either do
  // something or say why not — read-only and unknown codes are refused by name, never dropped.
  const requiredCodes = new Set(required.map(attributeCodeOf));
  for (const [key, supplied] of providedHere) {
    const code = key.slice(productCode.length + 1);
    if (requiredCodes.has(code)) continue; // answered above, where a required attribute's value is decided
    const row = byCode.get(code);
    if (!row) {
      unresolved.push(`${key} — a value was provided ("${supplied}") but ${productCode} has no such attribute`);
      continue;
    }
    const { label, values } = describe(row);
    if (isReadOnlyRow(row)) {
      unresolved.push(
        `${label} (${key}) — a value was provided ("${supplied}") but the platform fixes this attribute (read-only)`,
      );
      continue;
    }
    const forms = bothForms(values, supplied);
    if (forms) {
      byProvidedOptional++;
      attributes.push({ code, label, ...forms, source: "provided" });
    } else {
      unresolved.push(`${label} (${key}) — attributeValues says "${supplied}", ${offerOf(values)}`);
    }
  }

  // Every value is reported in BOTH forms where they differ, because "we set Upload Speed to 2000 Mbps"
  // and "the record now holds 2000Mbps" are two different claims and a reader needs to see both agree.
  const shape = (a: AttributeValue): string =>
    a.stored === a.shown ? `${a.label}=${a.shown}` : `${a.label}=${a.shown} (stored ${a.stored})`;

  const requiredPart = required.length
    ? `${required.length} required attribute(s) on ${productCode}: ` +
      `${byProvided} from scenario.attributeValues, ${byDefault} by DefaultValue, ` +
      `${byPicklistDefault} by a picklist value flagged IsDefault, ` +
      `${byPicklistFirst} by the first active picklist value (ARBITRARY — nothing named a default)`
    : `no required attribute on ${productCode}`;
  const because =
    requiredPart +
    (byProvidedOptional ? `, ${byProvidedOptional} optional attribute(s) set from attributeValues` : "") +
    (attributes.length ? ` — ${attributes.map(shape).join(", ")}` : "") +
    (unresolved.length ? `, ${unresolved.length} UNRESOLVED: ${unresolved.join(", ")}` : "") +
    (readOnlyCount
      ? `, ${readOnlyCount} more READ-ONLY (platform-fixed, nothing for this step to set)`
      : "") +
    (relievedCount
      ? `, ${relievedCount} class-inherited requirement(s) relieved by the product's own row`
      : "");

  return { attributes, unresolved, because };
}

/** One value a picklist-typed attribute offers, for the manual picker's dropdown. */
export interface AttributeOption {
  stored: string;
  shown: string;
  isDefault: boolean;
}

/**
 * One attribute as the manual picker shows it — required or optional, and whether the platform fixes
 * its value (no control exists, so the picker cannot let it be ticked).
 */
export interface ConfigurableAttribute {
  code: string;
  label: string;
  required: boolean;
  /** The platform fixes this value; there is no control to override — cannot be ticked in the picker. */
  readOnly: boolean;
  /** Present for a picklist-typed attribute — its Active values, deterministically ordered. */
  options?: AttributeOption[];
  /**
   * What leaving this attribute on "default" resolves to today. Absent means nothing is derivable —
   * an UNRESOLVED required attribute, or an optional one this tool leaves untouched by default.
   */
  defaultValue?: { stored: string; shown: string };
}

/**
 * Every attribute on this product — required AND optional — for the browser's manual attribute
 * picker. `requiredAttributesFor` answers a narrower, different question (what a RUN actually
 * resolves and asserts); this reuses that answer for the required set rather than re-deriving it, so
 * the picker's idea of "the default" can never drift from what an unattended run actually sets.
 *
 * An OPTIONAL attribute is never touched by an unattended run today — there is no arbitrary
 * first-active-value fallback for one, unlike a required attribute, because nothing forces an
 * optional attribute to carry a value at all. Its `defaultValue` here is therefore only ever a value
 * the ORG itself names (`DefaultValue`, or a picklist value flagged `IsDefault`) — never a coin-flip.
 */
export function configurableAttributesFor(
  rows: CatalogRows,
  productCode: string,
): { attributes: ConfigurableAttribute[]; because: string } {
  const required = requiredAttributesFor(rows, productCode);
  const requiredByCode = new Map(required.attributes.map((a) => [a.code, a]));

  // The SAME merge and the SAME precedence a run applies — one definition, so the picker cannot show a
  // row the run would resolve differently. See `mergedAttributeRows`.
  const { byCode } = mergedAttributeRows(rows, productCode);

  const definitions = rows["attributeDefinitions"] ?? [];
  const picklistValues = rows["picklistValues"] ?? [];

  const attributes: ConfigurableAttribute[] = [];
  for (const row of byCode.values()) {
    const code = attributeCodeOf(row);
    const def = definitions.find((d) => str(d["Code"]) === code);
    const label = str(row["AttributeNameOverride"]) || str(def?.["Label"]) || str(def?.["Name"]) || code;
    const isRequired = isRequiredRow(row);
    const readOnly = isReadOnlyRow(row);

    const picklistName = str(def?.["Picklist.Name"]);
    const values = picklistName
      ? picklistValues
          .filter((v) => str(v["Picklist.Name"]) === picklistName && activePicklistRow(v))
          .sort((a, b) => str(a["Code"]).localeCompare(str(b["Code"])))
      : [];
    const options = values.length
      ? values.map((v) => ({ ...formsOf(v), isDefault: v["IsDefault"] === true }))
      : undefined;

    let defaultValue: { stored: string; shown: string } | undefined;
    const already = requiredByCode.get(code);
    if (already) {
      // Reused, not re-derived — see this function's own doc.
      defaultValue = { stored: already.stored, shown: already.shown };
    } else if (!readOnly) {
      const raw = row["DefaultValue"];
      if (raw != null && raw !== "") {
        const forms = bothForms(values, str(raw));
        if (forms) defaultValue = forms;
      } else {
        const flagged = values.find((v) => v["IsDefault"] === true);
        if (flagged) defaultValue = formsOf(flagged);
      }
    }

    attributes.push({
      code,
      label,
      required: isRequired,
      readOnly,
      ...(options ? { options } : {}),
      ...(defaultValue ? { defaultValue } : {}),
    });
  }

  // Required first (what a person is more likely to need to check), each group alphabetical —
  // deterministic, so the same capture always renders the same picker order.
  attributes.sort((a, b) => (a.required === b.required ? a.label.localeCompare(b.label) : a.required ? -1 : 1));

  const readOnlyCount = attributes.filter((a) => a.readOnly).length;
  return {
    attributes,
    because:
      `${attributes.length} attribute(s) on ${productCode} — ` +
      `${attributes.filter((a) => a.required).length} required` +
      (readOnlyCount ? `, ${readOnlyCount} read-only (platform-fixed)` : ""),
  };
}

/**
 * How many `QuoteLineItem` rows adding this ONE product actually creates — see
 * `ProductChoice.expectedLineCount`, which this fills.
 *
 * Measured on "Spark Internet Premium" (`Type: "Bundle"`): adding it creates a line for the bundle
 * ITSELF plus one for every component row with `IsDefaultComponent: true, IsComponentRequired: true` —
 * a required, default component is not something a person chooses to add, the platform adds it the
 * moment the parent is. A component NOT both required and default (an optional add-on) is a real
 * choice nothing here should assume was made, so it is correctly excluded.
 *
 * Recurses because a component could itself be a bundle — unmeasured on this org (every component
 * checked so far carries none of its own), but the capture can prove it wrongly assumed a component is
 * always a leaf, and a guard against a malformed circular bundle graph is cheap enough to include
 * rather than risk an infinite loop the first time one exists.
 */
function bundleLineCountFor(rows: CatalogRows, productId: string, seen = new Set<string>()): number {
  if (seen.has(productId)) return 1; // a cycle in the data is not this function's failure to surface
  seen.add(productId);
  const components = rows["components"] ?? [];
  const required = components.filter(
    (r) => str(r["ParentProductId"]) === productId && r["IsDefaultComponent"] === true && r["IsComponentRequired"] === true,
  );
  let count = 1;
  for (const r of required) {
    const childId = str(r["ChildProductId"]);
    count += childId ? bundleLineCountFor(rows, childId, seen) : 1;
  }
  return count;
}

// ══════════════════════════════════════════════════════════
// ── Solving a discount BACKWARDS from a target margin ─────
// ══════════════════════════════════════════════════════════
//
// A fixed discount does not select a margin band, and that is measured rather than argued. Where cost is
// a RATIO of list — a fixed percentage — margin is independent of which product was chosen and one
// discount always lands in the same place. Under a cost book, cost is an absolute number per product, so
// the same discount produces a different margin for every product: measured across an eligible pool, one
// fixed discount scattered products across every band and put only a couple in the one the scenario was
// written for. Narrow bands in a wide `cost / list` spread are reachable only by choosing the discount
// per product.
//
// ── The arithmetic, and the one shape it is valid for ──
//
//   margin = (net − cost) / net          net = list × (1 − d)
//   ⇒ d = 1 − cost / (list × (1 − m))
//
// SCALE-INVARIANT, which is what makes it usable for one product across many locations: quantity
// multiplies numerator and denominator alike, so the per-unit figure IS the quote's margin. It is NOT
// valid for a mixed basket — several products with different ratios have no single closed form, and a
// caller wanting that must solve numerically rather than reach for this.
//
// Every degenerate case REFUSES rather than clamping. A clamp returns a number that looks like a discount
// and produces another green run measuring nothing, which is the whole family of defect this module
// exists inside.

/** Why a target margin cannot be reached by discounting. Each is a refusal, never a clamped number. */
export type DiscountRefusal = "target-too-high" | "no-cost" | "needs-markup" | "no-price";

export type DiscountSolution =
  | { ok: true; discountPercent: number }
  | { ok: false; reason: DiscountRefusal; detail: string };

/**
 * The discount that puts a line's margin at `targetMarginPercent`, given its list price and the cost
 * matching its charge type.
 *
 * Returns a percentage in the same units a line's `Discount` field takes — 35.5 means 35.5%.
 */
export function discountForTargetMargin(
  listPrice: number,
  cost: number,
  targetMarginPercent: number,
): DiscountSolution {
  // `selectProducts` filters `UnitPrice > 0` upstream, but a pure function must not depend silently on a
  // caller's invariant — the line is free and the refusal shape already exists.
  if (!(listPrice > 0)) {
    return { ok: false, reason: "no-price", detail: `list price ${listPrice} is not above zero` };
  }
  if (targetMarginPercent >= 100) {
    return {
      ok: false,
      reason: "target-too-high",
      detail:
        `a target of ${targetMarginPercent}% divides by zero — margin approaches 100% only as net ` +
        `approaches infinity`,
    };
  }
  // Zero cost is the uncosted case the cost filter exists for, and the arithmetic makes it obvious why it
  // must not be solved: any discount leaves margin at 100%, so the solution is d = 1 — a 100% discount, a
  // net price of zero, and a line that measures nothing.
  if (!(cost > 0)) {
    return {
      ok: false,
      reason: "no-cost",
      detail:
        `cost ${cost} is not above zero, so margin is 100% at any discount — there is nothing to solve`,
    };
  }
  const d = 1 - cost / (listPrice * (1 - targetMarginPercent / 100));
  if (d < 0) {
    return {
      ok: false,
      reason: "needs-markup",
      detail:
        `reaching ${targetMarginPercent}% needs a MARKUP of ${(-d * 100).toFixed(1)}%, not a discount: ` +
        `cost ${cost} is ${((cost / listPrice) * 100).toFixed(1)}% of list ${listPrice}`,
    };
  }
  // Two decimals, matching what a `Discount` field carries. Rounded here rather than at the caller so the
  // number asserted and the number written are the same one.
  return { ok: true, discountPercent: Math.round(d * 10000) / 100 };
}

/**
 * Is this row effective at `asOf`? A row carrying NEITHER bound is treated as effective — an open-ended
 * cost is the normal live shape, and a capture from an org without the fields must not filter to nothing.
 */
function effectiveAt(row: Row, asOf: Date): boolean {
  const from = str(row["EffectiveFrom"]);
  const to = str(row["EffectiveTo"]);
  const at = asOf.getTime();
  if (from && Date.parse(from) > at) return false;
  if (to && Date.parse(to) <= at) return false;
  return true;
}

/**
 * Choose products to place, by role, from a capture.
 *
 * Deterministic: candidates are ordered by product code, so two runs against the same capture choose
 * the same products and a failure is reproducible. That ordering is the only arbitrary part of the
 * rule, and it is arbitrary on purpose — any deterministic order beats "whatever the query returned".
 */
export function selectProducts(rows: CatalogRows, input: SelectProductsInput): SelectionResult {
  const models = sellingModelsById(rows);
  const count = input.count ?? 1;

  // Sellable at a price, in THIS price book. Priced above zero matters: an entry with no usable
  // price produces a line nothing can price, which fails as a pricing defect while actually being
  // a catalog one — a failure about the wrong thing costs an investigation.
  const where = Object.entries(input.productWhere ?? {});
  const allowedProducts = where.length
    ? new Set(
        (rows["products"] ?? [])
          .filter((p) => where.every(([field, values]) => values.includes(str(p[field]))))
          .map((p) => str(p["Id"])),
      )
    : null;
  const sellable = (rows["pbes"] ?? []).filter(
    (r) =>
      str(r["Pricebook2Id"]) === input.pricebookId &&
      r["IsActive"] === true &&
      (num(r["UnitPrice"]) ?? 0) > 0 &&
      (!allowedProducts || allowedProducts.has(str(r["Product2Id"]))),
  );

  // ── The UI-addressable pool, built from the capture ──
  //
  // From `categoryProducts` and `products`, so it costs no query and stays true of the org that was captured.
  // `null` when the caller did not ask, so the ordinary path allocates nothing.
  let addressable: Set<string> | null = null;
  let cataloguedIds: Set<string> | null = null;
  let notCatalogued = 0;
  let ambiguousName = 0;
  if (input.requireCatalogued || input.requireUniqueName) {
    const catalogued = new Set<string>();
    for (const r of rows["categoryProducts"] ?? []) {
      const id = str(r["ProductId"]);
      if (id) catalogued.add(id);
    }
    // Names counted over CATALOGUED products only: a twin nobody can reach through a catalog cannot be
    // confused with anything in the catalog browser.
    const nameCount = new Map<string, number>();
    for (const r of rows["products"] ?? []) {
      if (!catalogued.has(str(r["Id"]))) continue;
      const name = str(r["Name"]).trim();
      if (name) nameCount.set(name, (nameCount.get(name) ?? 0) + 1);
    }
    addressable = new Set<string>();
    for (const r of rows["products"] ?? []) {
      const id = str(r["Id"]);
      if (!catalogued.has(id)) continue;
      if (!input.requireUniqueName || (nameCount.get(str(r["Name"]).trim()) ?? 0) === 1) addressable.add(id);
    }
    cataloguedIds = catalogued;
  }

  // Asking about a one-time cost without saying which field carries it cannot be answered, and answering
  // it anyway would silently pass every product. Refused by name instead.
  if ((input.requireNoOneTimeCost || input.requireOneTimeCost) && !input.oneTimeCostField) {
    throw new Error(
      "selectProducts: requireNoOneTimeCost / requireOneTimeCost need oneTimeCostField — the one-time " +
        "cost is a custom field and the base cannot guess its API name. Without it every product looks " +
        "one-time-free, so one flag would pass everything and the other would reject everything. Both " +
        "are silent, which is what these flags exist to prevent.",
    );
  }
  if (input.requireNoOneTimeCost && input.requireOneTimeCost) {
    throw new Error(
      "selectProducts: requireNoOneTimeCost and requireOneTimeCost are contradictory — asking for a " +
        "product that both carries and does not carry an upfront cost selects nothing, and an empty " +
        "pool would read as the catalog's state rather than as this contradiction.",
    );
  }
  // ── Whether the cost filter runs at all, and this gate is DELIBERATELY all three flags ──
  //
  // Prior art gated on the first two only, so `requireOneTimeCost` on its own never reached the lookup:
  // the pool came back unfiltered and the `because` note said nothing about cost. It never showed because
  // that flag was only ever passed alongside `requireCostedRecurring`. A flag whose whole purpose is to
  // stop a check passing vacuously must not itself be capable of doing so.
  const costFiltered = Boolean(
    input.requireCostedRecurring || input.requireNoOneTimeCost || input.requireOneTimeCost,
  );

  let unresolvedModels = 0;
  // One counter per cost reason: "no cost captured" is the catalog's state, "wrong currency" is a
  // comparison refused, "superseded" means the data moved on, and the one-time counters are deliberate
  // exclusions. One number for all of them would hide which narrowed the pool.
  const costMiss: Record<CostMiss, number> = { none: 0, currency: 0, superseded: 0 };
  // Currency refusals are counted PER PRICE CURRENCY, and that split is not cosmetic. A book with two
  // currencies and cost data in one produces a large refusal count made almost entirely of entries the
  // single-currency rule below removes anyway. Reported as one number it reads as "N products lost their
  // cost", which is a finding that did not happen.
  const currencyRefusedBy = new Map<string, number>();
  let hasOneTimeCost = 0;
  let noOneTimeCost = 0;
  const matching: Array<{ row: Row; model: SellingModel }> = [];
  for (const row of sellable) {
    const model = models.get(str(row["ProductSellingModelId"]));
    if (!model) {
      unresolvedModels++;
      continue;
    }
    if (!(model.active && matches(input.revenueKind, model))) continue;
    if (addressable && !addressable.has(str(row["Product2Id"]))) {
      // Counted separately so `because` can say WHICH requirement dropped it — "not in any catalog" and
      // "shares its name with another catalogued product" are different findings about the org's data, and
      // only one of them is fixable by whoever completes the catalog.
      if (cataloguedIds?.has(str(row["Product2Id"]))) ambiguousName++;
      else notCatalogued++;
      continue;
    }
    // ── Cost, judged against THIS entry's own currency ──
    //
    // `row["CurrencyIsoCode"]` is the currency of the price about to be compared with the cost, which is
    // the invariant the lookup exists to hold. Passing the org's default here instead would reintroduce
    // exactly the cost-in-one-currency-against-price-in-another pairing it refuses.
    if (costFiltered) {
      const look = costEntryFor(rows, str(row["Product2Id"]), {
        ...(str(row["CurrencyIsoCode"]) ? { currency: str(row["CurrencyIsoCode"]) } : {}),
        ...(input.costAsOf ? { asOf: input.costAsOf } : {}),
        ...(input.oneTimeCostField ? { oneTimeCostField: input.oneTimeCostField } : {}),
      });
      if (!look.found) {
        costMiss[look.reason]++;
        if (look.reason === "currency") {
          const ccy = str(row["CurrencyIsoCode"]);
          currencyRefusedBy.set(ccy, (currencyRefusedBy.get(ccy) ?? 0) + 1);
        }
        continue;
      }
      if (input.requireCostedRecurring && look.entry.recurring <= 0) {
        // A row with `Cost = 0` is a FOUND entry, not a missing one — the field is required on the object,
        // so zero is the platform's way of saying "no recurring cost captured". Counted under `none`
        // because that is what it means for a margin.
        costMiss.none++;
        continue;
      }
      const carriesOneTime = look.entry.oneTime !== null && look.entry.oneTime !== 0;
      if (input.requireNoOneTimeCost && carriesOneTime) {
        hasOneTimeCost++;
        continue;
      }
      if (input.requireOneTimeCost && !carriesOneTime) {
        noOneTimeCost++;
        continue;
      }
    }
    matching.push({ row, model });
  }

  matching.sort((a, b) =>
    str(a.row["Product2.ProductCode"]).localeCompare(str(b.row["Product2.ProductCode"])),
  );

  // ── ONE currency, and ONE entry per product ──
  //
  // `count` has always been documented as "how many DISTINCT products", and the implementation was a
  // plain `slice`, which is not the same thing on this data: the same product appears once per
  // currency, so a sweep of 10 returned 5 products twice each and the platform refused the first
  // foreign-currency line. Both halves are needed — dedupe alone would still mix currencies across
  // products, and a currency filter alone would still return duplicates.
  // The key is the RAW value, empty string included. Mapping "no currency" to a placeholder and then
  // comparing against the raw field is how the first version of this filter excluded EVERY row on a
  // capture that carries no currency at all — caught by the existing selector tests, whose fixtures
  // have no such field. A capture without the field must not be filtered by it.
  const distinctByCurrency = new Map<string, Set<string>>();
  for (const m of matching) {
    const ccy = str(m.row["CurrencyIsoCode"]);
    const set = distinctByCurrency.get(ccy) ?? new Set<string>();
    set.add(str(m.row["Product2.ProductCode"]));
    distinctByCurrency.set(ccy, set);
  }
  // Widest first, then alphabetical — deterministic, so two runs choose the same currency.
  const currency =
    input.currency ??
    [...distinctByCurrency.entries()].sort(
      (a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]),
    )[0]?.[0] ??
    "";

  // Product Id → NAME, read from the capture the selection is already walking.
  //
  // A report is read by a business audience and a price-book entry row carries only the CODE — so every
  // step-5 row was labelled with a bare product code, which serves a developer and nobody else. The name
  // is in the capture already, so this is a lookup and not a query, and it stays true of the org captured.
  //
  // NOT a fallback for the code: both travel on the choice. The code is what a test and a catalog agree on
  // and what an etalon keys by; the name is what a person recognises.
  const productName = new Map<string, string>();
  for (const r of rows["products"] ?? []) {
    const id = str(r["Id"]);
    const nm = str(r["Name"]).trim();
    if (id && nm) productName.set(id, nm);
  }

  const seen = new Set<string>();
  const oneEach = matching.filter((m) => {
    if (currency && str(m.row["CurrencyIsoCode"]) !== currency) return false;
    const code = str(m.row["Product2.ProductCode"]);
    if (seen.has(code)) return false;
    seen.add(code);
    return true;
  });

  const attributeNotes: string[] = [];
  const chosen: ProductChoice[] = oneEach.slice(0, count).map(({ row, model }) => {
    const code = str(row["Product2.ProductCode"]);
    const resolved = requiredAttributesFor(rows, code, input.attributeValues ?? {});
    if (resolved.because) attributeNotes.push(resolved.because);
    return {
      productId: str(row["Product2Id"]),
      pricebookEntryId: str(row["Id"]),
      code,
      ...(productName.get(str(row["Product2Id"]))
        ? { name: productName.get(str(row["Product2Id"]))! }
        : {}),
      ...(num(row["UnitPrice"]) !== null ? { expectedUnitPrice: num(row["UnitPrice"])! } : {}),
      ...(input.discountPercent != null ? { discountPercent: input.discountPercent } : {}),
      ...(resolved.attributes.length ? { attributes: resolved.attributes } : {}),
      ...(resolved.unresolved.length ? { unresolvedAttributes: resolved.unresolved } : {}),
      expectedLineCount: bundleLineCountFor(rows, str(row["Product2Id"])),
      // Carried so `verifyProducts` can assert the line came back with the model we CHOSE, rather
      // than merely with some model set. That weaker check is what let a One-Time line pass.
      sellingModel: {
        id: model.id,
        name: model.name,
        type: model.type,
        recurring: isRecurring(model),
      },
    };
  });

  // The currency is STATED here, not left to be inferred from a line that happened to work. A quote
  // has one currency and this book has two, so "which one and why" is part of the choice.
  const ccyNote = input.currency
    ? ` · currency ${currency} (pinned)`
    : ` · currency ${currency} (widest: ${distinctByCurrency.get(currency)?.size ?? 0} distinct ` +
      `products; ${[...distinctByCurrency.keys()].length} currencies in this book)`;
  // Coverage honesty: a narrowed pool says so, and says WHICH requirement narrowed it. Same doctrine as
  // "compared 25 of 207" — if the universe shrank, the reader is told by how much and why.
  const uiNote =
    input.requireCatalogued || input.requireUniqueName
      ? ` · pool narrowed: ${notCatalogued} dropped as not in any catalog (unsellable by anyone)` +
        (input.requireUniqueName
          ? ` and ${ambiguousName} as sharing a name with another catalogued product (the catalog browser ` +
            `searches by NAME, so a shared name cannot be told apart — by this tool or by a person)`
          : "")
      : "";
  // Same doctrine as `uiNote`: a pool narrowed by cost says so, and says which reason narrowed it. The
  // window clause is stated even when it dropped nothing, because "not applied" and "applied and nothing
  // was superseded" are different facts and only one of them is a guarantee.
  const costNote = costFiltered
    ? ` · cost filter: ${costMiss.none} dropped with no recurring cost captured` +
      // Split by whether the refusal is in the currency this run actually priced in — but ONLY when there
      // is such a currency. With nothing left to price in, `currency` is empty and the split would claim
      // these entries "leave with the single-currency rule too", which is false: there was no choice for
      // them to lose. It is the same class as the rest of this note — a number that reads as a finding
      // that did not happen.
      (currency === ""
        ? costMiss.currency
          ? `, ${costMiss.currency} whose cost is stated in a different currency from their price ` +
            `(refused, never substituted)`
          : ""
        : (currencyRefusedBy.get(currency)
            ? `, ${currencyRefusedBy.get(currency)} in ${currency} whose cost is stated in another ` +
              `currency (refused, never substituted)`
            : "") +
          (costMiss.currency - (currencyRefusedBy.get(currency) ?? 0)
            ? `, ${costMiss.currency - (currencyRefusedBy.get(currency) ?? 0)} priced in a currency ` +
              `this run did not choose and having no cost in it (they leave with the single-currency ` +
              `rule too)`
            : "")) +
      (costMiss.superseded ? `, ${costMiss.superseded} whose cost entry is superseded` : "") +
      (hasOneTimeCost ? `, ${hasOneTimeCost} carrying an upfront cost as well` : "") +
      (noOneTimeCost
        ? `, ${noOneTimeCost} carrying NO upfront cost (this run wants dual-cost products)`
        : "") +
      (input.costAsOf
        ? ` · effective window applied as of ${input.costAsOf.toISOString()}`
        : ` · effective window NOT applied (no clock supplied)`)
    : "";
  const because =
    `${input.revenueKind} revenue · ${matching.length} of ${sellable.length} sellable ` +
    `entries in the resolved price book qualify · ${oneEach.length} distinct products after ` +
    `one-entry-per-product${ccyNote}` +
    uiNote +
    costNote +
    (unresolvedModels ? ` · ${unresolvedModels} skipped: selling model not in the capture` : "") +
    (attributeNotes.length ? ` · ${attributeNotes.join(" · ")}` : "");

  // Read off a SELLABLE entry rather than a chosen one: the name must still be reported when the
  // revenue-kind filter left nothing, and every entry in `sellable` is in the resolved book by
  // construction, so any of them answers the question.
  const pricebook = str(sellable[0]?.["Pricebook2.Name"]);

  return {
    chosen,
    sellable: sellable.length,
    matching: matching.length,
    unresolvedModels,
    currency,
    poolCurrencies: Object.fromEntries([...distinctByCurrency.entries()].map(([ccy, codes]) => [ccy, codes.size])),
    pricebook,
    available: oneEach.length,
    because,
  };
}

/**
 * Resolve ONE price-book entry — chosen by a human, not by role — into a `ProductChoice`.
 *
 * This exists because the browser form has a product picker, and a picker whose choice the run
 * ignores is a control that configures nothing. That exact defect was already found in this UI once
 * (a "Billing address" field the flow never read), so the rule is now explicit: if the form offers
 * the choice, the run makes it.
 *
 * It deliberately does NOT filter by revenue kind. `selectProducts` refuses a product of the wrong
 * kind because it is choosing on the caller's behalf and a silent wrong choice made every margin
 * assertion vacuous. Here a person has named the entry, and overriding them would be the same
 * defect from the other direction. What it does instead is STATE what was picked — including
 * `recurring: false` — so a run on a One-Time product is visibly a run that cannot measure margin,
 * rather than a green report that measured nothing.
 *
 * Returns `null` when the entry is not in the capture at all: the caller must say so rather than
 * fall back to a role-based choice, because "we ran something else instead" is the answer nobody
 * wants to discover from a report.
 */
export function resolveProductEntry(
  rows: CatalogRows,
  pricebookEntryId: string,
  input: { quantity?: number; discountPercent?: number; attributeValues?: Record<string, string> } = {},
): { chosen: ProductChoice; because: string } | null {
  const models = sellingModelsById(rows);
  const row = (rows["pbes"] ?? []).find((r) => str(r["Id"]) === pricebookEntryId);
  if (!row) return null;

  const model = models.get(str(row["ProductSellingModelId"]));
  const code = str(row["Product2.ProductCode"]);
  const price = num(row["UnitPrice"]);
  const recurring = model ? isRecurring(model) : false;
  const resolvedAttrs = requiredAttributesFor(rows, code, input.attributeValues ?? {});

  const chosen: ProductChoice = {
    productId: str(row["Product2Id"]),
    pricebookEntryId: str(row["Id"]),
    code,
    ...(input.quantity != null ? { quantity: input.quantity } : {}),
    ...(price !== null ? { expectedUnitPrice: price } : {}),
    ...(input.discountPercent != null ? { discountPercent: input.discountPercent } : {}),
    ...(resolvedAttrs.attributes.length ? { attributes: resolvedAttrs.attributes } : {}),
    ...(resolvedAttrs.unresolved.length ? { unresolvedAttributes: resolvedAttrs.unresolved } : {}),
    expectedLineCount: bundleLineCountFor(rows, str(row["Product2Id"])),
    ...(model
      ? { sellingModel: { id: model.id, name: model.name, type: model.type, recurring } }
      : {}),
  };

  // The warnings are part of the sentence, not a separate channel: this line goes into the run log
  // and the report header, which is where someone reading a surprising result will look first.
  const notes: string[] = [];
  if (!model) notes.push("its selling model is NOT in the capture, so step 5 cannot assert one");
  else if (!recurring) notes.push(`${model.type} — NOT recurring, so MRR is 0 and margin steps measure nothing`);
  if (row["IsActive"] !== true) notes.push("the entry is INACTIVE in this price book");
  if ((price ?? 0) <= 0) notes.push("it has no usable price, which fails as a pricing defect while being a catalog one");
  if (resolvedAttrs.because) notes.push(resolvedAttrs.because);

  return {
    chosen,
    because:
      `chosen by hand — ${code}` +
      (model ? ` on ${model.name}` : "") +
      (notes.length ? ` · ⚠ ${notes.join(" · ")}` : ""),
  };
}

/**
 * What a hand-picked SET of price-book entries resolves to.
 *
 * Width-agnostic, unlike `SelectionResult` — these are exactly the entries a person named, not a
 * measured slice of the catalog, so there is no "available" count to report alongside them.
 */
export interface HandPickedSelection {
  chosen: ProductChoice[];
  because: string;
  currency: string;
  pricebook: string;
}

/**
 * Resolve a hand-picked LIST of price-book entries — chosen by a person, not by role — into
 * `ProductChoice[]`, or a refusal naming exactly why.
 *
 * Originally written once for the bulk sweep's own picker (`rlm-run/src/bulk.ts`) and moved here so a
 * single multi-line quote could use the identical rule rather than a second copy that drifts — the same
 * reason `resolveProductEntry`, which this calls per entry, already lives in this module.
 *
 * Three checks that only matter for a SET, on top of what `resolveProductEntry` already proves for one
 * entry: every id must exist in this org's capture, all must belong to the price book the transaction
 * actually resolved (a quote created in one book cannot price lines from another), and all must share
 * one currency (a quote has one currency, and a priced comparison is scoped to it).
 */
export function resolveHandPickedProducts(
  rows: CatalogRows,
  ids: readonly string[],
  resolvedPricebookId: string,
  attributeValues: Record<string, string> = {},
): HandPickedSelection | { refused: string } {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return { refused: "no price-book entry was picked" };

  const byId = new Map((rows["pbes"] ?? []).map((r) => [str(r["Id"]), r]));
  const missing = unique.filter((id) => !byId.has(id));
  if (missing.length) {
    return {
      refused:
        `${missing.length} picked entr${missing.length === 1 ? "y is" : "ies are"} not in this ` +
        `org's capture (${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ", …" : ""}). ` +
        `The capture may predate the picker's page — re-run discovery and pick again.`,
    };
  }

  // ── The picked entries must live in the book the ORG resolved ──
  //
  // The form shows a price book and the run reads its own from the org. When they disagree the quote
  // is created in one book and its lines reference entries from another, which prices through
  // something nobody chose.
  const wrongBook = unique.filter((id) => str(byId.get(id)!["Pricebook2Id"]) !== resolvedPricebookId);
  if (wrongBook.length) {
    const theirs = [...new Set(wrongBook.map((id) => str(byId.get(id)!["Pricebook2.Name"]) || "(unnamed)"))];
    return {
      refused:
        `${wrongBook.length} of ${unique.length} picked entries belong to ${theirs.join(" / ")}, ` +
        `but this org resolves the transaction to a different price book. A quote created in one ` +
        `book cannot price lines from another. Pick entries from the resolved book.`,
    };
  }

  // ── One currency, or nothing ──
  const byCurrency = new Map<string, number>();
  for (const id of unique) {
    const ccy = str(byId.get(id)!["CurrencyIsoCode"]);
    byCurrency.set(ccy, (byCurrency.get(ccy) ?? 0) + 1);
  }
  if (byCurrency.size > 1) {
    const spread = [...byCurrency.entries()].map(([c, n]) => `${n} ${c || "(none)"}`).join(", ");
    return {
      refused:
        `the picked set spans ${byCurrency.size} currencies (${spread}). A quote has one currency ` +
        `and a priced baseline is compared within one, so a mixed set cannot be read. Pick one.`,
    };
  }

  const chosen: ProductChoice[] = [];
  const unresolved: string[] = [];
  for (const id of unique) {
    // Through the SAME resolver a single hand-picked entry uses, so a chosen entry becomes a choice by
    // one rule rather than a second local copy that drifts on the part that matters least visibly — the
    // selling model carried for `verifyProducts`, whose absence let a One-Time line pass a margin check.
    // `attributeValues` rides along the same way: a manual pick on ONE product of a hand-picked set must
    // not vanish just because the set has several.
    const one = resolveProductEntry(rows, id, { attributeValues });
    if (!one) {
      unresolved.push(id);
      continue;
    }
    chosen.push(one.chosen);
  }
  if (unresolved.length) {
    return {
      refused:
        `${unresolved.length} picked entr${unresolved.length === 1 ? "y" : "ies"} could not be ` +
        `resolved into a product choice (${unresolved.slice(0, 3).join(", ")}). This is a capture ` +
        `integrity problem, not a bad pick — re-run discovery.`,
    };
  }

  const currency = [...byCurrency.keys()][0] ?? "";
  const pricebook = str(byId.get(unique[0]!)!["Pricebook2.Name"]);
  const withoutModel = chosen.filter((c) => !c.sellingModel).length;
  return {
    chosen,
    currency,
    pricebook,
    because:
      `${chosen.length} product(s) chosen by hand · currency ${currency || "(none)"}` +
      (withoutModel ? ` · ⚠ ${withoutModel} without a selling model in the capture` : ""),
  };
}
