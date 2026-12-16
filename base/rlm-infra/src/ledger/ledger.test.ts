import { strict as assert } from "node:assert";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  adoptionsOf,
  cleanupOrder,
  LedgerWriteError,
  liveLeases,
  readAllRuns,
  readLines,
  readOpenRuns,
  RecoveryLedger,
  retainedRuns,
  RunLease,
} from "./index";

const dir = () => mkdtempSync(join(tmpdir(), "rlm-ledger-"));

test("append → readOpenRuns — every created record is recoverable", () => {
  const file = join(dir(), "ledger.jsonl");
  const ledger = new RecoveryLedger(file, "run-1", "demo");
  ledger.append("Account", "001A");
  ledger.append("Quote", "0Q0B");
  const runs = readOpenRuns(file);
  assert.deepEqual(
    runs.get("run-1")!.map((r) => `${r.sobject}:${r.id}`),
    ["Account:001A", "Quote:0Q0B"],
  );
});

// Cleanup order is children → parents (hard rule #7). It comes free from append-on-create:
// a child cannot be created before the parent it points at, so creation order is already a
// valid topological order and reversing it is a correct delete sequence — without the sweep
// knowing a single object relationship, which is what keeps the ledger generic.
test("cleanupOrder — children before parents, i.e. creation order reversed", () => {
  const file = join(dir(), "ledger.jsonl");
  const ledger = new RecoveryLedger(file, "run-1", "demo");
  ledger.append("Account", "001A"); // parent first — it has to be
  ledger.append("Opportunity", "006B");
  ledger.append("Quote", "0Q0C");
  ledger.append("QuoteLineItem", "0QL0D"); // deepest child last

  assert.deepEqual(
    cleanupOrder(file, "run-1").map((r) => r.sobject),
    ["QuoteLineItem", "Quote", "Opportunity", "Account"],
    "an Account still carrying an Order must never be deleted first",
  );
  // Enrichment must not reorder anything: the record keeps its FIRST-append position.
  ledger.append("Account", "001A", { name: "Test_API_AR_0728_1432" });
  assert.deepEqual(cleanupOrder(file, "run-1")[3]!.sobject, "Account");
  assert.equal(cleanupOrder(file, "run-1")[3]!.fields["name"], "Test_API_AR_0728_1432");
});

// ── Three terminal states, because two cannot express "kept on purpose" ──
//
// A run executed WITHOUT cleanup leaves real records in the org. finalize() would drop its
// lines and leave that data undeletable-by-Id; writing nothing would let the next run's sweep
// delete exactly what was deliberately kept. Hence retain().
test("retain — data kept on purpose survives, and the sweep does not touch it", () => {
  const file = join(dir(), "ledger.jsonl");

  const crashed = new RecoveryLedger(file, "run-crashed", "demo");
  crashed.append("Account", "001X"); // no terminal line — a crash

  const kept = new RecoveryLedger(file, "run-kept", "demo");
  kept.append("Account", "001Y");
  kept.append("Quote", "0Q0Y");
  kept.retain("--no-cleanup: inspecting the quote by hand");

  // The sweep sees the crash and NOT the deliberate leftovers.
  assert.deepEqual([...readOpenRuns(file).keys()], ["run-crashed"]);

  // The retained run is still listed, with its reason, and still fully recorded.
  assert.deepEqual([...retainedRuns(file).entries()], [
    ["run-kept", "--no-cleanup: inspecting the quote by hand"],
  ]);
  assert.equal(readAllRuns(file).get("run-kept")!.length, 2);

  // …and removing it later is possible, in the right order, once asked for.
  assert.deepEqual(
    cleanupOrder(file, "run-kept").map((r) => r.sobject),
    ["Quote", "Account"],
  );
});

test("finalize — declines on a retained run rather than erasing the trail", () => {
  const file = join(dir(), "ledger.jsonl");
  const ledger = new RecoveryLedger(file, "run-kept", "demo");
  ledger.append("Account", "001Y");
  ledger.retain("kept for a demo");

  ledger.finalize(); // called from a finally — must not throw, must not erase

  assert.equal(readAllRuns(file).get("run-kept")!.length, 1, "the record must still be there");
  assert.equal(retainedRuns(file).get("run-kept"), "kept for a demo");
});

test("retain — a retained marker is never mistaken for a created record", () => {
  const file = join(dir(), "ledger.jsonl");
  const ledger = new RecoveryLedger(file, "run-1", "demo");
  ledger.retain("nothing was created, but the run chose to keep state");
  assert.equal(readAllRuns(file).get("run-1"), undefined);
  assert.equal(cleanupOrder(file, "run-1").length, 0);
});

test("cleanupOrder — an unknown run is empty, never a throw and never everything", () => {
  const file = join(dir(), "ledger.jsonl");
  new RecoveryLedger(file, "run-1", "demo").append("Account", "001A");
  assert.deepEqual(cleanupOrder(file, "run-other"), []);
});

test("two-line enrich — second line merges onto the record, never a duplicate", () => {
  const file = join(dir(), "ledger.jsonl");
  const ledger = new RecoveryLedger(file, "run-1", "demo");
  ledger.append("Quote", "0Q0B"); // the instant create returns — minimal
  ledger.append("Quote", "0Q0B", { accountId: "001A" }); // after the batch settles
  const records = readOpenRuns(file).get("run-1")!;
  assert.equal(records.length, 1);
  assert.equal(records[0]!.fields["accountId"], "001A");
});

test("finalize — drops ONLY this run's lines, atomically; other runs stay", () => {
  const file = join(dir(), "ledger.jsonl");
  const crashed = new RecoveryLedger(file, "run-crashed", "demo");
  crashed.append("Account", "001X");
  const clean = new RecoveryLedger(file, "run-clean", "demo");
  clean.append("Account", "001Y");
  clean.finalize();
  const runs = readOpenRuns(file);
  assert.deepEqual([...runs.keys()], ["run-crashed"]);
});

test("torn TRAILING line is tolerated — the crash signature of append-on-create", () => {
  const file = join(dir(), "ledger.jsonl");
  new RecoveryLedger(file, "run-1", "demo").append("Account", "001A");
  appendFileSync(file, '{"runId":"run-1","org":"demo","ts":"2026-'); // crash mid-append
  assert.equal(readLines(file).length, 1);
});

test("a malformed MIDDLE line is corruption — refuse to sweep, loudly", () => {
  const file = join(dir(), "ledger.jsonl");
  appendFileSync(file, 'GARBAGE\n{"runId":"r","org":"o","ts":"t","sobject":"Account","id":"1"}\n');
  assert.throws(() => readLines(file), /refusing to sweep/);
});

// The defect this replaced: a swallowed append let a create succeed with an empty ledger, and cleanup — which
// reads the FILE — then sent zero DELETEs and reported success over a record still in the org.
test("append THROWS LedgerWriteError — a record that cannot be recorded must stop the run", () => {
  const ledger = new RecoveryLedger("/dev/null/impossible/ledger.jsonl", "run-1", "demo");
  assert.throws(() => ledger.append("Account", "001A"), LedgerWriteError);
  assert.throws(() => ledger.adoptLater({ sobject: "X", foreignKey: "Y", parentId: "Z" }), LedgerWriteError);
});

test("finalize never throws — its marker failing only leaves a trail of already-gone records", () => {
  new RecoveryLedger("/dev/null/impossible/ledger.jsonl", "run-1", "demo").finalize();
});

// The race this replaced: finalize read the file, another process appended a line, finalize renamed its
// copy over the file — and the other run's freshly created record vanished from every cleanup.
test("finalize APPENDS a marker and never rewrites — a line written beside it survives", () => {
  const file = join(dir(), "ledger.jsonl");
  const a = new RecoveryLedger(file, "a", "demo");
  a.append("Account", "1");
  const before = readFileSync(file, "utf-8");
  a.finalize();
  const after = readFileSync(file, "utf-8");
  assert.ok(after.startsWith(before), "the file was rewritten, not appended to");
  const b = new RecoveryLedger(file, "b", "demo");
  b.append("Account", "2");
  assert.deepEqual([...readAllRuns(file).keys()], ["b"]);
  assert.deepEqual(cleanupOrder(file, "a"), [], "a finalized run has nothing left to delete");
});

test("finalize after retain on an explicit cleanup — the retained marker stops being listed", () => {
  const file = join(dir(), "ledger.jsonl");
  const kept = new RecoveryLedger(file, "kept", "demo");
  kept.append("Account", "1");
  kept.retain("inspect");
  kept.finalize({ evenIfRetained: true });
  assert.equal(retainedRuns(file).size, 0);
  assert.equal(readAllRuns(file).size, 0);
});

test("adoptLater → adoptionsOf — de-duplicated, per run, gone once the run is finalized", () => {
  const file = join(dir(), "ledger.jsonl");
  const run = new RecoveryLedger(file, "r1", "demo");
  const rule = { sobject: "DocumentGenerationProcess", foreignKey: "ReferenceObject", parentId: "0Q0A" };
  run.adoptLater(rule);
  run.adoptLater(rule);
  new RecoveryLedger(file, "r2", "demo").adoptLater({ ...rule, parentId: "0Q0B" });
  assert.deepEqual(adoptionsOf(file, "r1"), [rule]);
  assert.equal(readAllRuns(file).get("r1"), undefined, "an adopt line is a rule, not a record");
  run.finalize();
  assert.deepEqual(adoptionsOf(file, "r1"), []);
});

test("RunLease — a live lease is listed, refused to another process, and gone on release", () => {
  const file = join(dir(), "ledger.jsonl");
  const lease = RunLease.acquire(file, "run-live");
  assert.equal(liveLeases(file).get("run-live")?.pid, process.pid);
  // Not even this process may take it twice: the first release would end the second holder's lease.
  assert.throws(() => RunLease.acquire(file, "run-live"), /already leased by this process/);
  lease.release();
  assert.equal(liveLeases(file).size, 0);
  lease.release(); // idempotent
  RunLease.acquire(file, "run-live").release();
});

test("RunLease — a release never removes a lease another holder has taken over", () => {
  const file = join(dir(), "ledger.jsonl");
  const lease = RunLease.acquire(file, "run-taken");
  // The file now belongs to a different holding (pid 1 is always alive and never this process).
  writeFileSync(lease.file, JSON.stringify({ ...lease.info, pid: 1, token: "someone-else" }));
  lease.release();
  assert.equal(liveLeases(file).get("run-taken")?.token, "someone-else", "the other holder's lease survives");
  assert.throws(() => RunLease.acquire(file, "run-taken"), /still executing in process 1/);
});

test("RunLease — a lease naming this pid under a token this process never held is a recycled pid, not a live run", () => {
  const file = join(dir(), "ledger.jsonl");
  const lease = RunLease.acquire(file, "run-recycled");
  writeFileSync(lease.file, JSON.stringify({ ...lease.info, token: "an-earlier-process" }));
  assert.equal(liveLeases(file).size, 0);
  const again = RunLease.acquire(file, "run-recycled");
  assert.equal(liveLeases(file).get("run-recycled")?.token, again.info.token);
  again.release();
  lease.release(); // a stale holding's release finds nothing of its own and throws nothing
  assert.equal(liveLeases(file).size, 0);
});

test("RunLease — a lease whose process is dead is a crash, not a live run", () => {
  const file = join(dir(), "ledger.jsonl");
  const lease = RunLease.acquire(file, "run-dead");
  // A pid that cannot be running: rewrite the lease as if a killed process held it.
  writeFileSync(lease.file, JSON.stringify({ ...lease.info, pid: 2 ** 22 + 12345 }));
  assert.equal(liveLeases(file).size, 0);
  RunLease.acquire(file, "run-dead").release();
});

test("RunLease — another live process holding the run is refused", () => {
  const file = join(dir(), "ledger.jsonl");
  const lease = RunLease.acquire(file, "run-other");
  // pid 1 is always alive (EPERM counts as alive) and is never this process.
  writeFileSync(lease.file, JSON.stringify({ ...lease.info, pid: 1 }));
  assert.throws(() => RunLease.acquire(file, "run-other"), /still executing in process 1/);
});
