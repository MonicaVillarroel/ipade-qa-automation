import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  type CatalogBaseline,
  type EngagementPorts,
  engagementPaths,
  type PriceContext,
  type PricedBaseline,
  type SeverityPolicy,
  type WaiverSet,
} from "@rlm/contracts";
import { PRICED_AXIS } from "@rlm/baseline";
import type { LoadedCapture } from "@rlm/discovery";
import { compareOptionsFrom, runCompare } from "./compare";
import { etalonChecks } from "./etalon";
import { pricedConditions, pricedCoverage, pricedPriceRows, runPricedCompare } from "./priced-compare";
import { beginRunResult } from "./run-result-store";

// ══════════════════════════════════════════════════════════
// ── The engagement's policy reaches BOTH comparison doors ──
// ══════════════════════════════════════════════════════════
//
// The defect these guard: the CLI called `runCompare` without loading the engagement's ports, so a
// declared waiver or severity policy changed nothing and nothing said so. Each test below goes through
// `compareOptionsFrom` — the one place a door assembles policy — and asserts on the verdict, because a
// policy that is "passed" but does not move the verdict is the failure, not a success.

const portsWith = (over: Partial<EngagementPorts>): EngagementPorts => ({ ...over });

const renameWaiver: WaiverSet = {
  waivers: [{ axis: "products", key: "A", field: "Name", reason: "rename approved", owner: "owner", reviewed: "2026-07-28" }],
};

/** Ranks every finding INFO — the simplest policy whose effect on a verdict is unmistakable. */
const everythingInfo: SeverityPolicy = { severityOf: () => "INFO" };

// ── Catalog side — the same fixtures shape as run.test.ts ──

const baseline = (): CatalogBaseline => ({
  version: 1,
  label: "raw-catalog",
  org: "demo",
  release: "67.0",
  fromCapture: "20260728-120000-aaaaaa",
  frozenAt: "2026-07-28T12:00:00.000Z",
  frozenBy: "tester",
  epsilon: 0.005,
  axes: { products: "LIVE" },
  fieldMap: { Product2: { std: ["ProductCode", "Name"], custom: [] } },
  context: { pricebookIds: [], sellingModelIds: [], currencies: [] },
  scope: { strategy: "all", productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: true },
  fingerprint: { pbeCount: 0, maxLastModified: null, unitPriceSum: null },
  rows: { products: [{ key: "A", ProductCode: "A", Name: "Alpha" }] },
});

/** A capture where product A was renamed — exactly one FIELD_MOVED finding. */
const renamed = (): LoadedCapture =>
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
    states: { products: "LIVE" },
    fields: {
      objects: { Product2: { std: ["ProductCode", "Name"], custom: [] } },
      unresolvedPaths: {},
      uncomparedLookups: {},
    },
    scope: { strategy: "all", productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: true },
    catalog: { products: [{ key: "A", ProductCode: "A", Name: "Alpha renamed" }] },
    gaps: {},
    identity: { index: {}, health: {} },
  }) as LoadedCapture;

const compareCatalogWith = (ports?: EngagementPorts) =>
  runCompare({
    reference: { kind: "baseline", baseline: baseline() },
    capture: renamed(),
    ...compareOptionsFrom(ports).options,
  });

test("compareOptionsFrom — no ports: no policy passed, and the line says base defaults out loud", () => {
  const { options, source } = compareOptionsFrom(undefined);
  // Absent KEYS, not undefined values — `runCompare` reads absence as "use the default".
  assert.deepEqual(Object.keys(options), []);
  assert.equal(source.severity, "base default");
  assert.equal(source.engagementWaivers, undefined);
  assert.match(source.line, /severity: base default — no engagement SeverityPolicy/);
  assert.match(source.line, /waivers: none — no engagement WaiverSet, base defaults/);

  // Ports that declare neither policy read exactly like no ports — the engagement decided nothing.
  assert.equal(compareOptionsFrom(portsWith({})).source.line, source.line);
});

test("compareOptionsFrom — engagement policies are passed AND named, so the two cases never print alike", () => {
  const { options, source } = compareOptionsFrom(portsWith({ severity: everythingInfo, waivers: renameWaiver }));
  assert.equal(options.severityPolicy, everythingInfo);
  assert.equal(options.waivers, renameWaiver);
  assert.equal(source.severity, "engagement");
  assert.equal(source.engagementWaivers, 1);
  assert.match(source.line, /severity: the engagement's SeverityPolicy/);
  assert.match(source.line, /waivers: 1 from the engagement's WaiverSet/);
  assert.notEqual(source.line, compareOptionsFrom(undefined).source.line);
});

test("compareOptionsFrom — a declared but EMPTY WaiverSet is said as such, not as absent", () => {
  const { options, source } = compareOptionsFrom(portsWith({ waivers: { waivers: [] } }));
  assert.ok("waivers" in options);
  assert.equal(source.engagementWaivers, 0);
  assert.match(source.line, /waivers: 0 from the engagement's WaiverSet/);
});

test("catalog door — a waiver from the engagement suppresses the finding from the verdict", () => {
  const defaults = compareCatalogWith(undefined);
  assert.equal(defaults.verdict.verdict, "REGRESSION", "the unwaived rename is a regression by default");

  const waived = compareCatalogWith(portsWith({ waivers: renameWaiver }));
  assert.equal(waived.findings.length, 1, "still reported");
  assert.equal(waived.findings[0]!.waived, true);
  assert.equal(waived.verdict.verdict, "PASS");
});

test("catalog door — a severity policy from the engagement changes the finding's severity", () => {
  const defaults = compareCatalogWith(undefined);
  assert.notEqual(defaults.findings[0]!.severity, "INFO");

  const ranked = compareCatalogWith(portsWith({ severity: everythingInfo }));
  assert.equal(ranked.findings[0]!.severity, "INFO");
  assert.equal(ranked.verdict.verdict, "PASS");
});

// ── Priced side — real files, because loading them is now part of what moved ──

/** The conditions a sweep unit records for a clean cart — on the etalon's side and the run's alike. */
const CLEAN_CART: PriceContext = {
  currency: "USD",
  pricebook: "Standard",
  quantity: 1,
  discountPercent: 0,
  attributes: {},
  sellingModel: "Monthly",
  productsOnQuote: 1,
};

function pricedScaffold(sweepKind = "bulk-sweep", sweepOrg?: string) {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-priced-compare-")));
  const etalon: PricedBaseline = {
    version: 1,
    label: "etalon",
    org: "demo",
    release: "67.0",
    fromRun: "20260730-101500-a3f9c1",
    frozenAt: "2026-07-30T10:20:00Z",
    frozenBy: "tester",
    epsilon: 0.005,
    currency: "USD",
    pricebook: "Standard",
    because: "any revenue",
    products: [
      {
        code: "A",
        priced: true,
        lines: [{ productCode: "A", quantity: 1, unitPrice: 100, netUnitPrice: 100, totalPrice: 100 }],
        context: CLEAN_CART,
      },
    ],
  };
  const file = paths.baselineFile("demo", "priced", "etalon");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(etalon));

  const runId = "20260731-090000-c0ffee";
  mkdirSync(paths.reportDir(runId), { recursive: true });
  writeFileSync(
    paths.reportFile(runId, "report.json"),
    JSON.stringify({
      kind: sweepKind,
      runId,
      ...(sweepOrg ? { org: sweepOrg } : {}),
      currency: "USD",
      pricebook: "Standard",
      fullWidth: true,
      outcomes: [
        {
          code: "A",
          prices: {
            lines: [{ productCode: "A", quantity: 1, unitPrice: 100, netUnitPrice: 90, totalPrice: 90 }],
            contexts: { A: CLEAN_CART },
          },
        },
      ],
    }),
  );
  return { paths, org: "demo", label: "etalon", fromRun: runId };
}

const pricedWith = (ports?: EngagementPorts) => {
  const r = runPricedCompare({ ...pricedScaffold(), ...compareOptionsFrom(ports).options });
  assert.ok(r.ok, "the scaffold is comparable");
  return r;
};

const priceWaiver: WaiverSet = {
  waivers: [{ axis: PRICED_AXIS, key: "A", reason: "repricing approved", owner: "owner", reviewed: "2026-07-31" }],
};

test("priced door — by default a computed price move is a REGRESSION", () => {
  const r = pricedWith(undefined);
  assert.ok(r.findings.some((f) => f.status === "PRICE_MOVED"));
  assert.equal(r.verdict.verdict, "REGRESSION");
  assert.equal(r.comparedRun, "20260731-090000-c0ffee");
  assert.equal(r.comparison.comparable, true);
});

test("priced door — a waiver from the engagement now reaches it (it used to be dropped)", () => {
  const r = pricedWith(portsWith({ waivers: priceWaiver }));
  assert.ok(r.findings.length > 0, "still reported");
  assert.ok(r.findings.every((f) => f.waived === true));
  assert.equal(r.verdict.verdict, "PASS");
  assert.equal(r.verdict.waived, r.findings.length);
});

test("priced door — a severity policy from the engagement now reaches it (it used to be `undefined`)", () => {
  const r = pricedWith(portsWith({ severity: everythingInfo }));
  assert.ok(r.findings.every((f) => f.severity === "INFO"));
  assert.equal(r.verdict.verdict, "PASS");
});

test("priced door — each missing input is a named refusal, never a throw", () => {
  const s = pricedScaffold();
  const noBaseline = runPricedCompare({ ...s, label: "no-such-label" });
  assert.equal(noBaseline.ok, false);
  assert.equal(!noBaseline.ok && noBaseline.refusal, "no-baseline");
  assert.match(!noBaseline.ok ? noBaseline.message : "", /Freeze one: npm run freeze/);

  const noRun = runPricedCompare({ ...s, fromRun: "20260731-000000-000000" });
  assert.equal(!noRun.ok && noRun.refusal, "no-run");

  const flow = runPricedCompare(pricedScaffold("flow"));
  assert.equal(!flow.ok && flow.refusal, "not-a-sweep");
  assert.match(!flow.ok ? flow.message : "", /is a "flow" run, not a sweep/);
});

test("priced door — a sweep of ANOTHER org is refused; one too old to say is compared with the gap noted", () => {
  const other = runPricedCompare(pricedScaffold("bulk-sweep", "org-a"));
  assert.equal(!other.ok && other.refusal, "wrong-org");
  const old = runPricedCompare(pricedScaffold());
  assert.ok(old.ok && old.comparison.notes.some((n) => /records no org/.test(n)));
});

// ── Both sides through their stores: an unreadable side is a NAMED refusal, a legacy one a stated note ──

test("priced door — a CORRUPT etalon is a refusal naming the file (it used to escape as a raw JSON exception)", () => {
  const s = pricedScaffold();
  writeFileSync(s.paths.baselineFile("demo", "priced", "etalon"), '{ "version": 1, "products": [');
  const r = runPricedCompare(s);
  assert.equal(!r.ok && r.refusal, "unreadable-baseline");
  assert.match(!r.ok ? r.message : "", /etalon\.json cannot be read: etalon\.json is not valid JSON/);
});

test("priced door — an UNPUBLISHED sweep is not compared; a LEGACY one is, and the comparison says so", () => {
  const s = pricedScaffold();
  // The pre-store sweep the scaffold writes is legacy: compared, with the gap in the notes.
  const legacy = runPricedCompare(s);
  assert.ok(legacy.ok && legacy.comparison.notes.some((n) => /predates published results/.test(n)));

  // The same record written by the store and never published: the writer died, nothing is compared.
  const out = beginRunResult(s.paths.reportDir(s.fromRun));
  out.record(JSON.parse(readFileSync(s.paths.reportFile(s.fromRun, "report.json"), "utf-8")) as Record<string, unknown>);
  const unpublished = runPricedCompare(s);
  assert.equal(!unpublished.ok && unpublished.refusal, "unpublished-run");
  assert.match(!unpublished.ok ? unpublished.message : "", /never published/);

  out.publish({ kind: "bulk-sweep", runId: s.fromRun });
  const published = runPricedCompare(s);
  assert.ok(published.ok && !published.comparison.notes.some((n) => /predates/.test(n)), "a published sweep carries no legacy note");
});

// ══════════════════════════════════════════════════════════
// ── One fixture, two paths, one decision ───────────────────
// ══════════════════════════════════════════════════════════
//
// The inline etalon refused a discounted run and marked a persona; the offline compare knew neither, and both
// compared a quantity-3 line against a quantity-1 etalon. Both now ask `judgePriceContext` through
// `comparePriced`. These pin that the SAME etalon and the SAME measured product get the same answer either way.

/** An etalon frozen under `frozen`, and a sweep that priced A at 90 under `ran` — the files both paths read. */
function contextScaffold(frozen: PriceContext | undefined, ran: PriceContext) {
  const s = pricedScaffold();
  const etalon = JSON.parse(readFileSync(s.paths.baselineFile("demo", "priced", "etalon"), "utf-8")) as PricedBaseline;
  if (frozen) etalon.products[0]!.context = frozen;
  else delete etalon.products[0]!.context;
  writeFileSync(s.paths.baselineFile("demo", "priced", "etalon"), JSON.stringify(etalon));
  const report = JSON.parse(readFileSync(s.paths.reportFile(s.fromRun, "report.json"), "utf-8")) as {
    outcomes: Array<{ prices: { contexts: Record<string, PriceContext> } }>;
  };
  report.outcomes[0]!.prices.contexts = { A: ran };
  writeFileSync(s.paths.reportFile(s.fromRun, "report.json"), JSON.stringify(report));
  return s;
}

/** Both paths' decision, in the words they share: compared and failed, compared and clean, or not compared. */
function bothPaths(frozen: PriceContext | undefined, ran: PriceContext) {
  const s = contextScaffold(frozen, ran);
  const offline = runPricedCompare(s);
  assert.ok(offline.ok);
  const offlineSays = !offline.comparison.comparable ? "not compared" : offline.verdict.verdict === "REGRESSION" ? "failed" : "clean";
  const inline = etalonChecks({
    paths: s.paths,
    org: "demo",
    label: "etalon",
    lines: [{ productCode: "A", quantity: 1, unitPrice: 100, netUnitPrice: 90, totalPrice: 90 }],
    book: new Map(),
    epsilon: 0.005,
    chosen: ["A"],
    pricebook: "Standard",
    context: { A: ran },
  });
  const inlineSays = inline.some((c) => c.status === "FAIL")
    ? "failed"
    : inline.some((c) => /NOT COMPARABLE/.test(c.actual ?? ""))
      ? "not compared"
      : "clean";
  return { offlineSays, inlineSays, offline, inline };
}

test("context parity — compatible conditions: both paths compare, and both see the price move", () => {
  const r = bothPaths(CLEAN_CART, CLEAN_CART);
  assert.deepEqual([r.offlineSays, r.inlineSays], ["failed", "failed"]);
});

test("context parity — a discounted run: NOT compared on both paths, for the same named reason", () => {
  const r = bothPaths(CLEAN_CART, { ...CLEAN_CART, discountPercent: 10 });
  assert.deepEqual([r.offlineSays, r.inlineSays], ["not compared", "not compared"]);
  assert.match(r.offline.comparison.findings[0]!.note ?? "", /discount differs — the etalon "0", this run "10"/);
  assert.ok(r.inline.some((c) => /discount differs — the etalon "0", this run "10"/.test(c.actual ?? "")));
});

test("context parity — a quantity the offline compare used to ignore: NOT compared on both paths", () => {
  const r = bothPaths(CLEAN_CART, { ...CLEAN_CART, quantity: 3 });
  assert.deepEqual([r.offlineSays, r.inlineSays], ["not compared", "not compared"]);
});

test("context parity — an etalon frozen before contexts were recorded is UNKNOWN on both paths, never a match", () => {
  const r = bothPaths(undefined, CLEAN_CART);
  assert.deepEqual([r.offlineSays, r.inlineSays], ["not compared", "not compared"]);
  assert.match(r.offline.comparison.findings[0]!.note ?? "", /unknown: the etalon does not record its quantity/);
});

test("context parity — a different persona MARKS the rows on both paths and the prices are still compared", () => {
  const r = bothPaths({ ...CLEAN_CART, persona: "admin" }, { ...CLEAN_CART, persona: "seller" });
  assert.deepEqual([r.offlineSays, r.inlineSays], ["failed", "failed"]);
  assert.match(r.offline.comparison.marks.join(" "), /persona: the etalon "admin", this run "seller"/);
  assert.ok(r.inline.some((c) => /persona: the etalon "admin", this run "seller"/.test(c.actual ?? "")));
});

test("context parity — a MIXED set: A compared on both paths; B excluded on both, and never a PASS inline", () => {
  // Review: offline said "B not compared"; inline printed `"B" price matches the etalon — expected 20, actual 999,
  // PASS`, because it read "no finding for B" as a match.
  const two: PriceContext = { ...CLEAN_CART, productsOnQuote: 2 };
  const s = pricedScaffold();
  const etalon = JSON.parse(readFileSync(s.paths.baselineFile("demo", "priced", "etalon"), "utf-8")) as PricedBaseline;
  const line = (code: string, n: number) => ({ productCode: code, quantity: 1, unitPrice: n, netUnitPrice: n, totalPrice: n });
  etalon.products = [
    { code: "A", priced: true, lines: [line("A", 10)], context: two },
    { code: "B", priced: true, lines: [line("B", 20)], context: two },
  ];
  writeFileSync(s.paths.baselineFile("demo", "priced", "etalon"), JSON.stringify(etalon));
  const discounted = { ...two, discountPercent: 10 };
  writeFileSync(
    s.paths.reportFile(s.fromRun, "report.json"),
    JSON.stringify({
      kind: "bulk-sweep",
      runId: s.fromRun,
      currency: "USD",
      pricebook: "Standard",
      fullWidth: true,
      outcomes: [
        { code: "A", prices: { lines: [line("A", 10)], contexts: { A: two } } },
        { code: "B", prices: { lines: [line("B", 999)], contexts: { B: discounted } } },
      ],
    }),
  );
  const offline = runPricedCompare(s);
  assert.ok(offline.ok);
  assert.deepEqual(offline.comparison.products.map((p) => `${p.code}:${p.status}`), ["A:compared", "B:excluded"]);
  assert.equal(offline.verdict.verdict, "PASS", "A matched; B's price was not compared");

  const inline = etalonChecks({
    paths: s.paths,
    org: "demo",
    label: "etalon",
    lines: [line("A", 10), line("B", 999)],
    book: new Map(),
    epsilon: 0.005,
    chosen: ["A", "B"],
    pricebook: "Standard",
    context: { A: two, B: discounted },
  });
  const rowsFor = (code: string) => inline.filter((c) => c.what.startsWith(`"${code}"`));
  assert.deepEqual(rowsFor("A").map((c) => c.status), ["PASS"]);
  assert.deepEqual(rowsFor("B").map((c) => c.status), ["INFO"], "B is never a PASS");
  assert.match(rowsFor("B")[0]!.actual ?? "", /999 — excluded: pricing context incompatible; discount differs/);
});

// The shared writer of a priced comparison (CLI and dashboard): the report says WHICH status the etalon has, and
// every product's standing — a match against a candidate must never read as "the prices are right".
test("writePricedCompareResult — the published report names the etalon's status and each product's standing", async () => {
  const { writePricedCompareResult } = await import("./priced-compare");
  const { readRunResult } = await import("./run-result-store");
  const s = pricedScaffold();
  const run = runPricedCompare(s);
  assert.equal(run.ok, true);
  if (!run.ok) return;
  const rendered: Array<Parameters<Parameters<typeof writePricedCompareResult>[0]["renderHtml"]>[0]> = [];
  const out = writePricedCompareResult({
    paths: s.paths,
    profile: { org: "demo" },
    run,
    fromRun: s.fromRun,
    startedAt: Date.now(),
    renderHtml: (r) => {
      rendered.push(r);
      return "<html></html>";
    },
  });
  const read = readRunResult(s.paths, out.runId);
  assert.equal(read.state, "ok");
  if (read.state !== "ok") return;
  const report = read.value as Record<string, unknown>;
  assert.equal(report["baselineStatus"], "unrecorded", "the scaffold's etalon records no status — said, never assumed approved");
  assert.deepEqual((report["products"] as Array<{ code: string; status: string }>).map((p) => [p.code, p.status]), [["A", "compared"]]);
  // The status is its own field now, rendered as its own row — never assumed approved.
  assert.equal(rendered[0]?.approval, "unrecorded");
  assert.equal(rendered[0]?.reference.label, 'snapshot "etalon"');
  // The price table is built from the comparison's own standing per product, figure by figure.
  assert.ok((rendered[0]?.prices ?? []).length > 0, "a compared product has price rows");
  assert.ok((rendered[0]?.prices ?? []).every((p) => p.product === "A" && (p.result === "unchanged" || p.result === "changed")));
});

// Measured 2026-10-15 on a real sweep: a quantity change and a product with no prices each printed "PRICES
// UNCHANGED" with 1 of 2 products compared. The verdict stays (a NOT_COMPARABLE row does not fail it); the
// headline must carry the coverage.
test("pricedCoverage — a headline over fewer products than the comparison holds says how many it speaks for", () => {
  const all = pricedCoverage({ products: [{ code: "A", status: "compared" }, { code: "B", status: "compared" }] });
  assert.deepEqual(all, { compared: 2, total: 2, note: null });
  const half = pricedCoverage({
    products: [
      { code: "A", status: "compared" },
      { code: "B", status: "excluded", reasons: ["quantity differs"] },
      { code: "C", status: "unmeasured" },
      { code: "D", status: "not-attempted" },
    ],
  });
  assert.deepEqual([half.compared, half.total], [1, 4]);
  assert.match(half.note ?? "", /only 1 of 4 product\(s\) compared/);
});

// The price table a business reader reads: one row per product and figure, with a result that never calls an
// excluded or unpriced product a match.
test("pricedPriceRows — unchanged, changed, conditions differ, no price: four results, never a silent match", () => {
  const line = (code: string, price: number) => ({ productCode: code, quantity: 1, unitPrice: price, listPrice: price, netUnitPrice: price, totalPrice: price, currencyIsoCode: "USD" });
  const ctx = { currency: "USD", pricebook: "Standard", quantity: 1, discountPercent: 0, attributes: {}, sellingModel: "Monthly", productsOnQuote: 1 };
  const baseline = {
    products: ["A", "B", "C", "D"].map((code, i) => ({ code, priced: true, lines: [line(code, 4 + i / 10)], context: ctx })),
  } as unknown as Parameters<typeof pricedPriceRows>[0]["baseline"];
  const products = [
    { code: "A", priced: true, lines: [line("A", 4)] },
    { code: "B", priced: true, lines: [line("B", 4.2)] },
    { code: "C", priced: true, lines: [line("C", 4.2)] },
    { code: "D", priced: false, lines: [] },
  ] as unknown as Parameters<typeof pricedPriceRows>[0]["products"];
  const comparison = {
    products: [
      { code: "A", status: "compared" },
      { code: "B", status: "compared" },
      { code: "C", status: "excluded", reasons: ["pricing context incompatible", "quantity differs"] },
      { code: "D", status: "unmeasured", reasons: ["attempted and not measured"] },
    ],
  } as unknown as Parameters<typeof pricedPriceRows>[0]["comparison"];
  const rows = pricedPriceRows({ baseline, products, comparison }, 0.005);
  const unit = (code: string) => rows.find((r) => r.product === code && r.metric === "unitPrice")!;
  assert.deepEqual([unit("A").result, unit("A").change], ["unchanged", 0]);
  assert.deepEqual([unit("B").result, unit("B").baseline, unit("B").current, unit("B").change], ["changed", 4.1, 4.2, 0.1]);
  assert.deepEqual([unit("C").result, unit("C").reason], ["not-compared", "pricing context incompatible; quantity differs"]);
  assert.equal(unit("D").result, "not-received");
  assert.equal(unit("D").current, undefined, "no price is absent, never 0");
  assert.equal(unit("A").currency, "USD");
  assert.deepEqual(
    pricedConditions(baseline as never).map((c) => `${c.label}=${c.value}`),
    ["Price book=Standard", "Currency=USD", "Selling model=Monthly", "Quantity=1", "Discount %=0", "Products per quote=1"],
  );
});
