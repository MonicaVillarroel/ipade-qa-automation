// Unit tests of kit/plan.ts (B1.3) on a small synthetic capture: the plan of a run, the capture's age and scope rules,
// the refusals, the live re-read. No org, no file.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { applyLive, captureFacts, inputClassOf, outcomeOf, planRun, PlanRefused, planValues, productChoices, rereadQueries, soldProducts, type PlanCapture, type PlanRules } from "./plan";

const NOW = new Date("2026-12-04T12:00:00Z");

const rules: PlanRules = {
  priceBook: (country) =>
    country === "US" ? { book: "Book US", currency: "USD", source: "the client's rule: US → Book US" } : country === "CA" ? { book: "Book CA", currency: "CAD", source: "the client's rule: CA → Book CA" } : null,
  sellLifecycle: { field: "Lifecycle__c", closed: ["Closed", "Limited"], rule: "Restrict_Lifecycle", message: "closed for new sales", source: "the rule's story" },
  floorPriceField: "Floor__c",
};

const product = (code: string, name: string, extra: Record<string, unknown> = {}) => ({ key: code, Id: `01t${code}`, ProductCode: code, Name: name, IsActive: true, Lifecycle__c: "Open", ...extra });
const pbe = (code: string, book: string, cur: string, price: number, extra: Record<string, unknown> = {}) => ({
  key: `${code}||${book}|${cur}`,
  Id: `01u${code}${cur}${book.replace(/\W/g, "")}`,
  "Product2.ProductCode": code,
  "Pricebook2.Name": book,
  CurrencyIsoCode: cur,
  UnitPrice: price,
  IsActive: true,
  "ProductSellingModel.Name": "Monthly",
  Floor__c: null,
  ...extra,
});

function capture(over: Partial<{ org: string; capturedAt: string; strategy: string; fellThrough: Record<string, string> }> = {}): PlanCapture {
  return {
    captureId: "20261203-120000-abcdef",
    meta: { captureId: "20261203-120000-abcdef", capturedAt: over.capturedAt ?? "2026-12-03T12:00:00Z", org: over.org ?? "org-a", release: "66.0", toolVersion: "0", schemaVersion: 1, integrity: [] },
    scope: { strategy: (over.strategy ?? "catalog") as "catalog", productCount: 7, pbeCount: 9, truncated: false, coversAllProducts: false, ...(over.fellThrough ? { fellThrough: over.fellThrough } : {}) },
    catalog: {
      products: [
        product("FLAT1", "Flat One"),
        product("CLOSED1", "Closed One", { Lifecycle__c: "Closed" }),
        product("BUNDLE1", "Bundle One"),
        product("C1", "Component Required"),
        product("C2", "Component Default"),
        product("C3", "Component Optional"),
        product("ATTR1", "With Attributes"),
        product("N1", "Same Name"),
        product("N2", "same name "),
      ],
      pbes: [
        pbe("FLAT1", "Book US", "USD", 10, { Floor__c: 8 }),
        pbe("FLAT1", "Book CA", "CAD", 13),
        pbe("FLAT1", "Standard", "USD", 0, { "ProductSellingModel.Name": null }),
        pbe("CLOSED1", "Book US", "USD", 5),
        pbe("BUNDLE1", "Book US", "USD", 100),
        pbe("ATTR1", "Book US", "USD", 20),
        pbe("ATTR1", "Book US", "USD", 200, { "ProductSellingModel.Name": "Annual" }),
        pbe("N1", "Book US", "USD", 1),
      ],
      sellingModelOptions: [
        { key: "FLAT1|Monthly", "Product2.ProductCode": "FLAT1", "ProductSellingModel.Name": "Monthly", IsDefault: true },
        { key: "ATTR1|Monthly", "Product2.ProductCode": "ATTR1", "ProductSellingModel.Name": "Monthly", IsDefault: false },
        { key: "ATTR1|Annual", "Product2.ProductCode": "ATTR1", "ProductSellingModel.Name": "Annual", IsDefault: true },
      ],
      components: [
        { key: "BUNDLE1|C1||G", "ParentProduct.ProductCode": "BUNDLE1", "ChildProduct.ProductCode": "C1", IsComponentRequired: true, IsDefaultComponent: false, Quantity: 1, MinQuantity: 1, MaxQuantity: 5, "ProductComponentGroup.Code": "G" },
        { key: "BUNDLE1|C2||G", "ParentProduct.ProductCode": "BUNDLE1", "ChildProduct.ProductCode": "C2", IsComponentRequired: false, IsDefaultComponent: true, Quantity: 2, MinQuantity: 0, MaxQuantity: 9, "ProductComponentGroup.Code": "G" },
        { key: "BUNDLE1|C3||G", "ParentProduct.ProductCode": "BUNDLE1", "ChildProduct.ProductCode": "C3", IsComponentRequired: false, IsDefaultComponent: false, Quantity: null, MinQuantity: null, MaxQuantity: null, "ProductComponentGroup.Code": "G" },
      ],
      attributes: [
        { key: "ATTR1|A_X", "Product2.ProductCode": "ATTR1", "AttributeDefinition.Code": "A_X", DefaultValue: "1.00" },
        { key: "ATTR1|A_Y", "Product2.ProductCode": "ATTR1", "AttributeDefinition.Code": "A_Y", DefaultValue: null },
      ],
      disqualifications: [
        { key: "CLOSED1||", "Product.ProductCode": "CLOSED1", IsDisqualified: true, EffectiveFromDate: "2026-11-01", EffectiveToDate: "2099-12-31" },
        { key: "FLAT1||", "Product.ProductCode": "FLAT1", IsDisqualified: true, EffectiveFromDate: "2025-01-01", EffectiveToDate: "2025-12-31" },
      ],
      promotionProducts: [{ key: "Promo|PROMO1|FLAT1", "Promotion.PromotionCode": "PROMO1", "Promotion.Name": "Promo One", "Product.ProductCode": "FLAT1" }],
    },
  } as unknown as PlanCapture;
}

const refused = (fn: () => unknown, re: RegExp): void => assert.throws(fn, (e: unknown) => e instanceof PlanRefused && e.exitCode === 2 && re.test(e.message));

test("plan — a flat product in USD: the book, the entry by the default selling model, the floor, every expectation with its source", () => {
  const p = planRun(capture(), { country: "US", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(p.version, 1);
  assert.equal(p.currency, "USD");
  assert.deepEqual(p.priceBook, { value: "Book US", source: "the client's rule: US → Book US" });
  assert.deepEqual(p.capture, { id: "20261203-120000-abcdef", capturedAt: "2026-12-03T12:00:00Z", ageDays: 1, stale: false, scope: "catalog", fallback: null, source: "capture 20261203-120000-abcdef, 1 days old" });
  const f = p.products[0]!;
  assert.equal(f.name, "Flat One");
  assert.equal(f.nameUnique, true);
  assert.equal(f.quantity, 1);
  assert.deepEqual(f.entry.value, { id: "01uFLAT1USDBookUS", unitPrice: 10, active: true, sellingModel: "Monthly" });
  assert.equal(f.entry.source, p.capture.source);
  assert.deepEqual(f.floorPrice, { value: 8, source: p.capture.source });
  assert.equal(f.expectRefusal, null);
  assert.equal(f.disqualified.value, false, "a disqualification that ended in 2025 is not in force");
  assert.equal(f.bundle, false);
  assert.equal(p.inputClass, "flat-usd");
  assert.deepEqual(p.info, []);
});

test("plan — a customer of the second country: the CAD entry of the CA book; a product with no entry there is planned with none and said once", () => {
  const p = planRun(capture(), { country: "CA", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(p.products[0]!.entry.value!.unitPrice, 13);
  assert.equal(p.inputClass, "flat-cad");
  const none = planRun(capture(), { country: "CA", products: [{ code: "BUNDLE1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(none.products[0]!.entry.value, null);
  assert.deepEqual(none.info, ["product BUNDLE1 has no entry in Book CA (CAD) in capture 20261203-120000-abcdef"]);
});

test("plan — a closed product: the refusal is expected, with the rule and its owner; its disqualification in force is a fact", () => {
  const c = planRun(capture(), { country: "US", products: [{ code: "CLOSED1" }] }, rules, { org: "org-a", now: NOW }).products[0]!;
  assert.deepEqual(c.expectRefusal!.value, { rule: "Restrict_Lifecycle", message: "closed for new sales" });
  assert.match(c.expectRefusal!.source, /the rule's story; Lifecycle__c = Closed in capture 20261203-120000-abcdef/);
  assert.equal(c.disqualified.value, true);
});

test("plan — a bundle: its components, the required and default ones expected as lines; class bundle", () => {
  const p = planRun(capture(), { country: "US", products: [{ code: "BUNDLE1" }] }, rules, { org: "org-a", now: NOW });
  const b = p.products[0]!;
  assert.equal(b.bundle, true);
  assert.deepEqual(b.components.map((x) => x.code), ["C1", "C2", "C3"]);
  assert.deepEqual(b.expectedComponents, ["C1", "C2"]);
  assert.equal(p.inputClass, "bundle-usd");
});

test("plan — attributes: defaults, the chosen value over the default; the default selling model picks the entry; an unknown attribute is refused", () => {
  const p = planRun(capture(), { country: "US", products: [{ code: "ATTR1", attributes: { A_Y: "blue" } }] }, rules, { org: "org-a", now: NOW });
  const a = p.products[0]!;
  // The fixture holds no attribute definitions: the data type is not known, each is compared as text, and said.
  assert.deepEqual(a.attributes, [
    { code: "A_X", name: null, dataType: null, compareAs: "text", default: "1.00", chosen: null, value: "1.00", expected: "1.00" },
    { code: "A_Y", name: null, dataType: null, compareAs: "text", default: null, chosen: "blue", value: "blue", expected: "blue" },
  ]);
  assert.ok(p.info.some((l) => /attribute A_X of ATTR1: its definition is not in capture/.test(l)));
  assert.equal(a.defaultSellingModel, "Annual");
  assert.equal(a.entry.value!.unitPrice, 200);
  assert.equal(p.inputClass, "attributes-usd");
  refused(() => planRun(capture(), { country: "US", products: [{ code: "ATTR1", attributes: { A_Z: "1" } }] }, rules, { org: "org-a", now: NOW }), /no attribute A_Z.*A_X, A_Y/);
});

test("plan — several products, or a quantity over one, is the class lines; namesakes are said, since the screen finds by name", () => {
  const p = planRun(capture(), { country: "US", products: [{ code: "N1" }, { code: "FLAT1", promotion: "PROMO1", discountPct: 5 }] }, rules, { org: "org-a", now: NOW });
  assert.equal(p.inputClass, "lines-usd");
  assert.equal(p.products[0]!.nameUnique, false);
  assert.deepEqual(p.products[0]!.namesakes, ["N2"]);
  assert.match(p.info[0]!, /N1 shares its name "Same Name" with N2/);
  assert.deepEqual(p.products[1]!.promotion, { code: "PROMO1", name: "Promo One", onProduct: true, matchBy: "name", match: "Promo One" });
  assert.equal(p.products[1]!.discountPct, 5);
  assert.equal(planRun(capture(), { country: "US", products: [{ code: "FLAT1", quantity: 2 }] }, rules, { org: "org-a", now: NOW }).inputClass, "lines-usd");
  // A promotion that exists but is not on this product is planned as such: whether the org applies it is the check's.
  assert.deepEqual(planRun(capture(), { country: "US", products: [{ code: "N1", promotion: "PROMO1" }] }, rules, { org: "org-a", now: NOW }).products[0]!.promotion, { code: "PROMO1", name: "Promo One", onProduct: false, matchBy: "name", match: "Promo One" });
});

// ── 2026-12-04, after the first universal scenario ──

test("plan NEGATIVE — a run whose every product is not offered or refused is class `refused`, never the class of an open product", () => {
  // CLOSED1 is closed and disqualified (not offered); a closed product that is not disqualified is refused by the rule.
  const notOffered = planRun(capture(), { country: "US", products: [{ code: "CLOSED1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(notOffered.inputClass, "refused-usd");
  assert.notEqual(notOffered.inputClass, planRun(capture(), { country: "US", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW }).inputClass);
  assert.equal(notOffered.products[0]!.outcome.value, "notOffered");
  assert.match(notOffered.products[0]!.outcome.source, /product disqualification in force/);
  assert.equal(notOffered.expectedLines, 0);
  const noDq = { ...capture(), catalog: { ...capture().catalog, disqualifications: [] } } as unknown as PlanCapture;
  const ruled = planRun(noDq, { country: "CA", products: [{ code: "CLOSED1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(ruled.products[0]!.outcome.value, "refused");
  assert.equal(ruled.inputClass, "refused-cad");
});

test("plan NEGATIVE — some products taken and some not is class `mixed`; the expected lines count only those taken and their components", () => {
  const p = planRun(capture(), { country: "US", products: [{ code: "BUNDLE1" }, { code: "CLOSED1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(p.inputClass, "mixed-usd");
  assert.equal(p.expectedLines, 3, "BUNDLE1 and its two expected components; nothing of CLOSED1");
  assert.deepEqual(soldProducts(p.products).map((x) => x.code), ["BUNDLE1"]);
});

test("plan — the outcome by door: not offered is the catalog browser's; through the API a closed product is refused, an open one taken", () => {
  assert.equal(outcomeOf({ expectRefusal: { x: 1 }, disqualified: { value: true }, outcome: { value: "notOffered" } }, "ui"), "notOffered");
  assert.equal(outcomeOf({ expectRefusal: { x: 1 }, disqualified: { value: true }, outcome: { value: "notOffered" } }, "api"), "refused");
  assert.equal(outcomeOf({ expectRefusal: null, disqualified: { value: true }, outcome: { value: "notOffered" } }, "api"), "line");
  // A plan written before `outcome` existed is read from its two facts.
  assert.equal(outcomeOf({ expectRefusal: { x: 1 }, disqualified: { value: false } }), "refused");
  assert.equal(outcomeOf({ expectRefusal: null, disqualified: { value: false } }), "line");
});

test("plan — attributes by their data type: a numeric type is compared as a number ('1.50' is 1.5), a text or picklist as text", () => {
  const typed = {
    ...capture(),
    catalog: {
      ...capture().catalog,
      attributes: [
        { key: "ATTR1|A_X", "Product2.ProductCode": "ATTR1", "AttributeDefinition.Code": "A_X", DefaultValue: "1.50" },
        { key: "ATTR1|A_Y", "Product2.ProductCode": "ATTR1", "AttributeDefinition.Code": "A_Y", DefaultValue: "0012" },
      ],
      attributeDefinitions: [
        { key: "X", Code: "A_X", DataType: "Currency", Label: "Fee X" },
        { key: "Y", Code: "A_Y", DataType: "Picklist", Label: "Code Y" },
      ],
    },
  } as unknown as PlanCapture;
  const p = planRun(typed, { country: "US", products: [{ code: "ATTR1" }] }, rules, { org: "org-a", now: NOW });
  const [x, y] = p.products[0]!.attributes;
  assert.deepEqual([x!.compareAs, x!.expected, x!.name, x!.dataType], ["number", 1.5, "Fee X", "Currency"]);
  assert.deepEqual([y!.compareAs, y!.expected], ["text", "0012"], "a picklist value that looks like a number stays text");
  // A chosen value that is no number, of a numeric type, is compared as that text (an honest FAIL), and said.
  const bad = planRun(typed, { country: "US", products: [{ code: "ATTR1", attributes: { A_X: "abc" } }] }, rules, { org: "org-a", now: NOW });
  assert.equal(bad.products[0]!.attributes[0]!.expected, "abc");
  assert.ok(bad.info.some((l) => /"abc" is not a number though its data type is Currency/.test(l)));
});

test("plan — a promotion is matched by the key the client names: by name by default, by code when the rule says so; no name is said", () => {
  const byCode = planRun(capture(), { country: "US", products: [{ code: "FLAT1", promotion: "PROMO1" }] }, { ...rules, promotionMatch: "code" }, { org: "org-a", now: NOW });
  assert.deepEqual(byCode.products[0]!.promotion, { code: "PROMO1", name: "Promo One", onProduct: true, matchBy: "code", match: "PROMO1" });
  const nameless = { ...capture(), catalog: { ...capture().catalog, promotionProducts: [{ key: "k", "Promotion.PromotionCode": "PROMO1", "Promotion.Name": null, "Product.ProductCode": "FLAT1" }] } } as unknown as PlanCapture;
  const p = planRun(nameless, { country: "US", products: [{ code: "FLAT1", promotion: "PROMO1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(p.products[0]!.promotion!.match, null);
  assert.ok(p.info.some((l) => /holds no name for it/.test(l)));
});

test("plan NEGATIVE — values of the wrong shape are refused before planning; a run's inputs are taken without a cast", () => {
  refused(() => planValues({ country: 3, products: [] }), /"country" is not a text/);
  refused(() => planValues({ country: "US", products: "A" }), /"products" is not a list/);
  refused(() => planValues({ country: "US", products: [{ code: "A", quantity: "2" }] }), /products\[0\]\.quantity is not a number/);
  refused(() => planValues({ country: "US", products: [{ code: "A", attributes: { X: 1 } }] }), /attributes is not an object of code → text/);
  // A record of declared fields (what `run.inputs.values` is), extra fields left to the script.
  const values: Record<string, unknown> = { country: "US", saleType: "new", products: [{ code: "FLAT1", quantity: 1 }] };
  assert.deepEqual(planValues(values), { country: "US", products: [{ code: "FLAT1", quantity: 1 }] });
  assert.equal(planRun(capture(), values, rules, { org: "org-a", now: NOW }).inputClass, "flat-usd");
});

test("plan — the live re-read moves the outcome and the class when a product closed since the capture", () => {
  const noDq = { ...capture(), catalog: { ...capture().catalog, disqualifications: [] } } as unknown as PlanCapture;
  const p = planRun(noDq, { country: "US", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(p.inputClass, "flat-usd");
  const live = applyLive(p, { entries: [{ Id: "01uFLAT1USDBookUS", UnitPrice: 10, IsActive: true, Floor__c: 8, Product2: { Id: "01tFLAT1", IsActive: true, Lifecycle__c: "Closed" } }] }, rules, new Date("2026-12-04T12:05:00Z"));
  assert.equal(live.products[0]!.outcome.value, "refused");
  assert.equal(live.inputClass, "refused-usd");
  assert.equal(live.expectedLines, 0);
  assert.ok(live.info.some((l) => /input class moved .* flat-usd by the capture, refused-usd now/.test(l)));
});

test("plan — refusals: another org, a sampled scope, a product, promotion or country the capture or the rules do not know", () => {
  refused(() => planRun(capture({ org: "org-b" }), { country: "US", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW }), /of org org-b, not org-a/);
  refused(() => planRun(capture({ strategy: "sample", fellThrough: { catalog: "no catalog" } }), { country: "US", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW }), /sample of products/);
  refused(() => planRun(capture(), { country: "US", products: [{ code: "NOPE" }] }, rules, { org: "org-a", now: NOW }), /product NOPE is not in capture/);
  refused(() => planRun(capture(), { country: "US", products: [{ code: "FLAT1", promotion: "NOPE" }] }, rules, { org: "org-a", now: NOW }), /promotion NOPE is not in capture/);
  refused(() => planRun(capture(), { country: "MX", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW }), /no price book is known for a customer of country MX/);
  refused(() => planRun(capture(), { country: "US", products: [] }, rules, { org: "org-a", now: NOW }), /no product chosen/);
});

test("plan — an old capture is flagged, not refused; a fallback that is not the sample is used and flagged", () => {
  const old = planRun(capture({ capturedAt: "2026-11-20T12:00:00Z" }), { country: "US", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW });
  assert.equal(old.capture.stale, true);
  assert.equal(old.capture.ageDays, 14);
  assert.match(old.info[0]!, /is 14 days old \(over 7\)/);
  assert.equal(old.products[0]!.entry.source, "capture 20261203-120000-abcdef, 14 days old");
  const fb = captureFacts(capture({ strategy: "pricebook", fellThrough: { catalog: "no catalog" } }), "org-a", NOW);
  assert.equal(fb.fallback, "pricebook");
  assert.match(planRun(capture({ strategy: "pricebook", fellThrough: { catalog: "x" } }), { country: "US", products: [{ code: "FLAT1" }] }, rules, { org: "org-a", now: NOW }).info.join(), /fell back to "pricebook"/);
});

test("plan — the live re-read: queries by Id list; the live value becomes the expectation, a difference is one INFO line", () => {
  const p = planRun(capture(), { country: "CA", products: [{ code: "FLAT1" }, { code: "BUNDLE1" }] }, rules, { org: "org-a", now: NOW });
  const q = rereadQueries(p, rules);
  assert.deepEqual(q.map((x) => x.name), ["plan: price-book entries read live", "plan: products read live"]);
  assert.equal(q[0]!.soql, "SELECT Id, UnitPrice, IsActive, Floor__c, Product2Id, Product2.Id, Product2.ProductCode, Product2.IsActive, Product2.Lifecycle__c FROM PricebookEntry WHERE Id IN ('01uFLAT1CADBookCA')");
  assert.equal(q[1]!.soql, "SELECT Id, ProductCode, IsActive, Lifecycle__c FROM Product2 WHERE Id IN ('01tBUNDLE1')");
  const at = new Date("2026-12-04T12:05:00Z");
  const live = applyLive(
    p,
    {
      entries: [{ Id: "01uFLAT1CADBookCA", UnitPrice: 14, IsActive: true, Floor__c: null, Product2: { Id: "01tFLAT1", IsActive: true, Lifecycle__c: "Open" } }],
      products: [{ Id: "01tBUNDLE1", IsActive: true, Lifecycle__c: "Limited" }],
    },
    rules,
    at,
  );
  const f = live.products[0]!;
  assert.deepEqual(f.entry, { value: { id: "01uFLAT1CADBookCA", unitPrice: 14, active: true, sellingModel: "Monthly" }, source: "read live at 2026-12-04T12:05:00.000Z" });
  assert.deepEqual(
    live.info.filter((l) => /stale/.test(l)),
    [
      'capture 20261203-120000-abcdef is stale for the unit price of FLAT1: it held 13, the org holds 14',
      'capture 20261203-120000-abcdef is stale for the sell lifecycle of BUNDLE1: it held "Open", the org holds "Limited"',
    ],
  );
  assert.ok(live.products[1]!.expectRefusal, "a product closed since the capture is expected to be refused");
  assert.equal(live.live, at.toISOString());
  assert.equal(p.live, null, "the plan given is not changed");
  // An entry the org no longer holds: the expectation becomes "no entry", said once.
  const gone = applyLive(p, { entries: [], products: [] }, rules, at);
  assert.equal(gone.products[0]!.entry.value, null);
  assert.ok(gone.info.some((l) => /stale for the entry of FLAT1 in Book CA/.test(l)));
});

test("plan — choices for a form: code, name, sellable, bundle, attributes, books", () => {
  const c = productChoices(capture(), rules);
  const by = Object.fromEntries(c.map((x) => [x.code, x]));
  assert.equal(by["CLOSED1"]!.sellable, false);
  assert.equal(by["FLAT1"]!.sellable, true);
  assert.equal(by["BUNDLE1"]!.bundle, true);
  assert.equal(by["ATTR1"]!.attributes, 2);
  assert.deepEqual(by["FLAT1"]!.books, ["Book CA CAD", "Book US USD", "Standard USD"]);
  assert.equal(inputClassOf({ products: [], currency: "USD" }), "flat-usd");
});
