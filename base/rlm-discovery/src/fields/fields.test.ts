import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { FieldPolicy, ProbeFile } from "@rlm/contracts";
import type { FieldDescribe, OrgConnection } from "@rlm/infra";
import { axisById, selectPaths } from "@rlm/platform";
import { defaultFieldPolicy, factsOf, readFields, readHiddenFields } from "./index";
import { uncomparedLookups, validateAxisPaths, verifiedPaths } from "./paths";
import { Schema } from "./schema";

const noPace = { paceOptions: { sleeper: async () => {} } };

/** Shorthand for a described field; every flag defaults to the boring case. */
const f = (over: Partial<FieldDescribe> & { name: string }): FieldDescribe => ({
  type: "string",
  custom: false,
  nillable: true,
  unique: false,
  externalId: false,
  relationshipName: null,
  referenceTo: [],
  picklistValues: [],
  ...over,
});

const lookup = (name: string, rel: string, to: string[], nillable = true): FieldDescribe =>
  f({ name, type: "reference", relationshipName: rel, referenceTo: to, nillable });

/**
 * A connection whose describe answers from a fixed map; unknown objects are absent.
 *
 * `apiVersion` is part of it because `readFields` reads the release to judge per-release path windows.
 * A fake that omits a method its subject calls does not test the subject — it tests a different one,
 * and the failure arrives as a TypeError that reads like a defect in the code under test.
 */
function fakeConn(schema: Record<string, FieldDescribe[]>, release = "67.0"): OrgConnection {
  return {
    async describe(object: string) {
      const fields = schema[object];
      if (!fields) throw new Error(`NOT_FOUND: The requested resource ${object} does not exist`);
      return fields;
    },
    async apiVersion() {
      return release;
    },
  } as unknown as OrgConnection;
}

const probeOf = (states: Record<string, "LIVE" | "EMPTY" | "ABSENT" | "UNKNOWN">): ProbeFile => ({
  axes: Object.fromEntries(
    Object.entries(states).map(([axis, state]) => [
      axis,
      { object: axisById.get(axis)!.object, state, rowCount: state === "LIVE" ? 1 : 0 },
    ]),
  ),
  probeOnly: {},
});

// ── Schema ────────────────────────────────────────────────

test("Schema — describes once per object and reports absence as a result", async () => {
  let calls = 0;
  const conn = {
    async describe(object: string) {
      calls++;
      if (object === "Nope") throw new Error("INVALID_TYPE: sObject type 'Nope' is not supported");
      return [f({ name: "Id" })];
    },
  } as unknown as OrgConnection;

  const schema = new Schema(conn, noPace);
  await schema.of("Product2");
  await schema.of("Product2");
  assert.equal(calls, 1, "a cached describe must not be re-asked");
  assert.equal(await schema.of("Nope"), "ABSENT");
  assert.deepEqual(schema.described.sort(), ["Nope", "Product2"]);
});

// Absence is a fact about the org; a transport failure is ours. Filing the second as ABSENT
// turns our own bug into a recorded org fact — the exact mistake the probe scar came from.
test("Schema — a non-absence failure throws instead of becoming ABSENT", async () => {
  const conn = {
    async describe() {
      throw new Error("ECONNRESET: socket hang up");
    },
  } as unknown as OrgConnection;
  await assert.rejects(() => new Schema(conn, noPace).of("Product2"), /ECONNRESET/);
});

// ── Path validation ───────────────────────────────────────

test("validateAxisPaths — a real relationship resolves; a plausible-looking one does not", async () => {
  const conn = fakeConn({
    PricebookEntry: [
      lookup("Product2Id", "Product2", ["Product2"], false),
      lookup("Pricebook2Id", "Pricebook2", ["Pricebook2"], false),
      lookup("ProductSellingModelId", "ProductSellingModel", ["ProductSellingModel"]),
      f({ name: "CurrencyIsoCode", nillable: false }),
      f({ name: "UnitPrice", type: "currency" }),
    ],
    Product2: [f({ name: "ProductCode" })],
    Pricebook2: [f({ name: "Name", nillable: false })],
    ProductSellingModel: [f({ name: "Name", nillable: false })],
  });
  const schema = new Schema(conn, noPace);
  assert.deepEqual(await validateAxisPaths(schema, axisById.get("pbes")!), []);

  // The same axis against an org whose Product2 has no ProductCode: the key would render ""
  // for that component and still look like a key. This is the failure that must be reported.
  const thin = fakeConn({
    PricebookEntry: [
      lookup("Product2Id", "Product2", ["Product2"], false),
      lookup("Pricebook2Id", "Pricebook2", ["Pricebook2"], false),
      lookup("ProductSellingModelId", "ProductSellingModel", ["ProductSellingModel"]),
      f({ name: "CurrencyIsoCode" }),
    ],
    Product2: [f({ name: "Id" })],
    Pricebook2: [f({ name: "Name" })],
    ProductSellingModel: [f({ name: "Name" })],
  });
  const found = await validateAxisPaths(new Schema(thin, noPace), axisById.get("pbes")!);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.path, "Product2.ProductCode");
  assert.match(found[0]!.reason, /no field "ProductCode" on Product2/);
});

test("validateAxisPaths — names the relationships that DO exist, so the fix is obvious", async () => {
  const conn = fakeConn({
    ProductCategory: [lookup("CatalogId", "ProductCatalog", ["ProductCatalog"], false), f({ name: "Code" })],
    ProductCatalog: [f({ name: "Code" })],
  });
  const found = await validateAxisPaths(new Schema(conn, noPace), axisById.get("categories")!);
  const catalog = found.find((p) => p.path === "Catalog.Code");
  assert.ok(catalog, "the registry says Catalog, this org says ProductCatalog");
  assert.match(catalog!.reason, /available: ProductCatalog/);
});

// Polymorphic traversal is legal only for a field present on every target — so a leaf missing
// on one of them is a broken path even though it resolves on the other.
test("validateAxisPaths — polymorphic hop requires the leaf on EVERY target", async () => {
  const conn = fakeConn({
    AttrPicklistExcludedValue: [
      lookup("AttributeId", "Attribute", ["ProductAttributeDefinition", "ProductClassificationAttr"], false),
      lookup("AttributePicklistValueId", "AttributePicklistValue", ["AttributePicklistValue"], false),
    ],
    ProductAttributeDefinition: [f({ name: "Name" })],
    ProductClassificationAttr: [f({ name: "Id" })], // no Name here
    AttributePicklistValue: [f({ name: "Code" })],
  });
  const found = await validateAxisPaths(
    new Schema(conn, noPace),
    axisById.get("picklistExcludedValues")!,
  );
  assert.equal(found.length, 1);
  assert.match(found[0]!.reason, /polymorphic/);
  assert.match(found[0]!.reason, /missing on ProductClassificationAttr/);
});

test("validateAxisPaths — an ABSENT object yields no path problems; absence is the probe's finding", async () => {
  const schema = new Schema(fakeConn({}), noPace);
  assert.deepEqual(await validateAxisPaths(schema, axisById.get("pbes")!), []);
});

test("verifiedPaths — an idRefs key field is not a path; the lookup it resolves is checked instead", () => {
  const axis = axisById.get("pricingRecipeTableMappings")!;
  const paths = verifiedPaths(axis);
  assert.ok(paths.includes("LookupTableId"));
  assert.ok(!paths.some((p) => p.includes("@")));
});

test("verifiedPaths — the effective window is checked too, and only where one is declared", () => {
  // The window is not in `selectPaths` (discovery does not select it as a key component) but it IS a
  // field name that can be misspelled, so the gate must resolve it. Both halves asserted: an axis WITH
  // a window gains exactly its two fields, an axis WITHOUT one gains nothing — the second is the
  // control that keeps the first from passing on a function that appends unconditionally.
  const entries = axisById.get("costBookEntries")!;
  const gained = verifiedPaths(entries).filter((p) => !selectPaths(entries).includes(p));
  assert.deepEqual(gained, ["EffectiveFrom", "EffectiveTo"]);

  const products = axisById.get("products")!;
  assert.equal(products.effectiveWindow, undefined, "control: this axis has no window");
  assert.deepEqual(verifiedPaths(products), selectPaths(products));
});

test("validateAxisPaths — a MISSPELLED effective window is reported, not silently inert", async () => {
  // The failure this closes: a window naming a field this object does not have reads `undefined`, so
  // the comparator's time rule never fires and a row that LAPSED is reported as an edit nobody made.
  // The platform makes it easy — two spellings in force at once on neighbouring objects.
  const good = fakeConn({
    CostBookEntry: [
      lookup("CostBookId", "CostBook", ["CostBook"], false),
      lookup("ProductId", "Product", ["Product2"], false),
      f({ name: "EffectiveFrom", type: "datetime", nillable: false }),
      f({ name: "EffectiveTo", type: "datetime" }),
    ],
    CostBook: [f({ name: "Name", nillable: false })],
    Product2: [f({ name: "ProductCode" })],
  });
  const entries = axisById.get("costBookEntries")!;
  assert.deepEqual(await validateAxisPaths(new Schema(good, noPace), entries), []);

  // The same org with the OTHER spelling — which is what a copied declaration produces.
  const wrong = fakeConn({
    CostBookEntry: [
      lookup("CostBookId", "CostBook", ["CostBook"], false),
      lookup("ProductId", "Product", ["Product2"], false),
      f({ name: "EffectiveFromDate", type: "datetime", nillable: false }),
      f({ name: "EffectiveToDate", type: "datetime" }),
    ],
    CostBook: [f({ name: "Name", nillable: false })],
    Product2: [f({ name: "ProductCode" })],
  });
  const found = await validateAxisPaths(new Schema(wrong, noPace), entries);
  assert.equal(found.length, 2, "both halves of the window are reported, not just the first");
  assert.deepEqual(
    found.map((p) => p.path).sort(),
    ["EffectiveFrom", "EffectiveTo"],
    "and each is named, so the fix is a rename rather than a hunt",
  );
});

test("uncomparedLookups — a required lookup nothing compares is reported; optional ones are not", async () => {
  const conn = fakeConn({
    ProductCatalog: [
      f({ name: "Code" }),
      lookup("SomeRequiredRefId", "SomeRequiredRef", ["Widget"], false), // required, undeclared
      lookup("SomeOptionalRefId", "SomeOptionalRef", ["Widget"], true), // optional → not reported
      lookup("OwnerId", "Owner", ["User"], false), // system → never reported
    ],
  });
  const gaps = await uncomparedLookups(new Schema(conn, noPace), axisById.get("catalogs")!);
  assert.deepEqual(gaps, [{ field: "SomeRequiredRefId", points: "Widget" }]);
});

// ── FieldPolicy + readFields ──────────────────────────────

test("defaultFieldPolicy — classifies by TYPE, so it holds on any org", () => {
  assert.equal(defaultFieldPolicy.classify("X", { name: "Body", type: "base64", custom: false }), "ignore");
  assert.equal(
    defaultFieldPolicy.classify("X", { name: "Secret__c", type: "encryptedstring", custom: true }),
    "ignore",
  );
  assert.equal(defaultFieldPolicy.classify("X", { name: "Loc", type: "location", custom: false }), "ignore");
  assert.equal(
    defaultFieldPolicy.classify("X", { name: "AnythingElse__c", type: "picklist", custom: true }),
    "compare",
  );
});

test("readFields — std/custom split, and every exclusion says WHY", async () => {
  const conn = fakeConn({
    ProductCatalog: [
      f({ name: "Code" }),
      f({ name: "Name" }),
      f({ name: "UUID__c", custom: true }),
      f({ name: "Attachment", type: "base64" }),
    ],
  });
  const { file, selectFields } = await readFields(conn, probeOf({ catalogs: "LIVE" }), noPace);

  const entry = file.objects["ProductCatalog"]!;
  assert.deepEqual(entry.std, ["Code", "Name"]);
  assert.deepEqual(entry.custom, ["UUID__c"]);
  assert.match(entry.excluded!["Attachment"]!, /blob/);
  assert.deepEqual(selectFields["catalogs"], ["Code", "Name", "UUID__c"]);
});

// A capture must distinguish "the data changed" from "we collected differently". An engagement
// narrowing the field set has to leave that visible, not silently shrink the capture.
test("readFields — an engagement FieldPolicy narrows the capture, and the record shows it", async () => {
  const onlyCode: FieldPolicy = { classify: (_o, fld) => (fld.name === "Code" ? "compare" : "ignore") };
  const conn = fakeConn({ ProductCatalog: [f({ name: "Code" }), f({ name: "Name" })] });
  const { file, selectFields } = await readFields(conn, probeOf({ catalogs: "LIVE" }), {
    ...noPace,
    fieldPolicy: onlyCode,
  });

  assert.deepEqual(selectFields["catalogs"], ["Code"]);
  assert.match(file.objects["ProductCatalog"]!.excluded!["Name"]!, /FieldPolicy/);
});

// ABSENT and UNKNOWN axes are the probe's answer already. Describing them spends calls to learn
// nothing, and an UNKNOWN axis cannot be trusted either way.
test("readFields — describes only axes the probe placed, skipping ABSENT and UNKNOWN", async () => {
  const conn = fakeConn({
    ProductCatalog: [f({ name: "Code" })],
    ProductCategory: [f({ name: "Code" })],
    PriceAdjustmentMatrix: [f({ name: "Name" })],
  });
  const { schema } = await readFields(
    conn,
    probeOf({ catalogs: "LIVE", categories: "EMPTY", adjustmentMatrices: "ABSENT", products: "UNKNOWN" }),
    noPace,
  );
  assert.ok(schema.described.includes("ProductCatalog"));
  assert.ok(schema.described.includes("ProductCategory"), "EMPTY is still described — it has fields");
  assert.ok(!schema.described.includes("PriceAdjustmentMatrix"));
  assert.ok(!schema.described.includes("Product2"), "UNKNOWN is not re-litigated here");
});

test("readFields — unresolved paths and uncompared lookups land in the capture", async () => {
  const conn = fakeConn({
    ProductCategory: [
      lookup("CatalogId", "ProductCatalog", ["ProductCatalog"], false), // registry expects `Catalog`
      f({ name: "Code" }),
    ],
    ProductCatalog: [f({ name: "Code" })],
  });
  const { file } = await readFields(conn, probeOf({ categories: "EMPTY" }), noPace);

  assert.ok(file.unresolvedPaths["categories"]!.some((p) => p.startsWith("Catalog.Code")));
  assert.ok(file.uncomparedLookups["categories"]!.some((l) => l.startsWith("CatalogId")));
});

// ── A path the registry declares absent on this release ───
//
// Measured on one org at two API versions: three lookups on the usage/rating objects exist at 67.0 and
// are gone at 68.0. The registry declares the window; these pin what the checker does with it, in all
// three directions — expected, still-a-defect, and a declaration that has gone stale.

/** An org whose RatingFrequencyPolicy carries the two lookups, or not, as `withLookups` says. */
const ratingConn = (withLookups: boolean) =>
  fakeConn({
    RatingFrequencyPolicy: [
      f({ name: "Name", nillable: false }),
      f({ name: "RatingPeriod" }),
      ...(withLookups
        ? [
            lookup("UsageResourceId", "UsageResource", ["UsageResource"]),
            lookup("ProductId", "Product", ["Product2"]),
          ]
        : []),
    ],
    UsageResource: [f({ name: "Code" })],
    Product2: [f({ name: "ProductCode" })],
  });

test("validateAxisPaths — a path absent where it is DECLARED absent is expected, not broken", async () => {
  const schema = new Schema(ratingConn(false), noPace);
  const out = await validateAxisPaths(schema, axisById.get("ratingFrequencyPolicies")!, "68.0");

  assert.equal(out.length, 2, "both declared lookups are reported — reported, never hidden");
  for (const p of out) {
    assert.equal(p.expected, true, `${p.path} is a known weakening on this release, not a defect`);
    assert.match(p.reason, /not on release 68\.0/);
    assert.match(p.reason, /measured with describe/, "the reason carries the measurement behind the window");
  }
});

test("validateAxisPaths — the SAME absence is a defect on a release the window does not cover", async () => {
  // The half that keeps the mechanism honest: a window excuses exactly the releases it names. At 67.0
  // these lookups were measured present, so their absence is a real broken key.
  const schema = new Schema(ratingConn(false), noPace);
  const out = await validateAxisPaths(schema, axisById.get("ratingFrequencyPolicies")!, "67.0");

  assert.equal(out.length, 2);
  for (const p of out) {
    assert.notEqual(p.expected, true, `${p.path} must still read as BROKEN at 67.0`);
    assert.match(p.reason, /no relationship/);
  }
});

test("validateAxisPaths — a STALE window is reported: declared gone, and describe still returns it", async () => {
  // The direction that would otherwise rot silently. If the platform restores a lookup, the window keeps
  // excusing an absence that is no longer happening — and the next real breakage inherits that excuse.
  const schema = new Schema(ratingConn(true), noPace);
  const out = await validateAxisPaths(schema, axisById.get("ratingFrequencyPolicies")!, "68.0");

  assert.equal(out.length, 2);
  for (const p of out) {
    assert.notEqual(p.expected, true, "a stale window is a problem, never an expected absence");
    assert.match(p.reason, /describe RETURNS it/);
    assert.match(p.reason, /stale/);
  }
});

test("validateAxisPaths — with NO release, a declared window changes nothing", async () => {
  // Offline callers pass no release. The window must not apply by default, or a path could be excused on
  // every org by a declaration nobody checked against a version.
  const schema = new Schema(ratingConn(false), noPace);
  const out = await validateAxisPaths(schema, axisById.get("ratingFrequencyPolicies")!);
  assert.equal(out.length, 2);
  for (const p of out) assert.notEqual(p.expected, true);
});

test("readFields — a connection that cannot report its release still captures, judging no window", async () => {
  // The release is optional by design. A connection that throws for it — synchronously or as a rejection,
  // both reachable — must not take the capture down, and must not silently excuse a path either.
  const schema = {
    Product2: [f({ name: "ProductCode", nillable: false }), f({ name: "Name", nillable: false })],
  };
  for (const thrower of [
    () => {
      throw new Error("no version");
    },
    async () => {
      throw new Error("no version");
    },
  ]) {
    const conn = {
      async describe(object: string) {
        const fields = (schema as Record<string, FieldDescribe[]>)[object];
        if (!fields) throw new Error(`NOT_FOUND: ${object}`);
        return fields;
      },
      apiVersion: thrower,
    } as unknown as OrgConnection;

    const out = await readFields(conn, probeOf({ products: "LIVE" }), noPace);
    assert.ok(out.file.objects["Product2"], "the capture happened anyway");
  }
});

// An auto-number field is captured AND recorded as such — the comparator needs to know it is a re-minted
// number, not a fact, and it can only learn that from the capture.
test("readFields — auto-numbered fields are recorded per object; an object with none records nothing", async () => {
  const conn = fakeConn({
    ProductCatalog: [f({ name: "Code" }), f({ name: "Name", autoNumber: true }), f({ name: "UUID__c", custom: true })],
  });
  const { file, selectFields } = await readFields(conn, probeOf({ catalogs: "LIVE" }), noPace);
  assert.deepEqual(file.objects["ProductCatalog"]!.autoNumber, ["Name"]);
  assert.ok(selectFields["catalogs"]!.includes("Name"), "still captured — kept for a reader, never compared");

  const plain = await readFields(fakeConn({ ProductCatalog: [f({ name: "Code" }), f({ name: "Name" })] }), probeOf({ catalogs: "LIVE" }), noPace);
  assert.equal(plain.file.objects["ProductCatalog"]!.autoNumber, undefined);
});

// `volatile` was decided here and forgotten — captured exactly like `compare`, so its change came out
// CRITICAL downstream. It is recorded per object now, for the comparator to honour.
test("readFields — a FieldPolicy `volatile` field is captured AND recorded as volatile", async () => {
  const conn = fakeConn({ ProductCatalog: [f({ name: "Code" }), f({ name: "Noise__c", custom: true })] });
  const policy = { classify: (_o: string, d: { name: string }) => (d.name === "Noise__c" ? ("volatile" as const) : ("compare" as const)) };
  const { file, selectFields } = await readFields(conn, probeOf({ catalogs: "LIVE" }), { ...noPace, fieldPolicy: policy });
  assert.deepEqual(file.objects["ProductCatalog"]!.volatile, ["Noise__c"]);
  assert.ok(selectFields["catalogs"]!.includes("Noise__c"), "still captured — kept for a reader, never compared");
});

// A roll-up counts child rows the comparison already holds: a category's NumberOfProducts moves by exactly
// the number of category-product rows added beside it — one change reported twice. Formula fields stay
// compared: their definition is the org's configuration.
test("readFields — a roll-up (calculated, no formula) is captured as volatile; a formula is still compared", async () => {
  const conn = fakeConn({
    ProductCatalog: [
      f({ name: "Code" }),
      f({ name: "NumberOfCategories", rollup: true }),
      f({ name: "Margin__c", custom: true }),
    ],
  });
  const { file, selectFields } = await readFields(conn, probeOf({ catalogs: "LIVE" }), noPace);
  assert.deepEqual(file.objects["ProductCatalog"]!.volatile, ["NumberOfCategories"]);
  assert.ok(selectFields["catalogs"]!.includes("NumberOfCategories"), "captured, read beside its rows");
});

// ── Facts about fields, and the fields the running user cannot see ──

test("factsOf — label, active picklist with labels, help, target, required and editable from one describe", () => {
  const facts = factsOf(
    f({
      name: "Status",
      type: "picklist",
      nillable: false,
      label: "Status",
      inlineHelpText: "Where the row is in its life",
      picklistEntries: [{ value: "Active", label: "Active" }, { value: "Draft", label: "Draft (hidden)" }],
      createable: true,
      updateable: true,
      defaultedOnCreate: false,
    }),
  );
  assert.deepEqual(facts, {
    label: "Status",
    type: "picklist",
    picklist: [{ value: "Active", label: "Active" }, { value: "Draft", label: "Draft (hidden)" }],
    help: "Where the row is in its life",
    required: true,
    updateable: true,
  });
  // A defaulted checkbox is not nillable and still not something a user must fill.
  assert.equal(factsOf(f({ name: "IsActive", type: "boolean", nillable: false, createable: true, defaultedOnCreate: true })).required, undefined);
  assert.deepEqual(factsOf(lookup("CatalogId", "Catalog", ["ProductCatalog"])).references, ["ProductCatalog"]);
  // A describe without the optional facts (an older caller) still yields a label.
  assert.equal(factsOf(f({ name: "Code" })).label, "Code");
});

test("readFields — every described field carries its facts, the excluded ones too", async () => {
  const conn = fakeConn({ ProductCatalog: [f({ name: "Code", label: "Code" }), f({ name: "Blob", type: "base64", label: "Blob" })] });
  const { file } = await readFields(conn, probeOf({ catalogs: "LIVE" }), noPace);
  const facts = file.objects["ProductCatalog"]!.facts!;
  assert.deepEqual(Object.keys(facts), ["Blob", "Code"]);
  assert.equal(file.objects["ProductCatalog"]!.hidden, undefined, "not asked unless the caller asks");
});

test("readFields — describeAlso records an object's fields and facts without making it an axis", async () => {
  const conn = fakeConn({ ProductCatalog: [f({ name: "Code" })], Quote: [f({ name: "Status", label: "Status" })] });
  const { file, selectFields } = await readFields(conn, probeOf({ catalogs: "LIVE" }), { ...noPace, describeAlso: ["Quote", "NotInThisOrg"] });
  assert.deepEqual(file.objects["Quote"]!.std, ["Status"]);
  assert.equal(file.objects["Quote"]!.facts!["Status"]!.label, "Status");
  assert.equal(file.objects["NotInThisOrg"], undefined, "an object the org lacks is skipped");
  assert.deepEqual(Object.keys(selectFields), ["catalogs"], "nothing reads its rows");
});

test("readHiddenFields — metadata minus describe, without the field nobody is ever offered", async () => {
  const conn = {
    async query(soql: string) {
      assert.match(soql, /FROM FieldDefinition WHERE EntityDefinition\.QualifiedApiName IN \('A','B'\)/);
      const row = (o: string, n: string) => ({ EntityDefinition: { QualifiedApiName: o }, QualifiedApiName: n });
      return { records: [row("A", "Id"), row("A", "Secret__c"), row("A", "UserRecordAccessId"), row("B", "Id")], totalSize: 4, truncated: false };
    },
  } as unknown as OrgConnection;
  const out = await readHiddenFields(conn, { A: new Set(["Id"]), B: new Set(["Id"]) }, noPace);
  assert.deepEqual(out, { A: { hidden: ["Secret__c"] }, B: {} });
});

test("readHiddenFields — a refused query is UNKNOWN for that object, never 'nothing hidden'", async () => {
  const conn = {
    async query(soql: string) {
      if (soql.includes("'Bad'")) throw new Error("INVALID_FIELD: entity not supported");
      return { records: [{ EntityDefinition: { QualifiedApiName: "Good" }, QualifiedApiName: "Id" }], totalSize: 1, truncated: false };
    },
  } as unknown as OrgConnection;
  const out = await readHiddenFields(conn, { Bad: new Set(["Id"]), Good: new Set(["Id"]) }, noPace);
  assert.deepEqual(out["Good"], {});
  assert.match(out["Bad"]!.hiddenUnknown!, /entity not supported/);
});
