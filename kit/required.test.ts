// Unit tests of the required assertions (docs/REDESIGN.md §11.4b, step B2.2a): the acceptance is negative. Each way a
// script can lose a check's teeth must fail the assertion (an omitted check, an INFO in its place, a changed
// expectation, a made-up value, a value on the wrong row, a sweep case of values of its own that omits a check its class
// requires); a count of 0 from an empty answer and a value read from the page into `shown` must pass. Then: a run that
// fails one takes the stopped path, which `test:prove` and `test:confirm` refuse (`replayUnclean`).
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { replayUnclean } from "./confirm";
import type { TestDone } from "./library";
import { doorHasRequired, judgeRequired, notAResult, validateRequired, valueAt, type JudgedRow, type RequiredAssertion, type RequiredContext } from "./required";

/** Two lines of a quote: product A at 100, product B at 250. The answer the run kept as evidence. */
const LINES = {
  name: "quote lines",
  rows: [
    { Product2: { ProductCode: "A-1" }, UnitPrice: 100, Quantity: 1 },
    { Product2: { ProductCode: "B-2" }, UnitPrice: 250, Quantity: 2 },
  ],
};
const PLAN = { inputClass: "flat-usd", products: [{ code: "A-1", entry: { value: { unitPrice: 100 } } }] };

const priceOfA: RequiredAssertion = {
  ac: "AC1",
  check: "the line of A has its list price",
  expected: 100,
  evidence: { query: "quote lines", where: { "Product2.ProductCode": "A-1" }, field: "UnitPrice" },
};

/** The row a faithful script makes for `priceOfA`. */
const goodRow = (over: Partial<JudgedRow> = {}): JudgedRow => ({ group: "Add product A · UI", field: "the line of A has its list price", ac: "AC1", status: "PASS", expected: 100, actual: 100, ...over });

const ctx = (rows: JudgedRow[], over: Partial<RequiredContext> = {}): RequiredContext => ({ rows, queries: [LINES], plan: null, shown: {}, door: null, inputClass: null, hasInputs: false, ...over });

// ── it holds ──

test("required — a faithful row satisfies it: identity, PASS, the declared expectation, the value of the row `where` names", () => {
  assert.equal(judgeRequired([priceOfA], ctx([goodRow()])), null);
});

test("required — a FAIL row satisfies it too: the check was judged, the org's defect is the verdict's business", () => {
  assert.equal(judgeRequired([priceOfA], ctx([goodRow({ status: "FAIL", actual: 250, expected: 100 })], { queries: [{ name: "quote lines", rows: [{ Product2: { ProductCode: "A-1" }, UnitPrice: 250 }] }] })), null);
});

test("required — a run tag, a record Id or a date in the check's name does not break its identity (masked as the result signature masks)", () => {
  const a: RequiredAssertion = { ...priceOfA, check: "line 0QL8Y00000AbCdE of quote Q-20261204-043010-7d8d3b is priced" };
  const row = goodRow({ field: "line 0QL8Y00000ZyXwV of quote Q-20261205-101112-abcdef is priced" });
  assert.equal(judgeRequired([a], ctx([row])), null);
});

test("required — a test without required assertions is untouched: no list, no judgement", () => {
  assert.equal(judgeRequired(undefined, ctx([])), null);
  assert.equal(judgeRequired([], ctx([])), null);
});

// ── the negative cases of §11.4b: each must fail ──

test("required NEGATIVE — an omitted check does not satisfy it", () => {
  assert.match(judgeRequired([priceOfA], ctx([]))!, /was omitted/);
  // Another criterion's row of the same name is not it either.
  assert.match(judgeRequired([priceOfA], ctx([goodRow({ ac: "AC2" })]))!, /was omitted/);
});

test("required NEGATIVE — an INFO row in place of the judged one does not satisfy it (a finding, a part not run)", () => {
  assert.match(judgeRequired([priceOfA], ctx([goodRow({ status: "INFO" })]))!, /was INFO/);
  assert.match(judgeRequired([priceOfA], ctx([goodRow({ status: "INFO", missing: true })]))!, /was INFO/);
});

test("required NEGATIVE — a changed expectation does not satisfy it, even when the row passes", () => {
  const why = judgeRequired([priceOfA], ctx([goodRow({ expected: 250, actual: 250 })], { queries: [{ name: "quote lines", rows: [{ Product2: { ProductCode: "A-1" }, UnitPrice: 250 }] }] }));
  assert.match(why!, /given another expectation/);
});

test("required NEGATIVE — a made-up value (in no row of the answer) does not satisfy it", () => {
  assert.match(judgeRequired([priceOfA], ctx([goodRow({ actual: 99 })]))!, /not what its evidence holds/);
});

test("required NEGATIVE — a value that is in the answer but on the wrong row (B's price reported as A's) does not satisfy it", () => {
  // 250 is in the answer: it is B's. Checking A against B's row proves nothing about A.
  const why = judgeRequired([{ ...priceOfA, expected: 250 }], ctx([goodRow({ expected: 250, actual: 250, status: "PASS" })]));
  assert.match(why!, /not what its evidence holds \(250 judged, 100 in the evidence\)/);
});

test("required NEGATIVE — a sweep case of values of its own (no sample) that omits a check its class requires is not a result", () => {
  const forBundles: RequiredAssertion = { ...priceOfA, check: "the bundle's components are lines", expected: 3, evidence: { query: "quote lines", aggregate: "count" }, applies: { doors: ["ui"], classes: ["bundle-usd"] } };
  const sweep = ctx([goodRow()], { hasInputs: true, door: "ui", inputClass: "bundle-usd", plan: { inputClass: "bundle-usd" } });
  assert.match(judgeRequired([priceOfA, forBundles], sweep)!, /the bundle's components are lines was omitted/);
});

test("required NEGATIVE — a run with inputs to which no assertion applies is not a result (its door × class has none)", () => {
  const onlyApi: RequiredAssertion = { ...priceOfA, applies: { doors: ["api"] } };
  assert.match(judgeRequired([onlyApi], ctx([goodRow()], { hasInputs: true, door: "ui", inputClass: "flat-usd", plan: PLAN }))!, /no required assertions for flat-usd on the ui door/);
  // Before admission the door alone is known: a run on the ui door is refused there.
  assert.equal(doorHasRequired([onlyApi], "ui"), false);
  assert.equal(doorHasRequired([onlyApi], "api"), true);
  assert.equal(doorHasRequired([priceOfA], "ui"), true);
  assert.equal(doorHasRequired(undefined, "ui"), true);
});

test("required NEGATIVE — an assertion by class on a run that recorded no plan cannot be placed: not a result", () => {
  const byClass: RequiredAssertion = { ...priceOfA, applies: { classes: ["flat-usd"] } };
  assert.match(judgeRequired([byClass], ctx([goodRow()], { hasInputs: true, door: "ui" }))!, /recorded no plan/);
});

test("required NEGATIVE — an expectation from the plan: another value, or another plan path given with `from`, does not satisfy it", () => {
  const fromPlan: RequiredAssertion = { ...priceOfA, expected: { from: "plan:products.0.entry.value.unitPrice" } };
  const run = (row: JudgedRow) => judgeRequired([fromPlan], ctx([row], { hasInputs: true, door: "ui", inputClass: "flat-usd", plan: PLAN }));
  assert.equal(run(goodRow({ from: "plan:products.0.entry.value.unitPrice" })), null);
  assert.equal(run(goodRow()), null);
  assert.match(run(goodRow({ from: "plan:products.0.floorPrice.value" }))!, /given another expectation \(from plan:products.0.floorPrice.value/);
  assert.match(run(goodRow({ expected: 90, actual: 100 }))!, /given another expectation/);
  // No plan recorded: the expectation cannot be known.
  assert.match(judgeRequired([fromPlan], ctx([goodRow()], { hasInputs: true, door: "ui", inputClass: "flat-usd" }))!, /recorded no plan/);
});

test("required NEGATIVE — evidence that was never kept, or a `where` that matches two rows, does not satisfy it", () => {
  assert.match(judgeRequired([{ ...priceOfA, evidence: { query: "the price book", field: "Name" } }], ctx([goodRow()]))!, /no kept query named "the price book"/);
  assert.match(judgeRequired([{ ...priceOfA, evidence: { query: "quote lines", field: "UnitPrice" } }], ctx([goodRow()]))!, /has 2 rows where no condition; the evidence needs exactly one/);
});

test("required NEGATIVE — a screenshot is no evidence: a `shown` value never recorded does not satisfy it", () => {
  const shownTotal: RequiredAssertion = { ac: "AC3", check: "the page shows the total", expected: "USD 100.00", evidence: { shown: "total" } };
  const row: JudgedRow = { group: "Price · UI", field: "the page shows the total", ac: "AC3", status: "PASS", expected: "USD 100.00", actual: "USD 100.00" };
  assert.match(judgeRequired([shownTotal], ctx([row]))!, /"total" was not recorded/);
});

test("required NEGATIVE — the same check made twice is not one judged row", () => {
  assert.match(judgeRequired([priceOfA], ctx([goodRow(), goodRow()]))!, /made 2 times/);
});

test("required NEGATIVE — a PASS forced by the caller (`ok: true`) over a value its evidence holds and its expectation refuses does not satisfy it", () => {
  // run.check(…, { expected: 100, actual: 250, ok: true }) while the kept answer holds 250 for A.
  const evidence = { queries: [{ name: "quote lines", rows: [{ Product2: { ProductCode: "A-1" }, UnitPrice: 250 }] }] };
  const why = judgeRequired([priceOfA], ctx([goodRow({ actual: 250, status: "PASS" })], evidence));
  assert.match(why!, /was PASS, but its expectation against its evidence gives FAIL/);
  // The same row honestly FAIL satisfies it; and a FAIL forced over an equal value does not.
  assert.equal(judgeRequired([priceOfA], ctx([goodRow({ actual: 250, status: "FAIL" })], evidence)), null);
  assert.match(judgeRequired([priceOfA], ctx([goodRow({ status: "FAIL" })]))!, /was FAIL, but its expectation against its evidence gives PASS/);
});

test("required NEGATIVE — a sum over rows that never selected the field is not 0: not acquired, refused; rows that are all null sum to null", () => {
  const total: RequiredAssertion = { ac: "AC2", check: "the total price", expected: 0, evidence: { query: "lines", aggregate: "sum:Price" } };
  const row: JudgedRow = { group: "g", field: "the total price", ac: "AC2", status: "PASS", expected: 0, actual: 0 };
  // The query kept rows but never selected Price.
  assert.match(judgeRequired([total], ctx([row], { queries: [{ name: "lines", rows: [{ Id: "1" }, { Id: "2" }] }] }))!, /Price of a matching row of "lines" was not read/);
  // Price read and empty on every row: there is nothing to add up, the sum is null, not 0.
  const nulls = { queries: [{ name: "lines", rows: [{ Price: null }, { Price: null }] }] };
  assert.match(judgeRequired([total], ctx([row], nulls))!, /not what its evidence holds \(0 judged, null in the evidence\)/);
  assert.equal(judgeRequired([{ ...total, expected: null }], ctx([{ ...row, expected: null, actual: null }], nulls)), null);
  // Some null, some numbers: the numbers add up.
  assert.equal(judgeRequired([{ ...total, expected: 5 }], ctx([{ ...row, expected: 5, actual: 5 }], { queries: [{ name: "lines", rows: [{ Price: null }, { Price: 5 }] }] })), null);
});

test("required NEGATIVE — a `where` on a field the query never selected is not acquired: refused, never a count of 0", () => {
  const noRejected: RequiredAssertion = { ac: "AC2", check: "no rejected lines", expected: 0, evidence: { query: "lines", where: { Status: "Rejected" }, aggregate: "count" } };
  const row: JudgedRow = { group: "g", field: "no rejected lines", ac: "AC2", status: "PASS", expected: 0, actual: 0 };
  assert.match(judgeRequired([noRejected], ctx([row], { queries: [{ name: "lines", rows: [{ Id: "1" }, { Id: "2" }] }] }))!, /Status of a row of "lines" was not read/);
  // Read on every row: a count of 0 is evidence. An empty answer stays evidence too.
  assert.equal(judgeRequired([noRejected], ctx([row], { queries: [{ name: "lines", rows: [{ Id: "1", Status: "Draft" }, { Id: "2", Status: null }] }] })), null);
  assert.equal(judgeRequired([noRejected], ctx([row], { queries: [{ name: "lines", rows: [] }] })), null);
  // One row that lacks it is enough to refuse: "every row considered".
  assert.match(judgeRequired([noRejected], ctx([row], { queries: [{ name: "lines", rows: [{ Id: "1", Status: "Draft" }, { Id: "2" }] }] }))!, /was not read/);
});

test("required NEGATIVE — the result field never selected is not acquired: not a result, never a provable FAIL", () => {
  const evidence = { queries: [{ name: "quote lines", rows: [{ Product2: { ProductCode: "A-1" } }] }] };
  const why = judgeRequired([priceOfA], ctx([goodRow({ actual: undefined, status: "FAIL" })], evidence));
  assert.match(why!, /UnitPrice of a row of "quote lines" was not read/);
});

test("required — a relationship read and empty (Product2: null) is acquired: its fields are null, not unread", () => {
  const a: RequiredAssertion = { ac: "AC1", check: "no line of A", expected: 0, evidence: { query: "quote lines", where: { "Product2.ProductCode": "A-1" }, aggregate: "count" } };
  const row: JudgedRow = { group: "g", field: "no line of A", ac: "AC1", status: "PASS", expected: 0, actual: 0 };
  assert.equal(judgeRequired([a], ctx([row], { queries: [{ name: "quote lines", rows: [{ Product2: null, UnitPrice: 5 }] }] })), null);
  // A relationship never selected (the key is absent) is not acquired.
  assert.match(judgeRequired([a], ctx([row], { queries: [{ name: "quote lines", rows: [{ UnitPrice: 5 }] }] }))!, /Product2.ProductCode of a row of "quote lines" was not read/);
});

test("required — a child-query path with an index (QuoteLineItems.records.0.UnitPrice) is read; an index past the end is not acquired", () => {
  const a: RequiredAssertion = { ac: "AC1", check: "the first line's price", expected: 100, evidence: { query: "quote", where: { Id: "Q1" }, field: "QuoteLineItems.records.0.UnitPrice" } };
  const row: JudgedRow = { group: "g", field: "the first line's price", ac: "AC1", status: "PASS", expected: 100, actual: 100 };
  const quote = (records: unknown[]) => ({ queries: [{ name: "quote", rows: [{ Id: "Q1", QuoteLineItems: { records } }] }] });
  assert.equal(judgeRequired([a], ctx([row], quote([{ UnitPrice: 100 }]))), null);
  assert.match(judgeRequired([a], ctx([row], quote([])))!, /QuoteLineItems.records.0.UnitPrice of a row of "quote" was not read/);
  assert.match(judgeRequired([{ ...a, evidence: { query: "quote", where: { Id: "Q1" }, field: "QuoteLineItems.records.x.UnitPrice" } }], ctx([row], quote([{ UnitPrice: 100 }])))!, /was not read/);
});

// ── what must pass ──

test("required — a count of 0 from an empty answer is evidence (absence acquired), and passes", () => {
  const noRefusal: RequiredAssertion = { ac: "AC2", check: "no line was refused", expected: 0, evidence: { query: "refused lines", aggregate: "count" } };
  const row: JudgedRow = { group: "Lines · UI", field: "no line was refused", ac: "AC2", status: "PASS", expected: 0, actual: 0 };
  assert.equal(judgeRequired([noRefusal], ctx([row], { queries: [{ name: "refused lines", rows: [] }] })), null);
  // exists and sum over an empty answer: false and 0.
  const exists: RequiredAssertion = { ...noRefusal, check: "a refused line exists", expected: false, evidence: { query: "refused lines", aggregate: "exists" } };
  const sum: RequiredAssertion = { ...noRefusal, check: "the refused amount", expected: 0, evidence: { query: "refused lines", aggregate: "sum:UnitPrice" } };
  const rows: JudgedRow[] = [
    { ...row, field: "a refused line exists", expected: false, actual: false },
    { ...row, field: "the refused amount", expected: 0, actual: 0 },
  ];
  assert.equal(judgeRequired([exists, sum], ctx(rows, { queries: [{ name: "refused lines", rows: [] }] })), null);
});

test("required — a value read from the page into `shown` passes when the check judged that very text", () => {
  const shownTotal: RequiredAssertion = { ac: "AC3", check: "the page shows the total", expected: "USD 100.00", evidence: { shown: "total" } };
  const row: JudgedRow = { group: "Price · UI", field: "the page shows the total", ac: "AC3", status: "PASS", expected: "USD 100.00", actual: "USD 100.00" };
  assert.equal(judgeRequired([shownTotal], ctx([row], { shown: { total: "USD 100.00" } })), null);
  assert.match(judgeRequired([shownTotal], ctx([{ ...row, actual: "USD 100.00 " }], { shown: { total: "USD 100.00" } }))!, /not what its evidence holds/);
});

test("required — `where` may take its value from the plan, and a sum adds the matching rows", () => {
  const a: RequiredAssertion = { ac: "AC1", check: "the chosen product's line total", expected: 100, evidence: { query: "quote lines", where: { "Product2.ProductCode": "plan:products.0.code" }, aggregate: "sum:UnitPrice" } };
  const row: JudgedRow = { group: "g", field: "the chosen product's line total", ac: "AC1", status: "PASS", expected: 100, actual: 100 };
  assert.equal(judgeRequired([a], ctx([row], { hasInputs: true, door: "ui", inputClass: "flat-usd", plan: PLAN })), null);
});

test("required — an assertion that applies to another door or class is not asked of this run", () => {
  const apiOnly: RequiredAssertion = { ...priceOfA, check: "an API-only check", applies: { doors: ["api"] } };
  assert.equal(judgeRequired([priceOfA, apiOnly], ctx([goodRow()], { hasInputs: true, door: "ui", inputClass: "flat-usd", plan: PLAN })), null);
});

// ── the stopped path ──

test("required — a run that is not a result is a stopped run: test:prove and test:confirm refuse it (replayUnclean)", () => {
  const why = judgeRequired([priceOfA], ctx([]))!;
  const done: TestDone = { runId: "r", verdict: "FAIL", counts: { passed: 1, failed: 1, skipped: 0 }, report: "x/report.html", cleanup: "nothing was created", scriptSha: "s", stopped: notAResult(why) };
  // A stopped run's verdict is FAIL (exit 1): the exit code agrees with the done line, and the stop itself refuses it.
  const unclean = replayUnclean(done, 1, "s");
  assert.ok(unclean);
  assert.match(unclean.why, /a step failed and the script stopped there \(NOT A RESULT: required check AC1 · the line of A has its list price was omitted\)/);
});

// ── the declaration ──

test("required — validation: a well-formed list passes; each missing part is named", () => {
  assert.deepEqual(validateRequired([priceOfA], false), []);
  assert.deepEqual(validateRequired([{ ...priceOfA, applies: { doors: ["ui"], classes: ["flat-usd"] }, expected: { from: "plan:products.0.code" } }], true), []);
  const problems = validateRequired(
    [
      { check: "x", expected: 1, evidence: { query: "q", field: "f" } },
      { ac: "AC1", check: "y", evidence: { query: "q", field: "f", aggregate: "count" } },
      { ac: "AC1", check: "z", expected: 1 },
      { ac: "AC1", check: "w", expected: 1, evidence: { query: "q", aggregate: "median" } },
      { ac: "AC1", check: "v", expected: 1, evidence: { shown: "s" }, applies: { doors: ["ui"] } },
      { ac: "AC1", check: "u", expected: { from: "products.0" }, evidence: { shown: "s" } },
      priceOfA,
      priceOfA,
    ],
    false,
  );
  assert.ok(problems.some((p) => p.startsWith('[0]: "ac"')));
  assert.ok(problems.some((p) => p.startsWith('[1]: "expected" is missing')));
  assert.ok(problems.some((p) => p.startsWith("[1]: evidence gives")));
  assert.ok(problems.some((p) => p.startsWith('[2]: "evidence"')));
  assert.ok(problems.some((p) => p.startsWith("[3]: aggregate")));
  assert.ok(problems.some((p) => p.startsWith('[4]: "applies" by door or class needs a test that declares inputs')));
  assert.ok(problems.some((p) => p.startsWith('[5]: "expected.from"')));
  assert.ok(problems.some((p) => p.startsWith("[7]:") && p.includes("required twice")));
  assert.deepEqual(validateRequired("x", false), ["must be a list of assertions"]);
});

test("required — valueAt follows dots and list indices, and gives undefined where the path leads nowhere", () => {
  assert.equal(valueAt(PLAN, "products.0.entry.value.unitPrice"), 100);
  assert.equal(valueAt(PLAN, "products.1.code"), undefined);
  assert.equal(valueAt({ a: null }, "a.b"), undefined);
});
