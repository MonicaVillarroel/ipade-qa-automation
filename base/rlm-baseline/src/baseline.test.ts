import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Row } from "@rlm/contracts";
import { compareAxis, compareAxisAvailability } from "./compare";
import { promoteBaseline, promotePricedBaseline, sortRowsByKey, unattributedLines } from "./freeze";
import { EPSILON, moneyEqual } from "./normalize";
import { applySeverity, applyWaivers, computeVerdict, defaultSeverityBasis, defaultSeverityPolicy } from "./verdict";

const CFG = { axis: "pbes", moneyFields: ["UnitPrice"] };
const row = (key: string, fields: Record<string, unknown> = {}): Row => ({ key, ...fields });

// ── UNION semantics ───────────────────────────────────────

test("compareAxis — MISSING, NEW, PRICE_MOVED, FIELD_MOVED, each named exactly", () => {
  const baseline = [
    row("a", { UnitPrice: 140, IsActive: true }),
    row("gone", { UnitPrice: 5 }),
    row("same", { UnitPrice: 9.99 }),
  ];
  const current = [
    row("a", { UnitPrice: 155, IsActive: false }),
    row("fresh", { UnitPrice: 1 }),
    row("same", { UnitPrice: 9.99 }),
  ];
  const f = compareAxis(baseline, current, CFG);
  assert.deepEqual(
    f.map((x) => `${x.status}:${x.key}${x.field ? ":" + x.field : ""}`),
    ["FIELD_MOVED:a:IsActive", "PRICE_MOVED:a:UnitPrice", "NEW:fresh", "MISSING:gone"],
  );
  const price = f.find((x) => x.status === "PRICE_MOVED")!;
  assert.equal(price.baseline, 140);
  assert.equal(price.current, 155);
});

test("compareAxis — half-cent tolerance: 0.004 passes, 0.006 is a PRICE_MOVED", () => {
  const f = (delta: number) =>
    compareAxis([row("a", { UnitPrice: 30.95 })], [row("a", { UnitPrice: 30.95 + delta })], CFG);
  assert.equal(f(0.004).length, 0);
  assert.equal(f(0.006).length, 1);
});

test("compareAxis — null is not zero: a price that vanished is a finding", () => {
  assert.equal(moneyEqual(null, 0), false);
  const f = compareAxis([row("a", { UnitPrice: 0 })], [row("a", { UnitPrice: null })], CFG);
  assert.equal(f.length, 1);
  assert.equal(f[0]!.status, "PRICE_MOVED");
});

test("compareAxis — volatile fields never diff; nested objects compare stably", () => {
  const f = compareAxis(
    [row("a", { LastModifiedDate: "2026-01-01", Id: "x1", Rel: { B: 2, A: 1 } })],
    [row("a", { LastModifiedDate: "2026-07-27", Id: "x2", Rel: { A: 1, B: 2 } })],
    CFG,
  );
  assert.deepEqual(f, []); // dates/ids volatile; Rel equal despite key order
});

// A lookup Id differs in every org and is re-minted by every data re-seed. Comparing it
// turns one real change into a diff on every row — the failure that makes a suite get
// switched off. The MEANING of the lookup is compared through the axis's naturalFields
// companion (`ProductRelationshipType.Name`), which is an ordinary field and does diff.
test("compareAxis — lookup Ids are addresses, their natural companion is the fact", () => {
  const quiet = compareAxis(
    [row("a", { Product2Id: "01tAAA", Pricebook2Id: "01sAAA", OwnerId: "005A" })],
    [row("a", { Product2Id: "01tBBB", Pricebook2Id: "01sBBB", OwnerId: "005B" })],
    CFG,
  );
  assert.deepEqual(quiet, [], "every *Id moved, nothing should be reported");

  const loud = compareAxis(
    [row("a", { "ProductRelationshipType.Name": "Bundle to Bundle" })],
    [row("a", { "ProductRelationshipType.Name": "Bundle to Product" })],
    CFG,
  );
  assert.equal(loud.length, 1);
  assert.equal(loud[0]!.status, "FIELD_MOVED");
  assert.equal(loud[0]!.field, "ProductRelationshipType.Name");
});

// ── Order independence — the #47 gate ─────────────────────

test("compareAxis — output is IDENTICAL under any input shuffle", () => {
  const rows = ["k3", "k1", "k2", "k5", "k4"].map((k, i) => row(k, { UnitPrice: i, Name: `n${i}` }));
  const moved = rows.map((r) => ({ ...r, UnitPrice: (r["UnitPrice"] as number) + 1 }));
  const expected = compareAxis(rows, moved, CFG);
  for (let i = 0; i < 5; i++) {
    const shuffledB = [...rows].sort(() => (i % 2 ? 1 : -1));
    const shuffledC = [...moved].reverse();
    assert.deepEqual(compareAxis(shuffledB, shuffledC, CFG), expected);
  }
});

// ── Axis states ───────────────────────────────────────────

test("availability — LIVE→EMPTY is a finding even with zero rows on both sides", () => {
  const { findings, coverage } = compareAxisAvailability(
    { qualifications: "LIVE" },
    { qualifications: "EMPTY" },
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.status, "STATE_CHANGED");
  assert.equal(findings[0]!.baseline, "LIVE");
  assert.deepEqual(coverage.compared, ["qualifications"], "still readable, so still compared");
});

// The case that made a green PASS dishonest: an axis this org does not have produced NOTHING, so
// a report covering 40 of 45 axes read exactly like one covering all 45.
test("availability — an axis the baseline covers and this org lacks is NOT_COMPARABLE, not silence", () => {
  const { findings, coverage } = compareAxisAvailability(
    { attributes: "LIVE" },
    { attributes: "ABSENT" },
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.status, "NOT_COMPARABLE");
  assert.match(findings[0]!.note!, /not a defect and not a pass/);
  assert.deepEqual(coverage.compared, []);
  assert.match(coverage.skipped["attributes"]!, /this org reports ABSENT/);
  assert.equal(applySeverity(findings)[0]!.severity, "INFO", "never a defect");
});

test("availability — an axis the org has and the baseline does not says: re-capture", () => {
  const { findings, coverage } = compareAxisAvailability({ attributes: "ABSENT" }, { attributes: "LIVE" });
  assert.equal(findings[0]!.status, "NOT_COMPARABLE");
  assert.match(findings[0]!.note!, /re-capture and re-freeze/);
  assert.match(coverage.skipped["attributes"]!, /the baseline does not cover it/);
});

// "We could not ask" is not a finding about the catalog at all, and an axis neither side has is
// not worth a row — but it IS worth saying, which is what coverage.skipped is for.
test("availability — an axis neither side has produces no finding, only a coverage note", () => {
  const { findings, coverage } = compareAxisAvailability({ costBooks: "ABSENT" }, { costBooks: "UNKNOWN" });
  assert.deepEqual(findings, []);
  assert.match(coverage.skipped["costBooks"]!, /neither side has it/);
});

// Rows are NOT compared on a not-comparable axis: doing so turns every baseline row into a
// MISSING finding whose real cause is that the org does not have the axis.
test("compareCatalog — a not-comparable axis contributes no phantom MISSING rows", async () => {
  const { compareCatalog } = await import("./compare");
  const { findings, coverage } = compareCatalog(
    { attributes: [row("p1|SPEED"), row("p1|COLOR")] },
    {},
    { attributes: "LIVE" },
    { attributes: "ABSENT" },
    (axis) => ({ axis }),
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.status, "NOT_COMPARABLE");
  assert.equal(findings.filter((f) => f.status === "MISSING").length, 0);
  assert.deepEqual(coverage.compared, []);
});

// The numbers a report prints as "records compared" — counted by key under the comparator's own rules, so a
// record with several moved fields is ONE matched record, and absence on a partial side is not counted.
test("compareCatalog — records are counted per axis by key: matched, added, removed, ambiguous", async () => {
  const { compareCatalog } = await import("./compare");
  const { findings, coverage } = compareCatalog(
    {
      pbes: [row("A", { UnitPrice: 1, X: 1 }), row("B", { UnitPrice: 2 }), row("C", { UnitPrice: 3 }), row("D"), row("D")],
      costBooks: [],
      rules: [row("R")],
    },
    { pbes: [row("A", { UnitPrice: 9, X: 2 }), row("B", { UnitPrice: 2 }), row("E", { UnitPrice: 5 }), row("D")], costBooks: [] },
    { pbes: "LIVE", costBooks: "EMPTY", attributes: "ABSENT", rules: "LIVE" },
    { pbes: "LIVE", costBooks: "EMPTY", attributes: "ABSENT", rules: "ABSENT" },
    (axis) => ({ axis, moneyFields: ["UnitPrice"] }),
  );
  assert.deepEqual(coverage.rows?.["pbes"], { reference: 5, current: 4, matched: 2, added: 1, removed: 1, ambiguous: 1 });
  assert.equal(findings.filter((f) => f.axis === "pbes" && f.key === "A").length, 2, "two moved fields on ONE matched record");
  assert.deepEqual(coverage.rows?.["costBooks"], { reference: 0, current: 0, matched: 0, added: 0, removed: 0, ambiguous: 0 }, "empty on both sides is counted, as zero");
  assert.deepEqual(coverage.skippedKind, { attributes: "absent", rules: "one-side" });
});

test("axisRowCounts — a key absent from a PARTIAL side is not counted as added or removed", async () => {
  const { axisRowCounts } = await import("./compare");
  assert.deepEqual(axisRowCounts([row("A"), row("B")], [row("A"), row("C")], { current: true }), {
    reference: 2, current: 2, matched: 1, added: 1, removed: 0, ambiguous: 0,
  });
  assert.deepEqual(axisRowCounts([row("A"), row("B")], [row("A"), row("C")], { reference: true }), {
    reference: 2, current: 2, matched: 1, added: 0, removed: 1, ambiguous: 0,
  });
});

// ── Catalog regression is EVERY axis, not just pricing ────
// Locks the requirement: product identity, bundle structure, attributes and
// qualification all flow through the same comparator and land in the same report.

test("compareCatalog — product, bundle, attribute and qualification drift all surface together", async () => {
  const { compareCatalog } = await import("./compare");
  const baseline = {
    products: [row("PROD-1", { Name: "Internet 500", Family: "Internet", IsActive: true })],
    components: [row("p1|c1|g1", { MinQuantity: 1, IsComponentRequired: true })],
    attributes: [row("p1|SPEED", { IsRequired: true, DefaultValue: "500" })],
    qualifications: [row("p1|root|parent", { IsQualified: true })],
    pbes: [row("p1|m1|b1|USD", { UnitPrice: 140 })],
  };
  const current = {
    products: [row("PROD-1", { Name: "Internet 500 Mbps", Family: "Internet", IsActive: true })], // renamed
    components: [row("p1|c1|g1", { MinQuantity: 2, IsComponentRequired: true })], // structure moved
    attributes: [], // attribute definition GONE
    qualifications: [row("p1|root|parent", { IsQualified: false })], // flipped
    pbes: [row("p1|m1|b1|USD", { UnitPrice: 140 })], // price untouched
  };
  const states = { products: "LIVE", components: "LIVE", attributes: "LIVE", qualifications: "LIVE", pbes: "LIVE" } as const;
  const { findings: f, coverage } = compareCatalog(baseline, current, states, { ...states, attributes: "EMPTY" }, (axis) => ({ axis }));
  assert.equal(coverage.compared.length, 5, "all five axes were readable on both sides");
  assert.deepEqual(
    f.map((x) => `${x.axis}/${x.status}${x.field ? ":" + x.field : ""}`).sort(),
    [
      "attributes/MISSING",
      "attributes/STATE_CHANGED:axisState",
      "components/FIELD_MOVED:MinQuantity",
      "products/FIELD_MOVED:Name",
      "qualifications/FIELD_MOVED:IsQualified",
    ],
  );
  // price didn't move — and the verdict still fires on the catalog drift alone
  const v = computeVerdict(applySeverity(f));
  assert.equal(v.verdict, "REGRESSION");
});

// ── Severity, waivers, verdict ────────────────────────────

test("verdict — NEW is not PASS: an unverified row yields ATTENTION", () => {
  const findings = applySeverity(compareAxis([], [row("fresh")], CFG));
  const v = computeVerdict(findings);
  assert.equal(v.verdict, "ATTENTION");
  assert.equal(v.counts.warning, 1);
});

test("verdict — any CRITICAL wins; reasons name the axis and statuses", () => {
  const findings = applySeverity(
    compareAxis([row("gone"), row("a", { UnitPrice: 1 })], [row("a", { UnitPrice: 2 })], CFG),
  );
  const v = computeVerdict(findings);
  assert.equal(v.verdict, "REGRESSION");
  assert.equal(v.counts.critical, 2); // MISSING + PRICE_MOVED
  assert.match(v.reasons[0]!, /^pbes: 2 finding/);
  assert.match(v.reasons[0]!, /2 CRITICAL/);
});

// ── The spec's severity table, per dimension ──────────────
//
// The previous default was a plausible flat rule (FIELD_MOVED → WARNING) and it disagreed with the
// spec on five dimensions of six, in the dangerous direction: understating.

test("severity — a declared change on a behavioural dimension is CRITICAL, not a warning", () => {
  const dims = { structure: "structure", pricing: "pricing", adjustments: "adjustments", taxonomy: "taxonomy" } as const;
  for (const [axis, dimension] of Object.entries(dims)) {
    const [f] = applySeverity(
      compareAxis([row("k", { MinQuantity: 1 })], [row("k", { MinQuantity: 2 })], { axis }),
      defaultSeverityPolicy,
      () => ({ dimension: dimension as never }),
    );
    assert.equal(f!.severity, "CRITICAL", `${axis} should be CRITICAL`);
  }
});

// Only a PRICE-IMPACTING attribute change can explain a price move; help text and sequence are
// changes, not defects. IsPriceImpacting is a VALUE on the row, which is why the policy sees it.
test("severity — an attribute change is ranked by IsPriceImpacting, read from the row", () => {
  const ctx = () => ({ dimension: "attributes" as const });

  const impacting = applySeverity(
    compareAxis(
      [row("p|SPEED", { DefaultValue: "500", IsPriceImpacting: true })],
      [row("p|SPEED", { DefaultValue: "1000", IsPriceImpacting: true })],
      { axis: "attributes" },
    ),
    defaultSeverityPolicy,
    ctx,
  );
  assert.equal(impacting[0]!.severity, "CRITICAL");

  const cosmetic = applySeverity(
    compareAxis(
      [row("p|SPEED", { HelpText: "old", IsPriceImpacting: false })],
      [row("p|SPEED", { HelpText: "new", IsPriceImpacting: false })],
      { axis: "attributes" },
    ),
    defaultSeverityPolicy,
    ctx,
  );
  assert.equal(cosmetic[0]!.severity, "INFO", "a change, not a defect");
});

// An axis the spec does not rank borrows nothing: claiming CRITICAL on an unranked axis devalues
// every CRITICAL that means something.
test("severity — an unranked axis stays WARNING rather than borrowing a CRITICAL", () => {
  const [f] = applySeverity(
    compareAxis([row("k", { Name: "a" })], [row("k", { Name: "b" })], { axis: "uomClasses" }),
    defaultSeverityPolicy,
    () => ({}),
  );
  assert.equal(f!.severity, "WARNING");
});

// ── The TIME RULE ─────────────────────────────────────────
//
// A row can stop being in force with nobody editing it. Reporting that as a defect is how people
// learn to ignore the real ones.

test("effectiveOn — open ends mean always/still in force", async () => {
  const { effectiveOn } = await import("./compare");
  assert.equal(effectiveOn(null, null, "2026-07-28"), true);
  assert.equal(effectiveOn("2026-01-01", null, "2026-07-28"), true);
  assert.equal(effectiveOn(null, "2026-06-30", "2026-07-28"), false, "window closed");
  assert.equal(effectiveOn("2026-08-01", null, "2026-07-28"), false, "not started");
  assert.equal(effectiveOn("2026-01-01T10:00:00.000+0000", null, "2026-07-28"), true, "datetime tolerated");
});

test("time rule — a lapsed window is INFO with the dates, not a defect", () => {
  const cfg = {
    axis: "qualifications",
    effectiveWindow: { from: "EffectiveFromDate", to: "EffectiveToDate" },
    baselineDate: "2026-06-01",
    runDate: "2026-07-28",
  };
  // The stored values are IDENTICAL — the only thing that changed is today.
  const r = row("p|root|parent", { IsQualified: true, EffectiveFromDate: "2026-01-01", EffectiveToDate: "2026-06-30" });
  const findings = compareAxis([r], [{ ...r }], cfg);

  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.field, "effectiveWindow");
  assert.equal(findings[0]!.baseline, "in force");
  assert.equal(findings[0]!.current, "not in force");
  assert.match(findings[0]!.note!, /not because anyone edited it/);
  assert.equal(applySeverity(findings)[0]!.severity, "INFO");
});

// The distinction the rule exists to protect: an eligibility flip INSIDE an unchanged window is a
// real defect, and it must not be softened by living on the same axis as the date rule.
test("time rule — IsQualified flipped inside an unchanged window stays a defect", () => {
  const cfg = {
    axis: "qualifications",
    effectiveWindow: { from: "EffectiveFromDate", to: "EffectiveToDate" },
    baselineDate: "2026-07-01",
    runDate: "2026-07-28",
  };
  const base = row("p|root|parent", { IsQualified: true, EffectiveFromDate: "2026-01-01", EffectiveToDate: null });
  const now = { ...base, IsQualified: false };
  const findings = compareAxis([base], [now], cfg);

  assert.equal(findings.length, 1, "the window did not move, so no date-driven row");
  assert.equal(findings[0]!.field, "IsQualified");
  assert.equal(
    applySeverity(findings, defaultSeverityPolicy, () => ({ dimension: "qualification" }))[0]!.severity,
    "CRITICAL",
  );
});

test("time rule — without the window declared, nothing date-driven is invented", () => {
  const r = row("k", { EffectiveFromDate: "2026-01-01", EffectiveToDate: "2026-06-30" });
  assert.deepEqual(compareAxis([r], [{ ...r }], { axis: "qualifications" }), []);
});

test("waivers — suppress from the verdict, never from sight", () => {
  const findings = applySeverity(compareAxis([row("gone")], [], CFG));
  const waived = applyWaivers(findings, {
    waivers: [{ axis: "pbes", key: "gone", reason: "retired SKU, client-approved", owner: "AR", reviewed: "2026-07-27" }],
  });
  const v = computeVerdict(waived);
  assert.equal(v.verdict, "PASS");
  assert.equal(v.waived, 1);
  assert.equal(waived.length, 1); // still reported
  assert.equal(waived[0]!.waived, true);
});

test("waivers — a field-scoped waiver does not cover other fields of the row", () => {
  const findings = applySeverity(
    compareAxis([row("a", { Name: "x", Family: "F1" })], [row("a", { Name: "y", Family: "F2" })], CFG),
  );
  const waived = applyWaivers(findings, {
    waivers: [{ axis: "pbes", key: "a", field: "Name", reason: "rename approved", owner: "AR", reviewed: "2026-07-27" }],
  });
  assert.equal(waived.filter((f) => f.waived).length, 1);
  assert.equal(computeVerdict(waived).verdict, "ATTENTION"); // Family still counts
});

// ── NOT_COMPARABLE is a VERDICT, decided where every other verdict is ──
//
// `computeVerdict` ignored coverage, so a comparison that compared NOTHING returned PASS — in the
// JSON, on the console and in the exit code — while the HTML computed its own "nothing comparable"
// from the coverage and printed NOT A PASS over the same result. Two owners of one decision.

test("verdict — nothing compared is NOT_COMPARABLE, whatever the findings say", () => {
  const empty = computeVerdict([], "baseline", { compared: [], skipped: { pbes: "this org reports ABSENT" } });
  assert.equal(empty.verdict, "NOT_COMPARABLE");

  // INFO-only findings over zero coverage are the measured case: the availability pass emits an INFO
  // NOT_COMPARABLE row per skipped axis, and INFO never fails a verdict — so this used to be PASS.
  const info = applySeverity(compareAxisAvailability({ pbes: "LIVE" }, { pbes: "ABSENT" }).findings);
  assert.equal(computeVerdict(info, "baseline", { compared: [], skipped: { pbes: "x" } }).verdict, "NOT_COMPARABLE");

  // One compared axis is enough for the ordinary rule to apply — coverage decides WHETHER a verdict
  // exists, the findings decide WHICH.
  assert.equal(computeVerdict([], "baseline", { compared: ["pbes"], skipped: {} }).verdict, "PASS");
  // Without coverage the caller is not claiming to have measured anything — the old signature holds.
  assert.equal(computeVerdict([]).verdict, "PASS");
});

// The priced door used to check `comparison.comparable` at the door and exit 2 while its report.json
// said PASS. The verdict now carries it, so every consumer reads one value.
test("verdict — a priced comparison that refused is NOT_COMPARABLE through its coverage", async () => {
  const { comparePriced } = await import("./priced");
  const frozen = promotePricedBaseline(pricedInput);
  const refused = comparePriced(frozen, { products: frozen.products, currency: "EUR", pricebook: "Standard" });
  const v = computeVerdict(applySeverity(refused.findings), "baseline", refused.coverage);
  assert.equal(v.verdict, "NOT_COMPARABLE");
  assert.equal(v.counts.info, 1, "the refusal itself stays visible as INFO");
});

test("defaultSeverityPolicy — the strict table", () => {
  const s = (status: Parameters<typeof defaultSeverityPolicy.severityOf>[0]["status"]) =>
    defaultSeverityPolicy.severityOf({ axis: "x", status });
  assert.equal(s("MISSING"), "CRITICAL");
  assert.equal(s("PRICE_MOVED"), "CRITICAL");
  assert.equal(s("STATE_CHANGED"), "CRITICAL");
  assert.equal(s("NEW"), "WARNING");
  assert.equal(s("FIELD_MOVED"), "WARNING");
});

// ── Freeze ────────────────────────────────────────────────

test("promoteBaseline — sorts rows by key and demands provenance", () => {
  const input = {
    label: "default",
    org: "demo",
    release: "62.0",
    fromCapture: "20260728-101500-a3f9c1",
    frozenAt: "2026-07-28T10:20:00Z",
    frozenBy: "qa@example.com",
    axes: { pbes: "LIVE" as const },
    fieldMap: {},
    context: { pricebookIds: [], sellingModelIds: [], currencies: [] },
    scope: {
      strategy: "catalog" as const,
      productCount: 1,
      pbeCount: 2,
      truncated: false,
      coversAllProducts: false,
    },
    fingerprint: { pbeCount: 2, maxLastModified: null, unitPriceSum: null },
    rows: { pbes: [row("b"), row("a")] },
  };
  const frozen = promoteBaseline(input);
  assert.deepEqual(frozen.rows["pbes"]!.map((r) => r.key), ["a", "b"]);
  assert.throws(() => promoteBaseline({ ...input, fromCapture: "" }), /provenance is mandatory/);
  assert.throws(() => promoteBaseline({ ...input, label: "Not Kebab" }), /kebab-case/);
});

// A capture keeps Ids (drill-through, cleanup). A baseline must not: they are never compared,
// they go stale the moment the org is re-seeded — a link that lies is worse than no link — and
// baselines live in git, where org-local ids turn a re-seed into an enormous meaningless diff.
test("promoteBaseline — strips record Ids, keeps the key even when the key IS an Id", () => {
  const frozen = promoteBaseline({
    label: "default",
    org: "demo",
    release: "67.0",
    fromCapture: "20260728-120000-abc123",
    frozenAt: "2026-07-28T12:00:00.000Z",
    frozenBy: "tester",
    axes: { pbes: "LIVE" },
    fieldMap: {},
    context: { pricebookIds: [], sellingModelIds: [], currencies: [] },
    scope: { strategy: "all", productCount: 1, pbeCount: 1, truncated: false, coversAllProducts: true },
    fingerprint: { pbeCount: 1, maxLastModified: null, unitPriceSum: null },
    rows: {
      pbes: [
        {
          key: "PROD-1|Monthly|Standard|USD",
          Id: "01u000000000001",
          Product2Id: "01t000000000001",
          Pricebook2Id: "01s000000000001",
          "Product2.ProductCode": "PROD-1",
          UnitPrice: 10,
        },
        // A row whose natural key resolved nothing keeps its Id-derived KEY — the key is stored
        // in its own right, so stripping the Id field does not erase the identity.
        { key: "01u000000000002", Id: "01u000000000002", UnitPrice: 4 },
      ],
    },
  });

  // Fetch BY KEY, never by position: promoteBaseline sorts, and "01u…" sorts before "PROD-1…".
  const byKey = new Map(frozen.rows["pbes"]!.map((r) => [r.key, r]));
  const natural = byKey.get("PROD-1|Monthly|Standard|USD")!;
  const idKeyed = byKey.get("01u000000000002")!;

  assert.equal(natural["Id"], undefined);
  assert.equal(natural["Product2Id"], undefined);
  assert.equal(natural["Pricebook2Id"], undefined);
  assert.equal(natural["Product2.ProductCode"], "PROD-1", "the natural companion stays");
  assert.equal(natural["UnitPrice"], 10);

  assert.ok(idKeyed, "an Id-derived key survives the strip");
  assert.equal(idKeyed["Id"], undefined);
  assert.equal(idKeyed["UnitPrice"], 4);
});

test("sortRowsByKey — stable and non-mutating", () => {
  const rows = [row("b"), row("a")];
  const sorted = sortRowsByKey(rows);
  assert.deepEqual(sorted.map((r) => r.key), ["a", "b"]);
  assert.deepEqual(rows.map((r) => r.key), ["b", "a"]); // original untouched
});

// Found on the first real cross-org run: four skipped axes reported "baseline ABSENT" in a
// comparison that had no baseline in it. The reasons this function writes land VERBATIM in the
// report's coverage table, so the noun is part of the output, not a comment.
test("compareAxisAvailability — the reason names the side it was given, not 'baseline'", () => {
  const { coverage } = compareAxisAvailability(
    { pbes: "ABSENT", products: "LIVE" },
    { pbes: "ABSENT", products: "ABSENT" },
    { referenceLabel: "reference org test-org-1", mode: "reference" },
  );
  assert.match(coverage.skipped["pbes"]!, /neither side has it \(reference org test-org-1 ABSENT/);
  assert.match(coverage.skipped["products"]!, /^reference org test-org-1 covers this axis/);
  for (const why of Object.values(coverage.skipped)) {
    assert.ok(!/baseline/.test(why), `"${why}" still says baseline`);
  }
});

// The advice differs, not only the noun: a peer org cannot be re-frozen, and telling someone to
// re-freeze sends them to a file that is not in the picture.
test("compareAxisAvailability — an axis only this org has gets advice that fits the side", () => {
  const peer = compareAxisAvailability(
    { rating: "ABSENT" },
    { rating: "LIVE" },
    { referenceLabel: "reference org test-org-1", mode: "reference" },
  );
  assert.match(peer.findings[0]!.note!, /the reference org does not have this axis/);
  assert.ok(!/re-freeze/.test(peer.findings[0]!.note!));

  const frozen = compareAxisAvailability({ rating: "ABSENT" }, { rating: "LIVE" });
  assert.match(frozen.findings[0]!.note!, /re-capture and re-freeze/, "the default is unchanged");
});

// ══════════════════════════════════════════════════════════
// ── The PRICED baseline — promoted from a run, not a capture
// ══════════════════════════════════════════════════════════

const pricedInput = {
  status: "candidate" as const,
  label: "full-usd-sweep",
  org: "demo",
  release: "67.0",
  fromRun: "20260730-101500-a3f9c1",
  frozenAt: "2026-07-30T10:20:00Z",
  frozenBy: "qa@example.com",
  currency: "USD",
  pricebook: "Standard",
  because: "any revenue · 207 of 207 sellable entries qualify",
  products: [
    {
      code: "B-CODE",
      expectedUnitPrice: 50,
      lines: [{ productCode: "B-CODE", unitPrice: 50, netUnitPrice: 45 }],
      grandTotal: 45,
    },
    { code: "A-CODE", lines: [{ productCode: "A-CODE", unitPrice: 10 }] },
  ],
};

// `fromCapture` would be a FALSE statement here: these numbers were never in a capture. The
// provenance field differs per kind, which is the mechanical reason the two are separate files.
test("promotePricedBaseline — demands a run as provenance, and a kebab-case label", () => {
  const frozen = promotePricedBaseline(pricedInput);
  assert.equal(frozen.fromRun, "20260730-101500-a3f9c1");
  assert.ok(!("fromCapture" in frozen), "a priced baseline must not claim a capture");
  assert.throws(
    () => promotePricedBaseline({ ...pricedInput, fromRun: "" }),
    /provenance is mandatory/,
  );
  assert.throws(() => promotePricedBaseline({ ...pricedInput, label: "Not Kebab" }), /kebab-case/);
});

// A sweep settles batches concurrently, so collection order is not the order anything should be
// read in — the same argument that made catalog rows sort by key.
test("promotePricedBaseline — sorts products by code and records the tolerance", () => {
  const frozen = promotePricedBaseline(pricedInput);
  assert.deepEqual(frozen.products.map((p) => p.code), ["A-CODE", "B-CODE"]);
  assert.equal(frozen.epsilon, EPSILON, "an unstated tolerance means 'equal' is whatever reads it");
  assert.equal(frozen.currency, "USD");
  assert.equal(frozen.pricebook, "Standard");
});

// The measured case: a bundle's child lines point at products the sweep never chose, so the run
// cannot name them. Frozen, the Id would sit where a product code belongs — the "no record Ids in
// a baseline" rule arriving through a side door.
test("promotePricedBaseline — refuses a line it cannot attribute to a product code", () => {
  assert.throws(
    () =>
      promotePricedBaseline({
        ...pricedInput,
        products: [{ code: "A-CODE", lines: [{ productId: "01t000000000001AAA", unitPrice: 10 }] }],
      }),
    /cannot be named cannot be an etalon/,
  );
  assert.deepEqual(
    unattributedLines([{ code: "A-CODE", lines: [{ productId: "01t0" }, { productCode: "A" }] }]),
    ["A-CODE: 1 line(s)"],
  );
});

// Carried by a run for the report's sake, stripped on the way into the etalon — exactly what
// `stripAddresses` does for a catalog row.
test("promotePricedBaseline — strips a carried productId from an otherwise named line", () => {
  const frozen = promotePricedBaseline({
    ...pricedInput,
    products: [
      { code: "A-CODE", lines: [{ productCode: "A-CODE", productId: "01t000000000001AAA", unitPrice: 10 }] },
    ],
  });
  assert.deepEqual(frozen.products[0]!.lines, [{ productCode: "A-CODE", unitPrice: 10 }]);
});

// A large share of this engagement's catalog cannot be sold at a price, so "it priced" is itself a
// regression target. Frozen as a FACT: if a product stops pricing it must read as CHANGED, not as
// having quietly left the sweep.
test("promotePricedBaseline — `priced` is a fact about the product, not a verdict", () => {
  const frozen = promotePricedBaseline({
    ...pricedInput,
    products: [
      { code: "A-CODE", lines: [{ productCode: "A-CODE", unitPrice: 10 }] },
      { code: "Z-CODE", expectedUnitPrice: 99, lines: [] },
    ],
  });
  assert.equal(frozen.products[0]!.priced, true);
  assert.equal(frozen.products[1]!.priced, false);
  assert.equal(frozen.products[1]!.expectedUnitPrice, 99, "the expectation survives a no-price");
});

// ── A duplicated key is reported, never resolved by row order ──

test("compareAxis — a duplicated canonical key gives KEY_AMBIGUOUS in EITHER row order, never a price verdict", () => {
  const cfg = { axis: "pbes", moneyFields: ["UnitPrice"] };
  const baseline: Row[] = [{ key: "P", UnitPrice: 10 }];
  const asc: Row[] = [{ key: "P", UnitPrice: 10 }, { key: "P", UnitPrice: 999 }];
  const desc: Row[] = [...asc].reverse();
  const a = compareAxis(baseline, asc, cfg);
  const d = compareAxis(baseline, desc, cfg);
  assert.deepEqual(a.map((f) => f.status), ["KEY_AMBIGUOUS"], "the old code returned [] for this order");
  assert.deepEqual(d.map((f) => f.status), ["KEY_AMBIGUOUS"], "and PRICE_MOVED for this one");
  assert.match(a[0]!.note!, /2× in this capture/);
});

// ── A field measured on one side is a coverage fact, not a value change ──

test("compareAxis — a field measured on ONE side is one FIELD_COVERAGE finding, not a change on every row", () => {
  const rows = (extra: Record<string, unknown>): Row[] => [
    { key: "A", Name: "Alpha", ...extra },
    { key: "B", Name: "Beta", ...extra },
  ];
  const findings = compareAxis(rows({}), rows({ New_Flag__c: false }), {
    axis: "products",
    measuredFields: { reference: new Set(["Name"]), current: new Set(["Name", "New_Flag__c"]) },
  });
  assert.deepEqual(
    findings.map((f) => [f.status, f.key, f.field]),
    [["FIELD_COVERAGE", "products", "New_Flag__c"]],
    "the old code reported null → false on every row",
  );
});

test("compareAxis — a field in NEITHER field map (a relationship path) is still compared", () => {
  const findings = compareAxis([{ key: "A", "Brand.Name": "x" }], [{ key: "A", "Brand.Name": "y" }], {
    axis: "products",
    measuredFields: { reference: new Set(["Name"]), current: new Set(["Name"]) },
  });
  assert.deepEqual(findings.map((f) => [f.status, f.field]), [["FIELD_MOVED", "Brand.Name"]]);
});

test("compareAxis — no field maps given (an old artifact): every field compares, exactly as before", () => {
  const findings = compareAxis([{ key: "A", Name: "a" }], [{ key: "A", Name: "a", Extra__c: 1 }], { axis: "products" });
  assert.deepEqual(findings.map((f) => [f.status, f.field]), [["FIELD_MOVED", "Extra__c"]]);
});

// The basis a report prints beside a severity must name the SAME rank the rule gave — over every branch.
test("defaultSeverityBasis — names the rank defaultSeverityPolicy gives, for every branch of the rule", () => {
  const cases = [
    { axis: "a", status: "NOT_COMPARABLE" },
    { axis: "a", status: "FIELD_MOVED", field: "effectiveWindow", dimension: "qualification" },
    { axis: "pbes", status: "PRICE_MOVED", field: "UnitPrice", dimension: "pricing" },
    { axis: "attributes", status: "FIELD_MOVED", dimension: "attributes", row: { key: "k", IsPriceImpacting: true } },
    { axis: "attributes", status: "NEW", dimension: "attributes", row: { key: "k", IsPriceImpacting: false } },
    { axis: "a", status: "MISSING" },
    { axis: "a", status: "STATE_CHANGED" },
    { axis: "pbes", status: "FIELD_MOVED", field: "UUID__c", dimension: "pricing" },
    { axis: "a", status: "NEW", dimension: "pricing" },
    { axis: "costBookEntries", status: "FIELD_MOVED", field: "UUID__c" },
  ] as const;
  for (const c of cases) {
    const asked = c as unknown as Parameters<typeof defaultSeverityBasis>[0];
    assert.ok(defaultSeverityBasis(asked).startsWith(`${defaultSeverityPolicy.severityOf(asked)}:`), JSON.stringify(c));
  }
  const [f] = applySeverity([{ axis: "pbes", key: "k", status: "FIELD_MOVED", field: "X" }], defaultSeverityPolicy, () => ({ dimension: "pricing" }));
  assert.match(f!.severityBasis ?? "", /^CRITICAL: any field change on a pricing record/);
  const [g] = applySeverity([{ axis: "pbes", key: "k", status: "FIELD_MOVED", field: "X" }], { severityOf: () => "INFO" });
  assert.equal(g!.severityBasis, "INFO: set by the engagement's severity policy");
});
