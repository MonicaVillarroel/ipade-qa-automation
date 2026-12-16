import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CatalogBaseline } from "@rlm/contracts";
import type { LoadedCapture } from "@rlm/discovery";
import { collectionDrift, keyHealthNotes, referenceFromBaseline, runCompare } from "./compare";

const baseline = (over: Partial<CatalogBaseline> = {}): CatalogBaseline => ({
  version: 1,
  label: "raw-catalog",
  org: "demo",
  release: "67.0",
  fromCapture: "20260728-120000-aaaaaa",
  frozenAt: "2026-07-28T12:00:00.000Z",
  frozenBy: "tester",
  epsilon: 0.005,
  axes: { products: "LIVE", catalogs: "LIVE" },
  fieldMap: { Product2: { std: ["ProductCode", "Name"], custom: [] } },
  context: { pricebookIds: [], sellingModelIds: [], currencies: [] },
  scope: { strategy: "all", productCount: 2, pbeCount: 0, truncated: false, coversAllProducts: true },
  fingerprint: { pbeCount: 0, maxLastModified: null, unitPriceSum: null },
  rows: {
    products: [
      { key: "A", ProductCode: "A", Name: "Alpha" },
      { key: "B", ProductCode: "B", Name: "Beta" },
    ],
    catalogs: [{ key: "CAT", Code: "CAT" }],
  },
  ...over,
});

const capture = (over: Partial<LoadedCapture> = {}): LoadedCapture =>
  ({
    captureId: "20260728-130000-bbbbbb",
    dir: "/tmp/x",
    meta: {
      schemaVersion: 1,
      captureId: "20260728-130000-bbbbbb",
      capturedAt: "2026-07-28T13:00:00.000Z",
      org: "demo",
      release: "67.0",
      toolVersion: "0.1.0",
      integrity: [],
    },
    probe: { axes: {}, probeOnly: {} },
    states: { products: "LIVE", catalogs: "LIVE" },
    fields: {
      objects: { Product2: { std: ["ProductCode", "Name"], custom: [] } },
      unresolvedPaths: {},
      uncomparedLookups: {},
    },
    scope: { strategy: "all", productCount: 2, pbeCount: 0, truncated: false, coversAllProducts: true },
    catalog: {
      products: [
        { key: "A", ProductCode: "A", Name: "Alpha" },
        { key: "B", ProductCode: "B", Name: "Beta" },
      ],
      catalogs: [{ key: "CAT", Code: "CAT" }],
    },
    gaps: {},
    identity: { index: {}, health: {} },
    ...over,
  }) as LoadedCapture;

test("runCompare — identical sides produce PASS and no findings", () => {
  const result = runCompare({ reference: { kind: "baseline", baseline: baseline() }, capture: capture() });
  assert.equal(result.verdict.verdict, "PASS");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.drift, []);
});

test("runCompare — a changed row is found, and money uses the axis's own tolerance", () => {
  const result = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: capture({
      catalog: {
        products: [
          { key: "A", ProductCode: "A", Name: "Alpha renamed" },
          { key: "B", ProductCode: "B", Name: "Beta" },
        ],
        catalogs: [{ key: "CAT", Code: "CAT" }],
      },
    }),
  });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]!.status, "FIELD_MOVED");
  assert.equal(result.findings[0]!.field, "Name");
});

// Drift is NOT a finding. A reader who takes coverage differences for content differences draws
// the opposite conclusion from the right data.
test("collectionDrift — scope strategy, size, coverage and release are reported separately", () => {
  const drift = collectionDrift(
    referenceFromBaseline(baseline()),
    capture({
      scope: { strategy: "sample", productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: false },
      meta: { ...capture().meta, release: "68.0" },
    }),
  );
  assert.ok(drift.some((d) => /scope strategy/.test(d)));
  assert.ok(drift.some((d) => /scope size: 2 → 1/.test(d)));
  assert.ok(drift.some((d) => /covers every product/.test(d)));
  assert.ok(drift.some((d) => /api release: baseline "raw-catalog" 67\.0 → this capture 68\.0/.test(d)));
});

// A field captured on one side only cannot produce an honest FIELD_MOVED — the comparator would
// read "we did not collect it" as "it changed to null".
test("collectionDrift — a field dropped from or added to the capture is named", () => {
  const dropped = collectionDrift(
    referenceFromBaseline(baseline()),
    capture({
      fields: {
        objects: { Product2: { std: ["ProductCode"], custom: [] } },
        unresolvedPaths: {},
        uncomparedLookups: {},
      },
    }),
  );
  assert.ok(dropped.some((d) => /Product2: 1 field\(s\) no longer captured — Name/.test(d)));

  const added = collectionDrift(
    referenceFromBaseline(baseline()),
    capture({
      fields: {
        objects: { Product2: { std: ["ProductCode", "Name"], custom: ["UUID__c"] } },
        unresolvedPaths: {},
        uncomparedLookups: {},
      },
    }),
  );
  assert.ok(added.some((d) => /Product2: 1 new field\(s\) captured — UUID__c/.test(d)));
});

test("collectionDrift — an object the baseline captured and this capture did not", () => {
  const drift = collectionDrift(
    referenceFromBaseline(baseline()),
    capture({ fields: { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} } }),
  );
  assert.ok(drift.some((d) => /"Product2" was captured for baseline "raw-catalog" and is not/.test(d)));
});

// An axis that failed to read produces MISSING for every baseline row. Passing the gaps through
// is what lets a reader tell that from a deleted catalog.
// This test used to PIN the defect: a failed read became two CRITICAL MISSING and a REGRESSION, with the
// axis listed as compared. A read that failed measured nothing — the axis is skipped with the read's reason.
test("runCompare — an axis whose READ failed is UNREAD: skipped with the reason, never MISSING", () => {
  const result = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: capture({ catalog: { catalogs: [{ key: "CAT", Code: "CAT" }] }, gaps: { products: "MALFORMED_QUERY" } }),
  });
  assert.equal(result.gaps["products"], "MALFORMED_QUERY", "the gap still travels with the result");
  assert.equal(result.findings.filter((f) => f.status === "MISSING").length, 0);
  assert.deepEqual(result.coverage.compared, ["catalogs"]);
  assert.match(result.coverage.skipped["products"]!, /did not read it \(MALFORMED_QUERY\)/);
  assert.notEqual(result.verdict.verdict, "REGRESSION");
});

test("runCompare — a TRUNCATED read is compared, but a row absent from the cut side is not MISSING", () => {
  const result = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: capture({
      catalog: { products: [{ key: "A", ProductCode: "A", Name: "Alpha" }], catalogs: [{ key: "CAT", Code: "CAT" }] },
      gaps: { products: "truncated at maxRowsPerAxis" },
    }),
  });
  assert.ok(result.coverage.compared.includes("products"), "the rows both sides have are compared");
  assert.equal(result.findings.filter((f) => f.status === "MISSING").length, 0, "B is beyond the cap, not gone");
  assert.match(result.coverage.partial?.["products"] ?? "", /truncated/);
});

// A product scope cut short read some products and not the rest; the ones past the cut were reported
// CRITICAL MISSING and the verdict was REGRESSION.
test("runCompare — a TRUNCATED product scope makes its side partial: a product past the cut is not MISSING", () => {
  const result = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: capture({
      scope: { strategy: "all", productCount: 1, pbeCount: 0, truncated: true, coversAllProducts: false },
      catalog: { products: [{ key: "A", ProductCode: "A", Name: "Alpha" }], catalogs: [{ key: "CAT", Code: "CAT" }] },
    }),
  });
  assert.equal(result.findings.filter((f) => f.status === "MISSING").length, 0);
  assert.match(result.coverage.partial?.["products"] ?? "", /product scope was truncated/);
  assert.notEqual(result.verdict.verdict, "REGRESSION");
});

// A forced freeze over a partial capture wrote the gap as a sentence only; compared later, every row the
// capture never saw read as NEW.
test("runCompare — a baseline frozen over a partial read keeps it as data: a row it never saw is not NEW", () => {
  const partial = baseline({
    rows: { products: [{ key: "A", ProductCode: "A", Name: "Alpha" }], catalogs: [{ key: "CAT", Code: "CAT" }] },
    gaps: { products: "truncated at maxRowsPerAxis=1" },
  });
  const result = runCompare({ reference: { kind: "baseline", baseline: partial }, capture: capture() });
  assert.equal(result.findings.filter((f) => f.status === "NEW").length, 0);
  assert.match(result.coverage.partial?.["products"] ?? "", /truncated/);
});

// An entry's Name and ProductCode are its product's, copied by the platform: every product rename came back
// as further PricebookEntry.Name findings, more than doubling the count. Declared as the axis's mirrors and never compared.
test("runCompare — a field the platform MIRRORS from another axis is not compared twice", () => {
  const pbe = (name: string, price: number) => [{ key: "A|Monthly|Standard|USD", Name: name, ProductCode: "A", UnitPrice: price }];
  const result = runCompare({
    reference: { kind: "baseline", baseline: baseline({ axes: { pbes: "LIVE" }, rows: { pbes: pbe("Alpha", 10) } }) },
    capture: capture({ states: { pbes: "LIVE" }, catalog: { pbes: pbe("Alpha, renamed", 10) } }),
  });
  assert.deepEqual(result.findings, [], "the rename is the product axis's finding, not the entry's");
  const moved = runCompare({
    reference: { kind: "baseline", baseline: baseline({ axes: { pbes: "LIVE" }, rows: { pbes: pbe("Alpha", 10) } }) },
    capture: capture({ states: { pbes: "LIVE" }, catalog: { pbes: pbe("Alpha", 12) } }),
  });
  assert.ok(moved.findings.some((f) => f.field === "UnitPrice"), "the entry's own facts are still compared");
});

test("runCompare — a baseline frozen over a failed read (state LIVE, no rows) is UNREAD on its side, structurally", () => {
  const old = baseline({ rows: { catalogs: [{ key: "CAT", Code: "CAT" }] } }); // products LIVE, no rows entry
  const result = runCompare({ reference: { kind: "baseline", baseline: old }, capture: capture() });
  assert.equal(result.findings.filter((f) => f.status === "NEW").length, 0, "the current rows are not NEW against a read that never happened");
  assert.match(result.coverage.skipped["products"]!, /never read it/);
});

// Zero comparable coverage used to be PASS here, in report.json and in the exit code, while the HTML
// printed NOT A PASS from its own reading of the coverage. One verdict, one owner.
test("runCompare — nothing comparable is the verdict NOT_COMPARABLE, not a PASS", () => {
  const nothing = runCompare({
    reference: { kind: "baseline", baseline: baseline({ axes: { products: "ABSENT", catalogs: "ABSENT" }, rows: {} }) },
    capture: capture({ states: { products: "UNKNOWN", catalogs: "ABSENT" }, catalog: {} }),
  });
  assert.equal(nothing.verdict.verdict, "NOT_COMPARABLE");
  assert.deepEqual(nothing.coverage.compared, []);

  const oneSided = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: capture({ states: { products: "UNKNOWN", catalogs: "UNKNOWN" }, catalog: {} }),
  });
  assert.equal(oneSided.verdict.verdict, "NOT_COMPARABLE", "INFO-only findings over zero coverage");
  assert.equal(oneSided.verdict.counts.info, 2, "the two NOT_COMPARABLE rows stay visible");
});

test("runCompare — a waiver suppresses the verdict without hiding the finding", () => {
  const changed = capture({
    catalog: {
      products: [
        { key: "A", ProductCode: "A", Name: "Alpha renamed" },
        { key: "B", ProductCode: "B", Name: "Beta" },
      ],
      catalogs: [{ key: "CAT", Code: "CAT" }],
    },
  });
  const result = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: changed,
    waivers: {
      waivers: [
        { axis: "products", key: "A", field: "Name", reason: "rename approved", owner: "owner", reviewed: "2026-07-28" },
      ],
    },
  });
  assert.equal(result.findings.length, 1, "still reported");
  assert.equal(result.findings[0]!.waived, true);
  assert.equal(result.verdict.verdict, "PASS", "and excluded from the verdict");
});

// An axis state moving is a regression even with no rows on either side — the collection
// configuration travels with the baseline for exactly this.
test("runCompare — LIVE → EMPTY is caught through the axis states", () => {
  const result = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: capture({ states: { products: "LIVE", catalogs: "EMPTY" }, catalog: { products: baseline().rows["products"]!, catalogs: [] } }),
  });
  const stateFinding = result.findings.find((f) => f.status === "STATE_CHANGED");
  assert.ok(stateFinding);
  assert.equal(stateFinding!.baseline, "LIVE");
  assert.equal(stateFinding!.current, "EMPTY");
  assert.equal(result.verdict.verdict, "REGRESSION");
});

// ══════════════════════════════════════════════════════════
// ── Cross-org: the same comparator, a different CLAIM ─────
// ══════════════════════════════════════════════════════════

/** The peer org's side — a capture, not a frozen file. */
const refCapture = (over: Partial<LoadedCapture> = {}): LoadedCapture =>
  capture({
    captureId: "20260730-090000-cccccc",
    meta: { ...capture().meta, captureId: "20260730-090000-cccccc", org: "ref-org" },
    ...over,
  });

// The whole point of the second mode. A critical difference from a PEER org may not be called a
// regression: nothing in the comparison says which of the two orgs is the wrong one.
test("runCompare cross-org — a critical difference is DIFFERS, never REGRESSION", () => {
  const result = runCompare({
    reference: { kind: "org", org: "ref-org", capture: refCapture(), isReference: true },
    org: "under-test",
    capture: capture({
      catalog: {
        products: [
          { key: "A", ProductCode: "A", Name: "Alpha renamed" },
          { key: "B", ProductCode: "B", Name: "Beta" },
        ],
        catalogs: [{ key: "CAT", Code: "CAT" }],
      },
    }),
  });
  assert.equal(result.verdict.verdict, "DIFFERS");
  assert.equal(result.verdict.counts.critical, 1, "same severity — only the word changes");
  assert.equal(result.reference.kind, "reference");
  assert.equal(result.reference.label, "reference org ref-org");
});

test("runCompare cross-org — two orgs that agree produce PASS and no findings", () => {
  const result = runCompare({
    reference: { kind: "org", org: "ref-org", capture: refCapture(), isReference: true },
    org: "under-test",
    capture: capture(),
  });
  assert.equal(result.verdict.verdict, "PASS");
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.drift, [], "an isReference peer with the same scope drifts on nothing");
});

// `isReference` is CONSULTED, not decorative: without it the report may not imply a direction.
test("runCompare cross-org — a peer not declared isReference is said so, and it does not block", () => {
  const result = runCompare({
    reference: { kind: "org", org: "some-sandbox", capture: refCapture() },
    org: "under-test",
    capture: capture(),
  });
  assert.ok(
    result.drift.some((d) => /not declared isReference/.test(d)),
    "the report has to say nothing establishes which side is right",
  );
  assert.equal(result.verdict.verdict, "PASS", "a note, not a refusal");
});

// Comparing an org against itself is the cheapest self-test there is — the same argument the
// baseline path already makes about a baseline frozen FROM the capture under comparison.
test("runCompare cross-org — the same org on both sides is named a self-comparison", () => {
  const result = runCompare({
    reference: { kind: "org", org: "under-test", capture: refCapture() },
    org: "under-test",
    capture: capture(),
  });
  assert.ok(result.drift.some((d) => /self-comparison/.test(d)));
  assert.ok(
    !result.drift.some((d) => /isReference/.test(d)),
    "one note, not two: a self-comparison has no direction to get wrong",
  );
});

// The tolerance must be visible AND attributable. Neither side is frozen here, so the number comes
// from the tool — and a report that shows "± 0.01" without saying that reads as a deliberate choice.
test("runCompare cross-org — the money tolerance states where it came from", () => {
  const dflt = runCompare({
    reference: { kind: "org", org: "ref-org", capture: refCapture(), isReference: true },
    capture: capture(),
  });
  assert.match(dflt.reference.epsilonSource, /tool default/);

  const given = runCompare({
    reference: { kind: "org", org: "ref-org", capture: refCapture(), isReference: true, epsilon: 0.5 },
    capture: capture(),
  });
  assert.equal(given.reference.epsilon, 0.5);
  assert.match(given.reference.epsilonSource, /given for this run/);
});

// report.json embeds this summary. Rows on it would duplicate the whole reference catalog inside
// every report — a baseline is already the file that stores rows.
test("runCompare — the reference summary carries provenance, never rows", () => {
  const result = runCompare({
    reference: { kind: "org", org: "ref-org", capture: refCapture(), isReference: true },
    capture: capture(),
  });
  // A peer org side IS a capture, and now says so rather than being assumed to be one.
  assert.deepEqual(result.reference.provenance, { from: "capture", id: "20260730-090000-cccccc" });
  assert.equal(result.reference.productCount, 2);
  for (const forbidden of ["rows", "states", "fieldMap", "scope"]) {
    assert.ok(!(forbidden in result.reference), `${forbidden} must not travel in the summary`);
  }
});

// ══════════════════════════════════════════════════════════
// ── keyHealth in the report: a collapsed row must not be silent ──
// ══════════════════════════════════════════════════════════
//
// When two rows carry one key the comparator keeps the FIRST and never compares the rest.
// `keyHealth` measured that at capture time and nothing carried it into the comparison, so a
// report could compare 10 of 12 categories and read exactly like one that compared 12.

test("keyHealthNotes — a key collision says how many rows went uncompared, with evidence", () => {
  const notes = keyHealthNotes("this capture", {
    categories: { rows: 12, fallbacks: 0, collisions: 1, collidingKeys: ["RLM-CATALOG-INET|"] },
  });
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /this capture · categories/);
  assert.match(notes[0]!, /1 key\(s\) carried by more than one row of 12/);
  assert.match(notes[0]!, /only the first row of each was compared/);
  assert.match(notes[0]!, /"RLM-CATALOG-INET\|"/, "the key itself is evidence, not a claim");
});

// A fallback is worse across orgs than on one: the key became a record Id, and a record Id cannot
// match anything in another org by construction.
test("keyHealthNotes — a fallback to a record Id is named as unmatchable cross-org", () => {
  const notes = keyHealthNotes("reference org test-org-1", {
    categories: { rows: 12, fallbacks: 2, collisions: 0, collidingKeys: [] },
  });
  assert.match(notes[0]!, /^reference org test-org-1 · categories/);
  assert.match(notes[0]!, /2 row\(s\) had an empty natural key and fell back to a record Id/);
  assert.match(notes[0]!, /cannot match a row in another org/);
});

test("keyHealthNotes — healthy keys and a missing measurement both say nothing", () => {
  assert.deepEqual(
    keyHealthNotes("this capture", {
      products: { rows: 325, fallbacks: 0, collisions: 0, collidingKeys: [] },
    }),
    [],
  );
  assert.deepEqual(keyHealthNotes("baseline \"raw-catalog\"", undefined), []);
});

// Both sides are measured, and a reader has to be able to tell WHICH side lost rows.
test("runCompare — key health is reported per side, in the drift block", () => {
  const unhealthy = { categories: { rows: 12, fallbacks: 0, collisions: 1, collidingKeys: ["X|"] } };
  const result = runCompare({
    reference: {
      kind: "org",
      org: "ref-org",
      isReference: true,
      capture: refCapture({ identity: { index: {}, health: unhealthy } }),
    },
    org: "under-test",
    capture: capture({ identity: { index: {}, health: unhealthy } }),
  });
  assert.equal(result.drift.filter((d) => /categories/.test(d)).length, 2, "one note per side");
  assert.ok(result.drift.some((d) => d.startsWith("this capture · categories")));
  assert.ok(result.drift.some((d) => d.startsWith("reference org ref-org · categories")));
});

// ══ An auto-number field is an ADDRESS: a reload re-mints it with nothing changed ══

test("runCompare — a field the org auto-numbers is not compared (a re-created row is not a changed row)", () => {
  const renamed = {
    products: [
      { key: "A", ProductCode: "A", Name: "Entry 999" },
      { key: "B", ProductCode: "B", Name: "Beta" },
    ],
    catalogs: [{ key: "CAT", Code: "CAT" }],
  };
  // The current capture recorded Product2.Name as auto-numbered (the baseline, older, did not).
  const numbered = runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: capture({
      catalog: renamed,
      fields: {
        objects: { Product2: { std: ["ProductCode", "Name"], custom: [], autoNumber: ["Name"] } },
        unresolvedPaths: {},
        uncomparedLookups: {},
      },
    }),
  });
  assert.equal(numbered.findings.length, 0, "a re-minted number is not a finding");

  // NEGATIVE CONTROL — the same change, with no auto-number recorded, IS a finding.
  const plain = runCompare({ reference: { kind: "baseline", baseline: baseline() }, capture: capture({ catalog: renamed }) });
  assert.equal(plain.findings.length, 1);
  assert.equal(plain.findings[0]!.field, "Name");
});

test("runCompare — a custom field added to the org after the freeze is FIELD_COVERAGE once, not a regression per product", () => {
  const cap = capture();
  const withNew = {
    ...cap,
    fields: { ...cap.fields, objects: { Product2: { std: ["ProductCode", "Name"], custom: ["New_Flag__c"] } } },
    catalog: {
      ...cap.catalog,
      products: (cap.catalog["products"] ?? []).map((r) => ({ ...r, New_Flag__c: false })),
    },
  } as typeof cap;
  const result = runCompare({ reference: { kind: "baseline", baseline: baseline() }, capture: withNew });
  const onField = result.findings.filter((f) => f.field === "New_Flag__c");
  assert.deepEqual(onField.map((f) => f.status), ["FIELD_COVERAGE"]);
  assert.notEqual(result.verdict.verdict, "REGRESSION");
});

test("runCompare — a field the engagement classified volatile moves without a finding (it was CRITICAL)", () => {
  const cap = capture();
  const objects = { Product2: { std: ["ProductCode", "Name"], custom: ["Noise__c"], volatile: ["Noise__c"] } };
  const base = baseline({
    fieldMap: objects,
    rows: { ...baseline().rows, products: (baseline().rows["products"] ?? []).map((r) => ({ ...r, Noise__c: 1 })) },
  });
  const cur = {
    ...cap,
    fields: { ...cap.fields, objects },
    catalog: { ...cap.catalog, products: (cap.catalog["products"] ?? []).map((r) => ({ ...r, Noise__c: 2 })) },
  } as typeof cap;
  const result = runCompare({ reference: { kind: "baseline", baseline: base }, capture: cur });
  assert.equal(result.findings.filter((f) => f.field === "Noise__c").length, 0);
});
