// ══════════════════════════════════════════════════════════
// ── POST /api/ui/run — the UI flow, from the browser ───────
// ══════════════════════════════════════════════════════════
//
// The harvested form has posted here since day one and the route answered 501 by name, for a reason
// that was true when it was written: `rlm-ui-test` was empty and per-worker frontdoor sessions needed
// the authorization-code grant. **Both halves of that expired.** The driver exists, and one browser
// on one CLI session drives steps 1-11 green on this org — measured repeatedly, 84 checks.
//
// So this is the same decision `/api/core/bulk` already carries, applied again: the browser may start
// a write run, because the invariants that made a refusal necessary are now MECHANISM rather than
// absence — the two-check write gate, the ledger before the next call, cleanup on by default, the
// per-org plane lock (ui for this door), and a STOPPABLE run. `--slow` is the one CLI affordance deliberately NOT
// taken: it changes nothing a run asserts and only holds a shared resource longer. `watch` IS taken —
// see the call site; the form promises a visible browser and this server serves the operator in front
// of it.
//
// ── Sequential, and the reason is measured rather than cautious ──
//
// `PlaneCaps.ui` is 1 per org: the ECA cannot mint a frontdoor (`403 Invalid_Scope`), so every worker
// would share ONE cached session file — the shape in which the source project measured a ~12.5%
// per-worker eviction rate. A second concurrent request therefore QUEUES on the lock rather than
// racing, and the strip shows both. Widening that needs the grant, not a bigger number here.
//
// And the slot is taken before the browser opens — by `executeRun` (rlm-run), the lifecycle both UI doors
// share — not inside `runQuoteFlow`, where the API door takes it. Measured defect: the run took the `data` plane, after the session was already open,
// so the `ui: 1` cap had no acquirer and two UI runs on one org drove one session together. The
// browser IS the scarce resource, so a run that opened one while waiting for its turn would already be
// the second driver. Order: ticket → (wait, holding nothing) → slot → browser → run → browser closed →
// slot released. The lease is handed to `runQuoteFlow`, which then asks the registry for nothing.
//
// ── One thing this route owns that the CLI does not: the session's lifetime ──
//
// The CLI opens a session per invocation and exits. A server lives for days, and a token does not: so the
// session is built on EVERY request from the same auth strategy the API path uses — no login, the CLI
// holds the token — and PROVEN by the driver landing on Lightning before the run starts. A dead token is
// re-issued once (`openAuthenticatedSession`) and fails named, in the first frames, rather than a minute
// in as a step failure. Nothing is written to disk; DATA-LAYOUT §3.6 is retired and says why.

import type { EngagementPaths, EngagementPorts, OrgProfile } from "@rlm/contracts";
import { stampId } from "@rlm/contracts";
import { logger, runPersona, type OperationLocks } from "@rlm/infra";
import { compareOptionsFrom, executeRun, normalizeRunCommand, type FlowScenario } from "@rlm/run";
import { defaultNamingPolicy } from "@rlm/runtime";
import { renderReportHtml } from "@rlm/report";
import { lightningSessionOpener } from "@rlm/ui-test";
import { newInFlightRun, type InFlightRun } from "./in-flight";
import { announceRunAs, runErrorMessage, type OpenRunAs } from "./run-as";

/** What a UI run needs from the server, passed in rather than reached for. */
export interface UiRunContext {
  profile: OrgProfile;
  paths: EngagementPaths;
  /**
   * Opens the persona the request names — the connection AND the strategy it was built on, proven by the
   * org, plus the cleanup identity. One identity for the API path and the cookie.
   */
  openRunAs: OpenRunAs;
  locks: OperationLocks;
  ports?: EngagementPorts;
  scenarios?: readonly FlowScenario[];
  /** The SAME map `/api/core/run` and the sweep use — what makes stop and the restart 409 work here. */
  inFlight: Map<string, InFlightRun>;
  buildSha: string | null;
  /** SSE frame sender, already headered by the caller. */
  send: (event: object) => void;
  now: Date;
  runShort: string;
}


/**
 * Run the UI flow, streaming every line the CLI would print.
 *
 * Never throws for the run's sake: a refusal and a failure both arrive as frames, because a thrown
 * error after the headers are sent cannot become an HTTP status — the browser would see a truncated
 * stream and no reason. The caller ends the response.
 */
export async function postUiRun(
  ctx: UiRunContext,
  body: unknown,
  orgConfigPath: string,
): Promise<void> {
  const { send, paths, profile } = ctx;
  // Normalized FIRST, by the same normalizer the API door and the `e2e:ui` CLI use — see `normalizeRunCommand`.
  // A refused request is one error frame and never a registered run.
  const normalized = normalizeRunCommand(body, "UI");
  if (!normalized.ok) {
    send({ type: "error", message: `${normalized.errors.join("; ")} — nothing was created.` });
    return;
  }
  const command = normalized.command;
  const runId = stampId(ctx.now, ctx.runShort);

  // The runId goes out FIRST, before any work: the browser needs it to be able to stop the run, and a
  // run that cannot be stopped is the thing the old refusal was actually protecting against.
  send({ type: "started", runId, method: "UI" });
  const entry = newInFlightRun(runId, profile.org, ctx.now.toISOString());
  ctx.inFlight.set(runId, entry);

  try {
    // Scenario → identity → the ui slot → the browser → the run → browser closed → slot released: the ONE
    // lifecycle (`executeRun`), the same the `e2e:ui` CLI runs. This route keeps what is its own — the
    // registry entry Stop reads, and the frames.
    const execution = await executeRun({
      command,
      profile,
      paths,
      scenarios: ctx.scenarios ?? [],
      runId,
      now: ctx.now,
      runShort: ctx.runShort,
      open: (persona) => ctx.openRunAs(persona, profile),
      locks: ctx.locks,
      // `watch` is honoured (the form promises a visible browser); the pace knob stays CLI-only — it changes
      // nothing a run asserts and only holds a shared slot longer.
      openBrowser: lightningSessionOpener(),
      stop: { reason: () => entry.stopReason, signal: entry.queueAbort.signal },
      events: {
        // `message`, NOT `line` — the key every harvested form reads.
        log: (message) => send({ type: "log", message }),
        queued: (position) => send({ type: "queued", runId, position }),
        // The SAME structured step events the API door sends, so both progress views are one component.
        step: (event) => send({ type: "step", ...event }),
        identity: (opened) => announceRunAs(send, opened),
      },
      naming: ctx.ports?.naming ?? defaultNamingPolicy,
      compare: compareOptionsFrom(ctx.ports).options,
      ...(ctx.ports ? { ports: ctx.ports } : {}),
      persona: (opened) => runPersona(opened, ctx.ports?.personas),
      auth: "SF CLI token as a session cookie",
      // File only — the browser's Run log pane is already fed by `log` above.
      logger: logger("ui-run"),
      renderHtml: renderReportHtml,
      buildSha: ctx.buildSha,
    });

    if (execution.outcome === "refused") {
      send({ type: "error", message: `${execution.message} Nothing was created.` });
      return;
    }
    if (execution.outcome === "stopped-queued") {
      send({ type: "log", message: `■ stopped while queued — ${execution.reason}. Nothing was created.` });
      send({
        type: "done",
        ok: false,
        verdict: "STOPPED",
        runId,
        quoteId: "",
        quoteName: "",
        instanceUrl: profile.instanceUrl ?? "",
        stoppedReason: `${execution.reason} — nothing was created`,
        checks: [],
        exitCode: 1,
      });
      return;
    }
    const result = execution.result;
    // `ok` is the field the harvested form's `done` handler reads — kept verbatim rather than
    // renamed, because the form is a frozen contract and the payload is the cheaper side to match.
    send({
      type: "done",
      ok: result.verdict === "PASSED",
      verdict: result.verdict,
      runId,
      quoteId: result.quoteId ?? "",
      quoteName: result.quoteName ?? "",
      instanceUrl: profile.instanceUrl ?? "",
      // Only when a report was WRITTEN: an unconditional link sent the operator to a 404 exactly when the
      // run had gone wrong enough to break the writer.
      ...(result.reportHtml ? { reportUrl: `/reports/${runId}/report.html` } : {}),
      ...(result.reportError ? { reportError: result.reportError } : {}),
      // How cleanup ended — the API door's frame carried it, this one dropped it, so a UI run that left
      // records in the org ended on a screen that said nothing about them.
      ...(result.cleanup ? { cleanup: result.cleanup } : {}),
      ...(result.trailOpen ? { trailOpen: true } : {}),
      ...(result.retained ? { retained: true } : {}),
      checks: result.checks,
      // The same three codes the CLI doors use — 0 passed, 1 failed or refused, 2 did not test what it
      // was asked — so a reader of either does not have to know which executor ran.
      exitCode: result.verdict === "PASSED" ? 0 : result.verdict === "INTERRUPTED" ? 2 : 1,
    });
  } catch (e) {
    send({ type: "error", message: runErrorMessage(e) });
  } finally {
    ctx.inFlight.delete(runId);
    void orgConfigPath;
  }
}
