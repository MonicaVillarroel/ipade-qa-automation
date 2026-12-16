// ══════════════════════════════════════════════════════════
// ── In-flight runs — the ONE registry a Stop reaches into ──
// ══════════════════════════════════════════════════════════
//
// Three routes (`/api/core/run`, `/api/ui/run`, `/api/core/bulk`) register here so that
// `/api/core/run/stop` and the restart refusal work for each of them without knowing which kind of
// run it is. The shape used to be declared inline in all three, which held while it was four fields;
// a fifth field added in one place would have been a registry entry two routes could not stop.
//
// A Stop has TWO moments it can land in, and each needs its own channel:
//
//   `stopReason`  — the run is RUNNING. Cooperative by necessity: the flow reads it between steps
//                   (`RunFlowOptions.shouldStop`) and then takes the failure path — teardown, adopt,
//                   cleanup. Aborting a REST call mid-write would leave a record the ledger has
//                   recorded and the step has not finished relating, which is precisely the state
//                   cleanup cannot reason about.
//   `queueAbort`  — the run is QUEUED, waiting for its (org, plane) slot. There is no step boundary
//                   yet for `stopReason` to be read at, and nothing has been created, so the ticket is
//                   simply cancelled: `OperationLocks.acquireOrWait` rejects, and the run ends STOPPED
//                   with nothing to clean up.
//
// The stop route sets both. A run that has already started ignores the signal (the lock only reads it
// while the ticket waits); a run still waiting never sees `stopReason`. One button, both moments.

export interface InFlightRun {
  runId: string;
  org: string;
  startedAt: string;
  stopReason: string | null;
  queueAbort: AbortController;
}

/** The one constructor, so no route can register an entry a Stop cannot reach while it is queued. */
export function newInFlightRun(runId: string, org: string, startedAt: string): InFlightRun {
  return { runId, org, startedAt, stopReason: null, queueAbort: new AbortController() };
}

/** Both channels at once — the stop route's whole act. */
export function stopInFlight(run: InFlightRun, reason: string): void {
  run.stopReason = reason;
  run.queueAbort.abort(reason);
}
