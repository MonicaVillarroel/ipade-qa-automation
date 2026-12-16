// ══════════════════════════════════════════════════════════
// ── Structured logger — self-rolled, zero-dep ────────────
// ══════════════════════════════════════════════════════════
//
// Builds a structured LogRecord and fans it out to N swappable sinks: console, a
// job-bound SSE sink, and a rotating JSONL file sink. The file sink is registered on the
// BASE logger once at startup via `initFileLogging(dir)`, so every `logger(tag)` call
// persists automatically with zero call-site changes.
//
// Platform-agnostic on purpose: no Salesforce specifics, Node builtins only. That is what
// makes it a tier-0 leaf.
//
// Harvested from a prior project (see HARVEST #38) and extended with redaction, which the
// original did not have.
//
// Usage:
//   const log = logger("discovery");
//   log.info("catalog read", { org, axes: 18 });
//   log.child("probe").warn("axis empty", { axis: "qualifications" });
//   const runLog = log.withFields({ runId, org });   // bind correlation
//   const jobLog = log.forJob(job);                  // + live SSE sink
//   initProcessLogging({ dir, proc: "discover" });   // once, at each entry point

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "fs";
import { tmpdir } from "node:os";
import { join } from "path";
import type { JobLike, Log, LogLevel, LogRecord, Sink } from "@rlm/contracts";
import { redactFields, redactText } from "./redact";

// ── Field rendering — flat `key=val`, scalars raw, objects JSON ──
function renderFields(fields?: Record<string, unknown>): string {
  if (!fields) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    const val = v === null || typeof v === "object" ? JSON.stringify(v) : String(v);
    parts.push(`${k}=${val}`);
  }
  return parts.length ? " " + parts.join(" ") : "";
}

// ── console sink — `HH:MM:SS LEVEL [tag] msg key=val …` ──
// warn/error → stderr, everything else → stdout.
export const consoleSink: Sink = {
  write(rec) {
    const time = rec.ts.slice(11, 19); // HH:MM:SS from the ISO timestamp
    const line =
      `${time} ${rec.level.toUpperCase().padEnd(5)} [${rec.tag}] ${rec.msg}` +
      renderFields(rec.fields);
    if (rec.level === "warn" || rec.level === "error") process.stderr.write(line + "\n");
    else process.stdout.write(line + "\n");
  },
};

// ── SSE sink — bound to one job, routed through that job's single emit choke-point ──
export function sseSink(job: JobLike): Sink {
  return {
    write(rec) {
      const message = `[${rec.tag}] ${rec.msg}` + renderFields(rec.fields);
      job.emit("log", { level: rec.level, message });
    },
  };
}

// ── file sink — JSONL, sync-append, daily + size rotation ──
// One JSON record per line, machine-readable.
// SYNC append on purpose: an uncaughtException handler logs and the process may exit
// immediately after; an async buffered stream can lose that final line before flush —
// and that line is the one explaining the crash.
export interface FileSinkOptions {
  /**
   * Which process this is — `discover`, `serve`, `bulk`. Becomes the filename prefix, so a
   * directory listing says what produced each file before anything is opened.
   */
  proc: string;
  /** Roll when the current file reaches this size (default 10 MB). */
  maxBytes?: number;
  /** Where to fall back when `dir` cannot be created (default: the OS temp dir). */
  fallbackDir?: string;
}

/**
 * The PID is part of the filename, and it is not decoration.
 *
 * Two runs in parallel — the ordinary case here, one browser on one org and a second CLI on
 * another — would otherwise append to ONE file and both roll it: each does `statSync` then
 * `renameSync`, so the second rename lands on a file the first already moved. Lines vanish with
 * no error anywhere, and on Windows `renameSync` over a handle another process holds throws
 * outright. Naming the file after the writer removes the race as a class rather than guarding it.
 */
function fileName(proc: string, day: string, n?: number): string {
  const suffix = n === undefined ? "" : `.${n}`;
  return `${proc}-${day}-${process.pid}${suffix}.jsonl`;
}

export function fileSink(dir: string, opts: FileSinkOptions): Sink {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  let target: string | null = null;
  // A sink that keeps failing must not keep trying: `Logger.log` swallows sink errors, so a
  // broken sink is silent AND unbounded. Three strikes, one line to stderr, then it stops —
  // "logging is off, and here is why" beats a process that spends its life on failed writes.
  let failures = 0;

  function resolveDir(): string | null {
    if (target !== null) return target;
    for (const candidate of [dir, opts.fallbackDir ?? join(tmpdir(), "rlm-logs")]) {
      try {
        mkdirSync(candidate, { recursive: true });
        target = candidate;
        if (candidate !== dir) {
          process.stderr.write(`rlm: log dir ${dir} unusable — logging to ${candidate}\n`);
        }
        return target;
      } catch {
        /* try the fallback */
      }
    }
    return null;
  }

  return {
    write(rec) {
      if (failures >= 3) return;
      const into = resolveDir();
      if (into === null) {
        failures = 3;
        process.stderr.write(`rlm: no writable log directory (tried ${dir}) — file logging off\n`);
        return;
      }
      const day = rec.ts.slice(0, 10); // "YYYY-MM-DD" — natural daily rotation
      const path = join(into, fileName(opts.proc, day));
      try {
        if (statSync(path).size >= maxBytes) {
          let n = 1;
          while (existsSync(join(into, fileName(opts.proc, day, n)))) n++;
          renameSync(path, join(into, fileName(opts.proc, day, n)));
        }
      } catch {
        /* file does not exist yet — first write of the day */
      }
      try {
        appendFileSync(path, JSON.stringify(rec) + "\n");
        failures = 0;
      } catch (e) {
        if (++failures >= 3) {
          process.stderr.write(`rlm: file logging disabled after 3 failures — ${String(e)}\n`);
        }
      }
    },
  };
}

// ── level filtering — applied IN the sink, never at the call site ──
//
// The console and the file want different verbosity for a reason that is about the READER, not
// about the record: the CLI already prints a curated, numbered progress narrative that a person
// follows live, and the structured log arriving beside it at `info` would bury that narrative.
// The file has no such competition and wants everything.
//
// Filtering here rather than at the call site keeps ONE record — a caller never decides where its
// line is going, which is the property that let a file sink be added at startup without touching
// any of the ~70 places that log.
const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * `minLevel` may be a THUNK, and that is not generality for its own sake.
 *
 * The console level comes from `RLM_LOG_LEVEL`, and entry points do not agree on when `.env` is
 * loaded: `discover` loads it before logging starts, `verify-auth` loads it after, because it wants
 * the crash handlers installed before it touches a file. Resolving the level once at startup would
 * make the level depend on that ordering — and the failure is silent in the worst direction: the
 * person sets `RLM_LOG_LEVEL=debug`, sees no change, and concludes logging is broken rather than
 * late. Reading it per record costs a property lookup and removes the ordering question entirely.
 */
export function filterSink(sink: Sink, minLevel: LogLevel | (() => LogLevel)): Sink {
  const floor = typeof minLevel === "function" ? minLevel : () => minLevel;
  return {
    write(rec) {
      if (RANK[rec.level] >= RANK[floor()]) sink.write(rec);
    },
  };
}

function parseLevel(value: string | undefined, fallback: LogLevel): LogLevel {
  const v = (value ?? "").toLowerCase();
  return v === "debug" || v === "info" || v === "warn" || v === "error" ? v : fallback;
}

// ── Base sink registry ──
// Loggers from the `logger(tag)` factory read this at WRITE time, not at construction, so
// a file sink registered at startup is picked up even by a module-level logger created
// earlier during import. Replaced immutably, so an in-flight fan-out keeps iterating its
// own captured snapshot.
let baseSinks: Sink[] = [consoleSink];

export function registerBaseSink(sink: Sink): void {
  baseSinks = [...baseSinks, sink];
}

/** Test seam: restore the default sink set. */
export function resetBaseSinks(): void {
  baseSinks = [consoleSink];
  processLoggingReady = false;
}

let processLoggingReady = false;

export interface ProcessLoggingOptions {
  /** From `toolLogsDir(repoRoot)` — never a string composed at the call site. */
  dir: string;
  /** Which process this is: `discover`, `serve`, `bulk`, `e2e-quote`. */
  proc: string;
  /** Minimum level the CONSOLE prints. Default `warn`, overridden by `RLM_LOG_LEVEL`. */
  consoleLevel?: LogLevel;
  /** Minimum level the FILE keeps. Default `debug` — the file has no competition for attention. */
  fileLevel?: LogLevel;
  maxBytes?: number;
  /** Install `uncaughtException` / `unhandledRejection` handlers. Default true — see below. */
  crashHandlers?: boolean;
}

/**
 * Turn on file logging AND install the process-level crash handlers. One call, at each entry point.
 *
 * ── Why the name says PROCESS and not FILE ──
 *
 * This function attaches `process.on` handlers. A function that does that silently is a surprise;
 * one that says so in its name is a contract. The predecessor was `initFileLogging`, and it
 * described only half of what belongs here.
 *
 * ── Why the two halves are ONE function and cannot be separated ──
 *
 * The file sink appends SYNCHRONOUSLY, and the comment above says why: a crash handler logs and the
 * process may exit immediately after, so a buffered stream loses the final line — the one that
 * explains the crash. That reasoning only holds if a crash handler EXISTS. It did not: for as long
 * as this module has been in the repository, nothing anywhere called `process.on("uncaughtException")`,
 * so the justification for sync-append described a caller that was never written.
 *
 * Split the two and each half is inert: a handler with no file sink writes its last line to the
 * console of a dying process — for the server, a terminal nobody kept — and a file sink with no
 * handler does not cover the case it was designed around. So they are installed together, and
 * `crashHandlers: false` exists only for a test that must not hijack the runner's own handlers.
 *
 * ── Why the console drops to `warn` ──
 *
 * The CLI already prints a curated, numbered progress narrative, and it is the thing a person reads
 * while a run happens. Sending ~70 structured `info` records into the same stream would bury it.
 * The file keeps everything; the console keeps what interrupts. `RLM_LOG_LEVEL=debug` overrides.
 *
 * Idempotent: safe when one entry point delegates to another.
 */
export function initProcessLogging(opts: ProcessLoggingOptions): void {
  if (processLoggingReady) return;
  processLoggingReady = true;

  const consoleFloor = opts.consoleLevel ?? "warn";
  const consoleLevel = () => parseLevel(process.env["RLM_LOG_LEVEL"], consoleFloor);
  const fileLevel = opts.fileLevel ?? "debug";
  const file = fileSink(opts.dir, {
    proc: opts.proc,
    ...(opts.maxBytes === undefined ? {} : { maxBytes: opts.maxBytes }),
  });

  // Replaced, not appended: the console sink has to be WRAPPED to carry a level, and appending
  // would leave the unfiltered original in place beside it.
  baseSinks = [filterSink(consoleSink, consoleLevel), filterSink(file, fileLevel)];

  if (opts.crashHandlers === false) return;

  const log = logger("process");
  // Exit non-zero after logging. This matches what Node already does for both of these — the
  // change is not the exit, it is that the reason reaches the disk first.
  process.on("uncaughtException", (err: Error) => {
    log.error("uncaught exception — exiting", { proc: opts.proc, err: err?.stack ?? String(err) });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    log.error("unhandled rejection — exiting", {
      proc: opts.proc,
      reason: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
    });
    process.exit(1);
  });
}

// ── Logger ──
// Immutable: child/withFields/forJob return new instances and never mutate the base, so a
// shared module-level logger is safe to derive from concurrently.
export class Logger implements Log {
  constructor(
    private readonly tag: string,
    // undefined → resolve the dynamic `baseSinks` at write time (the factory path).
    // An explicit array, even empty, is the exact base set — the contract tests lock this.
    private readonly explicitSinks?: Sink[],
    private readonly boundFields?: Record<string, unknown>,
    // Always added on top of whichever base applies (e.g. the SSE sink from forJob).
    private readonly extraSinks: Sink[] = [],
  ) {}

  private effectiveSinks(): Sink[] {
    const base = this.explicitSinks ?? baseSinks;
    return this.extraSinks.length ? [...base, ...this.extraSinks] : base;
  }

  private log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    const merged =
      this.boundFields || fields ? { ...this.boundFields, ...fields } : undefined;

    // Redact ONCE, here, before fan-out — never per sink. A sink added later would
    // otherwise have to remember, and the one that forgets is the file sink: the one
    // that persists. See hard rule #9.
    const safeFields = redactFields(merged);
    const rec: LogRecord = {
      ts: new Date().toISOString(),
      level,
      tag: this.tag,
      msg: redactText(msg),
      ...(safeFields && Object.keys(safeFields).length ? { fields: safeFields } : {}),
    };

    for (const sink of this.effectiveSinks()) {
      // A sink must never break the caller — swallow sink-side failures.
      try {
        sink.write(rec);
      } catch {
        /* sink failure is non-fatal to the logging call */
      }
    }
  }

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.log("debug", msg, fields);
  }
  info(msg: string, fields?: Record<string, unknown>): void {
    this.log("info", msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>): void {
    this.log("warn", msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>): void {
    this.log("error", msg, fields);
  }

  /** Sub-tag `parent:child` — dynamic context nests under its module, not replaces it. */
  child(tag: string): Logger {
    return new Logger(`${this.tag}:${tag}`, this.explicitSinks, this.boundFields, this.extraSinks);
  }

  /** Bind correlation fields once (per run, per capture) — merged into every record. */
  withFields(fields: Record<string, unknown>): Logger {
    return new Logger(
      this.tag,
      this.explicitSinks,
      { ...this.boundFields, ...fields },
      this.extraSinks,
    );
  }

  /** Add a live SSE sink for this job. Explicit routing — the caller passes the job. */
  forJob(job: JobLike): Logger {
    return new Logger(this.tag, this.explicitSinks, this.boundFields, [
      ...this.extraSinks,
      sseSink(job),
    ]);
  }
}

/** Tag factory — the common entry point. */
export function logger(tag: string): Logger {
  return new Logger(tag);
}
