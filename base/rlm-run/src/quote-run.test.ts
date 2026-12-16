import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type OrgProfile, type PriceContext, type PricedBaseline } from "@rlm/contracts";
import { OperationLocks, OrgConnection, RecoveryLedger, type AuthStrategy } from "@rlm/infra";
import { defaultNamingPolicy, STANDARD_STEPS, type ChainCheck, type FlowStep, type ProductChoice } from "@rlm/runtime";
import { PRICED_AXIS } from "@rlm/baseline";
import { etalonChecks, priceContextsOf } from "./etalon";
import {
  cleanupStatusOf,
  confirmChoicesLive,
  decideRunVerdict,
  planeFor,
  runQuoteFlow,
  type LiveEntryRow,
  type QuoteRunRequest,
} from "./quote-run";

// ══════════════════════════════════════════════════════════
// ── The verdict is a claim about the CHECKS ────────────────
// ══════════════════════════════════════════════════════════
//
// `PASSED` used to be set by control flow: the flow returned and nothing threw. Checks appended AFTER
// the flow — the priced-etalon comparison — could therefore FAIL while the run reported `✓ PASSED` and
// exited 0. The report was honest the whole time (`stepResultsOf` derives a step's status from its
// checks), which is what made the disagreement hard to see: the file said failed, the exit code said
// fine, and every caller reads the exit code.
//
// These tests are the reason the fix is a function rather than an `if` at the append site: a pure
// aggregation can be exercised offline, in both directions, without an org.

const check = (
  status: ChainCheck["status"],
  what: string,
  extra: Partial<ChainCheck> = {},
): ChainCheck => ({ step: "5", what, status, ...extra });

test("decideRunVerdict — a FAIL appended after the flow overturns PASSED", () => {
  const decided = decideRunVerdict("PASSED", [
    check("PASS", "quote priced"),
    check("FAIL", '"A-CODE" price matches the etalon "priced-etalon"', {
      expected: "8.7",
      actual: "9.99",
    }),
  ]);
  assert.equal(decided.verdict, "FAILED", "a failed check cannot sit beside a green verdict");
  assert.ok(decided.error, "and the run carries a reason, so the report and the CLI both name it");
});

test("decideRunVerdict — the message names the step, the check and both numbers", () => {
  // Actionability is the point: this string is what the CLI prints and what the report's `error` field
  // carries, so "something failed" would leave a reader to open two files to learn what.
  const { error } = decideRunVerdict("PASSED", [
    check("FAIL", '"A-CODE" price matches the etalon "priced-etalon"', {
      expected: "8.7",
      actual: "9.99",
    }),
  ]);
  assert.match(error ?? "", /step 5/);
  assert.match(error ?? "", /price matches the etalon/);
  assert.match(error ?? "", /8\.7/);
  assert.match(error ?? "", /9\.99/);
});

test("decideRunVerdict — INFO never fails a run, so NOT COMPARABLE stays a PASS", () => {
  // The etalon's refusals are all INFO: no baseline frozen yet, several and none named. None of them is
  // a defect FOUND, and turning them red would make the honest refusal the loudest thing in the report —
  // which is how a suite gets switched off.
  const decided = decideRunVerdict("PASSED", [
    check("PASS", "quote priced"),
    check("INFO", "priced etalon comparison", { actual: "NOT COMPARABLE — no etalon frozen yet" }),
  ]);
  assert.equal(decided.verdict, "PASSED");
  assert.equal(decided.error, undefined);
});

test("decideRunVerdict — a verdict that is already non-green is never re-decided", () => {
  // Each of these carries its own reason and its own exit code, and none of them is a false PASS:
  // STOPPED is a decision somebody made (exit 130), REFUSED created nothing, FAILED already says why.
  // Re-deciding them would overwrite the reason a reader needs with a generic one.
  const failing = [check("FAIL", "something failed")];
  for (const reached of ["FAILED", "STOPPED", "REFUSED", "PLANNED"] as const) {
    const decided = decideRunVerdict(reached, failing);
    assert.equal(decided.verdict, reached, `${reached} must survive the check aggregation`);
    assert.equal(decided.error, undefined, `${reached} keeps its own reason`);
  }
});

// ══════════════════════════════════════════════════════════
// ── The defect itself, reproduced offline end to end ───────
// ══════════════════════════════════════════════════════════
//
// Not a hand-built FAIL row: the REAL `etalonChecks` reading a REAL frozen baseline off disk, which is
// the only post-flow check that exists today and the one that produced the false PASS. Both directions
// are asserted, because a test that only proves the red case cannot show that the same mechanism still
// returns green — the positive control this project requires of every audit.

/** A clean cart, as a sweep unit records it — and as each run below states its own, unless a test varies it. */
const CLEAN_CART: PriceContext = {
  currency: "XTS",
  pricebook: "Standard",
  quantity: 1,
  discountPercent: 0,
  attributes: {},
  sellingModel: "Monthly",
  productsOnQuote: 1,
};
/** This run's context for one product — `etalonChecks` judges it against the etalon's (`judgePriceContext`). */
const ranWith = (code: string, over: Partial<PriceContext> = {}) => ({ context: { [code]: { ...CLEAN_CART, ...over } } });

function frozenAt(
  price: number,
  currency = "XTS",
  persona?: string,
): {
  paths: ReturnType<typeof engagementPaths>;
  org: string;
  label: string;
} {
  const root = mkdtempSync(join(tmpdir(), "rlm-verdict-"));
  const paths = engagementPaths(root);
  const org = "an-org";
  const label = "priced-etalon";
  mkdirSync(paths.baselinesDir(org, "priced"), { recursive: true });
  const baseline: PricedBaseline = {
    version: 1,
    label,
    org,
    release: "v67.0",
    fromRun: "a-sweep",
    frozenAt: "2026-01-01T00:00:00.000Z",
    frozenBy: "a-test",
    epsilon: 0.005,
    // `XTS` and `XTP` are the ISO 4217 codes RESERVED for testing. Real currency codes here would read
    // as a fact about some org's configuration; these can only be about the comparison.
    currency,
    pricebook: "Standard",
    because: "one product, so the comparison has exactly one row",
    ...(persona ? { persona } : {}),
    products: [
      {
        code: "A-CODE",
        priced: true,
        lines: [{ productCode: "A-CODE", netUnitPrice: price, currencyIsoCode: currency }],
        context: { ...CLEAN_CART, currency, ...(persona ? { persona } : {}) },
      },
    ],
  };
  writeFileSync(paths.baselineFile(org, "priced", label), JSON.stringify(baseline));
  return { paths, org, label };
}

test("the etalon's own FAIL reaches the verdict — the false PASS, reproduced without an org", () => {
  const { paths, org, label } = frozenAt(8.7);
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: 9.99, currencyIsoCode: "XTS" }],
    book: new Map([["A-CODE", 8.7]]),
    epsilon: 0.005,
    ...ranWith("A-CODE"),
  });
  assert.equal(checks.filter((c) => c.status === "FAIL").length, 1, "the etalon disagrees");
  assert.equal(
    decideRunVerdict("PASSED", checks).verdict,
    "FAILED",
    "and the run it belongs to is no longer green",
  );
});

// ══════════════════════════════════════════════════════════
// ── The two things that are NOT COMPARABLE, not regressions ──
// ══════════════════════════════════════════════════════════

test("a run in another currency is NOT COMPARABLE, and does not fail the run", () => {
  // The deadlock this breaks, measured: a collection in a second currency priced every product fine and
  // was then reported as failing against the only etalon on disk, which is in the first currency. The
  // freeze refused — correctly — so no etalon for the second currency could ever be created. Both halves
  // were produced by comparing two different questions.
  const { paths, org, label } = frozenAt(8.7, "XTS");
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: 11.4, currencyIsoCode: "XTP" }],
    book: new Map([["A-CODE", 11.4]]),
    epsilon: 0.005,
    ...ranWith("A-CODE", { currency: "XTP" }),
  });
  assert.equal(checks.length, 1, "one honest refusal, not a row per product");
  assert.equal(checks[0]!.status, "INFO");
  assert.match(checks[0]!.actual ?? "", /NOT COMPARABLE/);
  assert.match(checks[0]!.actual ?? "", /XTP/, "the run's currency, as its context states it");
  assert.match(checks[0]!.actual ?? "", /XTS/, "and the etalon's own");
  assert.equal(
    decideRunVerdict("PASSED", checks).verdict,
    "PASSED",
    "a run that could not compare has not found a defect",
  );
});

test("the SAME currency still compares — the positive control for the currency guard", () => {
  // Without this, the guard could refuse everything and both tests above would still look right.
  const { paths, org, label } = frozenAt(8.7, "XTS");
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: 9.99, currencyIsoCode: "XTS" }],
    book: new Map([["A-CODE", 8.7]]),
    epsilon: 0.005,
    ...ranWith("A-CODE"),
  });
  assert.equal(checks.filter((c) => c.status === "FAIL").length, 1, "same currency → a real comparison");
});

test("a discounted run is NOT COMPARABLE against an undiscounted etalon", () => {
  // A discounted net measured against a clean etalon reports a regression the engine did not cause. The etalon
  // now records the discount it was frozen at, and the ONE judgement both comparison paths share refuses the pair.
  const { paths, org, label } = frozenAt(8.7, "XTS");
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: 5.53, currencyIsoCode: "XTS" }],
    book: new Map([["A-CODE", 8.7]]),
    epsilon: 0.005,
    ...ranWith("A-CODE", { discountPercent: 36.47 }),
  });
  assert.equal(checks[0]!.status, "INFO");
  assert.match(checks[0]!.actual ?? "", /NOT COMPARABLE/);
  assert.match(checks[0]!.actual ?? "", /discount differs — the etalon "0", this run "36\.47"/);
  assert.equal(decideRunVerdict("PASSED", checks).verdict, "PASSED");
});

test("a ZERO discount is not a discount — it must still compare", () => {
  // `0` and absent mean the same thing here, and a truthiness test would have made them differ: a run
  // that explicitly applied no discount would then be refused, silently losing price coverage.
  const { paths, org, label } = frozenAt(8.7, "XTS");
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: 8.7, currencyIsoCode: "XTS" }],
    book: new Map([["A-CODE", 8.7]]),
    epsilon: 0.005,
    ...ranWith("A-CODE", { discountPercent: 0 }),
  });
  assert.equal(checks.filter((c) => c.status === "INFO" && /NOT COMPARABLE/.test(c.actual ?? "")).length, 0);
  assert.equal(decideRunVerdict("PASSED", checks).verdict, "PASSED");
});

test("the same path returns green when the etalon agrees — the positive control", () => {
  const { paths, org, label } = frozenAt(8.7);
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: 8.7, currencyIsoCode: "XTS" }],
    book: new Map([["A-CODE", 8.7]]),
    epsilon: 0.005,
    ...ranWith("A-CODE"),
  });
  assert.equal(checks.filter((c) => c.status === "FAIL").length, 0);
  assert.equal(decideRunVerdict("PASSED", checks).verdict, "PASSED");
});

// ══════════════════════════════════════════════════════════
// ── The persona axis: MARKED, never silently assumed ───────
// ══════════════════════════════════════════════════════════

const personaRows = (checks: ReturnType<typeof etalonChecks>) =>
  checks.filter((c) => c.what.startsWith("pricing context vs") && /persona/.test(c.actual ?? ""));
const run = (frozenAs: string | undefined, ranAs: string | undefined, price = 8.7) => {
  const { paths, org, label } = frozenAt(8.7, "XTS", frozenAs);
  return etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: price, currencyIsoCode: "XTS" }],
    book: new Map([["A-CODE", 8.7]]),
    epsilon: 0.005,
    ...ranWith("A-CODE", ranAs ? { persona: ranAs } : {}),
  });
};

test("persona — the SAME persona on both sides adds no row: the positive control", () => {
  assert.equal(personaRows(run("seller", "seller")).length, 0);
});

test("persona — neither side recorded one (an engagement with no personas): no row, exactly as before", () => {
  assert.equal(personaRows(run(undefined, undefined)).length, 0);
});

test("persona — a DIFFERENT persona is named in a row of its own, and the prices are STILL compared", () => {
  const checks = run("admin", "seller", 9.99);
  const [row] = personaRows(checks);
  assert.ok(row, "the difference must be stated");
  assert.equal(row.status, "INFO", "a persona difference informs; it is not itself a failure");
  assert.match(row.actual ?? "", /persona: the etalon "admin", this run "seller" — prices still compared/);
  assert.equal(checks.filter((c) => c.status === "FAIL").length, 1, "the price comparison still ran and still fails");
  assert.equal(checks[0], row, "stated BEFORE the rows it qualifies");
});

test("persona — known on one side only: INERT on this axis, and it says which side is silent", () => {
  assert.match(personaRows(run(undefined, "seller"))[0]?.actual ?? "", /persona not compared: the etalon records none/);
  assert.match(personaRows(run("admin", undefined))[0]?.actual ?? "", /persona not compared: this run records none/);
});

// ══════════════════════════════════════════════════════════
// ── INTERRUPTED is not overturned by its own partial checks ──
// ══════════════════════════════════════════════════════════
//
// A run the org interrupted carries whatever checks the steps managed before the session went. Those
// are the partial record of a run that did not finish, not evidence about the product — so the
// aggregation must leave the verdict alone. Only PASSED may be overturned.

test("decideRunVerdict — INTERRUPTED survives a FAIL among its partial checks", () => {
  const decided = decideRunVerdict("INTERRUPTED", [
    check("PASS", "account created"),
    check("FAIL", "quote total", { expected: "100", actual: "0" }),
  ]);
  assert.equal(decided.verdict, "INTERRUPTED", "an infrastructure event must not become a product FAIL");
  assert.equal(decided.error, undefined);
});

test("decideRunVerdict — every non-PASSED verdict is returned untouched", () => {
  // Stated as a set rather than one case: the rule is "only PASSED is overturned", and a new verdict
  // added later should be covered by the rule instead of by whoever remembers this test.
  for (const v of ["FAILED", "STOPPED", "INTERRUPTED", "REFUSED", "PLANNED"] as const) {
    assert.equal(decideRunVerdict(v, [check("FAIL", "something")]).verdict, v);
  }
});

// ══════════════════════════════════════════════════════════
// ── A queued run touches the org NOT AT ALL ────────────────
// ══════════════════════════════════════════════════════════
//
// The slot is taken before step 1. These tests hold the slot and watch the org: a run that is
// queued must make ZERO requests — not the headroom read, not the gate query — and a Stop while it
// waits must end it STOPPED with nothing created. The fake connection is a real `OrgConnection` over
// a fetch that only counts; it never has to answer, because a correct run never asks.

const QUEUE_PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: false,
  authMethod: "sf-cli",
  writesAllowed: true,
  writesAllowedReason: "unit test",
};

const queueAuth = (): AuthStrategy => ({
  kind: "sf-cli",
  resolve: async () => ({ accessToken: "tok", instanceUrl: "https://i" }),
  invalidate() {},
});

/** A connection whose every request is counted and refused — the run under test must never reach it. */
function watchedOrg() {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)}`);
    return new Response(JSON.stringify([{ errorCode: "NOT_REACHED", message: "a queued run must not ask the org" }]), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, conn: new OrgConnection(QUEUE_PROFILE, queueAuth(), undefined, fetchFn) };
}

function queuedRequest(
  method: "UI" | "API",
  locks: OperationLocks,
  conn: OrgConnection,
  extra: Partial<QuoteRunRequest> = {},
): QuoteRunRequest {
  return {
    profile: QUEUE_PROFILE,
    paths: engagementPaths(mkdtempSync(join(tmpdir(), "rlm-queue-"))),
    conn,
    naming: defaultNamingPolicy,
    standardSteps: STANDARD_STEPS as readonly FlowStep[],
    method,
    now: new Date("2026-10-13T10:00:00Z"),
    runShort: "q00001",
    runId: `20261013_100000_q00001`,
    log: () => {},
    renderHtml: () => "",
    locks,
    ...extra,
  };
}

const settle = () => new Promise<void>((r) => setImmediate(r));

test("planeFor — a UI run contends on the ui plane, an API run on data (the inert-cap fix, stated)", () => {
  assert.equal(planeFor("UI"), "ui");
  assert.equal(planeFor("API"), "data");
});

test("runQuoteFlow — creates NOTHING while queued, and a Stop while waiting ends it STOPPED", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const holder = locks.acquire({ org: "demo", plane: "data", type: "quote flow", detail: "the first run" });
  const org = watchedOrg();
  const lines: string[] = [];
  const positions: number[] = [];
  const stop = new AbortController();

  const run = runQuoteFlow(
    queuedRequest("API", locks, org.conn, {
      log: (l) => lines.push(l),
      onQueued: ({ position }) => positions.push(position),
      stopSignal: stop.signal,
    }),
  );
  await settle();

  assert.deepEqual(org.calls, [], "queued: the org was not asked anything — no headroom read, no gate");
  assert.deepEqual(positions, [1]);
  assert.deepEqual(
    locks.queued().map((q) => `${q.org}/${q.plane}/${q.type}#${q.position}`),
    ["demo/data/quote flow#1"],
  );
  assert.ok(lines.some((l) => /⏳ queued · position 1/.test(l)), lines.join("\n"));

  stop.abort("stopped from the UI");
  const result = await run;
  assert.equal(result.verdict, "STOPPED");
  assert.match(result.stoppedReason ?? "", /stopped from the UI/);
  assert.deepEqual(result.checks, []);
  assert.deepEqual(org.calls, [], "cancelled while queued: still nothing asked, nothing created");
  assert.equal(result.reportHtml, undefined, "no report for a run that never started");
  assert.ok(lines.some((l) => /stopped while queued/.test(l) && /Nothing was created/.test(l)), lines.join("\n"));
  assert.deepEqual(locks.queued(), [], "the ticket is gone");
  holder.release();
  assert.deepEqual(locks.status(), [], "and the cancelled run never took the slot when it freed");
});

test("runQuoteFlow — a UI run queues on the ui plane (negative control: fails if it reverts to data)", async () => {
  const locks = new OperationLocks({ ui: 1, data: 100 });
  // ONLY the ui plane is held. The data plane is wide open — so a UI run that still took `data`
  // would NOT queue: it would proceed into step 1, ask the org for headroom, and this test would see
  // the call and the empty queue.
  const holder = locks.acquire({ org: "demo", plane: "ui", type: "quote flow", detail: "the first UI run" });
  const org = watchedOrg();
  const stop = new AbortController();
  const run = runQuoteFlow(queuedRequest("UI", locks, org.conn, { stopSignal: stop.signal })).catch((e: Error) => ({
    verdict: `THREW: ${e.message}`,
  }));
  await settle();

  assert.deepEqual(locks.queued().map((q) => q.plane), ["ui"], "the UI run waits on the ui plane");
  assert.deepEqual(org.calls, [], "a UI run behind a held ui slot asks the org nothing");

  stop.abort("test over");
  const result = await run;
  assert.equal(result.verdict, "STOPPED");
  holder.release();
});

test("runQuoteFlow — an API run on the same org proceeds past a held ui slot (planes stay independent)", async () => {
  const locks = new OperationLocks({ ui: 1, data: 100 });
  const holder = locks.acquire({ org: "demo", plane: "ui", type: "quote flow", detail: "a UI run" });
  const org = watchedOrg();
  // This run is NOT queued, so it reaches step 1 and asks the org — which refuses, so the run throws.
  // The throw is the evidence: the API run got PAST the lock while the ui slot was held.
  await assert.rejects(runQuoteFlow(queuedRequest("API", locks, org.conn)));
  assert.ok(org.calls.length > 0, "the API run reached the org: it did not wait behind the ui plane");
  assert.deepEqual(locks.queued(), []);
  assert.deepEqual(locks.status().map((o) => o.detail), ["a UI run"], "and released its own data slot on the throw");
  holder.release();
});

test("runQuoteFlow — a lease passed in is held, not re-acquired, and not released by the run", async () => {
  const locks = new OperationLocks({ ui: 1, data: 100 });
  const lease = await locks.acquireOrWait({ org: "demo", plane: "ui", type: "quote flow", detail: "route-held" });
  const org = watchedOrg();
  await assert.rejects(runQuoteFlow(queuedRequest("UI", locks, org.conn, { lease })));
  assert.ok(org.calls.length > 0, "with the lease in hand the run proceeds at once");
  assert.deepEqual(locks.status().map((o) => o.detail), ["route-held"], "still held: the caller's finally releases it");
  assert.deepEqual(locks.queued(), []);
  lease.release();
});

test("runQuoteFlow — a dry run takes no slot and does not wait", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const holder = locks.acquire({ org: "demo", plane: "data", type: "quote flow" });
  const org = watchedOrg();
  await assert.rejects(runQuoteFlow(queuedRequest("API", locks, org.conn, { dryRun: true })));
  assert.ok(org.calls.length > 0, "the dry run went straight to its reads, behind nobody");
  assert.deepEqual(locks.queued(), []);
  holder.release();
});

// ── How cleanup ended, from the ledger, on every path ──

test("cleanupStatusOf — the ledger decides: open lines are INCOMPLETE with the reason, retained beats open, else cleaned", () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-cleanup-status-"));
  const file = join(dir, "ledger.jsonl");
  const open = new RecoveryLedger(file, "run-open", "demo");
  open.append("Account", "001A");
  assert.deepEqual(cleanupStatusOf(file, "run-open", { cleanedUp: false, retained: false, cleanupError: "refused" }), {
    status: "incomplete",
    openLines: 1,
    error: "refused",
  });
  const kept = new RecoveryLedger(file, "run-kept", "demo");
  kept.append("Account", "001B");
  kept.retain("inspect");
  assert.deepEqual(cleanupStatusOf(file, "run-kept"), { status: "retained" });
  const done = new RecoveryLedger(file, "run-done", "demo");
  done.append("Account", "001C");
  done.finalize();
  assert.deepEqual(cleanupStatusOf(file, "run-done"), { status: "cleaned" });
});

test("cleanupStatusOf — nothing open in the ledger: the lifecycle's own account decides between incomplete and cleaned", () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-cleanup-status-"));
  const file = join(dir, "ledger.jsonl");
  const run = new RecoveryLedger(file, "run-empty", "demo");
  run.append("Account", "001D");
  run.finalize();
  // Cleanup neither finished nor was skipped on purpose, and the file has no line to show for it.
  assert.deepEqual(cleanupStatusOf(file, "run-empty", { cleanedUp: false, retained: false }), { status: "incomplete", openLines: 0 });
  assert.deepEqual(cleanupStatusOf(file, "run-empty", { cleanedUp: false, retained: false, cleanupError: "delete refused" }), {
    status: "incomplete",
    openLines: 0,
    error: "delete refused",
  });
  assert.deepEqual(cleanupStatusOf(file, "run-empty", { cleanedUp: true, retained: false }), { status: "cleaned" });
  assert.deepEqual(cleanupStatusOf(file, "run-empty"), { status: "cleaned" });
});

// ── The inline etalon judges with the OFFLINE comparison ──
//
// It compared `was.lines[0]` and set a bundle's child lines aside as INFO, so a child price that moved passed
// inline while the offline compare of the same data said PRICE_MOVED. Pinned on a bundle: a parent line and
// a child line (the child carries no chosen product code — it is the bundle's consequence).

function frozenBundle(child: number) {
  const root = mkdtempSync(join(tmpdir(), "rlm-bundle-"));
  const paths = engagementPaths(root);
  const org = "an-org";
  const label = "bundle-etalon";
  mkdirSync(paths.baselinesDir(org, "priced"), { recursive: true });
  const baseline: PricedBaseline = {
    version: 1,
    label,
    org,
    release: "v67.0",
    fromRun: "a-sweep",
    frozenAt: "2026-01-01T00:00:00.000Z",
    frozenBy: "a-test",
    epsilon: 0.005,
    currency: "XTS",
    pricebook: "Standard",
    because: "one bundle",
    products: [
      {
        code: "BUNDLE",
        priced: true,
        lines: [
          { productCode: "BUNDLE", netUnitPrice: 100, currencyIsoCode: "XTS" },
          { productId: "01tCHILD", netUnitPrice: child, currencyIsoCode: "XTS" },
        ],
        subtotal: 100 + child,
        grandTotal: 100 + child,
        context: CLEAN_CART,
      },
    ],
  };
  writeFileSync(paths.baselineFile(org, "priced", label), JSON.stringify(baseline));
  return { paths, org, label };
}

test("etalon — a bundle whose CHILD price moved FAILS inline, as the offline compare says", () => {
  const { paths, org, label } = frozenBundle(20);
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [
      { productCode: "BUNDLE", netUnitPrice: 100, currencyIsoCode: "XTS" },
      { productId: "01tCHILD", netUnitPrice: 35, currencyIsoCode: "XTS" },
    ],
    book: new Map(),
    epsilon: 0.005,
    chosen: ["BUNDLE"],
    quoteTotals: { subtotal: 135, grandTotal: 135 },
    pricebook: "Standard",
    ...ranWith("BUNDLE"),
  });
  assert.ok(checks.some((c) => c.status === "FAIL"), "the old inline check gave PASS for the parent and INFO for the child");
  assert.equal(decideRunVerdict("PASSED", checks).verdict, "FAILED");
});

test("etalon — the same bundle, unchanged, passes: the positive control", () => {
  const { paths, org, label } = frozenBundle(20);
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [
      { productCode: "BUNDLE", netUnitPrice: 100, currencyIsoCode: "XTS" },
      { productId: "01tCHILD", netUnitPrice: 20, currencyIsoCode: "XTS" },
    ],
    book: new Map(),
    epsilon: 0.005,
    chosen: ["BUNDLE"],
    quoteTotals: { subtotal: 120, grandTotal: 120 },
    pricebook: "Standard",
    ...ranWith("BUNDLE"),
  });
  assert.equal(checks.filter((c) => c.status === "FAIL").length, 0);
});

test("etalon — a different PRICE BOOK is NOT COMPARABLE (the guard the inline check never had)", () => {
  const { paths, org, label } = frozenAt(8.7, "XTS");
  const checks = etalonChecks({
    paths,
    org,
    label,
    lines: [{ productCode: "A-CODE", netUnitPrice: 8.7, currencyIsoCode: "XTS" }],
    book: new Map(),
    epsilon: 0.005,
    chosen: ["A-CODE"],
    pricebook: "Another Book",
    ...ranWith("A-CODE", { pricebook: "Another Book" }),
  });
  assert.equal(checks.length, 1);
  assert.match(checks[0]!.actual ?? "", /NOT COMPARABLE.*price book/);
});

// The inline etalon ranked with `applySeverity(…, undefined)` and never saw a waiver, while the offline
// priced compare applied both — one comparator, two decisions: a waived price move FAILed the run and passed
// the compare. Both now go through `judgePriced` with the engagement's options.
test("the etalon rows honour the engagement's waivers and severity — the same decision as the priced compare", () => {
  const { paths, org, label } = frozenAt(8.7);
  const moved = { paths, org, label, lines: [{ productCode: "A-CODE", netUnitPrice: 9.99, currencyIsoCode: "XTS" }], book: new Map<string, number>(), epsilon: 0.005, ...ranWith("A-CODE") };
  assert.equal(etalonChecks(moved).filter((c) => c.status === "FAIL").length, 1, "no policy: the move fails");

  const waived = etalonChecks({
    ...moved,
    compare: { waivers: { waivers: [{ axis: PRICED_AXIS, key: "A-CODE", reason: "repricing approved", owner: "o", reviewed: "2026-10-14" }] } },
  });
  assert.equal(waived.filter((c) => c.status === "FAIL").length, 0, "waived: shown, not failed");
  assert.ok(waived.some((c) => /waived by the engagement/.test(c.what)));

  const ranked = etalonChecks({ ...moved, compare: { severityPolicy: { severityOf: () => "WARNING" } } });
  assert.equal(ranked.filter((c) => c.status === "FAIL").length, 0, "the engagement ranks it a warning");
});

// ══════════════════════════════════════════════════════════
// ── What a run states about its own conditions ─────────────
// ══════════════════════════════════════════════════════════

const choice = (code: string, over: Record<string, unknown> = {}) =>
  ({ productId: `01t${code}`, pricebookEntryId: `01u${code}`, code, sellingModel: { id: "m", name: "Monthly", type: "Evergreen", recurring: true }, ...over }) as never;

test("priceContextsOf — the currency and book come from the ENTRY, never from the priced lines", () => {
  // An empty pricing result must still state its conditions; read off the lines, it would be UNKNOWN and a
  // real regression would be explained away as a context mismatch.
  const ctx = priceContextsOf({ products: [choice("A")], method: "API", entryOf: new Map([["A", { currency: "XTS", pricebook: "Standard" }]]) });
  assert.deepEqual(ctx["A"], {
    currency: "XTS",
    pricebook: "Standard",
    quantity: 1,
    discountPercent: 0,
    attributes: {},
    sellingModel: "Monthly",
    productsOnQuote: 1,
  });
  const named = priceContextsOf({ products: [choice("A")], method: "API", entryOf: new Map(), currency: "XTP", pricebook: "Resolved" });
  assert.equal(named["A"]!.currency, "XTP", "a currency the caller named wins");
  assert.equal(named["A"]!.pricebook, "Resolved", "the resolved book when the entry row names none");
});

test("priceContextsOf — the API door sets no attribute; the UI door states only what the org would not have chosen", () => {
  const attributes = [
    { code: "Speed", label: "Speed", stored: "100", shown: "100", source: "default" },
    { code: "Term", label: "Term", stored: "24", shown: "24", source: "provided" },
    { code: "Color", label: "Color", stored: "Red", shown: "Red", source: "picklist-first" },
  ];
  const products = [choice("A", { attributes })];
  assert.deepEqual(priceContextsOf({ products, method: "API", entryOf: new Map() })["A"]!.attributes, {});
  assert.deepEqual(priceContextsOf({ products, method: "UI", entryOf: new Map() })["A"]!.attributes, { Term: "24", Color: "Red" });
});

test("priceContextsOf — a shared quote, a discount and a quantity are each stated", () => {
  const ctx = priceContextsOf({
    products: [choice("A", { quantity: 3 }), choice("B", { discountPercent: 5 })],
    method: "API",
    entryOf: new Map(),
    discountPercent: 10,
    scenario: "s",
    persona: "seller",
  });
  assert.equal(ctx["A"]!.quantity, 3);
  assert.equal(ctx["A"]!.discountPercent, 10, "the scenario's discount when the choice carries none");
  assert.equal(ctx["B"]!.discountPercent, 5);
  assert.equal(ctx["A"]!.productsOnQuote, 2);
  assert.equal(ctx["B"]!.persona, "seller");
});

// ══ The chosen entries are confirmed live BEFORE anything is written ══
//
// `runQuoteFlow` cannot run without an org, so the decision it takes is driven here on its own, and a
// second test reads the source for the one thing a unit test of the decision cannot see: that the flow
// still asks, and asks before a dry run returns and before the write session is opened.

const CHOSEN: ProductChoice[] = [
  { code: "A", productId: "01tA", pricebookEntryId: "01uA", expectedUnitPrice: 4.5 } as ProductChoice,
];
const liveRow = (over: Partial<LiveEntryRow> = {}): LiveEntryRow => ({
  Id: "01uA",
  IsActive: true,
  Product2Id: "01tA",
  Pricebook2Id: "01sSTD",
  UnitPrice: 4.5,
  ...over,
});

test("confirmChoicesLive — entries that still stand are confirmed, with their count (the control)", async () => {
  assert.deepEqual(await confirmChoicesLive(async () => [liveRow()], CHOSEN, "01sSTD", ["1", "5"]), { confirmed: 1 });
});

test("confirmChoicesLive — a stale choice is a refusal that names the entry and says nothing was created", async () => {
  const gone = await confirmChoicesLive(async () => [], CHOSEN, "01sSTD", ["1", "5"]);
  assert.match(gone.refusal ?? "", /A: entry 01uA no longer exists.*npm run discover.*Nothing was created/);
  assert.equal(gone.confirmed, undefined);
  const off = await confirmChoicesLive(async () => [liveRow({ IsActive: false })], CHOSEN, "01sSTD", ["5"]);
  assert.match(off.refusal ?? "", /inactive now/);
});

test("confirmChoicesLive — a live read that FAILS rejects; it is never read as 'confirmed'", async () => {
  const read = async (): Promise<LiveEntryRow[]> => {
    throw new Error("INVALID_SESSION_ID");
  };
  await assert.rejects(confirmChoicesLive(read, CHOSEN, "01sSTD", ["5"]), /INVALID_SESSION_ID/);
});

test("confirmChoicesLive — no step that places the entries, or no entries: the org is not asked", async () => {
  let asked = 0;
  const read = async (): Promise<LiveEntryRow[]> => (asked++, []);
  assert.deepEqual(await confirmChoicesLive(read, CHOSEN, "01sSTD", ["1", "2", "3", "4"]), {});
  assert.deepEqual(await confirmChoicesLive(read, [], "01sSTD", ["5"]), {});
  assert.equal(asked, 0);
});

/** Does this flow body ask, act on a refusal by returning, and do both before a dry run returns and before it writes? */
function asksBeforeWriting(body: string): boolean {
  const ask = body.indexOf("await confirmChoicesLive(");
  const refuse = body.indexOf("if (live.refusal) {");
  const dry = body.indexOf("if (req.dryRun) {");
  const open = body.indexOf("WriteSession.open(");
  return (
    ask > 0 &&
    refuse > ask &&
    dry > refuse &&
    open > dry &&
    // The return must be the live check's OWN, inside its `if` — another refusal between it and the dry-run
    // return (the preflight has one) must not stand in for it.
    body.slice(refuse, body.indexOf("\n  }\n", refuse)).includes('return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal: live.refusal };')
  );
}

test("source — `runQuoteFlow` asks before a dry run returns and before the write session opens, and ends on a refusal", () => {
  const source = readFileSync(join(__dirname, "quote-run.ts"), "utf8");
  const body = source.slice(source.indexOf("export async function runQuoteFlow("));
  assert.ok(asksBeforeWriting(body));
  // The reading itself, shown failing on what it exists to catch: the question removed, the question moved
  // after the dry-run return, and a refusal that is logged and not returned.
  const ask = body.indexOf("await confirmChoicesLive(");
  const dry = body.indexOf("if (req.dryRun) {");
  assert.ok(!asksBeforeWriting(body.replace("await confirmChoicesLive(", "await somethingElse(")), "the call removed");
  assert.ok(!asksBeforeWriting(body.slice(0, ask) + body.slice(dry) + body.slice(ask, dry)), "the question after the dry-run return");
  assert.ok(!asksBeforeWriting(body.replace('return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal: live.refusal };', "")), "a refusal that falls through");
});
