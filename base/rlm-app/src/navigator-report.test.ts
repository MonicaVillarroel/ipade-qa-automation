import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BrowserDriver } from "@rlm/contracts";
import { renderReportHtml } from "@rlm/report";
import { openNavigator, planFlow, runFlow, writeFlowReport, type FlowOutcome } from "@rlm/run";
import type { FlowContext, FlowStep } from "@rlm/runtime";

// ══════════════════════════════════════════════════════════
// ── A check that was made again, as the PAGE shows it ──────
// ══════════════════════════════════════════════════════════
//
// Here and not in `rlm-run`, for the reason `crash-report.test.ts` is here: only this tier may import the
// runner, the navigator and the frozen renderer together. A step that passed because its check was made a
// second time must not read on the page as a step that simply passed — so this asserts what a reader sees:
// the two frames of the pause inside that step's card, in order, and the row saying it was checked twice.
// No new layout: the frames ride the step's existing per-action sequence and the row is an ordinary check.

test("the report page of a run whose check was made again: the pause's two frames and the row saying so are in that step's card", async () => {
  // The renderer embeds each frame from the run's own directory, so the frames are real files there.
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-nav-report-"));
  const frameFile = (name: string): string => {
    const file = join(reportDir, name);
    writeFileSync(file, `not really a png — ${name}`);
    return file;
  };
  let verified = 0;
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
      key: "quote.totals",
      name: "Quote totals",
      tag: "standard",
      run: async (f) => {
        f.recordAction?.("the step's own frame", frameFile("step-own.png"));
      },
      verify: async () => [{ step: "5", what: "the page shows the total", status: ++verified === 1 ? "FAIL" : "PASS", expected: "100", actual: verified === 1 ? "0" : "100" }],
    },
  ];
  let shot = 0;
  const browser = { screenshot: async () => frameFile(`pause-${++shot}.png`) } as unknown as BrowserDriver;
  const nav = openNavigator({
    mode: "replay",
    dir: mkdtempSync(join(tmpdir(), "rlm-nav-page-")),
    runId: "20261201-101500-k7m2qd",
    org: "demo",
    waitMs: 1000,
    entries: [{ step: "quote.totals", phase: "verify", answer: "retry" }],
    log: () => {},
  });
  nav.wrapDriver(browser);

  const f = { session: { ledger: { adoptLater: () => {} } }, produced: {}, method: "UI" } as unknown as FlowContext;
  let outcome: FlowOutcome | undefined;
  await runFlow(planFlow(steps), f, { onOutcome: (o) => (outcome = o), onStepFailure: nav.onStepFailure });
  assert.equal(verified, 2, "the check was made twice");
  assert.equal(outcome?.failed, 0);

  let html = "";
  writeFlowReport(
    { runId: "20261201-101500-k7m2qd", reportDir, outcome: outcome as FlowOutcome, method: "UI", org: "demo", startedAt: 0, durationMs: 9 },
    (...args: Parameters<typeof renderReportHtml>) => (html = renderReportHtml(...args)),
  );

  const from = html.indexOf("Quote totals");
  const card = html.slice(from, html.indexOf("</article>", from));
  const captions = [...card.matchAll(/<figcaption>([^<]*)<\/figcaption>/g)].map((m) => m[1]);
  assert.deepEqual(
    captions,
    [
      "1. the step&#39;s own frame",
      "2. recipe · pause 1 · the page when the step failed",
      "3. recipe · pause 1 · the page when the check was made again",
    ],
    "the step's own frame, then the page when it failed, then the page when the check was made again",
  );
  assert.equal([...card.matchAll(/<img src="data:/g)].length, 3, "and each caption has its frame embedded");
  assert.match(html, /attempt 1 \(verify\): check again/, "and the page says the step was asked, and what was answered");
  const first = html.slice(html.indexOf("Account + Opportunity"), from);
  assert.equal(first.includes("<figcaption>"), false, "no other step's card carries the pause's frames");
});

test("the report page of a run whose pause ended in a fail: the reason is on the page, beside the failure", async () => {
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-nav-report-"));
  const steps: FlowStep[] = [
    {
      id: "5",
      key: "quote.totals",
      name: "Quote totals",
      tag: "standard",
      run: async () => {},
      verify: async () => [{ step: "5", what: "the page shows the total", status: "FAIL", expected: "100", actual: "0" }],
    },
  ];
  const nav = openNavigator({
    mode: "replay",
    dir: mkdtempSync(join(tmpdir(), "rlm-nav-page-")),
    runId: "20261201-101500-k7m2qd",
    org: "demo",
    waitMs: 1000,
    entries: [],
    log: () => {},
  });
  nav.wrapDriver({ screenshot: async () => null } as unknown as BrowserDriver);
  const f = { session: { ledger: { adoptLater: () => {} } }, produced: {}, method: "UI" } as unknown as FlowContext;
  let outcome: FlowOutcome | undefined;
  await runFlow(planFlow(steps), f, { onOutcome: (o) => (outcome = o), onStepFailure: nav.onStepFailure }).catch(() => {});
  let html = "";
  writeFlowReport(
    { runId: "20261201-101500-k7m2qd", reportDir, outcome: outcome as FlowOutcome, method: "UI", org: "demo", startedAt: 0, durationMs: 9, error: "1 check failed" },
    (...args: Parameters<typeof renderReportHtml>) => (html = renderReportHtml(...args)),
  );
  assert.match(html, /❌ TEST FAILED/);
  assert.match(html, /attempt 1 \(verify\): fail — the recipe has no entry for this pause/);
});

// ── What reaches the PAGE when the reason itself is dangerous, and when the session is lost mid-help ──

import { SessionRefusedError } from "@rlm/contracts";

const SECRET = `00D${"a1B2c3D4e5F6g7H"}!${"AQ0AQ.FakeSessionValueForTests_0123456789"}`;
const PATH = `/secur/${"front"}door.jsp?${"sid"}=${SECRET}&retURL=%2Fhome`;

/** Run one failing step with this answer, render the report, and hand back the page. */
async function pageFor(onStepFailure: NonNullable<NonNullable<Parameters<typeof runFlow>[2]>["onStepFailure"]>): Promise<string> {
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-nav-report-"));
  const steps: FlowStep[] = [
    {
      id: "5",
      key: "quote.totals",
      name: "Quote totals",
      tag: "standard",
      run: async () => {},
      verify: async () => [{ step: "5", what: "the page shows the total", status: "FAIL", expected: "100", actual: "0" }],
    },
  ];
  const f = { session: { ledger: { adoptLater: () => {} } }, produced: {}, method: "UI" } as unknown as FlowContext;
  let outcome: FlowOutcome | undefined;
  await runFlow(planFlow(steps), f, { onOutcome: (o) => (outcome = o), onStepFailure }).catch(() => {});
  let html = "";
  writeFlowReport(
    { runId: "20261201-101500-k7m2qd", reportDir, outcome: outcome as FlowOutcome, method: "UI", org: "demo", startedAt: 0, durationMs: 9, error: "ended early" },
    (...args: Parameters<typeof renderReportHtml>) => (html = renderReportHtml(...args)),
  );
  return html;
}

test("the report page never carries an authentication path that came in as a REASON — fail, stop, a budget error, a crashed helper", async () => {
  for (const [form, path] of Object.entries({ plain: PATH, encoded: encodeURIComponent(PATH), "encoded twice": encodeURIComponent(encodeURIComponent(PATH)) })) {
    // The budget error is the real road: the navigator turns a thrown budget read into the run's stop reason.
    const nav = openNavigator({
      mode: "replay",
      dir: mkdtempSync(join(tmpdir(), "rlm-nav-page-")),
      runId: "20261201-101500-k7m2qd",
      org: "demo",
      waitMs: 1000,
      entries: [{ step: "quote.totals", phase: "verify", answer: "retry" }],
      log: () => {},
    });
    nav.wrapDriver({ screenshot: async () => null } as unknown as BrowserDriver);
    const answers = {
      fail: async () => ({ fail: `gave up at ${path}` }),
      stop: async () => ({ stop: `stopped at ${path}` }),
      "budget error": (failure: Parameters<typeof nav.onStepFailure>[0]) =>
        nav.onStepFailure({
          ...failure,
          checkBudget: async () => {
            throw new Error(`limits read failed at ${path}`);
          },
        }),
      "crashed helper": async () => {
        throw new Error(`crashed at ${path}`);
      },
    };
    for (const [name, answer] of Object.entries(answers)) {
      const html = await pageFor(answer as never);
      for (const forbidden of [SECRET, "frontdoor", "front%", "/secur/", "%2Fsecur", "retURL"]) {
        assert.equal(html.includes(forbidden), false, `${form} · ${name}: "${forbidden}" is on the page`);
      }
      assert.match(html, /attempt 1 \(verify\): /, `${form} · ${name}: the row saying what was answered is there`);
      assert.match(html, /\[path removed\]/, `${form} · ${name}: and it shows something was removed`);
    }
  }
});

test("the report page of a run INTERRUPTED after a retry: the answer and the pause's frames are still on it, and nothing is marked failed", async () => {
  const reportDir = mkdtempSync(join(tmpdir(), "rlm-nav-report-"));
  const frame = (name: string): string => {
    const file = join(reportDir, name);
    writeFileSync(file, `not really a png — ${name}`);
    return file;
  };
  let verified = 0;
  let ran = 0;
  const steps: FlowStep[] = [
    {
      id: "5",
      key: "quote.totals",
      name: "Quote totals",
      tag: "standard",
      run: async () => {
        ran += 1;
      },
      verify: async () => {
        if (++verified === 1) return [{ step: "5", what: "the page shows the total", status: "FAIL", expected: "100", actual: "0" }];
        throw new SessionRefusedError("/landing");
      },
    },
  ];
  let shot = 0;
  const nav = openNavigator({
    mode: "replay",
    dir: mkdtempSync(join(tmpdir(), "rlm-nav-page-")),
    runId: "20261201-101500-k7m2qd",
    org: "demo",
    waitMs: 1000,
    entries: [{ step: "quote.totals", phase: "verify", answer: "retry" }],
    log: () => {},
  });
  nav.wrapDriver({ screenshot: async () => frame(`pause-${++shot}.png`) } as unknown as BrowserDriver);
  const f = { session: { ledger: { adoptLater: () => {} } }, produced: {}, method: "UI" } as unknown as FlowContext;
  let outcome: FlowOutcome | undefined;
  const error = await runFlow(planFlow(steps), f, { onOutcome: (o) => (outcome = o), onStepFailure: nav.onStepFailure }).then(
    () => null,
    (e: Error) => e,
  );
  assert.equal(error?.name, "FlowInterrupted");
  assert.equal(ran, 1);
  assert.equal(outcome?.failed, 0, "the org ending the session is not a product failure");

  // Reported the way the run reports it: interrupted, with the reason.
  let html = "";
  const written = writeFlowReport(
    {
      runId: "20261201-101500-k7m2qd",
      reportDir,
      outcome: outcome as FlowOutcome,
      method: "UI",
      org: "demo",
      startedAt: 0,
      durationMs: 9,
      interrupted: true,
      error: error?.message ?? "",
    },
    (...args: Parameters<typeof renderReportHtml>) => (html = renderReportHtml(...args)),
  );
  // ── The step did not finish: it is neither passed nor failed, in the data and on the page ──
  const report = JSON.parse(readFileSync(written.json, "utf8")) as { status: string; counts: { passed: number; failed: number; skipped: number } };
  assert.equal(report.status, "interrupted");
  assert.deepEqual(report.counts, { passed: 0, failed: 0, skipped: 0 }, "a check that never completed is not counted as passed — nor as a product failure");
  const from = html.indexOf("Quote totals");
  const card = html.slice(from, html.indexOf("</article>", from));
  assert.doesNotMatch(card, /✓ PASSED/, "its card does not say PASSED");
  assert.doesNotMatch(card, /✗ FAILED/, "nor FAILED");
  assert.match(card, /RUNNING/, "it says what the step was doing when the run ended");
  assert.match(card, /did not finish — the org ended the session/);
  assert.doesNotMatch(html, /TEST PASSED/, "and the run as a whole is not a pass");
  assert.match(html, /INTERRUPTED/i, "it is an interrupted run");
  assert.match(html, /attempt 1 \(verify\): check again/, "what was answered before the session was lost");
  const captions = [...html.matchAll(/<figcaption>([^<]*)<\/figcaption>/g)].map((m) => m[1]);
  assert.deepEqual(captions, [
    "1. recipe · pause 1 · the page when the step failed",
    "2. recipe · pause 1 · the page when the check was made again",
  ]);
  assert.doesNotMatch(html, /✗ FAILED/, "no step is marked failed by the session ending");
});
