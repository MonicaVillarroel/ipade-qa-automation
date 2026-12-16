import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { beginRunResult } from "@rlm/run";
import { listReports, markExamples, readHistoryMeta, unfinishedRuns, updateHistoryMeta } from "./history";

function reportsDirWith(runs: Record<string, unknown | null>): string {
  const dir = mkdtempSync(join(tmpdir(), "rlm-history-"));
  for (const [runId, report] of Object.entries(runs)) {
    mkdirSync(join(dir, runId), { recursive: true });
    // `null` plants an UNREADABLE report — bytes that are not JSON, which is what a crash mid-write leaves.
    writeFileSync(join(dir, runId, "report.json"), report === null ? "{ not json" : JSON.stringify(report));
  }
  return dir;
}

test("listReports — newest first by runId, each kind classified, and `limit` cuts after the sort", () => {
  const dir = reportsDirWith({
    "20260101-000000-aaaaaa": { verdict: "PASS", baseline: "default" },
    "20260102-000000-bbbbbb": { method: "API", scenario: "s", status: "passed" },
    "20260103-000000-cccccc": { kind: "bulk-sweep", method: "API", outcomes: [] },
  });
  const all = listReports(dir);
  assert.deepEqual(
    all.map((r) => [r["runId"], r["kind"]]),
    [
      ["20260103-000000-cccccc", "bulk"],
      ["20260102-000000-bbbbbb", "flow"],
      ["20260101-000000-aaaaaa", "regression"],
    ],
  );
  assert.equal(listReports(dir, 1).length, 1);
  assert.equal(listReports(dir, 1)[0]!["runId"], "20260103-000000-cccccc");
});

test("listReports — a CATALOG comparison's row names its baseline and capture as text, like a priced one's", () => {
  // Measured 2026-10-15: the catalog report keeps the baseline in `reference.label` and the capture as an object,
  // so the History row read "baseline" over "[object Object]".
  const dir = reportsDirWith({
    "20260105-000000-catreg": {
      verdict: "REGRESSION",
      reference: { kind: "baseline", label: 'baseline "etalon-1"' },
      capture: { captureId: "20260105-000000-cap001", capturedAt: "2026-01-05T00:00:00.000Z" },
    },
    "20260105-000001-priced": { verdict: "PASS", baseline: "smoke-candidate" },
  });
  const rows = Object.fromEntries(listReports(dir).map((r) => [r["runId"], r]));
  assert.equal(rows["20260105-000000-catreg"]!["baseline"], 'baseline "etalon-1"');
  assert.equal(rows["20260105-000000-catreg"]!["capture"], "20260105-000000-cap001");
  assert.equal(rows["20260105-000001-priced"]!["baseline"], "smoke-candidate");
});

test("listReports — a sweep's children are folded into its row, found by the sweep's OWN outcomes", () => {
  const dir = reportsDirWith({
    "20260103-000000-cccccc": { kind: "bulk-sweep", outcomes: [{ runId: "20260103-000000-cccccc_p001" }, { runId: "child-named-differently" }] },
    "20260103-000000-cccccc_p001": { method: "API", status: "passed" },
    "child-named-differently": { method: "API", status: "passed" },
  });
  const rows = listReports(dir);
  assert.deepEqual(rows.map((r) => r["runId"]), ["20260103-000000-cccccc"]);
  assert.equal(rows[0]!["products"], 2);
});

test("listReports — orphaned product runs with NO parent report become ONE reconstructed row, counted", () => {
  const dir = reportsDirWith({
    "20260104-000000-dddddd_p001": { method: "API", status: "passed", counts: { failed: 0 } },
    "20260104-000000-dddddd_p002": { method: "API", status: "failed" },
    "20260104-000000-dddddd_p003": null,
  });
  const rows = listReports(dir);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row["runId"], "20260104-000000-dddddd");
  assert.equal(row["kind"], "bulk");
  assert.equal(row["reconstructed"], true);
  assert.deepEqual(row["counts"], { attempted: 3, passed: 1, failed: 2, stopped: 0, interrupted: 0, refused: 0, crashed: 0 });
});

test("listReports — a CORRUPT report is a row that says so, with the reason, never a dropped entry", () => {
  const dir = reportsDirWith({ "20260105-000000-eeeeee": null });
  const rows = listReports(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!["kind"], "corrupt");
  assert.equal(rows[0]!["verdict"], "CORRUPT");
  assert.match(String(rows[0]!["error"]), /report\.json is not valid JSON/, "the reason travels with the row");
});

test("listReports — an UNFINISHED result is its own INCOMPLETE row; its counts are not shown as the run's result", () => {
  const dir = reportsDirWith({});
  const runId = "20260107-000000-aaaaaa";
  const out = beginRunResult(join(dir, runId));
  out.record({ method: "API", status: "completed", counts: { passed: 9, failed: 0, skipped: 0 } });
  // The writer died here — before the HTML, before published.json.
  const [row] = listReports(dir);
  assert.equal(row!["kind"], "incomplete");
  assert.equal(row!["verdict"], "INCOMPLETE");
  assert.equal(row!["counts"], undefined, "nine passes nobody finished writing are not a result");
  assert.equal(row!["method"], "API", "but enough is shown to find it");

  out.html("<html></html>");
  out.publish({ kind: "flow", runId });
  const [done] = listReports(dir);
  assert.equal(done!["kind"], "flow");
  assert.equal(done!["publication"], "published");
  assert.equal(done!["hasHtml"], true, "read from the manifest");
});

test("listReports — a legacy report (written before publication) is listed as the run it is, flagged legacy", () => {
  const dir = reportsDirWith({ "20260108-000000-bbbbbb": { method: "API", status: "completed" } });
  const [row] = listReports(dir);
  assert.equal(row!["kind"], "flow");
  assert.equal(row!["publication"], "legacy");
  assert.equal(row!["hasHtml"], false);
});

test("listReports — a directory without a report.json is not a run; a missing reports/ is an empty list", () => {
  const dir = reportsDirWith({});
  mkdirSync(join(dir, "20260106-000000-ffffff"));
  assert.deepEqual(listReports(dir), []);
  assert.deepEqual(listReports(join(dir, "nope")), []);
});

test("readHistoryMeta — absent, unreadable or mistyped all read as the honest default", () => {
  const dir = reportsDirWith({ "run-1": { method: "API" }, "run-2": { method: "API" } });
  assert.deepEqual(readHistoryMeta(dir, "run-1"), { starred: false, note: "", locked: false });
  writeFileSync(join(dir, "run-2", "meta.json"), JSON.stringify({ starred: "yes", note: 7, locked: 1 }));
  assert.deepEqual(readHistoryMeta(dir, "run-2"), { starred: false, note: "", locked: false });
});

test("updateHistoryMeta — merges over what is there, redacts and caps the note, and the listing reflects it", () => {
  const dir = reportsDirWith({ "run-1": { method: "API", org: "demo" } });
  assert.deepEqual(updateHistoryMeta(dir, "run-1", { note: "first" }, "demo"), { starred: false, note: "first", locked: false });
  assert.deepEqual(updateHistoryMeta(dir, "run-1", { starred: true }, "demo"), { starred: true, note: "first", locked: false });
  // The same pasted frontdoor URL server.test.ts proves over HTTP — `sid=` is a one-click login.
  const pasted = "failed at https://x.my.salesforce.com/secur/frontdoor.jsp?sid=00D5g000001abcd!AQ4AQ.secretbody — see run";
  const redacted = updateHistoryMeta(dir, "run-1", { note: pasted }, "demo") as { note: string };
  assert.ok(redacted.note.includes("[REDACTED]"), redacted.note);
  assert.equal(redacted.note.includes("secretbody"), false, "the session id must not survive into the answer");
  assert.equal(readFileSync(join(dir, "run-1", "meta.json"), "utf-8").includes("secretbody"), false, "…nor onto disk");
  const long = updateHistoryMeta(dir, "run-1", { note: "x".repeat(3000) }, "demo") as { note: string };
  assert.equal(long.note.length, 2000);
  assert.equal(listReports(dir)[0]!["starred"], true);
});

test("updateHistoryMeta — an unknown run, or a runId that is not a directory name, is null and writes nothing", () => {
  const dir = reportsDirWith({ "run-1": { method: "API" } });
  assert.equal(updateHistoryMeta(dir, "run-9", { starred: true }, "demo"), null);
  assert.equal(updateHistoryMeta(dir, "../run-1", { starred: true }, "demo"), null);
  assert.equal(updateHistoryMeta(dir, "", { starred: true }, "demo"), null);
  assert.ok(!existsSync(join(dir, "meta.json")), "the root must never receive a meta.json");
});

// ══════════════════════════════════════════════════════════
// ── Whose run — `reportOrgOf`, read from what each report recorded and nothing else ──
// ══════════════════════════════════════════════════════════

test("listReports — one org's rows, filtered BEFORE the limit; a row of no provable org kept with org null", () => {
  const dir = reportsDirWith({
    "20261019-090000-aaaaaa": { org: "org-a", method: "API", productCode: "SAME-1" },
    "20261019-100000-bbbbbb": { org: "org-b", method: "API", productCode: "SAME-1" },
    "20261019-110000-cccccc": { org: "org-b", method: "API", productCode: "SAME-1" },
    "20261019-080000-dddddd": { method: "API", sandbox: "Demo (with a label)" },
  });
  const rows = listReports(dir, 2, { org: "org-a" });
  assert.deepEqual(rows.map((r) => [r["runId"], r["org"]]), [
    ["20261019-090000-aaaaaa", "org-a"],
    ["20261019-080000-dddddd", null],
  ], "B's newer rows did not eat A's limit; a label in `sandbox` is not an org id, so that row is unknown");
});

test("reportOrgOf — an old sweep takes its children's ONE org; an old priced comparison its sweep's; disagreement is unknown", () => {
  const dir = reportsDirWith({
    "20261001-000000-sweep1": { kind: "bulk-sweep", outcomes: [{ runId: "20261001-000000-sweep1_p001" }, { runId: "20261001-000000-sweep1_p002" }] },
    "20261001-000000-sweep1_p001": { method: "API", sandbox: "org-a" },
    "20261001-000000-sweep1_p002": { method: "API", sandbox: "org-a" },
    "20261002-000000-mixed1": { kind: "bulk-sweep", outcomes: [{ runId: "20261002-000000-mixed1_p001" }, { runId: "20261002-000000-mixed1_p002" }] },
    "20261002-000000-mixed1_p001": { method: "API", org: "org-a" },
    "20261002-000000-mixed1_p002": { method: "API", org: "org-b" },
    "20261003-000000-price1": { kind: "priced-regression", verdict: "PASS", comparedRun: "20261001-000000-sweep1" },
  });
  const rows = Object.fromEntries(listReports(dir).map((r) => [r["runId"], r["org"]]));
  assert.equal(rows["20261001-000000-sweep1"], "org-a");
  assert.equal(rows["20261002-000000-mixed1"], null, "children that disagree prove nothing");
  assert.equal(rows["20261003-000000-price1"], "org-a");
});

test("updateHistoryMeta — another org's run, and one of no provable org, are refused and nothing is written", () => {
  const dir = reportsDirWith({ "run-b": { method: "API", org: "org-b" }, "run-x": { method: "API" } });
  assert.match((updateHistoryMeta(dir, "run-b", { locked: true }, "org-a") as { refused: string }).refused, /belongs to org "org-b"/);
  assert.match((updateHistoryMeta(dir, "run-x", { locked: true }, "org-a") as { refused: string }).refused, /not recorded/);
  assert.equal(existsSync(join(dir, "run-b", "meta.json")), false);
  assert.equal(existsSync(join(dir, "run-x", "meta.json")), false);
});

// ── Runs of kit tests, and the engine runs nested in them (the one History) ──

/** A kit test's record as `kit/run.ts` writes it, trimmed to what History reads. */
function kitRecord(o: { id: string; kind?: string; startedAt: number; durationMs: number; org?: string } & Record<string, unknown>): Record<string, unknown> {
  const { id, kind = "scenario", org = "org-a", ...rest } = o;
  return {
    method: "UI",
    status: "completed",
    org,
    scenario: id,
    test: { id, kind, title: `the ${id} test`, scriptSha: "abc" },
    verdictKit: "PASS",
    acs: {},
    findings: [],
    counts: { passed: 3, failed: 0, skipped: 1 },
    ...rest,
  };
}

/** An engine flow run's record (`executeRun`), trimmed. */
function engineRecord(startedAt: number, durationMs: number, org = "org-a"): Record<string, unknown> {
  return { method: "API", status: "completed", org, scenario: "quote-only", testRunNumber: "TR0001", startedAt, durationMs, cleanup: { status: "retained" } };
}

function withFile(dir: string, runId: string, file: string, value: unknown): void {
  writeFileSync(join(dir, runId, file), typeof value === "string" ? value : JSON.stringify(value));
}

test("listReports — a kit test's run carries its test, door, verdict, criteria in order, checks and findings", () => {
  const dir = reportsDirWith({
    "20261203-100000-aaaaaa": kitRecord({
      id: "STORY-1",
      kind: "story",
      startedAt: 1,
      durationMs: 5000,
      verdictKit: "FAIL",
      acceptance: [
        { id: "AC1", text: "a", result: "", verdict: "PASS" },
        { id: "AC2", text: "b", result: "", verdict: "FAIL" },
      ],
      acs: { AC2: "FAIL", AC1: "PASS" },
      findings: [{ kind: "FAIL", title: "x" }, { kind: "INFO", title: "y" }, { kind: "INFO", title: "z" }],
      counts: { passed: 7, failed: 2, skipped: 4 },
    }),
  });
  withFile(dir, "20261203-100000-aaaaaa", "steps.jsonl", `${JSON.stringify({ ev: "start", door: "ui", test: "STORY-1" })}\n{"ev":"step"}\n`);
  const [row] = listReports(dir);
  assert.deepEqual(row!["test"], { id: "STORY-1", kind: "story", title: "the STORY-1 test" });
  assert.equal(row!["kind"], "flow", "the old pages read it as before");
  assert.equal(row!["door"], "ui");
  assert.equal(row!["verdictKit"], "FAIL");
  assert.deepEqual(row!["criteria"], [{ id: "AC1", verdict: "PASS" }, { id: "AC2", verdict: "FAIL" }], "the report's order, not the map's");
  assert.equal(row!["checks"], 9, "PASS and FAIL rows; INFO and not-tested are not checks");
  assert.equal(row!["findingsFail"], 1);
  assert.equal(row!["findingsInfo"], 2);
  assert.equal(row!["stopped"], undefined);
});

test("listReports — a kit run that stopped says at which step; its door, without a start event, comes from its steps", () => {
  const dir = reportsDirWith({
    "20261203-110000-bbbbbb": kitRecord({ id: "org-x", kind: "org", startedAt: 1, durationMs: 10, verdictKit: "FAIL", stopped: { step: 4, name: "Read the books", error: "boom" } }),
  });
  withFile(dir, "20261203-110000-bbbbbb", "step-results.json", [{ step: "1", door: "read", startedAt: 1, durationMs: 2 }]);
  const [row] = listReports(dir);
  assert.deepEqual(row!["stopped"], { step: 4, name: "Read the books" }, "the error stays in the report");
  assert.equal(row!["door"], "read");
});

test("listReports — an engine run nested in ONE api step of a kit run is linked both ways; both rows stay", () => {
  const dir = reportsDirWith({
    "20261203-120000-kit001": kitRecord({ id: "quote-shown", startedAt: 1_000, durationMs: 100_000 }),
    "20261203-120005-eng001": engineRecord(1_500, 30_000),
  });
  withFile(dir, "20261203-120000-kit001", "step-results.json", [
    { step: "1", door: "api", startedAt: 1_000, durationMs: 31_000 },
    { step: "2", door: "ui", startedAt: 32_000, durationMs: 60_000 },
  ]);
  const rows = Object.fromEntries(listReports(dir).map((r) => [r["runId"], r]));
  assert.equal(Object.keys(rows).length, 2, "the old pages still list the engine run");
  assert.equal(rows["20261203-120005-eng001"]!["nestedIn"], "20261203-120000-kit001");
  assert.deepEqual(rows["20261203-120000-kit001"]!["nested"], [
    { runId: "20261203-120005-eng001", testRunNumber: "TR0001", scenario: "quote-only", status: "completed", hasHtml: false },
  ]);
});

test("listReports — an engine run is not taken for nested outside an api step, of another org, or overrunning the step", () => {
  const dir = reportsDirWith({
    "20261203-130000-kit002": kitRecord({ id: "t", startedAt: 1_000, durationMs: 100_000 }),
    // inside the run, but in its ui step
    "20261203-130040-eng002": engineRecord(40_000, 5_000),
    // inside the api step, another org
    "20261203-130001-eng003": engineRecord(2_000, 5_000, "org-b"),
    // starts in the api step, ends after it
    "20261203-130002-eng004": engineRecord(3_000, 40_000),
  });
  withFile(dir, "20261203-130000-kit002", "step-results.json", [
    { step: "1", door: "api", startedAt: 1_000, durationMs: 31_000 },
    { step: "2", door: "ui", startedAt: 32_000, durationMs: 60_000 },
  ]);
  const rows = listReports(dir);
  assert.equal(rows.filter((r) => r["nestedIn"]).length, 0);
  assert.equal(rows.find((r) => r["runId"] === "20261203-130000-kit002")!["nested"], undefined);
});

test("listReports — two kit runs side by side: the engine run goes to the one whose api step holds it", () => {
  const dir = reportsDirWith({
    "20261203-140000-kitaaa": kitRecord({ id: "long-story", startedAt: 1_000, durationMs: 1_000_000 }),
    "20261203-140500-kitbbb": kitRecord({ id: "quote-shown", startedAt: 500_000, durationMs: 100_000 }),
    "20261203-140505-eng005": engineRecord(505_000, 30_000),
  });
  withFile(dir, "20261203-140000-kitaaa", "step-results.json", [{ step: "13", door: "ui", startedAt: 400_000, durationMs: 300_000 }]);
  withFile(dir, "20261203-140500-kitbbb", "step-results.json", [{ step: "1", door: "api", startedAt: 500_000, durationMs: 40_000 }]);
  const row = listReports(dir).find((r) => r["runId"] === "20261203-140505-eng005")!;
  assert.equal(row["nestedIn"], "20261203-140500-kitbbb");
});

test("listReports — a run made to measure or try something stays out; a walk stays in, marked", () => {
  const dir = reportsDirWith({
    "20261203-150000-meas01": kitRecord({ id: "t", startedAt: 1, durationMs: 1, purpose: "measure" }),
    "20261203-150001-walk01": kitRecord({ id: "t", startedAt: 2, durationMs: 1, purpose: "exploration" }),
  });
  const rows = listReports(dir);
  assert.deepEqual(rows.map((r) => r["runId"]), ["20261203-150001-walk01"]);
  assert.equal(rows[0]!["purpose"], "exploration");
});

test("markExamples — the runs of the tool's own examples are marked; others and old runs untouched", () => {
  const rows = [{ runId: "a", test: { id: "example-story", kind: "story" } }, { runId: "b", test: { id: "STORY-1", kind: "story" } }, { runId: "c", kind: "flow" }];
  const marked = markExamples(rows, ["example-story"]);
  assert.equal(marked[0]!["example"], true);
  assert.equal(marked[1]!["example"], undefined);
  assert.equal(marked[2]!["example"], undefined);
  assert.equal(markExamples(rows, []), rows);
});

test("unfinishedRuns: a run killed before its report is listed from its steps record; a fresh or foreign one is not", () => {
  // The folder of a finished run is made by the helper every test here uses to plant a result.
  const dir = reportsDirWith({ finished: { method: "UI", scenario: "t1", status: "passed" } });
  const put = (runId: string, lines: unknown[]) => {
    mkdirSync(join(dir, runId), { recursive: true });
    writeFileSync(join(dir, runId, "steps.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n{\"ev\":\"cut");
  };
  const start = (runId: string, org: string, extra: Record<string, unknown> = {}) => ({ ev: "start", at: "2026-12-04T05:12:56.000Z", runId, test: "t1", title: "T one", kind: "story", door: "ui", org, ...extra });
  const step = { ev: "step", at: "2026-12-04T05:13:03.000Z", index: "2", name: "second step", door: "ui", phase: "start" };
  put("killed", [start("killed", "org-a"), step]);
  put("finished", [start("finished", "org-a"), step]);
  put("other-org", [start("other-org", "org-b"), step]);
  put("measure", [start("measure", "org-a", { purpose: "measurement" }), step]);
  const later = Date.now() + 10 * 60_000;
  const rows = unfinishedRuns(dir, "org-a", 180_000, later);
  assert.deepEqual(rows.map((r) => r["runId"]), ["killed"]);
  const r = rows[0]!;
  assert.equal((r["test"] as { id: string }).id, "t1");
  assert.equal(r["door"], "ui");
  assert.equal(r["durationMs"], 7000);
  assert.equal((r["stopped"] as { step: string }).step, "2");
  assert.equal(r["hasHtml"], false);
  // Written to a moment ago: taken as still running, not listed.
  assert.deepEqual(unfinishedRuns(dir, "org-a", 180_000, Date.now()), []);
});
