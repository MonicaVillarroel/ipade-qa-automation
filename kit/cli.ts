// The runner: list, run, prove and scaffold tests.
//
//   npm run test:list                         every test, what it covers, its last verdict
//   npm run test:run -- <id> [--org <name>] [--persona <id>] [--keep] [--headed] [--param k=v] [--sample <id> | --inputs <file>] [--wait] [--json]
//   npm run test:prove -- <id> [--sample <id>] [--wait | --parallel]   two clean replays in a row (per sample) → the manifest becomes "proven";
//                                             --parallel: the two replays at the same time, on two slots (kit/prove-parallel.ts)
//   npm run test:confirm -- <id> [--sample <id>] [--wait] one replay: does the proof's result reproduce on the current code (kit/confirm.ts)
//   npm run test:queue [-- --org <name>]      the runs waiting for the org; `remove <entry>` takes one out
//   npm run test:smoke [-- --org <name>] [--strict]   a short check of the kit itself against the org (kit/smoke.ts)
//   npm run test:new -- <kind> <id> "<title>" a manifest and a script that already opens a recorded run
//   npm run test:index                        rewrite tests/INDEX.md
//   npm run test:slots                        who is working against the org now, and how many may
//   npm run test:project [-- <story key>]     where the project's knowledge (stories, design) is; reads local files only
//   npm run test:deps -- <id> [--org <name>] [--files]   the files one test stands on, by area (kit/deps.ts)
//   npm run test:affected [-- <git ref>]      the tests a change touches, and what to run next; local files and git only
//
// A test is a script; this file only starts it as a child process and reads the JSON lines it prints. No
// model is involved in a run. An unknown command or flag stops with the usage: nothing here starts a test
// because someone asked for help.

import { spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { affectedBy, byArea, codeShaOf, DEP_ROOTS, DepGraph, depsOf, midRunChange, shaOfParts, type AffectedInput } from "./deps";
import { lastInContext, lastRuns, onStopSignals, proofStanding, samplesNote, scriptShaOf as scriptSha, startTest, type StopSignal, type TestDone as Done } from "./library";
import {
  exampleProofFile, changedSinceProven,
  ENGAGEMENT_ROOT,
  declaredSamples,
  defaultOrg,
  effectivePersona,
  findTest,
  findTests,
  flagValue,
  KINDS,
  ENGAGEMENT,
  ENGAGEMENT_PATH,
  manifestShaOf,
  provenContextNote,
  readManifest,
  REPO_ROOT,
  sampleManifest,
  samplesStanding,
  TESTS_ROOT,
  withoutSampleProof,
  withSampleProof,
  type FoundTest,
  type ProvenRecord,
  type TestKind,
  type TestManifest,
} from "./manifest";
import { engagementPaths } from "@rlm/contracts";
import { CAPTURE_PIN_ENV, captureToPin } from "./capture";
import { InputsRefused, inputsAskOf, resolveRunInputs } from "./inputs";
import { ownMoved, type OwnPrint } from "./prove-guard";
import { parallelRefusal, proveInParallel, replayRefusal, SECOND_SLOT_TAG, secondSlotTest } from "./prove-parallel";
import { processStart, selfProcess, type QueueEntry, type QueueKind, type QueueOwner } from "./queue";
import { waitInQueue, type Launch } from "./queue-wait";
import { doorHasRequired } from "./required";
import { scaffoldFiles } from "./scaffold";
import { acDiff, askedContext, checkRowDiff, comparedWords, confirmedRecord, confirmPreflight, judgeConfirm, paramsOfFlags, readCheckRows, readProvingReport, replayFlags, runFolder, type ProofFacts } from "./confirm";
import { DEFAULT_STORIES, findProject, PROJECT_DIR, type ProjectKnowledge } from "./project";
import {
  artifactProblems,
  browserUserOf,
  judgeOrgCheck,
  judgeRunStage,
  judgeStopStage,
  lookForOf,
  ORG_CHECK_CLOCK_SLACK_MS,
  ORG_CHECK_ENV,
  ORG_CHECK_ID,
  parseSmokeTest,
  smokePlan,
  STOP_AFTER_PRESS_MS,
  stopNow,
  withArtifacts,
  withOrgCheck,
  type LookFor,
  type OrgCheckRequest,
  type OrgCheckVerdict,
  type SmokeStage,
  type StageVerdict,
} from "./smoke";
import { queueChild, queueEntry, queueJoin, queueList, queueRemove, queueTurn, slotCap, slotHolders, takeSlot } from "./slots";

const USAGE = `usage:
  npm run test:list
  npm run test:run   -- <id> [--org <name>] [--persona <id>] [--keep] [--headed] [--param k=v] [--sample <id> | --inputs <file>] [--door ui|api] [--end <stage>] [--wait] [--json]
                                           --door, --end: a run of values of its own (a sample: --end only), checked against the declaration
  npm run test:prove -- <id> [--org <name>] [--sample <id>] [--wait | --parallel]   a test with inputs: every sample in turn, or the one named
                                           --parallel: the two replays at the same time (two free slots; not for a Login As persona, not with --wait)
  npm run test:confirm -- <id> [--sample <id>] [--wait]   one replay in the proof's own context: does its result reproduce on the current code?
                                           --wait: when the org is full or runs are waiting, wait in its queue instead of exit 2
  npm run test:queue [-- --org <name>]     the runs waiting for the org, in order
  npm run test:queue -- remove <entry> [--org <name>]   take one out (a started one is stopped first)
  npm run test:smoke [-- --org <name>] [--strict]   a short check of the kit itself against the org, after a change to kit/;
                                           --strict: no "smokeTest" in engagement.json is exit 3 (an automated gate, a release of the kit)
  npm run test:new   -- <${KINDS.join("|")}> <id> "<title>"
  npm run test:index
  npm run test:slots [-- --org <name>]     who is working against the org now, and its cap
  npm run test:project [-- <story key>]    where the stories and the design are, and one story's folder
  npm run test:deps -- <id> [--org <name>] [--files]   the files one test stands on, by area
  npm run test:affected [-- <git ref>]     the tests a change touches (working tree against HEAD, or against the ref), and what to run`;

/** A stop asked of the runner: the signal, and the script it goes to. */
interface Stop {
  sig?: StopSignal;
  child?: ChildProcess | undefined;
  /** The scripts of a parallel proof's replays, both at work at once (2026-12-07): a stop goes to each. */
  others?: Set<ChildProcess>;
}

/**
 * While the runner works, a signal to it is a stop of the script it is running (2026-12-03): each distinct signal is
 * passed on as SIGTERM, and the script counts them (the first stops it, a second is ignored, a third ends it). The
 * runner itself waits for the script's end. A Ctrl-C reaches the script directly as well; the script takes the two for one.
 */
function forwardStops(stop: Stop): () => void {
  return onStopSignals((sig, action) => {
    if (action === "echo") return;
    if (action === "stop") {
      stop.sig = sig;
      console.error(`\n   ${sig}: stopping the test; it writes its report and deletes its records by ledger Id. Waiting for it.`);
    }
    for (const c of [stop.child, ...(stop.others ?? [])]) if (c && c.exitCode === null && c.signalCode === null) c.kill("SIGTERM");
  });
}

/**
 * One replay of a parallel proof (2026-12-07): the script is started as `runScript` starts it, and every line it
 * would print goes to `say`, so that the caller prints the replay's block when it ends (kit/prove-parallel.ts).
 */
async function startReplay(t: FoundTest, flags: string[], stop: Stop, say: (line: string) => void): Promise<{ code: number; done: Done | null }> {
  const started = startTest(
    t,
    flags,
    (e) => print(e, say),
    (line) => say(`   ${line}`),
  );
  const all = (stop.others ??= new Set());
  all.add(started.child);
  // A stop that came while the script was being started is passed on at once.
  if (stop.sig) started.child.kill("SIGTERM");
  try {
    return await started.finished;
  } finally {
    all.delete(started.child);
  }
}

/**
 * Start the script, show its progress, return what its `done` line said (null when it never got there). `launch`: the
 * script is started for a queue entry its owner claimed: it gets the ticket in its environment (and nothing else of the
 * owner's does), and the owner records it as the claim's child right after the spawn (2026-12-04, §11.3).
 */
async function runScript(t: FoundTest, flags: string[], json: boolean, stop: Stop, launch?: Launch): Promise<{ code: number; done: Done | null }> {
  // The child's environment is this process's, read when it starts.
  if (launch) process.env[TICKET_ENV] = launch.ticket;
  let started: ReturnType<typeof startTest>;
  try {
    started = startTest(
      t,
      flags,
      (e) => (json ? process.stdout.write(JSON.stringify(e) + "\n") : print(e)),
      (line) => console.error(`   ${line}`),
    );
  } finally {
    if (launch) delete process.env[TICKET_ENV];
  }
  launch?.child(started.child.pid);
  stop.child = started.child;
  // A stop that came while the script was being started is passed on at once.
  if (stop.sig) started.child.kill("SIGTERM");
  try {
    return await started.finished;
  } finally {
    stop.child = undefined;
  }
}

// ── waiting in the org's queue (2026-12-04, docs/REDESIGN.md §11.3, step B2.2) ──
//
// `--wait` makes this process the owner of one queue entry: it joins the queue, asks at each turn whether its entry is
// the head and the org has room (`queueTurn`, which claims it then), and starts its work with the ticket. The work's
// own admission (`takeSlot`, in the child or, for a proof, here) checks every rule again and consumes the entry; a
// refused attempt gives the entry back at its place, and the owner waits again. Without `--wait` nothing here runs.

/** The variable a claimed entry's child is started with. */
const TICKET_ENV = "QA_KIT_QUEUE_TICKET";

/** `waitInQueue` (kit/queue-wait.ts) on the machine: the queue's files under the slot lock, this process's signals, timers. */
async function inQueue<T>(org: string, o: { test: string; kind: QueueKind; alone: boolean; command: string[] }, attempt: (l: Launch) => Promise<T>): Promise<{ ok: T } | { stopped: number }> {
  const owner: QueueOwner = { ...selfProcess(), by: "cli" };
  let current: string | undefined;
  // A process that leaves without its end (a crash) takes its entry with it; the next reader would remove it anyway.
  const leave = (): void => {
    try {
      if (current) queueRemove(org, current);
    } catch {
      /* the next reader removes an entry whose command-line owner is gone */
    }
  };
  process.once("exit", leave);
  try {
    return await waitInQueue(org, o, attempt, {
      owner,
      join: (e) => {
        current = e.id;
        queueJoin(org, e);
      },
      turn: (id) => queueTurn(org, owner, id),
      child: (id, attempt, pid) => queueChild(org, id, attempt, { pid, start: processStart(pid) ?? "" }),
      entry: (id) => queueEntry(org, id),
      remove: (id) => void queueRemove(org, id),
      onStop: (handle) => onStopSignals((s, action) => void (action !== "echo" && handle(s))),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => console.log(`   ${line}`),
    });
  } finally {
    process.off("exit", leave);
  }
}

/** The values a run asks for, checked before it joins a queue: a refusal is exit 2 there, as in the script. */
function inputsPreflight(t: FoundTest, flags: readonly string[]): void {
  const inputs = resolveRunInputs(t.manifest.inputs, inputsAskOf({ sample: flagValue(flags, "sample"), inputs: flagValue(flags, "inputs"), door: flagValue(flags, "door"), end: flagValue(flags, "end") }));
  // The same door refusal the script makes before its slot (kit/run.ts `test`), so that no such run waits in a queue.
  if (inputs && !doorHasRequired(t.manifest.required, inputs.runDoor)) throw new InputsRefused(`no required assertions for a run on the ${inputs.runDoor} door: this test's "required" names none that applies to it`);
}

/** The flags without the ones the runner reads itself. */
const without = (flags: readonly string[], ...names: string[]): string[] => flags.filter((f) => !names.includes(f));

function print(e: Record<string, unknown>, say: (text: string) => void = (text) => console.log(text)): void {
  const s = (k: string) => String(e[k] ?? "");
  switch (e["ev"]) {
    case "start":
      say(`\n── ${s("test")} · ${s("title")}\n   run ${s("runId")} · org ${s("org")} · ${s("door")}${e["persona"] ? ` · as ${s("persona")}` : ""}\n`);
      break;
    case "step":
      if (e["phase"] === "end") say(`   ${e["status"] === "passed" ? "✓" : "✗"} step ${s("index")}  ${s("name")}  (${s("door")}, ${Math.round(Number(e["durationMs"]) / 100) / 10} s)${e["error"] ? `\n       ${s("error")}` : ""}`);
      break;
    case "check":
      say(`       ${e["status"] === "PASS" ? "✓" : e["status"] === "FAIL" ? "✗" : "?"} ${s("name")}${e["finding"] ? `  — ${s("finding")}` : e["status"] === "FAIL" ? `  — expected ${JSON.stringify(e["expected"])}, got ${JSON.stringify(e["actual"])}` : e["status"] !== "PASS" ? `  — ${s("status")}` : ""}`);
      break;
    case "log":
      say(`       · ${s("message")}`);
      break;
    case "done": {
      const c = e["counts"] as Done["counts"];
      say(`\n   verdict ${s("verdict")} · ${c.passed} passed · ${c.failed} failed · ${c.skipped} open\n   cleanup ${s("cleanup")}\n   report  ${s("report")}\n`);
      break;
    }
  }
}

function list(): void {
  const last = lastRuns();
  const tests = findTests();
  if (!tests.length) return console.log("no tests yet — npm run test:new -- <kind> <id> \"<title>\"");
  // One reading of the tree for every test: what they share is read once (kit/deps.ts).
  const graph = new DepGraph();
  for (const t of tests) {
    const m = t.manifest;
    // The default context's newest run; a newer one elsewhere is said beside it, as "changed since proven" is.
    const { last: l, note } = lastInContext(m, last.get(m.id) ?? []);
    if (note) m.title += `\n          (${note})`;
    // What the proof says, when it is not the plain one: a changed test, a proof made in another context, earlier code.
    const changed = changedSinceProven(m, scriptSha(t));
    const where = provenContextNote(m);
    if (changed) m.title += "\n          (changed since proven: its script, a file beside it or what its manifest makes a run do; prove again)";
    else if (where) m.title += `\n          (proven ${where}, not in the test's default context)`;
    // On the current code by its proof ("proven"), by its last confirmation ("proven, confirmed <day>"), or by neither (2026-12-03).
    // A test proven per sample, not yet in every one (2026-12-04).
    const partly = samplesNote(m, scriptSha(t));
    if (partly) m.title += `\n          (${partly}: npm run test:prove -- ${m.id} --sample <id>)`;
    if (!changed && m.status === "proven" && m.proven) {
      const s = proofStanding(m.proven, codeShaOf(t, m.proven.org ?? m.orgs[0], graph));
      if (!s.current) m.title += `\n          (the tool changed since its proof, which stands; a replay is not owed (owner, 2026-12-12): npm run test:confirm -- ${m.id} re-checks the result when wanted)`;
      else if (s.confirmedOn) m.title += `\n          (proven, confirmed ${s.confirmedOn}: proved on earlier code, its result reproduced once on the current code${m.proven.confirmed ? `, run ${m.proven.confirmed.run}` : ""})`;
    }
    console.log(`${(t.example ? "example" : m.kind).padEnd(9)} ${m.id.padEnd(34)} ${(changed ? "changed" : m.status).padEnd(7)} ${m.door.padEnd(5)} ${(m.persona ?? "operator").padEnd(9)} ${l ? `${l.verdict} ${l.runId}` : "never run"}\n          ${m.title}`);
  }
}

/**
 * Write the index, or with `check` compare it with the file that is there: exit code 1 when a test is missing
 * from it, is no longer there, or changed what it says of itself. The two last columns (status, last run) move
 * with every run and proof on one machine, so the check leaves them out.
 */
function writeIndex(check = false): number {
  const last = lastRuns();
  // The index is the client's library; the tool's examples are not part of it.
  const tests = findTests().filter((t) => !t.example);
  const lines = [
    "# Tests",
    "",
    "Generated by `npm run test:index` from the manifests (`test.json`) and the newest run of each test. Do not edit.",
    "Before writing a new test, search the **Covers** column: a test that already touches the page or object is the place to start.",
    "",
    "| Kind | Id | What it shows | Door | As | Writes | Covers | Status | Last run |",
    "|---|---|---|---|---|---|---|---|---|",
    ...tests.map((t) => {
      const m = t.manifest;
      // One row per test, with the run of its default context (its first org, its own persona).
      const l = lastInContext(m, last.get(m.id) ?? []).last;
      return `| ${m.kind} | [${m.id}](${t.script.replace(/^tests\//, "")}) | ${m.title} | ${m.door} | ${m.persona ?? "operator"} | ${m.writes.join(", ") || "—"} | ${m.covers.join(", ")} | ${m.status} | ${l ? `${l.verdict} · ${l.runId}` : "never"} |`;
    }),
    "",
  ];
  if (check) {
    const stable = (text: string): string => text.split("\n").map((l) => (l.startsWith("| ") ? l.split(" | ").slice(0, 7).join(" | ") : l)).join("\n");
    const file = join(TESTS_ROOT, "INDEX.md");
    const same = existsSync(file) && stable(readFileSync(file, "utf-8")) === stable(lines.join("\n"));
    console.log(same ? `tests/INDEX.md lists the ${tests.length} test(s) that exist ✓` : "tests/INDEX.md does not match the tests that exist: npm run maps:refresh");
    return same ? 0 : 1;
  }
  writeFileSync(join(TESTS_ROOT, "INDEX.md"), lines.join("\n"));
  console.log(`tests/INDEX.md — ${tests.length} test(s)`);
  return 0;
}

/** Two replays prove one script only if the code under them was the same: the test's own closure (kit/deps.ts), read before and after each. */
async function prove(t: FoundTest, flags: string[], ticket?: string, parallel = false): Promise<number> {
  const sha = scriptSha(t);
  // A test that declares inputs is proven per sample: the one named, or every one in turn (2026-12-04, §11.4a). Values
  // of one's own are a run recorded with its inputs, never a proof. Refused before the slot is taken.
  const samples = samplesToProve(t.manifest, flags);
  // The proof holds one slot from the first replay to the end of the second, so nothing takes its place between.
  const org = flagValue(flags, "org") ?? t.manifest.orgs[0]!;
  // The code under the replays: what this test's script imports, the engagement's configuration and the org config
  // (kit/deps.ts, 2026-12-03; until then all of the code of every test).
  const code = depsOf(t, org).code;
  // The test itself as this proof records it: the script's fingerprint, and the manifest's as it was loaded. Read
  // again after each replay and before the proof is published (`ownMoved`, kit/prove-guard.ts, 2026-12-07).
  const own: OwnPrint = { script: sha, manifest: manifestShaOf(t.manifest) };
  // Not alone any more: the replay that "lost a product" on 2026-12-03 sat on a Login As made by the dashboard
  // (org audit trail, 06:18:00 UTC), as did every other failure of the parallel rounds. A proof takes one slot.
  // A test that signs in as a QA user is the exception: each of its replays makes a Login As, which throws the
  // operator's other sessions out for a moment, so its proof keeps the org to itself from start to end.
  // The persona the replays will really sign in as: the flag over the manifest, in both spellings, asked of the same
  // function the run asks (review, 2026-12-03: `--persona salesRep` on a test without one was taken for the operator).
  const asPersona = !!effectivePersona(t.manifest, flagValue(flags, "persona"));
  // A queue's ticket is consumed here, by the prover's own slot (`--wait`, or one inherited from whoever started it);
  // the replays never get it: they are admitted beside their proof before the queue is consulted (§11.3).
  // `--parallel` (2026-12-07, kit/prove-parallel.ts): refused here, before any slot, and never turned into a proof
  // of one replay after the other without saying so.
  if (parallel) {
    const no = parallelRefusal({ test: t.manifest.id, org, persona: asPersona, wait: !!ticket, cap: slotCap(org), counted: slotHolders(org).filter((h) => !h.uncounted).length });
    if (no) {
      console.log(`✗ not proven, nothing was run: ${no}`);
      return 2;
    }
  }
  // 2026-12-12: a proof as a QA user no longer keeps the org to itself: a Login As was measured to leave the
  // sessions beside it alone, and each replay's switch takes its turn among switches (`switchTurn`).
  const slot = takeSlot(org, { test: t.manifest.id, kind: "proof", ...(ticket ? { ticket } : {}) });
  delete process.env[TICKET_ENV];
  // Two replays at once are two browser sessions: the proof holds a second counted slot for the second one, under a
  // tag of this process, by the rules of any slot (the cap, the queue, a session that is alone). Each replay is then
  // admitted beside its proof, outside the count and before the queue is consulted, as a sequential replay is.
  let second: { release(): void } | undefined;
  if (parallel) {
    try {
      second = takeSlot(org, { test: secondSlotTest(t.manifest.id), kind: "proof", tag: SECOND_SLOT_TAG });
    } catch (e) {
      slot.release();
      console.log(`✗ not proven, nothing was run: --parallel needs a second slot on org ${org}, and it was refused: ${(e as Error).message}
   Run it without --parallel (add --wait to wait for a slot), or start it again when two slots are free (npm run test:slots).`);
      return 2;
    }
  }
  process.env["QA_KIT_SLOT_HELD"] = "1";
  // A test that plans from the capture is proven on one capture (§11.4 rule 6, 2026-12-04): its id is read once, here,
  // and both replays of every sample read that one (`readRunCapture` in kit/capture.ts), whatever a discovery does
  // meanwhile. A test without inputs reads no capture and gets no pin.
  const pin = t.manifest.inputs ? captureToPin(engagementPaths(ENGAGEMENT_ROOT), org) : null;
  if (pin) {
    process.env[CAPTURE_PIN_ENV] = pin;
    console.log(`   the replays plan from capture ${pin} (pinned for this proof)`);
  }
  // A signal stops the replay under way the way any run stops (report, cleanup), and the proof with it (2026-12-03).
  const stop: Stop = {};
  const dispose = forwardStops(stop);
  try {
    if (!samples.length) return await proveHeld(t, flags, sha, code, org, stop, own, parallel);
    const plain = flagsWithout(flags, "sample");
    for (const s of samples) {
      console.log(`\n══ sample ${s} (${samples.indexOf(s) + 1} of ${samples.length}) ══`);
      const r = await proveHeld(t, [...plain, "--sample", s], sha, code, org, stop, own, parallel, s);
      if (r !== 0) return r;
    }
    const standing = samplesStanding(freshManifest(t), sha);
    console.log(
      standing.missing.length
        ? `\n${t.manifest.id}: proven ${standing.proven.length} of ${standing.proven.length + standing.missing.length} samples; not yet: ${standing.missing.join(", ")} (npm run test:prove -- ${t.manifest.id} --sample <id>). The test is "proven" when every sample is.`
        : `\n✓ ${t.manifest.id} is proven: every sample is (${standing.proven.join(", ")}).`,
    );
    return 0;
  } finally {
    dispose();
    delete process.env["QA_KIT_SLOT_HELD"];
    if (pin) delete process.env[CAPTURE_PIN_ENV];
    second?.release();
    slot.release();
  }
}

/** A proof that was stopped leaves the manifest as it was: a stop is not evidence for the test or against it. */
function stoppedProof(stop: Stop, n: number): number | null {
  if (!stop.sig) return null;
  console.log(`✗ not proven: the proof was stopped by ${stop.sig} ${n ? `during replay ${n}` : "before it ended"}. The manifest is left as it was.`);
  return stop.sig === "SIGINT" ? 130 : 143;
}

/** The refusal when the test's own code changed under a replay: which files, and that edits elsewhere would not have counted. */
const codeMovedWords = (files: readonly string[]): string =>
  `${files.length === 1 ? "a file" : `${files.length} files`} this test stands on changed (${files.slice(0, 8).join(", ")}${files.length > 8 ? `, and ${files.length - 8} more` : ""}): edited here or by another session. Only what the test imports, the engagement's configuration and its org config count; edits elsewhere do not`;

async function proveHeld(t: FoundTest, flags: string[], sha: string, codeBefore: ReadonlyMap<string, string>, org: string, stop: Stop, own: OwnPrint, parallel: boolean, sample?: string): Promise<number> {
  const kit = shaOfParts(codeBefore);
  const runs: string[] = [];
  const checks: number[] = [];
  let first: Done | null = null;
  // A failed replay makes the test a draft again; a sample's failed replay drops that sample's proof only (2026-12-04).
  const draft = (): void => setStatus(t, sample ? withoutSampleProof(freshManifest(t), sample, sha) : { status: "draft" });
  const stays = sample ? `Sample ${sample} is not proven` : `The manifest stays "draft"`;
  const refuse = (no: string): number => {
    console.log(`✗ not proven: ${no} ${stays}.`);
    draft();
    return 1;
  };
  if (parallel) {
    const before = stoppedProof(stop, 0);
    if (before !== null) return before;
    const early = ownMoved(own, t.dir);
    if (early) {
      console.log(`✗ not proven: before the replays${sample ? ` of sample ${sample}` : ""}, ${early} since this proof was started. Run the proof again. The manifest is left as it was.`);
      return 1;
    }
    // Both replays at once; the code under them and the test itself are read again when both have ended, against
    // what they were before the first started (the same two readings a sequential proof makes after each replay).
    const out = await proveInParallel(
      {
        start: (_n, say) => startReplay(t, flags, stop, say),
        stopped: () => stop.sig,
        moved: () => {
          const code = midRunChange(codeBefore, depsOf(t, org).code);
          if (code) return codeMovedWords(code.files);
          const edited = ownMoved(own, t.dir);
          return edited ? `${edited} (edited here or by another session)` : null;
        },
        print: (block) => console.log(block),
      },
      sha,
      sample,
    );
    if ("stopped" in out) return stoppedProof(stop, 0) ?? 143;
    if ("refused" in out) return refuse(out.refused);
    first = out.proven[0];
    for (const d of out.proven) {
      runs.push(d.runId);
      checks.push(d.counts.passed + d.counts.failed);
    }
  }
  for (const n of parallel ? [] : [1, 2]) {
    const before = stoppedProof(stop, 0);
    if (before !== null) return before;
    // Before the first replay too: with --wait the manifest was loaded before the wait, and it is that one the proof records.
    const early = n === 1 ? ownMoved(own, t.dir) : null;
    if (early) {
      console.log(`✗ not proven: before replay 1${sample ? ` of sample ${sample}` : ""}, ${early} since this proof was started. Run the proof again. The manifest is left as it was.`);
      return 1;
    }
    console.log(`\n══ replay ${n} of 2${sample ? ` of sample ${sample}` : ""} ══`);
    const { code, done } = await runScript(t, flags, false, stop);
    const stopped = stoppedProof(stop, n);
    if (stopped !== null) return stopped;
    // Another chat may have edited what this test stands on while a replay ran: then the two replays did not run the
    // same code. Only the test's own closure is read again (2026-12-03): an edit of an action it does not import goes on.
    const moved = midRunChange(codeBefore, depsOf(t, org).code);
    if (moved) {
      console.log(`✗ not proven: while replay ${n} ran, ${codeMovedWords(moved.files)}. Run the proof again. ${stays}.`);
      draft();
      return 1;
    }
    // The test itself, the same way (2026-12-07): the proof records the manifest's fingerprint as it was loaded at the
    // start, and an edit of test.json under a replay gave a proof that read "changed since proven" at once.
    const edited = ownMoved(own, t.dir);
    if (edited) {
      console.log(`✗ not proven: while replay ${n} ran, ${edited} (edited here or by another session). Run the proof again. ${stays}.`);
      draft();
      return 1;
    }
    // Clean = the script ran to its end (no step failed: a run that stopped early agrees with itself and proves nothing), cleaned up, and judged every check the same way as the other replay.
    // The verdict need not be PASS: a test that shows a real defect is proven when it shows it every time.
    // Asked of one function, which the parallel proof asks too (`replayRefusal`, kit/prove-parallel.ts): undeclared
    // writes, clean by `replayUnclean` (the exit code included), the same judgement, at least one judged check, the
    // sample asked for, the same context.
    const no = replayRefusal(n, { code, done }, sha, first, sample);
    if (no) return refuse(no);
    first ??= done;
    runs.push(done!.runId);
    checks.push(done!.counts.passed + done!.counts.failed);
  }
  const last = stoppedProof(stop, 0);
  if (last !== null) return last;
  // Once more, immediately before the proof is published: what is recorded must be the test that is on disk.
  const editedLast = ownMoved(own, t.dir);
  if (editedLast) {
    console.log(`✗ not proven: after the replays and before the proof was recorded, ${editedLast} (edited here or by another session). Run the proof again. ${stays}.`);
    draft();
    return 1;
  }
  const f = first!;
  const how = parallel ? "at the same time" : "in a row";
  const proven: ProvenRecord = {
    runs,
    scriptSha: sha,
    verdict: f.verdict,
    kit,
    manifestSha: own.manifest,
    ...(f.org !== undefined ? { org: f.org } : {}),
    ...(f.orgId !== undefined ? { orgId: f.orgId } : {}),
    ...(f.persona !== undefined ? { persona: f.persona } : {}),
    ...(f.params !== undefined ? { params: f.params } : {}),
    checks,
    // What a later `test:confirm` must match (2026-12-03): the result signature, exactly; the checks signature and the
    // per-criterion verdicts stay beside it.
    ...(f.checksSig ? { checksSig: f.checksSig } : {}),
    ...(f.resultSig ? { resultSig: f.resultSig } : {}),
    ...(f.acs ? { acs: f.acs } : {}),
    ...(f.inputs ? { inputs: f.inputs } : {}),
  };
  if (sample) {
    const patch = withSampleProof(freshManifest(t), sample, proven, sha);
    setStatus(t, patch);
    writeIndex();
    console.log(`✓ sample ${sample} proven: two replays ${how} agree (verdict ${f.verdict}; ${checks.join(" and ")} checks; ${runs.join(", ")}), script ${sha}, values ${f.inputs?.sha ?? "?"}.`);
    return 0;
  }
  setStatus(t, { status: "proven", proven });
  writeIndex();
  const where = provenContextNote({ ...t.manifest, status: "proven", proven });
  console.log(`✓ proven${where ? ` ${where}` : ""}: two replays ${how} agree (verdict ${f.verdict}; ${checks.join(" and ")} checks; ${runs.join(", ")}), script ${sha}. Changing run.ts, a file beside it, or what test.json makes a run do (door, persona, writes, params, criteria, orgs) makes it a draft again.`);
  return 0;
}

/** The manifest as it is on disk now: a sample's proof is written on top of what the earlier samples wrote. */
const freshManifest = (t: FoundTest): TestManifest => (t.example ? t.manifest : readManifest(t.dir));

/** `--name v` and `--name=v` taken out of the flags. */
function flagsWithout(flags: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    if (f === `--${name}`) {
      i++;
      continue;
    }
    if (f.startsWith(`--${name}=`)) continue;
    out.push(f);
  }
  return out;
}

/**
 * The samples a proof replays (2026-12-04): none for a test without inputs (asked for one, refused); the one named;
 * else every declared sample in turn. `--inputs` is refused: values of one's own are never a proof (§11.4a).
 */
function samplesToProve(m: TestManifest, flags: readonly string[]): string[] {
  if (flagValue(flags, "inputs") !== undefined || flags.includes("--inputs")) throw new InputsRefused("a proof is made per sample, never of values of one's own: --inputs is refused (prove a sample: --sample <id>)");
  const own = ownDoorOrEnd(flags);
  if (own) throw new InputsRefused(own);
  const asked = flagValue(flags, "sample");
  const all = declaredSamples(m);
  if (!m.inputs) {
    if (asked !== undefined || flags.includes("--sample")) throw new InputsRefused("this test declares no inputs: --sample is refused");
    return [];
  }
  if (asked === undefined) return all;
  if (!all.includes(asked)) throw new InputsRefused(`no sample "${asked}": the test declares ${all.join(", ")}`);
  return [asked];
}

/**
 * `--door` or `--end` given to a proof: refused (2026-12-04). A sample is proven (and confirmed, whose flags are its
 * proof's context only) on its own door and the declaration's default end; another door or end is a run recorded with
 * its inputs (`test:run`).
 */
function ownDoorOrEnd(flags: readonly string[]): string | null {
  const given = ["door", "end"].filter((n) => flags.some((f) => f === `--${n}` || f.startsWith(`--${n}=`)));
  return given.length ? `${given.map((n) => `--${n}`).join(" and ")} ${given.length > 1 ? "are" : "is"} refused: a sample is proven and confirmed on its own door and the declared default end; run another with npm run test:run` : null;
}

/** Written whole or not at all: a stop or a crash in the middle must not leave a torn test.json (2026-12-03). */
function setStatus(t: FoundTest, patch: Pick<TestManifest, "status" | "proven">): void {
  // An example's proof is a fact about this engagement's org and is kept on its side (`exampleProofFile`).
  if (t.example) {
    const proof = exampleProofFile(t.manifest.id);
    mkdirSync(dirname(proof), { recursive: true });
    const tmp = `${proof}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(patch, null, 2) + "\n");
    renameSync(tmp, proof);
    return;
  }
  const file = join(t.dir, "test.json");
  const m = JSON.parse(readFileSync(file, "utf8")) as TestManifest;
  delete m.proven;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...m, ...patch }, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Only `--<name> <value>` pairs of the names given; anything else is a usage error (nothing starts from a typo). */
function onlyValueFlags(flags: readonly string[], names: readonly string[]): boolean {
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    const eq = /^--([a-z]+)=(.+)$/.exec(f);
    if (eq && names.includes(eq[1]!)) continue;
    const name = f.startsWith("--") ? f.slice(2) : "";
    if (!names.includes(name) || flags[i + 1] === undefined || flags[i + 1]!.startsWith("--")) return false;
    i++;
  }
  return true;
}

/**
 * One replay that shows whether a proof's result still reproduces on the current code (2026-12-03; kit/confirm.ts).
 * It is not a second proof. Refused before anything starts unless the test is proven, unchanged since (the proof must
 * record the manifest's fingerprint), and replayed in the proof's own context: its org, persona and parameters are
 * taken from the proof's record, and a flag that names another is refused. The replay takes its own slot, as a run
 * does, and is started and stopped the way a proof's replay is. Only a clean replay that gives the proof's result
 * again changes the manifest, and then only `proven.confirmed` (plus, for a proof made before the record held them,
 * the proof's own signatures and criteria verdicts and the result signature it is compared on from then on).
 */
/**
 * A test proven per sample is confirmed per sample (2026-12-04): the one named, or each proven sample in turn, one
 * replay each; with `--wait`, each replay waits in the queue for its own turn. Any other test: one replay, as before.
 */
async function confirm(t: FoundTest, flags: string[], wait: boolean): Promise<number> {
  const m = t.manifest;
  const one = async (f: string[], sample?: string): Promise<number> => {
    if (!wait) return confirmOne(t, f, sample);
    // Refused before joining (review, 2026-12-04): a proof that can never be confirmed must not wait at the head of the
    // queue. It is asked again after the wait, on the manifest as it is then (`confirmOne`).
    const pre = confirmCheck(t, f, sample);
    if ("refuse" in pre) {
      console.log(`✗ not confirmed, nothing was run or queued: ${pre.refuse}`);
      return 2;
    }
    const org = flagValue(f, "org") ?? (sample ? m.proven?.samples?.[sample]?.org : m.proven?.org) ?? m.orgs[0]!;
    const q = await inQueue(org, { test: m.id, kind: "confirm", alone: false, command: ["test:confirm", m.id, ...f] }, (l) => confirmOne(t, f, sample, l));
    return "stopped" in q ? q.stopped : q.ok;
  };
  if (!m.inputs) {
    if (flags.includes("--sample")) {
      console.log(`✗ not confirmed, nothing was run: ${m.id} declares no inputs, so it has no samples`);
      return 2;
    }
    return one(flags);
  }
  const asked = flagValue(flags, "sample");
  const recorded = Object.keys(m.proven?.samples ?? {});
  const samples = asked !== undefined ? [asked] : declaredSamples(m).filter((s) => recorded.includes(s));
  if (!samples.length) {
    console.log(`✗ not confirmed, nothing was run: no sample of ${m.id} is proven. Run: npm run test:prove -- ${m.id}`);
    return 2;
  }
  const plain = flagsWithout(flags, "sample");
  for (const s of samples) {
    if (samples.length > 1) console.log(`\n══ sample ${s} (${samples.indexOf(s) + 1} of ${samples.length}) ══`);
    const r = await one(plain, s);
    if (r !== 0) return r;
  }
  return 0;
}

/**
 * Whether a confirmation may run, on the manifest as it is on disk now: the facts it is judged against, or the refusal.
 * Asked before a `--wait` joins the queue and again when its turn comes.
 */
function confirmCheck(t: FoundTest, flags: readonly string[], sample?: string): { refuse: string } | { m: TestManifest; sha: string; asked: ReturnType<typeof askedContext>; facts: ProofFacts } {
  // The manifest as the sample's proof sees it: its record as the proof (a test without inputs: as it is).
  const m = sample ? sampleManifest(freshManifest(t), sample) : freshManifest(t);
  const sha = scriptSha(t);
  const orgFlag = flagValue(flags, "org");
  const personaFlag = flagValue(flags, "persona");
  const paramFlags = paramsOfFlags(flags);
  const asked = askedContext(m, { ...(orgFlag ? { org: orgFlag } : {}), ...(personaFlag ? { persona: personaFlag } : {}), ...(paramFlags ? { params: paramFlags } : {}), ...(sample ? { sample } : {}) });
  const pre = confirmPreflight(m, sha, asked);
  if ("refuse" in pre) return { refuse: `${sample ? `sample ${sample}: ` : ""}${pre.refuse}` };
  return { m, sha, asked, facts: pre.facts };
}

async function confirmOne(t: FoundTest, flags: string[], sample?: string, launch?: Launch): Promise<number> {
  const pre = confirmCheck(t, flags, sample);
  if ("refuse" in pre) {
    console.log(`✗ not confirmed, nothing was run: ${pre.refuse}`);
    return 2;
  }
  const { m, sha, asked, facts } = pre;
  if (facts.readFrom) console.log(`   the proof's record lacks part of what it judged; read from its proving run ${facts.readFrom}; a confirmation stores it in the proof`);
  if (facts.by === "legacy") console.log(`   the proof predates the result signature: compared on the checks signature, the verdict and each criterion's verdict, once; a confirmation stores the result signature for the next one`);
  // The test's own code (kit/deps.ts), read again after the replay: only an edit inside it refuses the confirmation.
  const before = depsOf(t, asked.org).code;
  const kit = shaOfParts(before);
  const stop: Stop = {};
  const dispose = forwardStops(stop);
  let ran: { code: number; done: Done | null };
  try {
    const where = provenContextNote(m);
    console.log(`\n══ replaying the proof of ${m.id}${sample ? ` (sample ${sample})` : ""} once on the current code${where ? ` (${where})` : ""} ══`);
    ran = await runScript(t, replayFlags(asked), false, stop, launch);
  } finally {
    dispose();
  }
  const { code, done } = ran;
  // Refused at admission by the queue: no evidence either way; its owner waits for the next turn (`inQueue`).
  if (launch?.requeued()) return 2;
  if (done) writeIndex();
  // A stop is not evidence for the proof or against it: the manifest is left as it was, as a stopped proof leaves it.
  if (stop.sig) {
    console.log(`✗ not confirmed: the replay was stopped by ${stop.sig}. The manifest is left as it was.`);
    return stop.sig === "SIGINT" ? 130 : 143;
  }
  const moved = midRunChange(before, depsOf(t, asked.org).code);
  if (moved) {
    console.log(`✗ not confirmed: while the replay ran, ${codeMovedWords(moved.files)}. Run the confirmation again. The manifest is left as it was.`);
    return 1;
  }
  const outcome = judgeConfirm(facts, done, code, sha);
  if (outcome.kind === "unclean") {
    console.log(`✗ not confirmed: ${outcome.why}. The manifest is left as it was.`);
    return outcome.exit;
  }
  const now = dirname(done!.report);
  const then = runFolder(facts.run);
  if (outcome.kind === "differs") {
    console.log(`✗ not confirmed: the replay's result differs from the proof's. The manifest is left as it was.`);
    console.log(`   verdict ${outcome.verdictThen} then ${outcome.verdictNow}; ${outcome.by === "result" ? "result" : "checks"} signature ${outcome.sigThen} then ${outcome.sigNow}`);
    // The criteria and rows that moved, from the proving run's own records when its folder is on this machine.
    const acsThen = outcome.acsThen ?? readProvingReport(facts.run)?.acs;
    if (acsThen) for (const r of acDiff(acsThen, outcome.acsNow)) console.log(`     criterion ${r}`);
    const a = readCheckRows(then);
    const b = readCheckRows(now);
    if (a && b) {
      const rows = checkRowDiff(a, b);
      for (const r of rows.slice(0, 20)) console.log(`     ${r}`);
      if (rows.length > 20) console.log(`     … and ${rows.length - 20} more`);
      if (!rows.length) console.log(`     no row changed its status by name: a row moved to another criterion or group, or became a part not run; compare the two reports`);
    }
    console.log(`   the proof's report: ${then}\n   this replay's:      ${now}`);
    console.log(`   A person decides which changed, the org or the code. If the new result is right, prove the test again: npm run test:prove -- ${m.id}`);
    return 1;
  }
  // The proof stays as its two replays made it; the confirmation is recorded beside it. A proof made before the record
  // held its signatures keeps the ones it was judged by from now on, so it no longer needs the old run folder.
  const record = confirmedRecord(m.proven!, { run: done!.runId, at: new Date().toISOString(), kit, ...(done!.resultSig ? { resultSig: done!.resultSig } : {}) }, facts);
  setStatus(t, sample ? withSampleProof(freshManifest(t), sample, record, sha) : { status: "proven", proven: record });
  console.log(`✓ confirmed${sample ? ` (sample ${sample})` : ""}: the earlier result of ${m.id} reproduces on the current code (code ${kit}). Replay ${done!.runId} ran cleanly in the proof's context and gave ${comparedWords(facts.by)}; verdict ${done!.verdict}. This is one replay, not a second proof: the proof's own record is unchanged, the confirmation is recorded beside it.`);
  return 0;
}

/**
 * `npm run test:deps -- <id>` (2026-12-03): what one test stands on, by area (kit/deps.ts), so a person can see it.
 * The org is `--org`, else the proof's, else the manifest's first. `--files` lists the engine's files one by one.
 */
function deps(t: FoundTest, org: string, files: boolean): number {
  const g = new DepGraph();
  const d = depsOf(t, org, g);
  const r = { engagementLabel: DEP_ROOTS.engagementLabel, actionsLabel: g.label(DEP_ROOTS.actions) };
  console.log(`${t.manifest.id} on ${org}: ${d.code.size} file(s) of code and configuration (fingerprint ${shaOfParts(d.code)}), and its own folder`);
  console.log(`\n  own folder (${d.own.size} imported; the whole folder is the test's own fingerprint)`);
  for (const f of [...d.own.keys()].sort()) console.log(`    ${f}`);
  const groups = byArea(d.code.keys(), r);
  const base = groups.filter(([a]) => a.startsWith("base/"));
  for (const [area, list] of groups) {
    if (area.startsWith("base/")) {
      if (area === base[0]![0]) console.log(`\n  base (${base.reduce((n, [, l]) => n + l.length, 0)} in ${base.length} module(s))${files ? "" : "; --files lists them"}`);
      console.log(`    ${area.padEnd(28)} ${String(list.length).padStart(3)}`);
      if (files) for (const f of list) console.log(`      ${f}`);
      continue;
    }
    console.log(`\n  ${area} (${list.length})`);
    for (const f of list) console.log(`    ${f}${d.dynamic.includes(f) ? "   (reached by a computed import: kit/deps.ts, DYNAMIC_LOADS)" : ""}`);
  }
  return 0;
}

/**
 * `npm run test:affected [-- <git ref>]` (2026-12-03): the tests a change touches, and what to run next. The change
 * is the working tree (untracked files included) against `HEAD`, or against the ref given (`origin/main`). Reads
 * local files and git only.
 */
function affected(ref: string | undefined): number {
  const git = (args: string[]): string[] => {
    const r = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim() || `exit ${r.status}`}`);
    return r.stdout.split("\n").filter(Boolean);
  };
  const against = ref ?? "HEAD";
  const changed = [...new Set([...git(["diff", "--name-only", "--no-renames", against, "--"]), ...git(["ls-files", "--others", "--exclude-standard"])])].sort();
  console.log(`changed against ${against} (the working tree, untracked files included): ${changed.length} file(s)`);
  if (!changed.length) return 0;
  const g = new DepGraph();
  const inputs: AffectedInput[] = findTests().map((t) => {
    const m = t.manifest;
    // Every org the test runs on: an org config touches the tests that run on it.
    const orgs = [...new Set([...m.orgs, ...(m.proven?.org ? [m.proven.org] : [])])];
    const code = new Set(orgs.flatMap((o) => [...depsOf(t, o, g).code.keys()]));
    return { id: m.id, folder: relative(REPO_ROOT, t.dir).split("\\").join("/"), status: m.status, code, manifestChanged: changedSinceProven(m, scriptSha(t)) };
  });
  const out = affectedBy(changed, inputs);
  const how = { prove: "npm run test:prove", confirm: "npm run test:confirm", none: "nothing to run" } as const;
  const why = { script: "its script or a file beside it", manifest: "its test.json", notes: "its NOTES.md", code: "code or configuration it stands on" } as const;
  if (!out.tests.length) console.log(`\nno test depends on any of them.`);
  for (const t of out.tests) {
    console.log(`\n${t.id.padEnd(34)} ${t.status.padEnd(7)} → ${t.run === "none" ? `${how.none} (notes, or words of the manifest only)` : `${how[t.run]} -- ${t.id}`}`);
    for (const f of t.files) console.log(`    ${f.file}   (${why[f.why]})`);
  }
  if (out.untouched.length) console.log(`\nno test stands on: ${out.untouched.join(", ")}`);
  if (out.commands.length) {
    console.log(`\nnext:`);
    for (const c of out.commands) console.log(`  ${c}`);
    if (out.commands.includes("npm run test:smoke")) console.log(`  (kit/, base/ or scripts/lib/ changed: verify and the smoke check come first, per kit/README.md)`);
  }
  return 0;
}

/** The queue of an org, in order: what waits, who owns it, its state. */
function printQueue(org: string, q: ReturnType<typeof queueList>): void {
  console.log(`${org}: ${q.live.length} waiting${q.skipped.length ? `, ${q.skipped.length} kept for a dashboard that is gone` : ""}`);
  const line = (e: QueueEntry, at: string): string =>
    `  ${at.padStart(3)}  ${e.id}  ${e.kind.padEnd(7)} ${e.test.padEnd(28)} ${e.state.padEnd(7)} since ${e.enqueuedAt.slice(11, 16)} UTC  by ${e.by} (pid ${e.owner.pid})${e.alone ? "   alone" : ""}${e.claim?.child ? `   child pid ${e.claim.child.pid}` : ""}`;
  q.live.forEach((e, i) => console.log(line(e, String(i + 1))));
  for (const e of q.skipped) console.log(line(e, "-"));
  for (const f of q.unreadable) console.log(`    ?  ${f}: does not parse; left as it is`);
}

/** `test:queue -- remove <entry>`: the entry goes first (its claim can no longer be admitted), then a started child is stopped. */
function removeQueued(org: string, id: string): number {
  const r = queueRemove(org, id);
  if (!r.removed) {
    console.log(`✗ ${org}: no queue entry ${id} (npm run test:queue -- --org ${org})`);
    return 1;
  }
  console.log(`✓ removed ${id} from the queue of ${org}`);
  const c = r.signal;
  if (c && processStart(c.pid) === c.start) {
    process.kill(c.pid, "SIGTERM");
    console.log(`  its started run (pid ${c.pid}) was asked to stop: it writes its report and deletes its records by ledger Id`);
  }
  return 0;
}

/** Where a script's slot file is: the formula of kit/slots.ts (`dirOf`), which does not export it. */
const slotFileOf = (org: string, pid: number): string => join(process.env["QA_KIT_SLOTS_DIR"] || join(ENGAGEMENT_ROOT, "state", "slots"), org, `${pid}.json`);

/** The `"smokeTest"` of this checkout's `engagement.json`, checked (kit/smoke.ts). Undefined when there is none. */
function smokeTestOf(): string | undefined {
  const file = `${ENGAGEMENT_PATH}/engagement.json`;
  const path = join(REPO_ROOT, file);
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try {
    raw = (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)["smokeTest"];
  } catch (e) {
    throw new Error(`${file}: not valid JSON (${(e as Error).message})`);
  }
  return parseSmokeTest(raw, file, findTests().map((t) => ({ id: t.manifest.id, writes: t.manifest.writes, example: !!t.example })));
}

/**
 * A short check of the kit itself against the org (2026-12-03; kit/smoke.ts): the two examples, then the engagement's
 * writing smoke test to its end, then the same test stopped right after its save was pressed; after each writing stage
 * the org itself is asked what is left. One stage at a time, each an ordinary run with its own slot, marked
 * `QA_KIT_PURPOSE=smoke` so that it is no test's last result. `--strict`: without a `"smokeTest"` nothing starts (exit 3).
 */
async function smoke(flags: string[], strict: boolean): Promise<number> {
  const org = flagValue(flags, "org") ?? defaultOrg();
  const smokeId = smokeTestOf();
  const { plan, refuse, notice } = smokePlan(smokeId, { strict, file: `${ENGAGEMENT_PATH}/engagement.json` });
  if (refuse) {
    console.error(`✗ ${refuse}\n  An automated gate, and a release of the kit to another client, need the writing half, the cleanup and a stop checked.`);
    return 3;
  }
  const tests = new Map(plan.map((s) => [s.test, findTest(s.test)]));
  for (const [id, t] of tests) if (!t.manifest.orgs.includes(org)) throw new Error(`test ${id} is not declared for org ${org} (its manifest lists: ${t.manifest.orgs.join(", ")})`);
  if (notice) console.log(notice);
  const results: { stage: SmokeStage; verdict: StageVerdict; seconds: number; report: string }[] = [];
  const started = Date.now();
  const stop: Stop = {};
  const dispose = forwardStops(stop);
  process.env["QA_KIT_PURPOSE"] = "smoke";
  try {
    for (const stage of plan) {
      if (stop.sig) break;
      console.log(`\n══ stage ${stage.n} of ${plan.length}: ${stage.name} (${stage.test}) on ${org} ══`);
      const t0 = Date.now();
      const r = await smokeStage(tests.get(stage.test)!, stage, org, stop);
      results.push({ stage, verdict: r.verdict, seconds: Math.round((Date.now() - t0) / 1000), report: r.dir ? relative(REPO_ROOT, r.dir) || r.dir : "no run folder (the script did not get to start one)" });
      if (stop.sig) break;
      if (!r.verdict.ok) {
        console.log(`\n✗ smoke stage ${stage.n} (${stage.name}, ${stage.test}) failed: ${r.verdict.why}\n   its report: ${results[results.length - 1]!.report}`);
        break;
      }
    }
  } finally {
    delete process.env["QA_KIT_PURPOSE"];
    dispose();
  }
  console.log(`\nsmoke on ${org}:`);
  for (const r of results) console.log(`  ${r.stage.n}  ${r.stage.name.padEnd(40)} ${(r.verdict.ok ? "pass" : "FAIL").padEnd(5)} ${String(r.seconds).padStart(4)} s  ${r.report}\n       ${r.verdict.why}${r.verdict.outcome ? `\n       outcome: ${r.verdict.outcome}` : ""}`);
  console.log(`  total ${Math.round((Date.now() - started) / 1000)} s`);
  if (stop.sig) {
    console.log(`✗ the smoke check was stopped by ${stop.sig}.`);
    return stop.sig === "SIGINT" ? 130 : 143;
  }
  if (results.length < plan.length || results.some((r) => !r.verdict.ok)) return 1;
  console.log(smokeId ? `✓ the kit works against ${org}: reading, the screen, writing, cleanup (confirmed in the org) and a stop right after a save.` : `✓ the read-only half of the kit works against ${org} (reading, the screen, the report). Writing, cleanup and a stop were NOT checked: no "smokeTest" in ${ENGAGEMENT_PATH}/engagement.json (--strict refuses this).`);
  return 0;
}

/**
 * One stage: the script as a child, its progress shown; in a `stop` stage, SIGTERM once the act that saves was pressed
 * (`STOP_AFTER_PRESS_MS` after its event). Then its run folder is checked, and after a writing stage the org is asked
 * what is left of the run (`orgCheck`).
 */
async function smokeStage(t: FoundTest, stage: SmokeStage, org: string, stop: Stop): Promise<{ verdict: StageVerdict; done: Done | null; dir: string | undefined }> {
  const events: Record<string, unknown>[] = [];
  // What the org check looks at: created since the stage began, less the difference of the two clocks.
  const since = new Date(Date.now() - ORG_CHECK_CLOCK_SLACK_MS);
  let sent = false;
  // Where in the event stream the stop was sent: what is read after it came after the signal.
  let stopAt = 0;
  let timer: NodeJS.Timeout | undefined;
  const started = startTest(
    t,
    ["--org", org],
    (e) => {
      print(e);
      events.push(e);
      if (stage.mode !== "stop" || timer || !stopNow(events)) return;
      console.log(`   → the act that saves was pressed: SIGTERM in ${STOP_AFTER_PRESS_MS / 1000} s, inside the save (stage ${stage.n})`);
      timer = setTimeout(() => {
        const c = started.child;
        if (c.exitCode !== null || c.signalCode !== null) return;
        sent = true;
        stopAt = events.length;
        console.log(`   → sending SIGTERM to stop the run (stage ${stage.n})`);
        c.kill("SIGTERM");
      }, STOP_AFTER_PRESS_MS);
    },
    (line) => console.error(`   ${line}`),
  );
  stop.child = started.child;
  if (stop.sig) started.child.kill("SIGTERM");
  let code: number;
  let done: Done | null;
  try {
    ({ code, done } = await started.finished);
  } finally {
    stop.child = undefined;
    if (timer) clearTimeout(timer);
  }
  const startEv = events.find((e) => e["ev"] === "start");
  const dir = done ? dirname(done.report) : typeof startEv?.["dir"] === "string" ? (startEv["dir"] as string) : undefined;
  const artifacts = artifactProblems(dir, { screen: stage.screen, test: t.manifest.id });
  if (stage.mode === "run") return { verdict: withArtifacts(judgeRunStage(stage, code, done), artifacts), done, dir };

  // The org's own answer, whatever the run said of itself; skipped only when the person stopped the smoke check.
  let orgVerdict: OrgCheckVerdict | null = null;
  let lookFor: LookFor[] = [];
  try {
    lookFor = lookForOf(events);
  } catch (e) {
    console.log(`   ✗ ${(e as Error).message}`);
  }
  if (lookFor.length && !stop.sig) {
    const by = browserUserOf(events);
    orgVerdict = await orgCheck(org, { lookFor, since: since.toISOString(), ...(by ? { by } : {}) }, stop);
  }
  if (stage.mode === "write") return { verdict: withArtifacts(withOrgCheck(judgeRunStage(stage, code, done), orgVerdict), artifacts), done, dir };
  const pid = started.child.pid;
  const slotFileLeft = pid !== undefined && existsSync(slotFileOf(org, pid));
  const holders = slotHolders(org).filter((h) => h.test === t.manifest.id);
  const verdict = judgeStopStage({ code, done, sent, events, stopAt, holders, slotFileLeft, org: orgVerdict, ...(pid !== undefined ? { pid } : {}) });
  return { verdict: withArtifacts(verdict, artifacts), done, dir };
}

/** The org check (kit/smoke-check/run.ts): a read-only child that queries the org by the writing run's unique name. */
async function orgCheck(org: string, request: OrgCheckRequest, stop: Stop): Promise<OrgCheckVerdict> {
  console.log(`\n   ── asking the org what is left: ${request.lookFor.map((l) => `${l.sobject}.${l.field} ${l.equals !== undefined ? `= ${l.equals}` : `starts with ${l.startsWith}`}`).join(", ")}`);
  const events: Record<string, unknown>[] = [];
  // Not a test of the library: `startTest` needs only where its script is.
  const check: FoundTest = { manifest: { id: ORG_CHECK_ID } as TestManifest, dir: join(REPO_ROOT, "kit", "smoke-check"), script: "kit/smoke-check/run.ts" };
  // The child's environment is this process's, read when it starts.
  process.env[ORG_CHECK_ENV] = JSON.stringify(request);
  let started: ReturnType<typeof startTest>;
  try {
    started = startTest(
      check,
      ["--org", org],
      (e) => {
        events.push(e);
        if (e["ev"] === "query") console.log(`       · ${String(e["name"])}: ${String(e["rows"])} row(s)`);
      },
      (line) => console.error(`   ${line}`),
    );
  } finally {
    delete process.env[ORG_CHECK_ENV];
  }
  stop.child = started.child;
  try {
    const { code } = await started.finished;
    const v = judgeOrgCheck(code, events);
    console.log(`   ${v.ok ? "✓" : "✗"} ${v.why}`);
    return v;
  } finally {
    stop.child = undefined;
  }
}

function scaffold(kind: string, id: string, title: string): void {
  if (!KINDS.includes(kind as TestKind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9-]+$/.test(id)) throw new Error("id: letters, digits and dashes");
  if (findTests().some((t) => t.manifest.id.toLowerCase() === id.toLowerCase())) throw new Error(`a test "${id}" already exists`);
  const dir = join(TESTS_ROOT, kind, id);
  mkdirSync(dir, { recursive: true });
  const files = scaffoldFiles(kind as TestKind, id, title, defaultOrg());
  writeFileSync(join(dir, "test.json"), JSON.stringify(files.manifest, null, 2) + "\n");
  writeFileSync(join(dir, "run.ts"), files.script);
  writeFileSync(join(dir, "NOTES.md"), files.notes);
  console.log(`created tests/${kind}/${id}/ (test.json, run.ts, NOTES.md)`);
}

/**
 * Where the project's knowledge is (kit/project.ts), in plain lines, and what to do when it is not there. Reads local
 * files only; never guesses a location and never creates or writes anything. Exit 0: a source exists on this machine;
 * 3: nothing is configured, or the configured folder is missing here; 2: a usage or configuration error.
 */
/**
 * `test:project`, then the tracker's own export: `custom/<client>/project/jira/` holds the newest Jira CSV export,
 * put there by a person or pulled from the tracker's API (scripts/jira.mjs; pulled again here when older than six hours). It is said every time (which file, of which date), and it is the story's
 * text when the knowledge folder is not on this machine or has no page for the story. The exit code is then 0:
 * the story was found, and the lines above say where the fuller knowledge would have been.
 */
function projectWithJira(key: string | undefined): number {
  const code = project(key);
  const jira = (args: string[]) => spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "jira.mjs"), ...args], { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, QA_ENGAGEMENT: ENGAGEMENT } });
  // A tracker reachable through its API is read live before the story is: the export is pulled again when it is
  // older than six hours (scripts/jira.mjs refresh; quiet, read-only, and a failure only says so).
  const refreshed = jira(["refresh"]);
  if ((refreshed.stdout || "").trim()) console.log(`\n${refreshed.stdout.trim()}`);
  const where = jira(["--where"]);
  console.log(`\n${(where.stdout || "").trim() || "Jira export: none"}`);
  if (where.status !== 0) {
    console.log(`  to add one: export the project's issues from Jira as CSV (all fields), then  npm run jira -- take`);
    return code;
  }
  if (!key) return code;
  let pageMissing = code !== 0;
  if (!pageMissing) {
    try {
      const k = findProject(join(REPO_ROOT, ENGAGEMENT_PATH), key);
      pageMissing = !k.exists || !k.story?.exists;
    } catch {
      pageMissing = true;
    }
  }
  if (!pageMissing) {
    console.log(`  the story's page above is the fuller source; the export's own text:  npm run jira -- ${key}`);
    return code;
  }
  const story = jira([key]);
  if (story.status !== 0) {
    console.log((story.stderr || "").trim());
    return code;
  }
  console.log(`\nThe story's text, from the Jira export (the project's own page for ${key} was not found on this machine):\n`);
  console.log(story.stdout.trimEnd());
  return 0;
}

function project(key: string | undefined): number {
  const file = `${ENGAGEMENT_PATH}/engagement.json`;
  const inRepo = `${ENGAGEMENT_PATH}/${PROJECT_DIR}`;
  let k: ProjectKnowledge;
  try {
    // This checkout's own engagement folder, as for the actions: the configuration and the stories kept here are in git.
    k = findProject(join(REPO_ROOT, ENGAGEMENT_PATH), key);
  } catch (e) {
    console.error(`✗ ${(e as Error).message}`);
    return 2;
  }
  const rel = (p: string) => (p === REPO_ROOT || p.startsWith(REPO_ROOT + "/") ? relative(REPO_ROOT, p) || "." : p);
  const order = `looked for in this order: "project" in ${file}, then the folder ${inRepo}/`;
  const getStory = (dir: string) =>
    `get the story's text and acceptance criteria word for word: from the tracker through a connector if this session has one, otherwise ask the person to paste it. Save it as ${dir}/story.md with the date it was taken and where from (for example "Taken 2026-12-03 from Jira, by paste"). Then go on.`;
  const say = (...lines: string[]) => lines.forEach((l) => console.log(l));

  if (k.source === "none") {
    say(
      `project knowledge: NOTHING IS CONFIGURED (${order}).`,
      `  ${file} has no "project" key, and ${inRepo}/ does not exist.`,
      ``,
      `Do not guess a location. Ask the person: "Where are this project's stories, design and meeting notes?"`,
      `Then write the answer down, one of two ways, and run this command again:`,
      `  1. They are in a folder on this machine: add to ${file}`,
      `       "project": { "path": "<the folder: absolute, ~/..., or relative to the repository>", "stories": "${DEFAULT_STORIES}", "notes": "<what else is there and how to search it>" }`,
      `     "stories" is where one story's folder is inside "path"; {key} stands for the story's key.`,
      `  2. There is no such folder: create ${inRepo}/stories/<key>/ and put in it`,
      `       story.md       the story's text and acceptance criteria word for word, the date taken, and from where`,
      `       design/        optional: what the expected values come from (a catalog sheet, a pricing table)`,
      `       decisions.md   optional: what was agreed about the story, with dates`,
    );
    if (key) say(``, `If the answer is 2, for story ${key}: ${getStory(`${inRepo}/stories/${key}`)}`);
    return 3;
  }

  say(
    `project knowledge: ${k.source === "engagement.json" ? k.configured : `${inRepo}/`}`,
    `  taken from: ${k.source === "engagement.json" ? `"project" in ${file}` : `the folder ${inRepo}/ (${file} has no "project" key)`}`,
    `  folder:     ${rel(k.root!)}  ${k.exists ? "(exists)" : "(MISSING on this machine)"}`,
    `  a story:    ${k.stories}`,
  );
  if (k.notes) say(`  notes:      ${k.notes}`);
  if (k.shadowed) say(`  also:       ${rel(k.shadowed)}/ exists and is not read while ${file} names a folder.`);
  if (!k.exists) {
    say(
      ``,
      `The folder that ${file} names is not on this machine. Do not guess another one. Ask the person where it is here:`,
      `  - somewhere else on this machine: the path in ${file} is shared by everyone who uses this repository;`,
      `    a ~/... path works for everyone whose folder sits at the same place. Change it only with the person's word.`,
      `  - not on this machine at all: ${getStory(`${inRepo}/stories/<key>`)}`,
      `    That folder is read only when ${file} has no "project" key: the person decides which of the two holds.`,
    );
    return 3;
  }
  if (k.story) {
    const s = k.story;
    say(``);
    if (s.exists) {
      say(`story ${s.key}: ${rel(s.dir)}  (${s.files.length} entr${s.files.length === 1 ? "y" : "ies"})`);
      for (const f of s.files) say(`  ${f}`);
    } else {
      say(`story ${s.key}: ${rel(s.dir)}  NOT THERE.`, `  Do: ${getStory(rel(s.dir))}`);
    }
  }
  return 0;
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "list":
      list();
      return 0;
    case "slots": {
      const org = rest.includes("--org") ? rest[rest.indexOf("--org") + 1]! : defaultOrg();
      const holders = slotHolders(org);
      console.log(`${org}: ${holders.filter((h) => !h.uncounted).length} of ${slotCap(org)} session(s) at work`);
      for (const h of holders) console.log(`  ${h.kind.padEnd(8)} ${h.test.padEnd(28)} since ${h.since.slice(11, 16)} UTC   pid ${h.pid}${h.tag ? ` [${h.tag}]` : ""}${h.alone ? "   alone" : ""}${h.uncounted ? "   (outside the count)" : ""}`);
      // The queue, only when it holds entries (2026-12-04): otherwise the output is the one of before.
      const q = queueList(org);
      if (q.live.length || q.skipped.length) printQueue(org, q);
      return 0;
    }
    case "queue": {
      if (rest[0] === "remove") {
        const id = rest[1];
        const others = rest.slice(2);
        if (!id || id.startsWith("-") || !onlyValueFlags(others, ["org"])) break;
        return removeQueued(flagValue(others, "org") ?? defaultOrg(), id);
      }
      if (!onlyValueFlags(rest, ["org"])) break;
      const org = flagValue(rest, "org") ?? defaultOrg();
      const q = queueList(org);
      if (!q.live.length && !q.skipped.length && !q.unreadable.length) {
        console.log(`${org}: nothing is waiting`);
        return 0;
      }
      printQueue(org, q);
      return 0;
    }
    case "index":
      return writeIndex(rest.includes("--check"));
    case "project":
      // One optional story key; any flag is refused, so nothing is read from a typo.
      if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) break;
      return projectWithJira(rest[0]);
    case "deps": {
      const id = rest[0];
      const files = rest.includes("--files");
      const others = rest.slice(1).filter((f) => f !== "--files");
      if (!id || id.startsWith("-") || !onlyValueFlags(others, ["org"])) break;
      const t = findTest(id);
      return deps(t, flagValue(others, "org") ?? t.manifest.proven?.org ?? t.manifest.orgs[0]!, files);
    }
    case "affected":
      // One optional git ref; any flag is refused, so nothing is read from a typo.
      if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) break;
      return affected(rest[0]);
    case "confirm": {
      const id = rest[0];
      const flags = without(rest.slice(1), "--wait");
      if (!id || id.startsWith("-") || !onlyValueFlags(flags, ["org", "persona", "param", "sample"])) break;
      return confirm(findTest(id), flags, rest.includes("--wait"));
    }
    case "smoke": {
      // `--strict` is the one flag without a value; the rest may be `--org <name>` only.
      const strict = rest.includes("--strict");
      const others = rest.filter((f) => f !== "--strict");
      if (!onlyValueFlags(others, ["org"])) break;
      return smoke(others, strict);
    }
    case "new":
      if (rest.length !== 3) break;
      scaffold(rest[0]!, rest[1]!, rest[2]!);
      return 0;
    case "run":
    case "prove": {
      const id = rest[0];
      if (!id || id.startsWith("-")) break;
      const t = findTest(id);
      // `--wait` is the runner's own (2026-12-04): the script never sees it.
      const wait = rest.includes("--wait");
      const flags = without(rest.slice(1), "--wait");
      const org = flagValue(flags, "org") ?? t.manifest.orgs[0]!;
      // Whether it signs in as a QA user: asked only for `--parallel`. Nothing waits for an empty org any more (2026-12-12).
      const asQaUser = !!effectivePersona(t.manifest, flagValue(flags, "persona"));
      const alone = false;
      if (wait && !t.manifest.orgs.includes(org)) throw new Error(`test ${t.manifest.id} is not declared for org ${org} (its manifest lists: ${t.manifest.orgs.join(", ")})`);
      if (command === "prove") {
        if (flags.includes("--keep")) throw new Error("a proof cleans up after itself — --keep is not allowed");
        // `--parallel` is the prover's own (2026-12-07): the replays never see it.
        const parallel = flags.includes("--parallel");
        const f = without(flags, "--json", "--parallel");
        if (!wait) return prove(t, f, undefined, parallel);
        samplesToProve(t.manifest, f);
        if (parallel) {
          console.log(`✗ not proven, nothing was run or queued: ${parallelRefusal({ test: t.manifest.id, org, persona: asQaUser, wait: true, cap: 0, counted: 0 })}`);
          return 2;
        }
        const q = await inQueue(org, { test: t.manifest.id, kind: "proof", alone, command: ["test:prove", t.manifest.id, ...f] }, async (l) => {
          // The prover takes the slot itself, in this process: it is the claim's child.
          l.child(process.pid);
          try {
            return await prove(t, f, l.ticket);
          } catch (e) {
            if (!l.requeued()) throw e;
            console.log(`   ${(e as Error).message}`);
            return 2;
          }
        });
        return "stopped" in q ? q.stopped : q.ok;
      }
      const json = flags.includes("--json");
      const scriptFlags = without(flags, "--json");
      let ran: { code: number; done: Done | null };
      if (!wait) {
        const stop: Stop = {};
        const dispose = forwardStops(stop);
        try {
          ran = await runScript(t, scriptFlags, json, stop);
        } finally {
          dispose();
        }
      } else {
        inputsPreflight(t, scriptFlags);
        const q = await inQueue(org, { test: t.manifest.id, kind: "run", alone, command: ["test:run", t.manifest.id, ...scriptFlags] }, async (l) => {
          const stop: Stop = {};
          const dispose = forwardStops(stop);
          try {
            return await runScript(t, scriptFlags, json, stop, l);
          } finally {
            dispose();
          }
        });
        if ("stopped" in q) return q.stopped;
        ran = q.ok;
      }
      const { code, done } = ran;
      // A test that changed since it was proven (its script, a file beside it, or what its manifest makes a run do) is a
      // draft again, and says so.
      if (changedSinceProven(t.manifest, scriptSha(t))) {
        setStatus(t, { status: "draft" });
        console.error(`   note: ${t.script} or its test.json changed since it was proven — the manifest is "draft" again (npm run test:prove -- ${t.manifest.id}).`);
      }
      if (done) writeIndex();
      return code;
    }
  }
  console.error(USAGE);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`✗ ${(e as Error).message}\n\n${USAGE}`);
    process.exit(2);
  },
);
