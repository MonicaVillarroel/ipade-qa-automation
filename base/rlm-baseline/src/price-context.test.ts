import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { PriceContext } from "@rlm/contracts";
import { judgePriceContext } from "./price-context";

// The ONE answer to "may these two prices be compared" — three answers, never two.

const CLEAN: PriceContext = {
  currency: "XTS",
  pricebook: "Standard",
  quantity: 1,
  discountPercent: 0,
  attributes: {},
  sellingModel: "Monthly",
  productsOnQuote: 1,
};

test("judgePriceContext — the same conditions are compatible, with nothing to say", () => {
  assert.deepEqual(judgePriceContext(CLEAN, { ...CLEAN }), { status: "compatible", reasons: [], marks: [] });
});

test("judgePriceContext — every DEFINING difference is named, all of them at once", () => {
  const v = judgePriceContext(CLEAN, { ...CLEAN, quantity: 3, discountPercent: 10, sellingModel: "Annual", productsOnQuote: 2 });
  assert.equal(v.status, "incompatible");
  assert.deepEqual(v.reasons, [
    'quantity differs — the etalon "1", this run "3"',
    'discount differs — the etalon "0", this run "10"',
    'selling model differs — the etalon "Monthly", this run "Annual"',
    'number of products on the quote differs — the etalon "1", this run "2"',
  ]);
});

test("judgePriceContext — attribute values compare as a set, in any order; `{}` is a statement, not a gap", () => {
  const a = { ...CLEAN, attributes: { Speed: "100", Term: "12" } };
  assert.equal(judgePriceContext(a, { ...CLEAN, attributes: { Term: "12", Speed: "100" } }).status, "compatible");
  const v = judgePriceContext(CLEAN, a);
  assert.equal(v.status, "incompatible");
  assert.match(v.reasons[0]!, /attribute values set by the run differs — the etalon "none", this run "Speed=100, Term=12"/);
});

test("judgePriceContext — a missing fact is UNKNOWN, never a match, and it says which side is silent", () => {
  const { quantity: _q, ...noQuantity } = CLEAN;
  const old = judgePriceContext(noQuantity, CLEAN);
  assert.equal(old.status, "unknown");
  assert.match(old.reasons[0]!, /the etalon does not record its quantity .* refreeze to compare/);
  assert.equal(judgePriceContext(undefined, CLEAN).status, "unknown", "an etalon with no context at all");
  assert.match(judgePriceContext(CLEAN, noQuantity).reasons[0]!, /this run does not record its quantity/);
});

test("judgePriceContext — a difference outranks a gap: incompatible is said even when something is also unknown", () => {
  const { sellingModel: _m, ...noModel } = CLEAN;
  assert.equal(judgePriceContext(noModel, { ...CLEAN, currency: "XTP" }).status, "incompatible");
});

test("judgePriceContext — persona and scenario MARK the comparison; they never refuse it", () => {
  const v = judgePriceContext({ ...CLEAN, persona: "admin", scenario: "s1" }, { ...CLEAN, persona: "seller", scenario: "s1" });
  assert.equal(v.status, "compatible");
  assert.equal(v.marks.length, 1);
  assert.match(v.marks[0]!, /persona: the etalon "admin", this run "seller" — prices still compared/);
  assert.deepEqual(judgePriceContext(CLEAN, CLEAN).marks, [], "neither side recorded one: nothing to say");
  assert.match(judgePriceContext(CLEAN, { ...CLEAN, persona: "seller" }).marks[0]!, /persona not compared: the etalon records none/);
});

test("judgePriceContext — two different attribute maps that PRINT alike are different conditions", () => {
  // Review: `{ A: "x, B=y" }` and `{ A: "x", B: "y" }` both displayed as "A=x, B=y", and equality was on the display.
  const v = judgePriceContext({ ...CLEAN, attributes: { A: "x, B=y" } }, { ...CLEAN, attributes: { A: "x", B: "y" } });
  assert.equal(v.status, "incompatible");
});
