// Unit tests of kit/inputs.ts (B1.2): the `inputs` declaration, a run's values, the doors per stage, what a form draws.
// No org, no file of any test.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeInputs, inputsAskOf, inputsLine, InputsRefused, inputsShaOf, readInputsFile, resolveRunInputs, stageDoors, validateDeclaration, validateValues, type InputsDeclaration } from "./inputs";

/** The declaration of §11.2, with made-up product codes. */
const decl = (): InputsDeclaration => ({
  version: 1,
  title: "A new customer's quote with the products you choose",
  describe: "The customer made on screen, then the products added and priced; checks lines and prices against the catalog",
  stages: ["customer", "quote", "lines", "price"],
  end: { default: "price", allowed: ["quote", "lines", "price"] },
  fields: {
    country: { title: "Customer's country", type: "enum", values: ["US", "CA"] },
    saleType: { title: "Sale", type: "enum", values: ["new"] },
    products: {
      title: "Products",
      type: "products",
      min: 1,
      max: 10,
      from: "capture",
      where: { sellable: true },
      each: {
        quantity: { type: "int", min: 1, default: 1 },
        attributes: { type: "attributes", from: "capture", default: "the product's defaults" },
        promotion: { type: "promotion", from: "capture", optional: true },
        discountPct: { type: "number", min: 0, max: 100, optional: true },
      },
    },
  },
  doors: { customer: ["ui"], quote: ["ui"], lines: ["ui", "api"], price: ["ui", "api"] },
  samples: [
    { id: "flat-us", door: "ui", values: { country: "US", products: [{ code: "P-FLAT" }] } },
    { id: "flat-cad", door: "ui", values: { country: "CA", products: [{ code: "P-FLAT-CA" }] } },
    { id: "lines-us", door: "ui", values: { country: "US", products: [{ code: "P-A", quantity: 2 }, { code: "P-B" }] } },
    { id: "flat-us-api", door: "api", values: { country: "US", products: [{ code: "P-FLAT" }] } },
  ],
});

const refused = (fn: () => unknown, re: RegExp): void =>
  assert.throws(fn, (e: unknown) => e instanceof InputsRefused && e.exitCode === 2 && re.test(e.message));

test("inputs — the declaration of §11.2 is well formed", () => {
  assert.deepEqual(validateDeclaration(decl()), []);
});

test("inputs — a malformed declaration names each problem", () => {
  const d = decl() as unknown as Record<string, unknown>;
  d["version"] = 2;
  d["title"] = "";
  (d["end"] as { default: string }).default = "order";
  (d["doors"] as Record<string, string[]>)["lines"] = ["fax"];
  (d["fields"] as Record<string, unknown>)["bad"] = { type: "colour" };
  const p = validateDeclaration(d);
  for (const re of [/"version" must be 1/, /"title" is missing/, /end\.default.*order/, /doors\.lines/, /field bad: "type"/]) assert.ok(p.some((x) => re.test(x)), `${re} in ${p.join(" | ")}`);
});

test("inputs — a sample whose values do not fit, or whose door cannot reach the end, is a problem of the declaration", () => {
  const d = decl();
  d.samples.push({ id: "bad-values", door: "ui", values: { country: "MX", products: [] } });
  d.samples.push({ id: "flat-us", door: "ui", values: { country: "US", products: [{ code: "X" }] } });
  d.doors["price"] = ["ui"];
  const p = validateDeclaration(d);
  assert.ok(p.some((x) => /sample bad-values: country: "MX"/.test(x)));
  assert.ok(p.some((x) => /sample bad-values: products: 0 product/.test(x)));
  assert.ok(p.some((x) => /sample flat-us: the id is used twice/.test(x)));
  assert.ok(p.some((x) => /sample flat-us-api: the end stage price cannot be taken on the api door/.test(x)));
});

test("inputs — values: defaults filled (one-value enum, quantity), unknown and missing names refused", () => {
  const ok = validateValues(decl(), { country: "CA", products: [{ code: "P1" }, { code: "P2", quantity: 3, discountPct: 12.5 }] });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.values, { country: "CA", saleType: "new", products: [{ code: "P1", quantity: 1 }, { code: "P2", quantity: 3, discountPct: 12.5 }] });
  const bad = validateValues(decl(), { products: [{ quantity: 0, colour: "red" }], priceBook: "USA" });
  for (const re of [/^priceBook: not a declared input/, /^country: required/, /products\[0\]: "code" is missing/, /products\[0\]\.colour: not a declared input/, /products\[0\]\.quantity: 0 is not a whole number of at least 1/])
    assert.ok(bad.problems.some((x) => re.test(x)), `${re} in ${bad.problems.join(" | ")}`);
  assert.deepEqual(validateValues(decl(), [1, 2]).problems, ["the inputs are a JSON object of the declared fields"]);
  assert.ok(validateValues(decl(), { country: "US", products: new Array(11).fill({ code: "P" }) }).problems.some((x) => /11 product\(s\)/.test(x)));
});

test("inputs — the price book and the persona are not inputs: a value for either is refused (§11.2)", () => {
  const p = validateValues(decl(), { country: "US", products: [{ code: "P" }], priceBook: "Book US", persona: "salesRep" }).problems;
  assert.deepEqual(p, ["priceBook: not a declared input (declared: country, saleType, products)", "persona: not a declared input (declared: country, saleType, products)"]);
});

test("inputs — a test without a declaration runs as today, and refuses --inputs and --sample", () => {
  assert.equal(resolveRunInputs(undefined, {}), null);
  refused(() => resolveRunInputs(undefined, { sample: "flat-us" }), /declares no inputs/);
  refused(() => resolveRunInputs(undefined, { values: {} }), /declares no inputs/);
  // --door and --end too (2026-12-04): a test that declares no inputs has no doors or ends to choose.
  refused(() => resolveRunInputs(undefined, { door: "api" }), /declares no inputs.*--door and --end are refused/);
  refused(() => resolveRunInputs(undefined, { end: "quote" }), /declares no inputs/);
});

test("inputs NEGATIVE — --door and --end are checked against the declaration before anything is taken", () => {
  const own = { country: "US", products: [{ code: "P" }] };
  refused(() => resolveRunInputs(decl(), { values: own, door: "web" as never }), /--door web: the doors are ui and api/);
  refused(() => resolveRunInputs(decl(), { values: own, end: "order" }), /--end order: this test's runs may end at quote, lines, price/);
  // The end stage on a door it does not allow: refused by the doors of the declaration.
  refused(() => resolveRunInputs(decl(), { values: own, door: "api", end: "quote" }), /end stage quote cannot be taken on the api door/);
  // Without values or a sample there is nothing to give a door or an end to (the first sample keeps its own).
  refused(() => resolveRunInputs(decl(), { door: "api" }), /--door and --end go with values of your own/);
  // A sample keeps its door; --end is taken.
  refused(() => resolveRunInputs(decl(), { sample: "flat-us", door: "api" }), /one door × one input class/);
  assert.equal(resolveRunInputs(decl(), { sample: "flat-us", end: "lines" })!.end, "lines");
});

test("inputs — values of their own on the door and to the end asked: the run gets them, with the stages' doors", () => {
  const r = resolveRunInputs(decl(), { values: { country: "US", products: [{ code: "P" }] }, door: "api", end: "lines" })!;
  assert.equal(r.runDoor, "api");
  assert.equal(r.end, "lines");
  assert.deepEqual(r.door, { customer: "setup", quote: "setup", lines: "api" });
  // What the command line gives, as the script and the runner read it: the file read, the flags passed on.
  const dir = mkdtempSync(join(tmpdir(), "kit-inputs-"));
  try {
    writeFileSync(join(dir, "v.json"), JSON.stringify({ country: "CA", products: [{ code: "P" }] }));
    assert.deepEqual(inputsAskOf({ inputs: join(dir, "v.json"), door: "ui", end: "quote" }), { values: { country: "CA", products: [{ code: "P" }] }, door: "ui", end: "quote" });
    assert.deepEqual(inputsAskOf({ sample: "flat-us", inputs: undefined, door: undefined, end: undefined }), { sample: "flat-us" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inputs — with neither a sample nor values a run takes the first sample; a named sample is taken; an unknown one refused", () => {
  const first = resolveRunInputs(decl())!;
  assert.equal(first.sample, "flat-us");
  assert.equal(first.runDoor, "ui");
  assert.equal(first.end, "price");
  assert.deepEqual(first.door, { customer: "ui", quote: "ui", lines: "ui", price: "ui" });
  assert.deepEqual(first.values, { country: "US", saleType: "new", products: [{ code: "P-FLAT", quantity: 1 }] });
  assert.equal(first.sha, inputsShaOf(first.values));
  assert.equal(resolveRunInputs(decl(), { sample: "flat-cad" })!.values["country"], "CA");
  refused(() => resolveRunInputs(decl(), { sample: "nope" }), /no sample "nope".*flat-us, flat-cad/);
  refused(() => resolveRunInputs(decl(), { sample: "flat-us", values: {} }), /not both/);
  refused(() => resolveRunInputs(decl(), { sample: "flat-us", door: "api" }), /one door × one input class/);
});

test("inputs — an API run: the screen-only stages before the end are set up, the end stage on a screen-only stage is refused", () => {
  const api = resolveRunInputs(decl(), { sample: "flat-us-api" })!;
  assert.deepEqual(api.door, { customer: "setup", quote: "setup", lines: "api", price: "api" });
  refused(() => resolveRunInputs(decl(), { values: { country: "US", products: [{ code: "P" }] }, door: "api", end: "quote" }), /end stage quote cannot be taken on the api door/);
  // The run ends early: the stages after its end are not in the map.
  assert.deepEqual(resolveRunInputs(decl(), { values: { country: "US", products: [{ code: "P" }] }, end: "lines" })!.door, { customer: "ui", quote: "ui", lines: "ui" });
  refused(() => resolveRunInputs(decl(), { values: { country: "US", products: [{ code: "P" }] }, end: "customer" }), /--end customer: this test's runs may end at quote, lines, price/);
  // The other policy of §11.7 item 5, one parameter away.
  assert.throws(() => stageDoors(decl(), "api", "price", "refuse"), /stage customer cannot be taken on the api door/);
});

test("inputs — values of its own: validated before anything is taken; their sha ignores key order, not list order", () => {
  refused(() => resolveRunInputs(decl(), { values: { country: "FR", products: [{ code: "P" }] } }), /country: "FR"/);
  const a = resolveRunInputs(decl(), { values: { country: "US", products: [{ code: "A" }, { code: "B" }] } })!;
  const b = resolveRunInputs(decl(), { values: { products: [{ code: "A" }, { code: "B" }], country: "US" } })!;
  const c = resolveRunInputs(decl(), { values: { country: "US", products: [{ code: "B" }, { code: "A" }] } })!;
  assert.equal(a.sample, null);
  assert.equal(a.sha, b.sha);
  assert.notEqual(a.sha, c.sha);
  assert.equal(inputsShaOf({ x: 1, y: [1, 2] }), inputsShaOf({ y: [1, 2], x: 1 }));
});

test("inputs — a run's line for History: the sample's id, or what the own values were", () => {
  assert.equal(inputsLine(decl(), resolveRunInputs(decl(), { sample: "flat-cad" })!), "sample flat-cad");
  assert.equal(inputsLine(decl(), resolveRunInputs(decl(), { values: { country: "CA", products: [{ code: "A" }, { code: "B" }] } })!), "own values: CA, 2 products, screen");
  assert.equal(inputsLine(decl(), resolveRunInputs(decl(), { values: { country: "US", products: [{ code: "A" }] }, door: "api" })!), "own values: US, 1 product, API, some stages set up");
});

test("inputs — an inputs file is read as JSON; a missing or torn one is refused with exit 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-inputs-"));
  try {
    writeFileSync(join(dir, "ok.json"), '{"country":"US"}');
    writeFileSync(join(dir, "torn.json"), '{"country":');
    assert.deepEqual(readInputsFile(join(dir, "ok.json")), { country: "US" });
    refused(() => readInputsFile(join(dir, "torn.json")), /is not JSON/);
    refused(() => readInputsFile(join(dir, "none.json")), /cannot read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inputs — what a form draws: declared fields only, titles, a one-value field as text, capture sources, samples", () => {
  const f = describeInputs(decl());
  assert.equal(f.title, "A new customer's quote with the products you choose");
  assert.deepEqual(
    f.fields.map((x) => [x.name, x.title, x.control]),
    [
      ["country", "Customer's country", "select"],
      ["saleType", "Sale", "fixed"],
      ["products", "Products", "products"],
    ],
  );
  assert.equal(f.fields[1]!.value, "new");
  assert.equal(f.fields[1]!.values, undefined);
  const products = f.fields[2]!;
  assert.equal(products.from, "capture");
  assert.deepEqual(products.where, { sellable: true });
  assert.deepEqual(
    products.each!.map((x) => [x.name, x.control, x.optional]),
    [
      ["quantity", "number", false],
      ["attributes", "attributes", false],
      ["promotion", "promotion", true],
      ["discountPct", "number", true],
    ],
  );
  assert.deepEqual(f.samples, [
    { id: "flat-us", door: "ui" },
    { id: "flat-cad", door: "ui" },
    { id: "lines-us", door: "ui" },
    { id: "flat-us-api", door: "api" },
  ]);
  // Nothing undeclared is drawn: no price book, no persona, no quote address.
  assert.ok(!f.fields.some((x) => /book|persona|address/i.test(x.name)));
});
