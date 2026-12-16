import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { PriceContext, PricedBaseline, PricedProduct } from "@rlm/contracts";
import { comparePriced, foldPricedFlips, multiLineProducts, PRICED_AXIS, pricedRow } from "./priced";
import { applySeverity, computeVerdict } from "./verdict";

const product = (over: Partial<PricedProduct> & { code: string }): PricedProduct => ({
  priced: true,
  lines: [{ productCode: over.code, quantity: 1, unitPrice: 100, netUnitPrice: 100, totalPrice: 100 }],
  ...over,
});

/**
 * A clean cart, stated: what every sweep unit records. Given to any fixture product that states none, so a
 * test about prices is not silently a test about an UNKNOWN context — those tests pass `context` themselves.
 */
const CLEAN: PriceContext = { quantity: 1, discountPercent: 0, attributes: {}, sellingModel: "Monthly", productsOnQuote: 1 };
const stated = (products: PricedProduct[]) => products.map((p) => ("context" in p ? p : { ...p, context: CLEAN }));

const baseline = (products: PricedProduct[], over: Partial<PricedBaseline> = {}): PricedBaseline => ({
  version: 1,
  label: "etalon",
  org: "demo",
  release: "67.0",
  fromRun: "20260730-101500-a3f9c1",
  frozenAt: "2026-07-30T10:20:00Z",
  frozenBy: "qa@example.com",
  epsilon: 0.005,
  currency: "USD",
  pricebook: "Standard",
  because: "any revenue",
  products: stated(products),
  ...over,
});

const side = (
  products: PricedProduct[],
  over: Partial<{ currency: string; pricebook: string; fullWidth: boolean; notMeasured: string[] }> = {},
) => ({
  products: stated(products),
  currency: "USD",
  pricebook: "Standard",
  ...over,
});

test("comparePriced — an unchanged sweep is zero findings and states its coverage", () => {
  const r = comparePriced(baseline([product({ code: "A" })]), side([product({ code: "A" })]));
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.coverage.compared, [PRICED_AXIS]);
  assert.deepEqual(r.coverage.skipped, {});
  assert.equal(r.comparable, true);
});

// The point of the whole kind: the book did not move, the ENGINE started computing differently.
test("comparePriced — a computed price move is CRITICAL even when the configured price is unchanged", () => {
  const r = comparePriced(
    baseline([product({ code: "A", expectedUnitPrice: 100 })]),
    side([
      product({
        code: "A",
        expectedUnitPrice: 100,
        lines: [{ productCode: "A", quantity: 1, unitPrice: 100, netUnitPrice: 90, totalPrice: 90 }],
      }),
    ]),
  );
  const moved = r.findings.filter((f) => f.status === "PRICE_MOVED").map((f) => f.field).sort();
  assert.deepEqual(moved, ["netUnitPrice", "totalPrice"]);

  const severities = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" })).map((f) => f.severity);
  assert.deepEqual(severities, ["CRITICAL", "CRITICAL"], "no new severity code: `pricing` is behavioural");
});

// A product that stops pricing must read as CHANGED, not as having quietly left the sweep.
test("comparePriced — a `priced` flip is CRITICAL through the existing policy", () => {
  const r = comparePriced(
    baseline([product({ code: "A" })]),
    side([{ code: "A", priced: false, lines: [] }]),
  );
  const flip = r.findings.find((f) => f.field === "priced");
  assert.ok(flip, "the flip must be reported");
  assert.equal(flip!.status, "FIELD_MOVED");
  const [graded] = applySeverity([flip!], undefined, () => ({ dimension: "pricing" }));
  assert.equal(graded!.severity, "CRITICAL");
});

// Within epsilon is not a move. The tolerance comes from the BASELINE, not from this run's default.
test("comparePriced — the tolerance is read from the baseline file", () => {
  const tight = comparePriced(
    baseline([product({ code: "A" })], { epsilon: 0.005 }),
    side([product({ code: "A", lines: [{ productCode: "A", quantity: 1, unitPrice: 100.4, netUnitPrice: 100, totalPrice: 100 }] })]),
  );
  assert.ok(tight.findings.some((f) => f.field === "unitPrice"), "0.4 exceeds a 0.005 tolerance");

  const loose = comparePriced(
    baseline([product({ code: "A" })], { epsilon: 1 }),
    side([product({ code: "A", lines: [{ productCode: "A", quantity: 1, unitPrice: 100.4, netUnitPrice: 100, totalPrice: 100 }] })]),
  );
  assert.deepEqual(loose.findings, [], "the same numbers under the baseline's own tolerance are unchanged");
});

// Diffing 50 USD against 50 CAD would report every product as a CRITICAL move while nothing changed.
test("comparePriced — a currency difference refuses to compare, and says so", () => {
  const r = comparePriced(baseline([product({ code: "A" })]), side([product({ code: "A" })], { currency: "CAD" }));
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0]!.status, "NOT_COMPARABLE");
  assert.match(r.findings[0]!.note!, /currency differs — the etalon "USD", this run "CAD"/);
  assert.deepEqual(r.coverage.compared, [], "nothing was compared, and the coverage must not claim it was");
  assert.match(Object.values(r.coverage.skipped)[0]!, /currency differs/);

  // INFO, so "we could not compare" never reads as a defect. And here is the trap the flag exists
  // for: `computeVerdict` returns PASS for an INFO-only set — correct on the catalog side, where such
  // a row is one axis among forty that WERE compared, and a FALSE GREEN here, where nothing was.
  // The distinction is coverage, not severity, so the guard is `comparable` and not a verdict change.
  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(graded[0]!.severity, "INFO");
  assert.equal(computeVerdict(graded).verdict, "PASS", "the shared verdict cannot see empty coverage");
  assert.equal(r.comparable, false, "so the DOOR must refuse to print that PASS");
});

// The configured price is the `catalog` kind's business, watched there through the price-book-entry
// axis. Compared here as well, ONE change to the book would be reported under two kinds against two
// etalons, and the second reader would hunt a pricing-engine change that never happened.
test("comparePriced — the CONFIGURED price is carried as context and never compared", () => {
  const r = comparePriced(
    baseline([product({ code: "A", expectedUnitPrice: 100 })]),
    side([product({ code: "A", expectedUnitPrice: 250 })]),
  );
  assert.deepEqual(r.findings, [], "a book change alone is not a priced-baseline finding");
  assert.equal(pricedRow(product({ code: "A", expectedUnitPrice: 100 }))["expectedUnitPrice"], 100,
    "but the value stays ON the row — it is the context beside a computed move");
});

test("comparePriced — a price-book difference refuses too, for the same reason", () => {
  const r = comparePriced(baseline([product({ code: "A" })]), side([product({ code: "A" })], { pricebook: "Other" }));
  assert.equal(r.findings[0]!.status, "NOT_COMPARABLE");
  assert.match(Object.values(r.coverage.skipped)[0]!, /price book differs/);
});

// An empty side means the capture carried no such field — unknown, not different.
test("comparePriced — an unstated currency is UNKNOWN: not compared, and it says which side is silent", () => {
  // It used to compare: an etalon that never said its currency was assumed to match. The absence of a fact is
  // not a match — a price compared on that assumption is a verdict about a question nobody can state.
  const r = comparePriced(baseline([product({ code: "A" })], { currency: "" }), side([product({ code: "A" })]));
  assert.equal(r.comparable, false);
  assert.equal(r.findings[0]!.status, "NOT_COMPARABLE");
  assert.match(r.findings[0]!.note!, /unknown: the etalon does not record its currency/);
});

test("comparePriced — a product gone is MISSING, a product new is NEW", () => {
  // fullWidth, because that is the only sweep in which absence means "gone from the catalog" — the
  // narrow case is the defect this gate exists for and has its own test below.
  const r = comparePriced(
    baseline([product({ code: "A" }), product({ code: "B" })]),
    { ...side([product({ code: "B" }), product({ code: "C" })]), fullWidth: true },
  );
  assert.equal(r.findings.find((f) => f.key === "A")?.status, "MISSING");
  assert.equal(r.findings.find((f) => f.key === "C")?.status, "NEW");
});

// Taking lines[0] as "the product's price" looks like a comparison and measures one arbitrary member
// of a set. The totals and the count are compared; the per-line prices are NAMED as not compared.
test("comparePriced — a multi-line product is compared less deeply, and the report says which", () => {
  const bundle = {
    code: "BUNDLE",
    priced: true,
    grandTotal: 300,
    lines: [
      { productCode: "BUNDLE", unitPrice: 100 },
      { productCode: "CHILD", unitPrice: 200 },
    ],
  };
  const row = pricedRow(bundle);
  assert.equal(row["lineCount"], 2);
  assert.ok(!("unitPrice" in row), "no line's price may stand in for the product's");
  assert.equal(row["grandTotal"], 300, "the totals still compare");

  const r = comparePriced(baseline([bundle]), side([bundle]));
  assert.deepEqual(r.partial, ["BUNDLE (2 lines)"]);
  assert.match(Object.values(r.coverage.skipped)[0]!, /per-line prices were not/);
  assert.deepEqual(multiLineProducts([bundle]), ["BUNDLE (2 lines)"]);
});

// A bundle that starts expanding is a finding before per-line keying has to be decided.
test("comparePriced — a line count that changes is a finding on its own", () => {
  const r = comparePriced(
    baseline([product({ code: "A" })]),
    side([{ code: "A", priced: true, lines: [{ productCode: "A" }, { productCode: "CHILD" }] }]),
  );
  assert.ok(r.findings.some((f) => f.field === "lineCount"), "1 → 2 lines must be reported");
});

// ══════════════════════════════════════════════════════════
// ── One event, one finding ────────────────────────────────
// ══════════════════════════════════════════════════════════

/**
 * A product shaped like the org's own data: all eight line/total fields populated, so a flip moves
 * NINE consequent fields plus itself — the measured 10-finding case this fold exists to collapse.
 */
const full = (code: string) => ({
  code,
  priced: true,
  expectedUnitPrice: 100,
  subtotal: 100,
  grandTotal: 100,
  lines: [
    {
      productCode: code,
      quantity: 1,
      unitPrice: 100,
      listPrice: 100,
      netUnitPrice: 100,
      totalPrice: 100,
      currencyIsoCode: "USD",
    },
  ],
});

/** The same product after it stopped pricing: every consequent field empty, as the flip implies. */
const stopped = { code: "A", priced: false, lines: [] };

test("foldPricedFlips — a stopped product costs ONE finding, not ten", () => {
  const r = comparePriced(baseline([full("A")]), side([stopped]));
  assert.equal(r.findings.length, 1, "one event, one finding");
  assert.equal(r.folded, 9, "nine consequences swallowed");

  const [flip] = r.findings;
  assert.equal(flip!.field, "priced");
  // No silent caps: a swallowed finding with no trace reads as one that never fired.
  assert.match(flip!.note!, /stopped pricing — 9 consequent field finding\(s\) folded/);
  for (const f of ["lineCount", "unitPrice", "netUnitPrice", "grandTotal", "currencyIsoCode"]) {
    assert.ok(flip!.note!.includes(f), `the note must name ${f}`);
  }

  // And the verdict counts the event ONCE — which is the whole point at 207 products.
  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(computeVerdict(graded).counts.critical, 1);
});

// Suppression must not eat a data-integrity story. A product claiming not to have priced while still
// carrying a total is a statement about the COMBINATION, which no single field finding makes.
test("foldPricedFlips — a contradiction refuses the fold and is named in its own right", () => {
  const r = comparePriced(
    baseline([product({ code: "A" })]),
    side([{ code: "A", priced: false, grandTotal: 300, lines: [] }]),
  );
  assert.deepEqual(r.contradictions, ["A (grandTotal)"]);

  const flip = r.findings.find((f) => f.field === "priced");
  assert.match(flip!.note!, /NOT folded for grandTotal/);

  // The contradicting field keeps its OWN finding — it is real information, not noise.
  assert.ok(r.findings.some((f) => f.field === "grandTotal"), "the contradicting field survives");

  const named = r.findings.find((f) => f.field === "priced/consistency");
  assert.ok(named, "the contradiction itself is a finding");
  assert.match(named!.note!, /data integrity: `priced` is false while grandTotal still carries a value/);
  assert.match(named!.note!, /which one cannot be decided from this comparison/);

  // Louder, not quieter: the integrity story raises the critical count rather than hiding in it.
  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.ok(graded.filter((f) => f.severity === "CRITICAL").length >= 3);
});

// The other direction is equally ONE event, and its empty side is the BASELINE — so the side that is
// checked must follow the flip rather than being fixed.
test("foldPricedFlips — a product that STARTS pricing folds the same way", () => {
  const r = comparePriced(baseline([stopped]), side([full("A")]));
  assert.equal(r.findings.length, 1);
  assert.equal(r.folded, 9);
  assert.match(r.findings[0]!.note!, /started pricing — 9 consequent field finding\(s\) folded/);
  assert.match(r.findings[0]!.note!, /follow from the lines appearing/);
});

test("foldPricedFlips — a price move on an unrelated product is untouched by a flip elsewhere", () => {
  const r = comparePriced(
    baseline([product({ code: "A" }), product({ code: "B" })]),
    side([
      stopped,
      product({ code: "B", lines: [{ productCode: "B", quantity: 1, unitPrice: 100, netUnitPrice: 55, totalPrice: 55 }] }),
    ]),
  );
  const bFields = r.findings.filter((f) => f.key === "B").map((f) => f.field).sort();
  assert.deepEqual(bFields, ["netUnitPrice", "totalPrice"], "B's real move must not be folded into A's flip");
  assert.equal(r.findings.filter((f) => f.key === "A").length, 1);
});

// `compareAxis` output is sorted by (key, field) and the catalog suite already asserts that shuffling
// input cannot change output. Folding runs after it, so it must not reintroduce order sensitivity.
test("foldPricedFlips — output is identical under a shuffled product order", () => {
  const b = [product({ code: "A" }), product({ code: "B" }), product({ code: "C" })];
  const c = [stopped, product({ code: "B", lines: [{ productCode: "B", quantity: 1, unitPrice: 7 }] }), product({ code: "C" })];
  const straight = comparePriced(baseline(b), side(c));
  const shuffled = comparePriced(baseline([...b].reverse()), side([c[2]!, c[0]!, c[1]!]));
  assert.deepEqual(shuffled.findings, straight.findings);
  assert.equal(shuffled.folded, straight.folded);
});

// A flip with nothing else moving must not claim to have folded anything.
test("foldPricedFlips — a lone flip reports no fold, and no empty parenthesis", () => {
  const r = foldPricedFlips([
    { axis: PRICED_AXIS, key: "A", status: "FIELD_MOVED", field: "priced", baseline: true, current: false },
  ]);
  assert.equal(r.folded, 0);
  assert.equal(r.findings[0]!.note, "stopped pricing");
});

// No flip means the FLIP fold changes nothing — but the price fold still runs, and it must, because a
// repricing with no flip is what a normal price change looks like. The claim here used to be "passes
// through unchanged", and that stopped being true the moment the second fold existed.
test("foldPricedFlips — with no flip, the finding SET is unchanged and only notes are added", () => {
  const input = [
    { axis: PRICED_AXIS, key: "A", status: "PRICE_MOVED" as const, field: "netUnitPrice", baseline: 10, current: 20 },
    { axis: PRICED_AXIS, key: "B", status: "MISSING" as const },
  ];
  const r = foldPricedFlips(input);
  assert.equal(r.folded, 0, "nothing was swallowed");
  assert.deepEqual(r.contradictions, []);
  assert.deepEqual(
    r.findings.map((f) => [f.key, f.field, f.status]),
    input.map((f) => [f.key, f.field, f.status]),
    "every finding survives, none added",
  );
  // A net move with no unit move is downstream of the list price, and the note says so.
  assert.match(r.findings[0]!.note!, /the LIST price did not move/);
  assert.equal(r.findings[1]!.note, undefined, "a MISSING row is not annotated");
});

// ══════════════════════════════════════════════════════════
// ── "Not asked" is not "gone" — the attempted-set gate ────
// ══════════════════════════════════════════════════════════

// Measured on the org: a 25-product sweep against a 207-product etalon produced 182 CRITICAL MISSING
// and a REGRESSION verdict while all 25 products it compared were clean. Third appearance of one
// distinction — UNKNOWN vs ABSENT on a probe, NOT_COMPARABLE vs defect on an axis, and now this.
test("comparePriced — a NARROW sweep does not report the etalon's other products as missing", () => {
  const etalon = baseline([product({ code: "A" }), product({ code: "B" }), product({ code: "C" })]);
  const narrow = comparePriced(etalon, side([product({ code: "A" })]));

  assert.deepEqual(narrow.findings, [], "nothing was asked about B or C, so nothing is wrong with them");
  assert.deepEqual(narrow.notAttempted, ["B", "C"]);
  assert.match(Object.values(narrow.coverage.skipped)[0]!, /1 of 3 etalon product\(s\) compared/);
  assert.match(Object.values(narrow.coverage.skipped)[0]!, /absence here is coverage, not a regression/);

  // The verdict must not be a regression, which is the whole defect.
  const graded = applySeverity(narrow.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(computeVerdict(graded).verdict, "PASS");
});

// The real MISSING has to survive. A full-width sweep offered every product its rule could, so one
// that is absent left the catalog.
test("comparePriced — a FULL-WIDTH sweep still reports a vanished product as MISSING", () => {
  const etalon = baseline([product({ code: "A" }), product({ code: "B" })]);
  const full = comparePriced(etalon, { ...side([product({ code: "A" })]), fullWidth: true });

  assert.equal(full.findings.find((f) => f.key === "B")?.status, "MISSING");
  assert.deepEqual(full.notAttempted, []);
  const graded = applySeverity(full.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(computeVerdict(graded).verdict, "REGRESSION");
});

// A sweep written before `fullWidth` existed must read as a slice: under-claiming coverage is honest,
// over-claiming it invents regressions.
test("comparePriced — an unstated fullWidth is treated as a slice, the safe direction", () => {
  const r = comparePriced(baseline([product({ code: "A" }), product({ code: "B" })]), side([product({ code: "A" })]));
  assert.deepEqual(r.notAttempted, ["B"]);
  assert.deepEqual(r.findings, []);
});

// Asked, and no answer. Distinct from both "not asked" and "answered" — a crash must not read as a
// price of null.
test("comparePriced — an attempted product that could not be measured is NOT_COMPARABLE", () => {
  const r = comparePriced(
    baseline([product({ code: "A" }), product({ code: "B" })]),
    { ...side([product({ code: "A" }), { code: "B", priced: false, lines: [] }]), fullWidth: true, notMeasured: ["B"] },
  );
  const b = r.findings.find((f) => f.key === "B");
  assert.equal(b?.status, "NOT_COMPARABLE");
  assert.match(b!.note!, /crashed, refused or stopped/);
  assert.ok(!r.findings.some((f) => f.key === "B" && f.field), "no field findings for a product nobody measured");
  assert.match(Object.values(r.coverage.skipped).join(" "), /could not be measured/);

  // INFO, so it neither fails the run nor disappears from it.
  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(graded.find((f) => f.key === "B")!.severity, "INFO");
});

// It refused once (NOT_COMPARABLE), for the shape a non-pricing scenario produced. That shape is now gated
// by data — `prices` absent → `notMeasured` — so two MEASURED products losing their prices are what one
// product doing the same already was: a regression. The refusal gave the same event two verdicts.
test("comparePriced — every MEASURED product losing its prices is a regression, stated once in the notes", () => {
  const r = comparePriced(
    baseline([product({ code: "A" }), product({ code: "B" })]),
    {
      // Stated, as every run states it: the context comes from the selection, never from the (empty) lines.
      products: stated([{ code: "A", priced: false, lines: [] }, { code: "B", priced: false, lines: [] }]),
      currency: "USD",
      pricebook: "Standard",
      fullWidth: true,
    },
  );
  assert.equal(r.comparable, true);
  assert.deepEqual(r.findings.filter((f) => f.field === "priced").map((f) => f.key).sort(), ["A", "B"]);
  assert.match(r.notes.join(" "), /not one measured product/);
  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(computeVerdict(graded).verdict, "REGRESSION");
});

// …and a baseline that never priced anything has nothing to lose: two legitimately price-free sides are
// a clean comparison, neither a regression nor uncomparable.
test("comparePriced — two legitimately price-free sides compare clean", () => {
  const r = comparePriced(
    baseline([{ code: "A", priced: false, lines: [] }, { code: "B", priced: false, lines: [] }]),
    {
      // Stated, as every run states it: the context comes from the selection, never from the (empty) lines.
      products: stated([{ code: "A", priced: false, lines: [] }, { code: "B", priced: false, lines: [] }]),
      currency: "USD",
      pricebook: "Standard",
      fullWidth: true,
    },
  );
  assert.equal(r.comparable, true);
  assert.deepEqual(r.findings, []);
});

// The one-product case is why the guard keys on a recorded fact instead of the symptom: here
// "nothing priced" and "this product stopped pricing" are the SAME event, and refusing would hide a
// real regression behind a coverage note.
test("comparePriced — a CHECKED pricing run reports a total loss of pricing as the regression it is", () => {
  const r = comparePriced(
    baseline([product({ code: "A" })]),
    { ...side([{ code: "A", priced: false, lines: [] }]), fullWidth: true },
  );
  assert.equal(r.comparable, true, "we know the run asked for prices, so the answer is trustworthy");
  const flip = r.findings.find((f) => f.field === "priced");
  assert.ok(flip, "the flip is the finding");
  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(computeVerdict(graded).verdict, "REGRESSION");
});

// The data-level equivalent of "the run never asked": products whose prices were never READ arrive
// in `notMeasured`, and once they are gated out there is nothing left to compare — so the general
// "nothing compared is not a pass" rule catches it, with no self-declared flag involved.
test("comparePriced — a run that measured NOTHING is not a pass", () => {
  const r = comparePriced(baseline([product({ code: "A" })]), {
    ...side([{ code: "A", priced: false, lines: [] }]),
    fullWidth: true,
    notMeasured: ["A"],
  });
  assert.equal(r.comparable, false, "every product was gated out, so nothing was compared");
  assert.equal(r.findings.find((f) => f.key === "A")?.status, "NOT_COMPARABLE");
});

// The GENERAL form of the rule that `comparable` was introduced for, which the first version applied
// only to its two named guards: a comparison that compared NOTHING is not a pass, whatever the reason
// it compared nothing. Reached here without any guard firing — the sweep simply shares no product with
// the etalon, so every etalon row is "not attempted" and every sweep row is new.
test("comparePriced — zero overlap with the etalon is NOT a pass", () => {
  const r = comparePriced(
    baseline([product({ code: "A" })]),
    side([product({ code: "ZZZ" })]),
  );
  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(r.comparable, false, "nothing was compared, so the door must not print PASS");
  assert.deepEqual(r.coverage.compared, [], "and coverage must not claim an axis was compared");
  assert.match(Object.values(r.coverage.skipped).join(" "), /not attempted|no product/);
  // The shared verdict still cannot see it — that is the whole reason `comparable` exists.
  assert.ok(["PASS", "ATTENTION"].includes(computeVerdict(graded).verdict));
});

// The false flip the prices-presence rule fixes TODAY, not merely for future verdict values.
//
// A product that fails BEFORE the pricing step — a duplicate-rule refusal on its Account, measured on
// this org's first concurrent sweep — is "tested" by any verdict-based test, so its ABSENT prices were
// read as `priced: false`: a CRITICAL price regression for a question that was never put. With
// presence as the signal it arrives in `notMeasured` and is reported as what it is.
test("comparePriced — a product that failed BEFORE pricing is NOT_COMPARABLE, not a price regression", () => {
  const r = comparePriced(
    baseline([product({ code: "A" }), product({ code: "B" })]),
    {
      // B failed creating its Account, so its run never reached step 5 and carries no `prices` at all.
      ...side([product({ code: "A" }), { code: "B", priced: false, lines: [] }]),
      fullWidth: true,
      notMeasured: ["B"],
    },
  );
  const b = r.findings.filter((f) => f.key === "B");
  assert.equal(b.length, 1, "one statement about B, not a field-by-field diff of nulls");
  assert.equal(b[0]!.status, "NOT_COMPARABLE");
  assert.ok(!b.some((f) => f.field === "priced"), "and emphatically NOT a priced flip");

  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(graded.find((f) => f.key === "B")!.severity, "INFO");
  assert.equal(computeVerdict(graded).verdict, "PASS", "A was clean and B was never asked");
});

// ══════════════════════════════════════════════════════════
// ── The SECOND fan-out: a unit price drags its derivatives ─
// ══════════════════════════════════════════════════════════

// Measured on the demonstration that raised it: one repriced product produced FIVE CRITICAL rows all
// saying 160 → 200. At 207 products with five repriced that is 25 rows for 5 events.
test("foldPriceMoves — a repriced product costs ONE row, not five", () => {
  const before = product({ code: "A" });
  const after: PricedProduct = {
    code: "A",
    priced: true,
    subtotal: 200,
    grandTotal: 200,
    lines: [{ productCode: "A", quantity: 1, unitPrice: 200, netUnitPrice: 200, totalPrice: 200 }],
  };
  const r = comparePriced(
    baseline([{ ...before, subtotal: 100, grandTotal: 100 }]),
    { ...side([after]), fullWidth: true },
  );
  const fields = r.findings.map((f) => f.field);
  assert.deepEqual(fields, ["unitPrice"], "one row, and it is the cause");
  assert.equal(r.folded, 4);
  assert.match(r.findings[0]!.note!, /4 derived field\(s\) folded into this one/);
  assert.match(r.findings[0]!.note!, /grandTotal, netUnitPrice, subtotal, totalPrice/);

  const graded = applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }));
  assert.equal(computeVerdict(graded).counts.critical, 1, "one event, one critical");
});

// A net price moving under a STEADY list price is not a contradiction — it is a coherent event with a
// different cause. The flip fold's "data integrity" vocabulary would send the reader hunting a corrupt
// row instead of a changed rule, so this one keeps its finding and the note names the cause class.
test("foldPriceMoves — a derived move under a steady unit price is kept, and named as downstream", () => {
  const r = comparePriced(
    baseline([product({ code: "A" })]),
    {
      // unitPrice unchanged at 100; the NET price fell — a discount or an adjustment.
      ...side([
        {
          code: "A",
          priced: true,
          lines: [{ productCode: "A", quantity: 1, unitPrice: 100, netUnitPrice: 80, totalPrice: 80 }],
        },
      ]),
      fullWidth: true,
    },
  );
  const fields = r.findings.map((f) => f.field).sort();
  assert.deepEqual(fields, ["netUnitPrice", "totalPrice"], "not folded away");
  assert.equal(r.folded, 0);
  for (const f of r.findings) {
    assert.match(f.note!, /the LIST price did not move/);
    assert.match(f.note!, /a discount, an adjustment or a pricing rule changed/);
    assert.ok(!/data integrity/.test(f.note!), "and NOT called a contradiction");
  }
});

// `listPrice` is the BOOK's figure on the line. Folding it would hide which of the two moved — the
// product's price or the book's — and the catalog kind is what watches the book.
test("foldPriceMoves — listPrice is never folded into a unit-price move", () => {
  const r = comparePriced(
    baseline([
      { code: "A", priced: true, lines: [{ productCode: "A", unitPrice: 100, listPrice: 100, netUnitPrice: 100 }] },
    ]),
    {
      ...side([
        { code: "A", priced: true, lines: [{ productCode: "A", unitPrice: 200, listPrice: 200, netUnitPrice: 200 }] },
      ]),
      fullWidth: true,
    },
  );
  const fields = r.findings.map((f) => f.field).sort();
  assert.deepEqual(fields, ["listPrice", "unitPrice"], "the book's own figure stays visible");
});

// ══════════════════════════════════════════════════════════
// ── An excluded product still answers whether it priced ────
// ══════════════════════════════════════════════════════════

test("comparePriced — a measured product that LOST its pricing is a finding even when its context differs", () => {
  // Review: priced → no lines, under a different discount, came back as NOT_COMPARABLE only — the loss of
  // pricing was explained away by the mismatch. The numbers are not compared; whether it priced at all is.
  const r = comparePriced(
    baseline([product({ code: "A" })]),
    side([{ code: "A", priced: false, lines: [], context: { ...CLEAN, discountPercent: 10 } }]),
  );
  assert.equal(r.comparable, true);
  const flip = r.findings.find((f) => f.field === "priced");
  assert.ok(flip, "the lost pricing is reported");
  assert.equal(flip!.status, "FIELD_MOVED");
  assert.equal(computeVerdict(applySeverity(r.findings, undefined, () => ({ dimension: "pricing" }))).verdict, "REGRESSION");
  assert.deepEqual(r.products, [{ code: "A", status: "excluded", reasons: ["pricing context incompatible", 'discount differs — the etalon "0", this run "10"'] }]);
});

test("comparePriced — every product's standing is STATED: compared, excluded, unmeasured, not attempted", () => {
  const r = comparePriced(
    baseline([product({ code: "A" }), product({ code: "B" }), product({ code: "C" }), product({ code: "D" })]),
    side([product({ code: "A" }), product({ code: "B", context: { ...CLEAN, quantity: 2 } }), { code: "C", priced: false, lines: [] }], {
      notMeasured: ["C"],
    }),
  );
  assert.deepEqual(
    r.products.map((p) => `${p.code}:${p.status}`),
    ["A:compared", "B:excluded", "C:unmeasured", "D:not-attempted"],
  );
});
