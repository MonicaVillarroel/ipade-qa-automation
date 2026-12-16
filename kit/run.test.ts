// Unit tests of a run's verdict arithmetic and exit code, without an org.
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnScript } from "./library";
import { REPO_ROOT } from "./manifest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { adoptionsOf, LedgerWriteError, LoginAsAuth, readAllRuns, RecoveryLedger, type AuthStrategy } from "@rlm/infra";
import { CleanupIncompleteError, cleanupRun, LedgerLostError } from "@rlm/runtime";
// The base's own fake org (a real connection over a fake fetch), for a real write session without an org.
import { deleteOk, fakeOrg, json, openSession, ownedByMe, PROFILE } from "../base/rlm-runtime/src/test-support";
import {
  acVerdictsOf,
  browserIdentityOf,
  checkText,
  cleanupIncomplete,
  cleanupRuns,
  endOfRun,
  eventLine,
  EVIDENCE_LIMIT_MS,
  exitCodeOf,
  forDisk,
  guardedSave,
  NestedRuns,
  planCleanup,
  RECONCILE_WINDOW_MS,
  RECOVERY_LIMIT_MS,
  RunEnd,
  SAVE_CLOCK_SLACK_MS,
  SETTLE_LIMIT_MS,
  soqlDateTime,
  soqlString,
  trackedSave,
  verdictOf,
  type CleanupInput,
  type FoundRecord,
  type Verdict,
  type SaveGuard,
  type SaveHost,
  type SaveLookup,
} from "./run";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("verdict — FAIL over anything, PASS when something held, else INFO", () => {
  assert.equal(verdictOf(["PASS", "INFO"]), "PASS");
  assert.equal(verdictOf(["PASS", "FAIL"]), "FAIL");
  assert.equal(verdictOf(["INFO"]), "INFO");
  assert.equal(verdictOf([]), "INFO");
  assert.equal(verdictOf(["PASS"], true), "FAIL");
});

test("criteria — a part not run makes a passed criterion INFO; a failure stays FAIL", () => {
  const v = acVerdictsOf([
    { ac: "AC1", status: "PASS" },
    { ac: "AC1", status: "INFO", missing: true },
    { ac: "AC2", status: "PASS" },
    { ac: "AC2", status: "FAIL" },
    { ac: "AC2", status: "INFO", missing: true },
    { ac: "AC3", status: "PASS" },
    { ac: "AC4", status: "INFO", missing: true },
    { status: "FAIL" },
  ]);
  assert.deepEqual(v, { AC1: "INFO", AC2: "FAIL", AC3: "PASS", AC4: "INFO" });
});

test("criteria — an ordinary INFO finding or question does not demote a criterion", () => {
  const v = acVerdictsOf([
    { ac: "AC1", status: "PASS" },
    { ac: "AC1", status: "INFO" },
    { ac: "AC2", status: "INFO" },
  ]);
  assert.deepEqual(v, { AC1: "PASS", AC2: "INFO" });
});

test("criteria — sorted by id", () => {
  assert.deepEqual(Object.keys(acVerdictsOf([{ ac: "AC2", status: "PASS" }, { ac: "AC1", status: "PASS" }])), ["AC1", "AC2"]);
});

test("exit code — 0 PASS, 1 FAIL, 3 INFO; 4 when the cleanup did not finish, whatever the verdict", () => {
  assert.equal(exitCodeOf("PASS", "nothing was created"), 0);
  assert.equal(exitCodeOf("PASS", "deleted 3 record(s) by ledger Id"), 0);
  assert.equal(exitCodeOf("FAIL", "deleted 3 record(s) by ledger Id"), 1);
  assert.equal(exitCodeOf("INFO", "kept on request — delete with: …"), 3);
  assert.equal(exitCodeOf("PASS", "INCOMPLETE — r1: refused (the ledger keeps the Ids)"), 4);
  assert.equal(exitCodeOf("FAIL", "cleanup failed: no connection"), 4);
  assert.equal(cleanupIncomplete("deleted 0 record(s) by ledger Id"), false);
});

test("exit code — a run stopped by a signal says so (130 / 143) unless it left records (4)", () => {
  assert.equal(exitCodeOf("FAIL", "deleted 2 record(s) by ledger Id", "SIGTERM"), 143);
  assert.equal(exitCodeOf("INFO", "nothing was created", "SIGINT"), 130);
  assert.equal(exitCodeOf("FAIL", "INCOMPLETE — r1: refused (the ledger keeps the Ids)", "SIGTERM"), 4);
  for (const code of [130, 143]) assert.ok(![0, 1, 2, 3, 4].includes(code));
});

// ── what the kit writes passes the redactor (2026-12-03) ──

// Synthetic markers in the shapes the redactor knows: a session id (org id, '!', body), a Bearer header, a `sid=`
// cookie, a session id inside a frontdoor URL. None is a real credential.
const SESSION = "00D5f000008xYzAEAU!AQEAQfakeSessionMarker.x_9-vZ2q";
const MARKERS = ["fakeSessionMarker", "fakeBearerMarker", "fakeCookieMarker", "fakeUrlMarker"];
const LEAKY = {
  bearer: "request failed: Authorization: Bearer 00Dxx0000001gPz!AQfakeBearerMarker",
  cookie: "Set-Cookie: sid=fakeCookieMarker123; Path=/",
  url: "https://x.my.salesforce.com/secur/frontdoor.jsp?sid=00D5f000008xYzA!AQfakeUrlMarker&retURL=%2Fhome",
  session: `the org answered for session ${SESSION}`,
};
const RECORD_ID = "a0B5f00000AbCdEFGH";
const SENTENCE = "The quote's total is 1,250.00 USD after a 10% promotion, as the page shows.";
const survivesNothing = (text: string) => {
  for (const m of MARKERS) assert.ok(!text.includes(m), `${m} survived in: ${text}`);
};

test("redaction — no token marker survives in an emitted event line", () => {
  const line = eventLine("log", { message: `${LEAKY.bearer} | ${LEAKY.cookie} | ${LEAKY.url} | ${LEAKY.session}` });
  survivesNothing(line);
  for (const [k, v] of Object.entries(LEAKY)) survivesNothing(eventLine("check", { name: k, status: "FAIL", expected: { url: v }, actual: [v] }));
});

test("redaction — no token marker survives in a structure that would be written (rows, findings, data, steps, query answers)", () => {
  const written = forDisk({
    checks: [{ group: "AC1 · Step", field: "the link opens", expected: `a page  ·  source: AC1`, actual: LEAKY.url, status: "FAIL" }],
    findings: [{ title: "Error on save", text: LEAKY.bearer, kind: "FAIL" }],
    testData: [["Session seen", LEAKY.session]],
    steps: [{ step: "1", name: "Open the quote · UI", status: "failed", error: LEAKY.cookie, screenshots: [{ label: LEAKY.url, file: "frames/001-x.png" }] }],
    rows: [{ Id: RECORD_ID, Body__c: LEAKY.session, Owner: { Name: "Test user", Link__c: LEAKY.url } }],
  });
  survivesNothing(JSON.stringify(written));
});

test("redaction — an 18-character record Id, a sentence, numbers and booleans survive unchanged", () => {
  const plain = { Id: RECORD_ID, Name: SENTENCE, Amount: 1250, Active: true, Missing: null, OrgId: "00D000000000001AAA", runId: "20261203-101010-abcdef", nested: [{ Id: RECORD_ID }] };
  assert.deepEqual(forDisk(plain), plain);
  const line = JSON.parse(eventLine("check", { name: SENTENCE, expected: RECORD_ID, actual: RECORD_ID, status: "PASS" })) as Record<string, unknown>;
  assert.equal(line["name"], SENTENCE);
  assert.equal(line["expected"], RECORD_ID);
  assert.equal(forDisk(SENTENCE), SENTENCE);
});

test("redaction — a Date is written as JSON writes it, not as an empty object", () => {
  const at = new Date("2026-12-03T10:00:00.000Z");
  assert.deepEqual(forDisk({ at }), { at: "2026-12-03T10:00:00.000Z" });
  assert.equal(forDisk(undefined), undefined);
});

// ── a save that failed half-way, and runs nested under the test's run (2026-12-03) ──

interface FakeHost extends SaveHost {
  logs: string[];
  recorded: FoundRecord[];
  lost: string[];
  finds: number;
  press(): void;
}

/** A run as `guardedSave` sees it: a ledger in memory, a press made (or not) by the body. */
function fakeHost(o: { pressed?: boolean; ledgered?: string[] } = {}): FakeHost {
  const at = new Date("2026-12-03T10:00:00.000Z");
  let pressedAt: Date | undefined = o.pressed ? at : undefined;
  const ledgered = new Set(o.ledgered ?? []);
  const host: FakeHost = {
    logs: [],
    recorded: [],
    lost: [],
    finds: 0,
    press: () => void (pressedAt ??= at),
    pressedAt: () => pressedAt,
    lookup: (since) => ({ since, sinceSoql: soqlDateTime(since), by: "qa.user@example.com", soql: async <T>() => [] as T[] }),
    isLedgered: (sobject, id) => ledgered.has(`${sobject}|${id}`),
    record: async (r) => {
      ledgered.add(`${r.sobject}|${r.id}`);
      host.recorded.push(r);
    },
    log: (line) => void host.logs.push(line),
    unrecovered: (note) => void host.lost.push(note),
  };
  return host;
}

const ACCOUNT = { sobject: "Account", id: "001000000000001AAA" };
const QUOTE = { sobject: "Quote", id: "0Q0000000000001AAA" };

test("saving — the body throws after the save: find runs, its records are ledgered, the body's own error comes out", async () => {
  const host = fakeHost();
  let lookup: SaveLookup | undefined;
  const guard: SaveGuard = {
    lookFor: 'the Account named "X_run_US"',
    find: async (l) => {
      host.finds++;
      lookup = l;
      return [ACCOUNT, QUOTE];
    },
  };
  await assert.rejects(
    guardedSave(host, "Create and open Quote", guard, async () => {
      host.press();
      throw new Error("page.waitForURL: Timeout 120000ms exceeded");
    }),
    /waitForURL: Timeout/,
  );
  assert.equal(host.finds, 1);
  assert.deepEqual(host.recorded, [ACCOUNT, QUOTE]);
  assert.deepEqual(host.lost, []);
  // The lookup reaches back from the press by the clock slack.
  assert.equal(lookup!.since.getTime(), new Date("2026-12-03T10:00:00.000Z").getTime() - SAVE_CLOCK_SLACK_MS);
  assert.equal(lookup!.sinceSoql, "2026-12-03T09:59:00Z");
  assert.match(host.logs.join("\n"), /2 record\(s\) recovered into the ledger by looking up the Account named "X_run_US", created by qa\.user@example\.com since 2026-12-03T09:59:00Z/);
});

test("saving — the body succeeds: find is never called, the body's value comes back", async () => {
  const host = fakeHost();
  const guard: SaveGuard = { lookFor: "x", find: async () => (host.finds++, [ACCOUNT]) };
  const out = await guardedSave(host, "Add", guard, async () => {
    host.press();
    return 42;
  });
  assert.equal(out, 42);
  assert.equal(host.finds, 0);
  assert.deepEqual(host.recorded, []);
  assert.deepEqual(host.logs, []);
});

test("saving — the body throws before anything was pressed: nothing was saved, nothing is looked up", async () => {
  const host = fakeHost();
  const guard: SaveGuard = { lookFor: "x", find: async () => (host.finds++, [ACCOUNT]) };
  await assert.rejects(guardedSave(host, "Add", guard, async () => Promise.reject(new Error("no such button"))), /no such button/);
  assert.equal(host.finds, 0);
});

test("saving — find itself fails: the original error still comes out, the warning names what to look for, the run is told", async () => {
  const host = fakeHost({ pressed: true });
  const guard: SaveGuard = { lookFor: 'the Account named "X_run_US"', find: async () => Promise.reject(new Error("INVALID_SESSION_ID")) };
  await assert.rejects(guardedSave(host, "Create and open Quote", guard, async () => Promise.reject(new Error("stopped by a signal (SIGTERM)"))), /stopped by a signal \(SIGTERM\)/);
  assert.deepEqual(host.recorded, []);
  assert.equal(host.lost.length, 1);
  assert.match(host.lost[0]!, /the Account named "X_run_US"/);
  assert.match(host.logs.join("\n"), /RECORDS MAY BE LEFT IN THE ORG: .*INVALID_SESSION_ID.*Look for the Account named "X_run_US", created by qa\.user@example\.com since/);
});

test("saving — a find that does not answer in time counts as failed, and the original error comes out", async () => {
  const host = fakeHost({ pressed: true });
  const guard: SaveGuard = { lookFor: "x", find: () => new Promise<FoundRecord[]>(() => {}) };
  await assert.rejects(guardedSave(host, "Add", guard, async () => Promise.reject(new Error("original")), { lookupMs: 50 }), /original/);
  assert.equal(host.lost.length, 1);
  assert.match(host.logs.join("\n"), /did not answer within 0\.1 s/);
});

test("saving — a record already in the ledger, or found twice, is ledgered once", async () => {
  const host = fakeHost({ pressed: true, ledgered: ["Account|001000000000001AAA"] });
  const guard: SaveGuard = { lookFor: "x", find: async () => [ACCOUNT, QUOTE, QUOTE] };
  await assert.rejects(guardedSave(host, "Add", guard, async () => Promise.reject(new Error("original"))), /original/);
  assert.deepEqual(host.recorded, [QUOTE]);
  // Counted once per record: the second QUOTE of the same answer is the same record (2026-12-03).
  assert.match(host.logs.join("\n"), /1 record\(s\) recovered .*; 1 were ledgered already/);
});

test("saving — SOQL literals: a datetime without milliseconds, a quote escaped", () => {
  assert.equal(soqlDateTime(new Date("2026-12-03T10:00:00.123Z")), "2026-12-03T10:00:00Z");
  assert.equal(soqlString("O'Brien \\ x"), "O\\'Brien \\\\ x");
});

const ledgerDir = mkdtempSync(join(tmpdir(), "kit-ledger-"));
after(() => rmSync(ledgerDir, { recursive: true, force: true }));

test("nested run — registered before it starts, it is a cleanup target even when it throws after creating records", async () => {
  const file = join(ledgerDir, "throws.jsonl");
  const nested = new NestedRuns();
  await assert.rejects(
    nested.start("child-1", async () => {
      // The engine records what it creates, then fails while writing its report.
      new RecoveryLedger(file, "child-1", "org").append("Account", "001000000000002AAA");
      throw new Error("the report could not be written");
    }),
    /report could not be written/,
  );
  assert.deepEqual(nested.runIds, ["child-1"]);
  assert.ok(nested.settled("child-1"));
  assert.deepEqual(planCleanup(file, undefined, nested.runIds, (id) => nested.settled(id)), { targets: ["child-1"], empty: [], unproven: [] });
});

test("nested run — a body that throws at once is registered all the same", async () => {
  const nested = new NestedRuns();
  await assert.rejects(
    nested.start("child-2", () => {
      throw new Error("refused before it began");
    }),
    /refused/,
  );
  assert.deepEqual(nested.runIds, ["child-2"]);
});

test("nested run — one that recorded nothing (or cleaned up after itself) is no target: nothing opened, nothing incomplete", () => {
  const file = join(ledgerDir, "empty.jsonl");
  new RecoveryLedger(file, "own", "org").append("Account", "001000000000003AAA");
  // An engine run that failed before creating anything leaves at most its identity line.
  new RecoveryLedger(file, "child-empty", "org").recordIdentity("00D000000000001", ["005000000000001"]);
  const cleaned = new RecoveryLedger(file, "child-cleaned", "org");
  cleaned.append("Account", "001000000000004AAA");
  cleaned.finalize();
  // All three have ended (the default `ended`): their ledgers are evidence.
  assert.deepEqual(planCleanup(file, { runId: "own", unrecorded: 0 }, ["child-empty", "child-cleaned", "child-unknown"]), { targets: ["own"], empty: ["child-empty", "child-cleaned", "child-unknown"], unproven: [] });
  // The test's own run with nothing in it is no target either; a nested run is counted once.
  assert.deepEqual(planCleanup(file, { runId: "nobody", unrecorded: 0 }, ["child-empty", "child-empty"]), { targets: [], empty: ["nobody", "child-empty"], unproven: [] });
});

// ── the combinations an outside review reproduced (2026-12-03) ──

test("cleanup plan — the own run with a record its session could not ledger is a target, not 'nothing was created'", () => {
  const file = join(ledgerDir, "unrecorded-plan.jsonl");
  // Only the identity line: the one create's ledger line was refused (the session holds it as `unrecorded`).
  new RecoveryLedger(file, "own-lost", "org").recordIdentity("00D000000000001", ["005000000000001"]);
  assert.deepEqual(planCleanup(file, { runId: "own-lost", unrecorded: 1 }, []), { targets: ["own-lost"], empty: [], unproven: [] });
  assert.deepEqual(planCleanup(file, { runId: "own-lost", unrecorded: 0 }, []), { targets: [], empty: ["own-lost"], unproven: [] });
});

test("cleanup — a real write session holding an unrecorded id goes through cleanupRun, which reports it: the cleanup is incomplete", async () => {
  // A ledger that takes the identity line at open and then refuses every created record (a full disk mid-run).
  class FailingLedger extends RecoveryLedger {
    override append(): void {
      throw new LedgerWriteError(this.file, new Error("ENOSPC: no space left on device"));
    }
  }
  const file = join(ledgerDir, "unrecorded-run.jsonl");
  const { fetchFn, calls } = fakeOrg([]);
  const { session } = await openSession(fetchFn, PROFILE, new FailingLedger(file, "own-run", "demo"));
  assert.throws(() => session.own("Quote", "0Q0000000000LOST"), LedgerLostError);
  assert.equal(session.unrecorded.length, 1);
  // What `Run.cleanup` asks: until 2026-12-03 this run was finalized as "nothing was created" without cleanupRun.
  const plan = planCleanup(file, { runId: "own-run", unrecorded: session.unrecorded.length }, []);
  assert.deepEqual(plan.targets, ["own-run"]);
  await assert.rejects(
    () => cleanupRun(session, "own-run"),
    (e: unknown) => e instanceof CleanupIncompleteError && /0Q0000000000LOST/.test(e.message),
  );
  assert.deepEqual(calls.filter((c) => c.method === "DELETE"), [], "an Id in no ledger file is reported, never deleted");
});

test("cleanup plan — a nested run that has not ended and shows nothing is no evidence of nothing; one that ended is", () => {
  const file = join(ledgerDir, "nested-unended.jsonl");
  new RecoveryLedger(file, "child-running", "org").recordIdentity("00D000000000001", ["005000000000001"]);
  new RecoveryLedger(file, "child-busy", "org").append("Account", "001000000000005AAA");
  const running = new Set(["child-running", "child-missing", "child-busy"]);
  const plan = planCleanup(file, undefined, ["child-running", "child-missing", "child-busy", "child-done"], (id) => !running.has(id));
  // No ledger line at all and not ended: unproven too. Ended with no line: empty. Records: a target, ended or not.
  assert.deepEqual(plan, { targets: ["child-busy"], empty: ["child-done"], unproven: ["child-running", "child-missing"] });
});

test("cleanup plan — through NestedRuns: a run still under way is unproven, the same run after it ended is empty", async () => {
  const file = join(ledgerDir, "nested-live.jsonl");
  const nested = new NestedRuns();
  let finish!: () => void;
  const p = nested.start("child-live", () => new Promise<void>((r) => (finish = r)));
  assert.deepEqual(planCleanup(file, undefined, nested.runIds, (id) => nested.settled(id)).unproven, ["child-live"]);
  finish();
  await p;
  assert.deepEqual(planCleanup(file, undefined, nested.runIds, (id) => nested.settled(id)), { targets: [], empty: ["child-live"], unproven: [] });
});

// A save as `Run.saving` makes it (`trackedSave`): an obligation of the run's end until its body has ended and its
// reconciliation has finished, raced against the stop, its records ledgered through a gate that refuses once the
// cleanup has begun (what `Run.created` does). `finish` is the run's own end (`endOfRun`): settlement, cleanup, the
// cleanup line, and from it the exit code.
function savingHarness() {
  const end = new RunEnd();
  const host = fakeHost();
  const ledgerOf = host.record;
  host.record = async (r) => {
    end.assertOpen(r.sobject, r.id);
    await ledgerOf(r);
  };
  let stop!: (e: Error) => void;
  const interrupted = new Promise<never>((_, reject) => (stop = reject));
  interrupted.catch(() => {});
  /** What the org has committed so far: the lookup reads it. */
  const org: FoundRecord[] = [];
  const guard: SaveGuard = {
    lookFor: 'the Account named "X_run_US"',
    find: async () => {
      host.finds++;
      return [...org];
    },
  };
  const save = <T>(body: () => Promise<T>, o: { windowMs?: number; everyMs?: number; lookupMs?: number; rejected?: SaveGuard["rejected"]; find?: SaveGuard["find"] } = {}) => {
    const g: SaveGuard = { ...guard, ...(o.find ? { find: o.find } : {}), ...(o.rejected ? { rejected: o.rejected } : {}) };
    return trackedSave(end, host, "Create and open Quote", g, body, { interrupted, lookupMs: o.lookupMs ?? 100, windowMs: o.windowMs ?? 300, everyMs: o.everyMs ?? 10, evidenceMs: 50 });
  };
  /** The run's end, as `finish` makes it: the cleanup line and the exit code. The ledger's cleanup deletes what was recorded. */
  const finish = async (settleMs: number, verdict: Verdict = "FAIL") => {
    const line = await endOfRun({ end, settleMs, unrecovered: host.lost, log: (l) => void host.logs.push(l), cleanup: async () => `deleted ${host.recorded.length} record(s) by ledger Id` });
    return { line, code: exitCodeOf(verdict, line) };
  };
  return { end, host, org, save, finish, stop: () => stop(new Error("stopped by a signal (SIGTERM)")) };
}

test("saving — stopped while the save is in flight, the browser closes, the server commits '10 s' later: a repeated lookup ledgers it", async () => {
  const h = savingHarness();
  // Scale: 10 ms here stand for 1 s. The body waits on the page; the stop closes the browser, which ends the body.
  let closeBrowser!: () => void;
  const p = h.save(async () => {
    h.host.press();
    await new Promise<void>((_, reject) => (closeBrowser = () => reject(new Error("Target page, context or browser has been closed"))));
  });
  await sleep(5);
  h.stop();
  closeBrowser();
  setTimeout(() => h.org.push(ACCOUNT, QUOTE), 100);
  await assert.rejects(p, /stopped by a signal/);
  assert.ok(h.host.finds > 1, "looked up more than once");
  assert.deepEqual(h.host.recorded, [ACCOUNT, QUOTE]);
  assert.deepEqual(h.host.lost, [], "found after the body ended: clean");
  const s = await h.end.settle(1_000);
  assert.deepEqual(s, { late: false, openSaves: [] });
});

test("saving — stopped, the body completes late and records itself before the end: ledgered once, the end waits for it", async () => {
  const h = savingHarness();
  const p = h.save(async () => {
    h.host.press();
    await sleep(80);
    h.org.push(ACCOUNT);
    await h.host.record(ACCOUNT); // the body's own `created`, late
    return "done";
  });
  await sleep(5);
  h.stop();
  await assert.rejects(p, /stopped by a signal/);
  const { line, code } = await h.finish(1_000);
  // Recorded by the body itself; the lookup after the body ended saw it ledgered already.
  assert.deepEqual(h.host.recorded, [ACCOUNT]);
  assert.deepEqual(h.host.lost, []);
  assert.match(h.host.logs.join("\n"), /0 record\(s\) recovered .*; 1 were ledgered already/);
  assert.equal(line, "deleted 1 record(s) by ledger Id");
  assert.equal(code, 1);
});

test("saving — stopped, the body never ends: INCOMPLETE with what to look for; after the end a late record is refused", async () => {
  const h = savingHarness();
  const p = h.save(async () => {
    h.host.press();
    await new Promise(() => {});
  }, { windowMs: 60 });
  await sleep(5);
  h.stop();
  await assert.rejects(p, /stopped by a signal/);
  assert.equal(h.host.lost.length, 1);
  assert.match(h.host.lost[0]!, /still under way .* look for the Account named "X_run_US"/);
  assert.match(h.host.logs.join("\n"), /RECORDS MAY BE LEFT IN THE ORG: .*still under way/);
  const { line, code } = await h.finish(30);
  assert.ok(h.end.cleanupBegan);
  // Said once: the open save had already said what to look for.
  assert.equal(h.host.lost.length, 1);
  assert.match(line, /^INCOMPLETE — not in the ledger, look for: Create and open Quote: still under way/);
  assert.equal(code, 4);
  await assert.rejects(h.host.record(QUOTE), /reported after the run's cleanup had begun: it is in no ledger/);
  assert.deepEqual(h.host.recorded, []);
});

test("saving — stopped, nothing is ever found: no proof that nothing was saved, INCOMPLETE", async () => {
  const h = savingHarness();
  let closeBrowser!: () => void;
  const p = h.save(async () => {
    h.host.press();
    await new Promise<void>((_, reject) => (closeBrowser = () => reject(new Error("browser has been closed"))));
  }, { windowMs: 80, rejected: async () => "the page showed a refusal" });
  await sleep(5);
  h.stop();
  closeBrowser();
  await assert.rejects(p, /stopped by a signal/);
  assert.ok(h.host.finds > 1);
  assert.equal(h.host.lost.length, 1);
  assert.match(h.host.lost[0]!, /stopped while saving, nothing found .* does not prove nothing was saved/);
  assert.equal((await h.finish(1_000)).code, 4);
});

// ── a failed save whose lookups found nothing is unresolved, not clean (2026-12-03) ──

test("saving — the body fails by itself after the press, nothing is found, the page shows no refusal: unresolved, INCOMPLETE, exit 4", async () => {
  const h = savingHarness();
  await assert.rejects(
    h.save(async () => {
      h.host.press();
      throw new Error("page.waitForURL: Timeout 120000ms exceeded");
    }, { windowMs: 60, rejected: async () => null }),
    /waitForURL/,
  );
  assert.ok(h.host.finds > 1, "repeated while the save might still commit");
  assert.equal(h.host.lost.length, 1);
  assert.match(h.host.lost[0]!, /^Create and open Quote: not confirmed that nothing was saved .*look for the Account named "X_run_US", created by qa\.user@example\.com since 2026-12-03T09:59:00Z$/);
  // Short, and not "the cleanup failed".
  const said = h.host.logs.find((l) => /SAVE NOT CONFIRMED EITHER WAY/.test(l))!;
  assert.ok(said && !/cleanup failed|CLEANUP DID NOT FINISH/i.test(said), said);
  const { line, code } = await h.finish(1_000, "FAIL");
  assert.match(line, /^INCOMPLETE — not in the ledger, look for: Create and open Quote: not confirmed .* · deleted 0 record\(s\) by ledger Id$/);
  assert.equal(code, 4);
});

test("saving — the same with no `rejected` at all: unresolved, INCOMPLETE", async () => {
  const h = savingHarness();
  await assert.rejects(h.save(async () => (h.host.press(), Promise.reject(new Error("INVALID_QUERY_FILTER_OPERATOR"))), { windowMs: 40 }), /INVALID_QUERY/);
  assert.equal(h.host.lost.length, 1);
  assert.equal((await h.finish(1_000)).code, 4);
});

test("saving — the body fails by itself, nothing is found, the page shows the org's refusal: nothing was saved, clean", async () => {
  const h = savingHarness();
  let asked = 0;
  await assert.rejects(
    h.save(async () => {
      h.host.press();
      throw new Error("page.waitForURL: Timeout 120000ms exceeded");
    }, { windowMs: 60, rejected: async () => (asked++, 'the page shows "Your quote was not updated. This product is closed for new sales."') }),
    /waitForURL/,
  );
  assert.equal(asked, 1, "read once");
  assert.deepEqual(h.host.lost, []);
  assert.match(h.host.logs.join("\n"), /found nothing and the org refused the save: the page shows "Your quote was not updated/);
  const { line, code } = await h.finish(1_000, "FAIL");
  assert.equal(line, "deleted 0 record(s) by ledger Id");
  assert.equal(code, 1);
});

test("saving — evidence of a refusal does not outweigh records found: they are ledgered", async () => {
  const h = savingHarness();
  h.org.push(QUOTE);
  await assert.rejects(h.save(async () => (h.host.press(), Promise.reject(new Error("timeout"))), { rejected: async () => "refused" }), /timeout/);
  assert.deepEqual(h.host.recorded, [QUOTE]);
  assert.deepEqual(h.host.lost, []);
});

test("saving — a stop that arrives during the reconciliation after the body's own failure counts: INCOMPLETE although the page showed a refusal", async () => {
  const h = savingHarness();
  const p = h.save(async () => {
    h.host.press();
    throw new Error("page.waitForURL: Timeout 120000ms exceeded");
  }, { windowMs: 100, rejected: async () => "the page shows a refusal" });
  await sleep(20);
  h.stop();
  await assert.rejects(p, /waitForURL/);
  assert.equal(h.host.lost.length, 1);
  assert.match(h.host.lost[0]!, /stopped while saving, nothing found/);
  assert.equal((await h.finish(1_000)).code, 4);
});

test("saving — the body fails after the press and the save commits during the window: the late record is ledgered", async () => {
  const h = savingHarness();
  setTimeout(() => h.org.push(QUOTE), 40);
  await assert.rejects(
    h.save(async () => {
      h.host.press();
      throw new Error("page.waitForURL: Timeout 120000ms exceeded");
    }),
    /waitForURL/,
  );
  assert.deepEqual(h.host.recorded, [QUOTE]);
  assert.deepEqual(h.host.lost, []);
});

// ── a reconciliation still running at the settlement's limit (2026-12-03) ──

test("saving — a lookup slower than the settlement: the save is an open obligation at the boundary, INCOMPLETE, exit 4", async () => {
  const h = savingHarness();
  let closeBrowser!: () => void;
  // Each lookup answers after 200 ms ("55 s"); the settlement waits 50 ms ("90 s"). The body ends at once on the stop.
  const p = h.save(async () => {
    h.host.press();
    await new Promise<void>((_, reject) => (closeBrowser = () => reject(new Error("browser has been closed"))));
  }, { windowMs: 600, lookupMs: 1_000, find: async () => (h.host.finds++, await sleep(200), []) });
  p.catch(() => {});
  await sleep(5);
  h.stop();
  closeBrowser();
  const { line, code } = await h.finish(50);
  assert.equal(h.host.lost.length, 1, "the obligation was still open, by the save's identity");
  assert.match(h.host.lost[0]!, /^Create and open Quote: its save or the lookup of its records was still under way when the cleanup began; look for the Account named "X_run_US", created by qa\.user@example\.com since 2026-12-03T09:59:00Z$/);
  assert.match(line, /^INCOMPLETE — not in the ledger, look for: Create and open Quote: its save or the lookup/);
  assert.equal(code, 4);
  assert.match(h.host.logs.join("\n"), /still under way [\d.]+ s after the end began/);
});

test("saving — each lookup is bounded by what is left of the window, not by a fresh full limit", async () => {
  const h = savingHarness();
  const started = Date.now();
  await assert.rejects(
    h.save(async () => (h.host.press(), Promise.reject(new Error("original"))), { windowMs: 80, lookupMs: 5_000, find: () => new Promise<FoundRecord[]>(() => {}) }),
    /original/,
  );
  assert.ok(Date.now() - started < 1_000, "ended with the window, not with the lookup limit");
  assert.equal(h.host.lost.length, 1);
  assert.match(h.host.logs.join("\n"), /did not answer within [\d.]+ s, what was left of the [\d.]+ s reconciliation/);
});

test("saving — the production budgets fit: a reconciliation and the page's evidence end inside the settlement", () => {
  assert.ok(RECONCILE_WINDOW_MS + EVIDENCE_LIMIT_MS < SETTLE_LIMIT_MS);
  assert.ok(RECOVERY_LIMIT_MS <= RECONCILE_WINDOW_MS);
});

// ── the cleanup of the own run and of nested runs, through the real `cleanupRun` over a fake org (2026-12-03) ──

/** A cleanup over a ledger file and a fake org, as `Run.cleanup` asks it; sessions opened over the run's own ledger. */
function cleanupOver(file: string, fetchFn: typeof fetch, o: { own?: string; nested?: Pick<NestedRuns, "runIds" | "settled">; keep?: boolean } = {}) {
  const logs: string[] = [];
  const input: CleanupInput = {
    file,
    org: "demo",
    orgConfig: "org/demo.json",
    own: o.own ? { runId: o.own, unrecorded: 0 } : undefined,
    nested: o.nested ?? new NestedRuns(),
    keep: o.keep ?? false,
    session: async (runId) => (await openSession(fetchFn, PROFILE, new RecoveryLedger(file, runId, "demo"))).session,
    log: (l) => void logs.push(l),
  };
  return { input, logs };
}

test("cleanup — the own run holds only an adoption rule: the rule is carried out, the child deleted, then finalized", async () => {
  const file = join(ledgerDir, "adopt-only.jsonl");
  new RecoveryLedger(file, "own-adopt", "demo").adoptLater({ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0ADOPT" });
  const { fetchFn, calls } = fakeOrg([
    { match: /FROM%20DocGen%20WHERE%20Ref%20%3D%20'0Q0ADOPT'/, method: "GET", respond: () => json({ totalSize: 1, done: true, records: [{ Id: "DGADOPT", Name: "doc" }] }) },
    ...ownedByMe([["DocGen", "DGADOPT"]]),
    deleteOk(/\/sobjects\/DocGen\/DGADOPT$/),
  ]);
  const end = new RunEnd();
  const line = await endOfRun({ end, settleMs: 100, unrecovered: [], log: () => {}, cleanup: () => cleanupRuns(cleanupOver(file, fetchFn, { own: "own-adopt" }).input) });
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]), ["DocGen/DGADOPT"]);
  assert.equal(line, "deleted 1 record(s) by ledger Id");
  assert.equal(exitCodeOf("PASS", line), 0);
  assert.equal(readAllRuns(file).has("own-adopt"), false, "finalized");
});

test("cleanup — an adoption rule that cannot be carried out (its lookup fails): not finalized, INCOMPLETE, the rule stays", async () => {
  const file = join(ledgerDir, "adopt-fails.jsonl");
  new RecoveryLedger(file, "own-adopt-x", "demo").adoptLater({ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0X" });
  const { fetchFn } = fakeOrg([{ match: /\/sobjects\/DocGen\/describe$/, method: "GET", respond: () => json([{ errorCode: "UNKNOWN", message: "timeout" }], 500) }]);
  const line = await endOfRun({ end: new RunEnd(), settleMs: 100, unrecovered: [], log: () => {}, cleanup: () => cleanupRuns(cleanupOver(file, fetchFn, { own: "own-adopt-x" }).input) });
  assert.match(line, /^INCOMPLETE — own-adopt-x: .*DocGen/);
  assert.equal(exitCodeOf("PASS", line), 4);
  assert.equal(adoptionsOf(file, "own-adopt-x").length, 1, "the trail keeps the rule");
});

test("cleanup — a nested run that records and ends after its records were read for deletion: not finalized, INCOMPLETE with the command", async () => {
  const file = join(ledgerDir, "nested-late.jsonl");
  const nested = new NestedRuns();
  const end = new RunEnd();
  const child = new RecoveryLedger(file, "child-late", "demo");
  let finishChild!: () => void;
  // As `Run.nested` starts it: registered, tracked by the end. It has recorded one Quote and is still running.
  end.track(nested.start("child-late", async () => {
    child.append("Quote", "0Q0FIRST", { Name: "first" });
    await new Promise<void>((r) => (finishChild = r));
  }));
  await sleep(1);
  const { fetchFn, calls } = fakeOrg([
    ...ownedByMe([["Quote", "0Q0FIRST"]]),
    {
      match: /\/sobjects\/Quote\/0Q0FIRST$/,
      method: "DELETE",
      respond: () => {
        // Between the read of the ledger and the finalize: the nested run records one more and ends.
        child.append("Quote", "0Q0LATE", { Name: "late" });
        finishChild();
        return new Response(null, { status: 204 });
      },
    },
  ]);
  const { input, logs } = cleanupOver(file, fetchFn, { nested });
  const line = await endOfRun({ end, settleMs: 20, unrecovered: [], log: (l) => void logs.push(l), cleanup: () => cleanupRuns(input) });
  await sleep(1);
  assert.ok(nested.settled("child-late"), "it has ended by now");
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]), ["Quote/0Q0FIRST"]);
  assert.match(line, /^INCOMPLETE — child-late: the nested run was still running when its records were read for deletion; .*npm run cleanup -- org\/demo\.json --run child-late/);
  assert.equal(exitCodeOf("PASS", line), 4);
  // The trail is open: a reader still sees the late record.
  assert.deepEqual(readAllRuns(file).get("child-late")?.map((r) => r.id), ["0Q0FIRST", "0Q0LATE"]);
});

test("cleanup — a nested run that ended before the cleanup: its records deleted with its adoptions, its trail finalized", async () => {
  const file = join(ledgerDir, "nested-ended.jsonl");
  const nested = new NestedRuns();
  const end = new RunEnd();
  end.track(nested.start("child-done", async () => {
    const l = new RecoveryLedger(file, "child-done", "demo");
    l.append("Quote", "0Q0DONE", { Name: "q" });
    l.adoptLater({ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0DONE" });
    l.retain("keep: records left in the org for inspection");
  }));
  const { fetchFn, calls } = fakeOrg([
    { match: /FROM%20DocGen%20WHERE%20Ref%20%3D%20'0Q0DONE'/, method: "GET", respond: () => json({ totalSize: 1, done: true, records: [{ Id: "DGDONE", Name: "doc" }] }) },
    ...ownedByMe([["Quote", "0Q0DONE"], ["DocGen", "DGDONE"]]),
    deleteOk(/\/sobjects\/(Quote|DocGen)\//),
  ]);
  const line = await endOfRun({ end, settleMs: 100, unrecovered: [], log: () => {}, cleanup: () => cleanupRuns(cleanupOver(file, fetchFn, { nested }).input) });
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]), ["DocGen/DGDONE", "Quote/0Q0DONE"]);
  assert.equal(line, "deleted 2 record(s) by ledger Id");
  assert.equal(readAllRuns(file).has("child-done"), false, "finalized");
});

test("cleanup — a nested run still running at the cleanup that shows nothing: unproven, INCOMPLETE with the command", async () => {
  const file = join(ledgerDir, "nested-running.jsonl");
  const nested = new NestedRuns();
  const end = new RunEnd();
  end.track(nested.start("child-busy2", () => new Promise<void>(() => {})));
  const { fetchFn } = fakeOrg([]);
  const line = await endOfRun({ end, settleMs: 20, unrecovered: [], log: () => {}, cleanup: () => cleanupRuns(cleanupOver(file, fetchFn, { nested }).input) });
  assert.match(line, /^INCOMPLETE — child-busy2: the nested run had not ended .*npm run cleanup -- org\/demo\.json --run child-busy2/);
});

// ── a check row: a structured secret is redacted before it is formatted (2026-12-03) ──

test("check text — a secret under a key is redacted in the row's text; an ordinary value formats exactly as before", () => {
  const row = checkText({ access_token: "fakeAccessTokenMarker", nested: { password: "fakePasswordMarker" }, Id: RECORD_ID });
  assert.ok(!row.includes("fakeAccessTokenMarker"), row);
  assert.ok(!row.includes("fakePasswordMarker"), row);
  assert.ok(row.includes(RECORD_ID));
  const plain = { Name: SENTENCE, Amount: 1250, Active: true, Missing: null, list: [1, "two", { Id: RECORD_ID }], at: new Date("2026-12-03T10:00:00.000Z") };
  assert.equal(checkText(plain), JSON.stringify(plain));
  assert.equal(checkText([1, 2, 3]), "[1,2,3]");
  assert.equal(checkText("as it is"), "as it is");
  assert.equal(checkText(undefined), "—");
  assert.equal(checkText(null), "null");
  assert.equal(checkText(42), "42");
});

// ── Who the run's browser must be (2026-12-03) ──

test("browser identity — the operator verified by the org: that username and the org's Id", () => {
  const got = browserIdentityOf({ identity: { personaId: "default", verified: true, username: "op@example.invalid" }, creds: { username: "cli@example.invalid" }, strategy: {} }, "00Dxx0000000001");
  assert.deepEqual(got, { personaId: "default", username: "op@example.invalid", orgId: "00Dxx0000000001" });
});

test("browser identity — the operator's check was inert: the username the CLI gave with the token at open()", () => {
  const got = browserIdentityOf({ identity: { personaId: "default", verified: false }, creds: { username: "cli@example.invalid" }, strategy: {} }, "00Dxx0000000001");
  assert.deepEqual(got, { personaId: "default", username: "cli@example.invalid", orgId: "00Dxx0000000001" });
});

test("browser identity — a Login-As persona not verified: the persona's own username, never the operator's", () => {
  const operator: AuthStrategy = { kind: "sf-cli", resolve: async () => ({ accessToken: "x", instanceUrl: "https://example-org.my.salesforce.com", username: "op@example.invalid" }), invalidate: () => {} };
  const strategy = new LoginAsAuth({ operator, personaUsername: "seller@example.invalid" });
  const got = browserIdentityOf({ identity: { personaId: "seller", verified: false }, creds: { username: "op@example.invalid" }, strategy }, "00Dxx0000000001");
  assert.deepEqual(got, { personaId: "seller", username: "seller@example.invalid", orgId: "00Dxx0000000001" });
});

test("browser identity — neither a username nor an org Id known: nothing to bind", () => {
  assert.equal(browserIdentityOf({ identity: { personaId: "default", verified: false }, creds: {}, strategy: {} }, undefined), undefined);
  assert.deepEqual(browserIdentityOf({ identity: { personaId: "default", verified: false }, creds: {}, strategy: {} }, "00D1"), { personaId: "default", orgId: "00D1" });
});

// ── a test without inputs refuses them (2026-12-04, docs/REDESIGN.md §11.5) ──
//
// The tool's own read-only example, started as a test is started, with `--sample` and with `--inputs`: it must exit 2
// ("could not run") before a slot is taken or the org is touched (the refusal comes before both in `test()`). Its slots
// go to a folder of this test's own, which must stay empty.

test("inputs — a test that declares none, given --sample, --inputs, --door or --end, exits 2 before any slot or org call", async () => {
  const slots = mkdtempSync(join(tmpdir(), "run-inputs-"));
  const values = join(mkdtempSync(join(tmpdir(), "run-inputs-values-")), "values.json");
  writeFileSync(values, "{}");
  const before = process.env["QA_KIT_SLOTS_DIR"];
  process.env["QA_KIT_SLOTS_DIR"] = slots;
  try {
    for (const flags of [["--sample", "any"], ["--inputs", values], ["--door", "api"], ["--end", "quote"]]) {
      const child = spawnScript(join(REPO_ROOT, "kit", "examples", "example-org-check", "run.ts"), flags, { stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      child.stderr!.on("data", (b: Buffer) => (err += b.toString()));
      child.stdout!.on("data", () => {});
      const code = await new Promise<number | null>((r) => child.on("close", r));
      assert.equal(code, 2, err);
      assert.match(err, /this test declares no inputs: --inputs, --sample, --door and --end are refused/);
    }
    assert.deepEqual(readdirSync(slots), []);
  } finally {
    if (before === undefined) delete process.env["QA_KIT_SLOTS_DIR"];
    else process.env["QA_KIT_SLOTS_DIR"] = before;
    rmSync(slots, { recursive: true, force: true });
    rmSync(join(values, ".."), { recursive: true, force: true });
  }
});
