import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type EngagementPaths, type OrgProfile, PUBLISHED_MANIFEST, RUN_RESULT_FORMAT_VERSION } from "@rlm/contracts";
import {
  beginRunResult,
  readableReport,
  readRunResult,
  readRunResultAt,
  readSweepResult,
  resultHasHtml,
} from "./run-result-store";
import { writeBulkSweepReport, type BulkProductOutcome } from "./bulk";
import { writeFlowReport } from "./flow-report";
import type { FlowOutcome } from "./flow";

// ══════════════════════════════════════════════════════════
// ── The run-result store: one writer, one reader, six states ──
// ══════════════════════════════════════════════════════════
//
// Every test here fails on the code before the store: there was no manifest, so "unfinished" did not exist
// as a state, and the one reader answered `null` for both a missing file and a torn one.

const RUN = "20261014-120000-aaaaaa";
const paths = (): EngagementPaths => engagementPaths(mkdtempSync(join(tmpdir(), "rlm-store-")));

/** A result in each state the reader distinguishes. */
function planted(p: EngagementPaths, how: "published" | "legacy" | "unpublished" | "torn" | "future" | "missing-html") {
  const dir = p.reportDir(RUN);
  mkdirSync(dir, { recursive: true });
  if (how === "legacy") return writeFileSync(join(dir, "report.json"), JSON.stringify({ method: "API", status: "completed" }));
  if (how === "torn") return writeFileSync(join(dir, "report.json"), '{ "method": "AP');
  if (how === "future") return writeFileSync(join(dir, "report.json"), JSON.stringify({ formatVersion: RUN_RESULT_FORMAT_VERSION + 1 }));
  const out = beginRunResult(dir);
  out.record({ method: "API", status: "completed" });
  out.html("<html></html>");
  if (how === "unpublished") return;
  out.publish({ kind: "flow", runId: RUN });
  if (how === "missing-html") rmSync(join(dir, "report.html"));
}

test("store — a published result is `ok`, carries its format version, and names its files", () => {
  const p = paths();
  planted(p, "published");
  const r = readRunResult(p, RUN);
  assert.equal(r.state, "ok");
  if (r.state !== "ok") return;
  assert.equal(r.value["formatVersion"], RUN_RESULT_FORMAT_VERSION, "report.json records the format it was written in");
  assert.deepEqual(r.files, ["report.html", "report.json"]);
  assert.equal(r.manifest.kind, "flow");
  assert.equal(resultHasHtml(r), true);
});

test("store — each non-published state has its own name; none of them reads as a result", () => {
  const cases = [
    ["legacy", "legacy"],
    ["unpublished", "incomplete"],
    ["torn", "corrupt"],
    ["future", "unsupported-version"],
    ["missing-html", "incomplete"],
  ] as const;
  for (const [how, state] of cases) {
    const p = paths();
    planted(p, how);
    const r = readRunResult(p, RUN);
    assert.equal(r.state, state, `${how} → ${state}`);
    // Only legacy is readable: its report.json parsed, so its own fields are the run's record.
    assert.equal(readableReport(r) !== undefined, how === "legacy", `${how}: readable only when legacy`);
  }
  // And nothing at all is `absent`, never `corrupt`.
  assert.equal(readRunResult(paths(), RUN).state, "absent");
});

test("store — a rewrite WITHDRAWS the old manifest first, so the old one never vouches for new files", () => {
  const p = paths();
  planted(p, "published");
  const dir = p.reportDir(RUN);
  const out = beginRunResult(dir);
  assert.equal(existsSync(join(dir, PUBLISHED_MANIFEST)), false, "withdrawn the moment a rewrite begins");
  out.record({ method: "API", status: "failed" });
  assert.equal(readRunResult(p, RUN).state, "incomplete", "mid-rewrite, a reader sees an unfinished result");
  out.publish({ kind: "flow", runId: RUN });
  assert.equal(readRunResult(p, RUN).state, "ok");
});

test("store — the dashboard's sidecars are never part of a result, and publish refuses a result with no record", () => {
  const p = paths();
  const dir = p.reportDir(RUN);
  const out = beginRunResult(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "shot-1.png"), "png"); // evidence a UI run writes while it runs
  writeFileSync(join(dir, "meta.json"), "{}"); // an operator's annotation
  assert.throws(() => out.publish({ kind: "flow", runId: RUN }), /no report\.json/);
  out.record({ method: "UI" });
  const m = out.publish({ kind: "flow", runId: RUN });
  assert.deepEqual(m.files, ["report.json", "shot-1.png"], "evidence in, annotation out");
  // An annotation edited AFTER publication does not make the result read as changed or incomplete.
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ starred: true }));
  assert.equal(readRunResult(p, RUN).state, "ok");
});

test("store — readSweepResult names a run that is not a sweep, instead of letting each caller test `kind`", () => {
  const p = paths();
  planted(p, "published");
  assert.deepEqual(readSweepResult(p, RUN), { state: "not-a-sweep", kind: "flow" });
});

// ── The writers ──

const outcome: FlowOutcome = {
  ran: ["1"],
  skipped: {},
  checks: [{ step: "1", what: "the thing", status: "PASS" }],
  timings: [{ step: "1", name: "Step one", startedAt: 0, durationMs: 1 }],
  produced: {},
} as unknown as FlowOutcome;

test("writeFlowReport — publishes: a flow report is `ok`, and a render that throws still publishes the record", () => {
  const p = paths();
  const base = { runId: RUN, reportDir: p.reportDir(RUN), outcome, method: "API" as const, org: "demo", startedAt: 0, durationMs: 1 };
  writeFlowReport(base, () => "<html></html>");
  const r = readRunResult(p, RUN);
  assert.equal(r.state, "ok");
  assert.equal(resultHasHtml(r), true);

  const q = paths();
  assert.throws(() => writeFlowReport({ ...base, reportDir: q.reportDir(RUN) }, () => {
    throw new Error("renderer bug");
  }), /renderer bug/);
  const after = readRunResult(q, RUN);
  assert.equal(after.state, "ok", "the machine-readable record survives a rendering bug, published");
  assert.equal(resultHasHtml(after), false, "and the manifest does not claim a page that was never written");
});

function sweep(p: EngagementPaths, outcomes: BulkProductOutcome[]) {
  const log: string[] = [];
  writeBulkSweepReport({
    runId: "20261014-130000-sweep1",
    paths: p,
    profile: { org: "demo" } as unknown as OrgProfile,
    method: "UI",
    now: new Date(0),
    renderBulkHtml: (() => "<html></html>") as never,
    outcomes,
    currency: "",
    pricebook: "",
    release: "",
    because: "a test",
    fullWidth: false,
    log: (l) => log.push(l),
  });
  return log;
}

test("writeBulkSweepReport — publishes as `bulk-sweep`, even with a product that never got a runId", () => {
  // Measured on the code before: `reportDir("")` throws (a run id is checked by the path builder), so ONE
  // runId-less outcome — the shape UI Bulk sends for a run that died before `done` — took the whole sweep
  // report down: `⚠ sweep report not written`. The old test passed only because it faked `reportDir`.
  const p = paths();
  const log = sweep(p, [{ code: "B", runId: "", verdict: "CRASHED", failures: [] }]);
  assert.equal(log.filter((l) => l.includes("⚠")).length, 0, log.join("\n"));
  const r = readRunResult(p, "20261014-130000-sweep1");
  assert.equal(r.state, "ok");
  if (r.state === "ok") assert.equal(r.manifest.kind, "bulk-sweep");
});

test("readRunResultAt — reads a directory outside reports/ (the Recycle Bin) by the same rules", () => {
  const p = paths();
  planted(p, "published");
  const bin = join(p.trashRoot(), RUN);
  mkdirSync(p.trashRoot(), { recursive: true });
  renameSync(p.reportDir(RUN), bin);
  writeFileSync(join(bin, "trash-meta.json"), JSON.stringify({ deletedAt: "2026-10-14T00:00:00Z" }));
  assert.equal(readRunResultAt(bin).state, "ok", "a trashed result is still the result it was");
  assert.ok(readFileSync(join(bin, PUBLISHED_MANIFEST), "utf-8").includes('"report.json"'));
});

// The counter's recovery reads the reports through THIS store — the bin included, because its runs were handed
// numbers too. A broken counter then resumes after every number already used.
test("highestTestRunNumber — the highest TR any report records, the Recycle Bin included; 0 when none does", async () => {
  const { engagementPaths } = await import("@rlm/contracts");
  const { mkdtempSync: mk, mkdirSync: md, writeFileSync: wf } = await import("node:fs");
  const { tmpdir: td } = await import("node:os");
  const { join: j } = await import("node:path");
  const { highestTestRunNumber } = await import("./run-result-store");
  const p = engagementPaths(mk(j(td(), "rlm-tr-")));
  assert.equal(highestTestRunNumber(p), 0);
  for (const [dir, tr] of [[j(p.root, "reports", "20261019-090000-aaaaaa"), "TR0007"], [j(p.root, "reports", ".trash", "20261019-100000-bbbbbb"), "TR0015"], [j(p.root, "reports", "20261019-110000-cccccc"), "not-a-number"]] as const) {
    md(dir, { recursive: true });
    wf(j(dir, "report.json"), JSON.stringify({ testRunNumber: tr }));
  }
  assert.equal(highestTestRunNumber(p), 15);
});
