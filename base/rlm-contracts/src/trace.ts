// ══════════════════════════════════════════════════════════
// ── Trace contract — types only, zero runtime ─────────────
// ══════════════════════════════════════════════════════════
//
// The second write stream (DATA-LAYOUT §3, ARCHITECTURE — cross-cutting). The LOG says what the
// tool believed; the TRACE says what actually went over the wire. They are separate stores rather
// than one filtered store, and the test that decided it is worth restating because it is the same
// test that rejected splitting the log by org:
//
//   Split a stream only when the halves differ in MORE THAN ONE independent dimension.
//
// Trace differs in four. **Lifetime** — it must die with the report it belongs to, so it lives
// under `reports/{runId}/trace/` and is removed with everything else for that run. **Volume** —
// megabytes against the log's kilobytes; one catalog read outweighs a day of log. **Consumer** —
// a parser, not a person. **Sensitivity** — bodies and headers carry live credentials.
//
// The log, by contrast, differs from itself along exactly one axis — "which org is this about" —
// which is a FIELD, not a file.
//
// ── The word `trace` means two different things in this repository ──
//
// `contracts/ports/browser.ts` says a trace or HAR is a leak path "which is why trace stays off".
// That is **Playwright's own tracing** — the .zip of DOM snapshots, sibling to `recordHar`. That
// decision stands and nothing here changes it: both are written at CONTEXT CLOSE, so a run killed
// mid-way leaves nothing, and neither can be redacted in flight.
//
// This is a different mechanism that happens to share the word: our own capture, redacted at the
// moment of capture and appended immediately. Never enable Playwright `tracing` or `recordHar`.

/**
 * One request/response pair, as the writer will persist it.
 *
 * `runId` is NOT a field: the file already lives in that run's directory, and a value repeated on
 * every line of a file that is defined by it is a value that can disagree with its own location.
 */
export interface TraceRecord {
  /** ISO 8601 with ms, stamped by the caller — never by the writer, so ordering survives a merge. */
  ts: string;
  /**
   * Which door produced it. Present on every record because a run can use both, and "the trace is
   * empty" then has two very different meanings — nothing happened, or this door is not covered.
   */
  source: "api" | "ui";
  /** The flow step this happened during, when one was in progress. See `TraceSink.setStep`. */
  step?: string;
  method: string;
  /** Path or absolute URL. Redacted like everything else — a frontdoor URL carries a session id. */
  url: string;
  status?: number;
  durationMs?: number;
  requestHeaders?: Record<string, unknown>;
  responseHeaders?: Record<string, unknown>;
  requestBody?: unknown;
  responseBody?: unknown;
  /**
   * Which parts were cut to fit the size cap, named explicitly.
   *
   * A silently shortened body reads as a complete one, and the reader draws a conclusion from an
   * absence the tool created. Same rule the capture follows for a truncated scope.
   */
  truncated?: { request?: boolean; response?: boolean };
}

/**
 * Where a trace record goes. Implemented in `rlm-infra/trace`, consumed by whoever makes requests.
 *
 * ── Why the port takes a SINK and never a directory ──
 *
 * `traceDir(runId)` already lives in `paths.ts`, and that is the only place the layout may be
 * known. Handing a driver a path would put the relationship "trace sits under the report dir" in
 * a second place, one edit away from the two disagreeing — the failure `paths.ts` exists to
 * prevent. A driver that receives a sink cannot even ask where the files go, which is the same
 * reason `BrowserDriver` never hands out a Playwright `Page`.
 *
 * ── Why `setStep` mutates, when nothing else here does ──
 *
 * Only the runner knows where a step begins — it already brackets every step for timing, and for
 * the log's own step records. The driver making the request does not, and threading the step
 * through the browser port would put the flow's vocabulary into a port that deliberately knows
 * nothing about flows.
 *
 * Mutation is safe here for one specific reason, and it stops being safe if that reason changes:
 * **one instance per run**. The sink is created with the run's own `traceDir(runId)`, so parallel
 * runs — a bulk sweep, or two orgs at once — hold different instances and cannot see each other's
 * step. A process-wide singleton would make this exactly the ambient-state bug it looks like.
 */
export interface TraceSink {
  write(rec: TraceRecord): void;
  /** Called by the runner as it enters and leaves a step. `null` clears it. */
  setStep(step: string | null): void;
}
