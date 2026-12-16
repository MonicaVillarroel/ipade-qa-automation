// ══════════════════════════════════════════════════════════
// ── runWithCleanup — cleanup on EVERY exit path (HARVEST #34) ──
// ══════════════════════════════════════════════════════════
//
// The prior art killed six duplicated conditional-cleanup blocks across three orchestrators, and
// its comments carry four invariants that were each paid for once. They are reproduced here because
// re-deriving any of them costs an orphan in a client org:
//
//   1. `create()` runs OUTSIDE the try. Append-on-create already recorded every id as the create
//      returned, so a create-failure's partials are recoverable through the ledger and the sweep.
//      Finalising on that path WITHOUT a cleanup would erase exactly the trail that recovers them.
//      So a create failure is NOT cleaned up and NOT finalised: it propagates, and its partial records
//      wait in the ledger for `npm run cleanup --run <id>`.
//
//   2. A `finally` block CANNOT change an already-returned value. So the outcome is captured in
//      outer variables and there is a SINGLE return after the try/finally — never a return inside
//      the try. This one reads like style and is a landmine.
//
//   3. A cleanup failure must never mask the original error. The test error is what someone needs
//      to see; the cleanup error is recorded beside it, never instead of it.
//
//   4. Finalise ONLY when cleanup actually succeeded. If cleanup failed, records may still be in
//      the org — dropping their ledger lines would turn them into permanent untracked orphans that
//      no sweep could ever find. Improved here: the prior art rethrew the test error BEFORE
//      finalising, so a failing test with a clean cleanup left a trail of already-deleted records
//      for every future sweep to chase. Cleanup success is the only thing that decides this.
//
// ── And one hole in the original, which is why `retain` exists ──
//
// In the prior art, `shouldCleanup() === false` leaves `cleanupFailed` false, so `finalize()` still
// runs and still drops the run's lines. The records were kept ON PURPOSE and their trail is erased
// with them: untracked orphans by design. Here that path calls `ledger.retain(reason)` instead —
// the trail survives, the startup sweep skips the run, and `cleanupOrder(file, runId)` can still
// remove the records precisely, later, when someone asks.

import type { Log } from "@rlm/contracts";
import type { RecoveryLedger } from "@rlm/infra";

export interface RunLifecycleHooks<TRecords, TResult> {
  ledger: RecoveryLedger;
  log?: Log;
  /**
   * Phase 1 — create records, appending each id to the ledger as the org returns it. Runs OUTSIDE
   * the try on purpose (invariant 1).
   */
  create: (ledger: RecoveryLedger) => Promise<TRecords>;
  /** Phase 2 — the actual test against what was created. */
  test: (records: TRecords) => Promise<TResult>;
  /**
   * Delete what was created, children before parents. Called on every exit path of the test — NOT after a
   * failed `create`, which propagates with its partial records left in the ledger. Cleanup reads the ledger,
   * so it never needs the records value to do its job.
   */
  cleanup: (records: TRecords | undefined) => Promise<void>;
  /**
   * Whether to clean up at all. Absorbs the caller's inverted flags (`--no-cleanup`, "keep the
   * data") so this wrapper never sees a raw negative — a predicate that reads `!skipCleanup` at the
   * call site is how the sense gets flipped by accident.
   */
  shouldCleanup: () => boolean;
  /**
   * Why cleanup was skipped, recorded in the ledger so the leftovers are explainable later. A
   * retained run without a stated reason is indistinguishable from a crashed one to the next reader.
   */
  retainReason?: string;
  /**
   * Told how cleanup ended, on EVERY path — including the one that rethrows the test's error, where the
   * returned outcome never reaches the caller. Without it a failed run's cleanup error was simply gone, and
   * the runner reported "nothing remains" for exactly the runs most likely to have left something.
   */
  onCleanupSettled?: (state: { cleanedUp: boolean; retained: boolean; cleanupError?: string }) => void;
}

export interface RunLifecycleOutcome<TResult> {
  result: TResult;
  /** True when cleanup ran and succeeded — the only path that drops the ledger trail. */
  cleanedUp: boolean;
  /** True when the data was kept deliberately; the trail is retained, not dropped. */
  retained: boolean;
  /** A cleanup error, recorded rather than thrown: it must not mask the test's own outcome. */
  cleanupError?: string;
}

/**
 * Run create → test → cleanup with the trail invariants above. Throws the TEST's error if there was
 * one, after cleanup has had its chance.
 */
export async function runWithCleanup<TRecords, TResult>(
  hooks: RunLifecycleHooks<TRecords, TResult>,
): Promise<RunLifecycleOutcome<TResult>> {
  const { ledger, log } = hooks;

  // Invariant 1: outside the try. Every id is already in the ledger by the time this rejects, and a failed
  // create is NOT cleaned up here: its partial records stay recoverable through the ledger, for a person's
  // `npm run cleanup --run <id>`. Cleaning automatically on this path would be a cleanup in a circumstance
  // this tool has never had; it is owed with the rest of the cleanup policy.
  const records = await hooks.create(ledger);

  // Invariant 2: outer variables, one return after the try/finally.
  let result: TResult | undefined;
  let testError: unknown;
  let cleanupError: string | undefined;
  let cleanedUp = false;
  let retained = false;

  try {
    result = await hooks.test(records);
  } catch (e) {
    testError = e;
  } finally {
    if (hooks.shouldCleanup()) {
      try {
        await hooks.cleanup(records);
        cleanedUp = true;
      } catch (e) {
        // Invariant 3: recorded, never rethrown over the test's error. And loudly, through the
        // logger rather than console — a failed cleanup is a real orphan in a client org, and the
        // prior art's note is that a console line is invisible wherever this ends up packaged.
        cleanupError = (e as Error).message;
        log?.error("cleanup failed — ledger trail KEPT so the sweep can still find these records", {
          error: cleanupError,
        });
      }
    } else {
      // The hole in the prior art. Keeping the data is a decision; erasing its trail is not part
      // of that decision.
      retained = true;
      const reason = hooks.retainReason?.trim() || "cleanup skipped, no reason stated";
      ledger.retain(reason);
      log?.warn("cleanup skipped on purpose — records left in the org, trail retained", { reason });
    }
  }

  // Invariant 4: the trail is dropped only when cleanup actually succeeded — and, unlike the
  // prior art, BEFORE rethrowing. There the `throw` came first, so a failing test with a
  // successful cleanup left lines pointing at records that no longer exist: every later startup
  // sweep chases those ghosts, and the run reads as crashed forever. Whether the TEST passed has
  // no bearing on whether the records are gone.
  if (cleanedUp) ledger.finalize();

  hooks.onCleanupSettled?.({ cleanedUp, retained, ...(cleanupError !== undefined ? { cleanupError } : {}) });
  if (testError) throw testError;

  return {
    result: result as TResult,
    cleanedUp,
    retained,
    ...(cleanupError !== undefined ? { cleanupError } : {}),
  };
}
