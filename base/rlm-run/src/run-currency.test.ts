// The named-currency rule, one case per row of its table. Pure: no org, no capture. The orchestrators that
// call it are run in `pre-write.test.ts`, where a refusal is observed as "no step ran, no write left".

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chosenRefusal, poolRefusal, quoteFieldsRefusal, runCurrencyOf, type NamedCurrency } from "./run-currency";

const AAA: NamedCurrency = { currency: "AAA", by: "scenario" };

// ══ who named it ══

test("currency — the caller's wins over the scenario's, and each says who named it", () => {
  assert.deepEqual(runCurrencyOf({ currency: "AAA" }, { currency: "BBB" }), {
    currency: "AAA",
    origin: "caller",
    named: { currency: "AAA", by: "caller" },
  });
  assert.deepEqual(runCurrencyOf({}, { currency: "BBB" }), {
    currency: "BBB",
    origin: "scenario",
    named: { currency: "BBB", by: "scenario" },
  });
});

test("currency — none given is none: not a default, not a guess", () => {
  assert.deepEqual(runCurrencyOf({}, undefined), {});
  assert.deepEqual(runCurrencyOf({}, { currency: "" }), {});
  assert.deepEqual(runCurrencyOf({}, { currency: 7 }), {}, "a non-string is not a currency");
});

test("currency — a sweep's hand-off is a currency to create in, and NOT a named one", () => {
  const got = runCurrencyOf({ currency: "AAA", currencyOrigin: "sweep-selection" }, { currency: "BBB" });
  assert.deepEqual(got, { currency: "AAA", origin: "sweep-selection" });
  assert.equal(got.named, undefined, "no check may run for a currency nobody asked for");
  // The mark with no currency beside it marks nothing.
  assert.deepEqual(runCurrencyOf({ currencyOrigin: "sweep-selection" }, { currency: "BBB" }).named, { currency: "BBB", by: "scenario" });
});

// ══ the pool — rows 1 to 6 ══

const pool = (poolCurrencies: Record<string, number> | undefined, over: Partial<Parameters<typeof poolRefusal>[0]> = {}) =>
  poolRefusal({ named: AAA, placesProducts: true, captureRead: true, poolCurrencies, pricebook: "North Book", ...over });

test("pool row 1 — no step places products: nothing is judged, whatever the book holds", () => {
  assert.equal(pool({ BBB: 5 }, { placesProducts: false }), undefined);
  assert.equal(pool({ "": 5 }, { placesProducts: false }), undefined);
});

test("pool row 2 — the capture was not read: nothing was chosen, nothing is judged", () => {
  assert.equal(pool(undefined, { captureRead: false }), undefined);
  assert.equal(pool({ BBB: 5 }, { captureRead: false }), undefined);
});

test("pool row 3 — the pool is empty whatever the currency: not a currency question", () => {
  assert.equal(pool({}), undefined);
  assert.equal(pool({ BBB: 0 }), undefined);
  assert.equal(pool(undefined), undefined);
});

test("pool row 4 — no entry in the pool carries a currency: refused, because unshown is not matching", () => {
  assert.match(pool({ "": 3 })!, /scenario names currency AAA.*does not record a currency on the entries of price book "North Book".*Nothing was created/s);
});

test("pool row 5 — the book is priced only in other currencies: refused, naming them", () => {
  assert.match(pool({ BBB: 3, CCC: 1 })!, /price book "North Book" holds no matching product priced in it — its entries are in BBB, CCC\..*Nothing was created/s);
  // Entries with no currency beside known others: still none shown to be AAA.
  assert.match(pool({ BBB: 3, "": 2 })!, /its entries are in BBB\./);
});

test("pool row 6 — the named currency is in the pool: go on, alone or beside others and unknowns", () => {
  assert.equal(pool({ AAA: 1 }), undefined);
  assert.equal(pool({ AAA: 1, BBB: 9 }), undefined);
  assert.equal(pool({ AAA: 1, "": 4 }), undefined);
});

test("pool — the refusal says WHO named the currency", () => {
  assert.match(pool({ BBB: 1 }, { named: { currency: "AAA", by: "caller" } })!, /^the run names currency AAA/);
});

// ══ the entries about to be placed ══

const chosen = (entries: { code: string; currency?: string }[], placesProducts = true) =>
  chosenRefusal({ named: AAA, placesProducts, chosen: entries });

test("chosen — every entry in the named currency: go on", () => {
  assert.equal(chosen([{ code: "P1", currency: "AAA" }, { code: "P2", currency: "AAA" }]), undefined);
});

test("chosen — an entry in another currency is refused, with both", () => {
  assert.match(chosen([{ code: "P1", currency: "BBB" }])!, /names currency AAA, and the chosen entry P1 \(BBB\) is priced in another/);
});

test("chosen — a set in two currencies is refused, naming the ones that are not the named one", () => {
  const why = chosen([{ code: "P1", currency: "AAA" }, { code: "P2", currency: "BBB" }, { code: "P3", currency: "CCC" }])!;
  assert.match(why, /the chosen entries P2 \(BBB\), P3 \(CCC\) are priced in another/);
  assert.doesNotMatch(why, /P1/);
});

test("chosen — an entry whose currency the capture does not carry is refused, never waved through", () => {
  assert.match(chosen([{ code: "P1" }])!, /no currency for the chosen entry of P1 — that it is priced in AAA cannot be shown/);
  assert.match(chosen([{ code: "P1", currency: "AAA" }, { code: "P2" }])!, /chosen entry of P2/, "one unknown among known is still unknown");
});

test("chosen — nothing to place, or no step that places: nothing is judged", () => {
  assert.equal(chosen([]), undefined);
  assert.equal(chosen([{ code: "P1", currency: "BBB" }], false), undefined);
});

// ══ the scenario's own Quote fields ══

test("quoteFields — a Quote currency equal to the named one is fine; so is none", () => {
  assert.equal(quoteFieldsRefusal(AAA, { CurrencyIsoCode: "AAA", Description: "x" }), undefined);
  assert.equal(quoteFieldsRefusal(AAA, { Description: "x" }), undefined);
  assert.equal(quoteFieldsRefusal(AAA, undefined), undefined);
});

test("quoteFields — a Quote currency that differs is refused, with both values", () => {
  assert.match(quoteFieldsRefusal(AAA, { CurrencyIsoCode: "BBB" })!, /names currency AAA, and the scenario's quoteFields set the Quote's CurrencyIsoCode to "BBB"/);
  assert.match(quoteFieldsRefusal(AAA, { CurrencyIsoCode: null })!, /CurrencyIsoCode to null/, "an explicit null is a value, and not the named one");
});
