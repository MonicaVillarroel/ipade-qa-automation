// ══════════════════════════════════════════════════════════
// ── Run the steps, then pay the cleanup debt ───────────────
// ══════════════════════════════════════════════════════════
//
// The part of a quote run that executes the flow and then makes its records removable: teardowns, then `cleanupRun` (adoption
// of what the platform created, then deletion by recorded Id). It was two closures inside `runQuoteFlow`, reachable
// only with a live org — which is how a hole in it stayed unseen: on an ordinary throw from a step the
// closures had no teardowns and no adoption rules at all, because they were copied out of the three error
// types that carry an outcome and an ordinary error carries none.
//
// ── What is different here, and it is one thing ──
//
// The debt is computed ONCE, from the runner's live outcome, at the start of the cleanup hook. That is the
// only moment that is after every way out of the steps and before anything is deleted. It does not look at
// how the run ended, so there is no exit on which it can be forgotten.
//
// Everything else is the same calls in the same order. The two operations on the org are parameters that
// default to the real ones, which is what lets a test drive this function with recording stand-ins and no org.

import type { RecoveryLedger } from "@rlm/infra";
import { CleanupIncompleteError, cleanupRun, resolveAdoptions, type FlowContext, type UndeclaredRead, type WriteSession } from "@rlm/runtime";
import { cleanupDebt, runFlow, runTeardowns, type CleanupDebt, type FlowOutcome, type FlowPlan, type RunFlowOptions } from "./flow";
import { runWithCleanup, type RunLifecycleOutcome } from "./lifecycle";

/**
 * The two things cleanup does to the org. Real by default; a test passes stand-ins.
 *
 * Adoption is not a third: it is the first phase of `cleanupRun`, which is handed the rules the debt holds
 * (and reads the ones the ledger recorded), so a failed lookup makes the cleanup incomplete instead of being
 * logged and forgotten.
 */
export interface CleanupOperations {
  teardowns: typeof runTeardowns;
  cleanup: typeof cleanupRun;
}

export interface RunFlowWithCleanupInput {
  ledger: RecoveryLedger;
  plan: FlowPlan;
  flow: FlowContext;
  /** Teardown, adoption and deletion all go through this session — never the persona's under test. */
  cleanupSession: WriteSession;
  /** Leave the records in the org and retain the trail. Skips teardown, adoption and deletion alike. */
  keep: boolean;
  /** Passed to the runner as they are, except `onOutcome` and `reads`, which this function also needs. */
  runOptions?: RunFlowOptions;
  /**
   * The caller's own list for undeclared scenario reads. Optional: with none (or with `runOptions.reads`)
   * the runner's list is used, and it is the same one for the steps and for the teardowns either way.
   */
  reads?: UndeclaredRead[];
  log: (line: string) => void;
  /**
   * Told of an error from the flow BEFORE cleanup runs, with the live outcome (absent only if the runner
   * never started). For the caller's own bookkeeping — a reason, a log line. It cannot stop cleanup and the
   * error is rethrown after it whatever this does.
   */
  onFlowError?: (error: unknown, outcome: FlowOutcome | undefined) => void;
  /** After a flow that returned, before cleanup: what the caller reads from the org while the records exist. */
  afterFlow?: (result: FlowOutcome) => Promise<void>;
  /** First thing in cleanup, before any teardown — e.g. closing a browser whose recording must end here. */
  beforeCleanup?: () => Promise<void>;
  /** How cleanup ended — told on every way out, the rethrow of the flow's own error included. */
  onCleanupSettled?: (state: { cleanedUp: boolean; retained: boolean; cleanupError?: string }) => void;
  operations?: Partial<CleanupOperations>;
}

export interface RunFlowWithCleanupResult extends RunLifecycleOutcome<FlowOutcome> {
  /** What cleanup was owed, as computed. Absent when cleanup did not run (`keep`). */
  debt?: CleanupDebt;
}

/**
 * What KIND of thing was thrown — never what it says or holds. Cannot throw.
 *
 * Three properties, each one learned from a defect in this very function:
 *
 *   • It cannot throw. `typeof` and `=== null` are the only operations in the language that are safe on
 *     ANY value — `instanceof` reads the prototype and a Proxy can refuse that; `String(x)` and
 *     `JSON.stringify(x)` call into the value. So it does not say "an Error": telling an Error from
 *     another object needs exactly the read that can throw.
 *   • It writes no content. Whatever a callback throws can carry a credential — a message quoting a
 *     request, an object holding a token — and this line goes to a log that is not promised to redact
 *     (hard rule 9). Pattern redaction cannot be the answer: a secret with no recognisable shape passes it.
 *   • It is total: every value has a kind.
 */
function kindOfThrown(thrown: unknown): string {
  if (thrown === null) return "null";
  const kind = typeof thrown;
  if (kind === "undefined") return "undefined";
  return kind === "object" ? "an object" : `a ${kind}`;
}

/**
 * Build a line and log it, where NEITHER step may become the error.
 *
 * The line is passed as a function and built inside the `try`. Passing a finished string would evaluate it
 * at the call site, outside any guard — which is how a throw from the wording once escaped past the logger's
 * guard and replaced the flow's own error.
 */
function sayQuietly(log: (line: string) => void, line: () => string): void {
  try {
    log(line());
  } catch {
    // Nowhere left to say so; the flow's own error is what matters here.
  }
}

/**
 * Run a planned flow and then clean up after it, on every way out of the flow.
 *
 * Throws what the flow threw, after cleanup — the step's own error, a failed check, a stop or an
 * interruption, untouched. A cleanup that itself fails is reported in the result and never replaces it.
 */
export async function runFlowWithCleanup(input: RunFlowWithCleanupInput): Promise<RunFlowWithCleanupResult> {
  const { ledger, plan, flow, cleanupSession, log } = input;
  const ops: CleanupOperations = {
    teardowns: runTeardowns,
    cleanup: cleanupRun,
    ...input.operations,
  };

  // The runner's own outcome, held from the moment it exists — the one object every exit shares.
  let live: FlowOutcome | undefined;
  let debt: CleanupDebt | undefined;

  const lifecycle = await runWithCleanup<FlowContext, FlowOutcome>({
    ledger,

    // ── Why the whole flow sits in `test` and `create` makes nothing ──
    //
    // `runWithCleanup` runs `create` OUTSIDE its try (the prior art's invariant 1: a create
    // failure's partials stay recoverable through the ledger instead of being finalised away).
    // With a step flow there is no create/test boundary — each step creates and is then verified —
    // and putting `runFlow` in `create` had a consequence measured the hard way: a FAILED CHECK
    // was treated as a create failure, so cleanup never ran and six records were left in the org.
    create: async () => flow,

    test: async () => {
      let result: FlowOutcome;
      try {
        result = await runFlow(plan, flow, {
          ...input.runOptions,
          ...(input.reads ? { reads: input.reads } : {}),
          onOutcome: (o) => {
            live = o;
            input.runOptions?.onOutcome?.(o);
          },
        });
      } catch (e) {
        // The caller's bookkeeping must not be able to replace what the flow threw: a `FlowStopped` that
        // came out as the callback's own error would be reported as a failure, and the step's error would
        // be gone. So NOTHING between here and `throw e` may throw — not the callback, not the wording of
        // what it threw (it may have thrown `null`, a string, anything), and not the logger. And nothing
        // of what it threw is written down: see `kindOfThrown`.
        try {
          input.onFlowError?.(e, live);
        } catch (callbackError) {
          // The WHOLE diagnostic — wording it and writing it — is inside `sayQuietly`'s guard: the line is
          // built by a function it calls, so nothing is evaluated out here where a throw would escape.
          sayQuietly(log, () => `   ⚠ the run's own bookkeeping threw ${kindOfThrown(callbackError)} and was ignored (its content is not logged)`);
        }
        throw e;
      }
      await input.afterFlow?.(result);
      return result;
    },

    cleanup: async () => {
      await input.beforeCleanup?.();

      // HERE, and only here: after every way out of the steps, before anything is deleted.
      debt = cleanupDebt(live);

      // TEARDOWN FIRST — reverse step order, and a failure never stops the rest.
      //
      // Some steps leave the org in a state that REFUSES deletion, which is different from leaving
      // a record cleanup cannot find. Measured: step 12 activates the Order, and an activated
      // Order makes its `OrderItem`s, the `FulfillmentPlan` and even the Account undeletable.
      //
      // Teardown, adoption and deletion all go through the cleanup session: they exist only to make the
      // run's records removable, and the persona under test may lack the rights for any of them.
      //
      // The teardowns are observed into the SAME list the runner filled — taken from the live outcome, not
      // from how the caller happened to pass a list (`reads`, `runOptions.reads`, or neither): there is one
      // list per run, and a scenario read made in a teardown belongs in it like any other.
      const cleanupFlow: FlowContext = { ...flow, session: cleanupSession };
      await ops.teardowns(debt.teardowns, cleanupFlow, { ...(live ? { reads: live.undeclaredReads } : {}), log });

      // ADOPT BEFORE DELETING — inside `cleanupRun`, as its first phase. The ledger records what we create;
      // a flow, trigger or IP creates records nobody told us about, and one of them cannot cascade at all —
      // measured, a DocumentGenerationProcess points at its Quote through a STRING field. The rules come from
      // the debt (every step that ran, and the one in flight) resolved against what the run produced.
      const adoptions = resolveAdoptions(debt.adoptions, flow.produced);
      let summary;
      try {
        summary = await ops.cleanup(cleanupSession, undefined, { adoptions });
      } catch (e) {
        // An incomplete cleanup is SAID, record by record, before it propagates: what was deleted, what
        // remains and why. Otherwise the person who must clean up has to run cleanup again to read the reason.
        if (e instanceof CleanupIncompleteError) {
          const s = e.summary;
          for (const a of s.adopted) log(`   adopted ${a.ids.length} × ${a.sobject} the platform created`);
          log(
            `6. cleanup    INCOMPLETE — deleted ${s.deleted.length}, ${s.failed.length} record(s) remain` +
              (s.notAdopted.length ? `, ${s.notAdopted.length} adoption lookup(s) failed` : "") +
              ":",
          );
          for (const f of s.failed) log(`   ✗ ${f.sobject} ${f.id} — ${f.error}`);
          for (const n of s.notAdopted) log(`   ✗ could not look for ${n.sobject} under ${n.parentId} — ${n.error.slice(0, 120)}`);
        }
        throw e;
      }
      for (const a of summary.adopted) log(`   adopted ${a.ids.length} × ${a.sobject} the platform created`);
      log(
        `6. cleanup    deleted ${summary.deleted.length} record(s): ` +
          summary.deleted.map((d) => `${d.sobject} ${d.id}`).join(", "),
      );
    },

    shouldCleanup: () => !input.keep,
    retainReason: input.keep ? "keep: records left in the org for inspection" : "",
    // Called between cleanup and the rethrow of the flow's own error, so it is guarded like `onFlowError`:
    // whatever it throws is named by kind and ignored.
    onCleanupSettled: (state) => {
      try {
        input.onCleanupSettled?.(state);
      } catch (callbackError) {
        sayQuietly(log, () => `   ⚠ the run's cleanup bookkeeping threw ${kindOfThrown(callbackError)} and was ignored (its content is not logged)`);
      }
    },
  });

  return { ...lifecycle, ...(debt ? { debt } : {}) };
}
