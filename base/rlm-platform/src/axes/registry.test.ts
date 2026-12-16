import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  AXES,
  axisById,
  compareReleases,
  keyHealthOf,
  keyOf,
  keyPartsOf,
  pathAppliesAt,
  probeObjects,
  selectPaths,
} from "./registry";

test("registry — unique ids, one axis per object, every axis keyed", () => {
  assert.equal(new Set(AXES.map((a) => a.id)).size, AXES.length, "duplicate axis id");
  assert.equal(new Set(AXES.map((a) => a.object)).size, AXES.length, "two axes on one object");
  for (const a of AXES) assert.ok(a.keyFields.length > 0, `${a.id} has no key`);
});

// The invariant the whole key design rests on. An Id key survives review easily — it is
// always populated and always unique — and then dies on the first data re-seed, reporting a
// byte-identical catalog as 100% MISSING + 100% NEW. This test is the guard that a future
// edit cannot quietly reintroduce one.
// Registered once under a name no org has (`ProductCategoryDisqualification`): the axis read ABSENT while the
// object was there. The id stays, so a baseline that recorded the axis still pairs with it.
test("registry — category disqualifications read the object the platform actually has", () => {
  const axis = axisById.get("categoryDisqualifications")!;
  assert.equal(axis.object, "ProductCategoryDisqual");
  assert.ok(!axis.keyFields.includes("Name"), "Name is auto-numbered on this object — an address, not a key");
});

test("registry — no canonical key component is a record Id", () => {
  for (const axis of AXES) {
    for (const path of axis.keyFields) {
      const leaf = path.split(".").pop()!;
      assert.ok(
        leaf !== "Id" && !(leaf.length > 2 && leaf.endsWith("Id")),
        `${axis.id} keys on "${path}" — Ids are org-local and re-minted by a data re-seed`,
      );
    }
  }
});

test("registry — companion paths are natural too, never bare lookup Ids", () => {
  for (const axis of AXES) {
    for (const path of axis.naturalFields ?? []) {
      const leaf = path.split(".").pop()!;
      assert.ok(
        leaf !== "Id" && !(leaf.length > 2 && leaf.endsWith("Id")),
        `${axis.id} compares "${path}" — isAddressField excludes it, so it would never compare`,
      );
    }
  }
});

test("registry — the keys measured against the live org are exactly as measured", () => {
  // ProductCode: 325/325 populated here. StockKeepingUnit: 0/325 — and it is the key the
  // upstream data plans use, so this assertion is the guard against copying it in.
  assert.deepEqual(axisById.get("products")?.keyFields, ["ProductCode"]);
  assert.deepEqual(axisById.get("pbes")?.keyFields, [
    "Product2.ProductCode",
    "ProductSellingModel.Name",
    "Pricebook2.Name",
    "CurrencyIsoCode",
  ]);
  // `ProductClassificationAttribute` is the RELATIONSHIP name; the object is called
  // `ProductClassificationAttr`. Read from describe — not derivable, not guessable.
  assert.ok(
    axisById.get("attributes")?.naturalFields?.includes("ProductClassificationAttribute.Name"),
  );
  // A component may point at a classification instead of a product, so the key carries both.
  assert.deepEqual(axisById.get("components")?.keyFields, [
    "ParentProduct.ProductCode",
    "ChildProduct.ProductCode",
    "ChildProductClassification.Code",
    "ProductComponentGroup.Code",
  ]);
  // Qualification is keyed by POSITION in the hierarchy — a product can be qualified
  // standalone and disqualified inside a bundle; one product code would merge those.
  assert.deepEqual(axisById.get("qualifications")?.keyFields, [
    "Product.ProductCode",
    "RootProduct.ProductCode",
    "ParentProduct.ProductCode",
  ]);
});

test("keyOf — composite key, null renders empty, dot paths reach relationships", () => {
  const pbe = axisById.get("pbes")!;
  assert.equal(
    keyOf(pbe, {
      Product2: { ProductCode: "PROD-1" },
      ProductSellingModel: { Name: "Monthly" },
      Pricebook2: { Name: "Standard" },
      CurrencyIsoCode: null,
    }),
    "PROD-1|Monthly|Standard|",
  );
});

// Both shapes occur and confusing them yields a silently WRONG key: raw REST records nest their
// relationship values, while a stored Row is flat so a finding can name the path. If keyOf
// resolved only the nested shape, re-reading a baseline would blank that component — producing
// the same key as a row that genuinely has no product.
test("keyOf — resolves a dot path on a nested REST record AND on a flat stored Row", () => {
  const pbe = axisById.get("pbes")!;
  const expected = "PROD-1|Monthly|Standard|USD";

  const nested = keyOf(pbe, {
    Product2: { ProductCode: "PROD-1" },
    ProductSellingModel: { Name: "Monthly" },
    Pricebook2: { Name: "Standard" },
    CurrencyIsoCode: "USD",
  });
  const flat = keyOf(pbe, {
    "Product2.ProductCode": "PROD-1",
    "ProductSellingModel.Name": "Monthly",
    "Pricebook2.Name": "Standard",
    CurrencyIsoCode: "USD",
  });

  assert.equal(nested, expected);
  assert.equal(flat, expected, "a stored Row must key identically to the record it came from");
});

test("keyOf — all-empty key falls back to Id instead of colliding on ''", () => {
  const products = axisById.get("products")!;
  assert.equal(keyOf(products, { Id: "01tX", ProductCode: null }), "01tX");
  assert.deepEqual(keyPartsOf(products, { Id: "01tX", ProductCode: null }), [""]);
});

test("keyHealth — counts Id fallbacks and key collisions over real rows", () => {
  const categories = axisById.get("categories")!;
  // The measured shape of this org: one category carries no Code (a real catalog defect),
  // so its key rests on the Id fallback — health must SAY so rather than look clean.
  const health = keyHealthOf(categories, [
    { Id: "a1", Catalog: { Code: "CAT" }, Code: "VOICE" },
    { Id: "a2", Catalog: { Code: "CAT" }, Code: "DATA" },
    { Id: "a3", Catalog: null, Code: null }, // no natural key at all → falls back to Id
  ]);
  assert.equal(health.rows, 3);
  assert.equal(health.fallbacks, 1);
  assert.equal(health.collisions, 0);

  const collided = keyHealthOf(categories, [
    { Id: "b1", Catalog: { Code: "CAT" }, Code: "VOICE" },
    { Id: "b2", Catalog: { Code: "CAT" }, Code: "VOICE" },
  ]);
  assert.equal(collided.collisions, 1);
  assert.deepEqual(collided.collidingKeys, ["CAT|VOICE"]);
});

test("selectPaths — key components plus companions, de-duplicated", () => {
  const products = axisById.get("products")!;
  const paths = selectPaths(products);
  assert.ok(paths.includes("ProductCode"));
  assert.ok(paths.includes("BasedOn.Code"));
  assert.equal(new Set(paths).size, paths.length);
});

test("probeObjects — covers every axis object, related objects and probe-only objects", () => {
  const objs = new Set(probeObjects());
  assert.ok(objs.has("PricebookEntry"));
  assert.ok(objs.has("AttributeDefinition")); // promoted to an axis of its own
  assert.ok(objs.has("RateCard")); // related
  assert.ok(objs.has("ProductFulfillmentDecompRule")); // probe-only
  assert.equal(objs.size, probeObjects().length, "no duplicates");
});

test("registry — an unproven key is declared as such, never presented as verified", () => {
  // These axes are EMPTY or ABSENT on every org measured so far: no row has exercised the
  // key. Saying so in the registry is what stops a proposal being read as a measurement.
  for (const id of ["derivedPrices", "costBookEntries", "adjustmentMatrices"]) {
    assert.equal(axisById.get(id)?.keyUnproven, true, `${id} should be marked keyUnproven`);
  }
  // …and the axes carrying live rows here are NOT marked unproven.
  for (const id of ["products", "pbes", "components", "categories"]) {
    assert.equal(axisById.get(id)?.keyUnproven, undefined, `${id} is live — not unproven`);
  }
});

// ══════════════════════════════════════════════════════════
// ── Per-release paths: a window is a measurement, not an excuse ──
// ══════════════════════════════════════════════════════════
//
// Measured 2026-09-22: three lookups on the usage/rating objects exist at api 67.0 and are gone at
// 68.0 on the SAME org. The connection uses whatever version an org serves, so the registry is
// correct on one sandbox and broken on its sibling. These pin the mechanism that makes the gate
// honest about it — and, more importantly, pin that it cannot be used to silence anything else.

test("compareReleases — numeric, not lexical, and unparseable is null rather than a guess", () => {
  assert.equal(compareReleases("67.0", "68.0"), -1);
  assert.equal(compareReleases("68.0", "67.0"), 1);
  assert.equal(compareReleases("68.0", "68.0"), 0);
  // The boundary a string compare gets wrong: "9.0" > "10.0" lexically.
  assert.equal(compareReleases("9.0", "10.0"), -1);
  assert.equal(compareReleases("v68", "68.0"), null, "unparseable is not silently equal");
  assert.equal(compareReleases("", "68.0"), null);
});

test("pathAppliesAt — a declared window is honoured at its edges", () => {
  const axis = axisById.get("ratingFrequencyPolicies")!;
  assert.equal(pathAppliesAt(axis, "UsageResource.Code", "67.0"), true, "present on the release measured");
  assert.equal(pathAppliesAt(axis, "UsageResource.Code", "68.0"), false, "`until` is the FIRST release it is gone");
  assert.equal(pathAppliesAt(axis, "UsageResource.Code", "69.0"), false, "and every release after it");
});

test("pathAppliesAt — everything undeclared applies everywhere, and an unknown release excuses nothing", () => {
  // Both halves are the safe direction. An undeclared path stays a defect when it is missing, and a
  // connection that could not report its version cannot turn a broken path into an expected one.
  const axis = axisById.get("ratingFrequencyPolicies")!;
  assert.equal(pathAppliesAt(axis, "RatingPeriod", "68.0"), true, "no window declared → expected everywhere");
  assert.equal(pathAppliesAt(axis, "UsageResource.Code", undefined), true, "unknown release → no excuse");
  const plain = axisById.get("products")!;
  assert.equal(plain.pathReleases, undefined, "an axis with no windows declares none");
  assert.equal(pathAppliesAt(plain, "ProductCode", "68.0"), true);
});

test("registry — every declared window names a path the axis actually declares, and says why", () => {
  // A window on a path that is not in the axis is dead configuration: it silences nothing today and
  // silences the wrong thing the day the path is added under a different name. And `because` is the
  // difference between a measurement and a guess that quiets a gate.
  for (const axis of AXES) {
    for (const [path, win] of Object.entries(axis.pathReleases ?? {})) {
      assert.ok(
        selectPaths(axis).includes(path),
        `${axis.id}: pathReleases names "${path}", which is not among its key or companion paths`,
      );
      assert.ok(win.because.length > 10, `${axis.id} · ${path}: a window needs a stated measurement`);
      assert.ok(win.from || win.until, `${axis.id} · ${path}: a window with neither end declares nothing`);
    }
  }
});
