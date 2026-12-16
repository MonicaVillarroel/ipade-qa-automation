import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Finding } from "@rlm/contracts";
import { renderRegressionReport, type RegressionReportInput, syntheticSteps } from "./regression";

const finding = (over: Partial<Finding> = {}): Finding => ({
  axis: "pbes",
  key: "PROD-1|Monthly|Standard|USD",
  status: "PRICE_MOVED",
  severity: "CRITICAL",
  field: "UnitPrice",
  baseline: 140,
  current: 155,
  ...over,
});

const input = (over: Partial<RegressionReportInput> = {}): RegressionReportInput => ({
  runId: "compare-20260728-140000-abc123",
  org: "test-org-1",
  startedAt: Date.parse("2026-07-28T14:00:00.000Z"),
  durationMs: 4200,
  reference: {
    kind: "baseline",
    label: 'baseline "raw-catalog"',
    provenance: { from: "capture", id: "20260728-120000-aaaaaa" },
    asOf: "2026-07-28",
    frozenBy: "tester",
    release: "67.0",
    epsilon: 0.005,
    epsilonSource: "the baseline",
  },
  capture: {
    captureId: "20260728-133000-bbbbbb",
    capturedAt: "2026-07-28T13:30:00.000Z",
    release: "67.0",
    scopeStrategy: "all",
    productCount: 325,
  },
  verdict: "PASS",
  counts: { critical: 0, warning: 0, info: 0 },
  coverage: { compared: ["pbes", "products"], skipped: {} },
  findings: [],
  dimensionOf: { pbes: "pricing", products: "product", attributes: "attributes" },
  ...over,
});

test("report — a clean comparison renders the green gradient and a stated coverage", () => {
  const html = renderRegressionReport(input());
  assert.match(html, /✅ NO REGRESSION/);
  assert.ok(html.includes("linear-gradient(135deg,#0d7c66 0%,#34C759 100%)"), "the spec's PASS gradient");
  assert.match(html, /2 axis\/axes compared, 0 not comparable/);
  assert.match(html, /Every registered axis this org has was compared/);
  assert.match(html, /Money tolerance/);
  assert.match(html, /± 0\.005 \(from the baseline\)/, "epsilon is visible, per the spec");
});

test("report — a regression renders the red gradient and names the critical count", () => {
  const html = renderRegressionReport(
    input({ verdict: "REGRESSION", counts: { critical: 1, warning: 0, info: 0 }, findings: [finding()] }),
  );
  assert.match(html, /❌ CATALOG REGRESSION/);
  assert.ok(html.includes("linear-gradient(135deg,#b3261e 0%,#FF3B30 100%)"), "the spec's FAIL gradient");
  assert.match(html, /1 critical finding\(s\) against baseline &quot;raw-catalog&quot;/);
  // Key Validations, grouped by DIMENSION, with the source named in the header.
  assert.match(html, /Expected \(baseline\)/);
  assert.match(html, /<strong>pricing<\/strong> — 1 finding/);
  assert.match(html, /PROD-1\|Monthly\|Standard\|USD/);
  assert.match(html, /140/);
  assert.match(html, /155/);
});

// The spec is explicit: "no baseline" / nothing comparable must render as NEITHER pass nor fail.
// A grey verdict is the only honest answer, and the success rate becomes "—".
test("report — nothing comparable is NEUTRAL, never a pass and never a failure", () => {
  const html = renderRegressionReport(
    input({
      verdict: "PASS",
      coverage: { compared: [], skipped: { pbes: "this org reports ABSENT" } },
    }),
  );
  assert.match(html, /⚠️ NOTHING WAS COMPARABLE/);
  assert.ok(html.includes("linear-gradient(135deg,#5a5a5d 0%,#86868B 100%)"), "the neutral gradient");
  assert.ok(
    !html.includes("linear-gradient(135deg,#0d7c66 0%,#34C759 100%)"),
    "must not carry the PASS gradient",
  );
  assert.match(html, /NOT A PASS/);
  assert.match(html, /this run neither passed nor failed/);
  assert.match(html, />—</, "the success rate renders as a dash");
});

// ATTENTION means unverified rows, which is not a pass — the spec's "NEW is not PASS" in the
// report's own colours.
test("report — unverified changes render neutral, not green", () => {
  const html = renderRegressionReport(
    input({
      verdict: "ATTENTION",
      counts: { critical: 0, warning: 2, info: 0 },
      findings: [{ axis: "pbes", key: "BRAND-NEW|Monthly|Standard|USD", status: "NEW", severity: "WARNING" }],
    }),
  );
  assert.match(html, /⚠️ UNVERIFIED CHANGES/);
  assert.ok(html.includes("linear-gradient(135deg,#5a5a5d 0%,#86868B 100%)"));
  assert.match(html, /a row with no etalon, or a change on an axis the spec does not rank/);
  assert.ok(
    !/a new row has no etalon/.test(html),
    "a WARNING has two causes; naming one described something that had not happened",
  );
});

// A run that quietly omitted a dimension would show a clean stat grid over a narrower question
// than the reader assumes. So a not-comparable dimension becomes a SKIPPED step and is listed.
test("report — a not-comparable axis becomes a skipped step and its own table", () => {
  const html = renderRegressionReport(
    input({
      coverage: { compared: ["pbes"], skipped: { attributes: "the baseline covers this axis, this org reports ABSENT" } },
      findings: [
        finding({
          axis: "attributes",
          status: "NOT_COMPARABLE",
          severity: "INFO",
          field: "axisState",
          baseline: "LIVE",
          current: "ABSENT",
          note: "nothing could be compared here",
        }),
      ],
    }),
  );
  assert.match(html, /Not comparable — 1 axis\/axes/);
  assert.match(html, /SKIPPED/);
  assert.match(html, /this org reports ABSENT/);
  assert.match(html, /1 axis\/axes were not comparable and are listed above — they were not checked/);
  // A NOT_COMPARABLE row is coverage, not content: it must not appear as a validation row.
  assert.ok(!/Key Validations/.test(html), "no content findings, so no validations table");
});

test("syntheticSteps — one step per dimension, findings folded in, skipped kept visible", () => {
  const steps = syntheticSteps(
    input({
      coverage: { compared: ["pbes", "products"], skipped: { attributes: "absent here" } },
      findings: [finding()],
    }),
  );
  const byName = new Map(steps.map((s) => [s.name, s]));
  assert.equal(byName.get("pricing")!.status, "failed");
  assert.equal(byName.get("product")!.status, "passed");
  assert.equal(byName.get("product")!.detail, "unchanged");
  assert.equal(byName.get("attributes")!.status, "skipped");
  assert.match(byName.get("attributes")!.detail, /not comparable/);
});

test("syntheticSteps — a waived finding is counted and named, not hidden", () => {
  const steps = syntheticSteps(input({ findings: [finding({ waived: true })] }));
  const pricing = steps.find((s) => s.name === "pricing")!;
  assert.equal(pricing.status, "passed", "waived findings do not fail the dimension");
  assert.match(pricing.detail, /1 waived/, "but the report still says so");
});

test("report — an api-version drift is stamped in the config card, never silent", () => {
  const html = renderRegressionReport(
    input({ capture: { ...input().capture, release: "68.0" } }),
  );
  assert.match(html, /<strong>68\.0<\/strong> — baseline &quot;raw-catalog&quot; was 67\.0/);
});

test("report — every value is escaped; a hostile field name cannot inject markup", () => {
  const html = renderRegressionReport(
    input({
      verdict: "REGRESSION",
      counts: { critical: 1, warning: 0, info: 0 },
      findings: [finding({ field: '<script>alert(1)</script>', key: '"><img src=x>' })],
    }),
  );
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /&lt;script&gt;/);
  assert.ok(!html.includes('"><img src=x>'));
});

test("report — self-contained: no external asset is referenced", () => {
  const html = renderRegressionReport(input());
  assert.ok(!/<link[^>]+href=/.test(html), "no external stylesheet");
  assert.ok(!/<script src=/.test(html), "no external script");
  assert.match(html, /^<!DOCTYPE html>/);
});

// ══════════════════════════════════════════════════════════
// ── Cross-org: one renderer, and the words all move together ──
// ══════════════════════════════════════════════════════════

const crossOrg = (over: Partial<RegressionReportInput> = {}): RegressionReportInput =>
  input({
    reference: {
      kind: "reference",
      label: "reference org test-org-1",
      provenance: { from: "capture", id: "20260730-090000-cccccc" },
      asOf: "2026-07-30",
      release: "67.0",
      epsilon: 0.01,
      epsilonSource: "the tool default — neither side is a frozen baseline",
      scopeStrategy: "all",
      productCount: 231,
    },
    ...over,
  });

// The trap this test exists for: a half-migrated renderer whose banner says DIFFERS while the
// footer still says the catalog regressed. Every word is checked in one place because they must
// move together or not at all.
test("report cross-org — DIFFERS renders red, and NOTHING still says regression", () => {
  const html = renderRegressionReport(
    crossOrg({ verdict: "DIFFERS", counts: { critical: 1, warning: 0, info: 0 }, findings: [finding()] }),
  );
  assert.match(html, /❌ DIFFERS FROM REFERENCE/);
  assert.match(html, /✗ DIFFERS FROM REFERENCE/);
  assert.ok(html.includes("linear-gradient(135deg,#b3261e 0%,#FF3B30 100%)"), "the spec's FAIL gradient");
  assert.match(html, /Cross-Org Catalog Comparison/);
  assert.match(html, /Reference org/);
  assert.ok(!/REGRESSION/.test(html), "a peer org difference is never called a regression");
  assert.ok(!/Catalog Regression Report/.test(html));
});

// The sentence that keeps the report honest: it says the two orgs disagree, not that this one broke.
test("report cross-org — the footer refuses to say which side is right", () => {
  const html = renderRegressionReport(
    crossOrg({ verdict: "DIFFERS", counts: { critical: 3, warning: 0, info: 0 }, findings: [finding()] }),
  );
  assert.match(html, /3 critical difference\(s\) from reference org test-org-1/);
  assert.match(html, /Which side is correct is not established by this comparison/);
});

test("report cross-org — agreement reads as MATCHES, not NO REGRESSION", () => {
  const html = renderRegressionReport(crossOrg());
  assert.match(html, /✅ MATCHES REFERENCE/);
  assert.match(html, /✓ MATCHES REFERENCE/);
  assert.match(html, /This catalog matches reference org test-org-1/);
  assert.ok(html.includes("linear-gradient(135deg,#0d7c66 0%,#34C759 100%)"), "the spec's PASS gradient");
});

// A tolerance nobody chose must not read as a decision, and the Expected column must not claim a
// baseline that does not exist.
test("report cross-org — the tolerance names its origin and Expected names the peer", () => {
  const html = renderRegressionReport(
    crossOrg({ verdict: "DIFFERS", counts: { critical: 1, warning: 0, info: 0 }, findings: [finding()] }),
  );
  assert.match(html, /± 0\.01 \(from the tool default — neither side is a frozen baseline\)/);
  assert.match(html, /<th>Reference org<\/th>/);
  assert.ok(!/Expected \(baseline\)/.test(html));
  // A peer capture has no author, so the "by <someone>" half must simply not render.
  assert.match(html, /Captured/);
  assert.ok(!/ by undefined/.test(html));
});

// ══════════════════════════════════════════════════════════
// ── Correctness that survives in the frozen layout ──────────
// ══════════════════════════════════════════════════════════

// `verdict` is decided once, upstream; the renderer reads it. NOT_COMPARABLE is neutral even when the
// coverage list still names an axis.
test("report — the NOT_COMPARABLE verdict is neutral whatever the coverage list says", () => {
  const html = renderRegressionReport(input({ verdict: "NOT_COMPARABLE" }));
  assert.match(html, /⚠️ NOTHING WAS COMPARABLE/);
  assert.match(html, /NOT A PASS/);
  assert.ok(!html.includes("linear-gradient(135deg,#0d7c66 0%,#34C759 100%)"));
});

// A read cut short is compared on the rows both sides hold; the report must not read as a whole read.
test("report — an axis read only partly is stated, and the footer does not claim a whole read", () => {
  const html = renderRegressionReport(input({ coverage: { compared: ["pbes", "products"], skipped: {}, partial: { pbes: "capped at 2000 rows" } } }));
  assert.match(html, /read only partly — pbes: capped at 2000 rows/);
  assert.match(html, /1 of the compared read only partly/);
  assert.match(html, /a row beyond the cap is neither found nor missed/);
  assert.ok(!/Every registered axis this org has was compared/.test(html));
});

// A row-level finding has no field, so its status is the only thing telling KEY_AMBIGUOUS from MISSING.
test("report — a finding without a field names its status", () => {
  const html = renderRegressionReport(
    input({
      verdict: "ATTENTION",
      counts: { critical: 0, warning: 1, info: 0 },
      findings: [{ axis: "pbes", key: "DUP|Monthly", status: "KEY_AMBIGUOUS", severity: "WARNING", note: "occurs twice on one side; not compared" }],
    }),
  );
  assert.match(html, /pbes · KEY_AMBIGUOUS/);
  assert.match(html, /occurs twice on one side; not compared/);
});

// ══════════════════════════════════════════════════════════
// ── The frozen structure, pinned (report-format.md) ─────────
// ══════════════════════════════════════════════════════════
//
// Derived from docs/spec/report-format.md, the spec in force:
//   line 40  "| 2 | Summary | `.summary` | … `.stat-grid` with 4 stats …"  — FOUR stats, and
//            "FOUR stats, and that has always been the rule" (§2).
//   line 36-47 "Fixed section order (top → bottom)": Header, Summary, Test Configuration (two cards),
//            Test Steps Execution, Key Validations, Footer banner, Generated line.
//   "A section with no data omits itself gracefully" — so "Not comparable" and "Collection differences"
//            appear only when they have data.
// The spec does not name the unit noun of a comparison's first stat; this follows what the renderer has
// always printed: "Dimensions Passed · Success Rate · With Findings · Duration".

const statLabels = (html: string) => [...html.matchAll(/<div class="stat-l">([^<]*)<\/div><\/div>/g)].map((m) => m[1]);
const headings = (html: string) => [...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]);
const cfgTitles = (html: string) => [...html.matchAll(/<div class="cfg-title">([^<]*)<\/div>/g)].map((m) => m[1]);
const sectionOrder = (html: string) =>
  [...html.matchAll(/<(?:header|section|div) class="(hdr|summary|cfg-wrap|steps|vlds|footer-banner|generated)[ "]/g)].map((m) => m[1]);
// The pills (START/END/DURATION/DATE) share the stat-l class inside the header; the stat grid is its own block.
const gridStats = (html: string) => statLabels(html.slice(html.indexOf('class="stat-grid"'), html.indexOf("</section>", html.indexOf('class="stat-grid"'))));

const PROPOSED_ONLY = [
  "Limits of this check",
  "Records compared",
  "Field changes",
  "Objects not checked",
  "Products compared",
  "Price changes",
  "What was checked now",
  "What changed",
  "Every object",
  "Evidence",
  "Objects compared",
  "In snapshot",
  "Cart Pricing",
];

test("frozen structure — a catalog comparison: the four stats, the headings and their order", () => {
  const html = renderRegressionReport(
    input({
      verdict: "REGRESSION",
      counts: { critical: 1, warning: 0, info: 0 },
      coverage: { compared: ["pbes"], skipped: { attributes: "this capture did not read it (permission denied)" }, skippedKind: { attributes: "unread" } },
      findings: [finding()],
      drift: ["a collection difference"],
    }),
  );
  assert.deepEqual(gridStats(html), ["Dimensions Passed", "Success Rate", "With Findings", "Duration"]);
  assert.deepEqual(cfgTitles(html), ["Environment", "Compared against"]);
  assert.deepEqual(headings(html), ["Not comparable — 1 axis/axes", "Collection differences — not findings", "Dimensions", "Key Validations"]);
  assert.deepEqual(sectionOrder(html), ["hdr", "summary", "cfg-wrap", "vlds", "vlds", "steps", "vlds", "footer-banner", "generated"]);
  for (const gone of PROPOSED_ONLY) assert.ok(!html.includes(gone), `"${gone}" exists only in the proposed spec change`);
});

test("frozen structure — a priced comparison: the same four stats and headings, whatever extra inputs the caller passes", () => {
  const html = renderRegressionReport(
    input({
      reference: { ...input().reference, subject: "Price", provenance: { from: "run", id: "20261015-175027-f6714c" } },
      verdict: "REGRESSION",
      counts: { critical: 1, warning: 0, info: 0 },
      coverage: { compared: ["pricedProducts"], skipped: {} },
      findings: [finding({ axis: "pricedProducts", key: "PROD-B", field: "unitPrice", baseline: 4.1, current: 4.2 })],
      dimensionOf: { pricedProducts: "pricing" },
      // Inputs the callers still pass; the frozen layout has nowhere to put them.
      areas: { pricedProducts: { label: "Products priced on quotes" } },
      approval: "candidate",
      conditions: [{ label: "Price book", value: "Standard Price Book" }],
      prices: [{ product: "PROD-B", metric: "unitPrice", currency: "USD", baseline: 4.1, current: 4.2, change: 0.1, result: "changed" }],
    }),
  );
  assert.match(html, /Price Regression Report/);
  assert.match(html, /<code>20261015-175027-f6714c<\/code>/);
  assert.deepEqual(gridStats(html), ["Dimensions Passed", "Success Rate", "With Findings", "Duration"]);
  assert.deepEqual(cfgTitles(html), ["Environment", "Compared against"]);
  assert.deepEqual(headings(html), ["Dimensions", "Key Validations"]);
  assert.match(html, /Expected \(baseline\)/);
  for (const gone of PROPOSED_ONLY) assert.ok(!html.includes(gone), `"${gone}" exists only in the proposed spec change`);
});
