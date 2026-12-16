import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CatalogRows } from "@rlm/contracts";
import {
  configurableAttributesFor,
  costEntryFor,
  discountForTargetMargin,
  requiredAttributesFor,
  selectProducts,
} from "./select-products";

// Pure logic over captured rows, so these need no org — which is the point of lifting the rule out
// of the script. The shapes below are the ones a real capture carries (measured against a live org):
// `pbes` rows point at a selling model by Id, `sellingModels` rows declare the type and the term.

const BOOK = "01sAAA";
const OTHER_BOOK = "01sZZZ";

/** Selling models as the platform ships them: one of each type, plus the cadence each carries. */
const MODELS: CatalogRows["sellingModels"] = [
  { key: "Monthly", Id: "0jpEVER", Name: "Monthly", SellingModelType: "Evergreen", PricingTermUnit: "Months", Status: "Active" },
  { key: "One-Time", Id: "0jpONCE", Name: "One-Time", SellingModelType: "OneTime", PricingTermUnit: null, Status: "Active" },
  { key: "Annual", Id: "0jpTERM", Name: "Annual", SellingModelType: "TermDefined", PricingTermUnit: "Annual", Status: "Active" },
  { key: "Retired", Id: "0jpDEAD", Name: "Retired Monthly", SellingModelType: "Evergreen", PricingTermUnit: "Months", Status: "Inactive" },
];

function pbe(code: string, modelId: string, over: Record<string, unknown> = {}) {
  return {
    key: `${code}|${modelId}`,
    Id: `01u${code}`,
    Product2Id: `01t${code}`,
    "Product2.ProductCode": code,
    ProductSellingModelId: modelId,
    Pricebook2Id: BOOK,
    IsActive: true,
    UnitPrice: 10,
    ...over,
  };
}

const rows = (pbes: Record<string, unknown>[]): CatalogRows =>
  ({ pbes, sellingModels: MODELS }) as unknown as CatalogRows;

// ══ the defect this module exists to prevent ══

// THE regression. Alphabetically first was a One-Time product on the org this was found on, and the
// old rule took it — so MRR was 0 and every margin assertion downstream was vacuous.
test("recurring — a One-Time product is NOT chosen even when it sorts first", () => {
  const out = selectProducts(rows([pbe("AAA-1", "0jpONCE"), pbe("BBB-2", "0jpEVER")]), {
    pricebookId: BOOK,
    revenueKind: "recurring",
  });
  assert.equal(out.chosen.length, 1);
  assert.equal(out.chosen[0]!.code, "BBB-2", "the One-Time entry sorted first and must still be skipped");
  assert.equal(out.chosen[0]!.sellingModel?.recurring, true);
});

test("recurring — Evergreen and TermDefined both qualify; only OneTime does not", () => {
  const out = selectProducts(
    rows([pbe("A", "0jpEVER"), pbe("B", "0jpTERM"), pbe("C", "0jpONCE")]),
    { pricebookId: BOOK, revenueKind: "recurring", count: 9 },
  );
  assert.deepEqual(out.chosen.map((c) => c.code), ["A", "B"]);
});

// Both signals must agree. A model DECLARING itself recurring while carrying no cadence is not
// something to price a margin test on — MRR has nothing to be computed from.
test("recurring — a non-OneTime type with no pricing term unit is refused", () => {
  const broken = [
    { key: "x", Id: "0jpBROKE", Name: "Termless", SellingModelType: "Evergreen", PricingTermUnit: null, Status: "Active" },
  ];
  const out = selectProducts(
    { pbes: [pbe("A", "0jpBROKE")], sellingModels: broken } as unknown as CatalogRows,
    { pricebookId: BOOK, revenueKind: "recurring" },
  );
  assert.equal(out.chosen.length, 0, "type says recurring, data says no cadence — not selected");
  assert.equal(out.matching, 0);
});

test("one-time — expressible, not merely excluded", () => {
  const out = selectProducts(rows([pbe("A", "0jpEVER"), pbe("B", "0jpONCE")]), {
    pricebookId: BOOK,
    revenueKind: "one-time",
  });
  assert.deepEqual(out.chosen.map((c) => c.code), ["B"]);
  assert.equal(out.chosen[0]!.sellingModel?.recurring, false);
});

// ══ the filters that keep a failure about the right thing ══

test("only the resolved price book — a price in another book is not our price", () => {
  const out = selectProducts(
    rows([pbe("A", "0jpEVER", { Pricebook2Id: OTHER_BOOK }), pbe("B", "0jpEVER")]),
    { pricebookId: BOOK, revenueKind: "recurring" },
  );
  assert.deepEqual(out.chosen.map((c) => c.code), ["B"]);
  assert.equal(out.sellable, 1);
});

test("inactive entries and zero prices are not sellable", () => {
  const out = selectProducts(
    rows([
      pbe("A", "0jpEVER", { IsActive: false }),
      pbe("B", "0jpEVER", { UnitPrice: 0 }),
      pbe("C", "0jpEVER", { UnitPrice: null }),
      pbe("D", "0jpEVER"),
    ]),
    { pricebookId: BOOK, revenueKind: "recurring" },
  );
  assert.deepEqual(out.chosen.map((c) => c.code), ["D"]);
  assert.equal(out.sellable, 1);
});

// An inactive model is one the org will refuse on create, so offering it trades a loud refusal here
// for a confusing one from the API.
test("an inactive selling model is never a candidate", () => {
  const out = selectProducts(rows([pbe("A", "0jpDEAD"), pbe("B", "0jpEVER")]), {
    pricebookId: BOOK,
    revenueKind: "recurring",
  });
  assert.deepEqual(out.chosen.map((c) => c.code), ["B"]);
});

// A shrunken pool that reports itself as complete is how a selection silently narrows to nothing.
test("an entry whose selling model is missing from the capture is COUNTED, not silently dropped", () => {
  const out = selectProducts(rows([pbe("A", "0jpGHOST"), pbe("B", "0jpEVER")]), {
    pricebookId: BOOK,
    revenueKind: "recurring",
  });
  assert.equal(out.unresolvedModels, 1);
  assert.match(out.because, /selling model not in the capture/);
  assert.deepEqual(out.chosen.map((c) => c.code), ["B"]);
});

// ══ the contract with the caller ══

test("nothing qualifies → an empty choice, never a fallback to the wrong kind", () => {
  const out = selectProducts(rows([pbe("A", "0jpONCE")]), {
    pricebookId: BOOK,
    revenueKind: "recurring",
  });
  assert.deepEqual(out.chosen, [], "falling back to a One-Time product is the defect, not a rescue");
  assert.equal(out.sellable, 1);
  assert.equal(out.matching, 0);
});

test("deterministic — the same capture chooses the same products, in code order", () => {
  const shuffled = rows([pbe("C-3", "0jpEVER"), pbe("A-1", "0jpEVER"), pbe("B-2", "0jpEVER")]);
  const a = selectProducts(shuffled, { pricebookId: BOOK, revenueKind: "recurring", count: 2 });
  const b = selectProducts(shuffled, { pricebookId: BOOK, revenueKind: "recurring", count: 2 });
  assert.deepEqual(a.chosen.map((c) => c.code), ["A-1", "B-2"]);
  assert.deepEqual(a.chosen.map((c) => c.code), b.chosen.map((c) => c.code));
});

test("the choice carries what a write needs and what a check needs", () => {
  const out = selectProducts(rows([pbe("A", "0jpEVER", { UnitPrice: 5.4 })]), {
    pricebookId: BOOK,
    revenueKind: "recurring",
  });
  const c = out.chosen[0]!;
  assert.equal(c.productId, "01tA");
  assert.equal(c.pricebookEntryId, "01uA");
  assert.equal(c.expectedUnitPrice, 5.4, "so a moved price is a finding, not a surprise");
  assert.deepEqual(c.sellingModel, {
    id: "0jpEVER",
    name: "Monthly",
    type: "Evergreen",
    recurring: true,
  });
});

test("`because` states the rule and the pool it left, for the run header", () => {
  const out = selectProducts(rows([pbe("A", "0jpEVER"), pbe("B", "0jpONCE")]), {
    pricebookId: BOOK,
    revenueKind: "recurring",
  });
  assert.match(out.because, /recurring revenue · 1 of 2 sellable/);
});

test("an empty capture yields nothing and does not throw", () => {
  const out = selectProducts({} as CatalogRows, { pricebookId: BOOK, revenueKind: "recurring" });
  assert.deepEqual(out.chosen, []);
  assert.equal(out.sellable, 0);
});

// ══════════════════════════════════════════════════════════
// ── COST — the filter, and the discount solved backwards ───
// ══════════════════════════════════════════════════════════
//
// Every one of these is offline over captured rows, which is the point: a margin assertion that passes
// while measuring nothing is invisible against a real org and obvious here.

const ONE_TIME_FIELD = "Upfront_Cost__c";

/** A cost entry as `CostBookEntry` carries it. `over` adds a currency, a window or the custom field. */
function cost(code: string, recurring: number, over: Record<string, unknown> = {}) {
  return { key: `CB|${code}`, ProductId: `01t${code}`, Cost: recurring, ...over };
}

const withCosts = (pbes: Record<string, unknown>[], costs: Record<string, unknown>[]): CatalogRows =>
  ({ pbes, sellingModels: MODELS, costBookEntries: costs }) as unknown as CatalogRows;

test("cost filter — an uncosted product is dropped, and the note says WHY", () => {
  // The defect: a margin over zero cost is 100% however the quote is priced, so an uncosted product
  // makes every downstream margin assertion vacuous.
  const out = selectProducts(
    withCosts([pbe("AAA-1", "0jpEVER"), pbe("BBB-2", "0jpEVER")], [cost("BBB-2", 4)]),
    { pricebookId: BOOK, revenueKind: "recurring", requireCostedRecurring: true, count: 5 },
  );
  assert.deepEqual(
    out.chosen.map((c) => c.code),
    ["BBB-2"],
  );
  assert.match(out.because, /cost filter: 1 dropped with no recurring cost captured/);
});

test("cost filter — Cost = 0 is a FOUND entry that still fails the filter, not a missing one", () => {
  // `Cost` is required on the object, so zero is the platform saying "no recurring cost captured".
  const out = selectProducts(withCosts([pbe("AAA-1", "0jpEVER")], [cost("AAA-1", 0)]), {
    pricebookId: BOOK,
    revenueKind: "recurring",
    requireCostedRecurring: true,
  });
  assert.deepEqual(out.chosen, []);
  assert.match(out.because, /1 dropped with no recurring cost captured/);
});

test("cost filter — a cost in another currency is REFUSED, never substituted", () => {
  // Same class of error as diffing a baseline in one currency against a capture in another. The cost
  // must be stated in the currency of the price it will be compared with.
  const out = selectProducts(
    withCosts(
      [pbe("AAA-1", "0jpEVER", { CurrencyIsoCode: "XTS" })],
      [cost("AAA-1", 4, { CurrencyIsoCode: "XTP" })],
    ),
    { pricebookId: BOOK, revenueKind: "recurring", requireCostedRecurring: true },
  );
  assert.deepEqual(out.chosen, []);
  // The EMPTY-currency branch of the note: nothing survived, so the run has no currency of its own, and
  // the wording must not claim these entries "leave with the single-currency rule too" — there was no
  // choice for them to lose.
  assert.match(
    out.because,
    /1 whose cost is stated in a different currency from their price \(refused, never substituted\)/,
  );
  assert.equal(/single-currency rule too/.test(out.because), false);
});

test("cost filter — with a surviving product the refusal is reported IN that currency", () => {
  // The other branch: once a currency is chosen, a refusal in it is a real loss of cost coverage and is
  // named with the currency, while a refusal in the currency this run did not choose is attributed to the
  // single-currency rule instead. Two different facts, and one number for both would report a finding
  // that did not happen.
  const out = selectProducts(
    withCosts(
      [
        pbe("AAA-1", "0jpEVER", { CurrencyIsoCode: "XTS" }),
        pbe("BBB-2", "0jpEVER", { CurrencyIsoCode: "XTS" }),
      ],
      [cost("AAA-1", 4, { CurrencyIsoCode: "XTP" }), cost("BBB-2", 4, { CurrencyIsoCode: "XTS" })],
    ),
    { pricebookId: BOOK, revenueKind: "recurring", requireCostedRecurring: true, count: 5 },
  );
  assert.deepEqual(
    out.chosen.map((c) => c.code),
    ["BBB-2"],
  );
  assert.match(out.because, /1 in XTS whose cost is stated in another currency/);
});

test("cost filter — a capture with NO currency on costs is not filtered to nothing by it", () => {
  // Measured failure of the same shape elsewhere in this file: a raw field compared against a
  // placeholder excluded every row on a capture that did not carry the field. Absent means "cannot
  // filter", not "no match".
  const out = selectProducts(
    withCosts([pbe("AAA-1", "0jpEVER", { CurrencyIsoCode: "XTS" })], [cost("AAA-1", 4)]),
    { pricebookId: BOOK, revenueKind: "recurring", requireCostedRecurring: true },
  );
  assert.deepEqual(
    out.chosen.map((c) => c.code),
    ["AAA-1"],
  );
});

test("cost filter — a superseded cost entry is dropped, and the live one is chosen", () => {
  const asOf = new Date("2026-08-05T00:00:00Z");
  const out = selectProducts(
    withCosts(
      [pbe("AAA-1", "0jpEVER"), pbe("BBB-2", "0jpEVER")],
      [
        cost("AAA-1", 4, { EffectiveFrom: "2026-01-01T00:00:00Z", EffectiveTo: "2026-06-01T00:00:00Z" }),
        cost("BBB-2", 7, { EffectiveFrom: "2026-01-01T00:00:00Z" }),
      ],
    ),
    {
      pricebookId: BOOK,
      revenueKind: "recurring",
      requireCostedRecurring: true,
      costAsOf: asOf,
      count: 5,
    },
  );
  assert.deepEqual(
    out.chosen.map((c) => c.code),
    ["BBB-2"],
    "an open-ended window is live; one that closed in June is not",
  );
  assert.match(out.because, /1 whose cost entry is superseded/);
  assert.match(out.because, /effective window applied as of 2026-08-05T00:00:00\.000Z/);
});

test("cost filter — with NO clock the window is not applied, and the note SAYS so", () => {
  // "Not applied" and "applied and nothing was superseded" are different facts, and only one of them is
  // a guarantee. A silent absence would read as the stronger one.
  const out = selectProducts(
    withCosts(
      [pbe("AAA-1", "0jpEVER")],
      [cost("AAA-1", 4, { EffectiveTo: "2020-01-01T00:00:00Z" })],
    ),
    { pricebookId: BOOK, revenueKind: "recurring", requireCostedRecurring: true },
  );
  assert.deepEqual(
    out.chosen.map((c) => c.code),
    ["AAA-1"],
    "a long-closed window is ignored when no clock was supplied",
  );
  assert.match(out.because, /effective window NOT applied \(no clock supplied\)/);
});

test("cost filter — requireOneTimeCost ALONE filters, rather than passing everything", () => {
  // Prior art gated the cost lookup on the other two flags only, so this one on its own never reached it:
  // the pool came back unfiltered and `because` said nothing about cost. It never showed because the flag
  // was only ever passed alongside `requireCostedRecurring`. A flag whose whole purpose is to stop a
  // check passing vacuously must not itself be capable of doing so.
  const out = selectProducts(
    withCosts(
      [pbe("AAA-1", "0jpEVER"), pbe("BBB-2", "0jpEVER")],
      [cost("AAA-1", 4), cost("BBB-2", 4, { [ONE_TIME_FIELD]: 120 })],
    ),
    {
      pricebookId: BOOK,
      revenueKind: "recurring",
      requireOneTimeCost: true,
      oneTimeCostField: ONE_TIME_FIELD,
      count: 5,
    },
  );
  assert.deepEqual(
    out.chosen.map((c) => c.code),
    ["BBB-2"],
    "only the dual-cost product survives",
  );
  assert.match(out.because, /1 carrying NO upfront cost \(this run wants dual-cost products\)/);
});

test("cost filter — requireNoOneTimeCost is the mirror, and 0 counts as no upfront cost", () => {
  const out = selectProducts(
    withCosts(
      [pbe("AAA-1", "0jpEVER"), pbe("BBB-2", "0jpEVER")],
      [cost("AAA-1", 4, { [ONE_TIME_FIELD]: 0 }), cost("BBB-2", 4, { [ONE_TIME_FIELD]: 120 })],
    ),
    {
      pricebookId: BOOK,
      revenueKind: "recurring",
      requireNoOneTimeCost: true,
      oneTimeCostField: ONE_TIME_FIELD,
      count: 5,
    },
  );
  assert.deepEqual(
    out.chosen.map((c) => c.code),
    ["AAA-1"],
  );
  assert.match(out.because, /1 carrying an upfront cost as well/);
});

test("cost filter — a one-time flag without the field NAME refuses by name", () => {
  // Answering it anyway would pass every product for one flag and reject every product for the other,
  // both silently.
  assert.throws(
    () =>
      selectProducts(withCosts([pbe("AAA-1", "0jpEVER")], [cost("AAA-1", 4)]), {
        pricebookId: BOOK,
        revenueKind: "recurring",
        requireNoOneTimeCost: true,
      }),
    /need oneTimeCostField/,
  );
});

test("cost filter — the two one-time flags together are refused as contradictory", () => {
  assert.throws(
    () =>
      selectProducts(withCosts([pbe("AAA-1", "0jpEVER")], [cost("AAA-1", 4)]), {
        pricebookId: BOOK,
        revenueKind: "recurring",
        requireNoOneTimeCost: true,
        requireOneTimeCost: true,
        oneTimeCostField: ONE_TIME_FIELD,
      }),
    /contradictory/,
  );
});

test("cost filter — asking for NO cost filter leaves the note silent", () => {
  // The control: without a flag there must be no cost clause at all, or the note would claim a filter
  // that never ran.
  const out = selectProducts(withCosts([pbe("AAA-1", "0jpEVER")], []), {
    pricebookId: BOOK,
    revenueKind: "recurring",
  });
  assert.equal(/cost filter/.test(out.because), false);
});

// ══ solving the discount backwards from a target margin ══

test("discountForTargetMargin — the solved discount ACTUALLY produces the target margin", () => {
  // A round trip, not a restatement of the formula: solve for the discount, then compute the margin the
  // way a reader would and assert it is the target. This is what makes the algebra a measurement.
  for (const [list, cost, target] of [
    [10, 4, 50],
    [199.99, 37.5, 65],
    // Near the boundary on purpose: cost is 99% of list, so the only reachable margin is a thin one and
    // the solved discount is correspondingly tiny. A formula that drifts shows up here first.
    [100, 99, 0.5],
  ] as const) {
    const s = discountForTargetMargin(list, cost, target);
    assert.equal(s.ok, true, `expected a solution for list ${list} / cost ${cost} / target ${target}%`);
    if (!s.ok) continue;
    const net = list * (1 - s.discountPercent / 100);
    const margin = ((net - cost) / net) * 100;
    assert.ok(
      Math.abs(margin - target) < 0.05,
      `solved ${s.discountPercent}% → margin ${margin.toFixed(3)}%, wanted ${target}%`,
    );
  }
});

test("discountForTargetMargin — scale-invariant, so one product across many locations still holds", () => {
  // Quantity multiplies numerator and denominator alike, which is the property that lets a per-unit
  // figure stand for the quote's margin. Asserted rather than assumed, because the whole use of this
  // function depends on it.
  const one = discountForTargetMargin(10, 4, 50);
  const many = discountForTargetMargin(10 * 250, 4 * 250, 50);
  assert.deepEqual(one, many);
});

test("discountForTargetMargin — zero cost REFUSES instead of returning a 100% discount", () => {
  // The arithmetic makes it obvious why: with no cost, margin is 100% at any discount, so the solution
  // is d = 1 — a net price of zero and a line that measures nothing. A clamp here would have produced
  // exactly the green-but-vacuous run the cost filter exists to prevent.
  const s = discountForTargetMargin(10, 0, 50);
  assert.equal(s.ok, false);
  if (s.ok) return;
  assert.equal(s.reason, "no-cost");
  assert.match(s.detail, /margin is 100% at any discount/);
});

test("discountForTargetMargin — a target at or above 100% refuses rather than dividing by zero", () => {
  for (const target of [100, 100.1, 250]) {
    const s = discountForTargetMargin(10, 4, target);
    assert.equal(s.ok, false, `${target}% must refuse`);
    if (!s.ok) assert.equal(s.reason, "target-too-high");
  }
});

test("discountForTargetMargin — a target needing a MARKUP says so, with the number", () => {
  // cost above what the target allows: the honest answer is that no discount reaches it. Returning a
  // negative "discount" would be written to the field as an uplift nobody asked for.
  const s = discountForTargetMargin(10, 9, 50);
  assert.equal(s.ok, false);
  if (s.ok) return;
  assert.equal(s.reason, "needs-markup");
  assert.match(s.detail, /needs a MARKUP of 80\.0%/);
});

test("discountForTargetMargin — a free line refuses, without leaning on the caller's filter", () => {
  // `selectProducts` already excludes `UnitPrice <= 0`, but a pure function must not depend silently on
  // a caller's invariant.
  for (const list of [0, -1]) {
    const s = discountForTargetMargin(list, 4, 50);
    assert.equal(s.ok, false);
    if (!s.ok) assert.equal(s.reason, "no-price");
  }
});

// ══ costEntryFor — one reader, and it names WHY it found nothing ══

test("costEntryFor — the three misses are distinct findings, never one number", () => {
  const rowsWith = (costs: Record<string, unknown>[]) =>
    ({ pbes: [], sellingModels: MODELS, costBookEntries: costs }) as unknown as CatalogRows;

  const none = costEntryFor(rowsWith([]), "01tAAA-1");
  assert.equal(none.found, false);
  if (!none.found) assert.equal(none.reason, "none");

  const wrongCcy = costEntryFor(rowsWith([cost("AAA-1", 4, { CurrencyIsoCode: "XTP" })]), "01tAAA-1", {
    currency: "XTS",
  });
  assert.equal(wrongCcy.found, false);
  if (!wrongCcy.found) assert.equal(wrongCcy.reason, "currency");

  const old = costEntryFor(
    rowsWith([cost("AAA-1", 4, { EffectiveTo: "2020-01-01T00:00:00Z" })]),
    "01tAAA-1",
    { asOf: new Date("2026-08-05T00:00:00Z") },
  );
  assert.equal(old.found, false);
  if (!old.found) assert.equal(old.reason, "superseded");
});

test("costEntryFor — with overlapping live entries the LATEST start wins, deterministically", () => {
  // More than one survivor means the platform's own no-overlap guarantee did not hold, or the capture
  // spans two books. Arbitrary would be "whichever the query returned"; this is the one a repricing
  // intends, and two calls agree.
  const rowsWith = ({
    pbes: [],
    sellingModels: MODELS,
    costBookEntries: [
      cost("AAA-1", 4, { EffectiveFrom: "2026-01-01T00:00:00Z" }),
      cost("AAA-1", 9, { EffectiveFrom: "2026-07-01T00:00:00Z" }),
    ],
  }) as unknown as CatalogRows;
  const at = { asOf: new Date("2026-08-05T00:00:00Z") };
  const first = costEntryFor(rowsWith, "01tAAA-1", at);
  assert.equal(first.found, true);
  if (first.found) assert.equal(first.entry.recurring, 9, "the later generation is the live one");
  assert.deepEqual(costEntryFor(rowsWith, "01tAAA-1", at), first);
});

test("costEntryFor — oneTime is null until a field NAME is supplied, never guessed", () => {
  // Zone A may know that a one-time cost exists; it may not know what this client called the field.
  const rowsWith = ({
    pbes: [],
    sellingModels: MODELS,
    costBookEntries: [cost("AAA-1", 4, { [ONE_TIME_FIELD]: 120 })],
  }) as unknown as CatalogRows;

  const blind = costEntryFor(rowsWith, "01tAAA-1");
  assert.equal(blind.found, true);
  if (blind.found) assert.equal(blind.entry.oneTime, null, "the value is there and unread by design");

  const told = costEntryFor(rowsWith, "01tAAA-1", { oneTimeCostField: ONE_TIME_FIELD });
  assert.equal(told.found, true);
  if (told.found) assert.equal(told.entry.oneTime, 120);
});

// ══ requiredAttributesFor — measured against a real capture's shapes ══
//
// The shapes below are the ones a real capture carries. Two facts drive every test here:
//
//   `attributes` is product-level, `classAttributes` is keyed by the product's classification
//   (`BasedOn.Code`) — and a picklist value has TWO forms. `Value` is what the record stores;
//   `DisplayValue` is what a Configure panel renders. Measured on one org, 48 of 135 values differ:
//   `"2000Mbps"` → `"2000 Mbps"`, `"100000"` → `"100 GB"`, `"PERC"` → `"Passivated Emitter and Rear
//   Cell"`. So a resolver that returns ONE string is right for at most one door, and the last example
//   is why no normaliser can stand in for reading the second column.

function attrRow(productCode: string, attrCode: string, over: Record<string, unknown> = {}) {
  return {
    key: `${productCode}|${attrCode}`,
    "AttributeDefinition.Code": attrCode,
    IsRequired: true,
    IsReadOnly: false,
    AttributeNameOverride: null,
    DefaultValue: null,
    ...over,
  };
}

function classAttrRow(classCode: string, attrCode: string, over: Record<string, unknown> = {}) {
  return {
    key: `${classCode}|${attrCode}`,
    "AttributeDefinition.Code": attrCode,
    IsRequired: true,
    IsReadOnly: false,
    AttributeNameOverride: null,
    DefaultValue: null,
    ...over,
  };
}

function definitionRow(code: string, over: Record<string, unknown> = {}) {
  return { key: code, Code: code, Label: code, Name: code, "Picklist.Name": null, ...over };
}

function picklistValueRow(picklistCode: string, code: string, over: Record<string, unknown> = {}) {
  return {
    key: `${picklistCode}|${code}`,
    "Picklist.Name": picklistCode,
    Code: code,
    Value: code,
    DisplayValue: code,
    IsDefault: false,
    Status: "Active",
    ...over,
  };
}

/** A picklist-typed attribute whose stored and shown forms deliberately DIFFER — the whole subject. */
const bandwidth = {
  attributeDefinitions: [definitionRow("SPEED", { "Picklist.Name": "PL-BW", Label: "Upload Speed" })],
  picklistValues: [
    picklistValueRow("PL-BW", "PLV-SLOW", { Value: "50Mbps", DisplayValue: "50 Mbps" }),
    picklistValueRow("PL-BW", "PLV-FAST", { Value: "2000Mbps", DisplayValue: "2000 Mbps" }),
  ],
};

test("requiredAttributesFor — no required attributes at all is a real, empty answer", () => {
  const out = requiredAttributesFor({} as unknown as CatalogRows, "P1");
  assert.deepEqual(out, { attributes: [], unresolved: [], because: "" });
});

test("requiredAttributesFor — a DefaultValue is resolved THROUGH the picklist to both forms", () => {
  // The defect this replaces: `DefaultValue` carries the STORED form, and handing it to a picklist
  // control searched the dropdown for `"2000Mbps"` when the only option reads `"2000 Mbps"`. Measured
  // on one org, that was 7 of 37 products with required attributes — all of them on this one path,
  // which is also the commonest one (51 of 63 required attributes took it).
  const rows = {
    attributes: [attrRow("P1", "SPEED", { DefaultValue: "2000Mbps" })],
    ...bandwidth,
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "SPEED", label: "Upload Speed", stored: "2000Mbps", shown: "2000 Mbps", source: "default" },
  ]);
  assert.equal(out.unresolved.length, 0);
  // Both forms are reported, because "we chose 2000 Mbps" and "the record holds 2000Mbps" are two
  // different claims and a reader needs to see them agree.
  assert.ok(out.because.includes("2000 Mbps"), out.because);
  assert.ok(out.because.includes("stored 2000Mbps"), out.because);
});

test("requiredAttributesFor — a DefaultValue its own picklist does not offer REFUSES, and names the offer", () => {
  // An org fact that is wrong about itself: the default points at a value the picklist has no row for.
  // Typing it anyway would fail at the control with "no such option" and blame the selector, so it is
  // reported here — with the list, which is the one thing that lets a reader fix it.
  const rows = {
    attributes: [attrRow("P1", "SPEED", { DefaultValue: "9000Mbps" })],
    ...bandwidth,
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.equal(out.attributes.length, 0);
  assert.equal(out.unresolved.length, 1);
  assert.ok(out.unresolved[0]!.includes('DefaultValue "9000Mbps"'), out.unresolved[0]);
  assert.ok(out.unresolved[0]!.includes('"2000 Mbps"'), out.unresolved[0]);
});

test("requiredAttributesFor — a NON-picklist attribute has nothing to translate, so both forms are the raw value", () => {
  // Text, Number, Date, Currency, Percent, Checkbox: `Picklist.Name` is null and there are no rows to
  // join to. The raw value is what the record stores AND what a plain field is filled with.
  const rows = {
    attributes: [attrRow("P1", "PORTS", { DefaultValue: "4" })],
    attributeDefinitions: [definitionRow("PORTS", { Label: "LAN Ports" })],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "PORTS", label: "LAN Ports", stored: "4", shown: "4", source: "default" },
  ]);
});

test("requiredAttributesFor — no default: the picklist value flagged IsDefault, in both forms", () => {
  const rows = {
    attributes: [attrRow("P1", "STORAGE")],
    attributeDefinitions: [definitionRow("STORAGE", { "Picklist.Name": "PL-STORAGE", Label: "Storage" })],
    picklistValues: [
      picklistValueRow("PL-STORAGE", "128MB", { Value: "128", DisplayValue: "128 MB" }),
      picklistValueRow("PL-STORAGE", "256MB", { Value: "256", DisplayValue: "256 MB", IsDefault: true }),
    ],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "STORAGE", label: "Storage", stored: "256", shown: "256 MB", source: "picklist-default" },
  ]);
});

test("requiredAttributesFor — no default anywhere: the first ACTIVE picklist value, by Code, deterministically", () => {
  const rows = {
    attributes: [attrRow("P1", "COLOR")],
    attributeDefinitions: [definitionRow("COLOR", { "Picklist.Name": "PL-COLOR" })],
    picklistValues: [
      picklistValueRow("PL-COLOR", "Z-RED", { Value: "red", DisplayValue: "Red" }),
      picklistValueRow("PL-COLOR", "A-BLUE", { Value: "blue", DisplayValue: "Blue" }),
      picklistValueRow("PL-COLOR", "M-DEAD", { DisplayValue: "Discontinued", Status: "Inactive" }),
    ],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "COLOR", label: "COLOR", stored: "blue", shown: "Blue", source: "picklist-first" },
  ]);
  assert.ok(out.because.includes("ARBITRARY"), out.because);
});

test("requiredAttributesFor — a picklist row with no Value falls back to its Code for the STORED form", () => {
  // `Value` is nillable on `AttributePicklistValue`; `Code` is not. A row carrying only a code must
  // still produce a usable stored form rather than an empty string that would assert vacuously later.
  const rows = {
    attributes: [attrRow("P1", "TIER")],
    attributeDefinitions: [definitionRow("TIER", { "Picklist.Name": "PL-TIER" })],
    picklistValues: [picklistValueRow("PL-TIER", "GOLD", { Value: null, DisplayValue: "Gold tier" })],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "TIER", label: "TIER", stored: "GOLD", shown: "Gold tier", source: "picklist-first" },
  ]);
});

test("requiredAttributesFor — classification-inherited attributes are found through BasedOn.Code", () => {
  const rows = {
    products: [{ ProductCode: "P1", "BasedOn.Code": "CLASS-MOBILE" }],
    classAttributes: [classAttrRow("CLASS-MOBILE", "BRAND", { DefaultValue: "Acme" })],
    attributeDefinitions: [definitionRow("BRAND")],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "BRAND", label: "BRAND", stored: "Acme", shown: "Acme", source: "default" },
  ]);
});

test("requiredAttributesFor — a product-level override wins over the same code inherited from its class", () => {
  const rows = {
    products: [{ ProductCode: "P1", "BasedOn.Code": "CLASS-MOBILE" }],
    classAttributes: [classAttrRow("CLASS-MOBILE", "BRAND", { DefaultValue: "Generic" })],
    attributes: [attrRow("P1", "BRAND", { DefaultValue: "Acme" })],
    attributeDefinitions: [definitionRow("BRAND")],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "BRAND", label: "BRAND", stored: "Acme", shown: "Acme", source: "default" },
  ]);
});

test("requiredAttributesFor — a product-level override can relieve a class-inherited REQUIRED down to optional", () => {
  // The bug this pins: `onProduct` used to be filtered to `IsRequired: true` rows BEFORE the
  // product-wins-a-collision merge, so a product-level row overriding requiredness DOWN to `false`
  // never entered the merge at all — the class-level `IsRequired: true` row won by default, exactly
  // backward from "product-level wins a code collision". Measured live: a fixed-spec hardware product
  // whose CPE Type/Demo Behaviour/LAN Ports are all `IsRequired: false` at the product level (their
  // classification says `true`) was reported as needing 3 required attributes it does not have, and a
  // run tried to open a Configure panel for a product that was never supposed to need one.
  const rows = {
    products: [{ ProductCode: "P1", "BasedOn.Code": "CLASS-CPE" }],
    classAttributes: [classAttrRow("CLASS-CPE", "BRAND", { IsRequired: true })],
    attributes: [attrRow("P1", "BRAND", { IsRequired: false })],
    attributeDefinitions: [definitionRow("BRAND")],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, []);
  assert.deepEqual(out.unresolved, []);
});

test("requiredAttributesFor — a product-level override can ADD a requirement its class does not have", () => {
  // The mirror direction, so the fix is not just "nothing is ever required" — a product-level row is
  // still read even when its own class-level counterpart says `IsRequired: false` (or has none at all).
  const rows = {
    products: [{ ProductCode: "P1", "BasedOn.Code": "CLASS-CPE" }],
    classAttributes: [classAttrRow("CLASS-CPE", "BRAND", { IsRequired: false })],
    attributes: [attrRow("P1", "BRAND", { IsRequired: true, DefaultValue: "Acme" })],
    attributeDefinitions: [definitionRow("BRAND")],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "BRAND", label: "BRAND", stored: "Acme", shown: "Acme", source: "default" },
  ]);
});

test("requiredAttributesFor — READ-ONLY required attributes are excluded, and SAID rather than dropped", () => {
  // `IsRequired: true, IsReadOnly: true` is the platform fixing the value itself: the panel offers no
  // control, so a step trying to set it fails at something nobody asked for. Measured on one org this
  // takes the required set from 63 to 37. Counted out loud, because "nothing to set" and "we did not
  // look" must not read alike.
  const rows = {
    attributes: [
      attrRow("P1", "SPEED", { DefaultValue: "50Mbps" }),
      attrRow("P1", "FIXED", { IsReadOnly: true, DefaultValue: "whatever" }),
    ],
    ...bandwidth,
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.equal(out.attributes.length, 1);
  assert.equal(out.attributes[0]!.code, "SPEED");
  assert.ok(out.because.includes("1 more READ-ONLY"), out.because);

  // And when EVERY required attribute is read-only, the answer is empty but not silent.
  const allFixed = {
    attributes: [attrRow("P1", "FIXED", { IsReadOnly: true })],
  } as unknown as CatalogRows;
  const none = requiredAttributesFor(allFixed, "P1");
  assert.equal(none.attributes.length, 0);
  assert.ok(none.because.includes("READ-ONLY"), none.because);
});

test("requiredAttributesFor — the engagement's value BEATS an arbitrary pick, and may name any of the three columns", () => {
  // Asked first, deliberately. It used to be asked last — after the arbitrary pick — which made it
  // unreachable: measured on one org, 0 of 37 required attributes ever got that far, so the one escape
  // hatch an engagement has could not be exercised and the products taking an arbitrary value could not
  // be pinned. `source` still records that the value was pinned rather than read.
  const rows = {
    attributes: [attrRow("P1", "SPEED")],
    ...bandwidth,
  } as unknown as CatalogRows;

  // Without help it takes the first active row, arbitrarily.
  assert.equal(requiredAttributesFor(rows, "P1").attributes[0]!.stored, "2000Mbps");

  // Named by its STORED form.
  const byStored = requiredAttributesFor(rows, "P1", { "P1|SPEED": "50Mbps" });
  assert.deepEqual(byStored.attributes, [
    { code: "SPEED", label: "Upload Speed", stored: "50Mbps", shown: "50 Mbps", source: "provided" },
  ]);
  // …by the CODE a reader saw in catalog.json…
  assert.deepEqual(requiredAttributesFor(rows, "P1", { "P1|SPEED": "PLV-SLOW" }).attributes[0], {
    code: "SPEED",
    label: "Upload Speed",
    stored: "50Mbps",
    shown: "50 Mbps",
    source: "provided",
  });
  // …or by the LABEL they read on screen. All three resolve to the same row.
  assert.deepEqual(requiredAttributesFor(rows, "P1", { "P1|SPEED": "50 Mbps" }).attributes[0], {
    code: "SPEED",
    label: "Upload Speed",
    stored: "50Mbps",
    shown: "50 Mbps",
    source: "provided",
  });
});

test("requiredAttributesFor — a supplied value the picklist does not offer REFUSES rather than being typed", () => {
  const rows = {
    attributes: [attrRow("P1", "SPEED")],
    ...bandwidth,
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1", { "P1|SPEED": "1 Gbps" });
  assert.equal(out.attributes.length, 0);
  assert.equal(out.unresolved.length, 1);
  assert.ok(out.unresolved[0]!.includes("scenario.attributeValues"), out.unresolved[0]);
  assert.ok(out.unresolved[0]!.includes('"50 Mbps"'), out.unresolved[0]);
});

test("requiredAttributesFor — nothing anywhere: UNRESOLVED, and a scenario value answers it", () => {
  const rows = { attributes: [attrRow("P1", "SERIAL")] } as unknown as CatalogRows;

  const blind = requiredAttributesFor(rows, "P1");
  assert.equal(blind.attributes.length, 0);
  assert.deepEqual(blind.unresolved, ["SERIAL (P1|SERIAL)"]);
  assert.ok(blind.because.includes("1 UNRESOLVED"), blind.because);

  // No picklist to join to, so the supplied string is both forms.
  const told = requiredAttributesFor(rows, "P1", { "P1|SERIAL": "SN-001" });
  assert.deepEqual(told.attributes, [
    { code: "SERIAL", label: "SERIAL", stored: "SN-001", shown: "SN-001", source: "provided" },
  ]);
  assert.equal(told.unresolved.length, 0);
});

// ══ a bundle's line count, read from the capture's `components` axis ══
//
// `expectedLineCount` is what the Configure panel creates for ONE product: itself plus every component
// that is BOTH required and default (the platform adds those without asking). An optional component is a
// choice nobody made, so it is not counted; a component that is itself a bundle recurses; a malformed
// circular graph terminates rather than looping.

test("expectedLineCount — a plain product is 1; a bundle counts its required DEFAULT components, recursively", () => {
  const component = (parent: string, child: string, over: Record<string, unknown> = {}) => ({
    key: `${parent}|${child}`,
    ParentProductId: `01t${parent}`,
    ChildProductId: `01t${child}`,
    IsDefaultComponent: true,
    IsComponentRequired: true,
    ...over,
  });
  const catalog = {
    ...rows([pbe("PLAIN", "0jpEVER"), pbe("BUN", "0jpEVER"), pbe("NEST", "0jpEVER"), pbe("LOOP", "0jpEVER")]),
    components: [
      component("BUN", "C1"),
      component("BUN", "C2"),
      component("BUN", "C3", { IsComponentRequired: false }), // optional — a choice nobody made
      component("BUN", "C4", { IsDefaultComponent: false }), // required but not pre-selected — the same
      component("NEST", "BUN"), // a component that is itself a bundle
      component("LOOP", "LOOP2"),
      component("LOOP2", "LOOP"), // a malformed circular graph
    ],
  } as unknown as CatalogRows;
  const out = selectProducts(catalog, { pricebookId: BOOK, revenueKind: "recurring", count: 9 });
  const by = Object.fromEntries(out.chosen.map((c) => [c.code, c.expectedLineCount]));
  assert.equal(by["PLAIN"], 1);
  assert.equal(by["BUN"], 3, "itself + C1 + C2; C3 and C4 are choices, not defaults");
  assert.equal(by["NEST"], 4, "itself + the bundle it carries + that bundle's two components");
  assert.equal(by["LOOP"], 3, "terminates: LOOP + LOOP2 + the revisited node counted once as a leaf, never a loop");
});

// ══ configurableAttributesFor — the manual attribute picker's data ══

test("configurableAttributesFor — a REQUIRED attribute reuses requiredAttributesFor's own resolution", () => {
  // The picker's idea of "the default" must be the SAME value an unattended run actually sets — that
  // is the whole reason this reuses `requiredAttributesFor` rather than re-deriving it.
  const rows = {
    attributes: [attrRow("P1", "SPEED", { DefaultValue: "2000Mbps" })],
    ...bandwidth,
  } as unknown as CatalogRows;
  const out = configurableAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    {
      code: "SPEED",
      label: "Upload Speed",
      required: true,
      readOnly: false,
      // Sorted by Code — "PLV-FAST" before "PLV-SLOW" — the same deterministic order
      // `requiredAttributesFor` already uses, so the picker's list matches what the run itself saw.
      options: [
        { stored: "2000Mbps", shown: "2000 Mbps", isDefault: false },
        { stored: "50Mbps", shown: "50 Mbps", isDefault: false },
      ],
      defaultValue: { stored: "2000Mbps", shown: "2000 Mbps" },
    },
  ]);
});

test("configurableAttributesFor — an OPTIONAL attribute is listed too, with its own org-named default only", () => {
  const rows = {
    attributes: [attrRow("P1", "COLOR", { IsRequired: false })],
    attributeDefinitions: [definitionRow("COLOR", { "Picklist.Name": "PL-COLOR" })],
    picklistValues: [
      picklistValueRow("PL-COLOR", "RED", { Value: "red", DisplayValue: "Red" }),
      picklistValueRow("PL-COLOR", "BLUE", { Value: "blue", DisplayValue: "Blue", IsDefault: true }),
    ],
  } as unknown as CatalogRows;
  const out = configurableAttributesFor(rows, "P1");
  assert.equal(out.attributes.length, 1);
  assert.equal(out.attributes[0]!.required, false);
  // The picklist value flagged IsDefault is a fact the ORG states — unlike a required attribute, there
  // is no ARBITRARY first-active fallback for one nothing forces a value onto.
  assert.deepEqual(out.attributes[0]!.defaultValue, { stored: "blue", shown: "Blue" });
});

test("configurableAttributesFor — an optional attribute with NOTHING named as default has none, not an arbitrary pick", () => {
  const rows = {
    attributes: [attrRow("P1", "COLOR", { IsRequired: false })],
    attributeDefinitions: [definitionRow("COLOR", { "Picklist.Name": "PL-COLOR" })],
    picklistValues: [picklistValueRow("PL-COLOR", "RED", { Value: "red", DisplayValue: "Red" })],
  } as unknown as CatalogRows;
  const out = configurableAttributesFor(rows, "P1");
  assert.equal(out.attributes[0]!.defaultValue, undefined);
});

test("configurableAttributesFor — READ-ONLY attributes are listed but carry no options and cannot be ticked", () => {
  const rows = {
    attributes: [attrRow("P1", "FIXED", { IsReadOnly: true, DefaultValue: "whatever" })],
    attributeDefinitions: [definitionRow("FIXED")],
  } as unknown as CatalogRows;
  const out = configurableAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, [
    { code: "FIXED", label: "FIXED", required: true, readOnly: true },
  ]);
  assert.ok(out.because.includes("1 read-only"), out.because);
});

test("configurableAttributesFor — a non-picklist attribute carries no options, so the picker offers free text", () => {
  const rows = {
    attributes: [attrRow("P1", "PORTS", { DefaultValue: "4" })],
    attributeDefinitions: [definitionRow("PORTS", { Label: "LAN Ports" })],
  } as unknown as CatalogRows;
  const out = configurableAttributesFor(rows, "P1");
  // `deepEqual` already proves `options` is absent — a present-but-undefined key would fail it too.
  assert.deepEqual(out.attributes, [
    { code: "PORTS", label: "LAN Ports", required: true, readOnly: false, defaultValue: { stored: "4", shown: "4" } },
  ]);
});

test("configurableAttributesFor — required first, each group alphabetical — deterministic across runs", () => {
  const rows = {
    attributes: [
      attrRow("P1", "ZEBRA", { IsRequired: false }),
      attrRow("P1", "ALPHA", { IsRequired: true }),
      attrRow("P1", "BETA", { IsRequired: false }),
      attrRow("P1", "OMEGA", { IsRequired: true }),
    ],
    attributeDefinitions: [
      definitionRow("ZEBRA"),
      definitionRow("ALPHA"),
      definitionRow("BETA"),
      definitionRow("OMEGA"),
    ],
  } as unknown as CatalogRows;
  const out = configurableAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes.map((a) => a.code), ["ALPHA", "OMEGA", "BETA", "ZEBRA"]);
});

test("configurableAttributesFor — no attributes at all is a real, empty answer", () => {
  const out = configurableAttributesFor({} as unknown as CatalogRows, "P1");
  assert.deepEqual(out.attributes, []);
});

// ══ a PROVIDED value for an OPTIONAL attribute — set, or refused by name; never dropped ══
//
// Measured: the manual picker collected optional values that `requiredAttributesFor` never read, because
// it walked the REQUIRED rows only — so the tick looked like it worked and did nothing. A provided key now
// has exactly two fates, and both are visible in the result.

test("requiredAttributesFor — an OPTIONAL attribute is set when a value is provided, and reported as such", () => {
  const rows = {
    attributes: [attrRow("P1", "SPEED"), attrRow("P1", "COLOR", { IsRequired: false })],
    attributeDefinitions: [
      definitionRow("SPEED", { "Picklist.Name": "PL-BW", Label: "Upload Speed" }),
      definitionRow("COLOR", { "Picklist.Name": "PL-COLOR", Label: "Colour" }),
    ],
    picklistValues: [
      picklistValueRow("PL-BW", "PLV-FAST", { Value: "2000Mbps", DisplayValue: "2000 Mbps", IsDefault: true }),
      picklistValueRow("PL-COLOR", "PLV-RED", { Value: "RED", DisplayValue: "Red" }),
      picklistValueRow("PL-COLOR", "PLV-BLUE", { Value: "BLUE", DisplayValue: "Blue" }),
    ],
  } as unknown as CatalogRows;
  // The picker sends the STORED form (its <option value> is `o.stored`), the same key shape a scenario uses.
  const out = requiredAttributesFor(rows, "P1", { "P1|COLOR": "BLUE" });
  assert.deepEqual(
    out.attributes.find((a) => a.code === "COLOR"),
    { code: "COLOR", label: "Colour", stored: "BLUE", shown: "Blue", source: "provided" },
  );
  assert.equal(out.attributes.find((a) => a.code === "SPEED")?.source, "picklist-default", "the required one still resolves on its own");
  assert.equal(out.unresolved.length, 0);
  assert.match(out.because, /1 optional attribute\(s\) set from attributeValues/);
  // And WITHOUT a provided value the optional attribute is left alone — nothing invents a default for it.
  const alone = requiredAttributesFor(rows, "P1");
  assert.equal(alone.attributes.some((a) => a.code === "COLOR"), false);
});

test("requiredAttributesFor — a provided value the product cannot take is UNRESOLVED by name, never ignored", () => {
  const rows = {
    attributes: [
      attrRow("P1", "FIXED", { IsRequired: false, IsReadOnly: true }),
      attrRow("P1", "COLOR", { IsRequired: false }),
    ],
    attributeDefinitions: [definitionRow("FIXED"), definitionRow("COLOR", { "Picklist.Name": "PL-COLOR", Label: "Colour" })],
    picklistValues: [picklistValueRow("PL-COLOR", "PLV-RED", { Value: "RED", DisplayValue: "Red" })],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1", {
    "P1|FIXED": "anything", // the platform fixes it
    "P1|COLOR": "GREEN", // not on offer
    "P1|NOPE": "x", // no such attribute on this product
    "P2|COLOR": "RED", // another product's pick — not this product's business, and not an error here
  });
  assert.deepEqual(out.attributes, []);
  assert.equal(out.unresolved.length, 3, out.unresolved.join(" | "));
  assert.ok(out.unresolved.some((u) => /FIXED.*read-only/.test(u)), out.unresolved.join(" | "));
  assert.ok(out.unresolved.some((u) => /Colour.*"GREEN".*offers/.test(u)), out.unresolved.join(" | "));
  assert.ok(out.unresolved.some((u) => /P1\|NOPE.*no such attribute/.test(u)), out.unresolved.join(" | "));
});

test("requiredAttributesFor — a RELIEVED class requirement is counted in `because`, not silently emptied", () => {
  // The override that used to be the bug, seen from the other side: once the product's own row relieves
  // the class-inherited requirement the result is rightly empty — but "nothing to set" must say WHY, or
  // it reads exactly like "we did not look".
  const rows = {
    products: [{ key: "P1", ProductCode: "P1", "BasedOn.Code": "CLS" }],
    classAttributes: [classAttrRow("CLS", "BRAND")],
    attributes: [attrRow("P1", "BRAND", { IsRequired: false })],
    attributeDefinitions: [definitionRow("BRAND")],
  } as unknown as CatalogRows;
  const out = requiredAttributesFor(rows, "P1");
  assert.deepEqual(out.attributes, []);
  assert.match(out.because, /1 class-inherited requirement\(s\) on P1 relieved/);
});

// ══ a pinned currency, and what the pool held before it was applied ══

test("currency — pinned, the choice is that currency's entries only, though another is wider", () => {
  const book = rows([
    pbe("A", "0jpEVER", { CurrencyIsoCode: "AAA" }),
    pbe("B", "0jpEVER", { CurrencyIsoCode: "BBB" }),
    pbe("C", "0jpEVER", { CurrencyIsoCode: "BBB" }),
  ]);
  const unpinned = selectProducts(book, { pricebookId: BOOK, revenueKind: "recurring", count: 9 });
  assert.equal(unpinned.currency, "BBB", "the widest, as ever");
  const pinned = selectProducts(book, { pricebookId: BOOK, revenueKind: "recurring", count: 9, currency: "AAA" });
  assert.deepEqual(pinned.chosen.map((c) => c.code), ["A"]);
  assert.equal(pinned.currency, "AAA");
});

test("currency — the pool is reported per currency BEFORE the pin, so an absent currency is not mistaken for an empty catalog", () => {
  const book = rows([
    pbe("A", "0jpEVER", { CurrencyIsoCode: "BBB" }),
    pbe("B", "0jpEVER", { CurrencyIsoCode: "BBB" }),
    pbe("C", "0jpEVER"),
    pbe("D", "0jpONCE", { CurrencyIsoCode: "AAA" }),
  ]);
  const out = selectProducts(book, { pricebookId: BOOK, revenueKind: "recurring", count: 9, currency: "AAA" });
  assert.deepEqual(out.chosen, [], "nothing recurring is priced in AAA");
  // Two recurring products in BBB, one whose entry carries no currency; the One-Time AAA entry is not in the pool.
  assert.deepEqual(out.poolCurrencies, { BBB: 2, "": 1 });
  assert.deepEqual(selectProducts(rows([]), { pricebookId: BOOK, revenueKind: "recurring" }).poolCurrencies, {});
});
