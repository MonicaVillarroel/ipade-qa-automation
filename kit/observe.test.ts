// Unit tests of kit/observe.ts (B1.4): the observation's shape, acquired-absent against not-acquired, the ends by facts.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { acquired, endsReached, NotAcquired, observation, validateObservation, type EndRules, type ObservedLine, type Observation } from "./observe";
import type { PlannedProduct } from "./plan";

const RULES: EndRules = { quoteFirstStatus: ["Draft"], pricingComplete: ["Completed"] };
const AT = "2026-12-04T12:00:00.000Z";

const planned = (code: string, o: Partial<Pick<PlannedProduct, "expectRefusal" | "expectedComponents">> = {}) =>
  ({ code, expectRefusal: o.expectRefusal ?? null, expectedComponents: o.expectedComponents ?? [] }) as PlannedProduct;
const line = (code: string, o: Partial<ObservedLine> = {}): ObservedLine => ({
  code,
  name: `Name of ${code}`,
  quantity: 1,
  entryId: `01u${code}`,
  listPrice: 10,
  unitPrice: 10,
  sellingModel: "Monthly",
  parentCode: null,
  attributes: null,
  promotions: null,
  discountPct: null,
  ...o,
});
const customer = { accountId: "001A", accountName: "Test acc", country: "US", contactId: "003A", opportunityId: "006A", opportunityRecordType: "New", locationAccounts: 3 };
const quote = { quoteId: "0Q0A", number: "00001234", currency: "USD", priceBook: "Book US", status: "Draft" };

const obsOf = (stage: Observation["stage"], parts: Partial<Observation>): Observation => observation({ stage, door: "ui", at: AT, queries: [`after ${stage}`], ...parts });

test("observe — an observation of every part is accepted; null is a value read and empty", () => {
  const o = obsOf("price", { customer, quote: { ...quote, priceBook: null }, lines: [line("A")], price: { pricingStatus: "Completed", total: 10, linesPriced: 1, refused: null }, shown: { "quote number": "00001234" } });
  assert.equal(o.version, 1);
  assert.equal(o.quote!.priceBook, null);
  assert.deepEqual(validateObservation(o), []);
});

test("observe — a value never acquired is the tool's failure: NotAcquired, never a filled-in value", () => {
  assert.throws(
    () => obsOf("quote", { quote: { ...quote, priceBook: undefined as unknown as null } }),
    (e: unknown) => e instanceof NotAcquired && e.stage === "quote" && /quote\.priceBook/.test(e.message) && /not the org's/.test(e.message),
  );
  assert.throws(() => obsOf("lines", { lines: [line("A", { unitPrice: undefined as unknown as null })] }), (e: unknown) => e instanceof NotAcquired && /lines\[0\]\.unitPrice/.test(e.message));
  assert.throws(() => obsOf("quote", { door: "ui", shown: { "Browse Catalogs": undefined as unknown as null } }), NotAcquired);
  assert.equal(acquired(null, "quote", "the book"), null);
  assert.equal(acquired("Book US", "quote", "the book"), "Book US");
  assert.throws(() => acquired(undefined, "lines", "the lines query"), NotAcquired);
});

test("observe — absence acquired is recorded as evidence, and the screen part only on the screen door", () => {
  const o = observation({ stage: "lines", door: "api", at: AT, queries: ["lines"], lines: [], absent: ["line:B"] });
  assert.deepEqual(o.absent, ["line:B"]);
  assert.match(validateObservation({ ...o, shown: { x: "y" } }).join(), /screen door's only/);
  assert.match(validateObservation({ ...o, version: 2, stage: "order", at: "yesterday" }).join(), /version.*stage.*ISO/);
});

test("observe — ends by facts: each end reached in order, with the facts that say so", () => {
  const plan = { products: [planned("A"), planned("B", { expectedComponents: ["C"] })] };
  const all = [
    obsOf("customer", { customer }),
    obsOf("quote", { quote }),
    obsOf("lines", { lines: [line("A"), line("B"), line("C", { parentCode: "B" })] }),
    obsOf("price", { lines: [line("A"), line("B"), line("C", { parentCode: "B" })], price: { pricingStatus: "Completed", total: 30, linesPriced: 3, refused: null } }),
  ];
  const e = endsReached(plan, all, RULES);
  assert.equal(e.reached, "price");
  assert.match(e.ends.customer.why, /Account 001A, Contact 003A, Opportunity 006A/);
  assert.match(e.ends.lines.why, /3 planned line\(s\)/);
});

test("observe — an end not reached is an observed outcome with its reason; later ends do not count", () => {
  const plan = { products: [planned("A"), planned("B", { expectedComponents: ["C"] })] };
  // The component is there but not under its root: lines not reached, though pricing looks complete.
  const e = endsReached(
    plan,
    [obsOf("customer", { customer }), obsOf("quote", { quote }), obsOf("price", { lines: [line("A"), line("B"), line("C")], price: { pricingStatus: "Completed", total: 30, linesPriced: 3, refused: null } })],
    RULES,
  );
  assert.equal(e.reached, "quote");
  assert.match(e.ends.lines.why, /no line of C under B/);
  assert.equal(e.ends.price.reached, false);
  assert.match(e.ends.price.why, /earlier end was not reached/);
  // A quote in another status than the first, and an unpriced line.
  assert.match(endsReached(plan, [obsOf("customer", { customer }), obsOf("quote", { quote: { ...quote, status: "Approved" } })], RULES).ends.quote.why, /status Approved, not Draft/);
  const unpriced = endsReached({ products: [planned("A")] }, [obsOf("customer", { customer }), obsOf("quote", { quote }), obsOf("price", { lines: [line("A", { unitPrice: null })], price: { pricingStatus: "Completed", total: 0, linesPriced: 0, refused: null } })], RULES);
  assert.equal(unpriced.reached, "lines");
  assert.match(unpriced.ends.price.why, /no unit price on A/);
  // A customer without its Contact.
  assert.match(endsReached(plan, [obsOf("customer", { customer: { ...customer, contactId: null } })], RULES).ends.customer.why, /missing: Contact/);
});

test("observe — a product expected to be refused is not wanted as a line; only refused products: lines is not an end to reach", () => {
  const refusal = { value: { rule: "R", message: "closed" }, source: "s" };
  const mixed = { products: [planned("A"), planned("X", { expectRefusal: refusal })] };
  const obs = [obsOf("customer", { customer }), obsOf("quote", { quote }), obsOf("lines", { lines: [line("A")] })];
  assert.equal(endsReached(mixed, obs, RULES).reached, "lines");
  const only = endsReached({ products: [planned("X", { expectRefusal: refusal })] }, [...obs.slice(0, 2), obsOf("lines", { lines: [], absent: ["line:X"] })], RULES);
  assert.equal(only.reached, "quote");
  assert.match(only.ends.lines.why, /every product is expected to be refused/);
});
