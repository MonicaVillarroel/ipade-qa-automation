// Required assertions written once per class (2026-12-04, after the first universal scenario): `each` over a role of
// the plan's products, the name a template, the plan paths the member's own, the evidence bound to the member's row.
// End to end without an org: a plan from a small capture (kit/plan.ts), observations, the kit's stage checks
// (kit/stage-checks.ts) made into rows as `run.check` makes them, the kept answers a reader would keep, then
// `judgeRequired`. The point: ANOTHER product of a proven class is judged by the same assertions as the sample's own.
// The negative cases first: each way a script could lose a check's teeth for one member must still fail.
import { strict as assert } from "node:assert";
import { isDeepStrictEqual } from "node:util";
import { test } from "node:test";
import { observation, type EndRules, type ObservedLine, type Observation } from "./observe";
import { planRun, type Plan, type PlanCapture, type PlanRules } from "./plan";
import { instancesOf, judgeRequired, membersOf, validateRequired, type JudgedRow, type RequiredAssertion, type RequiredContext } from "./required";
import { stageChecks, type CheckRow, type CriterionSpec } from "./stage-checks";

const NOW = new Date("2026-12-04T12:00:00Z");
const AT = "2026-12-04T12:10:00.000Z";
const END: EndRules = { quoteFirstStatus: ["Draft"], pricingComplete: ["Done"] };
const rules: PlanRules = {
  priceBook: (c) => (c === "US" ? { book: "Book US", currency: "USD", source: "rule US" } : null),
  sellLifecycle: { field: "Lifecycle__c", closed: ["Closed"], rule: "Restrict", message: "closed for new sales", source: "story Y" },
};
const prod = (code: string, extra: Record<string, unknown> = {}) => ({ key: code, Id: `01t${code}`, ProductCode: code, Name: `Prod ${code}`, IsActive: true, Lifecycle__c: "Open", ...extra });
const pbe = (code: string, price: number) => ({ key: `${code}|US`, Id: `01u${code}`, "Product2.ProductCode": code, "Pricebook2.Name": "Book US", CurrencyIsoCode: "USD", UnitPrice: price, IsActive: true, "ProductSellingModel.Name": "Monthly" });
const cap = {
  captureId: "cap1",
  meta: { captureId: "cap1", capturedAt: "2026-12-03T12:00:00Z", org: "o", release: "66.0", toolVersion: "0", schemaVersion: 1, integrity: [] },
  scope: { strategy: "catalog", productCount: 6, pbeCount: 5, truncated: false, coversAllProducts: false },
  catalog: {
    products: [prod("A"), prod("A2"), prod("B"), prod("K"), prod("T"), prod("D", { Lifecycle__c: "Closed" })],
    pbes: [pbe("A", 10), pbe("A2", 20), pbe("B", 100), pbe("K", 5), pbe("T", 4.95)],
    components: [{ key: "B|K", "ParentProduct.ProductCode": "B", "ChildProduct.ProductCode": "K", IsComponentRequired: true, IsDefaultComponent: true }],
    attributes: [{ key: "T|FEE", "Product2.ProductCode": "T", "AttributeDefinition.Code": "FEE", DefaultValue: "1.50" }],
    attributeDefinitions: [{ key: "FEE", Code: "FEE", DataType: "Currency", Label: "Fee" }],
    disqualifications: [{ key: "D||", "Product.ProductCode": "D", IsDisqualified: true, EffectiveFromDate: "2026-11-01", EffectiveToDate: "2099-12-31" }],
  },
} as unknown as PlanCapture;
const planOf = (codes: string[]): Plan => planRun(cap, { country: "US", products: codes.map((code) => ({ code })) }, rules, { org: "o", now: NOW });

const CRITERIA: CriterionSpec[] = [
  { ac: "AC4", needs: ["price", "lines.unitPrice"] },
  { ac: "AC1", needs: ["customer"] },
  { ac: "AC2", needs: ["quote"] },
  { ac: "AC3", needs: ["lines", "offered"] },
];
const UI = { customer: "ui", quote: "ui", lines: "ui", price: "ui" } as const;

/** A line as the reader kept it (the answer of the lines query) and as the observation holds it. */
interface Made {
  code: string;
  parent?: string;
  qty?: number;
  list?: number;
  net?: number | null;
  attrs?: Record<string, string | null>;
}

/** The class-level assertions: written once, for every member of a role. */
const CLASS_REQ: RequiredAssertion[] = [
  { ac: "AC1", group: "Customer", check: "an Account was made", expected: true, evidence: { query: "account", aggregate: "exists" } },
  { ac: "AC3", group: "Lines", each: "sold", check: "{code}: a line on the quote", expected: 1, evidence: { query: "lines", where: { "Product2.ProductCode": "plan:@.code", ParentQuoteLineItemId: null }, aggregate: "count" } },
  { ac: "AC3", group: "Lines", each: "sold", check: "{code}: quantity", expected: { from: "plan:@.quantity" }, evidence: { query: "lines", where: { "Product2.ProductCode": "plan:@.code", ParentQuoteLineItemId: null }, field: "Quantity", ifNone: null } },
  { ac: "AC3", group: "Lines", each: "priced", check: "{code}: list price", expected: { from: "plan:@.entry.value.unitPrice" }, evidence: { query: "lines", where: { "Product2.ProductCode": "plan:@.code", ParentQuoteLineItemId: null }, field: "ListPrice", ifNone: null } },
  { ac: "AC4", group: "Price", each: "priced", check: "{code}: unit price", expected: { from: "plan:@.entry.value.unitPrice" }, evidence: { query: "lines", where: { "Product2.ProductCode": "plan:@.code", ParentQuoteLineItemId: null }, field: "NetUnitPrice", ifNone: null } },
  {
    ac: "AC3",
    group: "Lines",
    each: "component",
    check: "{root}: component {code} under its root",
    expected: 1,
    evidence: { query: "lines", where: { "Product2.ProductCode": "plan:@.code", "ParentQuoteLineItem.Product2.ProductCode": "plan:@product.code" }, aggregate: "count" },
  },
  {
    ac: "AC3",
    group: "Lines",
    each: "attribute",
    check: "{code}: attribute {attribute}",
    expected: { from: "plan:@.expected" },
    evidence: { query: "attributes", where: { "QuoteLineItem.Product2.ProductCode": "plan:@product.code", "AttributeDefinition.Code": "plan:@.code" }, field: "AttributeValue", as: "plan:@.compareAs", ifNone: null },
  },
  // A run that expects no line has no price stage: the price's assertion is written for the classes that do.
  {
    ac: "AC4",
    group: "Price",
    check: "every line priced",
    expected: { from: "plan:expectedLines" },
    evidence: { query: "lines", where: { NetUnitPrice: { notNull: true } }, aggregate: "count" },
    applies: { classes: ["flat-usd", "bundle-usd", "attributes-usd", "lines-usd", "mixed-usd"] },
  },
  { ac: "AC3", group: "Lines", each: "unsold", check: "{code}: no line on the quote", expected: 0, evidence: { query: "lines", where: { "Product2.ProductCode": "plan:@.code" }, aggregate: "count" } },
  { ac: "AC3", group: "Lines", each: "notOffered", check: "{code}: offered in the catalog", expected: false, evidence: { offered: "plan:@.code" } },
];

/**
 * One run, as the kit would see it: observations, the kept answers, and the rows `run.check` makes from the stage
 * checks (status by `ok`, else equality). `tamper` changes the rows before judging, as a faulty script would.
 */
function world(plan: Plan, made: Made[], o: { offered?: Record<string, boolean>; tamper?: (rows: JudgedRow[]) => JudgedRow[]; dropField?: string } = {}): RequiredContext {
  const lines: ObservedLine[] = made.map((m) => ({
    code: m.code,
    name: `Prod ${m.code}`,
    quantity: m.qty ?? 1,
    entryId: `01u${m.code}`,
    listPrice: m.list ?? null,
    unitPrice: m.net === undefined ? (m.list ?? null) : m.net,
    sellingModel: "Monthly",
    parentCode: m.parent ?? null,
    attributes: m.attrs ?? {},
    promotions: [],
    discountPct: null,
  }));
  const sold = lines.length > 0;
  const obs: Observation[] = [
    observation({ stage: "customer", door: "ui", at: AT, queries: ["account"], customer: { accountId: "001", accountName: "T", country: "US", contactId: "003", opportunityId: "006", opportunityRecordType: null, locationAccounts: 3 } }),
    observation({ stage: "quote", door: "ui", at: AT, queries: ["quote"], quote: { quoteId: "0Q0", number: "1", currency: "USD", priceBook: "Book US", status: "Draft" } }),
    observation({ stage: "lines", door: "ui", at: AT, queries: ["lines", "attributes"], lines, ...(o.offered ? { offered: o.offered } : {}) }),
    ...(sold ? [observation({ stage: "price", door: "ui", at: AT, queries: ["price"], price: { pricingStatus: "Done", total: 1, linesPriced: lines.length, refused: null } })] : []),
  ];
  const lineRows = made.map((m, i) => {
    const r: Record<string, unknown> = {
      Id: `0QL${i}`,
      Product2: { ProductCode: m.code },
      Quantity: m.qty ?? 1,
      ListPrice: m.list ?? null,
      NetUnitPrice: m.net === undefined ? (m.list ?? null) : m.net,
      ParentQuoteLineItemId: m.parent ? `0QL-${m.parent}` : null,
      ParentQuoteLineItem: m.parent ? { Product2: { ProductCode: m.parent } } : null,
    };
    if (o.dropField) delete r[o.dropField];
    return r;
  });
  const attrRows = made.flatMap((m) => Object.entries(m.attrs ?? {}).map(([k, v]) => ({ QuoteLineItem: { Product2: { ProductCode: m.code } }, AttributeDefinition: { Code: k }, AttributeValue: v })));
  const checkRows: CheckRow[] = stageChecks(plan, obs, { door: UI, end: "price", endRules: END, criteria: CRITERIA });
  let rows: JudgedRow[] = checkRows.map((r) =>
    r.kind === "notRun"
      ? { group: r.group, field: r.name, status: "INFO", missing: true, ...(r.ac ? { ac: r.ac } : {}) }
      : { group: r.group, field: r.name, status: (r.ok ?? isDeepStrictEqual(r.expected, r.actual)) ? "PASS" : "FAIL", expected: r.expected, actual: r.actual, ...(r.ac ? { ac: r.ac } : {}) },
  );
  if (o.tamper) rows = o.tamper(rows);
  return {
    rows,
    queries: [
      { name: "account", rows: [{ Id: "001" }] },
      { name: "lines", rows: lineRows },
      { name: "attributes", rows: attrRows },
    ],
    plan: JSON.parse(JSON.stringify(plan)),
    shown: {},
    offered: o.offered ?? {},
    door: "ui",
    inputClass: plan.inputClass,
    hasInputs: true,
    linesDoor: "ui",
  };
}
const flat = (code: string, price: number): Made[] => [{ code, list: price }];
const setRow = (name: string, patch: Partial<JudgedRow>) => (rows: JudgedRow[]) => rows.map((r) => (r.field === name ? { ...r, ...patch } : r));

// ── NEGATIVE: each must fail, for one member of the class ──

test("class NEGATIVE — a check omitted for ONE product of a two-product run is not a result, though the other product's is there", () => {
  const p = planOf(["A", "A2"]);
  const why = judgeRequired(CLASS_REQ, world(p, [...flat("A", 10), ...flat("A2", 20)], { tamper: (rows) => rows.filter((r) => r.field !== "A2: quantity") }));
  assert.match(why!, /required check AC3 · Lines · A2: quantity was omitted/);
});

test("class NEGATIVE — another product's value on this product's row (A's price reported as A2's) is not what its evidence holds", () => {
  const p = planOf(["A", "A2"]);
  const why = judgeRequired(CLASS_REQ, world(p, [...flat("A", 10), ...flat("A2", 20)], { tamper: setRow("A2: list price", { actual: 10, status: "FAIL" }) }));
  assert.match(why!, /A2: list price was not what its evidence holds \(10 judged, 20 in the evidence\)/);
});

test("class NEGATIVE — a PASS forced over a wrong price, for the second member only, does not satisfy its assertion", () => {
  const p = planOf(["A", "A2"]);
  const why = judgeRequired(CLASS_REQ, world(p, [...flat("A", 10), { code: "A2", list: 20, net: 25 }], { tamper: setRow("A2: unit price", { status: "PASS" }) }));
  assert.match(why!, /A2: unit price was PASS, but its expectation against its evidence gives FAIL/);
});

test("class NEGATIVE — a member's expectation changed by the script (another quantity) does not satisfy it", () => {
  const p = planOf(["A2"]);
  const why = judgeRequired(CLASS_REQ, world(p, flat("A2", 20), { tamper: setRow("A2: quantity", { expected: 2 }) }));
  assert.match(why!, /A2: quantity was given another expectation \(2, not 1\)/);
});

test("class NEGATIVE — a field the kept answer never read is not acquired: refused under a `where` operator too, never a count", () => {
  const p = planOf(["A"]);
  assert.match(judgeRequired(CLASS_REQ, world(p, flat("A", 10), { dropField: "NetUnitPrice" }))!, /NetUnitPrice of a row of "lines" was not read/);
});

test("class NEGATIVE — a planned line the org did not make is a judged FAIL in each of its rows, a result; never 'omitted'", () => {
  const p = planOf(["A", "A2"]);
  const ctx = world(p, flat("A", 10));
  assert.equal(judgeRequired(CLASS_REQ, ctx), null, "every required row of A2 is there, judged FAIL with no value");
  const a2 = ctx.rows.filter((r) => r.field.startsWith("A2:"));
  assert.deepEqual(a2.map((r) => [r.field, r.status, r.actual]), [
    ["A2: a line on the quote", "FAIL", 0],
    ["A2: quantity", "FAIL", null],
    ["A2: price-book entry", "FAIL", null],
    ["A2: list price", "FAIL", null],
    ["A2: selling model", "FAIL", null],
    ["A2: unit price", "FAIL", null],
  ]);
  // Without `ifNone`, no row is no evidence: the assertion is refused, as before.
  const strict = CLASS_REQ.map((a) => JSON.parse(JSON.stringify(a, (k, v) => (k === "ifNone" ? undefined : v))) as RequiredAssertion);
  assert.match(judgeRequired(strict, ctx)!, /"lines" has 0 rows where Product2\.ProductCode = "A2", ParentQuoteLineItemId = null; the evidence needs exactly one/);
  // `ifNone` reads no row as no value only: a null judged where the row exists is not what the evidence holds.
  const forged = world(p, [...flat("A", 10), ...flat("A2", 20)], { tamper: setRow("A2: quantity", { actual: null, status: "FAIL" }) });
  assert.match(judgeRequired(CLASS_REQ, forged)!, /A2: quantity was not what its evidence holds \(null judged, 1 in the evidence\)/);
});

test("class NEGATIVE — a member's row given INFO in place of its judgement does not satisfy it", () => {
  const p = planOf(["B"]);
  const why = judgeRequired(CLASS_REQ, world(p, [{ code: "B", list: 100 }, { code: "K", parent: "B", list: 5, net: 0 }], { tamper: setRow("B: component K under its root", { status: "INFO", missing: true }) }));
  assert.match(why!, /B: component K under its root was INFO, not judged/);
});

test("class NEGATIVE — whether the catalog offered a product never recorded is no evidence: not a result", () => {
  const p = planOf(["D"]);
  // The stage check makes the row INFO when nothing was recorded; a script that judged it anyway is refused too.
  assert.match(judgeRequired(CLASS_REQ, world(p, []))!, /D: offered in the catalog was INFO, not judged/);
  const forged = world(p, [], { tamper: (rows) => rows.map((r) => (r.field === "D: offered in the catalog" ? { group: r.group, field: r.field, ac: "AC3", status: "PASS", expected: false, actual: false } : r)) });
  assert.match(judgeRequired(CLASS_REQ, forged)!, /whether the catalog offered "D" was not recorded/);
});

test("class NEGATIVE — a templated assertion on a run that recorded no plan cannot be placed: not a result", () => {
  const ctx = { ...world(planOf(["A"]), flat("A", 10)), plan: null };
  assert.match(judgeRequired(CLASS_REQ, ctx)!, /could not be placed: the run recorded no plan with products/);
});

test("class NEGATIVE — the same product twice makes two members with one identity: refused, never one row judged for both", () => {
  const p = planOf(["A", "A"]);
  const why = judgeRequired(CLASS_REQ, world(p, [...flat("A", 10), ...flat("A", 10)]));
  assert.match(why!, /is asked twice of this run|was made 2 times|has 2 rows/);
});

test("class NEGATIVE — validation: a template must name its member's tokens; unknown tokens and `plan:@` without `each` are refused", () => {
  const base = { ac: "AC3", expected: 1, evidence: { query: "lines", aggregate: "count" } };
  assert.match(validateRequired([{ ...base, each: "sold", check: "quantity" }], true).join("\n"), /names \{code\} in "check"/);
  assert.match(validateRequired([{ ...base, each: "component", check: "{code} under its root" }], true).join("\n"), /names \{root\} in "check"/);
  assert.match(validateRequired([{ ...base, each: "attribute", check: "{code}: attribute" }], true).join("\n"), /names \{attribute\} in "check"/);
  assert.match(validateRequired([{ ...base, each: "sold", check: "{code}: {colour}" }], true).join("\n"), /\{colour\} is not a token of sold/);
  assert.match(validateRequired([{ ...base, each: "everything", check: "{code}" }], true).join("\n"), /"each" is one of product, sold/);
  assert.match(validateRequired([{ ...base, each: "sold", check: "{code}: q" }], false).join("\n"), /only a test that declares inputs has/);
  assert.match(validateRequired([{ ...base, check: "q", expected: { from: "plan:@.quantity" } }], true).join("\n"), /"plan:@…" names a member of a role: it needs "each"/);
  // Braces in a fixed check's name are its text, as before.
  assert.deepEqual(validateRequired([{ ...base, check: "a {literal} name" }], true), []);
});

test("class NEGATIVE — `where` operators and `as` are validated: an unknown condition, `as` on an aggregate, an unknown type", () => {
  const ev = (e: Record<string, unknown>) => validateRequired([{ ac: "A", check: "c", expected: 1, evidence: { query: "q", ...e } }], true).join("\n");
  assert.match(ev({ where: { X: { gt: 1 } }, aggregate: "count" }), /a condition is a value, null/);
  assert.match(ev({ where: { X: [1, 2] }, aggregate: "count" }), /a list is given as \{ "in": \[...\] \}/);
  assert.match(ev({ where: { X: { in: [] } }, aggregate: "count" }), /"in" lists at least one value/);
  assert.match(ev({ aggregate: "count", as: "number" }), /"as" converts one row's field/);
  assert.match(ev({ field: "F", as: "date" }), /"as" is "number", "text" or "plan:<path>"/);
  assert.deepEqual(ev({ where: { X: { notNull: true }, Y: { in: ["a", "plan:x"] }, Z: null }, field: "F", as: "number" }), "");
});

test("class NEGATIVE — one identity twice is refused where both can apply to one run; accepted when their door × class never meet", () => {
  const a = { ac: "AC3", group: "Lines", check: "the line", expected: 1, evidence: { query: "q", aggregate: "count" } };
  assert.deepEqual(validateRequired([{ ...a, applies: { classes: ["flat-usd"] } }, { ...a, applies: { classes: ["bundle-usd"] } }], true), []);
  assert.deepEqual(validateRequired([{ ...a, applies: { doors: ["ui"] } }, { ...a, applies: { doors: ["api"] } }], true), []);
  assert.match(validateRequired([{ ...a, applies: { classes: ["flat-usd", "lines-usd"] } }, { ...a, applies: { classes: ["lines-usd"] } }], true)[0]!, /required twice for the same runs/);
  assert.match(validateRequired([a, { ...a, applies: { classes: ["flat-usd"] } }], true)[0]!, /required twice for the same runs/);
});

// ── it holds: any product of a class, judged by the class's assertions ──

test("class — the sample's product and ANOTHER product of the same class are judged by the same assertions, each on its own row", () => {
  const sample = planOf(["A"]);
  const other = planOf(["A2"]);
  assert.equal(sample.inputClass, other.inputClass);
  assert.equal(judgeRequired(CLASS_REQ, world(sample, flat("A", 10))), null);
  assert.equal(judgeRequired(CLASS_REQ, world(other, flat("A2", 20))), null);
  // Several products: each member has its own instance.
  assert.equal(judgeRequired(CLASS_REQ, world(planOf(["A", "A2"]), [...flat("A", 10), ...flat("A2", 20)])), null);
  const names = (instancesOf(CLASS_REQ[2]!, { plan: planOf(["A", "A2"]) }) as RequiredAssertion[]).map((x) => [x.check, JSON.stringify(x.evidence)]);
  assert.deepEqual(names, [
    ["A: quantity", '{"query":"lines","where":{"Product2.ProductCode":"plan:products.0.code","ParentQuoteLineItemId":null},"field":"Quantity","ifNone":null}'],
    ["A2: quantity", '{"query":"lines","where":{"Product2.ProductCode":"plan:products.1.code","ParentQuoteLineItemId":null},"field":"Quantity","ifNone":null}'],
  ]);
});

test("class — a bundle: its component under its root (a count, kit-evaluated); every line priced against the plan's lines", () => {
  const p = planOf(["B"]);
  assert.equal(judgeRequired(CLASS_REQ, world(p, [{ code: "B", list: 100 }, { code: "K", parent: "B", list: 5, net: 0 }])), null);
  // The component not under its root: the row FAILs, and the run is a result (a judged FAIL), never NOT A RESULT.
  assert.equal(judgeRequired(CLASS_REQ, world(p, [{ code: "B", list: 100 }, { code: "K", list: 5, net: 0 }])), null);
});

test("class — attributes compared by their data type: '1.5' on the line is the capture's '1.50', required with `as`", () => {
  const p = planOf(["T"]);
  assert.equal(judgeRequired(CLASS_REQ, world(p, [{ code: "T", list: 4.95, attrs: { FEE: "1.5" } }])), null);
  // Without `as`, the evidence's text would not be the row's number: the declaration must say how it is compared.
  const noAs = CLASS_REQ.map((a) => JSON.parse(JSON.stringify(a, (k, v) => (k === "as" && a.each === "attribute" ? undefined : v))) as RequiredAssertion);
  assert.match(judgeRequired(noAs, world(p, [{ code: "T", list: 4.95, attrs: { FEE: "1.5" } }]))!, /T: attribute FEE was not what its evidence holds \(1\.5 judged, "1\.5" in the evidence\)/);
});

test("class — a product not offered: no line (a count of 0 from the answer) and offered false (the recorded screen fact); a mixed run too", () => {
  assert.equal(planOf(["D"]).inputClass, "refused-usd");
  assert.equal(judgeRequired(CLASS_REQ, world(planOf(["D"]), [], { offered: { D: false } })), null);
  const mixed = planOf(["A", "D"]);
  assert.equal(mixed.inputClass, "mixed-usd");
  assert.equal(judgeRequired(CLASS_REQ, world(mixed, flat("A", 10), { offered: { D: false } })), null);
});

test("class — the members of each role, with their tokens and plan paths", () => {
  const p = planOf(["A", "B", "T", "D"]);
  const tok = (role: Parameters<typeof membersOf>[0]) => (membersOf(role, p, "ui") as { tokens: Record<string, string>; at: string }[]).map((m) => [m.at, m.tokens["code"]]);
  assert.deepEqual(tok("sold"), [["products.0", "A"], ["products.1", "B"], ["products.2", "T"]]);
  assert.deepEqual(tok("unsold"), [["products.3", "D"]]);
  assert.deepEqual(tok("notOffered"), [["products.3", "D"]]);
  assert.deepEqual(tok("component"), [["products.1.components.0", "K"]]);
  assert.deepEqual(tok("attribute"), [["products.2.attributes.0", "T"]]);
  // On the API door nothing is filtered by the catalog: the closed product is refused by the rule, not "not offered".
  assert.deepEqual((membersOf("notOffered", p, "api") as unknown[]).length, 0);
  assert.deepEqual((membersOf("unsold", p, "api") as { tokens: Record<string, string> }[]).map((m) => m.tokens["code"]), ["D"]);
});

test("class — `where` with `in` and `notNull` picks the rows it names; an empty answer still counts 0", () => {
  const ctx = world(planOf(["A", "A2"]), [...flat("A", 10), { code: "A2", list: 20, net: null }]);
  const count = (where: Record<string, unknown>) =>
    judgeRequired([{ ac: "AC9", check: "n", expected: 0, evidence: { query: "lines", where, aggregate: "count" } }], { ...ctx, rows: [{ group: "g", field: "n", ac: "AC9", status: "PASS", expected: 0, actual: 0 }] });
  assert.equal(count({ "Product2.ProductCode": { in: ["Z", "plan:products.0.code"] }, NetUnitPrice: null }), null, "A is priced: no row of A with a null price");
  assert.match(count({ NetUnitPrice: { notNull: true } })!, /\(0 judged, 1 in the evidence\)/);
});

test("class — zero members is no assertion: a run to which only templates of empty roles apply is not a result", () => {
  const onlyComponents = CLASS_REQ.filter((a) => a.each === "component");
  assert.match(judgeRequired(onlyComponents, world(planOf(["A"]), flat("A", 10)))!, /no required assertions for flat-usd on the ui door/);
});
