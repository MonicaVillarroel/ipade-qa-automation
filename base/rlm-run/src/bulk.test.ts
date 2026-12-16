import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type CatalogRows, type EngagementPaths, type OrgProfile } from "@rlm/contracts";
import { writeCapture, type CaptureInput } from "@rlm/discovery";
import { OperationLocks, OrgConnection, type AuthStrategy } from "@rlm/infra";
import { defaultNamingPolicy, STANDARD_STEPS, UI_STEPS } from "@rlm/runtime";
import type { FlowScenario, QuoteRunRequest, QuoteRunResult } from "./quote-run";
import {
  batches,
  runBulkSweep,
  sweepWidth,
  type BulkSweepRequest,
  buildSweepUnits,
  formatGroupFlag,
  handPickedSelection,
  parseGroupFlag,
  readAddressPool,
  scenarioPrices,
  unitLabel,
  writeBulkSweepReport,
  type BulkProductOutcome,
  type BulkSweepResult,
} from "./bulk";
import { readSweepResult } from "./run-result-store";
import type { FlowStep, ProductChoice } from "@rlm/runtime";

// ══════════════════════════════════════════════════════════
// ── The hand-picked set, and every way it is refused ───────
// ══════════════════════════════════════════════════════════
//
// Tested here rather than through the route because these are the refusals a wide CLI run reaches:
// `--pbe` takes arbitrary ids, and the browser's picker CANNOT produce a mixed-currency set on this
// engagement's org — measured, 325 of 325 entries resolve to USD, because the picker chooses one entry
// per product in the product's OWN currency. So the UI guard is defence in depth and the ENGINE guard
// is the one with a reachable failure mode. A live POST would have "tested" it by risking two records
// in a client-facing org; this proves it for free, and permanently.

const BOOK = "01shm000000BookAAA";
const OTHER_BOOK = "01shm000000BookBBB";

const model = (id: string, name: string, type: string) => ({
  Id: id,
  Name: name,
  SellingModelType: type,
});

const pbe = (
  id: string,
  code: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  Id: id,
  Product2Id: `01thm${code}`,
  "Product2.ProductCode": code,
  Pricebook2Id: BOOK,
  "Pricebook2.Name": "Standard Price Book",
  CurrencyIsoCode: "USD",
  UnitPrice: 30.95,
  IsActive: true,
  ProductSellingModelId: "0jphmEVERGREEN",
  ...over,
});

const rows = (entries: Array<Record<string, unknown>>): CatalogRows =>
  ({
    pbes: entries,
    sellingModels: [model("0jphmEVERGREEN", "Monthly", "Evergreen")],
  }) as unknown as CatalogRows;

test("handPicked — the chosen entries become the set, and it claims NO width", () => {
  const out = handPickedSelection(rows([pbe("01u1", "AAA-1"), pbe("01u2", "BBB-2")]), ["01u1", "01u2"], BOOK);
  assert.ok(!("refused" in out), "a clean pick is not refused");
  if ("refused" in out) return;
  assert.equal(out.chosen.length, 2);
  assert.deepEqual(
    out.chosen.map((c) => c.code).sort(),
    ["AAA-1", "BBB-2"],
  );
  assert.equal(out.currency, "USD");
  assert.equal(out.pricebook, "Standard Price Book");
  // The whole point of the nullable: 2 ticked boxes say nothing about the catalog's width, so
  // `fullWidth` must not be derivable from this. A 0 or a copy of the count would both compare.
  assert.equal(out.available, null);
  assert.match(out.because, /chosen by hand/);
});

test("handPicked — a duplicate id is one product, not two", () => {
  const out = handPickedSelection(rows([pbe("01u1", "AAA-1")]), ["01u1", "01u1", "01u1"], BOOK);
  assert.ok(!("refused" in out));
  if ("refused" in out) return;
  // Otherwise a double-submitted form would sweep the same product twice and the accounting would
  // report an attempted count nobody asked for.
  assert.equal(out.chosen.length, 1);
});

test("handPicked — an id absent from the capture REFUSES the whole set", () => {
  const out = handPickedSelection(rows([pbe("01u1", "AAA-1")]), ["01u1", "01uMISSING"], BOOK);
  assert.ok("refused" in out, "a missing id is refused, never dropped");
  if (!("refused" in out)) return;
  // Named, because "one product was quietly skipped" is indistinguishable from success in a summary
  // that then reports N-1 of N-1 passing.
  assert.match(out.refused, /01uMISSING/);
  assert.match(out.refused, /re-run discovery/i);
});

test("handPicked — entries from another price book REFUSE, and BOTH books are named", () => {
  const out = handPickedSelection(
    rows([pbe("01u1", "AAA-1"), pbe("01u2", "BBB-2", { Pricebook2Id: OTHER_BOOK, "Pricebook2.Name": "Partner Book" })]),
    ["01u1", "01u2"],
    BOOK,
  );
  assert.ok("refused" in out);
  if (!("refused" in out)) return;
  assert.match(out.refused, /Partner Book/);
  assert.match(out.refused, /1 of 2/);
});

test("handPicked — a set spanning two currencies REFUSES, with the spread", () => {
  const out = handPickedSelection(
    rows([pbe("01u1", "AAA-1"), pbe("01u2", "BBB-2", { CurrencyIsoCode: "CAD" }), pbe("01u3", "CCC-3")]),
    ["01u1", "01u2", "01u3"],
    BOOK,
  );
  assert.ok("refused" in out, "a quote has one currency and an etalon is compared within one");
  if (!("refused" in out)) return;
  assert.match(out.refused, /2 currencies/);
  assert.match(out.refused, /2 USD/);
  assert.match(out.refused, /1 CAD/);
});

test("handPicked — an empty pick is refused rather than treated as 'select by role'", () => {
  const out = handPickedSelection(rows([pbe("01u1", "AAA-1")]), [], BOOK);
  assert.ok("refused" in out);
});

test("handPicked — a currency mismatch is caught wherever it sits in the list", () => {
  // Order independence: the refusal must not depend on the odd one out being first or last, which is
  // what a "compare each against the previous" implementation would give.
  for (const order of [
    ["01uCAD", "01u1", "01u2"],
    ["01u1", "01uCAD", "01u2"],
    ["01u1", "01u2", "01uCAD"],
  ]) {
    const out = handPickedSelection(
      rows([pbe("01u1", "AAA-1"), pbe("01u2", "BBB-2"), pbe("01uCAD", "CAD-9", { CurrencyIsoCode: "CAD" })]),
      order,
      BOOK,
    );
    assert.ok("refused" in out, `order ${order.join(",")} must refuse`);
  }
});

// ══ scenarioPrices — the refusal that stops a sweep pricing nothing ══

const steps = [
  { id: "1", provides: [] },
  { id: "2", provides: [] },
  { id: "5", provides: ["lineIds"] },
] as unknown as readonly FlowStep[];

test("scenarioPrices — a scenario reaching the pricing step prices", () => {
  assert.equal(scenarioPrices({ name: "x", steps: ["1", "2", "5"] } as never, steps), true);
});

test("scenarioPrices — one that stops before it does NOT", () => {
  // This is the measured defect: `create-quote` runs 1·2, so a sweep of it passed every product and
  // priced none. The browser defaulted to it BY POSITION while the CLI defaulted by name.
  assert.equal(scenarioPrices({ name: "create-quote", steps: ["1", "2"] } as never, steps), false);
});

test("scenarioPrices — no steps means EVERY step, so it prices", () => {
  assert.equal(scenarioPrices({ name: "all" } as never, steps), true);
  assert.equal(scenarioPrices({ name: "all", steps: [] } as never, steps), true);
});

test("batches — order is preserved and the last group is the remainder", () => {
  assert.deepEqual(batches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  // A zero or negative size would divide by nothing and loop forever; it is clamped to 1.
  assert.deepEqual(batches([1, 2], 0), [[1], [2]]);
});

// ══════════════════════════════════════════════════════════
// ── A CRASHED product is COUNTED, not quietly dropped ─────
// ══════════════════════════════════════════════════════════
//
// `counts.attempted` is `outcomes.length`, so a row removed before it gets here leaves the sweep's own
// arithmetic agreeing with itself: `accountingHolds` cannot catch what never entered the total. The UI
// Bulk loop used to drop a product whose run crashed before it had a `runId`, and the report then read
// `2 product(s) — 2 passed, 0 failed` for a sweep of three.
//
// Both halves are asserted together, for the same reason `report-routing.test.ts` states: a test for
// the count alone would also pass on an implementation that FABRICATED a section for the crashed
// product by reading the reports root — which is the other way this goes wrong.

function sweepOf(outcomes: BulkProductOutcome[]): {
  result: BulkSweepResult;
  sections: Array<Record<string, unknown>>;
} {
  const root = mkdtempSync(join(tmpdir(), "rlm-bulk-"));
  // ── The known-bad sample, planted so the assertion below can actually FAIL ──
  //
  // `reportDir("")` resolves to the reports ROOT. Without the guard the crashed product's section
  // reads THIS file and renders a full report for a run that never happened — a section belonging to
  // nobody, under the crashed product's name. A temp root with nothing in it would let the
  // unguarded code pass for the wrong reason: `read` would return null because the file is missing,
  // not because the code declined to look.
  writeFileSync(join(root, "report.json"), JSON.stringify({ runId: "NOT-THIS-RUN", status: "completed" }));
  let sections: Array<Record<string, unknown>> = [];
  const result = writeBulkSweepReport({
    runId: "20260903-120000-abcdef",
    paths: { reportDir: (id: string) => join(root, id) } as unknown as EngagementPaths,
    profile: { org: "demo" } as unknown as OrgProfile,
    method: "UI",
    now: new Date(0),
    renderBulkHtml: ((_s: unknown, _r: unknown, secs: Array<Record<string, unknown>>) => {
      sections = secs;
      return "<html></html>";
    }) as never,
    outcomes,
    currency: "",
    pricebook: "",
    release: "",
    because: "two products, one of which never got a runId",
    fullWidth: false,
    log: () => {},
  });
  return { result, sections };
}

const outcome = (code: string, runId: string, verdict: BulkProductOutcome["verdict"]) =>
  ({ code, runId, verdict, failures: [] }) as BulkProductOutcome;

test("bulk — a product with NO runId still counts toward attempted, and the totals add up", () => {
  const { result } = sweepOf([
    outcome("A", "20260903-115900-aaaaaa", "PASSED"),
    // The shape the UI Bulk loop now sends for a run that died before its `done` event.
    outcome("B", "", "CRASHED"),
  ]);

  assert.equal(result.counts.attempted, 2, "the crashed product is part of what was swept");
  assert.equal(result.counts.passed, 1);
  assert.equal(result.counts.crashed, 1);
  // The sweep's own tripwire: passed + failed + crashed must equal attempted. It only means something
  // once a dropped row can no longer take BOTH sides of that equation down with it.
  assert.equal(result.accountingHolds, true);
});

test("bulk — the crashed product gets NO section, rather than one read from the reports root", () => {
  const { sections } = sweepOf([
    outcome("A", "20260903-115900-aaaaaa", "PASSED"),
    outcome("B", "", "CRASHED"),
  ]);

  assert.equal(sections.length, 2, "it is still listed — the sweep swept it");
  assert.equal(sections[1]?.["code"], "B");
  assert.equal(sections[1]?.["result"], undefined, "no runId means there is nothing to read back");
});

// ══════════════════════════════════════════════════════════
// ── Units: the isolated default, and the opt-in group ─────
// ══════════════════════════════════════════════════════════
//
// One unit is one quote. A product with no group entry is its own unit — the isolation the file header
// argues for — and products sharing a name become ONE. Order matters: `--pbe` reproduces a failure from a
// report only if the same picks and groups always batch the same way.

const choiceOf = (code: string): ProductChoice =>
  ({ code, pricebookEntryId: `01u${code}`, productId: `01t${code}`, quantity: 1 }) as unknown as ProductChoice;

test("buildSweepUnits — no groups: one unit per product, in the order chosen", () => {
  const units = buildSweepUnits([choiceOf("A"), choiceOf("B")]);
  assert.deepEqual(units.map((u) => [u.group, u.products.map((p) => p.code)]), [[null, ["A"]], [null, ["B"]]]);
});

test("buildSweepUnits — a shared name is ONE unit at its first member's position; other names stay apart", () => {
  const units = buildSweepUnits([choiceOf("A"), choiceOf("B"), choiceOf("C"), choiceOf("D")], {
    "01uB": "x",
    "01uD": "x",
    "01uC": "y",
  });
  assert.deepEqual(
    units.map((u) => [u.group, u.products.map((p) => p.code)]),
    [[null, ["A"]], ["x", ["B", "D"]], ["y", ["C"]]],
  );
  assert.equal(unitLabel(units[1]!), "B + D", "the row's label — not a code, and never looked up as one");
  assert.equal(unitLabel(units[0]!), "A", "a single product's label IS its code");
});

test("buildSweepUnits — a group of ONE is a unit of one, and a name for an id outside the set changes nothing", () => {
  const units = buildSweepUnits([choiceOf("A"), choiceOf("B")], { "01uA": "solo", "01uZ": "solo" });
  assert.deepEqual(units.map((u) => u.products.map((p) => p.code)), [["A"], ["B"]]);
  assert.equal(units[0]!.products.length, 1, "runs isolated — `runBulkSweep` sends the singular pricebookEntryId");
});

// ══ the `--group` flag's wire form — composed and parsed by ONE pair, so they cannot drift ══
//
// A group name is free text. The picker's one-click default is "Quote 1" — a space — and nothing stops an
// operator typing a comma. The composer and the parser are tested TOGETHER, on exactly those names.

test("group flag — composes only PICKED ids, and parses back what it composed, spaces and commas included", () => {
  const A = "01uhm000000AAAAAAA";
  const B = "01uhm000000BBBBBBB";
  const C = "01uhm000000CCCCCCC";
  const Z = "01uhm000000ZZZZZZZ";
  const raw = formatGroupFlag({ [A]: "Quote 1", [B]: "Quote 1", [C]: "a, b", [Z]: "Quote 1" }, [A, B, C]);
  assert.equal(raw, `${A}=Quote 1,${B}=Quote 1,${C}=a, b`);
  assert.deepEqual(parseGroupFlag(raw), { [A]: "Quote 1", [B]: "Quote 1", [C]: "a, b" });
});

test("group flag — nothing grouped is an EMPTY flag, and a pair missing its id or its name is refused by name", () => {
  const A = "01uhm000000AAAAAAA";
  assert.equal(formatGroupFlag(undefined, [A]), "");
  assert.equal(formatGroupFlag({ [A]: "x" }, undefined), "", "no picked set — a role-selected sweep groups nothing");
  assert.equal(formatGroupFlag({ [A]: "" }, [A]), "", "a blank name is 'its own quote', not a group called ''");
  assert.deepEqual(parseGroupFlag(""), {});
  assert.throws(() => parseGroupFlag(A), /is not "id=name"/);
  assert.throws(() => parseGroupFlag("=x"), /is not "id=name"/);
  assert.throws(() => parseGroupFlag(`${A}=`), /is not "id=name"/);
});

// ══ A NAMED address pool that cannot be read refuses the sweep, before any child run ══

const POOL_HEAD = "ServiceStreet,ServiceCity,ServicePostalCode\n";
function poolDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rlm-pool-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("readAddressPool — the union of the named files, each address once (the control)", () => {
  const dir = poolDir({
    "a.csv": `${POOL_HEAD}1 Example Way,Sampletown,00001\n2 Example Way,Sampletown,00001\n`,
    "b.csv": `${POOL_HEAD}2 Example Way,Sampletown,00001\n3 Example Way,Sampletown,00001\n`,
  });
  assert.deepEqual(
    readAddressPool(dir, ["a.csv", "b.csv"]).map((r) => r["ServiceStreet"]),
    ["1 Example Way", "2 Example Way", "3 Example Way"],
  );
});

test("readAddressPool — a missing file refuses, naming it, and says nothing was created", () => {
  const dir = poolDir({});
  assert.throws(() => readAddressPool(dir, ["absent.csv"]), /address pool named for this sweep could not be read \(csv not found: .*absent\.csv\) — nothing was created/);
});

test("readAddressPool — a malformed file refuses, naming the file and the line", () => {
  const dir = poolDir({ "bad.csv": `${POOL_HEAD}"1 Example Way,Sampletown,00001\n` });
  assert.throws(() => readAddressPool(dir, ["bad.csv"]), /could not be read \(.*bad\.csv row 2: a quote is opened and never closed/);
});

test("readAddressPool — a bad SECOND file refuses the whole pool; the good first file is not a pool on its own", () => {
  const dir = poolDir({
    "good.csv": `${POOL_HEAD}1 Example Way,Sampletown,00001\n`,
    "bad.csv": "ServiceStreet,ServiceCity,ServiceStreet\nx,y,z\n",
  });
  assert.throws(() => readAddressPool(dir, ["good.csv", "bad.csv"]), /could not be read \(.*column "ServiceStreet" appears more than once/);
  assert.throws(() => readAddressPool(dir, ["good.csv", "absent.csv"]), /csv not found/);
});

test("source — `runBulkSweep` reads the pool through the one function, before it starts any child run, and catches nothing around it", () => {
  const source = readFileSync(join(__dirname, "bulk.ts"), "utf8");
  const body = source.slice(source.indexOf("export async function runBulkSweep("));
  const pool = body.indexOf("addressPool = readAddressPool(");
  // A child run starts through the sweep's executor (`runQuoteFlow` by default, a browser executor for a UI sweep).
  const child = body.indexOf("return execute({");
  assert.ok(pool > 0, "the sweep reads the pool through `readAddressPool`");
  assert.ok(child > pool, "and only then starts a child run");
  assert.equal(body.slice(0, pool).indexOf("execute({"), -1, "no child run is started above the pool read");
  assert.equal(body.indexOf("readCsvFile("), -1, "no second, unguarded reader of a pool file inside the sweep");
  const line = body.slice(body.lastIndexOf("\n", pool) + 1, body.indexOf("\n", pool));
  assert.doesNotMatch(line, /try|catch/, "the call is not wrapped in something that could swallow the refusal");
  assert.doesNotMatch(body.slice(pool - 200, pool), /try \{\s*$/, "nor does a `try` open just above it");
});

// A NaN size made one EMPTY batch — the whole set vanished, and the sweep's accounting still balanced.
test("batches — a non-finite size throws instead of swallowing the set", () => {
  assert.throws(() => batches(["A", "B"], Number.NaN), /finite/);
  assert.deepEqual(batches(["A", "B", "C"], 2), [["A", "B"], ["C"]]);
});

// ══════════════════════════════════════════════════════════
// ── The sweep itself, on a fake org — one engine for both doors ──
// ══════════════════════════════════════════════════════════
//
// UI Bulk was a loop in the browser over `/api/ui/run`: it ended with the tab, never checked the set for one
// book and one currency, and needed a second route to fold its children into a report. It is now this
// engine with a browser executor per unit — so these pin what that promises: a UI sweep runs ONE unit at a
// time whatever batch it is handed (the ui plane admits one browser per org), every unit goes through the
// executor it was given, and a sweep is ONE numbered run — minted once, and not at all when it is refused.

const SWEEP_PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: true,
  authMethod: "sf-cli",
  writesAllowed: true,
  writesAllowedReason: "unit test",
};

/** A capture of three entries in one book and currency, and an org that answers only what a sweep reads. */
function sweepFixture(catalogExtra: Record<string, unknown[]> = {}) {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-sweep-")));
  const pbes = [pbe("01uhm000000EntA", "A"), pbe("01uhm000000EntB", "B"), pbe("01uhm000000EntC", "C")];
  writeCapture({
    paths,
    org: "demo",
    captureId: "20261014-120000-abc123",
    capturedAt: "2026-10-14T12:00:00.000Z",
    release: "62.0",
    toolVersion: "0.1.0",
    probe: { axes: { pbes: { object: "PricebookEntry", state: "LIVE", rowCount: 3 } }, probeOnly: {} },
    fields: { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} },
    scope: { strategy: "all", productCount: 3, pbeCount: 3, truncated: false, coversAllProducts: true },
    catalog: { pbes, sellingModels: [model("0jphmEVERGREEN", "Monthly", "Evergreen")], ...catalogExtra },
    identity: { index: {}, health: {} },
    context: { pricebookIds: [BOOK], sellingModelIds: [], currencies: ["USD"] },
  } as unknown as CaptureInput);
  const fetchFn: typeof fetch = async (url) => {
    const u = decodeURIComponent(String(url));
    const records = u.includes("OpportunityStage")
      ? [{ ApiName: "Prospecting" }]
      : u.includes("Pricebook2")
        ? [{ Id: BOOK, Name: "Standard Price Book" }]
        : [];
    const body = u.includes("/describe") ? { recordTypeInfos: [] } : { totalSize: records.length, done: true, records };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const auth: AuthStrategy = {
    kind: "sf-cli",
    resolve: async () => ({ accessToken: "tok", instanceUrl: "https://i" }),
    invalidate() {},
  };
  const conn = new OrgConnection(SWEEP_PROFILE, auth, undefined, fetchFn);
  return { paths, conn, ids: pbes.map((p) => p["Id"] as string) };
}

function sweepRequest(f: ReturnType<typeof sweepFixture>, over: Partial<BulkSweepRequest> = {}): BulkSweepRequest {
  return {
    profile: SWEEP_PROFILE,
    paths: f.paths,
    conn: f.conn,
    naming: defaultNamingPolicy,
    standardSteps: STANDARD_STEPS as readonly FlowStep[],
    method: "API",
    now: new Date("2026-10-14T12:00:00Z"),
    runId: "20261014-120000-sweep1",
    runShort: "sweep1",
    pricebookEntryIds: f.ids,
    log: () => {},
    renderHtml: () => "",
    renderBulkHtml: () => "<html></html>",
    locks: new OperationLocks({ ui: 1, data: 4 }),
    ...over,
  };
}

/** An executor that records how many units ran at once, and passes each. */
function countingExecutor() {
  let now = 0;
  const seen = { max: 0, units: [] as string[] };
  const execute = async (unit: QuoteRunRequest): Promise<QuoteRunResult> => {
    now++;
    seen.max = Math.max(seen.max, now);
    seen.units.push(unit.pricebookEntryId ?? "");
    await new Promise((r) => setTimeout(r, 5));
    now--;
    return { verdict: "PASSED", runId: unit.runId, checks: [], ran: [], skipped: {} };
  };
  return { execute, seen };
}

test("runBulkSweep — a UI sweep runs ONE unit at a time, whatever batch it is handed, and says so", async () => {
  const f = sweepFixture();
  const { execute, seen } = countingExecutor();
  const log: string[] = [];
  const result = await runBulkSweep(
    sweepRequest(f, { method: "UI", standardSteps: UI_STEPS as readonly FlowStep[], batchSize: 3, execute, log: (l) => log.push(l) }),
  );
  assert.equal(seen.max, 1, "two browsers on one org's session is what the ui cap of 1 exists to prevent");
  assert.deepEqual(seen.units, f.ids, "every unit went through the executor it was given, in order");
  assert.equal(result.counts.passed, 3);
  assert.ok(log.some((l) => /batch 3 clamped to 1 — the ui plane/.test(l)), log.join("\n"));
});

test("runBulkSweep — a UI sweep by role chooses only products the catalog browser can address; an API sweep keeps its width", async () => {
  // A and B share a catalogued name, so the catalog browser (searched by NAME only) cannot tell them apart;
  // C is the one a person could pick. A single UI run already restricts to C — a UI sweep must not reach
  // past it, or a unit adds whichever twin the search lists first. The API sweep's width is catalog coverage.
  const catalog = {
    products: [
      { Id: "01thmA", Name: "Twin" },
      { Id: "01thmB", Name: "Twin" },
      { Id: "01thmC", Name: "Solo" },
    ],
    categoryProducts: [{ ProductId: "01thmA" }, { ProductId: "01thmB" }, { ProductId: "01thmC" }],
    // Selection by role reads a model's Status and term unit; a hand-picked set does not, so the fixture omits them.
    sellingModels: [{ ...model("0jphmEVERGREEN", "Monthly", "Evergreen"), Status: "Active", PricingTermUnit: "Months" }],
  };
  const byRole = { pricebookEntryIds: [], products: 1 };
  const ui = countingExecutor();
  await runBulkSweep(
    sweepRequest(sweepFixture(catalog), { ...byRole, method: "UI", standardSteps: UI_STEPS as readonly FlowStep[], execute: ui.execute }),
  );
  assert.deepEqual(ui.seen.units, ["01uhm000000EntC"], "the UI sweep ran the one product a person can find by name");
  const api = countingExecutor();
  await runBulkSweep(sweepRequest(sweepFixture(catalog), { ...byRole, execute: api.execute }));
  assert.deepEqual(api.seen.units, ["01uhm000000EntA"], "the API sweep is not narrowed by a UI limitation");
});

test("runBulkSweep — an API sweep still runs its batch concurrently, up to the data plane's cap", async () => {
  const f = sweepFixture();
  const { execute, seen } = countingExecutor();
  await runBulkSweep(sweepRequest(f, { batchSize: 3, execute }));
  assert.equal(seen.max, 3);
});

test("runBulkSweep — ONE Test Run # per sweep, minted by the sweep and recorded in its report", async () => {
  const f = sweepFixture();
  const { execute } = countingExecutor();
  let minted = 0;
  const result = await runBulkSweep(sweepRequest(f, { execute, mintTestRunNumber: () => `TR${++minted}` }));
  assert.equal(minted, 1, "not one per unit");
  assert.equal(result.testRunNumber, "TR1");
  // The default is the engagement's own sequence — the CLI passed nothing and its sweeps carried no number.
  const g = sweepFixture();
  const byDefault = await runBulkSweep(sweepRequest(g, { execute: countingExecutor().execute }));
  assert.match(byDefault.testRunNumber ?? "", /^TR\d+$/);
});

test("runBulkSweep — a refused sweep burns no Test Run #", async () => {
  const f = sweepFixture();
  let minted = 0;
  const result = await runBulkSweep(
    sweepRequest(f, {
      scenario: { name: "no-pricing", steps: ["1"] } as unknown as FlowScenario,
      mintTestRunNumber: () => `TR${++minted}`,
    }),
  );
  assert.equal(result.counts.attempted, 0);
  assert.equal(minted, 0);
});

test("runBulkSweep — the sweep records the build it ran on, so an etalon frozen from it can say which code priced it", async () => {
  const f = sweepFixture();
  const result = await runBulkSweep(sweepRequest(f, { execute: countingExecutor().execute, buildSha: "c299b8a" }));
  const read = readSweepResult(f.paths, result.runId);
  assert.equal(read.state, "ok");
  if (read.state === "ok") assert.equal(read.value.buildSha, "c299b8a");
});

// The production path's Test Run#, not an injected one: when no number can be given, the operator is TOLD — in
// the run's own log — rather than the report silently carrying none.
test("runBulkSweep — when the engagement cannot give a Test Run#, the run log says why and the sweep still runs", async () => {
  const f = sweepFixture();
  const { mkdirSync: md, writeFileSync: wf } = await import("node:fs");
  const { join: j } = await import("node:path");
  // A FILE where the reservations directory belongs: no number can be reserved.
  md(f.paths.stateDir(), { recursive: true });
  wf(j(f.paths.stateDir(), "testrun-allocated"), "not a directory");
  const lines: string[] = [];
  const result = await runBulkSweep(sweepRequest(f, { execute: countingExecutor().execute, log: (l) => lines.push(l) }));
  assert.equal(result.counts.passed > 0, true, "the run itself is not failed by a missing label");
  assert.ok(lines.some((l) => /no Test Run# for this run — could not reserve one/.test(l)), lines.join("\n"));
  const read = readSweepResult(f.paths, result.runId);
  assert.equal(read.state === "ok" && "testRunNumber" in read.value, false);
});

test("sweepWidth — the one width the route announces and the sweep runs: never wider than the cap", () => {
  assert.deepEqual(sweepWidth(undefined, 1), { asked: 1, size: 1 }, "ui default: one at a time, no clamp to report");
  assert.deepEqual(sweepWidth(undefined, 3), { asked: 3, size: 3 }, "an org at 3 runs 3 unasked");
  assert.deepEqual(sweepWidth(2, 3), { asked: 2, size: 2 }, "a smaller batch is honoured");
  assert.deepEqual(sweepWidth(9, 3), { asked: 9, size: 3 }, "a wider one is clamped — asked stays, so the clamp is said");
  assert.deepEqual(sweepWidth(undefined, 100), { asked: 5, size: 5 }, "the data plane's unasked default stays 5");
});
