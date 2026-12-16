import { strict as assert } from "node:assert";
import { test } from "node:test";
import { renderReportHtml, type CheckRow, type UiReportResult } from "./render";

// ══════════════════════════════════════════════════════════
// ── The report is for a BUSINESS audience — spec §amendment 2026-08-05 ──
// ══════════════════════════════════════════════════════════
//
// These assert ABSENCE, which is unusual and is the point: every rule in that amendment removes
// something, and a removal is exactly what silently comes back. A renderer edit that re-adds a
// mechanism row breaks nothing a normal test would notice — the page still renders, the run still
// passes, and a client reads how we authenticated.
//
// The FROZEN spec is the contract; this file is what makes it checkable rather than merely written
// down. Before it existed, all four passes over the report changed content that no test covered.

const result = (over: Partial<UiReportResult> = {}): UiReportResult =>
  ({
    runId: "20260805-120000-abcdef",
    artifactsDir: "/nowhere",
    sandbox: "DEMO",
    method: "API",
    status: "completed",
    author: "a.person@example.invalid",
    // Both are SUPPLIED on the result on purpose: the rule is that they stay in the data and leave the
    // rendering. A fixture that omitted them could not tell those two apart.
    transport: "REST + anonymous Apex",
    auth: "SF CLI (OAuth token)",
    ...over,
  }) as UiReportResult;

const step = (
  id: string,
  name: string,
  status: "passed" | "failed" | "skipped" = "passed",
  details?: string,
) => ({ step: id, name, status, startedAt: 0, durationMs: 10, ...(details ? { details } : {}) });

test("§1 — the client-facing HTML does not say HOW we reached the org", () => {
  const html = renderReportHtml(result(), [step("1", "Account + Opportunity")], null, null, []);
  assert.equal(/Transport/.test(html), false, "our mechanism is not the client's system");
  assert.equal(/anonymous Apex/.test(html), false, "and not in the footer either — it was in BOTH");
  assert.equal(/>Auth</.test(html), false, "HOW we authenticated is our mechanism");
  // The positive control, and it is the half that makes the removals honest rather than lossy: WHO we
  // acted as is the org's fact, and it must be there.
  assert.ok(html.includes("a.person@example.invalid"), "Author is the org's fact and stays");
});

test("§1 — a UI run still names the browser, an API run says nothing in its place", () => {
  const ui = renderReportHtml(result({ method: "UI" }), [], null, null, []);
  assert.ok(/Browser/.test(ui), "a browser is the client's own environment, not our transport");
  const api = renderReportHtml(result({ method: "API" }), [], null, null, []);
  assert.equal(/Browser/.test(api), false, "and an API run must not claim one");
});

test("§2 — step cards are numbered by POSITION, not by the flow's step id", () => {
  // The failure: cards ran `1 · 2 · 5`, which tells a reader there are steps they are not being shown.
  const html = renderReportHtml(
    result(),
    [step("1", "Account + Opportunity"), step("2", "Quote creation"), step("5", "Products on the quote")],
    null,
    null,
    [],
  );
  const circled = [...html.matchAll(/class="step-num"[^>]*>(\d+)</g)].map((m) => m[1]);
  assert.deepEqual(circled, ["1", "2", "3"], "position, so no number implies a step nobody sees");
});

test("§2 — a run with skipped steps says what it COVERS, by name", () => {
  const html = renderReportHtml(
    result(),
    [
      step("1", "Account + Opportunity"),
      step("2", "Quote creation"),
      step("7", "Order creation", "skipped"),
      step("11", "Approval", "skipped"),
    ],
    null,
    null,
    [],
  );
  assert.ok(html.includes("This test covers:"), "in the reader's terms");
  assert.ok(html.includes("Account + Opportunity"), "and by NAME");
  assert.ok(html.includes("Quote creation"));
  // The property the old count existed for: a two-step report must not read as a whole flow. It is kept
  // by naming what ran — but the ids of what did NOT run are our vocabulary and are gone.
  assert.equal(
    /not run in this scenario/.test(html),
    false,
    "a list of missing ids is a report apologising in our words",
  );
});

test("§3 — a passing step card carries no prose, and emits no empty details element", () => {
  // `step-details` with nothing in it reads as unexplained spacing rather than as nothing to say.
  const html = renderReportHtml(result(), [step("1", "Account + Opportunity")], null, null, []);
  assert.equal(
    /<div class="step-details"><\/div>/.test(html),
    false,
    "a styled element with no content is a defect, not a neutral",
  );
});

test("§3 — a FAILED step renders its error on the card, where the reader already is", () => {
  const html = renderReportHtml(
    result({ status: "failed" }),
    [step("2", "Quote creation", "failed", "✗ Quote price book is the resolved one — expected 01sCAD, got 01sSTD")],
    null,
    null,
    [],
  );
  assert.ok(html.includes("Quote price book is the resolved one"), "the failure is not a table lookup");
});

test("§5 — the price section is headed Cart Pricing, and its column claims no source", () => {
  const html = renderReportHtml(
    result(),
    [],
    {
      lineItems: [{ productCode: "A-CODE", productName: "A Product", netUnitPrice: 8.7, unitPrice: 8.7, quantity: 1, totalPrice: 8.7 }],
      quoteTotal: 8.7,
    } as never,
    null,
    [],
  );
  assert.ok(html.includes("Cart Pricing"), "two sections named Key Validations left a reader guessing");
  assert.equal(
    /Expected \(Price Book\)/.test(html),
    false,
    "the value is the NEGOTIATED price — that header named a source nobody read",
  );
  // And the total is stated by this table, through money(), which is why the duplicate row went: it
  // hardcoded the currency and was wrong on any run in another one.
  assert.equal(/Cart Total/.test(html), false, "the duplicate that could disagree is gone");
  assert.equal(/USD \$\{/.test(html), false);
});

test("§3 — a validation table renders what it is given, and the ROUTING happens upstream", () => {
  // The split itself is `flow-report`'s (see its own tests): this asserts the renderer does not
  // second-guess it, because two places deciding one rule is how they come to disagree.
  const rows: CheckRow[] = [
    { group: "Quote creation", field: "Quote exists", expected: "Q-1", actual: "Q-1", status: "PASS" },
    { group: "Quote creation", field: "Quote status at creation", actual: "Draft", status: "INFO" },
  ];
  const html = renderReportHtml(result(), [step("2", "Quote creation")], null, null, rows);
  assert.ok(html.includes("Quote status at creation"), "a measurement belongs in the table");
  assert.ok(html.includes("Quote exists"));
  // The group heading is the step's NAME — `Step 2 · …` would disagree with a card numbered by position.
  assert.equal(/Step 2 ·/.test(html), false, "the group is the name, and the id is in checks.json");
});

test("§4 — a lookup row shows no record Id while it passes, and the Id when it fails", () => {
  // Measured on a real report: a group of Key Validations rows was pairs of 18-character keys, which
  // tells a business reader nothing. The rule inverts the usual cost of readability — the row gets MORE
  // diagnostic when it fails, because that is when somebody has to go and look.
  const passing: CheckRow[] = [
    {
      group: "Account + Opportunity",
      field: "Opportunity is on the Account",
      expected: "TXX_A_Q1L_0728_101542_b7e2d4",
      actual: "TXX_A_Q1L_0728_101542_b7e2d4",
      status: "PASS",
    },
  ];
  const ok = renderReportHtml(result(), [step("1", "Account + Opportunity")], null, null, passing);
  assert.equal(/001[A-Za-z0-9]{12,}/.test(ok), false, "no record Id reaches a passing row");

  const failing: CheckRow[] = [
    {
      group: "Quote creation",
      field: "Quote is on the Opportunity",
      expected: "TXX_A_Q1L_0728_101542_b7e2d4",
      actual: "a different record (006ABCDEFGHIJKLMNO)",
      status: "FAIL",
    },
  ];
  const bad = renderReportHtml(result({ status: "failed" }), [step("2", "Quote creation")], null, null, failing);
  assert.ok(bad.includes("006ABCDEFGHIJKLMNO"), "and the Id is exactly what a failure must hand over");
});
