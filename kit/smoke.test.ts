// Unit tests of `test:smoke`'s pure parts (kit/smoke.ts), without an org: the stage plan and `--strict`, when stage 4
// sends its stop, how each stage is judged (the stop stage for each end of its race), what the writing test says to
// look for, the org check's queries and answer, the run folder's files, and the check of `"smokeTest"`.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestDone } from "./library";
import type { SlotHolder } from "./slots";
import {
  artifactProblems,
  browserUserOf,
  deletedRecords,
  judgeOrgCheck,
  judgeRunStage,
  judgeStopStage,
  lookForOf,
  ORG_CHECK_NAME,
  orgCheckQueries,
  parseOrgCheckRequest,
  parseSmokeTest,
  SMOKE_LOOK_FOR,
  smokePlan,
  stopNow,
  stopOutcome,
  withArtifacts,
  withOrgCheck,
  type OrgCheckVerdict,
} from "./smoke";

const done = (over: Partial<TestDone> = {}): TestDone => ({ runId: "r", verdict: "PASS", counts: { passed: 3, failed: 0, skipped: 0 }, report: "/x/r/report.html", cleanup: "deleted 7 record(s) by ledger Id", scriptSha: "s", stopped: null, stoppedBy: null, ...over });
const e = (ev: string, more: Record<string, unknown> = {}) => ({ ev, ...more });
const lookLine = (o: Record<string, unknown>) => e("log", { message: SMOKE_LOOK_FOR + JSON.stringify(o) });
const clean: OrgCheckVerdict = { ok: true, left: 0, why: "the org holds nothing of the run (queried)" };

test("plan with a smoke test: four stages, the examples first, then the writing test twice", () => {
  assert.deepEqual(smokePlan("writer").plan.map((s) => [s.n, s.test, s.mode, s.screen]), [
    [1, "example-org-check", "run", false],
    [2, "example-story", "run", true],
    [3, "writer", "write", true],
    [4, "writer", "stop", true],
  ]);
  assert.equal(smokePlan("writer", { strict: true }).refuse, undefined);
});

test("plan without a smoke test: the two examples and a notice; with --strict a refusal and nothing to run", () => {
  const loose = smokePlan(undefined, { file: "custom/client/engagement.json" });
  assert.deepEqual(loose.plan.map((s) => s.test), ["example-org-check", "example-story"]);
  assert.match(loose.notice!, /custom\/client\/engagement\.json has no "smokeTest"/);
  const strict = smokePlan(undefined, { strict: true, file: "custom/client/engagement.json" });
  assert.deepEqual(strict.plan, []);
  assert.match(strict.refuse!, /^--strict: stages 3 and 4 cannot run: custom\/client\/engagement\.json has no "smokeTest"/);
  // The same explanation either way.
  assert.equal(strict.refuse, `--strict: ${loose.notice}`);
});

test("stop now: at the first press of a save, never before, whatever steps did", () => {
  assert.equal(stopNow([e("start"), e("step", { phase: "start" }), e("created", { sobject: "Account" }), e("step", { phase: "end" })]), false, "a created record and a step end are not the press");
  assert.equal(stopNow([e("step", { phase: "start" }), e("saving", { what: "Create", phase: "pressed" })]), true);
  assert.equal(stopNow([e("saving", { what: "Create", phase: "other" })]), false);
});

test("deleted records are read from the cleanup line; an incomplete or kept cleanup counts none", () => {
  assert.equal(deletedRecords("deleted 7 record(s) by ledger Id"), 7);
  assert.equal(deletedRecords("nothing was created"), 0);
  assert.equal(deletedRecords("deleted 0 record(s) by ledger Id"), 0);
  assert.equal(deletedRecords("INCOMPLETE — not in the ledger, look for: x · deleted 3 record(s) by ledger Id"), 0);
  assert.equal(deletedRecords("kept on request — delete with: …"), 0);
});

test("stages 1 and 2 pass on exit 0; stage 3 also needs records deleted and the org's word", () => {
  const [one, , three] = smokePlan("writer").plan;
  assert.equal(judgeRunStage(one!, 0, done({ cleanup: "nothing was created" })).ok, true);
  assert.equal(judgeRunStage(one!, 1, done({ verdict: "FAIL" })).ok, false);
  assert.equal(judgeRunStage(one!, 2, null).ok, false);
  assert.equal(judgeRunStage(three!, 0, done()).ok, true);
  assert.match(judgeRunStage(three!, 0, done({ cleanup: "nothing was created" })).why, /must create records/);
  assert.equal(withOrgCheck(judgeRunStage(three!, 0, done()), clean).ok, true);
  assert.match(withOrgCheck(judgeRunStage(three!, 0, done()), { ok: false, left: 2, why: "2 record(s) carrying the run's name are still in the org" }).why, /deleted; 2 record\(s\) .* still in the org/);
  assert.match(withOrgCheck(judgeRunStage(three!, 0, done()), null).why, /did not say what to look for/);
});

// ── stage 4: the stop right after the press ──

const pressed = [e("start", { dir: "/x/r" }), e("browser", { user: "qa@example.com" }), e("step", { index: "2", phase: "start" }), e("saving", { what: "Create", phase: "pressed" })];
const recordedByLookup = [
  ...pressed,
  // the stop was sent here (index 4)
  e("log", { message: "stopped by a signal (SIGTERM) from outside the run: the report is written …" }),
  e("created", { sobject: "Account", id: "001a" }),
  e("created", { sobject: "Quote", id: "0Q0a" }),
  e("log", { message: "Create failed after the save was pressed (stopped by a signal (SIGTERM) from outside the run): 2 record(s) recovered into the ledger by looking up the Account named \"X\"… Cleanup deletes them by ledger Id" }),
  e("done", {}),
];
const recordedByBody = [
  ...pressed,
  e("created", { sobject: "Account", id: "001a" }),
  e("created", { sobject: "Quote", id: "0Q0a" }),
  e("step", { index: "2", phase: "end", status: "passed" }),
  // the next step had begun when the stop arrived (index 7): the judgement must not care
  e("step", { index: "3", phase: "start" }),
  e("log", { message: "stopped by a signal (SIGTERM) from outside the run" }),
  e("done", {}),
];
const stopped = (over: Partial<Parameters<typeof judgeStopStage>[0]> = {}) => ({
  code: 143,
  done: done({ stoppedBy: "SIGTERM", stopped: "stopped by SIGTERM", cleanup: "deleted 2 record(s) by ledger Id" }),
  sent: true,
  events: recordedByLookup,
  stopAt: 4,
  holders: [] as SlotHolder[],
  slotFileLeft: false,
  pid: 42,
  org: clean,
  ...over,
});

test("stage 4, records recovered by the lookup: pass, and the outcome says how many", () => {
  const v = judgeStopStage(stopped());
  assert.equal(v.ok, true, v.why);
  assert.match(v.outcome!, /between the save and the ledger: 2 record\(s\) recovered into the ledger by lookup/);
  assert.deepEqual(stopOutcome(recordedByLookup, 4), { kind: "lookup", recovered: 2, before: 0, after: 2 });
});

test("stage 4, the body recorded its records itself, the next step already begun: pass, the same judgement", () => {
  const v = judgeStopStage(stopped({ events: recordedByBody, stopAt: 7 }));
  assert.equal(v.ok, true, v.why);
  assert.match(v.outcome!, /the save's own code recorded its records first \(2 before the stop, 0 after it; 0 recovered by lookup\)/);
  // A lookup that found everything ledgered already is the body's doing too.
  const already = [...recordedByBody.slice(0, -1), e("log", { message: "Create failed after the save was pressed (x): 0 record(s) recovered into the ledger by looking up y; 2 were ledgered already" }), e("done", {})];
  assert.equal(stopOutcome(already, 7).kind, "body");
});

test("stage 4, the kit reports records may be left (exit 4): FAIL with the kit's own sentence", () => {
  const sentence = "INCOMPLETE — not in the ledger, look for: Create: stopped while saving, nothing found in 13 lookup(s) · deleted 0 record(s) by ledger Id";
  const v = judgeStopStage(stopped({ code: 4, done: done({ stoppedBy: "SIGTERM", cleanup: sentence }), events: [...pressed, e("log", { message: "RECORDS MAY BE LEFT IN THE ORG: …" }), e("done", {})] }));
  assert.equal(v.ok, false);
  assert.ok(v.why.startsWith(`exit 4: the kit says records of the run may be left: "${sentence}"`), v.why);
  // Without a done line, its last warning is shown.
  const w = judgeStopStage(stopped({ code: 4, done: null, events: [...pressed, e("log", { message: "RECORDS MAY BE LEFT IN THE ORG: look for X" })] }));
  assert.match(w.why, /exit 4: .*"RECORDS MAY BE LEFT IN THE ORG: look for X"/);
});

test("stage 4, records still in the org after a clean-looking end: FAIL on the org's answer", () => {
  const v = judgeStopStage(stopped({ org: { ok: false, left: 3, why: "3 record(s) carrying the run's name are still in the org (queried after the cleanup)" } }));
  assert.equal(v.ok, false);
  assert.match(v.why, /3 record\(s\) carrying the run's name are still in the org/);
  assert.match(judgeStopStage(stopped({ org: null })).why, /was not asked what is left/);
  assert.match(judgeStopStage(stopped({ org: { ok: false, left: null, why: "the org check did not answer (exit 2)" } })).why, /did not answer/);
});

test("stage 4, a slot left: FAIL; another session's slot on the same test is not the script's", () => {
  assert.match(judgeStopStage(stopped({ holders: [{ pid: 42, test: "writer", kind: "run", since: "2026-12-03T10:00:00Z" }] })).why, /slot is still held/);
  assert.match(judgeStopStage(stopped({ slotFileLeft: true })).why, /slot file/);
  assert.equal(judgeStopStage(stopped({ holders: [{ pid: 7, test: "writer", kind: "run", since: "2026-12-03T10:00:00Z" }] })).ok, true);
});

test("stage 4 fails on its other conditions", () => {
  assert.match(judgeStopStage(stopped({ sent: false, code: 1, events: [e("start")] })).why, /before the act that saves was pressed/);
  assert.match(judgeStopStage(stopped({ sent: false, code: 0 })).why, /within 2 s of the press, before the stop was sent/);
  assert.match(judgeStopStage(stopped({ code: 0 })).why, /exit 0, expected 143 \(the run ended before the stop reached it\)/);
  assert.match(judgeStopStage(stopped({ done: null })).why, /no done line/);
  assert.match(judgeStopStage(stopped({ done: done({ stoppedBy: null }) })).why, /stoppedBy/);
  assert.match(judgeStopStage(stopped({ done: done({ stoppedBy: "SIGTERM", cleanup: "nothing was created" }) })).why, /cleanup line/);
  assert.match(judgeStopStage(stopped({ events: pressed, stopAt: 4 })).why, /no record of the save was ledgered/);
});

// ── what to look for, and the org check ──

test("look-for lines: read from the log, checked, never trusted into a query", () => {
  const events = [e("log", { message: "an ordinary line" }), lookLine({ sobject: "Account", field: "Name", startsWith: "T_abc123_SMOKE" }), lookLine({ sobject: "Contact", field: "LastName", equals: "T_abc123_SMOKE" })];
  assert.deepEqual(lookForOf(events), [
    { sobject: "Account", field: "Name", startsWith: "T_abc123_SMOKE" },
    { sobject: "Contact", field: "LastName", equals: "T_abc123_SMOKE" },
  ]);
  assert.deepEqual(lookForOf([e("log", { message: "nothing here" })]), []);
  assert.throws(() => lookForOf([e("log", { message: `${SMOKE_LOOK_FOR}not json` })]), /not JSON/);
  assert.throws(() => lookForOf([lookLine({ sobject: "Account WHERE Id != null", field: "Name", equals: "abcdefg" })]), /object and a field/);
  assert.throws(() => lookForOf([lookLine({ sobject: "Account", field: "Name", equals: "abcdefg", startsWith: "abcdefg" })]), /exactly one/);
  assert.throws(() => lookForOf([lookLine({ sobject: "Account", field: "Name", startsWith: "T" })]), /at least six/, "a short prefix would match other people's records");
  assert.equal(browserUserOf(pressed), "qa@example.com");
  assert.equal(browserUserOf([e("browser", { user: null })]), undefined);
});

test("org check queries: by the name, since the stage began, by the browser's user; quotes and wildcards escaped", () => {
  const [a, b] = orgCheckQueries({ lookFor: [{ sobject: "Account", field: "Name", startsWith: "T_ab'c_SMOKE" }, { sobject: "Contact", field: "LastName", equals: "O'Neil_x" }], since: "2026-12-03T10:00:00.123Z", by: "qa@example.com" });
  assert.equal(a!.query, "SELECT Id, Name, CreatedDate FROM Account WHERE Name LIKE 'T\\_ab\\'c\\_SMOKE%' AND CreatedDate >= 2026-12-03T10:00:00Z AND CreatedBy.Username = 'qa@example.com' LIMIT 200");
  assert.equal(b!.query, "SELECT Id, LastName, CreatedDate FROM Contact WHERE LastName = 'O\\'Neil_x' AND CreatedDate >= 2026-12-03T10:00:00Z AND CreatedBy.Username = 'qa@example.com' LIMIT 200");
  assert.doesNotMatch(orgCheckQueries({ lookFor: [{ sobject: "Account", field: "Name", equals: "abcdefg" }], since: "2026-12-03T10:00:00Z" })[0]!.query, /CreatedBy/);
});

test("org check request: read back from the environment, refused when absent or malformed", () => {
  const r = { lookFor: [{ sobject: "Account", field: "Name", startsWith: "T_abc123_SMOKE" }], since: "2026-12-03T10:00:00Z" };
  assert.deepEqual(parseOrgCheckRequest(JSON.stringify(r)), r);
  assert.throws(() => parseOrgCheckRequest(undefined), /started by npm run test:smoke/);
  assert.throws(() => parseOrgCheckRequest(JSON.stringify({ ...r, lookFor: [] })), /nothing to look for/);
  assert.throws(() => parseOrgCheckRequest(JSON.stringify({ ...r, since: "yesterday" })), /not a time/);
  assert.throws(() => parseOrgCheckRequest(JSON.stringify({ ...r, lookFor: [{ sobject: "Account", field: "Name) OR (Id", equals: "abcdefg" }] })), /object and a field/);
});

test("org check answer: zero is a pass; records found, or no answer, fail", () => {
  const check = (status: string, actual: unknown) => e("check", { name: ORG_CHECK_NAME, status, actual });
  assert.deepEqual(judgeOrgCheck(0, [check("PASS", 0)]), { ok: true, left: 0, why: "the org holds nothing of the run (queried)" });
  assert.deepEqual(judgeOrgCheck(1, [check("FAIL", 4)]), { ok: false, left: 4, why: "4 record(s) carrying the run's name are still in the org (queried after the cleanup)" });
  assert.equal(judgeOrgCheck(2, []).left, null);
  assert.match(judgeOrgCheck(143, [check("PASS", 0)]).why, /did not answer \(exit 143\)/);
});

// ── the run folder ──

test("artifacts: a read-only stage needs the report, its record and the event stream; a screen stage a screenshot and a video too", (t) => {
  const root = mkdtempSync(join(tmpdir(), "smoke-artifacts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string, files: Record<string, string>) => {
    const dir = join(root, name);
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), body);
    }
    mkdirSync(join(dir, "frames"), { recursive: true });
    mkdirSync(join(dir, "video"), { recursive: true });
    return dir;
  };
  const base = { "report.html": "<html>", "report.json": "{}", "steps.jsonl": "{}\n" };
  assert.deepEqual(artifactProblems(folder("read", base), { screen: false, test: "t" }), []);
  assert.deepEqual(artifactProblems(folder("screen", { ...base, "frames/001-a.png": "png", "video/t.webm": "webm" }), { screen: true, test: "t" }), []);
  assert.deepEqual(artifactProblems(folder("bare", { "report.json": "" }), { screen: true, test: "t" }), ["report.html is missing", "report.json is empty", "steps.jsonl is missing", "frames/ holds no screenshot", "video/t.webm is missing"]);
  assert.deepEqual(artifactProblems(folder("empty-video", { ...base, "frames/001-a.png": "png", "video/t.webm": "" }), { screen: true, test: "t" }), ["video/t.webm is empty"]);
  assert.deepEqual(artifactProblems(join(root, "nowhere"), { screen: false, test: "t" }), [`no run folder (${join(root, "nowhere")})`]);
  assert.deepEqual(artifactProblems(undefined, { screen: false, test: "t" }), ["no run folder"]);
  // A passing stage with a gap fails and names the file; a failing one keeps its reason first.
  assert.deepEqual(withArtifacts({ ok: true, why: "verdict PASS" }, ["video/t.webm is empty"]), { ok: false, why: "the run folder is incomplete: video/t.webm is empty" });
  assert.equal(withArtifacts({ ok: false, why: "exit 1" }, ["report.html is missing"]).why, "exit 1; the run folder is incomplete: report.html is missing");
  assert.deepEqual(withArtifacts({ ok: true, why: "fine" }, []), { ok: true, why: "fine" });
});

test('"smokeTest": absent, right, and each wrong shape with a clear message', () => {
  const known = [{ id: "writer", writes: ["Account"] }, { id: "reader", writes: [] }, { id: "example-story", writes: [], example: true }];
  const f = "custom/client/engagement.json";
  assert.equal(parseSmokeTest(undefined, f, known), undefined);
  assert.equal(parseSmokeTest("Writer", f, known), "writer");
  assert.throws(() => parseSmokeTest(3, f, known), /custom\/client\/engagement\.json: "smokeTest" must be a non-empty string; expected "smokeTest": "/);
  assert.throws(() => parseSmokeTest(" ", f, known), /non-empty string/);
  assert.throws(() => parseSmokeTest("nobody", f, known), /names "nobody", and there is no such test\. Known: writer, reader;/);
  assert.throws(() => parseSmokeTest("reader", f, known), /creates nothing/);
  assert.throws(() => parseSmokeTest("example-story", f, known), /tool's examples/);
});
