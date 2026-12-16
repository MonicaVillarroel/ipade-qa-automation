import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderReportHtml } from "@rlm/report";
import { planFlow, runFlow, writeFlowReport, type FlowOutcome } from "@rlm/run";
import type { FlowContext, FlowStep } from "@rlm/runtime";

// ══════════════════════════════════════════════════════════
// ── A step that THROWS, as the PAGE shows it ───────────────
// ══════════════════════════════════════════════════════════
//
// Here and not in `rlm-run`: only this tier may import both the runner and the frozen renderer, and the defect
// was on the page — a UI run whose catalog browser never opened rendered "Products on the quote ✓ PASSED" and
// "9/9 Checks Passed · 100% Success Rate · 0 Failed" beside "❌ TEST FAILED". `rlm-run`'s own test asserts the
// files; this one asserts what a reader sees, through the real runner and the real renderer.

test("the report page of a run whose step threw: the step is FAILED, Failed is 1, the rate is not 100 %", async () => {
  const message = 'Products (UI): clicked "Browse Catalogs" but the catalog browser did not open';
  const steps: FlowStep[] = [
    {
      id: "1",
      name: "Account + Opportunity",
      tag: "standard",
      run: async () => {},
      verify: async () => [{ step: "1", what: "Account exists", status: "PASS" }],
    },
    {
      id: "5",
      name: "Products on the quote",
      tag: "standard",
      run: async () => {
        throw new Error(message);
      },
      verify: async () => [],
    },
  ];
  const f = { session: { ledger: { adoptLater: () => {} } }, produced: {}, method: "UI" } as unknown as FlowContext;
  let outcome: FlowOutcome | undefined;
  // The step's own error comes out raw; the outcome is the live one, taken through `onOutcome`.
  let thrown: unknown;
  await runFlow(planFlow(steps), f, { onOutcome: (o) => (outcome = o) }).catch((e) => {
    thrown = e;
  });
  assert.equal((thrown as Error | undefined)?.message, message, "the step threw, so the runner ended early with its own error");
  assert.ok(outcome, "the runner handed over its outcome");

  let html = "";
  writeFlowReport(
    { runId: "20261026-105639-991b41", reportDir: mkdtempSync(join(tmpdir(), "rlm-crash-page-")), outcome, method: "UI", org: "demo", startedAt: 0, durationMs: 9, error: message },
    (...args: Parameters<typeof renderReportHtml>) => (html = renderReportHtml(...args)),
  );

  const card = html.slice(html.indexOf("Products on the quote"));
  assert.ok(html.includes("Products on the quote"), "the crashed step has a card");
  assert.match(card.slice(0, 2000), /✗ FAILED/, "its card says FAILED");
  assert.doesNotMatch(card.slice(0, card.indexOf("</article>")), /✓ PASSED/, "and never PASSED");
  assert.match(html, /❌ TEST FAILED/);
  assert.match(html, /stat-v">1\/2<\/div><div class="stat-l">Checks Passed/, "1 of 2 — the throw is counted");
  assert.match(html, /stat-v">50%<\/div><div class="stat-l">Success Rate/, "not 100 %");
  assert.match(html, /stat-v">1<\/div><div class="stat-l">Failed/, "Failed is 1, not 0");
});
