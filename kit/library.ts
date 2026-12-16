// The test library as the runner and the dashboard see it: every test with its newest run, and a way to
// start one as a child process. No model is involved in a run.

import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Deps from "./deps";
import { changedSinceProven, declaredSamples, effectivePersona, ENGAGEMENT_ROOT, findTest, findTests, personaLabel, provenContextNote, REPO_ROOT, samplesStanding, scriptShaOfDir, type FoundTest, type ProvenRecord, type RunInputsContext, type TestManifest } from "./manifest";

/** Where a run ran, as its folder records it. A part the folder does not record is undefined: the test's default. */
export interface RunContext {
  org?: string;
  /** The persona the browser signed in as; "operator" for the connected user. */
  persona?: string;
  params?: Record<string, string>;
  /** Only a run of a test that declares inputs records them (2026-12-04): its sample, or null for values of its own. */
  inputs?: RunInputsContext;
}

export interface LastRun {
  runId: string;
  verdict: string;
  at: number;
  /** Verdict per acceptance criterion, when the test names them. */
  acs?: Record<string, string>;
  /** The video, relative to the run folder. */
  video?: string;
  context: RunContext;
}

/** A newer run of the test in a context that is not its default (`contextWords`: "on <org> as <persona>"). */
export interface ElsewhereRun {
  context: string;
  verdict: string;
  runId: string;
}

export interface LibraryEntry extends TestManifest {
  script: string;
  /** True when run.ts, a file beside it, or what the manifest makes a run do no longer matches what was proven. */
  changedSinceProven: boolean;
  /** Where the proof was made when that is not the test's default ("as salesRep", "on <org>"); empty otherwise. */
  provenNote: string;
  /**
   * The code this test stands on (`codeShaOf` in kit/deps.ts: what its script imports, the engagement's configuration,
   * the org config; until 2026-12-03 all of the code of every test) changed since the proof and since its last
   * confirmation: the proof stands, and the list says it was made on earlier code.
   */
  kitChangedSinceProven: boolean;
  /** The day of the confirmation that puts an earlier proof on the current code ("2026-12-03"); empty otherwise (2026-12-03). */
  confirmedOn: string;
  /** The newest run in the test's default context: its first org, its own persona, its default parameters. */
  last: LastRun | null;
  /** Runs in other contexts newer than `last`, the newest of each context (2026-12-03). */
  elsewhere: ElsewhereRun[];
  /** `elsewhere` as one short line ("also run on <org>: PASS <runId>"); empty when there is none. */
  elsewhereNote: string;
  /** A test proven per sample, not yet in every one: "proven 2 of 3 samples; not yet: …"; empty otherwise (2026-12-04). */
  samplesNote: string;
}

export interface TestDone {
  runId: string;
  verdict: string;
  counts: { passed: number; failed: number; skipped: number };
  report: string;
  cleanup: string;
  scriptSha: string;
  /** Hash of every check's name and status. Two replays that agree have the same one. */
  checksSig?: string;
  /** What the run judged, exactly (`resultSigOf` in kit/confirm.ts, 2026-12-03): rows, their criteria, criteria verdicts, verdict. */
  resultSig?: string;
  acs?: Record<string, string>;
  /** The error of the step the script stopped at; null when it ran to its end. */
  stopped?: string | null;
  /** Objects the run created that test.json's `writes` does not name. */
  undeclaredWrites?: string[];
  /** The signal that stopped the run from outside (2026-12-03); null when nothing did. */
  stoppedBy?: StopSignal | null;
  /** Where and how it ran (2026-12-03): what a proof records, and what its two replays must share. */
  org?: string;
  orgId?: string | null;
  /** The persona the browser signed in as; "operator" for the connected user. */
  persona?: string;
  params?: Record<string, string>;
  /** Only a run of a test that declares inputs (2026-12-04). */
  inputs?: RunInputsContext | null;
}

/** The fingerprint of what a test is (`scriptShaOfDir`): the same function the run stamps on its report. */
export const scriptShaOf = (t: FoundTest): string => scriptShaOfDir(t.dir);

/**
 * Whether a proof stands on the current code (2026-12-03): its own code fingerprint is the current one, or its last
 * confirmation's is. `kit` is the test's own code fingerprint (`codeShaOf` in kit/deps.ts). A proof recorded before
 * that holds the global fingerprint of the time (`kitShaOf`, removed 2026-12-03), which never equals a test's own: such
 * a proof reads "proven on earlier code" once, until a confirmation records the test's own fingerprint. `confirmedOn` is the day of that confirmation when it is what puts the proof on the current code,
 * so that the list can say "proven" and "proven, confirmed <day>" apart. A proof that records no fingerprint (made
 * before they were recorded) counts as current, as it always did.
 */
export function codeStanding(p: Pick<ProvenRecord, "kit" | "confirmed"> | undefined, kit: string): { current: boolean; confirmedOn: string } {
  if (!p?.kit || p.kit === kit) return { current: true, confirmedOn: "" };
  if (p.confirmed?.kit === kit) return { current: true, confirmedOn: p.confirmed.at.slice(0, 10) };
  return { current: false, confirmedOn: "" };
}

/**
 * `codeStanding` of a whole proof (2026-12-04): a test proven per sample stands on the current code when every
 * sample's proof does; the day is the latest confirmation that put one there. A proof without samples is `codeStanding`.
 */
export function proofStanding(p: ProvenRecord | undefined, kit: string): { current: boolean; confirmedOn: string } {
  const samples = Object.values(p?.samples ?? {});
  if (!samples.length) return codeStanding(p, kit);
  const each = samples.map((s) => codeStanding(s, kit));
  return { current: each.every((s) => s.current), confirmedOn: each.map((s) => s.confirmedOn).sort().at(-1) ?? "" };
}

/** "proven 2 of 3 samples" for a test with samples that is not proven in every one; empty otherwise. */
export function samplesNote(m: TestManifest, scriptSha: string): string {
  const all = declaredSamples(m);
  if (!all.length) return "";
  const s = samplesStanding(m, scriptSha);
  return s.missing.length ? `proven ${s.proven.length} of ${all.length} samples; not yet: ${s.missing.join(", ")}` : "";
}

/** Where the engagement's run folders are. */
export const REPORTS_DIR = join(ENGAGEMENT_ROOT, "reports");

/**
 * Where a run ran. Its `report.json` records it from 2026-12-03 (`context`); a run of that day before then has it in
 * its `done` line only (steps.jsonl); an older one records its org alone, and the rest counts as the default.
 */
function contextOf(dir: string, r: { org?: string; context?: RunContext }): RunContext {
  if (r.context) return r.context;
  const steps = join(dir, "steps.jsonl");
  if (existsSync(steps)) {
    const line = readFileSync(steps, "utf8")
      .split("\n")
      .reverse()
      .find((l) => l.startsWith('{"ev":"done"'));
    if (line) {
      try {
        const d = JSON.parse(line) as RunContext;
        if (d.persona !== undefined) return { ...(d.org ? { org: d.org } : {}), persona: d.persona, ...(d.params ? { params: d.params } : {}), ...(d.inputs ? { inputs: d.inputs } : {}) };
      } catch {
        /* a torn line says nothing */
      }
    }
  }
  return r.org ? { org: r.org } : {};
}

/**
 * Every run of each test, oldest first, read from the run folders' own records. Until 2026-12-03 this kept only the
 * newest run of a test, wherever it ran: a run on another org, or as a seller, replaced the default context's result
 * in the list, tests/INDEX.md and the dashboard. `lastInContext` picks from these.
 */
export function lastRuns(reportsDir: string = REPORTS_DIR): Map<string, LastRun[]> {
  const out = new Map<string, LastRun[]>();
  if (!existsSync(reportsDir)) return out;
  for (const runId of readdirSync(reportsDir).sort()) {
    const dir = join(reportsDir, runId);
    const file = join(dir, "report.json");
    if (!existsSync(file)) continue;
    try {
      const r = JSON.parse(readFileSync(file, "utf8")) as { purpose?: string; stopped?: unknown; test?: { id?: string }; verdictKit?: string; startedAt?: number; acs?: Record<string, string>; video?: string; org?: string; context?: RunContext };
      // A run made for another purpose (a measurement of load, a trial) is not the test's last result.
      if (r.purpose) continue;
      if (!r.test?.id || !r.verdictKit) continue;
      // A run that stopped at a failed step, or was stopped from outside, is shown as that and not as FAIL: it judged
      // nothing about the org past that point, and a reader of the list must not take it for a failed test.
      const run: LastRun = { runId, verdict: r.stopped ? "STOPPED" : r.verdictKit, at: r.startedAt ?? 0, ...(r.acs && Object.keys(r.acs).length ? { acs: r.acs } : {}), ...(r.video ? { video: r.video } : {}), context: contextOf(dir, r) };
      out.set(r.test.id, [...(out.get(r.test.id) ?? []), run]);
    } catch {
      /* a torn record is not a result */
    }
  }
  return out;
}

/** The parameters a run takes when none is given: the first allowed value of each. */
const defaultParamsOf = (m: Pick<TestManifest, "params">): Record<string, string> => Object.fromEntries(Object.entries(m.params ?? {}).map(([k, v]) => [k, v[0]!]));

/** A run's context with what it does not record filled in from the test's default; params only when the test declares any. */
function filled(m: Pick<TestManifest, "orgs" | "persona" | "params">, c: RunContext): { org: string; persona: string; params: Record<string, string> } {
  const params = m.params && Object.keys(m.params).length ? { ...defaultParamsOf(m), ...(c.params ?? {}) } : {};
  return { org: c.org ?? m.orgs[0]!, persona: c.persona ?? personaLabel(effectivePersona(m, undefined)), params };
}

/** What `contextWords` and `lastInContext` read of a manifest: `inputs` only for a test that declares them. */
export type ContextManifest = Pick<TestManifest, "orgs" | "persona" | "params"> & Partial<Pick<TestManifest, "inputs">>;

/** How a context differs from the test's default, in a few words ("on <org> as <persona> with k=v"); empty for the default. */
export function contextWords(m: ContextManifest, c: RunContext): string {
  const f = filled(m, c);
  const d = filled(m, {});
  const parts: string[] = [];
  if (f.org !== d.org) parts.push(`on ${f.org}`);
  if (f.persona !== d.persona) parts.push(`as ${f.persona}`);
  const changed = Object.entries(f.params).filter(([k, v]) => d.params[k] !== v);
  if (changed.length) parts.push(`with ${changed.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  // Inputs as a parameter that is not the default (2026-12-04, §11.2): the default context is the first sample; a run
  // with values of its own is never the test's last result there. Only where a run records them.
  if (c.inputs) {
    if (c.inputs.sample === null) parts.push(`with own values (${c.inputs.sha})`);
    else if (c.inputs.sample !== m.inputs?.samples?.[0]?.id) parts.push(`with sample ${c.inputs.sample}`);
  }
  return parts.join(" ");
}

/**
 * What the list shows of a test's runs (2026-12-03): the newest run in its default context (the manifest's first org,
 * its own persona, its default parameters), and, so that nothing is hidden, the newest run of each other context that
 * is newer than that one. `runs` oldest first, as `lastRuns` gives them.
 */
export function lastInContext(m: ContextManifest, runs: readonly LastRun[]): { last: LastRun | null; elsewhere: ElsewhereRun[]; note: string } {
  let lastAt = -1;
  const newest = new Map<string, { at: number; run: LastRun }>();
  runs.forEach((run, i) => {
    const words = contextWords(m, run.context);
    if (!words) lastAt = i;
    else newest.set(words, { at: i, run });
  });
  const last = lastAt >= 0 ? runs[lastAt]! : null;
  const elsewhere = [...newest.entries()]
    .filter(([, v]) => v.at > lastAt)
    .sort(([, a], [, b]) => b.at - a.at)
    .map(([context, v]) => ({ context, verdict: v.run.verdict, runId: v.run.runId }));
  const note = elsewhere.map((e) => `also run ${e.context}: ${e.verdict} ${e.runId}`).join("; ");
  return { last, elsewhere, note };
}

export function listLibrary(reportsDir: string = REPORTS_DIR): LibraryEntry[] {
  const runs = lastRuns(reportsDir);
  // Loaded here, not at the top: every test script imports this file (kit/run.ts), and a run has no use for the
  // TypeScript compiler that kit/deps.ts loads. By a computed path on purpose, listed in `DYNAMIC_LOADS` with no
  // target: a literal one would put kit/deps.ts in every test's closure, and an edit of it, which no run loads,
  // would refuse every proof under way.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { codeShaOf, DepGraph } = require(join(__dirname, "deps")) as typeof Deps;
  // One reading of the tree for the whole list: the kit and the engine, common to every test, are read once.
  const graph = new DepGraph();
  return findTests().map((t) => {
    const seen = lastInContext(t.manifest, runs.get(t.manifest.id) ?? []);
    const proven = t.manifest.status === "proven" ? t.manifest.proven : undefined;
    const standing = proven ? proofStanding(proven, codeShaOf(t, proven.org ?? t.manifest.orgs[0], graph)) : { current: true, confirmedOn: "" };
    return {
      ...t.manifest,
      script: t.script,
      changedSinceProven: changedSinceProven(t.manifest, scriptShaOf(t)),
      provenNote: provenContextNote(t.manifest),
      kitChangedSinceProven: !standing.current,
      confirmedOn: standing.confirmedOn,
      last: seen.last,
      elsewhere: seen.elsewhere,
      elsewhereNote: seen.note,
      samplesNote: samplesNote(t.manifest, scriptShaOf(t)),
    };
  });
}

// ── stopping a test (2026-12-03) ──
//
// A stop is a signal: SIGTERM from the dashboard or the runner, SIGINT from a terminal's Ctrl-C. Until 2026-12-03 the
// script had no handler: it died where it stood, the browser with it, and the records it had made stayed in the org
// until someone ran `npm run cleanup`. Now the script ends the way every run ends (report, cleanup by ledger, slot
// released: `drive` in kit/run.ts), and whoever stops it waits for that.

export type StopSignal = "SIGINT" | "SIGTERM";
export type SignalAction = "stop" | "echo" | "ignore" | "kill";

/**
 * One press of Ctrl-C can arrive more than once: the terminal signals the whole process group, npm forwards it, tsx
 * relays it, the runner forwards it to the script. Signals closer together than this are one signal.
 */
export const SIGNAL_ECHO_MS = 1_000;

/** What each signal does: the first stops the run, a second is ignored while it ends, a third ends it at once. */
export class SignalCount {
  private count = 0;
  private lastAt = Number.NEGATIVE_INFINITY;
  next(now: number): SignalAction {
    if (now - this.lastAt < SIGNAL_ECHO_MS) return "echo";
    this.lastAt = now;
    this.count += 1;
    return this.count === 1 ? "stop" : this.count === 2 ? "ignore" : "kill";
  }
}

type Listener = (...a: unknown[]) => void;
const kitListeners = new Set<Listener>();

/** Handle SIGINT and SIGTERM with a count of their own; returns the function that removes the handler. */
export function onStopSignals(handle: (sig: StopSignal, action: SignalAction) => void): () => void {
  const count = new SignalCount();
  const listener = (sig: NodeJS.Signals): void => handle(sig as StopSignal, count.next(Date.now()));
  kitListeners.add(listener as Listener);
  process.on("SIGINT", listener);
  process.on("SIGTERM", listener);
  return () => {
    kitListeners.delete(listener as Listener);
    process.off("SIGINT", listener);
    process.off("SIGTERM", listener);
  };
}

/**
 * Remove every SIGINT and SIGTERM handler that is not the kit's. Playwright installs its own when it launches a
 * browser, and its SIGINT handler closes the browser and then calls `process.exit(130)`: a Ctrl-C would end the
 * process in the middle of the cleanup. Called once the run's browser is open (`test` in kit/run.ts).
 */
export function dropForeignStopHandlers(): void {
  for (const sig of ["SIGINT", "SIGTERM"] as const) for (const l of process.listeners(sig)) if (!kitListeners.has(l as Listener)) process.off(sig, l);
}

/** How long a stopped script may take over its report and cleanup before it is killed; the script bounds itself sooner (`FINISH_LIMIT_MS` in kit/run.ts). */
export const STOP_KILL_AFTER_MS = 240_000;
type StopOutcome = "ended" | "killed" | "gone";
const stopping = new WeakMap<ChildProcess, Promise<StopOutcome>>();

/**
 * Ask a script to stop and wait until it has: SIGTERM, then the script's own end (report, cleanup by ledger, slot);
 * SIGKILL only after `killAfterMs`. Asked again while it is stopping, it waits on the same stop: a second click of
 * Stop must not become the second signal (ignored by the script) or a third (which ends it before its cleanup).
 */
export function stopChild(child: ChildProcess, exited: Promise<unknown>, o: { killAfterMs?: number } = {}): Promise<StopOutcome> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve("gone");
  const known = stopping.get(child);
  if (known) return known;
  const p = (async (): Promise<StopOutcome> => {
    try {
      child.kill("SIGTERM");
    } catch {
      return "gone";
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((r) => (timer = setTimeout(() => r("late"), o.killAfterMs ?? STOP_KILL_AFTER_MS)));
    const how = await Promise.race([exited.then(() => "ended" as const, () => "ended" as const), late]);
    clearTimeout(timer);
    if (how === "ended") return "ended";
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    await exited.catch(() => {});
    return "killed";
  })();
  stopping.set(child, p);
  return p;
}

const TSX_DIST = join(REPO_ROOT, "node_modules/tsx/dist");

/**
 * Start a TypeScript script as one process: node with tsx's own preflight and loader and the same tsconfig, the way
 * the `tsx` command starts it, without the `tsx` process that command keeps in between (2026-12-03). That process
 * relays a signal to the script and sends SIGKILL when the script does not acknowledge it within 30 ms; started this
 * way, the pid that is signalled is the script's own. A live session (kit/explore.ts) is started the same way, detached
 * and with its output in a file (2026-12-03).
 */
export function spawnScript(script: string, args: readonly string[], o: { stdio?: StdioOptions; detached?: boolean } = {}): ChildProcess {
  return spawn(process.execPath, ["--require", join(TSX_DIST, "preflight.cjs"), "--import", pathToFileURL(join(TSX_DIST, "loader.mjs")).href, script, ...args], {
    cwd: REPO_ROOT,
    stdio: o.stdio ?? ["ignore", "pipe", "pipe"],
    ...(o.detached ? { detached: true } : {}),
    env: { ...process.env, TSX_TSCONFIG_PATH: join(REPO_ROOT, "tsconfig.json") },
  });
}

export interface StartedTest {
  child: ChildProcess;
  /** Resolves when the script exits: its exit code and what its `done` line said (null if it never got there). */
  finished: Promise<{ code: number; done: TestDone | null }>;
  /** Ask it to stop, and resolve once it has ended (`stopChild`). */
  stop(): Promise<StopOutcome>;
}

/** Start a test's script and hand every JSON line it prints to `onEvent`; anything else goes to `onText`. */
export function startTest(t: FoundTest, flags: readonly string[], onEvent: (e: Record<string, unknown>) => void, onText: (line: string) => void = () => {}): StartedTest {
  const child = spawnScript(join(REPO_ROOT, t.script), flags);
  let done: TestDone | null = null;
  let buffer = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const e = JSON.parse(line) as Record<string, unknown>;
        if (e["ev"] === "done") done = e as unknown as TestDone;
        onEvent(e);
      } catch {
        if (line.trim()) onText(line);
      }
    }
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) if (line.trim() && !/^npm warn/.test(line)) onText(line);
  });
  const finished = new Promise<{ code: number; done: TestDone | null }>((resolve) => child.on("close", (code) => resolve({ code: code ?? 2, done })));
  return { child, finished, stop: () => stopChild(child, finished) };
}

/**
 * For the dashboard: start by id on a named org. Throws before anything starts when the test is not for that org.
 * `stop` asks the script to end and resolves once it has written its report and deleted its records (until
 * 2026-12-03 it was a SIGTERM to the `tsx` process in between, and the records stayed in the org).
 */
export function startById(id: string, o: { org: string; keep?: boolean; sample?: string; inputsFile?: string }, onEvent: (e: Record<string, unknown>) => void): { stop(): Promise<unknown>; finished: Promise<{ code: number }> } {
  const t = findTest(id);
  if (!t.manifest.orgs.includes(o.org)) throw new Error(`test ${t.manifest.id} is not declared for org ${o.org} (its manifest lists: ${t.manifest.orgs.join(", ")})`);
  // A sample or an inputs file only for a test that declares inputs; the script itself refuses them otherwise (exit 2).
  const inputs = [...(o.sample ? ["--sample", o.sample] : []), ...(o.inputsFile ? ["--inputs", o.inputsFile] : [])];
  const started = startTest(t, ["--org", o.org, ...(o.keep ? ["--keep"] : []), ...inputs], onEvent, (line) => onEvent({ ev: "log", message: line }));
  return {
    stop: () => started.stop(),
    finished: started.finished.then(({ code }) => ({ code })),
  };
}
