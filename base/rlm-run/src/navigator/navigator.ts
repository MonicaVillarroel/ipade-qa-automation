// ══════════════════════════════════════════════════════════
// ── The navigator — a check that is about to fail waits for an answer first ──
// ══════════════════════════════════════════════════════════
//
// The tool drives the run: the browser, the session, the steps, the write gate, the ledger, cleanup and
// the verdict all stay exactly where they are. This file adds ONE thing to that — an answer to the
// runner's question "this step is about to fail" (`RunFlowOptions.onStepFailure`) — and two ways of
// producing the answer:
//
//   trip    the run waits. Whoever is helping LOOKS at the page, then says `retry` — the step's check
//           is made again, at once or once the page shows something they named — or `fail`.
//   replay  nobody is asked. A recipe derived from an earlier trip supplies the same answer; a pause
//           it has no entry for fails the step and marks the replay as not clean.
//
// One executor for all three kinds of run. An automatic run, a trip and a replay go through the same
// `runQuoteFlow` with the same steps; the only difference is who answers the question, so a recipe
// cannot pass on a road the automatic run does not take.
//
// ── What help is NOT ──
//
// It does not touch the page (`looks.ts` is where that is held), it never repeats a step's `run`
// (`flow.ts` is where that is held), and it does not outrank the run's own guards: the API budget is
// asked before every retry, a stop request ends a pause as a STOP, and the org ending the session while
// somebody is looking is reported as exactly that.

import {
  isSessionRefused,
  type BrowserDriver,
  type NavMode,
  type NavPause,
  type NavState,
  type RecipeEntry,
  type WaitFor,
} from "@rlm/contracts";
import type { StepFailure, StepFailureAnswer } from "../flow";
import { NavChannel } from "./channel";
import { callLook, holds, refusalOf, waitForRefusal } from "./looks";
import type { AnsweredPause } from "./recipe";
import { recordingDriver } from "./recorder";

/** The failure as the run hands it over: the runner's own, plus the run's budget check. */
export type BudgetedStepFailure = StepFailure & {
  /** Throws when the org's API headroom is below the emergency stop. Absent → nothing to ask. */
  checkBudget?: () => Promise<unknown>;
};

export type StepAnswer = StepFailureAnswer;

export interface NavigatorOptions {
  mode: NavMode;
  /** `paths.navDir(runId)`. */
  dir: string;
  runId: string;
  /** The org, as its config names it. */
  org: string;
  /** How long one pause waits for its answer before the step fails as it would have. Trip only. */
  waitMs: number;
  /** Replay: the entries to replay — a snapshot the caller took, not a file read again later. */
  entries?: readonly RecipeEntry[];
  /** The door's stop request — a reason, or null. A pause ends as a STOP when one arrives. */
  stop?: () => string | null;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often the command directory is read, and how often a wait condition is read. */
  pollMs?: number;
  /** How long a wait condition is given to become true. */
  waitForMs?: number;
}

/** What a navigator run amounted to, for the door to turn into a candidate or a replay record. */
export interface NavigatorOutcome {
  mode: NavMode;
  /** Every pause, in order, with what answered it. */
  pauses: AnsweredPause[];
  /** Replay: pauses the recipe had no entry for. */
  unscripted: string[];
  /** Replay: waits of the recipe that ran out. */
  trouble: string[];
  /** Replay: entries no pause asked for — the check passed by itself this time. */
  unused: string[];
}

export interface Navigator {
  readonly dir: string;
  /** The driver the run should drive instead of `inner`: the same calls, each written to the walk. */
  wrapDriver(inner: BrowserDriver): BrowserDriver;
  /** A step boundary, so each line of the walk names the step it happened in. */
  onStep(event: { step: string; phase: "start" | "passed" | "failed" }): void;
  onStepFailure(failure: BudgetedStepFailure): Promise<StepAnswer>;
  finish(verdict: string, summary?: string): NavigatorOutcome;
}

/** The most a look that waits by itself (`pathShows`) is allowed to wait — a pause must keep hearing a stop. */
const LOOK_PATIENCE_MS = 10_000;

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const showWait = (w: WaitFor): string => `${w.look}(${JSON.stringify(w.text)})`;

export function openNavigator(o: NavigatorOptions): Navigator {
  if (o.mode === "replay" && !o.entries) throw new Error("a replay needs the entries it replays");
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = o.pollMs ?? 1000;
  const waitForMs = o.waitForMs ?? 60_000;
  const channel = new NavChannel(o.dir);
  // The snapshot a replay runs with. Copied here so that nothing the caller does to its array later —
  // and nothing a trip does to the candidate file meanwhile — changes what this run replays.
  const entries: readonly RecipeEntry[] = (o.entries ?? []).map((e) => ({
    step: e.step,
    phase: e.phase,
    ...(e.waitFor ? { waitFor: { look: e.waitFor.look, text: e.waitFor.text } } : {}),
    answer: e.answer,
  }));

  let step: string | null = null;
  let walkSeq = 0;
  let pauseSeq = 0;
  /** The driver exactly as the door opened it — what a helper's and a recipe's looks are made on. */
  let helper: BrowserDriver | null = null;
  const pauses: AnsweredPause[] = [];
  const unscripted: string[] = [];
  const trouble: string[] = [];
  const used = new Set<number>();

  const state = (status: NavState["status"], extra: Partial<NavState> = {}): void =>
    channel.state({
      status,
      mode: o.mode,
      org: o.org,
      runId: o.runId,
      updatedAt: new Date(now()).toISOString(),
      pauses: pauseSeq,
      ...extra,
    });

  state("running");
  o.log(`0. navigator  ${o.mode} · run ${o.runId} — help can look at the page and answer retry or fail; it cannot press, type or navigate`);

  const recorder = (inner: BrowserDriver, by: "tool" | "navigator" | "recipe"): BrowserDriver =>
    recordingDriver(inner, by, {
      write: (entry) => channel.walk(entry),
      currentStep: () => step,
      now,
      nextSeq: () => ++walkSeq,
    });

  /**
   * One frame of the page, filed against the failing step — the SAME code for a trip and a replay, so
   * a report shows what the page looked like when the check failed and when it was made again,
   * whoever answered. Best-effort, as the port says of every screenshot; a lost session is not swallowed.
   */
  const shoot = async (by: "navigator" | "recipe", pause: number, moment: string): Promise<{ label: string; file: string } | null> => {
    if (!helper) return null;
    const label = `${by} · pause ${pause} · ${moment}`;
    try {
      const file = await helper.screenshot(label);
      return file ? { label, file } : null;
    } catch (e) {
      if (isSessionRefused(e)) throw e;
      return null;
    }
  };
  /** Take a frame and file it at once — for the frame of the failure, which belongs in the report whatever follows. */
  const frame = async (by: "navigator" | "recipe", pause: number, moment: string, f: StepFailure): Promise<void> => {
    const shot = await shoot(by, pause, moment);
    if (shot) f.evidence(shot.label, shot.file);
  };
  /**
   * The second frame is TAKEN and FILED in two moves, with the caller's check between them. Taking it
   * takes time; a stop or a deadline that arrives meanwhile cancels the retry, and a report must not then
   * carry a frame captioned "the check was made again" for a check that never was.
   */
  const AGAIN = "the page when the check was made again";

  /**
   * Read a wait condition until it holds, the time for it runs out, or the run is asked to stop.
   *
   * A stop is looked for BEFORE each read and again after a read that held: a condition that becomes
   * true in the same moment the run is asked to stop does not get to make the check again. `until` is
   * the pause's own deadline — a wait never outlives the pause it belongs to. `"stop"` carries no
   * reason of its own; the caller asks the door for it.
   */
  const waitFor = async (
    by: "navigator" | "recipe",
    w: WaitFor,
    until = Number.POSITIVE_INFINITY,
  ): Promise<"holds" | "ran out" | "deadline" | "stop"> => {
    if (!helper) return "ran out";
    const browser = recorder(helper, by);
    const started = now();
    for (;;) {
      if (o.stop?.()) return "stop";
      if (now() >= until) return "deadline";
      if (now() - started >= waitForMs) return "ran out";
      const held = await holds(browser, w);
      if (o.stop?.()) return "stop";
      // Both clocks again AFTER the read: a read that comes back true once the pause, or the wait's own
      // patience, has run out is too late — the answer to "did it show in time" is no.
      if (held) return now() >= until ? "deadline" : now() - started >= waitForMs ? "ran out" : "holds";
      await sleep(pollMs);
    }
  };

  const budget = async (f: BudgetedStepFailure): Promise<string | null> => {
    try {
      await f.checkBudget?.();
      return null;
    } catch (e) {
      return `the org's API headroom is too low to go on: ${text(e)}`;
    }
  };

  const keyOf = (f: StepFailure): string => f.step.key ?? f.step.id;

  async function trip(f: BudgetedStepFailure): Promise<StepAnswer> {
    const since = now();
    const pause: NavPause = {
      seq: ++pauseSeq,
      step: f.step,
      phase: f.phase,
      retryable: f.retryable,
      ...(f.error ? { error: f.error } : {}),
      ...(f.failedChecks
        ? {
            failedChecks: f.failedChecks.map((c) => ({
              what: c.what,
              ...(c.expected === undefined ? {} : { expected: c.expected }),
              ...(c.actual === undefined ? {} : { actual: c.actual }),
            })),
          }
        : {}),
      attempt: f.attempt,
      since: new Date(since).toISOString(),
      deadline: new Date(since + o.waitMs).toISOString(),
    };
    const record: AnsweredPause = { step: keyOf(f), phase: f.phase, answer: "fail" };
    let why = "";
    const end = (): void => {
      channel.pause(null);
      channel.pauseLog({ ...record, pause: pause.seq, ...(why ? { why } : {}) });
      pauses.push(record);
      state("running");
    };
    let stop: string | undefined;
    /**
     * Is the pause over — a stop request, or its time gone? Sets why, once, and answers with the reason.
     * Asked at the top of the loop and again after every awaited thing that could have let time pass.
     */
    const over = (): string | null => {
      if (stop) return stop;
      if (why) return why;
      const stopping = o.stop?.();
      if (stopping) {
        stop = stopping;
        return stop;
      }
      if (now() - since >= o.waitMs) {
        why = `nobody answered in ${Math.round(o.waitMs / 1000)} s`;
        return why;
      }
      return null;
    };
    try {
      await frame("navigator", pause.seq, "the page when the step failed", f);
      channel.pause(pause);
      state("paused");
      o.log(
        `‖ paused     step ${f.step.id} · ${f.step.name} (${f.phase}, attempt ${f.attempt}) — pause ${pause.seq}, waiting up to ` +
          `${Math.round(o.waitMs / 1000)} s for an answer` +
          (f.retryable ? "" : " (its run failed: it can be looked at, and it cannot be retried)"),
      );
      for (;;) {
        if (over()) break;
        const next = channel.next();
        if (!next) {
          await sleep(pollMs);
          continue;
        }
        const { seq } = next;
        if ("unreadable" in next) {
          channel.reply({ seq, command: "(unreadable)", ok: false, refused: "that file is not a command (org, runId, pause, command, args)" });
          continue;
        }
        if ("secret" in next) {
          channel.reply({
            seq,
            command: "(not shown)",
            ok: false,
            refused:
              "the command carried something that looks like a credential or an authentication path — " +
              "it was not carried out, and its file was rewritten without it",
          });
          continue;
        }
        const { command } = next;
        const name = command.command.slice(0, 40);
        if (command.org !== o.org || command.runId !== o.runId || command.pause !== pause.seq) {
          channel.reply({
            seq,
            command: name,
            ok: false,
            refused: `stale — written for org ${command.org}, run ${command.runId}, pause ${command.pause}; this is org ${o.org}, run ${o.runId}, pause ${pause.seq}`,
          });
          continue;
        }
        if (command.command === "fail") {
          why = `answered fail${command.reason ? `: ${command.reason}` : ""}`;
          channel.reply({ seq, command: "fail", ok: true });
          break;
        }
        if (command.command === "retry") {
          if (!f.retryable) {
            channel.reply({ seq, command: "retry", ok: false, refused: "the step's run failed, and a run is never repeated — answer fail" });
            continue;
          }
          if (command.waitFor !== undefined) {
            const bad = waitForRefusal(command.waitFor);
            if (bad) {
              channel.reply({ seq, command: "retry", ok: false, refused: bad });
              continue;
            }
            const waited = await waitFor("navigator", command.waitFor, since + o.waitMs);
            if (waited === "stop" || waited === "deadline") {
              const ended = over();
              channel.reply({ seq, command: "retry", ok: false, refused: `the pause is over: ${ended ?? "its time ran out"}` });
              break;
            }
            if (waited === "ran out") {
              channel.reply({
                seq,
                command: "retry",
                ok: false,
                refused: `the page did not show ${showWait(command.waitFor)} within ${Math.round(waitForMs / 1000)} s — the run is still paused`,
              });
              continue;
            }
            record.waitFor = { look: command.waitFor.look, text: command.waitFor.text };
          }
          const low = await budget(f);
          // The budget read and the frame both take time. A stop or the deadline that arrived meanwhile
          // wins: nothing below makes the check again once the pause is over.
          if (over()) {
            channel.reply({ seq, command: "retry", ok: false, refused: `the pause is over: ${over()}` });
            break;
          }
          if (low) {
            stop = low;
            channel.reply({ seq, command: "retry", ok: false, refused: low });
            break;
          }
          const again = await shoot("navigator", pause.seq, AGAIN);
          if (over()) {
            channel.reply({ seq, command: "retry", ok: false, refused: `the pause is over: ${over()}` });
            break;
          }
          if (again) f.evidence(again.label, again.file);
          record.answer = "retry";
          channel.reply({ seq, command: "retry", ok: true });
          break;
        }
        // A look that takes its own patience as an argument is not given more of it than the pause has left.
        const left = Math.max(0, since + o.waitMs - now());
        const args = (command.args ?? []).map((a) => (typeof a === "number" && Number.isFinite(a) ? Math.min(a, left, LOOK_PATIENCE_MS) : a));
        const refused = helper ? refusalOf(command.command, args) : "the run has no browser open";
        if (refused) {
          channel.reply({ seq, command: name, ok: false, refused });
          continue;
        }
        try {
          const result = await callLook(recorder(helper as BrowserDriver, "navigator"), command.command, args);
          channel.reply({ seq, command: name, ok: true, result });
        } catch (e) {
          if (isSessionRefused(e)) throw e;
          channel.reply({ seq, command: name, ok: false, refused: `it threw: ${text(e)}` });
        }
      }
    } catch (e) {
      // Only a lost session gets here. The pause is closed on disk before it leaves.
      why = `the org ended the browser session during the pause: ${text(e)}`;
      end();
      throw e;
    }
    if (stop) {
      record.answer = "stop";
      why = stop;
    }
    end();
    o.log(
      record.answer === "retry"
        ? `‖ resumed    step ${f.step.id} — its check is made again`
        : `‖ resumed    step ${f.step.id} — ${record.answer === "stop" ? "the run stops" : "it fails"}: ${why}`,
    );
    return record.answer === "stop" ? { stop: why } : record.answer === "retry" ? "retry" : { fail: why };
  }

  async function replay(f: BudgetedStepFailure): Promise<StepAnswer> {
    const key = keyOf(f);
    const pause = ++pauseSeq;
    const index = f.retryable ? entries.findIndex((e, i) => !used.has(i) && e.step === key && e.phase === f.phase) : -1;
    const record: AnsweredPause = { step: key, phase: f.phase, answer: "fail" };
    const close = (why?: string, entry?: number): void => {
      pauses.push(record);
      channel.pauseLog({ ...record, pause, ...(entry === undefined ? {} : { entry }), ...(why ? { why } : {}) });
      state("running");
    };
    /** A stop request ends a replay's pause as a STOP — asked before and after everything that takes time. */
    const stopped = (index?: number): StepAnswer | null => {
      const reason = o.stop?.();
      if (!reason) return null;
      record.answer = "stop";
      close(reason, index);
      return { stop: reason };
    };
    try {
      await frame("recipe", pause, "the page when the step failed", f);
      const first = stopped();
      if (first) return first;
      if (index < 0) {
        unscripted.push(`${key} (${f.phase}, attempt ${f.attempt})`);
        close("the recipe has no entry for this pause");
        o.log(`‖ replay     step ${f.step.id} (${f.phase}) is about to fail and the recipe has no entry for it — it fails`);
        return { fail: "the recipe has no entry for this pause" };
      }
      used.add(index);
      const entry = entries[index] as RecipeEntry;
      if (entry.waitFor) {
        const waited = await waitFor("recipe", entry.waitFor);
        if (waited === "stop") return stopped(index) ?? { stop: "the run was asked to stop" };
        if (waited !== "holds") {
          const said = `the page did not show ${showWait(entry.waitFor)} within ${Math.round(waitForMs / 1000)} s`;
          trouble.push(`step ${key}: ${said}`);
          close("the wait condition ran out", index);
          o.log(`‖ replay     step ${f.step.id} — the recipe's wait ran out; it fails`);
          return { fail: `the recipe's wait ran out: ${said}` };
        }
        record.waitFor = entry.waitFor;
      }
      const low = await budget(f);
      const afterBudget = stopped(index);
      if (afterBudget) return afterBudget;
      if (low) {
        record.answer = "stop";
        close(low, index);
        return { stop: low };
      }
      const again = await shoot("recipe", pause, AGAIN);
      const last = stopped(index);
      if (last) return last;
      if (again) f.evidence(again.label, again.file);
      record.answer = "retry";
      close(undefined, index);
      o.log(`‖ replay     step ${f.step.id} (${f.phase}) — recipe entry ${index + 1}: its check is made again`);
      return "retry";
    } catch (e) {
      close(`the org ended the browser session: ${text(e)}`);
      throw e;
    }
  }

  return {
    dir: o.dir,
    wrapDriver(inner) {
      helper = inner;
      return recorder(inner, "tool");
    },
    onStep(event) {
      step = event.phase === "start" ? event.step : null;
    },
    onStepFailure: (f) => (o.mode === "trip" ? trip(f) : replay(f)),
    finish(verdict, summary) {
      channel.pause(null);
      state("done", { verdict, ...(summary ? { summary } : {}) });
      const unused = o.mode === "replay" ? entries.flatMap((e, i) => (used.has(i) ? [] : [`${e.step} (${e.phase})`])) : [];
      return { mode: o.mode, pauses: [...pauses], unscripted: [...unscripted], trouble: [...trouble], unused };
    },
  };
}

/**
 * What one replay proved. `clean`: the run passed, every pause had an entry, and no wait ran out.
 * `exercised`: every entry was actually used — a run in which a check passed by itself is not evidence
 * about the entry written for it.
 */
export function judgeReplay(
  verdict: string,
  entryCount: number,
  outcome: NavigatorOutcome,
): { clean: boolean; exercised: boolean; reason?: string } {
  const reasons: string[] = [];
  if (verdict !== "PASSED") reasons.push(`the run ended ${verdict}`);
  if (outcome.unscripted.length) reasons.push(`pause(s) with no recipe entry: ${outcome.unscripted.join("; ")}`);
  if (outcome.trouble.length) reasons.push(outcome.trouble.join("; "));
  const clean = reasons.length === 0;
  const exercised = entryCount > 0 && outcome.unused.length === 0;
  if (!exercised) {
    reasons.push(
      entryCount === 0
        ? "the recipe has no entries"
        : `not every entry was used (${outcome.unused.join("; ")}) — this replay does not count toward acceptance`,
    );
  }
  return { clean, exercised, ...(reasons.length ? { reason: reasons.join(" · ") } : {}) };
}
