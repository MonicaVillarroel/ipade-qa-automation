// ══════════════════════════════════════════════════════════
// ── A finished flow, as the FROZEN report format ────────────
// ══════════════════════════════════════════════════════════
//
// The mapping lives HERE, in `rlm-run`, and that placement is the whole reason this file exists rather
// than a `toReport()` on the outcome or a helper inside `rlm-report`:
//
//   · `rlm-report` is tier 0 and may import nothing but `contracts`. Teaching it about `FlowOutcome`
//     (an `rlm-runtime` type) would give the most extractable asset in the repo an upward edge, which
//     is the one thing MODULE-MAP forbids it.
//   · `rlm-runtime` must not know a report format exists — it writes to orgs.
//
// `rlm-run` is the only tier that sees both. It owns a RUN, and a run's last act is its report.
//
// ── The layout is FROZEN, so nothing here invents one ──
//
// `docs/spec/report-format.md` governs it and `renderReportHtml` implements it: ONE renderer for both
// executors, where `method: "UI" | "API"` swaps executor labels and nothing else. So an API report and
// a UI report are visually identical by construction — which is the point, because a reader comparing
// them should be comparing RESULTS, not fighting two layouts.
//
// This file therefore does exactly one thing: turn what a flow produced into the shapes that renderer
// already reads (`step-results.json`, `cart-prices.json`), and write them where DATA-LAYOUT says
// (`custom/{client}/reports/{runId}/`).
//
// ── Why a step's status is not just "did it fail" ──
//
// A flow step carries many `ChainCheck`s and the report shows one card per step. Folding them needs a
// rule, and the honest one is:
//
//     any FAIL          → failed
//     ran, no FAIL      → passed
//     never ran         → skipped, WITH the reason
//
// `INFO` checks are neither: they are measurements a reader needs (the revenue kind, the residue step 12
// leaves, which approval branch was taken) and they must not silently become passes. They are rendered
// in the step's details, counted as neither, and that is deliberate — an INFO promoted to PASS would
// inflate a pass rate with rows nobody asserted.

import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PriceContext, PricedLine, ReportRenderFn, RunPersona } from "@rlm/contracts";
import { describeUndeclaredRead, type ChainCheck } from "@rlm/runtime";
import type { FlowOutcome } from "./flow";
import { beginRunResult } from "./run-result-store";

/** What the frozen renderer reads out of `step-results.json`. */
interface StepResult {
  step: string;
  name: string;
  status: "passed" | "failed" | "running" | "skipped";
  startedAt: number;
  durationMs: number;
  details?: string;
  error?: string;
  /**
   * Path to this step's screenshot. The frozen renderer reads exactly this key and embeds the image as a
   * data URI, so the report stays a single self-contained file.
   *
   * It was missing here, which made the whole per-step evidence chain a dead end: a UI step could take a
   * screenshot and nothing carried it. The renderer's slot has existed since the format was frozen.
   */
  screenshot?: string;
  /** One captioned frame per ACTION, in order — spec §6 amendment, 2026-07-31. */
  screenshots?: Array<{ label?: string; file: string }>;
  /**
   * Scenario fields this step read without declaring them — names only.
   *
   * Not a key the frozen renderer reads: it is here for whoever reads the FILE (a person completing a
   * step's `params`, a later slice deciding whether refusing is safe). The reader of the HTML meets the
   * same fact as an INFO row in Key Validations.
   */
  undeclaredReads?: string[];
}

/** What the frozen renderer reads out of `cart-prices.json`. */
export interface CartPricesFile {
  /**
   * `lineItems`, not `lines` — the renderer's own key. The first version wrote `lines`, the price
   * section silently rendered nothing, and the report looked merely incomplete rather than wrong.
   */
  //
  // `PricedLine` is the ONE shape for a priced line — it is also what a priced baseline freezes.
  // This used to be an independent inline copy of the same eight fields, which is how the report
  // and the baseline would have come to disagree about what a line is. `productName` is the
  // report's own addition: display only, never frozen, because a rename would then read as a
  // price regression.
  lineItems?: Array<PricedLine & { productName?: string }>;
  quoteTotal?: number;
  subtotal?: number;
  grandTotal?: number;
  /** The conditions each chosen product was priced under, by code — `priceContextsOf` (etalon.ts). */
  contexts?: Record<string, PriceContext>;
}

/**
 * A run's `cart-prices.json` as the priced figures a sweep carries per product — `{ lines, subtotal,
 * grandTotal }`. ONE projection: the runner returns it as `QuoteRunResult.prices`, and the UI Bulk route
 * rebuilds a child's outcome from the same file through the same function, so a product priced through the
 * browser can become a priced baseline exactly like one priced through the API.
 */
export function pricesOf(cart: CartPricesFile): {
  lines: PricedLine[];
  subtotal?: number;
  grandTotal?: number;
  contexts?: Record<string, PriceContext>;
} {
  return {
    lines: (cart.lineItems ?? []).map(({ productName: _display, ...line }) => line),
    ...(cart.subtotal != null ? { subtotal: cart.subtotal } : {}),
    ...(cart.grandTotal != null ? { grandTotal: cart.grandTotal } : {}),
    // Travels with the prices, so a sweep's outcome — and the etalon frozen from it — states its conditions.
    ...(cart.contexts ? { contexts: cart.contexts } : {}),
  };
}

/**
 * How a run's cleanup ended — a fact SEPARATE from the product verdict. A run can pass every check and still
 * leave records in the org; folding the two into one word either hides the leftovers or paints a correct
 * product red. So the verdict stays the product's, and this travels beside it in every outcome.
 */
export interface RunCleanupStatus {
  /** `cleaned` — the trail is finalised; `retained` — kept on purpose; `incomplete` — records may remain. */
  status: "cleaned" | "retained" | "incomplete";
  /** Ledger lines still open for the run — what `npm run cleanup --run <id>` would act on. */
  openLines?: number;
  /** Why cleanup did not finish, when it said. */
  error?: string;
}

export interface FlowReportInput {
  runId: string;
  /** How the run's cleanup ended. Written into `report.json` (the History and a sweep read it), not the page. */
  cleanup?: RunCleanupStatus;
  /**
   * A short, sequential, human-facing label — `TR0001`, `TR0002`, … — assigned by the ROUTE layer
   * (`rlm-infra/testrun`) once per top-level run. Absent for a bulk sweep's own per-product calls
   * (`skipHtml: true` on the same request) — the sweep's own summary carries the number instead, so
   * one sweep of 200 products does not consume 200 of them.
   */
  testRunNumber?: string;
  /** `custom/{client}/reports/{runId}` — from `paths.reportDir`, never assembled by hand. */
  reportDir: string;
  outcome: FlowOutcome;
  /** Which executor produced the run. The renderer swaps labels only. */
  method: "UI" | "API";
  /**
   * Path to the run's video, for a UI run.
   *
   * Only available once the browser has CLOSED — Playwright finalises the file on close — which is why the
   * caller finishes the browser before the report is written rather than after.
   */
  video?: string | null;
  org: string;
  /**
   * The commit the tool ran from. Same field as a sweep's `report.json` — one name for one fact. Absent before
   * 2026-10-27, which left a failed run unattributable to the code that produced it.
   */
  buildSha?: string | null;
  instanceUrl?: string;
  scenario?: string;
  quoteId?: string;
  quoteName?: string;
  productCode?: string;
  productName?: string;
  startedAt: number;
  durationMs: number;
  /** Present when the run ended on a throw — the report must say so rather than look merely short. */
  error?: string;
  /** The org ended the session mid-run: the report is neutral, not red. See `status` in the result. */
  interrupted?: boolean;
  /** The org's own classification, so the report never calls a demo org a sandbox. */
  environmentKind?: string;
  /** How the run reached the org, in one phrase. */
  transport?: string;
  /**
   * The Salesforce user this run acted as.
   *
   * Empty in every report until 2026-07-31, and the owner asked for it: a client-facing report that does not
   * say who created the records leaves a reader unable to find them or to know whose permissions applied.
   */
  author?: string;
  /**
   * WHO acted and who cleaned up. The whole record goes to `report.json`, where a later comparison and
   * the History read it; the page gets one formatted line, `runAs` (see `formatRunAs`).
   */
  persona?: RunPersona;
  /** How this run authenticated, in one phrase — supplied, because the renderer was GUESSING it. */
  auth?: string;
  /** One sentence for the closing banner — never a claim about a comparison this run did not make. */
  summary?: string;
  prices?: CartPricesFile;
  /**
   * The address the quote ended up bound to, already one line, with how it got there.
   *
   * In the report because of a question no section answered: which address did the quote END UP being
   * built with? The step checks assert it, but a reader should not have to scan 76 rows to
   * learn the one fact that identifies the quote.
   */
  quoteAddress?: string;
  /**
   * The LOCATIONS this run created recipients for — name beside address, one row each. Absent when the
   * run used none, which is a supported path here; the report then omits the section rather than
   * rendering an empty table that reads like a step which produced nothing.
   */
  locations?: readonly { name?: string; address: string; validated?: string }[];
  /**
   * Skip the HTML, keep the DATA.
   *
   * For a bulk sweep: 207 products used to mean 207 `report.html` files and nowhere to look, and the
   * owner's answer was "one html, not 100". The JSON stays — `report.json`, `checks.json` and
   * `cart-prices.json` are the evidence and the material a priced baseline is frozen from, and dropping
   * those to save a file would trade the run's record for tidiness. Only the rendering is skipped.
   */
  skipHtml?: boolean;
}

/**
 * What a step card says: NOTHING when it passed, and the failure in full when it did not.
 *
 * ── Why a passing card carries no prose at all ──
 *
 * It used to print `4 passed · 2 info` and then list the INFO rows. Every part of that was already
 * somewhere else: the counts are the right rail's pill, and Key Validations renders every measurement
 * once. So the card was a third copy of two facts, and it made a passing step three lines tall in a
 * section whose job is the TIMELINE — what ran, in order, how long.
 *
 * A reader scanning a green run wants to see the shape of the run. A reader on a failed one wants the
 * error, where they already are, without scrolling to a table. Those are different needs and only the
 * second one needs words.
 *
 * The INFO rows in particular were rendering HERE and in the table. Now the table only, which became
 * their single home the moment the cards emptied.
 *
 * Returns `""` and not a space: `render` must not emit an empty `step-details` div, because a styled
 * element with no content reads as unexplained spacing rather than as nothing to say.
 */
function summaryFor(checks: readonly ChainCheck[]): string {
  const fail = checks.filter((c) => c.status === "FAIL");
  if (!fail.length) return "";
  return fail
    .map((c) => `✗ ${c.what} — expected ${c.expected ?? "—"}, got ${c.actual ?? "—"}`)
    .join("\n");
}

/** One line per check, so a step card shows what was actually asserted rather than a verdict alone. */
function detailsFor(checks: readonly ChainCheck[]): string {
  return checks
    .map((c) => {
      const mark = c.status === "PASS" ? "✓" : c.status === "FAIL" ? "✗" : "·";
      const tail =
        c.status === "FAIL"
          ? ` — expected ${c.expected ?? "—"}, got ${c.actual ?? "—"}`
          : c.status === "INFO" && c.actual
            ? ` — ${c.actual}`
            : "";
      return `${mark} ${c.what}${tail}`;
    })
    .join("\n");
}

/**
 * Fold a flow's checks into one card per step, in the order the steps ran, then the skipped ones.
 *
 * Skipped steps ARE included, with their reason. Dropping them would make a five-step report of a
 * thirteen-step flow read as complete — the same dishonesty as a green PASS over axes nobody compared.
 */
export function stepResultsOf(outcome: FlowOutcome): StepResult[] {
  const byStep = new Map<string, ChainCheck[]>();
  for (const c of outcome.checks) {
    const list = byStep.get(c.step) ?? [];
    list.push(c);
    byStep.set(c.step, list);
  }

  const results: StepResult[] = outcome.timings.map((t) => {
    const checks = byStep.get(t.step) ?? [];
    const failures = checks.filter((c) => c.status === "FAIL");
    return {
      step: t.step,
      name: t.name,
      // An unfinished step is `running` — what it was doing when the run ended. The renderer already knows
      // that status, and it is none of the three the counts are made of, so a check that never completed is
      // not counted as passed and is not booked as a product failure either.
      status: t.unfinished ? "running" : failures.length ? "failed" : "passed",
      startedAt: t.startedAt,
      durationMs: t.durationMs,
      // ── The renderer wants a NAME, not a path, and the difference is silent ──
      //
      // `imgDataUri` does `join(reportDir, name)`, so an ABSOLUTE path produces `/reports/<id>/Users/…`
      // and simply fails to read — leaving the step card with no image and no complaint. Measured: the
      // first UI report looked as though it carried a screenshot because the one embedded PNG it did
      // contain was the wordmark. Reduced to a basename here, where `reportDir` is known.
      ...(t.screenshot ? { screenshot: basename(t.screenshot) } : {}),
      // Basenames for the same reason: the renderer joins them onto the report directory.
      ...(t.screenshots?.length
        ? { screenshots: t.screenshots.map((sh) => ({ ...sh, file: basename(sh.file) })) }
        : {}),
      // A one-line summary now, not every check: Key Validations carries them as a table, and a step
      // card repeating all of it made the timeline unreadable.
      ...(t.unfinished
        ? { details: "did not finish — the org ended the session while this step's check was being made again" }
        : checks.length
          ? { details: summaryFor(checks) }
          : {}),
      ...(failures.length
        ? {
            error: failures
              .map((c) => `${c.what}: expected ${c.expected ?? "—"}, got ${c.actual ?? "—"}`)
              .join("; "),
          }
        : {}),
    };
  });

  // A step that failed mid-run has no timing row (the runner throws before recording one), so its
  // checks would vanish from the report — exactly the step a reader most wants to see.
  const timed = new Set(outcome.timings.map((t) => t.step));
  for (const [step, checks] of byStep) {
    if (timed.has(step)) continue;
    const failures = checks.filter((c) => c.status === "FAIL");
    results.push({
      step,
      name: `step ${step}`,
      status: failures.length ? "failed" : "passed",
      startedAt: Date.now(),
      durationMs: 0,
      details: detailsFor(checks),
      ...(failures.length
        ? { error: failures.map((c) => `${c.what}: expected ${c.expected ?? "—"}, got ${c.actual ?? "—"}`).join("; ") }
        : {}),
    });
  }

  for (const [step, why] of Object.entries(outcome.skipped)) {
    results.push({
      step,
      name: `step ${step}`,
      status: "skipped",
      startedAt: 0,
      durationMs: 0,
      details: `○ not run — ${why}`,
    });
  }

  // Filed against the row of the step that made the read. A step can be skipped by its own `applicable`
  // and still have read the scenario to decide that, so the skipped rows above are candidates too.
  //
  // A read whose step has NO row — the step threw or was interrupted before it was timed or checked — gets
  // a row of its own, so the record is never dropped for want of somewhere to put it. Its status is
  // `running`: that is what the step was doing when the run ended, it is a status the renderer already
  // knows, and it is none of the three the counts are made of — so passed / failed / skipped do not move.
  for (const r of outcome.undeclaredReads ?? []) {
    let row = results.find((x) => x.step === r.id);
    if (!row) {
      row = {
        step: r.id,
        name: `step ${r.id}`,
        status: "running",
        startedAt: 0,
        durationMs: 0,
        details: "did not finish — the run ended while this step was running",
      };
      results.push(row);
    }
    row.undeclaredReads = [...(row.undeclaredReads ?? []), r.name];
  }

  return results;
}

export interface WrittenReport {
  dir: string;
  /** Absent when `skipHtml` asked for data only. */
  html?: string;
  json: string;
  /** Counts as the report itself computes them, so a caller cannot disagree with its own report. */
  passed: number;
  failed: number;
  skipped: number;
}

/**
 * The video as a data URI, or `null`.
 *
 * The frozen renderer drops its `video` argument straight into `src`, so a filesystem path would produce a
 * report that only plays on the machine that made it — and not at all once the HTML is emailed, which is
 * the whole reason the format embeds its evidence. Read and inlined here, where the path is known.
 *
 * Best-effort: a run whose recording cannot be read still deserves its report.
 */
function videoDataUri(path?: string | null): string | null {
  if (!path) return null;
  try {
    return `data:video/webm;base64,${readFileSync(path).toString("base64")}`;
  } catch {
    return null;
  }
}

/**
 * Write the run's report through the run-result store: the files the renderer reads, `report.json` and
 * `report.html` — each whole (atomic) — and then `published.json`, which is what makes it a result.
 *
 * `report.json` is written before the HTML and the result is published even when rendering throws — a
 * machine-readable result must survive a rendering bug, because a report that fails to render should not
 * also lose the run. The throw still reaches the caller, which reports it; the manifest then simply lists
 * no `report.html`, so nothing offers a link to a page that was never written.
 */
export function writeFlowReport(
  input: FlowReportInput,
  render: ReportRenderFn,
): WrittenReport {
  const { reportDir } = input;
  const out = beginRunResult(reportDir);

  const steps = stepResultsOf(input.outcome);
  const passed = steps.filter((s) => s.status === "passed").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const skipped = steps.filter((s) => s.status === "skipped").length;

  out.json("step-results.json", steps);
  // EVERY undeclared read, complete — step key, door, field, method — on every path that writes a report.
  // `step-results.json` carries the names on the rows that exist; this file does not depend on a row
  // existing, so an interrupted step's reads are here too. Always written, so "none" is a file saying `[]`
  // and not a file that might have failed to appear. Written beside the store's own files: `publish()` lists
  // whatever is in the directory, so the manifest names it.
  writeFileSync(
    join(reportDir, "undeclared-reads.json"),
    JSON.stringify(input.outcome.undeclaredReads ?? [], null, 2),
  );

  // Every check as its own row, grouped by the step that made it. This is what Key Validations renders:
  // a step's prose drops the expected/actual pair for every row that passed, which is most of them, and
  // a green report nobody can audit is the thing this project keeps refusing to ship.
  const stepName = new Map(input.outcome.timings.map((t) => [t.step, t.name]));
  const checkRows = input.outcome.checks.map((c) => ({
    // ── The step's NAME, without `Step {id}` in front of it ──
    //
    // The cards are numbered by position now, so a group reading `Step 5 · Products on the quote` beside
    // a card numbered `3` disagrees with itself on the same page — and the number that would have to
    // win is the one the reader cannot use. The name is the part that means something to them; the id
    // stays on every row of `checks.json` below, which is where it is needed.
    group: (stepName.get(c.step) ?? `Step ${c.step}`).trim(),
    field: c.what,
    ...(c.expected !== undefined ? { expected: c.expected } : {}),
    ...(c.actual !== undefined ? { actual: c.actual } : {}),
    status: c.status,
    // Carried into `checks.json` so the artifact records WHO decided each row, and so the split below
    // can be audited after the fact rather than only observed in the HTML.
    ...(c.decidedBy ? { decidedBy: c.decidedBy } : {}),
    // The step id, kept explicitly now that `group` no longer spells it. A developer reading this file
    // must not have to map a name back to an id.
    step: c.step,
  }));
  // ── Undeclared scenario reads, as INFO rows — AFTER the checks, and never among them ──
  //
  // An observation about a step's declaration, not a check of the org: it is appended to the ROWS the
  // artifact and the page show and to nothing that counts. The step's status, the passed/failed totals
  // and the verdict are all computed from `outcome.checks`, which these never enter — and the renderer
  // already keeps INFO out of its success rate.
  for (const r of input.outcome.undeclaredReads ?? []) {
    checkRows.push({
      group: (stepName.get(r.id) ?? `Step ${r.id}`).trim(),
      field: describeUndeclaredRead(r),
      actual: "the run was not affected — add the field to the step's params",
      status: "INFO",
      step: r.id,
    });
  }
  out.json("checks.json", checkRows);

  // ── STATE A THING ONCE — what Key Validations renders, and what it does not ──
  //
  // Key Validations carries every comparison the PLATFORM decided and every measurement. A row marked
  // `decidedBy: "test"` is neither: it compares a value this run typed against itself — the tool sent a
  // name, read it back, the org echoed it. While that passes it is a FACT about the deal, and a fact
  // belongs in Test Data; repeating it here pads the one table a person is meant to read.
  //
  // The filter is on the RENDER only. `checks.json` above keeps every row, so nothing is lost from the
  // artifact — this decides where a reader meets it, not whether it was made.
  //
  // A FAILING one comes straight back, and that is why the flag is declared and not inferred: it is the
  // `fill()` scar, where a page showed a value the save had dropped and the echo was the only evidence
  // the input reached the org. When it fails it is the most diagnostic row on the page.
  const validationRows = checkRows.filter((r) => !(r.decidedBy === "test" && r.status === "PASS"));
  if (input.prices) {
    out.json("cart-prices.json", input.prices);
  }

  const result = {
    runId: input.runId,
    ...(input.testRunNumber ? { testRunNumber: input.testRunNumber } : {}),
    artifactsDir: reportDir,
    // WHOSE run, as a machine id — what History, the bin and a report URL decide ownership on (the dashboard's
    // `reportOrgOf`). `sandbox` carries the same value for the renderer and for every reader written before this.
    org: input.org,
    sandbox: input.org,
    method: input.method,
    // Three states, not two. An INTERRUPTED run has an `error` — the session refusal — and would
    // otherwise render as `failed`: a red TEST FAILED banner over an event the org caused, which is
    // exactly the training-people-to-ignore-red outcome the verdict exists to avoid.
    status: input.interrupted ? "interrupted" : failed || input.error ? "failed" : "completed",
    startedAt: input.startedAt,
    durationMs: input.durationMs,
    ...(input.instanceUrl ? { instanceUrl: input.instanceUrl } : {}),
    ...(input.quoteId ? { quoteId: input.quoteId } : {}),
    ...(input.quoteName ? { quoteName: input.quoteName } : {}),
    ...(input.productCode ? { productCode: input.productCode } : {}),
    ...(input.productName ? { productName: input.productName } : {}),
    // The FILENAME only, never the absolute path: the path recorded here is from the machine that ran
    // the test, and a bulk sweep's combined report reads this back on whatever machine renders IT —
    // the same reason `artifactsDir` gets rewritten rather than trusted verbatim (see `bulk.ts`). A
    // reader who has this run's own `artifactsDir` already has everything needed to find the file.
    ...(input.video ? { video: basename(input.video) } : {}),
    ...(input.error ? { error: input.error } : {}),
    ...(input.environmentKind ? { environmentKind: input.environmentKind } : {}),
    ...(input.transport ? { transport: input.transport } : {}),
    ...(input.author ? { author: input.author } : {}),
    ...(input.persona ? { runAs: formatRunAs(input.persona, input.author) } : {}),
    ...(input.auth ? { auth: input.auth } : {}),
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.quoteAddress ? { quoteAddress: input.quoteAddress } : {}),
    ...(input.locations?.length ? { locations: input.locations } : {}),
  };

  // Machine-readable first: it carries the scenario and the raw checks, which the HTML summarises.
  const jsonPath = out.record({
    ...result,
    ...(input.buildSha ? { buildSha: input.buildSha } : {}),
    ...(input.scenario ? { scenario: input.scenario } : {}),
    ...(input.persona ? { persona: input.persona } : {}),
    ...(input.cleanup ? { cleanup: input.cleanup } : {}),
    counts: { passed, failed, skipped },
    ran: input.outcome.ran,
    skippedReasons: input.outcome.skipped,
    checks: input.outcome.checks,
  });

  let htmlPath: string | undefined;
  try {
    if (!input.skipHtml) {
      // The video was hardcoded `null` here for the whole life of this function — so the frozen report's
      // video slot existed and nothing could ever fill it. A UI run's recording is its single most useful
      // artifact for a reader who was not watching, which is what made the omission worth finding.
      htmlPath = out.html(render(result, steps, input.prices ?? null, videoDataUri(input.video), validationRows));
    }
  } finally {
    // Published in `finally`: a render that throws must not leave the run's record unpublished. Every
    // data file above is already on disk, so the manifest's claim is true either way.
    out.publish({ kind: "flow", runId: input.runId });
  }

  return {
    dir: reportDir,
    ...(htmlPath ? { html: htmlPath } : {}),
    json: jsonPath,
    passed,
    failed,
    skipped,
  };
}

/**
 * The Environment card's `Run as` line — `QA Sales Rep · qa.seller@example.com · cleanup QA Admin`.
 *
 * It takes Author's place on the page (spec §3, decided 2026-09-24) and keeps the username inside it,
 * because the username is what a reader types into the org to find the records. The role's label
 * leads because it is what the report is FOR: "as the seller" is the question, the login is the
 * evidence. An identity the org did not confirm says so rather than printing an expectation as fact.
 */
export function formatRunAs(persona: RunPersona, author?: string): string {
  const name = (p: { id: string; label?: string }) => p.label ?? (p.id === "default" ? "" : p.id);
  const who = (p: { id: string; label?: string; username?: string; verified: boolean }, fallback?: string) =>
    [name(p), p.verified ? p.username : fallback ? `${fallback} (not verified)` : "identity not verified"]
      .filter(Boolean)
      .join(" · ");
  const acting = who(persona, author);
  return persona.cleanup ? `${acting} · cleanup ${name(persona.cleanup) || persona.cleanup.username || persona.cleanup.id}` : acting;
}
