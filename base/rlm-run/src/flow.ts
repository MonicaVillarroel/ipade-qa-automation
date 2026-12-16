// ══════════════════════════════════════════════════════════
// ── The flow runner — plan first, then run ─────────────────
// ══════════════════════════════════════════════════════════
//
// `rlm-run` owns a RUN, so it owns the sequence: which steps, in what order, and whether the
// selection is even possible. `rlm-runtime` supplies the steps; this decides what happens.
//
// ── Plan and run are separate on purpose ──
//
// `planFlow` is pure and takes no session: it answers "can this selection work" with no org
// involved. That matters because the alternative is discovering at step 3 that step 2 was skipped —
// in a client's org, with an Account already created. A dependency error is a plan error, and a plan
// error must cost nothing.
//
// ── A skip is reported, never silent ──
//
// Two different things look alike from the outside: a step that was deselected, and a step that had
// nothing to do (no locations fixture → step 3). Both are legitimate; neither may be presented as a
// pass. The result names every step and why it did not run, because "10 checks passed" means
// something different when four steps never ran, and that is the same dishonesty as a green verdict
// over axes nobody compared.

import { isSessionRefused, type SessionRefusedError } from "@rlm/contracts";
import { scrub } from "./navigator/scrub";
import { redactText } from "@rlm/infra";
import {
  observeScenarioReads,
  recordAdoptions,
  type AdoptionRule,
  type ChainCheck,
  type FlowContext,
  type FlowStep,
  type StepMethod,
  type UndeclaredRead,
} from "@rlm/runtime";

export interface FlowSelection {
  /** Run ONLY these step ids, in the list's order. */
  only?: readonly string[];
  /** Run everything except these. Applied after `only`. */
  skip?: readonly string[];
}

export interface PlannedStep {
  step: FlowStep;
  /** Set when the step will not run: why not. */
  skipped?: string;
}

export interface FlowPlan {
  planned: PlannedStep[];
  /** Ids that will run, in order. */
  willRun: string[];
}

/** A selection that cannot work — thrown by `planFlow`, before any org is touched. */
export class FlowPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowPlanError";
  }
}

/**
 * Decide what will run. Validates that every selected step's `requires` is satisfied by a step
 * selected EARLIER — a later provider does not count, because the flow is a sequence.
 *
 * `applicable` is deliberately NOT evaluated here: it needs a live context, and a plan must be
 * answerable without one. The runner marks those skips as it goes.
 */
export function planFlow(steps: readonly FlowStep[], selection: FlowSelection = {}): FlowPlan {
  const ids = steps.map((s) => s.id);
  for (const id of [...(selection.only ?? []), ...(selection.skip ?? [])]) {
    if (!ids.includes(id)) {
      throw new FlowPlanError(
        `no step "${id}" in this flow. Available: ${ids.join(", ")}. ` +
          "Step ids are the reference document's own numbers.",
      );
    }
  }

  const planned: PlannedStep[] = steps.map((step) => {
    if (selection.only && !selection.only.includes(step.id)) {
      return { step, skipped: "not selected (--steps)" };
    }
    if (selection.skip?.includes(step.id)) return { step, skipped: "excluded (--skip)" };
    return { step };
  });

  // Dependency check over the selected subset, in order.
  const available = new Set<string>();
  for (const p of planned) {
    if (p.skipped) continue;
    const missing = (p.step.requires ?? []).filter((k) => !available.has(k));
    if (missing.length) {
      const providers = steps
        .filter((s) => (s.provides ?? []).some((k) => missing.includes(k)))
        .map((s) => `step ${s.id} (${s.name})`);
      throw new FlowPlanError(
        `step ${p.step.id} (${p.step.name}) needs ${missing.map((m) => `"${m}"`).join(", ")}, ` +
          `which no earlier selected step provides. ` +
          (providers.length ? `Provided by: ${providers.join(", ")}.` : "Nothing in this flow provides it.") +
          " Nothing was created.",
      );
    }
    for (const k of p.step.provides ?? []) available.add(k);
  }

  return { planned, willRun: planned.filter((p) => !p.skipped).map((p) => p.step.id) };
}

export interface FlowOutcome {
  /** Step ids that ran, in order. */
  ran: string[];
  /**
   * Adoption rules of the steps that ran — records the platform made on their behalf, which cleanup must find
   * before deleting the parent. Each step's rules are also WRITTEN to the ledger as it ends
   * (`recordAdoptions`), passed or threw, so a recovery after a crash knows to look; this in-memory copy is
   * what reaches the run's own cleanup if that line could not be written. A skipped step caused nothing and
   * contributes nothing; a step that threw part-way is owed through `inFlight` (`cleanupDebt`).
   */
  adoptions: AdoptionRule[];
  /**
   * Per-step timing, in the order the steps ran. Recorded here rather than by a caller because only
   * the runner knows where a step begins and ends — and a report without durations cannot tell a slow
   * step from a hung one.
   */
  timings: Array<{
    step: string;
    name: string;
    startedAt: number;
    durationMs: number;
    /**
     * The step's own screenshot, when one was taken. Absent on an API run, and absent on any UI step that
     * chose not to photograph itself.
     */
    screenshot?: string;
    /** One captioned frame per ACTION, in order — spec §6 amendment. */
    screenshots?: Array<{ label?: string; file: string }>;
    /**
     * The step has a row and did NOT finish: the org ended the session while its check was being made
     * again. Its frames and the record of what was answered are kept — and it is neither passed nor failed.
     * Without this mark a row with no FAIL reads as a pass, and a check that never completed would be
     * counted as one that succeeded.
     */
    unfinished?: true;
  }>;
  /**
   * Steps whose `run` returned and that declared a `teardown`, in the order they ran. A step that threw
   * inside `run` is not here — it is `inFlight`, and `cleanupDebt` adds it, so its teardown has to tolerate
   * a step that got nowhere (read `produced`, return if absent).
   */
  teardowns: FlowStep[];
  /** Step id → why it did not run. Reported, never silent. */
  skipped: Record<string, string>;
  /** Every check from every step that ran. */
  checks: ChainCheck[];
  failed: number;
  /**
   * Scenario fields a step read without declaring them in its `params`.
   *
   * An OBSERVATION, kept apart from `checks` on purpose: it is not an assertion about the org, it must
   * not move a verdict or a count, and a run with ten of these is exactly as passed or failed as the
   * same run with none. The report shows each as INFO.
   *
   * The caller that runs teardowns appends to this same list, so a read made during cleanup is here too.
   */
  undeclaredReads: UndeclaredRead[];
  /**
   * The step whose `run` has been called and has not returned.
   *
   * Set just before `run`, cleared when it returns. So it is present on an outcome only when the run ended
   * INSIDE a step's `run` — an ordinary throw, or the org ending the session there. That step is in neither
   * `adoptions` nor `teardowns` (both are filled after `run` returns), yet it may already have changed the
   * org: this is how the cleanup learns it is owed that step's undoing too (`cleanupDebt`).
   */
  inFlight?: FlowStep | undefined;
}

/** What cleanup owes a run: state to undo, and platform-created records to bring into the ledger. */
export interface CleanupDebt {
  /** In the order the steps ran; `runTeardowns` undoes them newest first. */
  teardowns: FlowStep[];
  adoptions: AdoptionRule[];
}

/**
 * The cleanup debt of a run, from its outcome alone — never from HOW the run ended.
 *
 * Every step whose `run` returned, plus the step that was in flight when the run ended. A step whose
 * `run` threw part-way is owed for the same reason a finished one is: it may have changed the org before
 * it threw. Its teardown and its adoption rules therefore must tolerate state that was never reached —
 * `resolveAdoptions` drops a rule whose parent was never produced, and a teardown says so in its
 * contract (`FlowStep.teardown`).
 *
 * A step that threw in `applicable` did nothing and is not in flight. A step that threw in `verify`, or
 * failed a check, finished its `run` and is already in the lists — nothing is counted twice.
 *
 * `undefined` (the runner never started) owes nothing.
 */
export function cleanupDebt(outcome: FlowOutcome | undefined): CleanupDebt {
  if (!outcome) return { teardowns: [], adoptions: [] };
  const inFlight = outcome.inFlight;
  return {
    teardowns: [...outcome.teardowns, ...(inFlight?.teardown ? [inFlight] : [])],
    adoptions: [...outcome.adoptions, ...(inFlight?.adopts ?? [])],
  };
}

/**
 * Run a plan: each step's `run`, then its `verify`, in order.
 *
 * Verify runs immediately after its own step rather than all at the end, and that is a deliberate
 * choice: a failure is attributed to the step that caused it, and the run stops before building
 * more records on top of a broken foundation. The alternative — create everything, then check —
 * reports step 7 as broken when step 2 was.
 *
 * Throws on the first failed check. The caller's `runWithCleanup` turns that into "cleanup still
 * runs, and the test's error is what surfaces".
 */
export interface RunFlowOptions {
  /**
   * Asked BETWEEN steps: return a reason to stop, or null to continue.
   *
   * Between steps is the only honest granularity. A step is one or more writes to an org, and
   * abandoning it half-way would leave records the ledger has recorded but the step has not
   * finished relating — so the check happens where the flow is in a known state.
   *
   * Stopping takes the SAME road as a failure: `FlowStopped` propagates out of `runFlow`, through
   * `runWithCleanup`, and its `finally` runs teardown and cleanup. A stop that merely abandoned the
   * run would leave an Account, an Opportunity and a Quote in a client-facing org — worse than no
   * stop button at all, because the button implies the opposite.
   */
  shouldStop?: () => string | null;
  /**
   * A step's boundaries, as STRUCTURED events — so a live view can show progress without reading prose.
   *
   * ── Why this exists rather than parsing the log ──
   *
   * The browser showed the run's raw log, which is our own diagnostic channel: it publishes each step's
   * tag, the CLI flag that skipped something, and our step ids — the same scheme the REPORT just stopped
   * publishing. What a watcher actually wants is "the test is on Quote creation, the second step".
   *
   * Structured, because the alternative is a regex over log lines, and then a reworded log line silently
   * empties a progress view. The log stays exactly what it is: a developer's channel, kept and available.
   *
   * `index` counts the steps that ACTUALLY RUN, which is the same sequential numbering the report
   * renders. A live view and the report must not number one run two different ways.
   */
  onStep?: (event: StepEvent) => void;
  /**
   * `false` hands every step the run's context untouched — no watching of scenario reads.
   *
   * It exists for ONE caller: the test that proves the watching changes nothing, which needs the same
   * flow run both ways. No entry point sets it, and none should: an observation that can be switched
   * off per run is one that will be off on the run where it mattered.
   */
  observeReads?: boolean;
  /**
   * The list undeclared reads are appended to — the caller's own, so it survives EVERY way out of a run.
   *
   * `FlowOutcome` travels with the three flow errors, but an ordinary throw from a step's method carries
   * no outcome at all, and reads recorded before it would be lost with it. A caller that must keep them
   * hands in the list and still holds it afterwards. `FlowOutcome.undeclaredReads` is this same array.
   */
  reads?: UndeclaredRead[];
  /**
   * Handed the run's outcome the moment it exists — BEFORE any step runs — and it is the live object.
   *
   * The outcome leaves `runFlow` three ways today: returned, or carried by one of the three flow errors.
   * An ordinary throw from a step's method carries nothing, so a caller had no outcome to write a report
   * from and the run left no file behind. A caller that must report every exit takes the reference here.
   */
  onOutcome?: (outcome: FlowOutcome) => void;
  /**
   * Asked when a step is about to FAIL — before its FAIL row is booked.
   *
   * ── Why the question is asked here and not inside the browser driver ──
   *
   * A UI step owns its own patience: it calls one act in a loop until a control appears, so a single
   * negative answer from the driver is usually "not yet", and something that paused on it would break
   * the very waits the steps are built from. The step giving up is the first moment that is honestly a
   * failure, and the runner is the only thing that sees it.
   *
   * ── Only `verify` is ever repeated ──
   *
   * `"retry"` runs the step's `verify` again and nothing else. `run` is never repeated, whatever is
   * answered: a step that creates a record finds it afterwards by the name it typed, so a second `run`
   * after a half-finished first can take the first record for the second and leave the late one in no
   * ledger. `verify` reads; repeating it asks the same question of a page or an org that has since
   * changed. A failure of `run` is still offered (`retryable: false`) so that whoever answers can look
   * at the page and say why — and the step then fails as it would have.
   *
   * ── The four ways an answer ends ──
   *
   *   `"retry"`         verify again (ignored, and logged, when `retryable` is false)
   *   `"fail"`          exactly what happens with no hook at all (`{ fail: reason }` — the same, and
   *                     the reason is put in the step's report)
   *   `{ stop }`        the run is STOPPED with that reason — `FlowStopped`, the same road as a stop
   *                     between steps, after the step's failure has been booked
   *   it throws         a `SessionRefusedError` → `FlowInterrupted`, as from a step; anything else is
   *                     logged and the step's own failure stands — whoever answers must not be able to
   *                     replace a step's error with theirs
   *
   * A step that was ASKED carries one INFO row saying what was answered, attempt by attempt — whether it
   * then passed, failed, stopped the run or lost the session. A pass that was helped must not read as a
   * pass that was not, and a failure that somebody looked at must say how the looking ended.
   */
  onStepFailure?: (failure: StepFailure) => Promise<StepFailureAnswer>;
}

/**
 * What may be answered. `{ fail }` is `"fail"` with the reason it was given — a deadline that passed, a
 * helper who said why — and the reason is kept: the step's report says how the question ended, not only
 * that the step failed.
 */
export type StepFailureAnswer = "retry" | "fail" | { fail: string } | { stop: string };

/** What `RunFlowOptions.onStepFailure` is told. */
export interface StepFailure {
  step: { id: string; key?: string; name: string };
  phase: "run" | "verify";
  /** Whether `"retry"` will be honoured — true for `verify` only. */
  retryable: boolean;
  /** The thrown error's text (redacted), when the phase threw. */
  error?: string;
  /** The FAIL rows, when `verify` returned them. */
  failedChecks?: ChainCheck[];
  /** 1 for the first failure of this step, 2 for the failure after one retry, and so on. */
  attempt: number;
  /**
   * File a frame against THIS step, after the frames the step took itself — so what was done to a page
   * between a failure and a retry is in the report beside the result it produced.
   */
  evidence(label: string, file: string): void;
}

/** One step boundary. `checks` is present on a finished step: how many assertions it made. */
export interface StepEvent {
  /** The flow's own step id — kept for correlation, never for display to a client. */
  step: string;
  /** The step's business name, which is what a reader sees. */
  name: string;
  phase: "start" | "passed" | "failed";
  /**
   * 1-based position among the steps that RAN — a plain running counter.
   *
   * Emphatically NOT `plan.willRun.indexOf(id) + 1`: `willRun` is the SELECTION, and a step can still
   * bow out at run time when its `applicable(f)` finds nothing to do. Such a step is in `willRun`, emits
   * no event, and leaves a HOLE — so a browser would count `1 · 2 · 4` while the report of the same run
   * says `1 · 2 · 3`. That is precisely the disagreement this field exists to prevent.
   */
  index: number;
  /**
   * How many steps the SELECTION planned — an upper bound, not a promise.
   *
   * The true total is unknowable until every `applicable` has been evaluated, which happens as the run
   * goes. Carried because it is real information for a caller that wants a rough scale, and deliberately
   * NOT displayed as "step 2 of 4": that sentence claims a denominator the run may never reach.
   */
  planned: number;
  checks?: number;
  durationMs?: number;
}

export async function runFlow(
  plan: FlowPlan,
  f: FlowContext,
  opts: RunFlowOptions = {},
): Promise<FlowOutcome> {
  const outcome: FlowOutcome = {
    ran: [],
    skipped: {},
    checks: [],
    failed: 0,
    adoptions: [],
    teardowns: [],
    timings: [],
    undeclaredReads: opts.reads ?? [],
  };

  opts.onOutcome?.(outcome);

  // The context ONE call of a step's method receives — see `observeScenarioReads`. Built per call from the
  // step being called, so a read is attributed to the step that made it; identical to `f` in everything
  // but `scenario`, which is watched and never refused.
  const seenBy = (step: FlowStep, during: StepMethod): FlowContext =>
    opts.observeReads === false ? f : observeScenarioReads(step, f, outcome.undeclaredReads, during);

  // Steps that got past every skip. Deliberately not `outcome.ran.length`: that is appended after `run`
  // returns, so it is still one short while the step a watcher is looking at is executing.
  let ran = 0;

  for (const p of plan.planned) {
    // Before the step, not after: a stop requested during step 5 must not also run step 7.
    const stop = opts.shouldStop?.();
    if (stop) {
      f.log?.(`■ stopping before step ${p.step.id} — ${stop}`);
      throw new FlowStopped(stop, p.step.id, outcome);
    }
    if (p.skipped) {
      outcome.skipped[p.step.id] = p.skipped;
      continue;
    }
    if (p.step.applicable && !p.step.applicable(seenBy(p.step, "applicable"))) {
      outcome.skipped[p.step.id] = "nothing to do for this scenario";
      continue;
    }

    f.log?.(`── step ${p.step.id} · ${p.step.name} (${p.step.tag})`);
    // A running counter over the steps that reach this line — see `StepEvent.index` for why it is NOT
    // `willRun.indexOf`. This is the point past every skip: the selection above, `applicable` just above.
    const index = ++ran;
    opts.onStep?.({
      step: p.step.id,
      name: p.step.name,
      phase: "start",
      index,
      planned: plan.willRun.length,
    });
    // Timed around run AND verify: from a reader's point of view a step is not finished until it has
    // been checked, and a slow verification is a finding of its own.
    const startedAt = Date.now();

    // ── The step's evidence is filed against THIS row ──
    //
    // Only the runner knows which step is executing, so only the runner can attach a screenshot to the
    // right record. The step calls back; the last call wins, which is what a reader wants — a step that
    // failed takes its failure shot last, and that is the frame worth keeping.
    //
    // Rebound per step, and the previous binding is deliberately discarded: a callback that outlived its
    // step would file a later step's evidence against an earlier row, which is a report that lies about
    // which page was on screen.
    let screenshot: string | undefined;
    f.attachScreenshot = (path: string) => {
      screenshot = path;
    };
    // The per-ACTION sequence. Rebound per step for the same reason: a recorder that outlived its step would
    // file a later step's frames under an earlier card.
    const shots: Array<{ label?: string; file: string }> = [];
    f.recordAction = (label: string, file: string) => {
      shots.push({ label, file });
    };

    // ── The question a failing step is put to, and the only things its answer can do ──
    //
    // Guarded on every side: this is called from the paths that book a failure, and nothing there may
    // throw in place of the step's own error. So it returns — `"retry"`, `"fail"`, or the abort the
    // caller raises AFTER the failure is booked, so a stopped run still shows what stopped it.
    let attempt = 1;
    /** What was answered, attempt by attempt — redacted as it is collected. */
    const answered: string[] = [];
    const ask = async (
      failure: Pick<StepFailure, "phase" | "retryable" | "error" | "failedChecks">,
    ): Promise<"retry" | "fail" | FlowAborted> => {
      if (!opts.onStepFailure) return "fail";
      const said = `attempt ${attempt} (${failure.phase})`;
      try {
        const answer = await opts.onStepFailure({
          step: { id: p.step.id, ...(p.step.key ? { key: p.step.key } : {}), name: p.step.name },
          ...failure,
          attempt,
          evidence: (label, file) => {
            shots.push({ label, file });
          },
        });
        if (typeof answer === "object" && answer !== null && "stop" in answer && typeof answer.stop === "string") {
          // Scrubbed, not merely redacted: the reason is somebody else's text — a budget error, a helper's
          // words — and it goes into the report, the log and the run's stop reason. Redaction keeps an
          // authentication path readable around the value it removes; here the path goes too.
          const reason = scrub(answer.stop);
          answered.push(`${said}: the run was stopped — ${reason}`);
          return new FlowStopped(reason, p.step.id, outcome);
        }
        if (answer !== "retry") {
          const reason = typeof answer === "object" && answer !== null && "fail" in answer && typeof answer.fail === "string" ? answer.fail : "";
          answered.push(`${said}: fail${reason ? ` — ${scrub(reason)}` : ""}`);
          return "fail";
        }
        if (!failure.retryable) {
          f.log?.(`⚠ step ${p.step.id}: "retry" was answered to a failure of its run — a run is never repeated; it fails`);
          answered.push(`${said}: retry, which a failed run cannot be given — it fails`);
          return "fail";
        }
        answered.push(`${said}: check again`);
        return "retry";
      } catch (e) {
        if (isSessionRefused(e)) {
          answered.push(`${said}: the org ended the session before an answer came`);
          return new FlowInterrupted(p.step, e, outcome);
        }
        const why = scrub(failTextOfThrown(e));
        f.log?.(`⚠ the question about step ${p.step.id} failing was not answered: ${why}`);
        answered.push(`${said}: not answered — ${why}`);
        return "fail";
      }
    };
    /**
     * The one row that says the step was asked, and what came back each time. Built by a function that
     * cannot throw, because it is called on the paths that book a failure.
     */
    const answeredRow = (): ChainCheck[] =>
      answered.length
        ? [
            {
              step: p.step.id,
              what: "what was answered when this step was about to fail",
              expected: "the step is not asked — it passes or fails by itself",
              actual: answered.join("; "),
              status: "INFO",
            },
          ]
        : [];
    /** Set when the answer was a stop or a lost session: thrown in place of the step's failure, once that is booked. */
    let abort: FlowAborted | undefined;
    let asked = false;

    let checks: ChainCheck[] = [];
    try {
      outcome.inFlight = p.step;
      try {
        await p.step.run(seenBy(p.step, "run"));
      } finally {
        // The step's adoption rules are WRITTEN to the ledger as it ends, whichever way it ends: the ledger
        // then shows a person what the run declared the platform creates (a LATER cleanup looks nothing up —
        // see `cleanupRun`). A ledger refusal here must not mask the step's own outcome — the in-memory copy
        // below still reaches this run's cleanup.
        const rules = p.step.adopts ?? [];
        if (rules.length) {
          try {
            recordAdoptions(f.session, rules, f.produced);
          } catch (e) {
            f.log?.(`⚠ adoption rules of step ${p.step.id} were not written to the ledger: ${(e as Error).message}`);
          }
        }
      }
      outcome.inFlight = undefined;
      outcome.ran.push(p.step.id);
      // Collected AFTER the step ran, and only then: a step that did not run caused nothing, so
      // adopting on its behalf would query for records that cannot exist. A step that threw part-way is
      // owed through `inFlight` instead (`cleanupDebt`).
      outcome.adoptions.push(...(p.step.adopts ?? []));
      if (p.step.teardown) outcome.teardowns.push(p.step);

      // `run` has returned and is not called again. From here only `verify` can repeat.
      for (;;) {
        let thrown: { error: unknown } | undefined;
        try {
          checks = [...(await p.step.verify(seenBy(p.step, "verify")))];
        } catch (e) {
          if (isSessionRefused(e)) throw e;
          thrown = { error: e };
        }
        const failedNow = thrown ? [] : checks.filter((c) => c.status === "FAIL");
        if (!thrown && !failedNow.length) break;
        asked = true;
        const answer = await ask({
          phase: "verify",
          retryable: true,
          ...(thrown ? { error: failTextOfThrown(thrown.error) } : { failedChecks: failedNow }),
        });
        if (answer === "retry") {
          attempt += 1;
          continue;
        }
        if (answer !== "fail") abort = answer;
        if (thrown) throw thrown.error;
        break;
      }
    } catch (e) {
      // The ONE throw that is not about the step: the org ended the browser session, and the driver said
      // so by type. It travels with the outcome for the same reason a failure does — cleanup needs the
      // adoption rules of the steps that ran — and under its own name, so the runner reports INTERRUPTED
      // rather than a product FAIL. It books no FAIL row: nothing about the product was measured.
      if (isSessionRefused(e)) {
        // The org ended the session — nothing about the product was measured, so no FAIL row. But if this
        // step had already been asked and answered, that history and its frames are part of the run and
        // must reach the report: an interrupted run that was being helped still says so.
        if (answered.length) {
          outcome.checks.push(...answeredRow());
          outcome.timings.push({
            step: p.step.id,
            name: p.step.name,
            unfinished: true,
            startedAt,
            durationMs: Date.now() - startedAt,
            ...(screenshot ? { screenshot } : {}),
            ...(shots.length ? { screenshots: [...shots] } : {}),
          });
        }
        throw new FlowInterrupted(p.step, e, outcome);
      }
      // A throw that `verify` raised was already offered above. This one came out of `run`: offered so that
      // somebody can look and say why, never so that it can be repeated.
      if (!asked) {
        const answer = await ask({ phase: "run", retryable: false, error: failTextOfThrown(e) });
        if (answer !== "fail" && answer !== "retry") abort = answer;
      }
      // ── Every other throw is a FAIL row, not merely a missing one ──
      //
      // A step that threw has a timing and no checks, and every reader folds a step's status from its
      // checks: the card read ✓ PASSED, checks.json had no row for it, and the header said "9/9 · 100% ·
      // 0 Failed" under TEST FAILED. One FAIL row here, and the card, the counts and the success rate all
      // derive the truth from the same place. It is booked into the LIVE outcome, which the caller holds
      // (`onOutcome`), and the error itself is rethrown untouched.
      // NOTHING from here to `throw e` may throw, or it would replace the step's own error: the text is built
      // by a function that cannot throw (and redacts — this row reaches checks.json, report.json and the page),
      // and the caller's `onStep` is guarded.
      const message = failTextOfThrown(e);
      outcome.checks.push({
        step: p.step.id,
        what: "the step ran to the end without an error",
        expected: "no error",
        actual: message,
        status: "FAIL",
      });
      outcome.checks.push(...answeredRow());
      outcome.failed += 1;
      outcome.timings.push({
        step: p.step.id,
        name: p.step.name,
        startedAt,
        durationMs: Date.now() - startedAt,
        ...(screenshot ? { screenshot } : {}),
        ...(shots.length ? { screenshots: [...shots] } : {}),
      });
      try {
        opts.onStep?.({
          step: p.step.id,
          name: p.step.name,
          phase: "failed",
          index,
          planned: plan.willRun.length,
          durationMs: Date.now() - startedAt,
        });
      } catch {
        // The door's progress line is not worth the step's own error.
      }
      throw abort ?? e;
    }
    checks.push(...answeredRow());
    outcome.checks.push(...checks);
    outcome.timings.push({
      step: p.step.id,
      name: p.step.name,
      startedAt,
      durationMs: Date.now() - startedAt,
      ...(screenshot ? { screenshot } : {}),
      ...(shots.length ? { screenshots: [...shots] } : {}),
    });
    const failed = checks.filter((c) => c.status === "FAIL");
    // Announced BEFORE the throw, so a live view shows the step that BROKE rather than stopping on the
    // one before it — a progress list frozen at the previous step's ✓ reads as a hang, not as a failure.
    opts.onStep?.({
      step: p.step.id,
      name: p.step.name,
      phase: failed.length ? "failed" : "passed",
      index,
      planned: plan.willRun.length,
      checks: checks.length,
      durationMs: Date.now() - startedAt,
    });
    if (failed.length) {
      outcome.failed += failed.length;
      // The outcome travels WITH the error. Cleanup needs the adoption rules of the steps that ran,
      // and a failed run is exactly when platform-created records are most likely to be stranded —
      // throwing them away here would lose them at the only moment they matter.
      throw abort ?? new FlowStepFailed(p.step, checks, outcome);
    }
  }
  return outcome;
}

/**
 * Undo the state changes of the steps that ran — newest first — so cleanup can delete afterwards.
 *
 * Here rather than inline in a caller for the reason `runFlow` is here: this module owns the four places
 * a step's method is called, and the fourth must hand the step the same watched context as the other
 * three. Inline, it was the one call a change to the runner could miss.
 *
 * Reverse order, because a later step's state sits on top of an earlier one's. A failure is reported and
 * the remaining teardowns STILL run: a stuck teardown is exactly when the others matter most
 * (`FlowStep.teardown`).
 *
 * `reads` is the run's own list (`FlowOutcome.undeclaredReads`), so a scenario read made during cleanup
 * is recorded beside the ones made during the run. Without it the step gets the context untouched.
 */
export async function runTeardowns(
  teardowns: readonly FlowStep[],
  cleanupFlow: FlowContext,
  opts: { reads?: UndeclaredRead[]; log?: (line: string) => void } = {},
): Promise<void> {
  for (const step of [...teardowns].reverse()) {
    try {
      await step.teardown!(
        opts.reads ? observeScenarioReads(step, cleanupFlow, opts.reads, "teardown") : cleanupFlow,
      );
    } catch (e) {
      // Reporting the failure must not be able to stop the remaining teardowns — that is the one promise
      // of this loop. A teardown may throw anything (`null`, a Proxy that refuses to be read), and the
      // logger may throw too; both are held here.
      try {
        opts.log?.(`   ⚠ teardown for step ${step.id} failed: ${messageOfThrown(e)}`);
      } catch {
        // Nowhere left to say so. The next teardown still runs.
      }
    }
  }
}

/**
 * What to say in a log about whatever a teardown threw. Cannot throw, and writes no content it cannot vouch for.
 *
 *   • An `Error`: its message, REDACTED (`redactText`) and then truncated — an operator has to know why a
 *     teardown failed ("unable to modify activated order"), and that text was already logged before.
 *   • Anything else — a string, `null`, an object, a value that refuses to be read: only its KIND. A thrown
 *     string is not logged as it is: nothing says it is a message and not a payload, and this log is not
 *     promised to redact (hard rule 9).
 *
 * The read of the value is the part that can throw (`instanceof` on a Proxy), so all of it sits in the `try`.
 */
/**
 * The text of a FAIL row for a step that threw: the error's own message, redacted, in full — a person reads it
 * on the report. Total: a value that is not an Error (or refuses to be inspected) is named by its kind only.
 */
function failTextOfThrown(thrown: unknown): string {
  try {
    if (thrown instanceof Error && typeof thrown.message === "string") return redactText(thrown.message);
  } catch {
    // fall through to the kind
  }
  const kind = thrown === null ? "null" : typeof thrown;
  return `the step threw ${kind === "object" ? "an object" : kind === "null" || kind === "undefined" ? kind : `a ${kind}`}, not an Error (its content is not written)`;
}

function messageOfThrown(thrown: unknown): string {
  try {
    if (thrown instanceof Error && typeof thrown.message === "string") {
      return redactText(thrown.message).slice(0, 120);
    }
  } catch {
    // fall through to the kind
  }
  const kind = thrown === null ? "null" : typeof thrown;
  return `(it threw ${kind === "object" ? "an object" : kind === "null" || kind === "undefined" ? kind : `a ${kind}`}, not an Error; its content is not logged)`;
}

/**
 * Every way a flow ends early, carrying what it achieved so far. One base so a caller harvests the state
 * cleanup needs — adoption rules, teardowns, the checks for the report — with ONE `instanceof`, and a
 * fourth way of ending early cannot be added without carrying it.
 */
export abstract class FlowAborted extends Error {
  constructor(
    message: string,
    /** Everything the run achieved before it ended — including the adoption rules cleanup needs. */
    readonly outcome: FlowOutcome,
  ) {
    super(message);
  }
}

/**
 * A run stopped on request, between steps.
 *
 * It is an ERROR rather than a return value on purpose: that is what routes it through
 * `runWithCleanup`'s `finally`, so teardown and cleanup happen exactly as they do for a failure.
 * Carries the outcome for the same reason `FlowStepFailed` does — cleanup needs the adoption rules
 * of the steps that ran, and a stopped run is as likely as a failed one to have stranded a
 * platform-created record.
 *
 * It is NOT a failure, and the caller must not report it as one: nothing was found to be wrong.
 */
export class FlowStopped extends FlowAborted {
  constructor(
    readonly reason: string,
    /** The step that was about to run and did not. */
    readonly beforeStep: string,
    outcome: FlowOutcome,
  ) {
    super(`run stopped before step ${beforeStep}: ${reason}`, outcome);
    this.name = "FlowStopped";
  }
}

/** A step whose own checks failed. Carries them so the caller can print all of them, not just one. */
export class FlowStepFailed extends FlowAborted {
  constructor(
    readonly step: FlowStep,
    readonly checks: readonly ChainCheck[],
    outcome: FlowOutcome,
  ) {
    const failed = checks.filter((c) => c.status === "FAIL");
    super(
      `step ${step.id} (${step.name}): ${failed.length} check(s) FAILED — ` +
        failed.map((c) => `${c.what}: expected ${c.expected}, got ${c.actual}`).join("; "),
      outcome,
    );
    this.name = "FlowStepFailed";
  }
}

/**
 * The org ended the browser session while a step was running.
 *
 * Infrastructure, not a finding: nothing was found to be wrong with the product, and a run that reported
 * FAILED here would put a red row in the history for an event the org caused. So it is its own error,
 * routed through `runWithCleanup`'s `finally` like the other two — teardown and cleanup happen exactly as
 * for a failure — and the runner classifies it as INTERRUPTED (ARCHITECTURE — Reliability, item 3).
 *
 * `refusal` rather than `cause`: `Error.cause` is typed `unknown` and this one is not.
 */
export class FlowInterrupted extends FlowAborted {
  constructor(
    /** The step that was running when the session went. */
    readonly step: FlowStep,
    readonly refusal: SessionRefusedError,
    outcome: FlowOutcome,
  ) {
    super(`run interrupted at step ${step.id} (${step.name}): ${refusal.message}`, outcome);
    this.name = "FlowInterrupted";
  }
}
