import { strict as assert } from "node:assert";
import { test } from "node:test";
import { renderReportHtml, type CheckRow, type UiReportResult } from "./render";

// ══════════════════════════════════════════════════════════
// ── isPass — trust the caller's own accounting, not a check-row count ──
// ══════════════════════════════════════════════════════════
//
// TR0005 (a real run): an API bulk sweep against an org with no priced baseline frozen yet. Both
// products PASSED — `counts.failed: 0` — but every row in the sweep's own summary is correctly
// `INFO` (there was no etalon to compare a price against, so nothing could overclaim a match). With
// zero PASS and zero FAIL rows, the OLD `isPass` read that as `cFail === 0 && denom > 0` — true and
// FALSE — and banner'd "❌ TEST FAILED" over a sweep where nothing failed.
//
// The fix: `result.status` is computed from the run's own real accounting (`flow-report.ts`'s
// `failed || input.error`, `bulk.ts`'s `counts.failed || counts.crashed`) — never from these check
// rows — so it is trusted whenever present. These tests pin that, and the fallback for the rare
// input that omits it.

const result = (over: Partial<UiReportResult> = {}): UiReportResult =>
  ({
    runId: "20260911-193149-a6a887",
    artifactsDir: "/nowhere",
    sandbox: "DEMO",
    method: "API",
    checkUnit: "Quotes",
    ...over,
  }) as UiReportResult;

const infoRow = (code: string): CheckRow => ({
  group: "Pricing sweep · USD",
  field: code,
  status: "INFO",
});

test("isPass — TR0005: all-INFO checks (no baseline to compare against) still PASSES when status says so", () => {
  const html = renderReportHtml(
    result({ status: "completed" }),
    [],
    null,
    null,
    // Generic codes: a fixture in `base/` carries no org's catalog (hard rule 1), and the shape is all
    // this test needs — two INFO rows, zero PASS, zero FAIL.
    [infoRow("AAA-1"), infoRow("BBB-2")],
  );
  assert.ok(html.includes("ALL QUOTES PASSED"), "nothing failed — the banner must say so");
  assert.equal(html.includes("TEST FAILED"), false);
});

test("isPass — result.status is trusted over an all-INFO check set even the OTHER way", () => {
  // A sanity check on the same shape: trusting `status` must not become "always green". If the
  // caller's own accounting says failed, an all-INFO check table must not paper over it.
  const html = renderReportHtml(
    result({ status: "failed" }),
    [],
    null,
    null,
    [infoRow("SOME-CODE")],
  );
  assert.ok(html.includes("TEST FAILED"));
  assert.equal(html.includes("ALL QUOTES PASSED"), false);
});

test("isPass — the ordinary PASS/FAIL check-based case is unaffected", () => {
  const passing = renderReportHtml(
    result({ status: "completed" }),
    [],
    null,
    null,
    [{ group: "g", field: "a", status: "PASS" }],
  );
  assert.ok(passing.includes("ALL QUOTES PASSED"));

  const failing = renderReportHtml(
    result({ status: "failed" }),
    [],
    null,
    null,
    [{ group: "g", field: "a", status: "FAIL" }],
  );
  assert.ok(failing.includes("TEST FAILED"));
});

test("isPass — falls back to the check/step arithmetic when `status` is omitted entirely", () => {
  // Defensive path only: every real report writer (`flow-report.ts`, `bulk.ts`) always sets `status`.
  // This pins that the OLD behaviour still works for an input that does not.
  const { status: _drop, ...noStatus } = result({ status: "completed" });
  const failing = renderReportHtml(noStatus as UiReportResult, [], null, null, [
    { group: "g", field: "a", status: "FAIL" },
  ]);
  assert.ok(failing.includes("TEST FAILED"), "cFail > 0 must still fail without a status to trust");

  const allInfo = renderReportHtml(noStatus as UiReportResult, [], null, null, [infoRow("X")]);
  assert.ok(
    allInfo.includes("TEST FAILED"),
    "without `status`, an all-INFO set still hits the OLD zero-denominator trap — this is the exact " +
      "gap `status` closes, pinned so the fallback is not silently \"fixed\" by something else later",
  );
});

// ══ Environment card — `Run as` takes Author's row (spec amendment 2026-09-24) ══

const envCard = (html: string): string => html.slice(html.indexOf("Environment"), html.indexOf("Test Data"));

test("Run as — replaces Author when the run recorded a persona; the username stays inside the value", () => {
  const card = envCard(
    renderReportHtml(
      result({ status: "completed", author: "seller@example.com", runAs: "QA Seller · seller@example.com · cleanup QA Admin" }),
      [], null, null, [],
    ),
  );
  assert.ok(card.includes("Run as"), "the row is there");
  assert.ok(card.includes("QA Seller · seller@example.com · cleanup QA Admin"));
  assert.equal(card.includes(">Author<"), false, "one fact, one row: Author must not repeat the username beside it");
});

test("Run as — a run with no persona keeps its Author row exactly as before (positive control)", () => {
  const card = envCard(renderReportHtml(result({ status: "completed", author: "owner@example.com" }), [], null, null, []));
  // The SAME token the Run-as test denies, so that denial is known to be able to match.
  assert.ok(card.includes(">Author<"));
  assert.ok(card.includes("owner@example.com"));
  assert.equal(card.includes("Run as"), false);
});
