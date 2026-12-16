// Unit tests of kit/stage-checks.ts (B1.4): the checks as pure functions of plan × observations, coverage by the door
// each stage took, "not tested on this door" as INFO and never PASS, absence acquired judged as evidence.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { observation, type EndRules, type ObservedLine, type Observation } from "./observe";
import { planRun, type PlanCapture, type PlanRules } from "./plan";
import type { RunInputs } from "./inputs";
import { acVerdictsOf, verdictOf } from "./run";
import { applyRows, coverage, stageChecks, type CheckRow, type CriterionSpec } from "./stage-checks";

const NOW = new Date("2026-12-04T12:00:00Z");
const AT = "2026-12-04T12:10:00.000Z";
const END: EndRules = { quoteFirstStatus: ["Draft"], pricingComplete: ["Completed"] };
const rules: PlanRules = {
  priceBook: (c) => (c === "US" ? { book: "Book US", currency: "USD", source: "rule US" } : c === "CA" ? { book: "Book CA", currency: "CAD", source: "rule CA (story X)" } : null),
  sellLifecycle: { field: "Lifecycle__c", closed: ["Closed"], rule: "Restrict", message: "closed for new sales", source: "story Y" },
};
const cap = {
  captureId: "cap1",
  meta: { captureId: "cap1", capturedAt: "2026-12-03T12:00:00Z", org: "o", release: "66.0", toolVersion: "0", schemaVersion: 1, integrity: [] },
  scope: { strategy: "catalog", productCount: 4, pbeCount: 3, truncated: false, coversAllProducts: false },
  catalog: {
    products: [
      { key: "A", Id: "01tA", ProductCode: "A", Name: "Prod A", IsActive: true, Lifecycle__c: "Open" },
      { key: "B", Id: "01tB", ProductCode: "B", Name: "Bundle B", IsActive: true, Lifecycle__c: "Open" },
      { key: "K", Id: "01tK", ProductCode: "K", Name: "Comp K", IsActive: true, Lifecycle__c: "Open" },
      { key: "X", Id: "01tX", ProductCode: "X", Name: "Closed X", IsActive: true, Lifecycle__c: "Closed" },
    ],
    pbes: [
      { key: "A|US", Id: "01uAUS", "Product2.ProductCode": "A", "Pricebook2.Name": "Book US", CurrencyIsoCode: "USD", UnitPrice: 10, IsActive: true, "ProductSellingModel.Name": "Monthly" },
      { key: "A|CA", Id: "01uACA", "Product2.ProductCode": "A", "Pricebook2.Name": "Book CA", CurrencyIsoCode: "CAD", UnitPrice: 13, IsActive: true, "ProductSellingModel.Name": "Monthly" },
      { key: "B|US", Id: "01uBUS", "Product2.ProductCode": "B", "Pricebook2.Name": "Book US", CurrencyIsoCode: "USD", UnitPrice: 100, IsActive: true, "ProductSellingModel.Name": "Monthly" },
    ],
    components: [{ key: "B|K", "ParentProduct.ProductCode": "B", "ChildProduct.ProductCode": "K", IsComponentRequired: true, IsDefaultComponent: false }],
  },
} as unknown as PlanCapture;

const line = (code: string, o: Partial<ObservedLine> = {}): ObservedLine => ({
  code,
  name: `Prod ${code}`,
  quantity: 1,
  entryId: "01uAUS",
  listPrice: 10,
  unitPrice: 10,
  sellingModel: "Monthly",
  parentCode: null,
  attributes: null,
  promotions: null,
  discountPct: null,
  ...o,
});
const customer = (country = "US") => ({ accountId: "001", accountName: "Test", country, contactId: "003", opportunityId: "006", opportunityRecordType: null, locationAccounts: 3 });
const quote = (o: Partial<{ currency: string | null; priceBook: string | null }> = {}) => ({ quoteId: "0Q0", number: "1", currency: "USD", priceBook: "Book US", status: "Draft", ...o });
const ob = (stage: Observation["stage"], door: Observation["door"], parts: Partial<Observation>): Observation => observation({ stage, door, at: AT, queries: [stage], ...parts });

/** A full run of product A on one door map. */
function runOf(door: Record<string, "ui" | "api" | "setup">, o: { country?: string; book?: string | null; lines?: ObservedLine[] } = {}): Observation[] {
  const lines = o.lines ?? [line("A")];
  return [
    ob("customer", door["customer"]!, { customer: customer(o.country) }),
    ob("quote", door["quote"]!, { quote: quote({ ...(o.country === "CA" ? { currency: "CAD" } : {}), ...(o.book !== undefined ? { priceBook: o.book } : {}) }) }),
    ob("lines", door["lines"]!, { lines }),
    ob("price", door["price"]!, { lines, price: { pricingStatus: "Completed", total: 10, linesPriced: lines.length, refused: null } }),
  ];
}
const UI = { customer: "ui", quote: "ui", lines: "ui", price: "ui" } as const;
const API = { customer: "setup", quote: "setup", lines: "api", price: "api" } as const;
const CRITERIA: CriterionSpec[] = [
  { ac: "AC1", checkedBy: "ui", needs: ["quote.priceBook"] },
  { ac: "AC2", needs: ["lines.listPrice", "lines.unitPrice"] },
];
const plan = (country = "US", codes = ["A"]) => planRun(cap, { country, products: codes.map((code) => ({ code })) }, rules, { org: "o", now: NOW });

/** What a run would judge from the rows: each row's status as kit/run.ts gives it, and the verdicts. */
function judged(rows: CheckRow[]): { rows: { name: string; status: string; ac?: string; missing?: boolean }[]; acs: Record<string, string>; verdict: string } {
  const out: { name: string; status: string; ac?: string; missing?: boolean }[] = [];
  applyRows(
    {
      check: (name, c) => {
        const ok = c.ok ?? JSON.stringify(c.expected) === JSON.stringify(c.actual);
        out.push({ name, status: ok ? "PASS" : "FAIL", ...(c.ac ? { ac: c.ac } : {}) });
        return ok;
      },
      notRun: (name, c) => void out.push({ name, status: "INFO", missing: true, ...(c.ac ? { ac: c.ac } : {}) }),
    },
    rows,
  );
  return { rows: out, acs: acVerdictsOf(out), verdict: verdictOf(out.map((r) => r.status)) };
}

test("stage checks — a screen run that matches the plan: every row PASS, rows under their criteria, the end reached", () => {
  const j = judged(stageChecks(plan(), runOf(UI), { door: UI, end: "price", endRules: END, criteria: CRITERIA }));
  assert.deepEqual(j.rows.filter((r) => r.status !== "PASS"), []);
  assert.deepEqual(j.acs, { AC1: "PASS", AC2: "PASS" });
  assert.equal(j.verdict, "PASS");
  assert.ok(j.rows.some((r) => r.name === "the run reached its end"));
  assert.deepEqual(j.rows.filter((r) => r.ac === "AC1").map((r) => r.name), ["the quote's price book"]);
});

test("stage checks — the wrong book, or none, is a FAIL: absence acquired is evidence", () => {
  const wrong = judged(stageChecks(plan("CA"), runOf(UI, { country: "CA", book: "Standard", lines: [line("A", { entryId: "01uACA", listPrice: 13, unitPrice: 13 })] }), { door: UI, end: "price", endRules: END, criteria: CRITERIA }));
  assert.equal(wrong.acs["AC1"], "FAIL");
  assert.equal(wrong.acs["AC2"], "PASS");
  const none = judged(stageChecks(plan(), runOf(UI, { book: null }), { door: UI, end: "price", endRules: END, criteria: CRITERIA }));
  assert.equal(none.rows.find((r) => r.name === "the quote's price book")!.status, "FAIL");
});

test("stage checks — an API run: the set-up stages' criterion is INFO 'not tested', never PASS; the API stages are judged", () => {
  const rows = stageChecks(plan(), runOf(API), { door: API, end: "price", endRules: END, criteria: CRITERIA });
  const j = judged(rows);
  assert.equal(j.acs["AC1"], "INFO");
  assert.equal(j.acs["AC2"], "PASS");
  const info = rows.find((r) => r.kind === "notRun" && r.ac === "AC1") as Extract<CheckRow, { kind: "notRun" }>;
  assert.match(info.why, /stage quote was set up through the API/);
  // None of AC1's rows is judged on this run, even though the observation holds the book.
  assert.ok(!j.rows.some((r) => r.ac === "AC1" && r.status !== "INFO"));
});

test("stage checks — coverage by the door each stage took: checkedBy, a stage after the end, a screen-only fact", () => {
  assert.deepEqual(coverage({ ac: "A", checkedBy: "ui", needs: ["lines.unitPrice"] }, { lines: "api" }), { tested: false, why: "not tested on the API door: the criterion is checked on the screen door only" });
  assert.deepEqual(coverage({ ac: "A", needs: ["price.total"] }, { customer: "ui", quote: "ui" }), { tested: false, why: 'the run ends before stage price, which makes "price.total"' });
  assert.match((coverage({ ac: "A", needs: ["shown.Browse Catalogs"] }, { lines: "api" }) as { why: string }).why, /read on the screen door only/);
  assert.deepEqual(coverage({ ac: "A", needs: ["shown.Browse Catalogs"] }, { customer: "ui", lines: "api" }), { tested: true });
  assert.deepEqual(coverage({ ac: "A", checkedBy: "api", needs: ["lines"] }, { lines: "api" }), { tested: true });
  assert.match((coverage({ ac: "A", needs: ["order.status"] }, UI) as { why: string }).why, /not a fact of any stage/);
});

test("stage checks — a planned line that is not there FAILs, and so does the end; a component must sit under its root", () => {
  const missing = judged(stageChecks(plan("US", ["A", "B"]), runOf(UI, { lines: [line("A"), line("K", { parentCode: "B" })] }), { door: UI, end: "price", endRules: END }));
  assert.equal(missing.rows.find((r) => r.name === "B: a line on the quote")!.status, "FAIL");
  assert.equal(missing.rows.find((r) => r.name === "the run reached its end")!.status, "FAIL");
  assert.equal(missing.verdict, "FAIL");
  const astray = judged(stageChecks(plan("US", ["B"]), runOf(UI, { lines: [line("B", { entryId: "01uBUS", listPrice: 100, unitPrice: 100 }), line("K")] }), { door: UI, end: "price", endRules: END }));
  assert.equal(astray.rows.find((r) => r.name === "B: component K under its root")!.status, "FAIL");
  const fine = judged(stageChecks(plan("US", ["B"]), runOf(UI, { lines: [line("B", { entryId: "01uBUS", listPrice: 100, unitPrice: 100 }), line("K", { parentCode: "B", entryId: null, listPrice: 0, unitPrice: 0 })] }), { door: UI, end: "price", endRules: END }));
  assert.equal(fine.verdict, "PASS");
});

test("stage checks — a closed product: the run rightly stops short of lines; no line and the org's refusal are a PASS", () => {
  const p = plan("US", ["X"]);
  const obs = [
    ob("customer", "ui", { customer: customer() }),
    ob("quote", "ui", { quote: quote() }),
    ob("lines", "ui", { lines: [], absent: ["line:X"], price: { pricingStatus: null, total: 0, linesPriced: 0, refused: "This product is closed for new sales. It cannot be added." } }),
  ];
  const j = judged(stageChecks(p, obs, { door: UI, end: "price", endRules: END }));
  assert.deepEqual(j.rows.map((r) => [r.name, r.status]), [
    ["the run reached its end", "PASS"],
    ["an Account was made", "PASS"],
    ["the customer's country", "PASS"],
    ["the quote's currency", "PASS"],
    ["the quote's price book", "PASS"],
    ["X: no line on the quote", "PASS"],
    ["X: the org's refusal", "PASS"],
  ]);
  // The org took the closed product: a FAIL with the line as it was found.
  const taken = judged(stageChecks(p, [...obs.slice(0, 2), ob("lines", "ui", { lines: [line("X")], price: { pricingStatus: null, total: 0, linesPriced: 0, refused: null } })], { door: UI, end: "price", endRules: END }));
  assert.equal(taken.rows.find((r) => r.name === "X: no line on the quote")!.status, "FAIL");
  assert.equal(taken.rows.find((r) => r.name === "X: the org's refusal")!.status, "FAIL");
});

test("stage checks — a product with no planned entry: its price is not judged (INFO under its criterion), never PASS", () => {
  const p = plan("CA", ["B"]);
  const rows = stageChecks(p, runOf(UI, { country: "CA", book: "Book CA", lines: [line("B", { entryId: null, listPrice: null, unitPrice: 0 }), line("K", { parentCode: "B" })] }), { door: UI, end: "price", endRules: END, criteria: [{ ac: "AC9", needs: ["lines"] }] });
  const j = judged(rows);
  const nr = rows.find((r) => r.kind === "notRun")!;
  assert.match((nr as { why: string }).why, /no entry of B in Book CA/);
  assert.equal(nr.ac, "AC9");
  assert.equal(j.acs["AC9"], "INFO", "a criterion with a part not judged is INFO, never PASS");
});

// ── 2026-12-04, after the first universal scenario: one vocabulary, the refusal at lines, typed attributes, by stage ──

/** The fixture with a disqualified product, a product with typed attributes and one with a promotion. */
const cap2 = {
  ...cap,
  catalog: {
    ...cap.catalog,
    products: [
      ...(cap.catalog["products"] as unknown[]),
      { key: "D", Id: "01tD", ProductCode: "D", Name: "Dq D", IsActive: true, Lifecycle__c: "Closed" },
      { key: "T", Id: "01tT", ProductCode: "T", Name: "Typed T", IsActive: true, Lifecycle__c: "Open" },
    ],
    pbes: [
      ...(cap.catalog["pbes"] as unknown[]),
      { key: "T|US", Id: "01uTUS", "Product2.ProductCode": "T", "Pricebook2.Name": "Book US", CurrencyIsoCode: "USD", UnitPrice: 4.95, IsActive: true, "ProductSellingModel.Name": "Monthly" },
    ],
    disqualifications: [{ key: "D||", "Product.ProductCode": "D", IsDisqualified: true, EffectiveFromDate: "2026-11-01", EffectiveToDate: "2099-12-31" }],
    attributes: [
      { key: "T|FEE", "Product2.ProductCode": "T", "AttributeDefinition.Code": "FEE", DefaultValue: "1.50" },
      { key: "T|COLOR", "Product2.ProductCode": "T", "AttributeDefinition.Code": "COLOR", DefaultValue: "Blue" },
    ],
    attributeDefinitions: [
      { key: "FEE", Code: "FEE", DataType: "Currency", Label: "Fee" },
      { key: "COLOR", Code: "COLOR", DataType: "Picklist", Label: "Color" },
    ],
    promotionProducts: [{ key: "P|PR1|A", "Promotion.PromotionCode": "PR1", "Promotion.Name": "Spring Deal", "Product.ProductCode": "A" }],
  },
} as unknown as PlanCapture;
const plan2 = (products: { code: string; promotion?: string; attributes?: Record<string, string> }[], country = "US") => planRun(cap2, { country, products }, rules, { org: "o", now: NOW });
const tLine = (o: Partial<ObservedLine> = {}) => line("T", { entryId: "01uTUS", listPrice: 4.95, unitPrice: 4.95, attributes: { FEE: "1.5", COLOR: "Blue" }, ...o });
type Judged = Extract<CheckRow, { kind: "check" }>;

test("stage checks NEGATIVE — a product not offered by the catalog: no line and offered false are judged at lines; the run's end is the quote", () => {
  const p = plan2([{ code: "D" }]);
  const head = [ob("customer", "ui", { customer: customer() }), ob("quote", "ui", { quote: quote() })];
  const good = judged(stageChecks(p, [...head, ob("lines", "ui", { lines: [], offered: { D: false } })], { door: UI, end: "price", endRules: END, criteria: [{ ac: "AC3", needs: ["lines", "offered"] }] }));
  assert.deepEqual(
    good.rows.filter((r) => /^D:|reached/.test(r.name)).map((r) => [r.name, r.status]),
    [
      ["the run reached its end", "PASS"],
      ["D: no line on the quote", "PASS"],
      ["D: offered in the catalog", "PASS"],
    ],
  );
  assert.equal(good.acs["AC3"], "PASS");
  // Offered by the catalog, or taken as a line: each a FAIL in its own row.
  const shown = judged(stageChecks(p, [...head, ob("lines", "ui", { lines: [], offered: { D: true } })], { door: UI, end: "price", endRules: END }));
  assert.equal(shown.rows.find((r) => r.name === "D: offered in the catalog")!.status, "FAIL");
  const taken = judged(stageChecks(p, [...head, ob("lines", "ui", { lines: [line("D")], offered: { D: true } })], { door: UI, end: "price", endRules: END }));
  assert.equal(taken.rows.find((r) => r.name === "D: no line on the quote")!.status, "FAIL");
  // Not looked at: never a PASS. One row INFO, so its criterion is INFO.
  const unseen = judged(stageChecks(p, [...head, ob("lines", "ui", { lines: [] })], { door: UI, end: "price", endRules: END, criteria: [{ ac: "AC3", needs: ["lines", "offered"] }] }));
  assert.equal(unseen.rows.find((r) => r.name === "D: offered in the catalog")!.status, "INFO");
  assert.equal(unseen.acs["AC3"], "INFO");
});

test("stage checks NEGATIVE — `offered` is the screen's fact: an observation of it on the API door is refused; a criterion needing it is not tested there", () => {
  assert.throws(() => ob("lines", "api", { lines: [], offered: { D: false } }), /offered is the screen door's only/);
  assert.throws(() => ob("quote", "ui", { quote: quote(), offered: { D: false } }), /offered is a fact of the lines stage/);
  assert.throws(() => observation({ stage: "lines", door: "ui", at: AT, queries: [], lines: [], offered: { D: undefined as unknown as boolean } }), /could not read offered\.D/);
  assert.match((coverage({ ac: "A", needs: ["offered.D"] }, { lines: "api" }) as { why: string }).why, /catalog browser offers, on the screen door only/);
  // On the API door a disqualified product is not filtered: a closed one is refused by the rule, so no offered row.
  const api = stageChecks(plan2([{ code: "D" }]), [ob("lines", "api", { lines: [] })], { door: { customer: "setup", quote: "setup", lines: "api", price: "api" }, end: "price", endRules: END });
  assert.ok(!api.some((r) => r.name === "D: offered in the catalog"));
  assert.ok(api.some((r) => r.name === "D: no line on the quote"));
});

test("stage checks — a mixed run: the open product is judged as a line and priced, the closed one as no line", () => {
  const p = plan2([{ code: "A" }, { code: "D" }]);
  assert.equal(p.inputClass, "mixed-usd");
  const obs = runOf(UI, { lines: [line("A")] }).map((o) => (o.stage === "lines" ? observation({ ...o, offered: { D: false } }) : o));
  const j = judged(stageChecks(p, obs, { door: UI, end: "price", endRules: END }));
  assert.deepEqual(j.rows.filter((r) => r.status !== "PASS"), []);
  assert.ok(j.rows.some((r) => r.name === "A: unit price"));
  assert.ok(j.rows.some((r) => r.name === "D: no line on the quote"));
});

test("stage checks NEGATIVE — every line priced is a count against the plan's lines, not against the lines found", () => {
  const p = plan2([{ code: "B" }]);
  const lines = [line("B", { entryId: "01uBUS", listPrice: 100, unitPrice: 100 }), line("K", { parentCode: "B", unitPrice: null })];
  const rows = stageChecks(p, runOf(UI, { lines }), { door: UI, end: "price", endRules: END });
  const priced = rows.find((r) => r.name === "every line priced") as Judged;
  assert.deepEqual([priced.expected, priced.actual, priced.measure], [2, 1, "count"]);
  assert.equal(priced.ok, undefined, "judged by equality, so it can be required");
});

test("stage checks — rows are judged by equality (requirable), each with its measure; the one `contains` row is the refusal message", () => {
  const all = [
    ...stageChecks(plan2([{ code: "B" }]), runOf(UI, { lines: [line("B", { entryId: "01uBUS", listPrice: 100, unitPrice: 100 }), line("K", { parentCode: "B" })] }), { door: UI, end: "price", endRules: END }),
    ...stageChecks(plan("US", ["X"]), [ob("customer", "ui", { customer: customer() }), ob("quote", "ui", { quote: quote() }), ob("lines", "ui", { lines: [], price: { pricingStatus: null, total: 0, linesPriced: 0, refused: "closed for new sales." } })], { door: UI, end: "price", endRules: END }),
  ].filter((r): r is Judged => r.kind === "check");
  assert.deepEqual(all.filter((r) => r.ok !== undefined).map((r) => [r.name, r.measure]), [["X: the org's refusal", "contains"]]);
  const byName = Object.fromEntries(all.map((r) => [r.name, r]));
  assert.deepEqual([byName["an Account was made"]!.expected, byName["an Account was made"]!.actual, byName["an Account was made"]!.measure], [true, true, "exists"]);
  assert.deepEqual([byName["B: component K under its root"]!.expected, byName["B: component K under its root"]!.actual, byName["B: component K under its root"]!.measure], [1, 1, "count"]);
  assert.deepEqual([byName["B: a line on the quote"]!.expected, byName["B: a line on the quote"]!.measure], [1, "count"]);
});

test("stage checks NEGATIVE — attributes by data type: '1.50' and '1.5' are one number; another number, another case of a text, an absent row FAIL", () => {
  const p = plan2([{ code: "T" }]);
  const ok = judged(stageChecks(p, runOf(UI, { lines: [tLine()] }), { door: UI, end: "price", endRules: END }));
  assert.equal(ok.rows.find((r) => r.name === "T: attribute FEE")!.status, "PASS");
  assert.equal(ok.rows.find((r) => r.name === "T: attribute COLOR")!.status, "PASS");
  const fee = stageChecks(p, runOf(UI, { lines: [tLine()] }), { door: UI, end: "price", endRules: END }).find((r) => r.name === "T: attribute FEE") as Judged;
  assert.deepEqual([fee.expected, fee.actual], [1.5, 1.5]);
  const wrong = judged(stageChecks(p, runOf(UI, { lines: [tLine({ attributes: { FEE: "2.0", COLOR: "blue" } })] }), { door: UI, end: "price", endRules: END }));
  assert.equal(wrong.rows.find((r) => r.name === "T: attribute FEE")!.status, "FAIL");
  assert.equal(wrong.rows.find((r) => r.name === "T: attribute COLOR")!.status, "FAIL", "a picklist value is text: case counts");
  const empty = judged(stageChecks(p, runOf(UI, { lines: [tLine({ attributes: {} })] }), { door: UI, end: "price", endRules: END }));
  assert.equal(empty.rows.find((r) => r.name === "T: attribute FEE")!.status, "FAIL", "an attribute row absent from the line is null, not the default");
  // A component line's rows that the capture does not list for its product are not judged.
  const comp = stageChecks(plan2([{ code: "B" }]), runOf(UI, { lines: [line("B", { entryId: "01uBUS", listPrice: 100, unitPrice: 100 }), line("K", { parentCode: "B", attributes: { E911: null, RRF: null } })] }), { door: UI, end: "price", endRules: END });
  assert.ok(!comp.some((r) => /attribute/.test(r.name)));
});

test("stage checks — a promotion is looked for on the line by the plan's key (the name by default), not the code", () => {
  const p = plan2([{ code: "A", promotion: "PR1" }]);
  const byName = judged(stageChecks(p, runOf(UI, { lines: [line("A", { promotions: ["Spring Deal"], unitPrice: 8 })] }), { door: UI, end: "price", endRules: END }));
  assert.equal(byName.rows.find((r) => r.name === "A: promotion PR1 applied")!.status, "PASS");
  const byCode = judged(stageChecks(p, runOf(UI, { lines: [line("A", { promotions: ["PR1"], unitPrice: 8 })] }), { door: UI, end: "price", endRules: END }));
  assert.equal(byCode.rows.find((r) => r.name === "A: promotion PR1 applied")!.status, "FAIL", "the org names a line's promotion by name");
  // Its price is not computed by the plan: judged as present, by equality.
  assert.equal(byName.rows.find((r) => r.name === "A: unit price")!.status, "PASS");
});

test("stage checks — rows by stage: each row says the stage whose step shows it, and `stage` gives only those", () => {
  const obs = runOf(UI);
  const all = stageChecks(plan(), obs, { door: UI, end: "price", endRules: END, criteria: CRITERIA });
  const by = (s: Observation["stage"] | Observation["stage"][]) => stageChecks(plan(), obs, { door: UI, end: "price", endRules: END, criteria: CRITERIA, stage: s }).map((r) => r.name);
  assert.deepEqual(by("customer"), ["an Account was made", "the customer's country"]);
  assert.deepEqual(by(["customer", "quote"]), ["an Account was made", "the customer's country", "the quote's currency", "the quote's price book"]);
  assert.ok(by("price").includes("the run reached its end"), "the end row is the stage of the run's end");
  assert.ok(by("lines").includes("A: list price") && !by("lines").includes("A: unit price"));
  // Every row once, in one of the stages.
  assert.equal(by(["customer", "quote", "lines", "price"]).length, all.length);
  // A criterion not judged on this run: its row is the stage of the first fact it needs.
  const api = stageChecks(plan(), runOf(API), { door: API, end: "price", endRules: END, criteria: CRITERIA, stage: "quote" });
  assert.deepEqual(api.map((r) => [r.name, r.kind, r.ac]), [
    ["the quote's currency", "check", undefined],
    ["AC1: not judged on this run", "notRun", "AC1"],
  ]);
  assert.throws(() => stageChecks(plan(), obs, { door: UI, end: "price", endRules: END, stage: "order" as never }), /"order" is not a stage/);
});

test("stage checks — a run's inputs fit as they are: the door map and the end of `RunInputs`, no cast", () => {
  const inputs: Pick<RunInputs, "door" | "end"> = { door: { customer: "ui", quote: "ui", lines: "ui", price: "ui" }, end: "price" };
  assert.ok(stageChecks(plan(), runOf(UI), { door: inputs.door, end: inputs.end, endRules: END }).length > 0);
  assert.throws(() => stageChecks(plan(), runOf(UI), { door: inputs.door, end: "approved", endRules: END }), /"approved" is not a stage the observation knows/);
});
