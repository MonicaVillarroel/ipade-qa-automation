import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ChainCheck, FlowContext, FlowStep } from "@rlm/runtime";
import { formatRunAs, writeFlowReport } from "./flow-report";
import { planFlow, runFlow, type FlowOutcome } from "./flow";

// ══════════════════════════════════════════════════════════
// ── STATE A THING ONCE — where each row is rendered ────────
// ══════════════════════════════════════════════════════════
//
// The rule is spec §amendment 2026-08-05 §3, and it decides WHERE a reader meets a row, never whether
// the row was made. So both halves are asserted together: the artifact keeps everything, the page shows
// each thing once. A test for only the filter would pass just as well on an implementation that DROPPED
// the rows, which is the failure that would matter.

const check = (
  what: string,
  status: ChainCheck["status"],
  over: Partial<ChainCheck> = {},
): ChainCheck => ({ step: "2", what, status, ...over });

function outcome(checks: ChainCheck[]): FlowOutcome {
  return {
    ran: ["1", "2"],
    adoptions: [],
    timings: [
      { step: "1", name: "Account + Opportunity", startedAt: 0, durationMs: 5 },
      { step: "2", name: "Quote creation", startedAt: 5, durationMs: 7 },
    ],
    teardowns: [],
    skipped: {},
    checks,
    failed: checks.filter((c) => c.status === "FAIL").length,
  } as unknown as FlowOutcome;
}

/** A spy in place of the frozen renderer: what reached the PAGE is exactly its `checks` argument. */
function renderedRows(checks: ChainCheck[]): {
  page: Array<Record<string, unknown>>;
  onDisk: Array<Record<string, unknown>>;
} {
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-routing-"));
  let page: Array<Record<string, unknown>> = [];
  writeFlowReport(
    {
      runId: "20260805-120000-abcdef",
      reportDir,
      outcome: outcome(checks),
      method: "API",
      org: "demo",
      startedAt: 0,
      durationMs: 12,
    },
    ((_r: unknown, _s: unknown, _p: unknown, _v: unknown, rows: Array<Record<string, unknown>>) => {
      page = rows;
      return "<html></html>";
    }) as never,
  );
  const onDisk = JSON.parse(readFileSync(join(reportDir, "checks.json"), "utf-8")) as Array<
    Record<string, unknown>
  >;
  return { page, onDisk };
}

test("a PASSING decidedBy:test row leaves Key Validations — and stays in checks.json", () => {
  // It compares a value this run typed against itself, so while it passes it is a FACT about the deal,
  // and Test Data is where a fact belongs. Repeating it in the table pads the one thing a person reads.
  const { page, onDisk } = renderedRows([
    check("Quote name echoed", "PASS", { decidedBy: "test", expected: "Q-1", actual: "Q-1" }),
    check("Quote price book is the resolved one", "PASS", { expected: "01sSTD", actual: "01sSTD" }),
  ]);
  assert.deepEqual(
    page.map((r) => r["field"]),
    ["Quote price book is the resolved one"],
    "only the comparison the PLATFORM decided reaches the page",
  );
  assert.equal(onDisk.length, 2, "and the artifact keeps both — the filter is on the RENDER only");
});

test("a FAILING decidedBy:test row comes straight back — the fill() scar", () => {
  // This is the whole reason the flag is declared rather than inferred: when the echo fails, it is the
  // only evidence the input ever reached the org, and the most diagnostic row on the page.
  const { page } = renderedRows([
    check("Quote name echoed", "FAIL", { decidedBy: "test", expected: "Q-1", actual: "" }),
  ]);
  assert.deepEqual(
    page.map((r) => r["field"]),
    ["Quote name echoed"],
    "a failed fact is a finding, wherever it was decided",
  );
});

test("INFO measurements reach the table, and the group is the step's NAME", () => {
  const { page } = renderedRows([check("Quote status at creation", "INFO", { actual: "Draft" })]);
  assert.equal(page.length, 1, "a measurement is not a pass and not a fact — it is reported");
  assert.equal(
    page[0]!["group"],
    "Quote creation",
    "the name, because the cards are numbered by position and `Step 2 ·` would disagree with card 2",
  );
});

test("checks.json keeps the step ID and the decidedBy flag, for whoever audits the split", () => {
  // The page dropped `Step {id}` from the group, so the id has to be somewhere a developer can read it.
  const { onDisk } = renderedRows([
    check("Quote name echoed", "PASS", { decidedBy: "test" }),
    check("Quote exists", "PASS"),
  ]);
  assert.deepEqual(
    onDisk.map((r) => [r["step"], r["decidedBy"] ?? null]),
    [
      ["2", "test"],
      ["2", null],
    ],
    "the artifact records WHO decided each row, so the routing is auditable after the fact",
  );
});

// ══ A step that THROWS — the report must not call it PASSED anywhere ══
//
// Reproduces a UI run whose step 5 clicked "Browse Catalogs" and the catalog browser never opened: report.json
// said failed, while step-results.json said step 5 passed, checks.json had no row for it, and the header read
// "9/9 · 100% · 0 Failed" under TEST FAILED. Driven through the REAL runner, so the outcome is the one a crash
// actually leaves, not a hand-built one that already contains the fix.

test("a step that throws is FAILED in step-results, has a FAIL row, and the rate is below 100 %", async () => {
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-crash-"));
  const message = "Products (UI): clicked \"Browse Catalogs\" but the catalog browser did not open";
  const steps: FlowStep[] = [
    { id: "1", name: "Account + Opportunity", tag: "standard", run: async () => {}, verify: async () => [check("Account exists", "PASS", { step: "1" })] },
    { id: "5", name: "Products on the quote", tag: "standard", run: async () => { throw new Error(message); }, verify: async () => [] },
  ];
  const f = { session: { ledger: { adoptLater: () => {} } }, produced: {}, method: "UI" } as unknown as FlowContext;
  let crashed: FlowOutcome | undefined;
  // A step's own error comes out raw, with no outcome on it: the outcome is the runner's live one.
  let thrown: unknown;
  try {
    await runFlow(planFlow(steps), f, { onOutcome: (o) => (crashed = o) });
  } catch (e) {
    thrown = e;
  }
  assert.equal((thrown as Error | undefined)?.message, message, "the step threw, so the runner must have ended early — with the step's own error");
  assert.ok(crashed, "and the live outcome exists");

  let rows: Array<Record<string, unknown>> = [];
  writeFlowReport(
    { runId: "20261026-105639-991b41", reportDir, outcome: crashed, method: "UI", org: "demo", startedAt: 0, durationMs: 9, error: message, buildSha: "0123456789abcdef0123456789abcdef01234567" },
    ((_r: unknown, _s: unknown, _p: unknown, _v: unknown, r: Array<Record<string, unknown>>) => {
      rows = r;
      return "<html></html>";
    }) as never,
  );
  const read = (file: string) => JSON.parse(readFileSync(join(reportDir, file), "utf-8"));

  const step5 = (read("step-results.json") as Array<Record<string, unknown>>).find((s) => s["step"] === "5");
  assert.equal(step5?.["status"], "failed", "the card reads ✗ FAILED, never ✓ PASSED");
  assert.match(String(step5?.["error"]), /catalog browser did not open/, "with the error on the card");
  assert.match(String(step5?.["details"]), /catalog browser did not open/);

  const fails = (read("checks.json") as Array<Record<string, unknown>>).filter((r) => r["status"] === "FAIL");
  assert.deepEqual(fails.map((r) => r["step"]), ["5"], "checks.json counts the failure");

  // The page's stat grid is computed from exactly these rows (render.ts: PASS / (PASS + FAIL)).
  const pass = rows.filter((r) => r["status"] === "PASS").length;
  const fail = rows.filter((r) => r["status"] === "FAIL").length;
  assert.equal(fail, 1, "the header's Failed is 1, not 0");
  assert.ok(pass / (pass + fail) < 1, "and the success rate is below 100 %");

  const json = read("report.json") as Record<string, unknown>;
  assert.equal(json["status"], "failed");
  assert.deepEqual(json["counts"], { passed: 1, failed: 1, skipped: 0 });
  assert.equal(json["buildSha"], "0123456789abcdef0123456789abcdef01234567", "the report names the code that ran");
});

test("report.json carries no buildSha key when the caller had none — absent, not a null that reads as recorded", () => {
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-nosha-"));
  writeFlowReport(
    { runId: "20261027-120000-abcdef", reportDir, outcome: outcome([check("a check", "PASS")]), method: "API", org: "demo", startedAt: 0, durationMs: 1, buildSha: null },
    (() => "<html></html>") as never,
  );
  const json = JSON.parse(readFileSync(join(reportDir, "report.json"), "utf-8")) as Record<string, unknown>;
  assert.equal("buildSha" in json, false);
});

// ══ WHO acted: in the artifact, never on the frozen page ══

test("persona reaches report.json whole — the page gets ONE formatted Run as line in Author's place", () => {
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-persona-"));
  let rendered: Record<string, unknown> = {};
  const persona = {
    id: "seller",
    label: "Seller",
    username: "seller@example.com",
    verified: true,
    cleanup: { id: "admin", username: "admin@example.com", verified: true },
  };
  writeFlowReport(
    {
      runId: "20260924-120000-abcdef",
      reportDir,
      outcome: outcome([check("a check", "PASS")]),
      method: "API",
      org: "demo",
      startedAt: 0,
      durationMs: 12,
      author: "seller@example.com",
      persona,
    },
    ((result: Record<string, unknown>) => {
      rendered = result;
      return "<html></html>";
    }) as never,
  );
  const json = JSON.parse(readFileSync(join(reportDir, "report.json"), "utf-8")) as Record<string, unknown>;
  assert.deepEqual(json["persona"], persona);
  assert.equal("persona" in rendered, false, "the page receives the formatted line, not the record");
  assert.equal(rendered["runAs"], "Seller · seller@example.com · cleanup admin");
});

test("formatRunAs — role, the ORG's username, and the cleanup identity; never an expectation printed as fact", () => {
  assert.equal(
    formatRunAs({ id: "seller", label: "QA Seller", username: "s@example.com", verified: true,
      cleanup: { id: "admin", label: "QA Admin", username: "a@example.com", verified: true } }),
    "QA Seller · s@example.com · cleanup QA Admin",
  );
  // The org's own alias has no role label: the username alone, and no cleanup segment when one identity did both.
  assert.equal(formatRunAs({ id: "default", username: "o@example.com", verified: true }), "o@example.com");
  // Unverified: the CLI's claim is labelled as such, and with nothing to show it says so.
  assert.equal(formatRunAs({ id: "seller", label: "QA Seller", verified: false }, "claimed@example.com"),
    "QA Seller · claimed@example.com (not verified)");
  assert.equal(formatRunAs({ id: "seller", label: "QA Seller", verified: false }), "QA Seller · identity not verified");
});
