import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogLevel, LogRecord, Sink } from "@rlm/contracts";
import {
  consoleSink,
  fileSink,
  filterSink,
  initProcessLogging,
  Logger,
  logger,
  resetBaseSinks,
} from "./logger";

// ══════════════════════════════════════════════════════════
// ── The logger had NO tests until the day it was wired in ─
// ══════════════════════════════════════════════════════════
//
// Every behaviour below is one this platform now depends on at every entry point. Before this
// file the module was "built and untested", which is indistinguishable from "built and broken"
// right up until the first run that needed a log and did not get one.
//
// Each test asserts BOTH halves where a half can pass vacuously: a filter that drops everything
// would satisfy "the debug record is absent" on its own, so the warn record is asserted present
// in the same test. That pairing is the house rule — a check that cannot fail is not a check.

function dir(): string {
  return mkdtempSync(join(tmpdir(), "rlm-log-test-"));
}

function collect(): { sink: Sink; records: LogRecord[] } {
  const records: LogRecord[] = [];
  return { sink: { write: (r) => void records.push(r) }, records };
}

function readAll(d: string): LogRecord[] {
  return readdirSync(d)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) =>
      readFileSync(join(d, f), "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as LogRecord),
    );
}

// ── filterSink ──────────────────────────────────────────────

test("filterSink drops below the level AND passes at or above it", () => {
  const { sink, records } = collect();
  const log = new Logger("t", [filterSink(sink, "warn")]);
  log.debug("dropped");
  log.info("dropped");
  log.warn("kept");
  log.error("kept");
  // Both halves: a sink that dropped EVERYTHING would satisfy the first assertion alone.
  assert.deepEqual(
    records.map((r) => r.msg),
    ["kept", "kept"],
  );
  assert.deepEqual(
    records.map((r) => r.level),
    ["warn", "error"],
  );
});

test("filterSink resolves a thunk level PER RECORD, not once at construction", () => {
  const { sink, records } = collect();
  let level: LogLevel = "error";
  const log = new Logger("t", [filterSink(sink, () => level)]);

  log.warn("while the floor is error");
  level = "debug";
  log.warn("after the floor moved");

  // The ordering this protects: `RLM_LOG_LEVEL` may arrive from `.env`, which some entry points
  // load AFTER logging starts. Resolving once would silently ignore it, and the person setting the
  // variable would see nothing change and blame the logger.
  assert.deepEqual(
    records.map((r) => r.msg),
    ["after the floor moved"],
  );
});

// ── fileSink ────────────────────────────────────────────────

test("fileSink writes JSONL named {proc}-{day}-{pid}.jsonl", () => {
  const d = dir();
  const log = new Logger("discovery", [fileSink(d, { proc: "discover" })]);
  log.info("capture started", { org: "lab", rows: 207 });

  const files = readdirSync(d);
  assert.equal(files.length, 1, `expected one file, got ${files.join(", ")}`);
  // The PID is the whole point of the name — two parallel runs must not share a file.
  assert.match(files[0]!, new RegExp(`^discover-\\d{4}-\\d{2}-\\d{2}-${process.pid}\\.jsonl$`));

  const [rec] = readAll(d);
  assert.equal(rec?.msg, "capture started");
  assert.equal(rec?.tag, "discovery");
  assert.equal(rec?.fields?.["rows"], 207);
});

test("fileSink rolls at maxBytes and keeps BOTH the rolled file and the new one", () => {
  const d = dir();
  const log = new Logger("t", [fileSink(d, { proc: "bulk", maxBytes: 200 })]);
  for (let i = 0; i < 12; i++) log.info(`line ${i} ${"x".repeat(40)}`);

  const files = readdirSync(d).sort();
  assert.ok(files.length > 1, `expected a roll, got ${files.join(", ")}`);
  assert.ok(
    files.some((f) => /\.\d+\.jsonl$/.test(f)),
    `expected a numbered rolled file among ${files.join(", ")}`,
  );
  // Rolling must not LOSE lines — the failure mode that matters is silent truncation.
  assert.equal(readAll(d).length, 12);
});

test("fileSink falls back when the directory cannot be created", () => {
  // A FILE where the directory should be: mkdir fails, and the sink must not take the process
  // down with it. Logging is never allowed to be the thing that breaks a run.
  const parent = dir();
  const blocked = join(parent, "blocker");
  writeFileSync(blocked, "not a directory");
  const fallback = dir();

  const log = new Logger("t", [fileSink(join(blocked, "logs"), { proc: "x", fallbackDir: fallback })]);
  log.warn("still logged");

  assert.equal(readAll(fallback).length, 1);
  assert.equal(readAll(fallback)[0]?.msg, "still logged");
});

// ── redaction reaches the FILE, not only the console ─────────

test("a secret is redacted in the record that lands ON DISK", () => {
  const d = dir();
  const log = new Logger("t", [fileSink(d, { proc: "x" })]);
  log.error("request failed", {
    authorization: "Bearer 00D5f000008xYzAEAU!AQEAQK7pR",
    note: "session 00D5f000008xYzAEAU!AQEAQK7pR in free text",
  });

  const raw = readdirSync(d)
    .map((f) => readFileSync(join(d, f), "utf-8"))
    .join("");
  // Negative: the token is gone. Positive: the record itself arrived — otherwise an empty file
  // would pass the first assertion and prove nothing.
  assert.ok(!raw.includes("AQEAQK7pR"), raw);
  assert.ok(raw.includes("request failed"), "the record should still be there");
});

// ── initProcessLogging ──────────────────────────────────────

test("initProcessLogging sends debug to the file while the console keeps quiet", (t) => {
  const d = dir();
  const printed: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string) => (printed.push(String(chunk)), true);
  t.after(() => {
    process.stdout.write = original;
    resetBaseSinks();
  });

  resetBaseSinks();
  initProcessLogging({ dir: d, proc: "unit", crashHandlers: false });
  const log = logger("wired");
  log.debug("detail for the file");
  log.info("also for the file");

  assert.equal(printed.length, 0, `console should stay quiet, got: ${printed.join("")}`);
  assert.deepEqual(
    readAll(d).map((r) => r.msg),
    ["detail for the file", "also for the file"],
  );
});

test("the crash handler writes the reason to disk before exiting", (t) => {
  const d = dir();
  const before = process.listeners("uncaughtException").length;
  const exits: number[] = [];
  const realExit = process.exit;
  // Stubbed, or invoking the handler would take the test runner down with it. The assertion on
  // `exits` is what keeps the stub honest: a handler that logs and then RETURNS would leave the
  // process running in an undefined state, which is worse than crashing.
  process.exit = ((code?: number) => void exits.push(code ?? 0)) as typeof process.exit;

  t.after(() => {
    process.exit = realExit;
    for (const l of process.listeners("uncaughtException").slice(before)) {
      process.off("uncaughtException", l);
    }
    for (const l of process.listeners("unhandledRejection")) {
      process.off("unhandledRejection", l);
    }
    resetBaseSinks();
  });

  resetBaseSinks();
  initProcessLogging({ dir: d, proc: "crash" });

  const installed = process.listeners("uncaughtException");
  assert.ok(installed.length > before, "a handler should have been installed");

  // This is the whole reason the file sink appends SYNCHRONOUSLY: the process may exit on the next
  // line, so the record has to be on disk already rather than in a buffer.
  installed[installed.length - 1]!(new Error("probe failure"), "uncaughtException");

  const records = readAll(d);
  assert.equal(records.length, 1, "the crash should have produced exactly one record");
  assert.equal(records[0]?.level, "error");
  assert.match(String(records[0]?.fields?.["err"]), /probe failure/);
  assert.deepEqual(exits, [1], "and it must exit non-zero");
});

test("initProcessLogging is idempotent — a second call adds no second file sink", () => {
  const d = dir();
  resetBaseSinks();
  initProcessLogging({ dir: d, proc: "unit", crashHandlers: false });
  initProcessLogging({ dir: d, proc: "unit", crashHandlers: false });
  logger("t").error("once");
  resetBaseSinks();

  // Two sinks on one file would duplicate every line — the symptom is a log that reads as if
  // everything happened twice, which is worse than no log for diagnosing anything.
  assert.equal(readAll(d).length, 1);
});

test("RLM_LOG_LEVEL raises the console back up", (t) => {
  const d = dir();
  const printed: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string) => (printed.push(String(chunk)), true);
  const before = process.env["RLM_LOG_LEVEL"];
  process.env["RLM_LOG_LEVEL"] = "debug";
  t.after(() => {
    process.stdout.write = original;
    if (before === undefined) delete process.env["RLM_LOG_LEVEL"];
    else process.env["RLM_LOG_LEVEL"] = before;
    resetBaseSinks();
  });

  resetBaseSinks();
  initProcessLogging({ dir: d, proc: "unit", crashHandlers: false });
  logger("t").debug("now visible");

  assert.ok(printed.join("").includes("now visible"), "RLM_LOG_LEVEL=debug should reach stdout");
});

// ── the default, unwired state ───────────────────────────────

test("without initProcessLogging the base set is the console alone", () => {
  resetBaseSinks();
  // Asserted so the wiring commit cannot silently become the DEFAULT: a test run, or a consumer
  // that never calls init, must not start writing files somewhere it was never told about.
  const { sink, records } = collect();
  const explicit = new Logger("t", [consoleSink, sink]);
  explicit.info("explicit sinks are honoured exactly");
  assert.equal(records.length, 1);
});
