import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import { formatTestRunNumber, nextTestRunNumber, testRunReservation } from "./index";

const paths = () => engagementPaths(mkdtempSync(join(tmpdir(), "rlm-testrun-")));

test("formatTestRunNumber — TR0001, zero-padded to 4 digits", () => {
  assert.equal(formatTestRunNumber(1), "TR0001");
  assert.equal(formatTestRunNumber(42), "TR0042");
});

test("formatTestRunNumber — grows past 4 digits rather than truncating", () => {
  assert.equal(formatTestRunNumber(12345), "TR12345");
});

test("nextTestRunNumber — starts at TR0001 with no counter file yet", () => {
  assert.equal(nextTestRunNumber(paths()), "TR0001");
});

test("nextTestRunNumber — increments across calls, one engagement-wide sequence", () => {
  const p = paths();
  assert.equal(nextTestRunNumber(p), "TR0001");
  assert.equal(nextTestRunNumber(p), "TR0002");
  assert.equal(nextTestRunNumber(p), "TR0003");
});

test("nextTestRunNumber — persists across separate EngagementPaths instances over the same root", () => {
  // Simulates two separate requests hitting the same server process (or two processes over the
  // same engagement root) — the number must survive being re-read from disk, not just an in-memory
  // counter that resets whenever a fresh `engagementPaths()` is constructed.
  const root = mkdtempSync(join(tmpdir(), "rlm-testrun-"));
  assert.equal(nextTestRunNumber(engagementPaths(root)), "TR0001");
  assert.equal(nextTestRunNumber(engagementPaths(root)), "TR0002");
});

test("nextTestRunNumber — writes the counter file atomically, no temp file left behind", () => {
  const p = paths();
  nextTestRunNumber(p);
  const file = p.testRunCounterFile();
  assert.equal(existsSync(file), true);
  assert.deepEqual(readdirSync(p.stateDir()).filter((f) => f.endsWith(".tmp")), []);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), { next: 2 });
});

// ══════════════════════════════════════════════════════════
// ── A number is RESERVED, not just counted — and a reservation outlives its report ──
// ══════════════════════════════════════════════════════════

test("a number handed to a run that never published is never handed out again, even after the counter breaks", () => {
  const p = paths();
  assert.equal(nextTestRunNumber(p), "TR0001");
  assert.equal(nextTestRunNumber(p), "TR0002"); // its run crashed before writing a report — nothing on disk carries TR0002
  assert.equal(testRunReservation(p).highest(), 2, "both numbers are reserved on disk");
  writeFileSync(p.testRunCounterFile(), "{not json");
  assert.equal(nextTestRunNumber(p), "TR0003", "TR0002 was reserved — the reports alone could not have said so");
  assert.ok(readdirSync(p.stateDir()).some((f) => /^testrun-counter\.json\.corrupt-\d+$/.test(f)), "the broken file is kept as evidence");
});

test("a counter that is MISSING while history exists continues the history, never restarts at TR0001", () => {
  const p = paths();
  for (let i = 0; i < 5; i++) nextTestRunNumber(p);
  rmSync(p.testRunCounterFile());
  assert.equal(nextTestRunNumber(p), "TR0006");
});

test("a report deleted (and purged) does not free its number", () => {
  const p = paths();
  assert.equal(nextTestRunNumber(p, { recover: () => 0 }), "TR0001");
  assert.equal(nextTestRunNumber(p, { recover: () => 0 }), "TR0002");
  // The reports are gone — deleted, the bin purged — and the counter breaks: the reservations still stand.
  writeFileSync(p.testRunCounterFile(), JSON.stringify({ next: -1 }));
  assert.equal(nextTestRunNumber(p, { recover: () => 0 }), "TR0003");
});

test("history from before reservations existed: a broken counter resumes after the highest number the REPORTS carry", () => {
  const p = paths();
  mkdirSync(p.stateDir(), { recursive: true });
  writeFileSync(p.testRunCounterFile(), "{not json");
  assert.equal(nextTestRunNumber(p, { recover: () => 15 }), "TR0016");
  assert.equal(nextTestRunNumber(p, { recover: () => 15 }), "TR0017");
});

test("a broken counter with no reservation and no way to read the reports gives NO number, with the reason — never TR0001", () => {
  const p = paths();
  mkdirSync(p.stateDir(), { recursive: true });
  writeFileSync(p.testRunCounterFile(), "{not json");
  const said: string[] = [];
  assert.equal(nextTestRunNumber(p, { diagnose: (m) => said.push(m) }), null);
  assert.equal(nextTestRunNumber(p, { diagnose: (m) => said.push(m) }), null, "and the next call is refused the same way");
  assert.match(said[0] ?? "", /cannot prove the next Test Run#/);
  assert.equal(readFileSync(p.testRunCounterFile(), "utf-8"), "{not json", "the broken file is left for a person");
});

test("a broken counter whose recovery reads an EMPTY engagement starts at TR0001 — nothing was ever handed out", () => {
  const p = paths();
  mkdirSync(p.stateDir(), { recursive: true });
  writeFileSync(p.testRunCounterFile(), "{not json");
  assert.equal(nextTestRunNumber(p, { recover: () => 0 }), "TR0001");
});

// ══════════════════════════════════════════════════════════
// ── Other processes, with controlled pauses — the cases a lock got wrong ──
// ══════════════════════════════════════════════════════════

const here = __dirname; // commonjs: `import.meta` does not exist under this tsconfig

/** Run a module-script child process against one engagement root; resolves with its stdout. */
function child(root: string, body: string): { done: Promise<string>; pid: () => number | undefined } {
  const script = `
    import { engagementPaths } from ${JSON.stringify(join(here, "..", "..", "..", "rlm-contracts", "src", "paths.ts"))};
    import * as tr from ${JSON.stringify(join(here, "index.ts"))};
    const p = engagementPaths(${JSON.stringify(root)});
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    ${body}
  `;
  const proc = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: join(here, "..", "..", "..", ".."), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  proc.stdout.on("data", (d) => (out += d));
  proc.stderr.on("data", (d) => (err += d));
  return {
    pid: () => proc.pid,
    done: new Promise((ok, fail) => proc.on("close", (code) => (code === 0 || code === null ? ok(out) : fail(new Error(`child exited ${code}: ${err}`))))),
  };
}

test("a LIVE process paused between reserving its number and writing the counter: nobody else gets that number", async () => {
  const p = paths();
  nextTestRunNumber(p); // TR0001 — the counter now says 2
  // The peer reserves 2 the way an allocation does, then stalls for a second before it would write the counter.
  const peer = child(p.root, `const r = tr.testRunReservation(p).reserve(2); process.stdout.write(String(r)); await sleep(1000);`);
  await new Promise((r) => setTimeout(r, 400));
  const mine = [nextTestRunNumber(p), nextTestRunNumber(p)];
  assert.equal(await peer.done, "true", "the peer held number 2");
  assert.deepEqual(mine, ["TR0003", "TR0004"], "the paused peer's number was skipped, not reissued");
});

test("a peer that DIED mid-allocation, and several processes allocating after it: all distinct, its number never reissued", async () => {
  const p = paths();
  // Died right after reserving 1 — before writing the counter and before any report.
  const dead = child(p.root, `tr.testRunReservation(p).reserve(1); process.exit(0);`);
  await dead.done;
  const runners = [0, 1, 2].map(() => child(p.root, `const out = []; for (let i = 0; i < 10; i++) out.push(tr.nextTestRunNumber(p)); process.stdout.write(JSON.stringify(out));`));
  const all = (await Promise.all(runners.map((r) => r.done))).flatMap((o) => JSON.parse(o) as string[]);
  assert.equal(all.length, 30);
  assert.equal(new Set(all).size, 30, "every number distinct");
  assert.equal(all.includes("TR0001"), false, "the dead peer's number stays its own");
});

test("an old lock file from the earlier build — a LIVE holder, aged past any timeout — is neither waited on nor removed", () => {
  const p = paths();
  mkdirSync(p.stateDir(), { recursive: true });
  const lock = `${p.testRunCounterFile()}.lock`;
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), token: "live", at: 0 }));
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old);
  const started = Date.now();
  assert.equal(nextTestRunNumber(p), "TR0001");
  assert.ok(Date.now() - started < 1000, "not blocked by it");
  assert.equal(existsSync(lock), true, "another holder's file is never deleted");
  assert.ok(Math.abs(statSync(lock).mtimeMs - old.getTime()) < 1000, "and not touched");
});

test("a counter hint left BEHIND by a slower writer costs extra attempts, never a duplicate", () => {
  // The race below, made deterministic: 1..5 are reserved, but the last process to rename the hint was one that
  // had reserved 2, so the file says `next: 3`.
  const p = paths();
  for (let i = 0; i < 5; i++) nextTestRunNumber(p);
  writeFileSync(p.testRunCounterFile(), JSON.stringify({ next: 3 }));
  assert.equal(nextTestRunNumber(p), "TR0006", "3, 4 and 5 are walked past, not handed out again");
  assert.deepEqual(JSON.parse(readFileSync(p.testRunCounterFile(), "utf-8")), { next: 7 }, "and the hint catches up");
});

test("four separate processes allocating at once never hand out the same number", async () => {
  const p = paths();
  const runners = [0, 1, 2, 3].map(() => child(p.root, `const out = []; for (let i = 0; i < 25; i++) out.push(tr.nextTestRunNumber(p)); process.stdout.write(JSON.stringify(out));`));
  const all = (await Promise.all(runners.map((r) => r.done))).flatMap((o) => JSON.parse(o) as string[]);
  assert.equal(all.length, 100);
  assert.equal(all.filter((n) => n === null).length, 0, "no allocation gave up");
  assert.equal(new Set(all).size, 100, "every number distinct across processes");
  // NOT "the counter file is at 101". The file is a HINT, last writer wins (index.ts header): a slow process that
  // reserved 60 can rename its `next: 61` after the one that reserved 100, and the hint lags. That is allowed, and it
  // happened: the old assertion here failed in a full-suite run (2026-10-27) while every number stayed distinct. What the design DOES promise is the next number, whatever the hint says.
  assert.equal(nextTestRunNumber(p), "TR0101", "the next run gets the next free number, even from a lagging hint");
  assert.deepEqual(readdirSync(p.stateDir()).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock")), [], "no temp or lock file left");
});
