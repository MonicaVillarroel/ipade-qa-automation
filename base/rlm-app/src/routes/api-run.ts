// ══════════════════════════════════════════════════════════
// ── POST /api/core/run — the quote flow through the API door, from the browser ──
// ══════════════════════════════════════════════════════════
//
// The SAME function the CLI calls (`rlm-run/quote-run`). That is the whole point of the extraction: a
// second implementation of this procedure would drift, and every trap it survived is encoded in its
// order. This route used to be refused on the argument that a flow run writes to a client org and so
// should stay a deliberate CLI act. The owner overruled it (2026-07-29); what the argument bought is
// kept as mechanism rather than as absence: the two-check write gate is unchanged, cleanup is on by
// default, every created id is in the ledger before the next call, the run holds the org's data-plane
// slot so a stray second click queues instead of interleaving, and the run is STOPPABLE — which the CLI
// only had through Ctrl-C. The refusal was protecting against an unstoppable, untracked write; none of
// that is what shipped.
//
// Streams SSE frames; everything it needs is PASSED IN, including the same `inFlight` map the UI run
// and the sweep use — that is what makes Stop and the restart 409 work here without either knowing
// which kind of run it is. The twin of `routes/ui-run.ts`, field for field.

import type { EngagementPaths, EngagementPorts, OrgProfile } from "@rlm/contracts";
import { stampId } from "@rlm/contracts";
import { logger, runPersona, type OperationLocks } from "@rlm/infra";
import { compareOptionsFrom, executeRun, normalizeRunCommand, ScenarioSpliceError, type FlowScenario } from "@rlm/run";
import { defaultNamingPolicy } from "@rlm/runtime";
import { renderReportHtml } from "@rlm/report";
import { newInFlightRun, type InFlightRun } from "./in-flight";
import { announceRunAs, runErrorMessage, type OpenRunAs } from "./run-as";

/** What an API run needs from the server, passed in rather than reached for — the same shape as a UI run's. */
export interface ApiRunContext {
  profile: OrgProfile;
  paths: EngagementPaths;
  openRunAs: OpenRunAs;
  locks: OperationLocks;
  ports?: EngagementPorts;
  scenarios?: readonly FlowScenario[];
  /** The SAME map `/api/ui/run` and the sweep use — what makes stop and the restart 409 work here. */
  inFlight: Map<string, InFlightRun>;
  buildSha: string | null;
  /**
   * The run-log line to print when this process runs code older than what is on disk, or null. Asked
   * BEFORE anything is created: a stale server produces a report that is internally consistent and
   * describes code nobody has any more.
   */
  staleWarning: () => string | null;
  /** SSE frame sender, already headered by the caller. */
  send: (event: object) => void;
  now: Date;
  runShort: string;
}

/** What the API form sends — the single-run form's fields, read off `app-tests.js`. */
/**
 * `body` is whatever arrived — the canonical run request (`normalizeRunCommand` in `rlm-run` documents it).
 * It is normalized FIRST: a refused request is answered with one error frame and never registered, so it
 * never shows up as a run that started — and the CLI's `e2e:quote` reads its flags through the same
 * normalizer, so the two doors cannot mean different things by one field.
 */
export async function postApiRun(ctx: ApiRunContext, body: unknown): Promise<void> {
  const { send, paths, profile, now, runShort } = ctx;
  const normalized = normalizeRunCommand(body, "API");
  if (!normalized.ok) {
    send({ type: "error", message: `${normalized.errors.join("; ")} — nothing was started.` });
    return;
  }
  const command = normalized.command;
  const runId = stampId(now, runShort);
  const entry: InFlightRun = newInFlightRun(runId, profile.org, now.toISOString());
  ctx.inFlight.set(runId, entry);
  // The runId goes out FIRST, before any work: the browser needs it to be able to stop the run,
  // and a run that cannot be stopped until it has already started is a stop button that lies.
  send({ type: "start", runId, org: profile.org });

  try {
    const staleWarning = ctx.staleWarning();
    if (staleWarning) send({ type: "log", message: staleWarning });

    // Scenario → identity → the run (which takes the org's data slot itself): the ONE lifecycle
    // (`executeRun`), the same the `e2e:quote` CLI runs. A named scenario that does not exist is refused,
    // never substituted.
    const execution = await executeRun({
      command,
      profile,
      paths,
      scenarios: ctx.scenarios ?? [],
      runId,
      now,
      runShort,
      open: (persona) => ctx.openRunAs(persona, profile),
      locks: ctx.locks,
      // The other moment a Stop can land — while the run still waits for the org's data slot.
      stop: { reason: () => entry.stopReason, signal: entry.queueAbort.signal },
      events: {
        log: (message) => send({ type: "log", message }),
        // "Queued · #N" in the form, from the same registry position the strip shows.
        queued: (position) => send({ type: "queued", runId, position }),
        // Step boundaries, STRUCTURED — what the browser's progress list is built from.
        step: (event) => send({ type: "step", ...event }),
        identity: (opened) => announceRunAs(send, opened),
      },
      naming: ctx.ports?.naming ?? defaultNamingPolicy,
      compare: compareOptionsFrom(ctx.ports).options,
      ...(ctx.ports ? { ports: ctx.ports } : {}),
      persona: (opened) => runPersona(opened, ctx.ports?.personas),
      // File only — NOT `.forJob(...)`. The browser's Run log pane is already fed by `log` above.
      logger: logger("api-run"),
      renderHtml: renderReportHtml,
      buildSha: ctx.buildSha,
    });
    if (execution.outcome !== "ran") {
      send({ type: "error", message: execution.outcome === "refused" ? execution.message : `stopped while queued — ${execution.reason}` });
      return;
    }
    const result = execution.result;

    send({
      type: "done",
      result: {
        verdict: result.verdict,
        runId: result.runId,
        ran: result.ran,
        skipped: result.skipped,
        counts: result.reportCounts,
        checks: result.checks,
        ...(result.quoteId ? { quoteId: result.quoteId } : {}),
        ...(result.quoteName ? { quoteName: result.quoteName } : {}),
        ...(result.refusal ? { refusal: result.refusal } : {}),
        ...(result.stoppedReason ? { stoppedReason: result.stoppedReason } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.retained ? { retained: result.retained } : {}),
        ...(result.trailOpen ? { trailOpen: result.trailOpen } : {}),
        ...(result.cleanup ? { cleanup: result.cleanup } : {}),
        ...(result.reportError ? { reportError: result.reportError } : {}),
      },
      // Derived from the runId rather than from the absolute path the runner returns: the
      // browser needs a URL, and `/reports/{runId}/report.html` is the route that serves it.
      ...(result.reportHtml ? { reportUrl: `/reports/${result.runId}/report.html` } : {}),
    });
  } catch (e) {
    // `runQuoteFlow` converts a failed flow into a verdict, so reaching here means something
    // outside the flow broke — a bad scenario splice, an auth failure, a malformed body.
    const message =
      e instanceof ScenarioSpliceError ? `scenario error — nothing was created. ${e.message}` : runErrorMessage(e);
    send({ type: "error", message });
  } finally {
    // Removed whatever happened: a registry that kept finished runs would let a later Stop
    // "succeed" against a run that ended minutes ago.
    ctx.inFlight.delete(runId);
  }
}
