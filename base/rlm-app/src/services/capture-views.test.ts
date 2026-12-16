import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import type { LoadedCapture } from "@rlm/discovery";
import { axisById } from "@rlm/platform";
import { axisRows, captureFilters, captureProducts, captureSummary, catalogHierarchy, profileStatus } from "./capture-views";

/** A hand-built capture — the views are pure over it, so no directory is needed. */
function capture(catalog: Record<string, Array<Record<string, unknown>>>): LoadedCapture {
  return {
    captureId: "20260728-110000-bbbbbb",
    dir: "",
    meta: { capturedAt: "2026-07-28T11:00:00.000Z", release: "Summer 26", integrity: [], schemaVersion: 1 },
    probe: {},
    states: { products: "LIVE" },
    fields: {},
    scope: { strategy: "all" },
    catalog,
    gaps: {},
    identity: { health: {} },
  } as unknown as LoadedCapture;
}

const CATALOG = {
  catalogs: [
    { Id: "0cat1", Code: "MAIN", Name: "Main", CatalogType: "Sales" },
    { Id: "0cat2", Code: "EMPTY", Name: "", CatalogType: "Sales" },
  ],
  categories: [
    { Code: "HW", Name: "Hardware", "Catalog.Code": "MAIN" },
    { Code: "SW", Name: "", "Catalog.Code": "MAIN" },
  ],
  categoryProducts: [
    { CatalogId: "0cat1", "Catalog.Code": "MAIN", "ProductCategory.Code": "HW", "Product.ProductCode": "P-1" },
    { CatalogId: "0cat1", "Catalog.Code": "MAIN", "ProductCategory.Code": "SW", "Product.ProductCode": "P-1" },
    { CatalogId: "0cat1", "Catalog.Code": "MAIN", "ProductCategory.Code": "HW", "Product.ProductCode": "P-2" },
  ],
  pricebooks: [
    { Id: "01s1", Name: "Standard", IsStandard: true, IsActive: true },
    { Id: "01s2", Name: "Custom", IsStandard: false, IsActive: true },
    { Id: "01s3", Name: "Prices nothing", IsStandard: false, IsActive: true },
  ],
  pbes: [
    { Id: "01u1", Pricebook2Id: "01s1", "Pricebook2.Name": "Standard", "Product2.ProductCode": "P-1", UnitPrice: 10, CurrencyIsoCode: "USD", IsActive: true },
    { Id: "01u2", Pricebook2Id: "01s1", "Pricebook2.Name": "Standard", "Product2.ProductCode": "P-1", UnitPrice: 13, CurrencyIsoCode: "CAD", IsActive: true },
    { Id: "01u3", Pricebook2Id: "01s2", "Pricebook2.Name": "Custom", ProductCode: "P-2", UnitPrice: 20, CurrencyIsoCode: "USD", IsActive: true },
  ],
  products: [
    { key: "P-1", Id: "01t1", ProductCode: "P-1", Name: "One", IsActive: true, CurrencyIsoCode: "USD" },
    { key: "P-2", Id: "01t2", ProductCode: "P-2", Name: "Two", IsActive: true },
    { key: "P-3", Id: "01t3", ProductCode: "P-3", Name: "Three (in no catalog, no book)", IsActive: false },
  ],
};

test("catalogHierarchy — joined by code, DISTINCT product counts, a blank name falls back to the code", () => {
  const h = catalogHierarchy(capture(CATALOG));
  assert.equal(h["count"], 2);
  assert.equal(h["categories"], 2);
  assert.equal(h["products"], 2, "P-1 sits in two categories and is ONE product");
  const [main, empty] = h["catalogs"] as Array<Record<string, unknown>>;
  assert.deepEqual(main!["productCodes"], ["P-1", "P-2"]);
  assert.deepEqual(main!["categories"], [
    { name: "Hardware", productCodes: ["P-1", "P-2"] },
    { name: "SW", productCodes: ["P-1"] },
  ]);
  assert.equal(empty!["name"], "EMPTY");
  assert.deepEqual(empty!["productCodes"], []);
});

test("captureSummary — row counts per axis beside the metadata, and coverage per surface computed here", () => {
  const s = captureSummary(capture(CATALOG));
  assert.equal(s["captureId"], "20260728-110000-bbbbbb");
  assert.equal((s["axisRowCounts"] as Record<string, number>)["products"], 3);
  assert.ok(Array.isArray(s["surfaces"]) && (s["surfaces"] as unknown[]).length > 0);
});

test("axisRows — paged with the TOTAL always stated, a cap the caller cannot raise, fields=* and fields=a,b", () => {
  const axis = axisById.get("products")!;
  const c = capture(CATALOG);
  const page = axisRows(c, axis, { offset: 1, limit: 1 });
  assert.equal(page["total"], 3);
  assert.equal(page["offset"], 1);
  assert.equal((page["rows"] as unknown[]).length, 1);
  assert.equal((page["rows"] as Array<Record<string, unknown>>)[0]!["key"], "P-2");
  assert.equal(page["state"], "LIVE");

  const all = axisRows(c, axis, { fields: "*" });
  assert.ok(!(all["columns"] as string[]).includes("key"), "key is the row's identity, not a column");
  assert.ok((all["columns"] as string[]).includes("CurrencyIsoCode"));

  const narrowed = axisRows(c, axis, { fields: " Name , Nope " });
  assert.deepEqual(narrowed["columns"], ["Name", "Nope"]);
  assert.deepEqual((narrowed["rows"] as unknown[])[0], { key: "P-1", Name: "One", Nope: null });

  assert.equal((axisRows(c, axis, { limit: 100_000, offset: -5 })["rows"] as unknown[]).length, 3);
  assert.equal(axisRows(c, axis, { limit: Number.NaN })["offset"], 0);
  const unknownAxis = axisRows(capture({}), axis);
  assert.equal(unknownAxis["total"], 0);
  assert.equal(unknownAxis["state"], "LIVE");
});

test("captureFilters — only what has something to test in it, catalogs by size, the standard book first", () => {
  const f = captureFilters(capture(CATALOG));
  assert.deepEqual(f.catalogs, [{ id: "0cat1", name: "Main", code: "MAIN", productCount: 2 }]);
  assert.deepEqual(
    f.pricebooks.map((b) => [b["name"], b["productCount"]]),
    [
      ["Standard", 1],
      ["Custom", 1],
    ],
    "two currencies of one product in one book count once; a book pricing nothing is not offered",
  );
});

test("captureProducts — each product with its entries, its catalogs, and the standard-book flag per entry", () => {
  const p = captureProducts(capture(CATALOG));
  assert.equal(p.length, 3);
  const one = p.find((x) => x["code"] === "P-1")!;
  assert.deepEqual(one["catalogIds"], ["0cat1"]);
  assert.deepEqual(
    (one["pbes"] as Array<Record<string, unknown>>).map((e) => [e["pbeId"], e["currency"], e["isStandard"]]),
    [
      ["01u1", "USD", true],
      ["01u2", "CAD", true],
    ],
  );
  const two = p.find((x) => x["code"] === "P-2")!;
  assert.equal((two["pbes"] as Array<Record<string, unknown>>)[0]!["isStandard"], false, "ProductCode is the fallback key for an entry");
  const three = p.find((x) => x["code"] === "P-3")!;
  assert.deepEqual(three["catalogIds"], []);
  assert.deepEqual(three["pbes"], []);
});

// ── What the Catalog & Scenarios picker chooses by (2026-12-04) ──
const RICH = {
  ...CATALOG,
  categories: [
    { Code: "HW", Name: "Hardware", "Catalog.Code": "MAIN", CatalogId: "0cat1" },
    { Code: "SW", Name: "", "Catalog.Code": "MAIN" },
    { Code: "NONE", Name: "Holds nothing", "Catalog.Code": "MAIN" },
  ],
  pricebooks: [
    { Id: "01s1", Name: "Standard", IsStandard: true, IsActive: true, CurrencyIsoCode: "USD" },
    { Id: "01s2", Name: "Custom", IsStandard: false, IsActive: true, CurrencyIsoCode: "CAD" },
  ],
  pbes: [
    { Id: "01u1", Pricebook2Id: "01s1", "Product2.ProductCode": "P-1", UnitPrice: 10, CurrencyIsoCode: "USD", IsActive: true, Floor__c: 7, Other__c: "x" },
    { Id: "01u3", Pricebook2Id: "01s2", ProductCode: "P-2", UnitPrice: 20, CurrencyIsoCode: "CAD", IsActive: true },
  ],
  products: [
    { key: "P-1", ProductCode: "P-1", Name: "One", IsActive: true, Type: "Bundle", Lifecycle__c: "Active", ProductClass: "Bundle" },
    { key: "P-2", ProductCode: "P-2", Name: "Two", IsActive: true, Type: "Bundle" },
    { key: "P-3", ProductCode: "P-3", Name: "Three", IsActive: true, Type: null },
    { key: "P-4", ProductCode: "P-4", Name: "Four", IsActive: true },
  ],
  components: [
    { "ParentProduct.ProductCode": "P-1", "ChildProduct.ProductCode": "P-3" },
    { "ParentProduct.ProductCode": "P-1", "ChildProduct.ProductCode": "P-4" },
  ],
  disqualifications: [
    { "Product.ProductCode": "P-3", IsDisqualified: true, Reason: "Stop Sell", EffectiveFromDate: "2026-01-01", EffectiveToDate: "2099-12-31" },
    { "Product.ProductCode": "P-4", IsDisqualified: true, Reason: "Limited Sell", "ParentProduct.ProductCode": "P-1" },
    { "Product.ProductCode": "P-2", IsDisqualified: true, Reason: "Later", EffectiveFromDate: "2027-01-01" },
    { "Product.ProductCode": "P-1", IsDisqualified: false, Reason: "Not in force" },
  ],
};

test("captureFilters — each book's own currency, and the categories that hold a product with their catalog", () => {
  const f = captureFilters(capture(RICH));
  assert.deepEqual(
    f.pricebooks.map((b) => [b["name"], b["currency"]]),
    [
      ["Standard", "USD"],
      ["Custom", "CAD"],
    ],
  );
  assert.deepEqual(
    f.categories,
    [
      { code: "HW", name: "Hardware", catalogId: "0cat1", productCount: 2 },
      { code: "SW", name: "SW", catalogId: "0cat1", productCount: 1 },
    ],
    "a category's catalog falls back to its catalog's code; an empty category is not offered",
  );
});

test("captureProducts — categories, Type, components (a bundle HAS components), disqualified today, no productClass", () => {
  const p = captureProducts(capture(RICH), {}, "2026-12-04");
  const by = (code: string) => p.find((x) => x["code"] === code)!;
  assert.deepEqual(by("P-1")["categories"], [
    { code: "HW", name: "Hardware" },
    { code: "SW", name: "SW" },
  ]);
  assert.equal(by("P-1")["type"], "Bundle");
  assert.equal(by("P-1")["componentCount"], 2);
  assert.equal(by("P-2")["type"], "Bundle", "Type says Bundle…");
  assert.equal(by("P-2")["componentCount"], 0, "…and it has no component, which is what the picker's bundle filter reads");
  assert.ok(!("productClass" in by("P-1")), "the field Product2 does not have is not served");

  assert.equal(by("P-3")["disqualified"], true);
  assert.equal(by("P-3")["disqualifiedReason"], "Stop Sell");
  assert.equal(by("P-4")["disqualified"], false, "a row naming a parent applies inside that bundle only");
  assert.equal((by("P-4")["disqualifications"] as Array<Record<string, unknown>>)[0]!["inBundle"], "P-1");
  assert.equal(by("P-2")["disqualified"], false, "a row not in force yet does not disqualify today");
  assert.equal(by("P-1")["disqualified"], false);
  assert.deepEqual(by("P-1")["disqualifications"], [], "IsDisqualified false is not a disqualification");
  assert.ok(!("extra" in by("P-1")), "no engagement list, no extra fields");
});

test("captureProducts — the engagement's fields ride along on the product and on each entry, null where absent", () => {
  const p = captureProducts(
    capture(RICH),
    { product: [{ field: "Lifecycle__c" }, { field: "Missing__c" }], pricebookEntry: [{ field: "Floor__c" }] },
    "2026-12-04",
  );
  const one = p.find((x) => x["code"] === "P-1")!;
  assert.deepEqual(one["extra"], { Lifecycle__c: "Active", Missing__c: null });
  const [pbe] = one["pbes"] as Array<Record<string, unknown>>;
  assert.deepEqual(pbe!["extra"], { Floor__c: 7 }, "only the named fields, never the whole row");
  const two = p.find((x) => x["code"] === "P-2")!;
  assert.deepEqual((two["pbes"] as Array<Record<string, unknown>>)[0]!["extra"], { Floor__c: null });
});

test("profileStatus — no capture is an honest absence, never a throw", () => {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-capture-")));
  assert.deepEqual(profileStatus(paths, "demo"), { exists: false, schemaOk: false });
});
