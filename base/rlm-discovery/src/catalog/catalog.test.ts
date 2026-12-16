import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { FieldsFile, ProbeFile, ScopeResult } from "@rlm/contracts";
import { AuthExpiredError, type OrgConnection } from "@rlm/infra";
import { keyHealthWarnings, productIdScopePath, productScopePath, readCatalog } from "./index";
import { axisById } from "@rlm/platform";

const noPace = { paceOptions: { sleeper: async () => {} } };

const scope = (over: Partial<ScopeResult> = {}): ScopeResult => ({
  strategy: "all",
  productCount: 2,
  pbeCount: 2,
  truncated: false,
  coversAllProducts: true,
  ...over,
});

const probeOf = (states: Record<string, string>): ProbeFile =>
  ({
    axes: Object.fromEntries(
      Object.entries(states).map(([axis, state]) => [
        axis,
        {
          object: axisById.get(axis)!.object,
          state,
          rowCount: state === "LIVE" ? 2 : state === "EMPTY" ? 0 : null,
        },
      ]),
    ),
    probeOnly: {},
  }) as unknown as ProbeFile;

const emptyFields: FieldsFile = { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} };

/** Records a connection whose query answers come from a table, and remembers the SOQL seen. */
function fakeConn(answers: Array<[RegExp, Record<string, unknown>[] | Error]>) {
  const seen: string[] = [];
  const conn = {
    async query(soql: string) {
      seen.push(soql);
      for (const [rx, answer] of answers) {
        if (!rx.test(soql)) continue;
        if (answer instanceof Error) throw answer;
        return { records: answer, totalSize: answer.length, truncated: false };
      }
      return { records: [], totalSize: 0, truncated: false };
    },
  } as unknown as OrgConnection;
  return { conn, seen };
}

test("productScopePath — derived from the key, so a new axis never forgets its filter", () => {
  assert.equal(productScopePath(axisById.get("products")!), "ProductCode");
  assert.equal(productScopePath(axisById.get("pbes")!), "Product2.ProductCode");
  assert.equal(productScopePath(axisById.get("qualifications")!), "Product.ProductCode");
  assert.equal(productScopePath(axisById.get("catalogs")!), null, "no product in its identity");
});

test("productIdScopePath — the SAME relationship's record Id, so a twin sharing a code is filtered out", () => {
  assert.equal(productIdScopePath(axisById.get("products")!), "Id");
  assert.equal(productIdScopePath(axisById.get("pbes")!), "Product2.Id");
  assert.equal(productIdScopePath(axisById.get("qualifications")!), "Product.Id");
  assert.equal(productIdScopePath(axisById.get("catalogs")!), null);
});

// The Row is FLAT and keyed by dot-path, so a finding says `Product2.ProductCode` instead of
// handing the reader a nested blob — and one change is never reported twice.
test("readCatalog — nested relationship values land as dot-path fields", async () => {
  const { conn } = fakeConn([
    [
      /FROM PricebookEntry/,
      [
        {
          attributes: { type: "PricebookEntry" },
          Id: "01u1",
          UnitPrice: 10,
          Product2: { attributes: { type: "Product2" }, ProductCode: "PROD-1" },
          ProductSellingModel: { Name: "Monthly" },
          Pricebook2: { Name: "Standard" },
          CurrencyIsoCode: "USD",
        },
      ],
    ],
  ]);

  const { rows, identity } = await readCatalog(
    conn,
    probeOf({ pbes: "LIVE" }),
    emptyFields,
    scope(),
    [],
    { pbes: ["Id", "UnitPrice", "CurrencyIsoCode"] },
    noPace,
  );

  const row = rows["pbes"]![0]!;
  assert.equal(row.key, "PROD-1|Monthly|Standard|USD");
  assert.equal(row["Product2.ProductCode"], "PROD-1");
  assert.equal(row["Pricebook2.Name"], "Standard");
  assert.equal(row["Product2"], undefined, "the nested object itself is not kept");
  assert.equal(row["attributes"], undefined, "REST bookkeeping is not a catalog fact");
  assert.deepEqual(identity.index["01u1"], {
    axis: "pbes",
    object: "PricebookEntry",
    key: "PROD-1|Monthly|Standard|USD",
  });
});

// Including an unconfirmed path fails the whole query; dropping it silently leaves the key
// rendering "" and looking healthy. So it is dropped AND recorded.
test("readCatalog — a path Phase 1 could not confirm is excluded and recorded", async () => {
  const { conn, seen } = fakeConn([[/FROM PricebookEntry/, [{ Id: "01u1" }]]]);
  const fields: FieldsFile = {
    objects: {},
    unresolvedPaths: { pbes: ["Pricebook2.Name — no field \"Name\" on Pricebook2"] },
    uncomparedLookups: {},
  };

  const { identity } = await readCatalog(
    conn,
    probeOf({ pbes: "LIVE" }),
    fields,
    scope(),
    [],
    { pbes: ["Id"] },
    noPace,
  );

  assert.ok(!seen[0]!.includes("Pricebook2.Name"), "the broken path must not enter the SELECT");
  assert.ok(seen[0]!.includes("Product2.ProductCode"), "confirmed paths still do");
  assert.deepEqual(identity.health["pbes"]!.unresolvedPaths, ["Pricebook2.Name"]);
});

// A path the registry DECLARED absent on this release is a known weakening, not a defect. It still stays
// out of the SELECT, but it is no key-health warning — it blocked every freeze on an upgraded org, and
// printed "settle these BEFORE freezing" for a fact that was already settled and measured.
test("readCatalog — a declared-absent key path is kept out of the SELECT and out of the warnings", async () => {
  const { conn, seen } = fakeConn([[/FROM PricebookEntry/, [{ Id: "01u1" }]]]);
  const fields: FieldsFile = {
    objects: {},
    unresolvedPaths: {
      pbes: [
        "Pricebook2.Name — not on release 68.0 by declaration (gone from 68.0) — measured",
        "Product2.ProductCode — no field \"ProductCode\" on Product2",
      ],
    },
    expectedAbsentPaths: { pbes: ["Pricebook2.Name"] },
    uncomparedLookups: {},
  };
  const { identity } = await readCatalog(conn, probeOf({ pbes: "LIVE" }), fields, scope(), [], { pbes: ["Id"] }, noPace);
  assert.ok(!seen[0]!.includes("Pricebook2.Name") && !seen[0]!.includes("Product2.ProductCode"), "neither enters the SELECT");
  assert.deepEqual(identity.health["pbes"]!.unresolvedPaths, ["Product2.ProductCode"], "the broken one is a defect");
  assert.deepEqual(identity.health["pbes"]!.expectedAbsentPaths, ["Pricebook2.Name"], "the declared one is recorded apart");
  const pathWarnings = keyHealthWarnings(identity).filter((w) => /key path/.test(w));
  assert.deepEqual(pathWarnings, ["pbes: 1 key path(s) this org does not confirm"], "only the broken path warns");
});

// An auto-numbered key is an Id wearing a natural name: measured, an axis keyed on an auto-numbered `Name`
// would read entirely deleted-and-re-added after a re-seed. Flagged once the axis has rows to identify.
test("readCatalog — a key on an auto-numbered field is a key-health warning, once the axis has rows", async () => {
  const axis = axisById.get("categoryQualifications")!;
  const object = axis.object;
  const fields: FieldsFile = {
    objects: { [object]: { std: ["Id", "Name"], custom: [], autoNumber: ["Name"] } },
    unresolvedPaths: {},
    uncomparedLookups: {},
  };
  const live = await readCatalog(
    fakeConn([[new RegExp(`FROM ${object}`), [{ Id: "0x1", Name: "Q-1" }]]]).conn,
    probeOf({ categoryQualifications: "LIVE" }), fields, scope(), [], { categoryQualifications: ["Id", "Name"] }, noPace,
  );
  assert.deepEqual(live.identity.health["categoryQualifications"]!.autoNumberKeys, ["Name"]);
  assert.ok(keyHealthWarnings(live.identity).some((w) => /rests on Name, which the org auto-numbers/.test(w)));

  const empty = await readCatalog(fakeConn([]).conn, probeOf({ categoryQualifications: "EMPTY" }), fields, scope(), [], {}, noPace);
  assert.equal(empty.identity.health["categoryQualifications"]!.autoNumberKeys, undefined, "no rows, no identity baked in");
});

// A failed read writing [] would compare clean against a populated baseline: every row MISSING,
// cause invisible. The axis gets NO entry, and the reason is named.
// REST answers a null lookup with the bare relationship set to null and a populated one with a
// nested object. Left alone, rows of the same axis get different field names depending on which
// lookups happen to be filled, and one fact ends up wearing two names in findings.
test("readCatalog — a null lookup still yields its dot-path field, not the bare name", async () => {
  const { conn } = fakeConn([
    [
      /FROM PricebookEntryDerivedPrice/,
      [
        {
          Id: "0Pd1",
          Pricebook: { Name: "Standard" },
          Product: { ProductCode: "TEST-1" },
          ProductSellingModel: null,
          ContributingProduct: null,
        },
      ],
    ],
  ]);

  const { rows } = await readCatalog(
    conn,
    probeOf({ derivedPrices: "LIVE" }),
    emptyFields,
    scope(),
    [],
    { derivedPrices: ["Id"] },
    noPace,
  );

  const row = rows["derivedPrices"]![0]!;
  assert.equal(row["ProductSellingModel.Name"], null, "present and null, on every row");
  assert.equal(row["ContributingProduct.ProductCode"], null);
  assert.equal("ProductSellingModel" in row, false, "the bare relationship name is dropped");
  assert.equal("ContributingProduct" in row, false);
  assert.equal(row["Product.ProductCode"], "TEST-1", "a populated lookup is unaffected");
  assert.equal(row.key, "Standard|TEST-1||");
});

test("readCatalog — a failed axis becomes a named gap, never an empty array", async () => {
  const { conn } = fakeConn([
    [/FROM Product2/, new Error("MALFORMED_QUERY: something is off")],
    [/FROM ProductCatalog/, [{ Id: "0ZG1", Code: "CAT" }]],
  ]);

  const { rows, gaps } = await readCatalog(
    conn,
    probeOf({ products: "LIVE", catalogs: "LIVE" }),
    emptyFields,
    scope(),
    [],
    { products: ["Id"], catalogs: ["Id", "Code"] },
    noPace,
  );

  assert.equal("products" in rows, false, "no entry at all — [] would assert we looked");
  assert.match(gaps["products"]!, /MALFORMED_QUERY/);
  assert.equal(rows["catalogs"]!.length, 1, "one axis failing must not stop the others");
});

test("readCatalog — EMPTY is read-and-empty; ABSENT and UNKNOWN get no entry", async () => {
  const { conn } = fakeConn([]);
  const { rows, identity } = await readCatalog(
    conn,
    probeOf({ catalogs: "EMPTY", adjustmentMatrices: "ABSENT", products: "UNKNOWN" }),
    emptyFields,
    scope(),
    [],
    {},
    noPace,
  );

  assert.deepEqual(rows["catalogs"], [], "EMPTY is a captured fact: we looked, there was nothing");
  assert.equal("adjustmentMatrices" in rows, false);
  assert.equal("products" in rows, false);
  assert.equal(identity.health["catalogs"]!.rows, 0);
});

test("readCatalog — the product filter appears only when the scope narrows something", async () => {
  const covering = fakeConn([[/FROM PricebookEntry/, []]]);
  await readCatalog(covering.conn, probeOf({ pbes: "LIVE" }), emptyFields, scope(), ["A"], { pbes: ["Id"] }, noPace);
  assert.ok(!covering.seen[0]!.includes("WHERE"), "a filter excluding nothing is only SOQL length");

  const narrowed = fakeConn([[/FROM PricebookEntry/, []]]);
  await readCatalog(
    narrowed.conn,
    probeOf({ pbes: "LIVE" }),
    emptyFields,
    scope({ coversAllProducts: false }),
    ["01tA", "01tB"],
    { pbes: ["Id"] },
    noPace,
  );
  // By the record, never the code: a code is shared by twins, an Id is not.
  assert.match(narrowed.seen[0]!, /WHERE Product2\.Id IN \('01tA','01tB'\)/);
  assert.doesNotMatch(narrowed.seen[0]!, /ProductCode IN/);
});

test("readCatalog — a filtered read counts its rows under the same filter, chunk by chunk", async () => {
  const seen: string[] = [];
  const conn = {
    async query(soql: string) {
      seen.push(soql);
      if (/SELECT COUNT\(\)/.test(soql)) return { records: [], totalSize: 3, truncated: false };
      return { records: [{ Id: "p1", Product2: { ProductCode: "A" } }], totalSize: 1, truncated: false };
    },
  } as unknown as OrgConnection;
  const { scopedCounts, rows } = await readCatalog(
    conn,
    probeOf({ pbes: "LIVE", catalogs: "LIVE" }),
    emptyFields,
    scope({ coversAllProducts: false }),
    ["01tA"],
    { pbes: ["Id"], catalogs: ["Id"] },
    noPace,
  );
  assert.deepEqual(scopedCounts, { pbes: 3 }, "only the filtered axis is counted; the whole one is the probe's");
  assert.equal(rows["pbes"]!.length, 1);
  assert.ok(seen.includes("SELECT COUNT() FROM PricebookEntry WHERE Product2.Id IN ('01tA')"));
});

test("readCatalog — a scope covering everything counts nothing extra", async () => {
  const { conn, seen } = fakeConn([[/FROM PricebookEntry/, []]]);
  const { scopedCounts } = await readCatalog(conn, probeOf({ pbes: "LIVE" }), emptyFields, scope(), ["A"], { pbes: ["Id"] }, noPace);
  assert.deepEqual(scopedCounts, {});
  assert.equal(seen.filter((q) => q.includes("COUNT()")).length, 0);
});

// A polymorphic lookup whose targets share no natural field is keyed by the TARGET's key, read by another axis.
test("readCatalog — an idRefs lookup is keyed by the key of the row it points at, whatever the read order", async () => {
  const { conn } = fakeConn([
    [
      /FROM PricingRecipeTableMapping/,
      [
        { Id: "m1", PricingRecipe: { DeveloperName: "R" }, PricingComponentType: "ListPrice", LookupTableId: "dt1" },
        { Id: "m2", PricingRecipe: { DeveloperName: "R" }, PricingComponentType: "ListPrice", LookupTableId: "dt2" },
        { Id: "m3", PricingRecipe: { DeveloperName: "R" }, PricingComponentType: "ListPrice", LookupTableId: "gone" },
      ],
    ],
    [/FROM DecisionTable/, [{ Id: "dt1", DeveloperName: "PBE_Table" }, { Id: "dt2", DeveloperName: "Cost_Table" }]],
  ]);
  const { rows, identity } = await readCatalog(
    conn,
    probeOf({ pricingRecipeTableMappings: "LIVE", decisionTables: "LIVE" }),
    emptyFields,
    scope(),
    [],
    { pricingRecipeTableMappings: ["PricingComponentType", "LookupTableId"], decisionTables: ["DeveloperName"] },
    noPace,
  );
  const keys = rows["pricingRecipeTableMappings"]!.map((r) => r.key);
  assert.deepEqual(keys, ["R|ListPrice|PBE_Table", "R|ListPrice|Cost_Table", "R|ListPrice|"]);
  assert.equal(rows["pricingRecipeTableMappings"]![0]!["LookupTableId@decisionTables"], "PBE_Table");
  assert.equal(rows["pricingRecipeTableMappings"]![2]!["LookupTableId@decisionTables"], null, "a target not captured is null");
  assert.equal(identity.health["pricingRecipeTableMappings"]!.collisions, 0, "health is measured on the resolved keys");
  assert.equal(identity.index["m1"]!.key, "R|ListPrice|PBE_Table", "the identity index carries the resolved key");
});

test("readCatalog — a run-fatal error aborts rather than filing every axis as a gap", async () => {
  const { conn } = fakeConn([[/FROM/, new AuthExpiredError("session expired")]]);
  await assert.rejects(
    () =>
      readCatalog(conn, probeOf({ products: "LIVE" }), emptyFields, scope(), [], { products: ["Id"] }, noPace),
    AuthExpiredError,
  );
});

test("readCatalog — key health is measured from the rows actually read", async () => {
  const { conn } = fakeConn([
    [
      /FROM ProductCategory/,
      [
        { Id: "a1", Catalog: { Code: "CAT" }, Code: "VOICE" },
        { Id: "a2", Catalog: { Code: "CAT" }, Code: "VOICE" }, // collision
        { Id: "a3" }, // no natural key at all → Id fallback
      ],
    ],
  ]);
  const { identity } = await readCatalog(
    conn,
    probeOf({ categories: "LIVE" }),
    emptyFields,
    scope(),
    [],
    { categories: ["Id", "Code"] },
    noPace,
  );

  const health = identity.health["categories"]!;
  assert.equal(health.rows, 3);
  assert.equal(health.fallbacks, 1);
  assert.equal(health.collisions, 1);
  assert.deepEqual(health.collidingKeys, ["CAT|VOICE"]);
});

test("keyHealthWarnings — turns measured health into the sentences a reviewer needs", () => {
  const warnings = keyHealthWarnings({
    index: {},
    health: {
      categories: { rows: 22, fallbacks: 1, collisions: 0, collidingKeys: [] },
      pbes: { rows: 900, fallbacks: 0, collisions: 2, collidingKeys: ["X|Y", "P|Q"] },
      products: { rows: 5, fallbacks: 0, collisions: 0, collidingKeys: [], unresolvedPaths: ["BasedOn.Code"] },
    },
  });
  assert.equal(warnings.length, 3);
  assert.match(warnings[0]!, /categories: 1\/22 rows have no natural key/);
  assert.match(warnings[1]!, /pbes: 2 key\(s\) carried by more than one row/);
  assert.match(warnings[2]!, /products: 1 key path\(s\) this org does not confirm/);
});
