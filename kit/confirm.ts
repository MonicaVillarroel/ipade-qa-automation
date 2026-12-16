// `npm run test:confirm -- <id>`: one replay that confirms an existing proof on the current code (2026-12-03).
//
// Until then every change to the shared kit was followed by a full proof of every test, two replays each, about
// forty minutes for seven tests. A proof says "this script judges this org the same way every time"; a change of the
// kit alone does not touch the script, so one replay that runs to the end and gives the proof's result again shows
// that the earlier result still reproduces on the new code. It is not a second proof: the proof's own record stays as
// it was, and the confirmation is recorded beside it (`proven.confirmed`). Anything else is refused before the org is
// touched, or left for the person to decide (did the org change, or the code?): the manifest is never changed on a doubt.
//
// "The proof's result" is the result signature (`resultSigOf`, 2026-12-03): every check row's name, group, criterion,
// not-run state and status, every criterion's verdict and the overall verdict. The older checks signature (names and
// statuses only) let a row move into a criterion and turn it from PASS to INFO unseen; a proof that holds only that
// one is confirmed on it AND on its per-criterion verdicts, once, and then holds the result signature.
//
// The decisions are pure functions here, with their unit tests beside them; kit/cli.ts runs the replay.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestDone } from "./library";
import { stableText } from "./stable-text";

// `stableText` lives in kit/stable-text.ts since 2026-12-04 (unchanged); it is still read from here.
export { stableText };
import { changedSinceProven, contextDifference, effectivePersona, ENGAGEMENT_ROOT, personaLabel, type ReplayContext, type TestManifest } from "./manifest";

/** A run folder of this engagement. */
export const runFolder = (runId: string): string => join(ENGAGEMENT_ROOT, "reports", runId);

/**
 * What the proof says it judged, and the context it was made in. `by` says what a replay is compared on: "result"
 * (the result signature, exact) or "legacy" (a proof made before it: the checks signature, the verdict and the verdict
 * of each criterion).
 */
export interface ProofFacts {
  by: "result" | "legacy";
  verdict: string;
  /** The proof's checks signature; undefined only for a proof that holds a result signature and no checks signature. */
  checksSig?: string;
  /** The proof's result signature; set when `by` is "result". */
  resultSig?: string;
  /** The verdict of each criterion; set when `by` is "legacy" (from the record, or from the proving run's report). */
  acs?: Record<string, string>;
  /** The proving run the facts came from when the record itself did not hold them; undefined when it did. */
  readFrom?: string;
  context: ReplayContext;
  /** The run whose report stands for the proof (the last of `proven.runs`), for a comparison of rows. */
  run: string;
}

/** The context a confirmation asks for: the org, the persona as a proof stores it, the parameters. */
export interface AskedContext {
  org: string;
  persona: string;
  params: Record<string, string>;
  /** The sample a test that declares inputs is replayed with (2026-12-04); absent for any other test. */
  sample?: string;
}

/** What a proving run's own record holds, as far as a confirmation needs it. Undefined when the folder is not on this machine. */
export interface ProvingReport {
  checksSig?: string;
  verdictKit?: string;
  acs?: Record<string, string>;
}

/** The record of a run from its own folder; undefined when the folder or the file is missing or torn. */
export function readProvingReport(runId: string): ProvingReport | undefined {
  const file = join(runFolder(runId), "report.json");
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ProvingReport;
  } catch {
    return undefined;
  }
}

/** The parameters a run takes when none is given: the first allowed value of each. */
export const defaultParams = (m: Pick<TestManifest, "params">): Record<string, string> => Object.fromEntries(Object.entries(m.params ?? {}).map(([k, v]) => [k, v[0]!]));

/**
 * The context a confirmation replays (2026-12-03): the proof's own, taken from its record, for every part the person
 * did not name with a flag. Until then the org and persona came from the manifest and the parameters were always the
 * defaults, so a proof made with other parameters could never be confirmed. A part named by a flag is taken as named,
 * and `confirmPreflight` refuses it when it is not the proof's.
 */
export function askedContext(m: TestManifest, flags: { org?: string; persona?: string; params?: Record<string, string>; sample?: string }): AskedContext {
  const p = m.proven;
  // The sample: the one asked for, else the one the proof's record was made with (a sample's own record, `sampleManifest`).
  const sample = flags.sample ?? p?.inputs?.sample ?? undefined;
  return {
    org: flags.org ?? p?.org ?? m.orgs[0]!,
    persona: flags.persona !== undefined ? personaLabel(effectivePersona(m, flags.persona)) : (p?.persona ?? personaLabel(effectivePersona(m, undefined))),
    params: flags.params ? { ...defaultParams(m), ...flags.params } : (p?.params ?? defaultParams(m)),
    ...(sample !== undefined ? { sample } : {}),
  };
}

/** The `--param k=v` flags (either spelling, repeatable) as a record; undefined when none is given. Throws on one without "=". */
export function paramsOfFlags(flags: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let any = false;
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    const v = f === "--param" ? flags[++i] : f.startsWith("--param=") ? f.slice(8) : undefined;
    if (v === undefined) continue;
    const eq = v.indexOf("=");
    if (eq < 1) throw new Error(`--param ${v}: write it as --param <name>=<value>`);
    out[v.slice(0, eq)] = v.slice(eq + 1);
    any = true;
  }
  return any ? out : undefined;
}

/**
 * The script's flags for a replay in this context, the way `test()` in kit/run.ts reads them: `--org`, `--persona`
 * ("operator" runs as the connected user, `effectivePersona`), and `--param k=v` for every parameter.
 */
export const replayFlags = (c: AskedContext): string[] => [
  "--org",
  c.org,
  "--persona",
  c.persona,
  ...Object.entries(c.params).flatMap(([k, v]) => ["--param", `${k}=${v}`]),
  ...(c.sample !== undefined ? ["--sample", c.sample] : []),
];

const sameParams = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return keys.every((k) => a[k] === b[k]);
};

/** What the record lacks, in words for a refusal. */
const lacking = (checksSig: string | undefined, verdict: string | undefined): string => (!checksSig ? "its checks signature" : !verdict ? "its verdict" : "the verdict of each criterion");

/**
 * Whether a confirmation may run at all, decided before anything starts: the test is proven, unchanged since its
 * proof (its record must hold the manifest's fingerprint for that to be known), asked for in the proof's own context,
 * and what the proof judged is known: its result signature, or for a proof made before that existed, its checks
 * signature, verdict and per-criterion verdicts (from its record, else from the proving run's report on this machine).
 * Returns the refusal as one plain sentence that says what to run instead, or the facts the replay is judged against.
 */
export function confirmPreflight(
  m: TestManifest,
  scriptSha: string,
  asked: AskedContext,
  readReport: (runId: string) => ProvingReport | undefined = readProvingReport,
): { refuse: string } | { facts: ProofFacts } {
  const prove = `npm run test:prove -- ${m.id}`;
  const p = m.proven;
  if (m.status !== "proven" || !p) return { refuse: `${m.id} is not proven (status "${m.status}"): there is no proof to confirm. Run: ${prove}` };
  // Without the manifest's fingerprint "unchanged since the proof" cannot be known: the list counts such a proof as
  // unchanged, a confirmation does not (2026-12-03).
  if (!p.manifestSha) return { refuse: `the proof of ${m.id} does not record its test.json fingerprint, so a changed manifest cannot be told from an unchanged one. A full proof is needed once: ${prove}` };
  if (changedSinceProven(m, scriptSha))
    return { refuse: `${m.id} changed since its proof (its script, a file beside it, or what its test.json makes a run do): a confirmation replays the proven script only. Run: ${prove}` };
  // A proof that did not record its context cannot be said to be the one asked for.
  if (p.org === undefined || p.persona === undefined)
    return { refuse: `the proof of ${m.id} does not record the org and the persona it was made with, so a replay cannot be matched to it. Run a full proof once: ${prove}` };
  const diffs: string[] = [];
  if (asked.org !== p.org) diffs.push(`org ${asked.org} asked, the proof was made on ${p.org}`);
  if (asked.persona !== p.persona) diffs.push(`persona ${asked.persona} asked, the proof was made as ${p.persona}`);
  if (p.params !== undefined && !sameParams(asked.params, p.params)) diffs.push(`parameters ${JSON.stringify(asked.params)} asked, the proof was made with ${JSON.stringify(p.params)}`);
  if (p.inputs !== undefined && asked.sample !== (p.inputs.sample ?? undefined)) diffs.push(`sample ${asked.sample ?? "none"} asked, the proof was made with sample ${p.inputs.sample}`);
  if (diffs.length)
    return { refuse: `a confirmation replays the proof's own context, and this one differs (${diffs.join("; ")}). Leave out --org, --persona and --param to replay the proof's context, or prove this one: ${prove}${asked.org !== p.org ? ` --org ${asked.org}` : ""}` };
  const run = p.runs[p.runs.length - 1];
  if (!run) return { refuse: `the proof of ${m.id} names no run. Run a full proof once: ${prove}` };
  // A sample's proof names its sample and values: the replay must run with the same (2026-12-04).
  const context: ReplayContext = { org: p.org, ...(p.orgId !== undefined ? { orgId: p.orgId } : {}), persona: p.persona, ...(p.params !== undefined ? { params: p.params } : {}), ...(p.inputs !== undefined ? { inputs: p.inputs } : {}) };
  if (p.resultSig && p.verdict) return { facts: { by: "result", verdict: p.verdict, resultSig: p.resultSig, ...(p.checksSig ? { checksSig: p.checksSig } : {}), context, run } };
  // A proof made before 2026-12-03 holds no result signature: it is compared on its checks signature, its verdict and
  // its per-criterion verdicts. What its record lacks, the proving run's own record has, when its folder is here.
  let checksSig = p.checksSig;
  let verdict = p.verdict;
  let acs = p.acs;
  let readFrom: string | undefined;
  if (!checksSig || !verdict || !acs) {
    const what = lacking(checksSig, verdict);
    const where = `its proving run's report (${runFolder(run)}/report.json)`;
    const r = readReport(run);
    if (!r) return { refuse: `the proof of ${m.id} does not record ${what}, and ${where} is not on this machine to read it from. A full proof is needed once: ${prove}` };
    checksSig ??= r.checksSig;
    verdict ??= r.verdictKit;
    acs ??= r.acs;
    readFrom = run;
    if (!checksSig || !verdict || !acs) return { refuse: `the proof of ${m.id} does not record ${lacking(checksSig, verdict)}, and ${where} has none either. A full proof is needed once: ${prove}` };
  }
  return { facts: { by: "legacy", verdict, checksSig, acs, ...(readFrom ? { readFrom } : {}), context, run } };
}

/** What one replay says about the proof. */
export type ConfirmOutcome =
  /** The earlier result reproduces on the current code. */
  | { kind: "confirmed" }
  /** The replay ran cleanly and judged otherwise: the person decides whether the org changed or the code did. Exit 1. */
  | { kind: "differs"; by: ProofFacts["by"]; verdictThen: string; verdictNow: string; sigThen: string; sigNow: string; acsThen?: Record<string, string>; acsNow: Record<string, string> }
  /** The replay is no evidence either way (it broke, did not clean up, ran elsewhere): exit with `exit`. */
  | { kind: "unclean"; why: string; exit: number };

/**
 * The exit code a clean replay ends with: its verdict's (0 PASS, 1 FAIL, 3 INFO; `exitCodeOf` in kit/run.ts). Every
 * other code means the run did not end cleanly, whatever its `done` line said.
 */
export const VERDICT_EXIT: Readonly<Record<string, number>> = { PASS: 0, FAIL: 1, INFO: 3 };

/** What a script's exit code says (`exitCodeOf` and `STOPPED_EXIT` in kit/run.ts; a unit test keeps the two in step). */
export function exitMeaning(code: number): string {
  switch (code) {
    case 0:
      return "PASS";
    case 1:
      return "FAIL";
    case 3:
      return "INFO, nothing was checked";
    case 2:
      return "the test could not run";
    case 4:
      return "the records it made were not all deleted";
    case 130:
      return "stopped by a signal (SIGINT)";
    case 143:
      return "stopped by a signal (SIGTERM)";
    default:
      return "not an exit code a test script gives: it crashed or was killed";
  }
}

/**
 * Why one replay is no evidence for a proof or against it, or null when it ran cleanly: it got to its end, no step
 * failed, it cleaned up, its script is the one at the start, it created nothing undeclared, and its exit code is its
 * verdict's (2026-12-03: the exit code was dropped, and a replay that printed a clean `done` line and then exited 4,
 * 130, 143, 2 or crashed after it was accepted). The proof (`test:prove`) and the confirmation (`judgeConfirm`) both
 * ask this one function, so the two cannot differ on what a clean replay is. `exit`: what the runner exits with.
 */
export function replayUnclean(done: TestDone | null, code: number, sha: string): { why: string; exit: number } | null {
  if (!done) return { why: `the script did not get to its end (exit code ${code}: ${exitMeaning(code)})`, exit: code || 2 };
  const expected = VERDICT_EXIT[done.verdict];
  if (code !== expected) {
    const records = code === 4 ? `; its cleanup: "${done.cleanup}"` : "";
    const verdictCode = code === 0 || code === 1 || code === 3;
    return {
      why: `it exited with code ${code} (${exitMeaning(code)}) after a done line with verdict ${done.verdict}${verdictCode ? `, whose code is ${expected ?? "none"}` : ""}${records}`,
      exit: verdictCode ? 1 : code || 1,
    };
  }
  if (done.stopped) return { why: `a step failed and the script stopped there (${done.stopped.slice(0, 160)}): a replay that broke is no evidence for the proof or against it; run it again`, exit: code };
  if (/INCOMPLETE|failed|kept/.test(done.cleanup)) return { why: `its cleanup did not finish: "${done.cleanup}"`, exit: 1 };
  if (done.scriptSha !== sha) return { why: `the script or a file beside it changed while it ran (fingerprint ${sha} at the start, ${done.scriptSha} in the replay)`, exit: 1 };
  if (done.undeclaredWrites?.length) return { why: `it created ${done.undeclaredWrites.join(", ")}, which test.json does not list under "writes"`, exit: 1 };
  return null;
}

/**
 * Two replays of a proof judged alike: the same verdict and, when both carry it, the same result signature; else
 * (a replay of a script on older kit code) the same checks signature, as before 2026-12-03.
 */
export function sameJudgement(a: Pick<TestDone, "verdict" | "checksSig" | "resultSig">, b: Pick<TestDone, "verdict" | "checksSig" | "resultSig">): boolean {
  if (a.verdict !== b.verdict) return false;
  if (a.resultSig && b.resultSig) return a.resultSig === b.resultSig;
  return a.checksSig === b.checksSig;
}

/** Two sets of per-criterion verdicts are the same: the same criteria, each with the same verdict. */
export const sameAcs = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);

/**
 * Judge one replay against the proof. `code` is the script's exit code, `sha` the test's fingerprint at the start.
 * A replay that stopped at a failed step (a glitch) exits as the runner does for it, and says nothing about the proof.
 * Compared on the result signature when the proof holds one; otherwise on the checks signature, the verdict and the
 * verdict of every criterion (2026-12-03: the checks signature alone let AC1 go from PASS to INFO unseen).
 */
export function judgeConfirm(facts: ProofFacts, done: TestDone | null, code: number, sha: string): ConfirmOutcome {
  const unclean = replayUnclean(done, code, sha);
  if (unclean || !done) return { kind: "unclean", why: unclean?.why ?? "the script did not get to its end", exit: unclean?.exit ?? 2 };
  const differs = contextDifference(facts.context, done);
  if (differs) return { kind: "unclean", why: `it did not run in the proof's context (${differs})`, exit: 1 };
  const acsNow = done.acs ?? {};
  if (facts.by === "result") {
    if (!done.resultSig) return { kind: "unclean", why: "its done line carries no result signature, so it cannot be compared with the proof", exit: 1 };
    if (done.resultSig !== facts.resultSig || done.verdict !== facts.verdict)
      return { kind: "differs", by: "result", verdictThen: facts.verdict, verdictNow: done.verdict, sigThen: facts.resultSig ?? "none", sigNow: done.resultSig, acsNow };
    return { kind: "confirmed" };
  }
  if (done.verdict !== facts.verdict || done.checksSig !== facts.checksSig || !sameAcs(facts.acs ?? {}, acsNow))
    return { kind: "differs", by: "legacy", verdictThen: facts.verdict, verdictNow: done.verdict, sigThen: facts.checksSig ?? "none", sigNow: done.checksSig ?? "none", acsThen: facts.acs ?? {}, acsNow };
  return { kind: "confirmed" };
}

/** What a confirmation compared, in the words the runner prints (and the documents repeat). */
export function comparedWords(by: ProofFacts["by"]): string {
  return by === "result"
    ? "every check row with the same status, under the same criterion and group, the same parts not run, the same verdict for each criterion and overall (result signature)"
    : "the same verdict, the same check names with the same statuses (checks signature) and the same verdict for each criterion; the proof predates the result signature, so whether each row sat under the same criterion was not compared this once";
}

/** The criteria whose verdict differs between two runs ("AC1: PASS then INFO"); a criterion of one run only is named too. */
export function acDiff(then: Readonly<Record<string, string>>, now: Readonly<Record<string, string>>): string[] {
  return [...new Set([...Object.keys(then), ...Object.keys(now)])]
    .sort()
    .filter((k) => then[k] !== now[k])
    .map((k) => `${k}: ${then[k] ?? "absent"} then ${now[k] ?? "absent"}`);
}

/** One row of a run's `checks.json`, as far as a comparison needs it. */
export interface CheckRow {
  group?: string;
  field: string;
  status: string;
}

/**
 * The check rows whose status differs between two runs, by name ("<name>: PASS then FAIL"); a row present in one run
 * only is named too ("<name>: FAIL then absent"). The same thing `checksSig` hashes: name and status.
 */
export function checkRowDiff(then: readonly CheckRow[], now: readonly CheckRow[]): string[] {
  const statuses = (rows: readonly CheckRow[]) => {
    const m = new Map<string, string[]>();
    for (const r of rows) m.set(r.field, [...(m.get(r.field) ?? []), r.status]);
    for (const v of m.values()) v.sort();
    return m;
  };
  const a = statuses(then);
  const b = statuses(now);
  const out: string[] = [];
  for (const name of [...new Set([...a.keys(), ...b.keys()])]) {
    const x = a.get(name)?.join(", ") ?? "absent";
    const y = b.get(name)?.join(", ") ?? "absent";
    if (x !== y) out.push(`${name}: ${x} then ${y}`);
  }
  return out;
}

/** The rows of a run's `checks.json`; undefined when the file is not there. */
export function readCheckRows(dir: string): CheckRow[] | undefined {
  const file = join(dir, "checks.json");
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as CheckRow[];
  } catch {
    return undefined;
  }
}

/** The latest confirmation of a proof: the replay, when, on which code, and what it was compared on. */
export interface Confirmation {
  run: string;
  at: string;
  kit: string;
  by?: ProofFacts["by"];
}

/**
 * The proof's record after a confirmation (2026-12-03). The proof itself is not changed: its runs, its `kit`, its
 * script fingerprint and its signatures stay what its two replays made them, so "proved twice on this code" and
 * "proved earlier, confirmed once on this code" stay apart. The confirmation is recorded beside it (`confirmed`, the
 * latest one).
 *
 * A proof made before its record held them gets, from the facts it was judged against, its checks signature, verdict
 * and per-criterion verdicts (they are the proof's own, read from its run folder, which is not in git), and the result
 * signature of the confirming replay, which agreed with it on all of those (`resultSigFrom` names that replay): from
 * then on a confirmation compares the result signature, exactly.
 */
export function confirmedRecord<P extends { checksSig?: string; verdict?: string; acs?: Record<string, string>; resultSig?: string }>(
  proven: P,
  o: { run: string; at: string; kit: string; resultSig?: string },
  facts?: Pick<ProofFacts, "checksSig" | "verdict" | "acs" | "by">,
): P & { confirmed: Confirmation } {
  return {
    ...proven,
    ...(!proven.checksSig && facts?.checksSig ? { checksSig: facts.checksSig } : {}),
    ...(!proven.verdict && facts?.verdict ? { verdict: facts.verdict } : {}),
    ...(!proven.acs && facts?.acs ? { acs: facts.acs } : {}),
    ...(!proven.resultSig && facts?.by === "legacy" && o.resultSig ? { resultSig: o.resultSig, resultSigFrom: o.run } : {}),
    confirmed: { run: o.run, at: o.at, kit: o.kit, ...(facts?.by ? { by: facts.by } : {}) },
  };
}

// ── The result signature (2026-12-03) ──

/** The version of `resultSigOf`, written into its value: a later change of what it covers gives other values, never equal ones by chance. */
export const RESULT_SIG_VERSION = 1;

/** A check row as the result signature reads it: the row as judged, before its criterion is folded into its group. */
export interface ResultRow {
  group: string;
  field: string;
  ac?: string;
  missing?: boolean;
  status: string;
}

/**
 * The signature of what a run judged, versioned ("v1:<hash>"): for each check row its group and name (`stableText`),
 * its criterion, whether it is a part not run (`blocked`, `notRun`), and its status; the verdict of each criterion;
 * the overall verdict. Sorted, so the order of rows does not count. Not covered: what a row expected and found (its
 * values carry record Ids, quote numbers, names with a run tag, prices of the day), the queries kept as evidence and
 * the cleanup row (not judgements). Two runs with equal signatures judged the same rows the same way under the same
 * criteria. `checksSig` (names and statuses only) stays beside it for the proofs made before.
 */
export function resultSigOf(rows: readonly ResultRow[], acs: Readonly<Record<string, string>>, verdict: string): string {
  const lines = [
    ...rows.map((r) => ["row", stableText(r.group, { quoted: true }), stableText(r.field), `ac=${r.ac ?? "-"}`, r.missing ? "not run" : "run", r.status].join("\t")),
    ...Object.entries(acs).map(([ac, v]) => ["criterion", ac, v].join("\t")),
    `verdict\t${verdict}`,
  ].sort();
  return `v${RESULT_SIG_VERSION}:${createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16)}`;
}
