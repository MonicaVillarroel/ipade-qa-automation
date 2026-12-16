// `npm run test:prove -- <id> --parallel` (2026-12-07): the proof's two replays at the same time. The decisions,
// without an org and without a process, so that a unit test can play them (kit/cli.ts starts the scripts).
//
// The proof is the one a sequential `test:prove` makes: every check of it is asked here in the same words
// (`replayRefusal`, which the sequential proof asks too), the record written is the same, with the two run ids in the
// order of the replays' numbers. What differs is the clock and the slots: two browser sessions work at once, so the
// proof holds two counted slots of the org instead of one, and each replay works on its own records (its own run id
// and tag).
//
// Output: each replay's lines are kept and printed as one block when that replay ends, so the two never interleave
// line by line.

import { replayUnclean, sameJudgement } from "./confirm";
import type { StopSignal, TestDone } from "./library";
import { checkedNothing, contextDifference } from "./manifest";

/** What the script of one replay gave: its exit code and its `done` line (null when it never got there). */
export interface ReplayEnd {
  code: number;
  done: TestDone | null;
}

/**
 * The proof's second counted slot, for the second browser session: a tagged slot of the prover's own process
 * (`<pid>.parallel.json`), under a name of its own, since a test holds one counted slot by its plain name. The
 * replays are still admitted beside the proof's first slot, by the test's name, outside the count.
 */
export const SECOND_SLOT_TAG = "parallel";
export const secondSlotTest = (test: string): string => `${test} (second replay of its parallel proof)`;

/**
 * Why `--parallel` is refused before anything starts, or null. Never a silent fall back to one after the other:
 * the person asked for two at once and is told why not.
 */
export function parallelRefusal(o: { test: string; org: string; persona: boolean; wait: boolean; cap: number; counted: number }): string | null {
  const instead = `Run it without --parallel: npm run test:prove -- ${o.test}`;
  if (o.persona) return `--parallel is refused: ${o.test} signs in as a QA user with Login As, and two replays as the same QA user at the same moment are not measured on org ${o.org}. ${instead}`;
  if (o.wait) return `--parallel is refused together with --wait: the org's queue admits one slot at a turn, and a parallel proof needs two at once. ${instead} --wait, or with --parallel when two slots are free (npm run test:slots)`;
  const free = Math.max(0, o.cap - o.counted);
  if (free < 2)
    return `--parallel is refused: it needs two free slots on org ${o.org} and ${free === 0 ? "none is" : "only one is"} free (${o.counted} session(s) at work, cap ${o.cap}). ${instead} (add --wait to wait for a slot), or start it again when two are free (npm run test:slots)`;
  return null;
}

/**
 * Why one replay does not count for a proof, in the words of the refusal ("✗ not proven: <this> <what stays>."), or
 * null when it does. `first`: the replay it must agree with (replay 1, for replay 2). One function for the sequential
 * and the parallel proof: undeclared writes, clean by `replayUnclean`, the same judgement, at least one judged check,
 * the sample asked for, the same context.
 */
export function replayRefusal(n: number, r: ReplayEnd, sha: string, first: TestDone | null, sample?: string): string | null {
  const { done, code } = r;
  if (done?.undeclaredWrites?.length) {
    const it = done.undeclaredWrites.length > 1 ? "them" : "it";
    return `the test creates ${done.undeclaredWrites.join(", ")} and test.json does not list ${it} under "writes". Add ${it} and prove again.`;
  }
  // What a clean replay is, the exit code included, is decided by the one function `test:confirm` asks too.
  const unclean = replayUnclean(done, code, sha);
  const why = unclean ? unclean.why : first && !sameJudgement(first, done!) ? `it judged differently from replay 1 (${first.verdict} then ${done!.verdict})` : null;
  if (why) return `replay ${n} was not clean — ${why}.`;
  // Two replays that judged nothing agree with each other and prove nothing.
  if (checkedNothing(done!)) return `replay ${n} checked nothing (verdict INFO, no PASS and no FAIL row). A proof needs at least one check that is judged.`;
  // A sample's replay ran that sample (its done line names it), not another one or values of its own.
  if (sample && done!.inputs?.sample !== sample) return `replay ${n} did not run sample ${sample} (its done line says ${done!.inputs ? (done!.inputs.sample ?? "own values") : "no inputs"}).`;
  // Both replays in one context: the same org, the same persona, the same parameters (and the same inputs).
  const differs = first ? contextDifference(first, done!) : null;
  if (differs) return `the two replays did not run in the same context (${differs}).`;
  return null;
}

export interface ParallelDeps {
  /** Start replay `n` and resolve when its script has ended (report written, records deleted). `say`: one line of its output. */
  start(n: 1 | 2, say: (line: string) => void): Promise<ReplayEnd>;
  /** The signal that stopped the proof, if one came. */
  stopped(): StopSignal | undefined;
  /** What the test stands on, or the test itself, changed since before the first replay started: in words, or null. */
  moved(): string | null;
  /** Print a block of lines at once. */
  print(block: string): void;
}

export type ParallelOutcome = { proven: [TestDone, TestDone] } | { stopped: StopSignal } | { refused: string };

/**
 * Both replays at once. Each runs to its own end whatever the other does: a replay that fails does not stop the
 * other, which finishes and cleans up by its ledger; a stop is passed to both by the caller, and both are waited for.
 * Only then is anything judged, and both outcomes are printed before a refusal.
 */
export async function proveInParallel(deps: ParallelDeps, sha: string, sample?: string): Promise<ParallelOutcome> {
  const of = sample ? ` of sample ${sample}` : "";
  deps.print(`\n══ replays 1 and 2 of 2${of}, at the same time (each replay's output is printed when it ends) ══`);
  const one = async (n: 1 | 2): Promise<ReplayEnd> => {
    const lines: string[] = [];
    let end: ReplayEnd;
    try {
      end = await deps.start(n, (line) => lines.push(line));
    } catch (e) {
      // A script that could not be started is a replay that did not get to its end; the other one goes on.
      lines.push(`   ${(e as Error).message}`);
      end = { code: 2, done: null };
    }
    deps.print([`\n══ replay ${n} of 2${of} ══`, ...lines].join("\n"));
    return end;
  };
  const [r1, r2] = await Promise.all([one(1), one(2)]);
  const sig = deps.stopped();
  if (sig) return { stopped: sig };
  // The same code and the same test under both, from before the first started until now.
  const moved = deps.moved();
  if (moved) return { refused: `while the replays ran, ${moved}. Run the proof again.` };
  const no1 = replayRefusal(1, r1, sha, null, sample);
  // Replay 2 is held against replay 1 only when replay 1 counts; otherwise it is judged on its own, to be said.
  const no2 = replayRefusal(2, r2, sha, no1 ? null : r1.done, sample);
  const said = (n: number, r: ReplayEnd, no: string | null): string => `   replay ${n}: ${no ? `refused — ${no}` : `clean (verdict ${r.done!.verdict}, run ${r.done!.runId})`}`;
  deps.print(`\n${said(1, r1, no1)}\n${said(2, r2, no2)}`);
  const no = no1 ?? no2;
  if (no) return { refused: no };
  return { proven: [r1.done!, r2.done!] };
}
