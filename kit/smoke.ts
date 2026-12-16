// `npm run test:smoke`: a short check of the kit itself against the org, run after a change to `kit/` instead of
// replaying every story (2026-12-03). Four stages, one at a time, stopping at the first that fails:
//
//   1. the read-only example (`example-org-check`): the org connection, queries, the report;
//   2. the on-screen example (`example-story`): the browser, captions, video, report;
//   3. the engagement's own writing smoke test (`"smokeTest"` in custom/<client>/engagement.json), run to its end:
//      something is created on screen, ledgered and deleted;
//   4. the same test started again and stopped with SIGTERM right after the act that saves was pressed (the first
//      `{ ev: "saving", phase: "pressed" }`): the stop falls between the page's save and the ledger, where the kit
//      must look its own records up and ledger them, or the body finishes and records them itself first. Either is
//      a correct end of that race; the stage reports which, and judges only the end state (2026-12-03).
//
// After stages 3 and 4 a read-only child (`kit/smoke-check/run.ts`) asks the org whether anything carrying the run's
// unique name is left: the cleanup sentence is not taken on trust. What to look for is said by the writing test
// itself (`SMOKE_LOOK_FOR`), so that the kit knows no client's naming. Every stage also checks its run folder: the
// report, its record, the event stream, and for a stage on screen a screenshot and a non-empty video.
//
// Until 2026-12-03 stage 4 stopped the run once a step that had created a record had ENDED. That case (a record
// already ledgered) is the easy one, and it is still reached whenever the body wins the race; the stop after the press
// replaces it and adds the path that matters. A step-end event read by the parent does not pause the child either,
// so that stage never knew where the stop really landed (review, 2026-12-03).
//
// A story replay checks the client's pages; this checks the kit's own machinery, in minutes. The pure decisions
// are here with their unit tests beside them; kit/cli.ts runs the stages.

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TestDone } from "./library";
import type { SlotHolder } from "./slots";

/** The tool's own examples, run by stages 1 and 2. */
export const SMOKE_EXAMPLES = ["example-org-check", "example-story"] as const;

export interface SmokeStage {
  /** 1 to 4. */
  n: number;
  name: string;
  test: string;
  /** `run`: to its end, exit 0. `write`: to its end, exit 0, records deleted. `stop`: stopped right after the save was pressed. */
  mode: "run" | "write" | "stop";
  /** On screen: its run folder must hold a screenshot and a video too. */
  screen: boolean;
}

/** Why the writing half cannot run, said the same way with `--strict` (a refusal, exit 3) and without (a notice). */
export const noSmokeTestText = (file: string): string =>
  `stages 3 and 4 cannot run: ${file} has no "smokeTest". Add "smokeTest": "<test id>" there, naming a test that creates a record on screen and deletes it in about two minutes, to check the writing half of the kit too.`;

/**
 * The stages, in order. Without a smoke test of the engagement only the read-only half of the kit can be checked:
 * enough for a person after a small change (a notice, exit 0 at the end), not for an automated gate or a release of the
 * kit to another client: with `strict` that is refused before anything starts (`refuse`, exit 3).
 */
export function smokePlan(smokeTest: string | undefined, o: { strict?: boolean; file?: string } = {}): { plan: SmokeStage[]; refuse?: string; notice?: string } {
  const plan: SmokeStage[] = [
    { n: 1, name: "read-only example", test: SMOKE_EXAMPLES[0], mode: "run", screen: false },
    { n: 2, name: "on-screen example", test: SMOKE_EXAMPLES[1], mode: "run", screen: true },
  ];
  if (!smokeTest) {
    const text = noSmokeTestText(o.file ?? "engagement.json");
    return o.strict ? { plan: [], refuse: `--strict: ${text}` } : { plan, notice: text };
  }
  plan.push({ n: 3, name: "writing smoke test, to its end", test: smokeTest, mode: "write", screen: true });
  plan.push({ n: 4, name: "writing smoke test, stopped at its save", test: smokeTest, mode: "stop", screen: true });
  return { plan };
}

/** The cleanup line says records were made and deleted: "deleted N record(s) by ledger Id" with N > 0, nothing left. */
export function deletedRecords(cleanup: string | undefined): number {
  if (!cleanup || /INCOMPLETE|failed|kept/.test(cleanup)) return 0;
  const m = /deleted (\d+) record/.exec(cleanup);
  return m ? Number(m[1]) : 0;
}

/**
 * When stage 4 stops the run: once the act that saves was pressed (`{ ev: "saving", phase: "pressed" }`, emitted by
 * `run.click` inside `run.saving` as it records the press). Never before: a stop then would check nothing of the save.
 */
export function stopNow(events: readonly Record<string, unknown>[]): boolean {
  return events.some((e) => e["ev"] === "saving" && e["phase"] === "pressed");
}

/**
 * How long after the press event stage 4 sends its stop. The event is written as the press is recorded, just BEFORE
 * the click is sent to the page; a stop that overtook the click would close the browser on a save that never left it,
 * and the kit would rightly say it cannot prove nothing was saved (exit 4). This lets the click reach the page; the
 * save's own wait (a navigation, queries, the ledger) takes seconds longer, so the stop still lands inside it, or
 * just after it when the org is quick: both ends are accepted (`stopOutcome`).
 */
export const STOP_AFTER_PRESS_MS = 2_000;

/**
 * The line the writing smoke test logs to say what the org check must look for:
 * `smoke look-for {"sobject":"Account","field":"Name","startsWith":"<the run's unique name>"}` (or `"equals"`).
 * The test knows its own naming; the kit does not (docs/BOUNDARY.md).
 */
export const SMOKE_LOOK_FOR = "smoke look-for ";

export interface LookFor {
  sobject: string;
  field: string;
  equals?: string;
  startsWith?: string;
}

/** The look-for lines of a run's event stream, checked; a malformed one throws with the line. */
export function lookForOf(events: readonly Record<string, unknown>[]): LookFor[] {
  const out: LookFor[] = [];
  for (const e of events) {
    const m = e["ev"] === "log" ? String(e["message"] ?? "") : "";
    if (!m.startsWith(SMOKE_LOOK_FOR)) continue;
    const bad = (why: string) => new Error(`the writing test's line "${m.slice(0, 200)}" ${why}; expected ${SMOKE_LOOK_FOR}{"sobject":"Account","field":"Name","startsWith":"<name>"}`);
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(m.slice(SMOKE_LOOK_FOR.length)) as Record<string, unknown>;
    } catch {
      throw bad("is not JSON after the prefix");
    }
    const word = (x: unknown) => typeof x === "string" && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(x);
    if (!word(v["sobject"]) || !word(v["field"])) throw bad("needs an object and a field name");
    const value = v["equals"] ?? v["startsWith"];
    if ((v["equals"] === undefined) === (v["startsWith"] === undefined) || typeof value !== "string" || value.trim().length < 6) throw bad('needs exactly one of "equals" and "startsWith", a value of at least six characters');
    out.push({ sobject: v["sobject"] as string, field: v["field"] as string, ...(v["equals"] !== undefined ? { equals: value } : { startsWith: value }) });
  }
  return out;
}

/** The user the run's browser signed in as (its `browser` event); undefined when it did not say. */
export function browserUserOf(events: readonly Record<string, unknown>[]): string | undefined {
  const b = events.find((e) => e["ev"] === "browser" && typeof e["user"] === "string" && e["user"]);
  return b ? (b["user"] as string) : undefined;
}

/** What the org check is given by `npm run test:smoke`, as JSON in this environment variable. */
export const ORG_CHECK_ENV = "QA_KIT_SMOKE_CHECK";
/** The org check's own id: its slot, its report folder. Not a test of the library. */
export const ORG_CHECK_ID = "kit-smoke-org-check";
/** The name of its one check: the parent reads its `actual` (the number of records found). */
export const ORG_CHECK_NAME = "Nothing of the smoke run is left in the org";
/** How far before the stage's start the check reaches: the difference between this machine's clock and the org's. */
export const ORG_CHECK_CLOCK_SLACK_MS = 60_000;

export interface OrgCheckRequest {
  lookFor: LookFor[];
  /** ISO time: records created since then. */
  since: string;
  /** Made by this user (the browser's); every creator when unknown. */
  by?: string;
}

/** The request as the org check reads it back from its environment; throws with what is wrong. */
export function parseOrgCheckRequest(raw: string | undefined): OrgCheckRequest {
  if (!raw) throw new Error(`${ORG_CHECK_ENV} is not set: this script is started by npm run test:smoke, not by hand`);
  const r = JSON.parse(raw) as OrgCheckRequest;
  if (!Array.isArray(r.lookFor) || !r.lookFor.length) throw new Error(`${ORG_CHECK_ENV}: nothing to look for`);
  // The same checks as the writing test's own line, so a request made by hand cannot inject into the query.
  lookForOf(r.lookFor.map((l) => ({ ev: "log", message: SMOKE_LOOK_FOR + JSON.stringify(l) })));
  if (Number.isNaN(Date.parse(r.since))) throw new Error(`${ORG_CHECK_ENV}: "since" is not a time`);
  return r;
}

const soqlText = (s: string): string => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const soqlTime = (iso: string): string => new Date(iso).toISOString().replace(/\.\d{3}Z$/, "Z");

/** One query per thing to look for: by the run's name, created since the stage began, by the browser's user. */
export function orgCheckQueries(r: OrgCheckRequest): { name: string; query: string }[] {
  return r.lookFor.map((l) => {
    // In LIKE, `_` and `%` are wildcards: escaped, so that the name matches as written.
    const where = l.equals !== undefined ? `${l.field} = '${soqlText(l.equals)}'` : `${l.field} LIKE '${soqlText(l.startsWith!).replace(/[%_]/g, "\\$&")}%'`;
    const by = r.by ? ` AND CreatedBy.Username = '${soqlText(r.by)}'` : "";
    return {
      name: `${l.sobject} ${l.equals !== undefined ? "named" : "whose name starts with"} ${l.equals ?? l.startsWith}`,
      query: `SELECT Id, ${l.field}, CreatedDate FROM ${l.sobject} WHERE ${where} AND CreatedDate >= ${soqlTime(r.since)}${by} LIMIT 200`,
    };
  });
}

export interface OrgCheckVerdict {
  ok: boolean;
  /** Records found; null when the check did not answer. */
  left: number | null;
  why: string;
}

/** The org check's answer, from its exit code and its check event. */
export function judgeOrgCheck(code: number, events: readonly Record<string, unknown>[]): OrgCheckVerdict {
  const c = events.find((e) => e["ev"] === "check" && e["name"] === ORG_CHECK_NAME);
  const n = c && typeof c["actual"] === "number" ? (c["actual"] as number) : null;
  if (code === 0 && c?.["status"] === "PASS" && n === 0) return { ok: true, left: 0, why: "the org holds nothing of the run (queried)" };
  if (n !== null && n > 0) return { ok: false, left: n, why: `${n} record(s) carrying the run's name are still in the org (queried after the cleanup)` };
  return { ok: false, left: null, why: `the org check did not answer (exit ${code}): nothing is known of what is left` };
}

/** What became of the save in stage 4. */
export interface StopOutcome {
  /** `lookup`: the kit found records after the stop and ledgered them. `body`: the save's own code had recorded them. */
  kind: "lookup" | "body" | "none";
  /** Records the lookup ledgered (its own log line). */
  recovered: number;
  /** `created` events before and after the stop was sent. */
  before: number;
  after: number;
}

/**
 * Which end of the race happened, from the event stream and where in it the stop was sent (`stopAt`: the number of
 * events read by then). The lookup says how many it recovered in its log line ("N record(s) recovered into the
 * ledger"); without that line, records ledgered at all were ledgered by the save's own code.
 */
export function stopOutcome(events: readonly Record<string, unknown>[], stopAt: number): StopOutcome {
  let recovered = 0;
  let lookup = false;
  for (const e of events) {
    if (e["ev"] !== "log") continue;
    const m = /(\d+) record\(s\) recovered into the ledger/.exec(String(e["message"] ?? ""));
    if (m) {
      lookup = true;
      recovered += Number(m[1]);
    }
  }
  const created = (from: number, to: number) => events.slice(from, to).filter((e) => e["ev"] === "created").length;
  const before = created(0, stopAt);
  const after = created(stopAt, events.length);
  const kind = lookup && recovered > 0 ? "lookup" : before + after > 0 ? "body" : "none";
  return { kind, recovered, before, after };
}

/** The outcome in words, for the summary. */
export function outcomeText(o: StopOutcome): string {
  if (o.kind === "lookup") return `stopped between the save and the ledger: ${o.recovered} record(s) recovered into the ledger by lookup`;
  if (o.kind === "body") return `the save's own code recorded its records first (${o.before} before the stop, ${o.after} after it; 0 recovered by lookup)`;
  return "nothing was recorded, by the save or by a lookup";
}

export interface StageVerdict {
  ok: boolean;
  /** What was expected and what happened, in one line. */
  why: string;
  /** Stage 4: which end of the race happened. */
  outcome?: string;
}

/** Stages 1 to 3: the script ran to its end and passed; stage 3 also created records and deleted them all. */
export function judgeRunStage(stage: SmokeStage, code: number, done: TestDone | null): StageVerdict {
  if (!done) return { ok: false, why: `the script did not get to its end (exit ${code})` };
  if (done.stopped) return { ok: false, why: `a step failed and the script stopped there: ${done.stopped.slice(0, 200)}` };
  if (code !== 0) return { ok: false, why: `exit ${code}, expected 0 (verdict ${done.verdict}; cleanup "${done.cleanup}")` };
  if (stage.mode === "write") {
    const n = deletedRecords(done.cleanup);
    if (!n) return { ok: false, why: `the cleanup line says "${done.cleanup}": this stage must create records and delete them, or it checks nothing of the writing half` };
    return { ok: true, why: `verdict ${done.verdict}; ${n} record(s) created and deleted` };
  }
  return { ok: true, why: `verdict ${done.verdict}` };
}

/** The kit's own sentence about records that may be left: the cleanup line, else its last warning in the log. */
function leftSentence(done: TestDone | null, events: readonly Record<string, unknown>[]): string {
  if (done?.cleanup) return done.cleanup;
  const warn = [...events].reverse().find((e) => e["ev"] === "log" && /RECORDS? (MAY BE )?LEFT|CLEANUP DID NOT FINISH/.test(String(e["message"] ?? "")));
  return warn ? String(warn["message"]) : "the run wrote no sentence about it";
}

/**
 * Stage 4: stopped from outside right after the save was pressed. Only the end state is judged, never where the stop
 * landed (the next step may have begun before the signal arrived). Expected: exit 143 and a `done` line stopped by
 * SIGTERM; exit 4 is the kit saying records may be left, a FAIL that shows the kit's own sentence. The records were
 * ledgered either way (`stopOutcome`), the cleanup line says they were deleted, the org check finds none of them, and
 * no slot is still held by the script (`holders`: the org's holders of this test afterwards; `slotFileLeft`: the
 * script's own slot file is still there).
 */
export function judgeStopStage(o: {
  code: number;
  done: TestDone | null;
  sent: boolean;
  events: readonly Record<string, unknown>[];
  stopAt: number;
  holders: readonly SlotHolder[];
  slotFileLeft: boolean;
  pid?: number;
  org: OrgCheckVerdict | null;
}): StageVerdict {
  if (!o.sent)
    return {
      ok: false,
      why: stopNow(o.events)
        ? `the run ended (exit ${o.code}) within ${STOP_AFTER_PRESS_MS / 1000} s of the press, before the stop was sent`
        : `the run ended (exit ${o.code}) before the act that saves was pressed (no "saving" "pressed" event), so no stop was sent`,
    };
  const outcome = stopOutcome(o.events, o.stopAt);
  const said = outcomeText(outcome);
  const problems: string[] = [];
  if (o.code === 4) problems.push(`exit 4: the kit says records of the run may be left: "${leftSentence(o.done, o.events).slice(0, 400)}"`);
  else if (o.code !== 143) problems.push(`exit ${o.code}, expected 143${o.code === 0 || o.code === 1 || o.code === 3 ? " (the run ended before the stop reached it)" : ""}`);
  if (!o.done) problems.push("no done line: the run did not write its end");
  else {
    if (o.code !== 4 && o.done.stoppedBy !== "SIGTERM") problems.push(`the done line's stoppedBy is ${JSON.stringify(o.done.stoppedBy ?? null)}, expected "SIGTERM"`);
    if (o.code !== 4 && !deletedRecords(o.done.cleanup)) problems.push(`the cleanup line says "${o.done.cleanup}", expected records deleted and nothing left`);
  }
  if (outcome.kind === "none") problems.push("no record of the save was ledgered, by the save's own code or by a lookup");
  if (!o.org) problems.push("the org was not asked what is left (the writing test did not say what to look for)");
  else if (!o.org.ok) problems.push(o.org.why);
  const held = o.holders.filter((h) => o.pid === undefined || h.pid === o.pid);
  if (held.length) problems.push(`a slot is still held: ${held.map((h) => `${h.test} (${h.kind}, pid ${h.pid})`).join("; ")}`);
  if (o.slotFileLeft) problems.push("the script's slot file is still there after it exited");
  if (problems.length) return { ok: false, why: problems.join("; "), outcome: said };
  return { ok: true, why: `stopped with SIGTERM after the save was pressed, exit 143, ${deletedRecords(o.done!.cleanup)} record(s) deleted, ${o.org!.why}, no slot left`, outcome: said };
}

/** Stage 3 with the org's answer: a cleanup line that says "deleted" is not enough when the org still holds the records. */
export function withOrgCheck(v: StageVerdict, org: OrgCheckVerdict | null): StageVerdict {
  if (!org) return { ok: false, why: `${v.why}; the org was not asked what is left (the writing test did not say what to look for)` };
  if (!org.ok) return { ok: false, why: `${v.why}; ${org.why}` };
  return { ...v, why: `${v.why}; ${org.why}` };
}

/**
 * What a stage's run folder must hold: the report, its record and the event stream; on screen also at least one
 * screenshot under `frames/` and a non-empty video under `video/`. Returns what is missing or empty, by name.
 */
export function artifactProblems(dir: string | undefined, o: { screen: boolean; test: string }): string[] {
  if (!dir || !existsSync(dir)) return [`no run folder${dir ? ` (${dir})` : ""}`];
  const size = (f: string): number => {
    try {
      return statSync(join(dir, f)).size;
    } catch {
      return -1;
    }
  };
  const problems: string[] = [];
  for (const f of ["report.html", "report.json", "steps.jsonl"]) {
    const s = size(f);
    if (s < 0) problems.push(`${f} is missing`);
    else if (s === 0) problems.push(`${f} is empty`);
  }
  if (!o.screen) return problems;
  const list = (d: string) => (existsSync(join(dir, d)) ? readdirSync(join(dir, d)) : []);
  if (!list("frames").some((f) => f.endsWith(".png") && size(join("frames", f)) > 0)) problems.push("frames/ holds no screenshot");
  const videos = list("video").filter((f) => f.endsWith(".webm"));
  if (!videos.length) problems.push(`video/${o.test}.webm is missing`);
  else if (!videos.some((f) => size(join("video", f)) > 0)) problems.push(`video/${videos[0]} is empty`);
  return problems;
}

/** A stage's verdict with what its run folder lacks. */
export function withArtifacts(v: StageVerdict, problems: readonly string[]): StageVerdict {
  if (!problems.length) return v;
  return { ...v, ok: false, why: `${v.ok ? "" : `${v.why}; `}the run folder is incomplete: ${problems.join("; ")}` };
}

/** A test as the validation of `"smokeTest"` needs it. */
export interface KnownTest {
  id: string;
  writes: readonly string[];
  example?: boolean;
}

/**
 * The `"smokeTest"` key of `engagement.json`, checked the way `"project"` is (kit/project.ts): undefined when absent;
 * one message that names the file, the problem and the shape expected otherwise.
 */
export function parseSmokeTest(value: unknown, file: string, known: readonly KnownTest[]): string | undefined {
  if (value === undefined) return undefined;
  const shape = `expected "smokeTest": "<the id of a test of this engagement that creates records on screen and deletes them, in about two minutes>"`;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${file}: "smokeTest" must be a non-empty string; ${shape}`);
  const id = value.trim();
  const t = known.find((k) => k.id.toLowerCase() === id.toLowerCase());
  if (!t) throw new Error(`${file}: "smokeTest" names "${id}", and there is no such test. Known: ${known.filter((k) => !k.example).map((k) => k.id).join(", ") || "none"}; ${shape}`);
  if (t.example) throw new Error(`${file}: "smokeTest" names "${t.id}", one of the tool's examples, which stages 1 and 2 run already and which create nothing; ${shape}`);
  if (!t.writes.length) throw new Error(`${file}: "smokeTest" names "${t.id}", which creates nothing ("writes" is empty): stages 3 and 4 would check nothing of the writing half; ${shape}`);
  return t.id;
}
