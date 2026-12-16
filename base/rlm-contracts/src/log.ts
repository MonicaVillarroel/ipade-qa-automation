// ══════════════════════════════════════════════════════════
// ── Logging contract — types only, zero runtime ──────────
// ══════════════════════════════════════════════════════════
//
// These live in contracts, not in rlm-infra, so any module can accept or produce a Sink
// without taking a dependency on the infrastructure that implements one. rlm-report is a
// tier-0 leaf; it could not accept a Sink at all if the type lived upstream of it.

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  /** ISO 8601 with ms — "2026-07-28T16:00:00.123Z" */
  ts: string;
  level: LogLevel;
  tag: string;
  msg: string;
  /** Correlation context — runId, captureId, org, quoteId, … */
  fields?: Record<string, unknown>;
}

export interface Sink {
  write(rec: LogRecord): void;
}

/**
 * Minimal job contract — deliberately NOT an import of any Job class, so the logger stays
 * decoupled and a test can pass a plain object. Anything exposing `emit` works.
 */
export interface JobLike {
  emit(event: string, data: unknown): void;
}

export interface Log {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** Sub-tag: `parent:child`, so dynamic context nests instead of replacing. */
  child(tag: string): Log;
  /** Bind correlation fields once; merged into every subsequent record. */
  withFields(fields: Record<string, unknown>): Log;
  /** Add a live sink bound to a job, keeping the base sinks. */
  forJob(job: JobLike): Log;
}
