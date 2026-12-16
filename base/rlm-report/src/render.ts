// ══════════════════════════════════════════════════════════════════
// ── The Standard Test Report — frozen TS reference (ih-format) ──
// ══════════════════════════════════════════════════════════════════
//
// Copy this file into a project that ships its own Node/Express/Electron tool.
// Format contract: ../report-format.md — read it BEFORE touching this file.
//
// Adaptation points (the ONLY things to change per project):
//   - the CONSTANTS block below (tool name, application label, default sandbox)
//   - config-card rows in renderReportHtml (add Region/Technology/Address etc.)
//   - the footer PASS/FAIL explanation sentences
// Everything else — section order, CSS, gradients, components — is frozen.
//
// Builds ONE self-contained HTML document for a test run: gradient header +
// time pills, summary banner + stat grid, Test Configuration, 🎥 Test Recording
// (video), Test Steps Execution (per-step screenshots), Key Validations (cart
// pricing), footer. Screenshots + video are base64-embedded so the .html is
// portable/shareable.
//
// Reads from <artifactsDir>: step-results.json, cart-prices.json, video.webm,
// and the per-step *.png screenshots referenced by step-results.

import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

// ── Branding — the only per-project adaptation point ────────────────
// In the reference these are module constants. Here they are DATA, because a constant
// holding a client's tool name would be a client fact frozen into Zone A (hard rule #1).
// The engagement supplies its own via the result object; the base ships a neutral default
// so a fresh org renders before anyone configures anything.
export interface ReportBranding {
  /** Shown in the header meta line and the generated footer. */
  toolName: string;
  /** "Application" row of the Environment config card. */
  application: string;
  /** Fallback when a run does not name its sandbox. */
  defaultSandbox: string;
}

/**
 * The three verdict gradients, from the format spec's own table. `neutral` exists because a
 * comparison has a third outcome a quote test does not: "no baseline" or "nothing was comparable"
 * must render as neither PASS nor FAIL — reporting it either way is a claim we did not earn.
 */
export const GRADIENT = {
  pass: "linear-gradient(135deg,#0d7c66 0%,#34C759 100%)",
  fail: "linear-gradient(135deg,#b3261e 0%,#FF3B30 100%)",
  neutral: "linear-gradient(135deg,#5a5a5d 0%,#86868B 100%)",
} as const;

export const DEFAULT_BRANDING: ReportBranding = {
  toolName: "RLM QA Tool",
  application: "Revenue Cloud (native RLM)",
  defaultSandbox: "sandbox",
};

interface StepRecord {
  step: string;
  name: string;
  status: "passed" | "failed" | "running" | "skipped";
  startedAt: number;
  durationMs: number;
  screenshot?: string;
  /**
   * A captioned sequence, one entry per ACTION — spec §6 amendment, 2026-07-31.
   *
   * Rendered instead of `screenshot` when present. `screenshot` stays supported because the API path and
   * every earlier run write it, and a frozen format that breaks its own history is not frozen.
   */
  screenshots?: Array<{ label?: string; file: string }>;
  details?: string;
  error?: string;
  /** Seconds into the video at which this step starts. Rendered as a link that plays the video from there. */
  videoAt?: number;
}

/** The id of a check group's heading row in Key Validations, so a verdict elsewhere can link to its proof. */
export const groupAnchor = (group: string): string => `grp-${group.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;

interface CartLine {
  productName?: string;
  productCode?: string;
  quantity?: number;
  unitPrice?: number;
  listPrice?: number;
  /**
   * The NEGOTIATED price. Present when a discount or adjustment moved the line off list, and then it
   * is what "expected" means — see `validations`.
   */
  netUnitPrice?: number;
  totalPrice?: number;
  /** ISO code for display. Absent → the `$` default; see `money`. */
  currencyIsoCode?: string;
}
interface CartPrices {
  productCode?: string;
  productName?: string;
  quoteTotal?: number;
  baselineTotal?: number | null;
  status?: string; // PASS | REGRESSION | INFO
  lineItems?: CartLine[];
}

export interface UiReportResult {
  /** Per-engagement branding; DEFAULT_BRANDING when omitted. */
  branding?: ReportBranding;
  runId: string;
  /**
   * A short, sequential, human-facing label — `TR0001`, `TR0002`, … — one per TOP-LEVEL run (a
   * single API/UI test, or a whole bulk sweep). Absent on a bulk sweep's individual product bodies
   * and on any run from before this field existed; the header simply omits the segment then.
   */
  testRunNumber?: string;
  artifactsDir: string;
  sandbox: string;
  instanceUrl?: string;
  quoteId?: string;
  quoteName?: string;
  productName?: string;
  productCode?: string;
  author?: string;
  /**
   * `QA Sales Rep · qa.seller@example.com · cleanup QA Admin` — WHO acted, as a role, with the login
   * and the cleanup identity. When present it takes Author's row (spec §3); absent → Author, as before.
   */
  runAs?: string;
  /** How this run authenticated, in one phrase. Supplied by the run — see the Auth row below. */
  auth?: string;
  durationMs?: number;
  startedAt?: number; // Unix ms
  status?: "completed" | "failed" | "interrupted" | string;
  error?: string;
  /**
   * Which executor produced the run. Swaps header/config/footer labels only —
   * the ENTIRE layout is shared so UI and API reports look identical.
   * Defaults to "UI".
   */
  method?: "UI" | "API";
  /**
   * What the org actually IS, in the org's own terms — e.g. "Demo / trial", "Sandbox", "Scratch".
   *
   * The report used to print "<NAME> Sandbox" unconditionally, and on this engagement's org that was
   * simply FALSE: the write gate reads `IsSandbox false` with a trial expiry, which is why it demands a
   * stated reason before permitting a write at all. A report that calls a client-facing demo org a
   * sandbox overstates the safety of everything it describes. Omitted → the environment row shows the
   * name alone rather than a claim.
   */
  environmentKind?: string;
  /**
   * How this run reached the org, in one phrase. The API report hardcoded "REST Composite (place
   * graph)" — a transport this tool does not use. Omitted → the row is left out rather than guessed.
   */
  transport?: string;
  /**
   * One sentence for the closing banner. It used to be hardcoded to "line price matches the frozen
   * baseline", which claimed a comparison that a flow run never performs. A report must not assert an
   * assertion nobody made. Omitted → the banner states the verdict and nothing more.
   */
  summary?: string;
  /**
   * What this run's Key Validations rows ARE, plural and capitalised — e.g. `"Quotes"`.
   *
   * Drives the summary banner and the first stat together, so they cannot disagree: `ALL QUOTES
   * PASSED` over `Quotes Passed 3/3`. A bulk run's rows are quotes; a comparison's are checks, which
   * is the default. §2 of the format contract.
   */
  checkUnit?: string;
  /**
   * The postal address the quote ended up bound to, already one line. Rendered as a Test Data row —
   * §3's adaptation points name "Address" as a sanctioned addition, so this is the format's own hook.
   */
  quoteAddress?: string;
  /**
   * The LOCATIONS the run created recipients for — one row each, name beside address.
   *
   * Structured rather than pre-joined, because the name is what ties a row to its check: step 3
   * asserts `location "Example HQ" address`, and a card showing only the address leaves a reader
   * with a failing check they cannot place. It renders as its own section (spec §8, optional
   * extension) rather than a Test Data row: at 50 sites a single row is a wall of text.
   *
   * A DIFFERENT fact from `quoteAddress`: locations say where service is delivered, the quote
   * address says which postal address the quote belongs to. A run can carry one, both or neither.
   *
   * One word for one thing — "location". The org's own `RecipientType` picklist value is `Location`,
   * the reference document says locations, and the UI says locations; this report said "Sites" while
   * its own checks said `site` and the object is a `QuoteLineItemRecipient`. Four words, one concept.
   */
  locations?: readonly { name?: string; address: string; validated?: string }[];
  /**
   * What kind of report this is, for the header title: `Story`, `Scenario`, `Org check`. Omitted → the
   * quote-flow wording (`CPQ UI` / `CPQ API`), unchanged.
   */
  reportKind?: string;
  /** The header's second line: what was tested, in the test's own words. Omitted → the product line. */
  subtitle?: string;
  /** The summary banner's text when the run did not simply pass, e.g. `NOT PASSED: AC2 (PARTIAL)`. */
  verdictLabel?: string;
  /** Extra rows of the Test Data card: label and value, both plain text. */
  testData?: readonly (readonly [string, string])[];
  /** The acceptance criteria with what was found for each and its verdict. Rendered before the steps. */
  acceptance?: readonly { id: string; text: string; result?: string; verdict: string; link?: string }[];
  /** What the run found, one entry per finding (not per failed check), with its class. */
  findings?: readonly { title: string; text: string; kind: "FAIL" | "INFO" | string; ac?: string; link?: string; queryLinks?: readonly string[] }[];
  /**
   * The queries the run kept as evidence, each with what the org answered. Inside the page, so that a report
   * sent as one file carries the org's own answers and not only their names.
   */
  queries?: readonly { name: string; query: string; takenUtc?: string; rows: readonly Record<string, unknown>[] }[];
  /** What the run did not test, and why. */
  notTested?: readonly { what: string; why: string }[];
}

/**
 * One comparison a run made. Rendered as a numbered row in Key Validations.
 *
 * Taken from `sf-cpq-qa/tools/report/render.mjs` — its Key Validations table is a generalisation of
 * this format's §7, which describes only a PRICE table. Every check carries what was expected and what
 * was found, and dropping that for passing rows (which is what stuffing them into a step's prose did)
 * throws away the evidence that makes a green report worth reading.
 */
export interface CheckRow {
  /** Group heading — for a flow run, the step; for a comparison, the dimension. */
  group: string;
  field: string;
  /**
   * Make the field a LINK to another report — a bulk sweep's summary is one file, and its rows point
   * at each product's own full report so a reader jumps straight to the one that failed.
   *
   * A URL rather than raw HTML, deliberately. The format's rule is that everything goes through
   * `esc()` with raw markup only by explicit per-row opt-in; an opt-in for a HREF keeps the escaping
   * intact, where an opt-in for arbitrary HTML would hand every caller an injection point.
   */
  link?: string;
  expected?: string;
  actual?: string;
  status: "PASS" | "FAIL" | "INFO" | string;
}

/** Report inputs already resolved (steps/prices/video decoded). */
export type { StepRecord as ReportStep, CartPrices as ReportPrices };

export const esc = (s: unknown): string =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

function readJson<T>(dir: string, file: string): T | null {
  const p = join(dir, file);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as T;
  } catch {
    return null;
  }
}
function readDataUri(path: string, mime: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
  } catch {
    return null;
  }
}
function imgDataUri(dir: string, name?: string): string | null {
  if (!name) return null;
  const p = join(dir, name);
  const mime = /\.jpe?g$/i.test(extname(p)) ? "image/jpeg" : "image/png";
  return readDataUri(p, mime);
}

/**
 * The video as a data URI, or `null` — resolved against `dir` rather than trusting a stored absolute
 * path, the same reason `imgDataUri` takes a directory: a path recorded by the machine that ran the
 * test is not necessarily valid on the machine rendering the report (a bulk sweep's combined report
 * is exactly this case — `bulk.ts` rewrites `artifactsDir` to the CHILD's own directory for the same
 * reason before this ever runs).
 *
 * Exported for `bulk-report.ts` (N runs folded into one file), which had no way to embed a video at
 * all — its sections passed `null` unconditionally.
 *
 * `flow-report.ts` keeps its own near-identical copy and that is NOT an oversight to tidy up: it
 * lives in `rlm-run` (tier 3), which may not import `rlm-report` (tier 0) — the same law that makes
 * `bulk.ts` take its renderer as an injected `renderBulkHtml` rather than importing one. The two also
 * differ in contract: that one takes the absolute path a single run recorded, this one resolves a
 * FILENAME against a directory, because a bulk report is rendered where the run may not have happened.
 * Adding the import to share them would fail `npm run dep:check`.
 *
 * Best-effort: a run whose recording cannot be read still deserves its report.
 */
export function videoDataUri(dir: string, name?: string | null): string | null {
  if (!name) return null;
  return readDataUri(join(dir, name), "video/webm");
}

/**
 * The IdeaHelix wordmark, base64-embedded so a saved report stays self-contained.
 *
 * ── Why this is allowed in Zone A, and it is not an exception ──
 *
 * The leak gate bans a CLIENT's facts here. This is OUR mark: the report says who produced it, the
 * same way `brand.toolName` already does. A client's logo would belong in Zone B — and per
 * `spec/ui-design-system.md` a customer brand accent is confined to the welcome screen anyway.
 *
 * ── Embedded, never linked ──
 *
 * A report is one HTML file that must open from a download folder, from an email attachment and in
 * print. An `<img src>` pointing at the server would render a broken image everywhere except the
 * tab it was generated in — which is the same self-containment rule the screenshots already follow.
 *
 * Missing file → empty string, never a throw. A report is the artifact of a run that may have
 * failed; losing it because a decorative asset moved would be the worst possible trade.
 */
function brandLogo(): string {
  const uri = readDataUri(join(__dirname, "..", "assets", "ideahelix-logo.png"), "image/png");
  if (!uri) return "";
  // 48px tall, width auto — the aspect is ~1.7:1 and the mark is a transparent PNG, so it sits on
  // the verdict gradient without a tile. Height fixed rather than width so the header's own padding
  // keeps working when the wordmark is replaced by a wider or narrower one.
  return `<img class="hdr-logo" src="${uri}" alt="IdeaHelix" />`;
}

/**
 * Currency for display. Blank stays blank: an empty cell is honest, "$" is not.
 *
 * Taken from `sf-cpq-qa/tools/report/humanize.mjs`, and the scar recorded there applies to this
 * tool directly: a live multi-currency org priced the same product at 30.95 USD and 7777 CAD, and
 * rendering either as "$…" states a currency the number does not have. The org this was built on has two price books —
 * one per currency — so a hardcoded "$" was a defect waiting for the first run in the second currency.
 *
 * USD (or unknown, where "$" is the established default) renders "$x"; anything else renders "x CCY"
 * and says which one.
 */
export function money(v: unknown, currency?: string): string {
  if (v === null || v === undefined || v === "") return "";
  const str = String(v);
  const ccy = currency ? String(currency).toUpperCase() : "";
  if (ccy && ccy !== "USD") return /\s[A-Z]{3}$/.test(str) ? str : `${str} ${ccy}`;
  return /^\$/.test(str) ? str : "$" + str;
}

export function fmtDuration(ms?: number): string {
  if (typeof ms !== "number" || ms < 0) return "—";
  // sub-10s gets a decimal: with per-action steps most are fractions of a second,
  // and rounding those to "0s" reads like a missing measurement.
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}
export function fmtTime(d: Date): string {
  return d.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
}
export function fmtDate(d: Date): string {
  return d.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

// UI path: read the run's artifacts from disk, then render. (API path builds the
// steps/prices in-memory and calls renderReportHtml directly.)
export function buildReportHtml(result: UiReportResult): string {
  const dir = result.artifactsDir;
  const steps = readJson<StepRecord[]>(dir, "step-results.json") ?? [];
  const prices = readJson<CartPrices>(dir, "cart-prices.json");
  const video = readDataUri(join(dir, "video.webm"), "video/webm");
  const checks = readJson<CheckRow[]>(dir, "checks.json") ?? [];
  return renderReportHtml(result, steps, prices, video, checks);
}

/**
 * The single renderer used by BOTH executors. `method` (UI|API) swaps only the
 * executor labels; every section (header, pills, stat grid, Test Configuration,
 * video, per-step cards, Key Validations, footer) is shared so the two reports
 * are visually identical. API runs pass no video and screenshot-less steps —
 * those sections omit themselves gracefully.
 */
export function renderReportHtml(
  result: UiReportResult,
  steps: StepRecord[],
  prices: CartPrices | null,
  video: string | null,
  checks: CheckRow[] = [],
): string {
  // The document shell, and the ONLY place it is written. `reportTitle` and `renderReportBody` are
  // the two halves it composes; a bulk report reuses the body N times under one shell, which is why
  // the split exists at all. Output is unchanged for every existing caller — same string, same order.
  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1.0"/>\n` +
    `<title>${esc(reportTitle(result))}</title>\n` +
    `<style>${css()}</style></head><body>` +
    renderReportBody(result, steps, prices, video, checks) +
    `</body></html>`
  );
}

/** The `<title>` for a single run's report — derived from the same two facts the header uses. */
export function reportTitle(result: UiReportResult): string {
  const kind = result.method === "API" ? "API" : "UI";
  const brand = result.branding ?? DEFAULT_BRANDING;
  const sandboxUpper = (result.sandbox || brand.defaultSandbox).toUpperCase();
  const testId = result.runId.replace(/^(ui-?(test|quote-cart)?|api|run)[-_]?/i, "TC_");
  return `Salesforce ${sandboxUpper} ${kind} Test Report — ${testId}`;
}

/**
 * The report itself — `<div class="page">` … `</div>`, with no document shell around it.
 *
 * Extracted so a BULK report can hold one of these per product under a single shell and a single
 * copy of the stylesheet. Concatenating whole documents would have produced N `<html>` elements and
 * N copies of the CSS, which is not a document a browser is required to render sensibly.
 *
 * Nothing inside changed. That is the point: every per-product section of a bulk report is the frozen
 * format produced by the frozen renderer, not a summary of it that could drift from the real thing.
 */
export function renderReportBody(
  result: UiReportResult,
  steps: StepRecord[],
  prices: CartPrices | null,
  video: string | null,
  checks: CheckRow[] = [],
  /**
   * Container-level choices, for a body that is going INSIDE something — today, a bulk file.
   *
   * An options object rather than a growing positional tail: two of these already existed as ideas
   * and a third would make the call site unreadable. Every field is off by default, so a single run's
   * report is byte-for-byte what it was.
   */
  opts: {
    /**
     * An `id` for the Key Validations section, so something outside can link back to it.
     *
     * A bulk file holds N bodies and every one renders that section — putting the id on all of them
     * would emit N duplicate ids, making the target ambiguous. Only the SUMMARY gets it.
     */
    checksAnchor?: string;
    /**
     * Leave out Test Configuration (§3).
     *
     * For the SUMMARY of a bulk file only, and the owner's call: every product section below carries
     * the same Environment card — same org, same transport, same auth — so the summary's copy is the
     * first of N+1 identical cards. Omitted there, kept everywhere it says something new.
     */
    omitConfig?: boolean;
  } = {},
): string {
  const { checksAnchor, omitConfig } = opts;
  const dir = result.artifactsDir;
  const isApi = result.method === "API";
  const execLabel = isApi ? "API (Place Sales Transaction)" : "UI (Playwright)";
  const kind = isApi ? "API" : "UI";

  const total = steps.length;
  const passed = steps.filter((s) => s.status === "passed").length;
  const failed = steps.filter((s) => s.status === "failed").length;

  // ── The stat grid counts CHECKS when the run recorded them, and steps otherwise ──
  //
  // A step is a container; the assertions are the checks. "10/10 steps" hides whether that was 12
  // assertions or 76. And INFO rows are EXCLUDED FROM THE DENOMINATOR: they were measured, not
  // asserted, so counting them as passes inflates the rate with rows nobody compared. When nothing is
  // comparable the rate is "—", never a misleading 100 %.
  // (Both rules taken from `sf-cpq-qa/tools/report/render.mjs`; see `CheckRow`.)
  const cPass = checks.filter((c) => c.status === "PASS").length;
  const cFail = checks.filter((c) => c.status === "FAIL").length;
  // INFO rows are counted only to be EXCLUDED — `denom` is passes plus failures, never the total. The
  // count itself had a stat tile and no longer does (four stats, §2); the rows are still in the table.
  const byCheck = checks.length > 0;
  const denom = byCheck ? cPass + cFail : total;
  const num = byCheck ? cPass : passed;
  const rate = denom ? Math.round((num / denom) * 100) : null;
  // ── TR0005 — a sweep where nothing failed still banners FAILED, when nothing was comparable ──
  //
  // An API bulk sweep against an org with no priced baseline frozen yet correctly marks every row
  // INFO — a price nobody could compare against an etalon must not overclaim a match. But that made
  // `cPass = cFail = 0`, so `denom` (their sum) was 0 too, and `cFail === 0 && denom > 0` needs the
  // SECOND half to be true — which a zero denominator never is. The result: every product actually
  // passed, `counts.failed` was 0, and the banner still read TEST FAILED, because "nothing was
  // comparable" and "something failed" collapsed onto the same `false`.
  //
  // The caller already knows the real answer. `result.status` is computed from the run's own
  // accounting BEFORE any of this (`flow-report.ts`'s `failed || input.error`, `bulk.ts`'s
  // `counts.failed || counts.crashed`) — never from these check rows — so it is trusted first and
  // the check/step arithmetic above is a fallback for the rare input that omits it (a defensive
  // path, not the one any real report writer takes).
  const isPass = result.status
    ? result.status === "completed"
    : byCheck
      ? cFail === 0 && denom > 0
      : failed === 0 && total > 0;

  // ── Neither pass nor fail: the org ended the session and the run never reached a verdict ──
  //
  // The two-state banner had to become three for the same reason STOPPED needed its own class: a red
  // TEST FAILED over an infrastructure event is a report that says the product is broken when nothing
  // about the product was measured. The neutral gradient and the `stop` banner class already exist and
  // are reused — inventing a colour here would be inventing a design (hard rule #5).
  const isInterrupted = result.status === "interrupted";
  // A run in which nothing was checked is neither. It was sent as "completed" and rendered "ALL CHECKS PASSED"
  // over a page with no passed check (review, 2026-12-03). It gets the neutral banner the interrupted run has,
  // with the caller's own words.
  const isInfo = result.status === "info";

  // ── The unit noun: what this run's ROWS are ──
  //
  // §2 makes it data-driven — checks for a run whose rows are comparisons, steps for one whose rows
  // are steps. A bulk run's rows are QUOTES, one per product, and calling them "checks" tells a
  // reader the count is of assertions when it is of quotes. So the caller may name them, the same
  // licence the comparison report's SUBJECT already has. Absent → "Checks", unchanged for everyone.
  const unitPlural = byCheck ? (result.checkUnit ?? "Checks") : "Steps";

  const grad = isInterrupted || isInfo ? GRADIENT.neutral : isPass ? GRADIENT.pass : GRADIENT.fail;
  const brand = result.branding ?? DEFAULT_BRANDING;
  const sandboxUpper = (result.sandbox || brand.defaultSandbox).toUpperCase();
  const testId = result.runId.replace(
    /^(ui-?(test|quote-cart)?|api|run)[-_]?/i,
    "TC_",
  );

  const start = result.startedAt ? new Date(result.startedAt) : null;
  const dur = result.durationMs ?? 0;
  const startStr = start ? fmtTime(start) : "—";
  const endStr = start && dur ? fmtTime(new Date(start.getTime() + dur)) : "—";
  const dateStr = start ? fmtDate(start) : "—";

  const lightning = (result.instanceUrl || "").replace(
    ".my.salesforce.com",
    ".lightning.force.com",
  );
  const quoteUrl =
    result.quoteId && lightning
      ? `${lightning}/lightning/r/Quote/${result.quoteId}/view`
      : "";

  return `<div class="page">

<header class="hdr" style="background:${grad}">
  ${brandLogo()}
  <div class="hdr-title">Salesforce ${esc(sandboxUpper)} — ${result.reportKind ? esc(result.reportKind) : `CPQ ${esc(kind)}`} Test Report</div>
  <div class="hdr-sub">${result.subtitle ? esc(result.subtitle) : `${esc(result.productName || "Quote → Add product to cart")}${result.productCode ? ` · ${esc(result.productCode)}` : ""}`}</div>
  <div class="hdr-meta">${result.testRunNumber ? `<span class="trn-chip">Test Run#: ${esc(result.testRunNumber)}</span> | ` : ""}Test ID: ${esc(testId)} | ${esc(brand.toolName)} · ${esc(execLabel)}</div>
  <div class="pills">
    ${pill("START", startStr)}${pill("END", endStr)}${pill("DURATION", fmtDuration(dur))}${pill("DATE", dateStr)}
  </div>
  ${!isPass && result.error ? `<div class="err-line">${esc(result.error)}</div>` : ""}
</header>

<section class="summary" style="background:${grad}">
  <!-- The noun follows the same signal the stat label already follows. It used to be hardcoded to
       STEPS while the grid beside it said "Checks Passed", so a bulk sweep — which has products and
       no steps of its own — announced "ALL STEPS PASSED" above a table of 207 products. Half a
       section obeying the data and half not is how a label comes to contradict its own numbers. -->
  <div class="summary-banner">${isInterrupted ? "‼ RUN INTERRUPTED — the org ended the session" : isInfo ? `⚠ ${esc(result.verdictLabel ?? "NOTHING WAS CHECKED")}` : isPass ? `✅ ALL ${unitPlural.toUpperCase()} PASSED` : result.verdictLabel ? `⚠ ${esc(result.verdictLabel)}` : "❌ TEST FAILED"}</div>
  <!-- FOUR stats, which is what the spec has always said (§2). The check branch had grown to SIX —
       a count of INFO rows and a second Steps figure — while the grid is a four-column CSS grid, so
       the extra two wrapped onto a second row of two. Nothing is lost by removing them: every INFO
       row still appears in Key Validations with its own pill, and a sweep's "0/0 Steps" was a figure
       about steps it does not have. -->
  <div class="stat-grid">
    ${byCheck
      ? stat(`${cPass}/${denom}`, `${unitPlural} Passed`) +
        stat(rate === null ? "—" : `${rate}%`, "Success Rate") +
        stat(`${cFail}`, "Failed") +
        stat(fmtDuration(dur), "Duration")
      : stat(`${passed}/${total}`, "Steps Passed") +
        stat(rate === null ? "—" : `${rate}%`, "Success Rate") +
        stat(`${failed}`, "Failed") +
        stat(fmtDuration(dur), "Duration")}
  </div>
</section>

${omitConfig ? "" : `<section class="cfg-wrap"><h2>Test Configuration</h2><div class="cfg-grid">
  ${configCard("Environment", [
    // `Run as` takes Author's place when the run recorded a persona (spec §3, 2026-09-24): the role is
    // the question a persona run answers, and the username stays inside the value so the records can
    // still be found. A run with no persona — every run before them — keeps its Author row unchanged.
    result.runAs ? ["Run as", result.runAs] : ["Author", result.author || "—"],
    ["Application", brand.application],
    // The org's own classification when the caller knows it — never the word "Sandbox" by default.
    ["Environment", result.environmentKind ? `${sandboxUpper} · ${result.environmentKind}` : sandboxUpper],
    // ── `Transport` and `Auth` are GONE from the client-facing card, and both are still on the result ──
    //
    // A report is read by the business. `REST + anonymous Apex (PlaceSalesTransaction for pricing)`
    // describes OUR mechanism, not the client's system, and it was rendered TWICE — here and in the
    // footer — which is how one of two copies survives a removal.
    //
    // `Auth` went for the same reason, and it exposed a second thing: HOW we authenticated is our
    // mechanism, but WHO we acted as is the ORG's fact — and that is `Author`, which was EMPTY on every
    // API report because only the UI door ever supplied a username.
    //
    // Both fields stay on the result and land in `report.json`, where a developer reads. Only the
    // rendering drops them.
    isApi ? null : ["Browser", "Chromium"],
  ].filter(Boolean) as Array<[string, string]>)}
  ${configCard(
    "Test Data",
    [
      result.quoteName
        ? [
            "Quote",
            quoteUrl
              ? `<a class="lnk" href="${esc(quoteUrl)}" target="_blank" rel="noopener">${esc(result.quoteName)} ↗</a>`
              : esc(result.quoteName),
            true,
          ]
        : null,
      result.quoteId
        ? ["Quote ID", `<code>${esc(result.quoteId)}</code>`, true]
        : null,
      // ── The addresses, and the spec sanctions this row explicitly ──
      //
      // §3's adaptation points list "add Region / Technology / Address for combo-driven projects", so
      // this is the format's own extension point rather than a new section. Two different facts, and
      // conflating them was the confusion worth avoiding: the QUOTE address says which postal address
      // the quote belongs to, the SITE addresses say where service is delivered. A run can have one,
      // both, or neither, and each absence is stated rather than left as a missing row.
      // The address only. HOW it got there was appended here as "· set by the tool" and it is gone:
      // that is an implementation detail, it is already an INFO row in Key Validations, and a fact
      // stated in two places drifts in one of them. The card states WHICH address; the check states
      // how it arrived.
      result.quoteAddress ? ["Quote address", esc(result.quoteAddress), true] : null,
      // Locations are a COUNT here and a table below — see `renderLocations`. A row listing 50
      // addresses is a wall of text in a two-column card, and the name/address pairing needs columns.
      result.locations?.length ? ["Locations", String(result.locations.length)] : null,
      result.productName ? ["Product", esc(result.productName), true] : null,
      result.productCode
        ? ["Product Code", `<code>${esc(result.productCode)}</code>`, true]
        : null,
      // ── `Cart Total` is GONE, and it was not only a duplicate ──
      //
      // §7(b)'s price table states the total already, per line and as a total, through `money()`. This
      // row wrote `USD ${…}` with the currency HARDCODED — so on an org selling through more than one
      // book, every run in the other currency stated the wrong one. A duplicate that can disagree with
      // the original is worse than a duplicate.
      ...(result.testData ?? []).map(([k, v]) => [k, esc(v), true] as [string, string, boolean]),
    ].filter(Boolean) as Array<[string, string, boolean]>,
  )}
</div></section>`}

${renderAcceptance(result)}

${video ? `<section class="video-wrap"><h2>🎥 Test Recording</h2><video id="video" controls preload="metadata" src="${video}"></video></section>
<script>document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[data-video]");if(!a)return;e.preventDefault();var v=document.getElementById("video");if(!v)return;v.currentTime=Number(a.getAttribute("data-video"));v.scrollIntoView({behavior:"smooth",block:"center"});v.play();});</script>` : ""}

<section class="steps"><h2>Test Steps Execution</h2>
  ${/* ── Numbered BY POSITION, and this REVERSES an earlier ruling in this file ──

        That ruling said position numbering renames step 11 to "8", which is indefensible in a project
        whose vocabulary is the reference document's step numbers. It was right about developers and
        wrong about the audience: a client-facing report is read by the business, and cards running
        `1 · 2 · 5` tell that reader there are steps they are not being shown. What changed is WHO the
        page is for, not the argument.

        The ids are untouched everywhere a developer reads them — `report.json`, `checks.json`, the
        `--steps` flag and the logs — so nothing that needs them lost them. */ ""}
  ${/* SKIPPED steps get no card. Owner's call, and it is the right one: a run of two steps was
        producing six identical "not run — not selected" cards, so the section that exists to show
        what HAPPENED was mostly a list of what did not.
        What must not be lost is the COUNT — this project's whole objection to a green report is one
        that stays silent about what it did not do. So the header line below states it, and the
        summary's "Steps" stat carries the same ratio. The information moves; it does not go. */ ""}
  ${/* ── What the test COVERS, by name — not a list of ids it skipped ──

        The line said `5 step(s) not run in this scenario: 3, 7, 11, 12, 13`. Every token in it is our
        vocabulary, and to a business reader a list of missing numbers is a report apologising for
        something they cannot evaluate.

        The property the count existed for is kept, and it is the important one: a three-step report must
        not read as a whole flow. So the line states what the run DID cover, by the steps' own names —
        which answers the same question in the reader's terms. */ ""}
  ${
    steps.filter((s) => s.status === "skipped").length
      ? `<p class="steps-skipped">This test covers: ${steps
          .filter((s) => s.status !== "skipped")
          .map((s) => esc(s.name))
          .join(" · ")}</p>`
      : ""
  }
  ${steps
    .filter((s) => s.status !== "skipped")
    .map((s, i) => stepCard(s, i + 1, dir))
    .join("")}
</section>

${renderLocations(result.locations)}
${checkTable(checks, checksAnchor)}

${renderQueries(result)}
${validations(prices)}

<section class="footer-banner ${isInterrupted || isInfo ? "stop" : isPass ? "pass" : "fail"}">
  <div class="big">${isInterrupted ? "‼ TEST STATUS: INTERRUPTED" : isInfo ? "TEST STATUS: INFO — nothing was checked" : isPass ? "✓ TEST STATUS: PASS" : "✗ TEST STATUS: FAIL"}</div>
  <div class="sm">${
    isInterrupted
      ? esc(result.error || "The org ended the browser session before the run finished. Not a product fault; anything created was cleaned up.")
      : !isPass
      ? esc(result.error || "See the step timeline above.")
      : result.summary
        ? esc(result.summary)
        : isApi
          ? "Every step above passed against the connected org."
          : "Quote created and product added to the cart via the UI."
  }</div>
</section>
<div class="generated">Generated by ${esc(brand.toolName)} · ${esc(kind)} Test Framework · ${esc(dateStr)}${start ? ", " + esc(startStr) : ""} · ${isApi ? "" : " · Browser: Chromium"}</div>

</div>`;
}

function pill(l: string, v: string): string {
  return `<div class="pill"><div class="pill-l">${esc(l)}</div><div class="pill-v">${esc(v)}</div></div>`;
}
function stat(v: string, l: string): string {
  return `<div class="stat"><div class="stat-v">${esc(v)}</div><div class="stat-l">${esc(l)}</div></div>`;
}
/**
 * "What the org answered": every kept query with its text and its rows, folded until opened. Nested records
 * (a relationship, a child list) are flattened into dotted columns; a long list is cut with the count said.
 */
function renderQueries(result: UiReportResult): string {
  if (!result.queries?.length) return "";
  const MAX_ROWS = 60;
  const flat = (o: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> => {
    if (o === null || o === undefined) out[prefix || "value"] = "";
    else if (Array.isArray(o)) out[prefix || "value"] = o.map((x) => (x && typeof x === "object" ? Object.values(flat(x)).join(" ") : String(x))).join("; ");
    else if (typeof o === "object") {
      const rec = o as Record<string, unknown>;
      // a child relationship arrives as { records: [...] }
      if (Array.isArray(rec["records"])) return flat(rec["records"], prefix, out);
      for (const [k, v] of Object.entries(rec)) if (k !== "attributes") flat(v, prefix ? `${prefix}.${k}` : k, out);
    } else out[prefix || "value"] = String(o);
    return out;
  };
  const one = (q: NonNullable<UiReportResult["queries"]>[number], i: number): string => {
    const rows = q.rows.slice(0, MAX_ROWS).map((r) => flat(r));
    const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const table = rows.length
      ? `<div class="q-scroll"><table class="vall q"><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${cols.map((c) => `<td>${esc((r[c] ?? "").slice(0, 300))}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`
      : `<p class="steps-skipped">The org returned no rows.</p>`;
    return `<details class="q" id="query-${i + 1}"><summary><b>${esc(q.name)}</b> <span class="h2sub">— ${q.rows.length} row(s)${q.takenUtc ? `, read ${esc(q.takenUtc.slice(11, 19))} UTC` : ""}</span></summary><pre class="q-text">${esc(q.query)}</pre>${table}${q.rows.length > MAX_ROWS ? `<p class="steps-skipped">The first ${MAX_ROWS} of ${q.rows.length} rows are shown; all are in the run folder.</p>` : ""}</details>`;
  };
  // One small script for the "the org's answer" badges: open the answers it names, mark them, go to the first.
  const opener = `<script>document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[data-open]");if(!a)return;e.preventDefault();document.querySelectorAll("details.q.pointed").forEach(function(d){d.classList.remove("pointed")});var first=null;a.getAttribute("data-open").split(" ").forEach(function(h){var d=document.querySelector(h);if(!d)return;d.open=true;d.classList.add("pointed");first=first||d});if(first)first.scrollIntoView({behavior:"smooth",block:"start"});});</script>`;
  return `${opener}<section class="vall-wrap"><h2>What the org answered <span class="h2sub">(${result.queries.length} queries kept as evidence — open one to see the query and the rows)</span></h2>${result.queries.map(one).join("")}</section>`;
}

/**
 * Acceptance criteria with their verdicts, the findings, and what was not tested — the answer a reader
 * came for, before the steps. Layout after the story reports of the BA/QA project; styles are the check
 * table's own (`.vall`, `.vbadge`), nothing new but two badge colours.
 */
function renderAcceptance(result: UiReportResult): string {
  // Three statuses only (owner's rule, 2026-12-02): PASS, FAIL, INFO. The badge is the way to the proof:
  // pressing it jumps to the step or the checks it stands on.
  const badge = (v: string, link?: string): string => {
    const cls = v === "PASS" ? "ok" : v === "FAIL" ? "bad" : "info";
    return link ? `<a class="vbadge ${cls}" href="${esc(link)}" title="show where">${esc(v)} ↓</a>` : `<span class="vbadge ${cls}">${esc(v)}</span>`;
  };
  const table = (title: string, sub: string, rows: string): string =>
    `<section class="vall-wrap"><h2>${title}${sub ? ` <span class="h2sub">${sub}</span>` : ""}</h2><table class="vall ac"><tbody>${rows}</tbody></table></section>`;
  const out: string[] = [];
  if (result.acceptance?.length)
    out.push(
      table(
        "Acceptance Criteria — Results",
        "",
        result.acceptance.map((a) => `<tr><td class="vn">${esc(a.id)}</td><td class="vf">${esc(a.text)}</td><td>${esc(a.result ?? "")}</td><td class="c">${badge(a.verdict, a.link)}</td></tr>`).join(""),
      ),
    );
  if (result.findings?.length)
    out.push(
      table(
        "Findings",
        `(${result.findings.length})`,
        result.findings.map((f, i) => `<tr><td class="vn">${i + 1}</td><td class="vf">${esc(f.title)}${f.ac ? ` <span class="h2sub">${esc(f.ac)}</span>` : ""}</td><td>${esc(f.text)}</td><td class="c">${badge(f.kind, f.link)}${f.queryLinks?.length ? `<br/><a class="vbadge info ans" href="${esc(f.queryLinks[0]!)}" data-open="${esc(f.queryLinks.join(" "))}" title="open what the org answered">the org's answer ↓</a>` : ""}</td></tr>`).join(""),
      ),
    );
  if (result.notTested?.length)
    out.push(table("Not tested", "", result.notTested.map((n) => `<tr><td class="vn">—</td><td class="vf">${esc(n.what)}</td><td>${esc(n.why)}</td><td class="c">${badge("INFO")}</td></tr>`).join("")));
  return out.join("\n");
}

function configCard(
  title: string,
  rows: Array<[string, string, boolean?]>,
): string {
  if (!rows.length) return "";
  return `<div class="cfg-card"><div class="cfg-title">${esc(title)}</div><table class="cfg-tbl">${rows
    .map(
      ([k, v, html]) =>
        `<tr><td class="k">${esc(k)}</td><td class="v">${html ? v : esc(v)}</td></tr>`,
    )
    .join("")}</table></div>`;
}
function stepCard(s: StepRecord, n: number, dir: string): string {
  const cls =
    s.status === "passed" ? "ok" : s.status === "failed" ? "fail" : "neutral";
  const pill =
    s.status === "passed"
      ? "✓ PASSED"
      : s.status === "failed"
        ? "✗ FAILED"
        : s.status.toUpperCase();
  // A sequence when the run recorded one, else the single shot. Never both: two galleries of the same
  // page is noise, and the sequence already contains the screenshot the single shot would have shown.
  const shots = (s.screenshots?.length ? s.screenshots : s.screenshot ? [{ file: s.screenshot }] : [])
    .map((sh) => ({ label: sh.label, uri: imgDataUri(dir, sh.file) }))
    .filter((sh) => sh.uri);
  const img = shots.length === 1 ? shots[0]!.uri : null;
  const mmss = (t: number): string => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
  return `<article class="step ${cls}" id="step-${n}"><div class="step-row">
    <span class="step-num">${n}</span>
    <div class="step-body">
      <div class="step-name">${esc(s.name)}</div>
      ${s.details ? `<div class="step-details">${esc(s.details)}</div>` : ""}
      ${s.videoAt !== undefined ? `<div class="step-details"><a class="lnk" data-video="${Math.max(0, Math.floor(s.videoAt))}" href="#video">▶ watch this step in the video (${mmss(s.videoAt)}–${mmss(s.videoAt + s.durationMs / 1000)})</a></div>` : ""}
      ${s.error ? `<pre class="step-err">${esc(s.error)}</pre>` : ""}
      ${img ? `<div class="step-img" id="shot-${n}-1"><img src="${img}" width="1600" height="1000" loading="lazy"/></div>` : ""}
      ${
        shots.length > 1
          ? `<div class="step-shots">${shots
              .map(
                (sh, i) =>
                  `<figure class="step-shot" id="shot-${n}-${i + 1}"><img src="${sh.uri}" width="1600" height="1000" loading="lazy"/>` +
                  `<figcaption>${i + 1}. ${esc(sh.label ?? "")}</figcaption></figure>`,
              )
              .join("")}</div>`
          : ""
      }
    </div>
    <div class="step-side"><span class="step-pill ${cls}">${pill}</span><span class="step-dur">${s.durationMs > 0 ? fmtDuration(s.durationMs) : "—"}</span></div>
  </div></article>`;
}
/**
 * Key Validations — every comparison the run made, numbered, grouped, with expected beside actual.
 *
 * This GENERALISES §7 of the format, which describes a price-only table. The reason is the one the
 * source project's own report demonstrates: a run makes dozens of assertions and only a handful are
 * about price, so a price-only table leaves the rest to be inferred from prose — and prose drops the
 * expected/actual pair for every row that passed, which is most of them. A reader cannot audit a green
 * report they cannot see the numbers in.
 *
 * Group headings come from the data (`group`), so a flow run groups by step and a comparison groups by
 * dimension without this function knowing which it is.
 */
/**
 * The LOCATIONS a run created recipients for, as its own table.
 *
 * An optional extension (spec §8): present when the run used locations, absent — not empty, ABSENT —
 * when it did not. A run without locations is a supported path in this flow, and an empty table would
 * read as a step that failed to produce anything.
 *
 * Name beside address, because the name is what ties a row to its assertion: step 3 checks
 * `location "Example HQ" address`, and a report listing addresses alone leaves a reader holding a
 * failing check they cannot place.
 *
 * The cap is stated, never silent — the same rule the check table follows. 100 locations is a real
 * scenario here and a report nobody scrolls to the end of is a report nobody reads.
 *
 * The VALIDATED column appears only when at least one row has been validated, and that is the same
 * rule as the sections: a column of dashes is not information, it is furniture. Its absence therefore
 * means "this run validated nothing", which for a scenario with no validation step is the truth.
 *
 * What fills it: `runQuoteFlow` re-reads the recipients AFTER the last step and BEFORE cleanup. The
 * ordering is the whole point — step 3 verifies the recipients before step 4 validates the addresses,
 * so a column filled from step 3 would be permanently empty and would read as "nothing validated".
 * The date leads and the result follows, because the result picklist already reads "Success" on a
 * freshly inserted recipient while the DATE stays empty until something validates it.
 */
function renderLocations(
  locations: readonly { name?: string; address: string; validated?: string }[] | undefined,
): string {
  if (!locations?.length) return "";
  const anyValidated = locations.some((l) => l.validated);
  const cols = anyValidated ? 4 : 3;
  const MAX = 25;
  const rows = locations
    .slice(0, MAX)
    .map(
      (l, i) =>
        `<tr><td class="vn">${i + 1}</td><td class="vf">${esc(l.name ?? "—")}</td>` +
        `<td>${esc(l.address)}</td>` +
        // A row with no date inside a table that HAS the column is a location nobody validated, and
        // saying so is the point of showing the column at all.
        (anyValidated ? `<td>${esc(l.validated ?? "not validated")}</td>` : "") +
        `</tr>`,
    )
    .join("");
  const more =
    locations.length > MAX
      ? `<tr><td colspan="${cols}" class="sm">… ${locations.length - MAX} more — full list in report.json</td></tr>`
      : "";
  return `<section class="vall-wrap"><h2>Locations <span class="h2sub">(${locations.length})</span></h2>
  <table class="vall"><thead><tr><th class="vn">#</th><th>Name</th><th>Address</th>${
    anyValidated ? "<th>Validated</th>" : ""
  }</tr></thead>
  <tbody>${rows}${more}</tbody></table></section>`;
}

/**
 * A check row's name, linked when the row carries one.
 *
 * Two forms, and the difference is not cosmetic. An EXTERNAL link (a Salesforce record) opens in a new
 * tab and says so with `↗`. An IN-PAGE anchor — a bulk file's row pointing at that product's own report
 * further down the same document — must NOT open a new tab: `target="_blank"` there reloads the whole
 * file in a second tab, which for a 18 MB bulk report is a visible stall for a scroll. It says `↓`.
 */
function cellLink(c: CheckRow): string {
  if (!c.link) return esc(c.field);
  if (c.link.startsWith("#")) {
    return `<a class="lnk" href="${esc(c.link)}">${esc(c.field)} ↓</a>`;
  }
  return `<a class="lnk" href="${esc(c.link)}" target="_blank" rel="noopener">${esc(c.field)} ↗</a>`;
}

function checkTable(checks: CheckRow[], anchor?: string): string {
  if (!checks.length) return "";
  const groups = new Map<string, CheckRow[]>();
  for (const c of checks) {
    const list = groups.get(c.group) ?? [];
    list.push(c);
    groups.set(c.group, list);
  }
  let n = 0;
  const body = [...groups.entries()]
    .map(
      ([group, rows]) =>
        `<tr class="vgrp" id="${esc(groupAnchor(group))}"><td colspan="5">${esc(group)}</td></tr>` +
        rows
          .map((c) => {
            const st = String(c.status).toUpperCase();
            const cls = st === "PASS" ? "ok" : st === "INFO" ? "info" : "bad";
            // INFO rows carry a measurement, not a comparison — so the expected column is a dash
            // rather than a repeat of the value, which would read as "these two agree".
            const expected = st === "INFO" ? "—" : (c.expected ?? "—");
            // No zebra: this table follows the PLUGIN, which separates rows with a hairline
            // `border-bottom` instead. Striping was added here from the REV reference, where it
            // belongs to the blue price panel — two row-separation mechanisms on one table is one
            // too many, and the plugin is the implementation this table came from.
            return (
              `<tr><td class="vn">${++n}</td><td class="vf">${cellLink(c)}</td>` +
              `<td>${esc(expected)}</td><td>${esc(c.actual ?? "—")}</td>` +
              `<td class="c"><span class="vbadge ${cls}">${esc(st)}</span></td></tr>`
            );
          })
          .join(""),
    )
    .join("");
  // ── NOT wrapped in `.vlds`, and that is the correction ──
  //
  // The plugin renders this as a plain white CARD; `.vlds` is the blue-tinted panel the REV
  // reference uses for its PRICE box. Wrapping the plugin's table in REV's panel produced a look
  // that matched neither implementation, which is what kept reading as "the format drifted".
  // Measured 2026-07-30 against `sf-cpq-qa/tools/report`: it emits ZERO `.vlds`.
  return `<section class="vall-wrap"${anchor ? ` id="${esc(anchor)}"` : ""}><h2>Key Validations <span class="h2sub">(${checks.length} checks)</span></h2>
  <table class="vall"><thead><tr><th class="vn">#</th><th>Field</th><th>Expected</th><th>Actual</th><th>Status</th></tr></thead>
  <tbody>${body}</tbody></table></section>`;
}

function validations(prices: CartPrices | null): string {
  const lines = prices?.lineItems ?? [];
  if (!lines.length) return "";
  const baseline = prices?.baselineTotal ?? null;
  const pass = prices?.status === "PASS";
  const rows = lines
    .map((l) => {
      // ── "Expected" is the NEGOTIATED price when there is one ──
      //
      // It used to be the list price unconditionally, which is right only for a line sold at list. On a
      // deliberately DISCOUNTED line, list × qty ≠ total by design, so that comparison rendered a red ✗
      // over a correct run — a false FAIL, which is worse than showing nothing. Measured: list 5.40 vs
      // net 2.70 on a 50 % discount.
      const expected = l.netUnitPrice ?? l.listPrice ?? l.unitPrice;
      const qty = Number(l.quantity ?? 1);
      const ccy = l.currencyIsoCode;
      const ok =
        expected != null &&
        Math.abs(Number(expected) * qty - Number(l.totalPrice)) < 0.005;
      const basis =
        l.netUnitPrice != null && l.listPrice != null && l.netUnitPrice !== l.listPrice
          ? ` <span class="muted">(net; list ${esc(money(l.listPrice, ccy))})</span>`
          : "";
      return `<tr><td class="lbl">${esc(l.productName)} <code>${esc(l.productCode)}</code></td>
        <td>${esc(money(expected, ccy))} × ${esc(qty)} = ${esc(money(Number(expected) * qty, ccy))}${basis}</td>
        <td>Cart ${esc(money(l.unitPrice, ccy))} × ${esc(qty)} = ${esc(money(l.totalPrice, ccy))}</td>
        <td class="c ${ok ? "ok" : "bad"}">${ok ? "✓" : "✗"}</td></tr>`;
    })
    .join("");
  // Quote-level row: cart Grand Total vs the SAME frozen baseline the API run uses.
  const totalRow =
    baseline != null
      ? `<tr class="totrow"><td class="lbl"><b>Quote total vs frozen baseline</b></td>
        <td>Baseline ${esc(money(baseline))}</td>
        <td>Cart ${esc(money(prices?.quoteTotal))}</td>
        <td class="c ${pass ? "ok" : "bad"}">${pass ? "✓ PASS" : "✗"}</td></tr>`
      : "";
  // ── `Cart Pricing`, and the column no longer names a source it does not read ──
  //
  // The heading was `Key Validations — Cart Pricing`, which put two sections with the same name on one
  // page and left a reader working out which is which. §7's own vocabulary already separates them.
  //
  // `Expected (Price Book)` was worse than clumsy: it was FALSE. The value is the NEGOTIATED price the
  // run expects, and the book comparison left the quote flow entirely. A column header naming a source
  // that was never consulted is a claim about where a number came from.
  return `<section class="vlds"><h2>Cart Pricing</h2>
    <table><thead><tr><th>Line</th><th>Expected</th><th>Actual (Cart)</th><th class="c">Match</th></tr></thead>
    <tbody>${rows}${totalRow}</tbody></table></section>`;
}

export function css(): string {
  return `
*{box-sizing:border-box}html,body{margin:0;padding:0}
body{font-family:-apple-system,"SF Pro Text","Inter",system-ui,sans-serif;background:#f5f5f7;color:#1d1d1f;font-size:14px;line-height:1.45}
.page{max-width:1100px;margin:0 auto;background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.06);overflow:hidden}
h2{font-size:16px;font-weight:600;margin:0 0 12px;color:#0066cc}
code{font-family:"SF Mono",Menlo,Consolas,monospace;font-size:12px}
a.lnk{color:#0066cc;text-decoration:none}a.lnk:hover{text-decoration:underline}
.hdr{color:#fff;padding:32px 24px;text-align:center;position:relative}
/* Absolute, so it cannot push the centred title off-centre — the title is the section's subject and
   the mark is an attribution. Taken from the source implementation rather than positioned by eye. */
.hdr-logo{position:absolute;top:26px;left:24px;height:48px;width:auto;display:block}
@media print{.hdr-logo{top:16px;left:16px;height:40px}}
.hdr-title{font-size:24px;font-weight:700}.hdr-sub{font-size:13px;margin-top:6px;opacity:.92}.hdr-meta{font-size:12px;margin-top:4px;opacity:.82}
/* Same translucent-white tokens .pill already uses — a highlight, not a new colour. Full opacity
   so it pops out of .hdr-meta's own dimmed 82%, which is the point of calling it out at all. */
.trn-chip{display:inline-block;background:rgba(255,255,255,.24);border:1px solid rgba(255,255,255,.4);border-radius:6px;padding:1px 8px;font-weight:700;opacity:1}
.pills{display:flex;justify-content:center;gap:14px;margin-top:18px;flex-wrap:wrap}
.pill{background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.28);border-radius:8px;padding:8px 16px;min-width:100px}
.pill-l{font-size:10px;letter-spacing:1.2px;opacity:.78}.pill-v{font-size:15px;font-weight:600;margin-top:3px}
.err-line{margin:12px auto 0;padding:6px 10px;background:rgba(0,0,0,.18);border-radius:4px;font-size:12px;font-family:monospace;max-width:90%;text-align:left}
.summary{margin:20px 18px 0;border-radius:12px;padding:18px 20px;color:#fff}
.summary-banner{text-align:center;font-size:18px;font-weight:700;letter-spacing:.5px}
.steps-skipped{font-size:12px;color:#86868B;margin:-4px 0 14px}
/* Four stats, four columns — fixed. auto-fit reflowed them to 2x2 or 3+1 on a narrower window,
   which is the "the format drifted" everyone sees first: the same run rendered two shapes. */
.stat-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:16px}
/* ── The numbered check table, transcribed from the PLUGIN's own rules ──
   sf-cpq-qa/tools/report/render.mjs styles it as .rw-vall, and it is a WHITE CARD with a grey
   uppercase header — not the blue-panelled table this repo had. The mistake worth naming: this
   report has TWO tables from two different reference implementations, and for a day both were
   styled by whichever .vlds th rule the cascade happened to pick. Now each table has its own
   selector and neither can override the other by accident.
   The plugin's .rw-h2 (18px/700/#1d1d1f) is deliberately NOT taken: the frozen spec's token
   table says h2 is 16px/600/#0066cc, and where an implementation and the spec disagree the spec
   wins. (NO BACKTICKS in this blob — it lives inside a template literal, and one has terminated
   it three times now.) */
.vall-wrap{margin:24px 18px 0}
.vall{width:100%;border-collapse:collapse;font-size:13px;background:#fff;border:1px solid #e5e5ea;border-radius:12px;overflow:hidden}
.vall thead th{text-align:left;padding:10px 14px;font-size:11px;text-transform:uppercase;color:#86868b;letter-spacing:.4px;background:#fafafa;border-bottom:2px solid #e5e5ea}
.vall td{padding:8px 14px;border-bottom:1px solid #f0f0f2;word-break:break-word;vertical-align:top}
.vall thead th:last-child,.vall td.c{text-align:right;white-space:nowrap}
.vall td.vn{text-align:center;color:#86868b;font-variant-numeric:tabular-nums;font-size:12px}
.vall thead th:nth-child(1),.vall td:nth-child(1){width:48px}
.vall td:nth-child(2){width:24%}
.vall td:nth-child(3),.vall td:nth-child(4){width:26%;color:#3a3a3c}
.vall td:nth-child(5){width:14%}
.vall td.vf{font-weight:600;color:#1D1D1F}
.vall tr.vgrp td{background:#eef6f4;color:#0d7c66;font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase}
.vbadge{display:inline-block;padding:2px 9px;border-radius:10px;font-size:10px;font-weight:700;color:#fff}
.vbadge.ok{background:#34C759}.vbadge.bad{background:#FF3B30}.vbadge.info{background:#86868B}details.q{border:1px solid #e5e5ea;border-radius:8px;margin-bottom:8px;background:#fff}details.q summary{cursor:pointer;padding:10px 14px;font-size:13px}details.q[open] summary{border-bottom:1px solid #f0f0f2}.q-text{margin:10px 14px;padding:10px 12px;background:#f5f5f7;border-radius:6px;font-size:12px;white-space:pre-wrap;word-break:break-word}.q-scroll{overflow-x:auto;margin:0 14px 12px}.vall.q{font-size:12px;border-radius:6px}.vall.q td,.vall.q th{padding:5px 8px;width:auto !important;white-space:nowrap;max-width:340px;overflow:hidden;text-overflow:ellipsis}
a.vbadge.ans{margin-top:6px;white-space:nowrap}
a.vbadge{text-decoration:none;cursor:pointer}a.vbadge:hover{filter:brightness(.9)}
.step:target,.step-shot:target,.step-img:target,.vall tr.vgrp:target td,details.q.pointed{outline:3px solid #0066cc;outline-offset:2px}html{scroll-behavior:smooth}
.vall.ac td:nth-child(2){width:30%}.vall.ac td:nth-child(3){width:auto;color:#3a3a3c}.vall.ac td:nth-child(4){width:120px}
.h2sub{color:#86868B;font-weight:400;font-size:13px}
.stat{background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.22);border-radius:10px;padding:14px 12px;text-align:center}
.stat-v{font-size:22px;font-weight:700}.stat-l{font-size:11px;opacity:.85;margin-top:4px;letter-spacing:.4px}
.cfg-wrap{margin:22px 18px 0}.cfg-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.cfg-card{border:1px solid rgba(0,0,0,.1);border-left:3px solid #0066cc;border-radius:8px;padding:12px 14px;background:#fafbfc}
.cfg-title{font-size:12px;color:#0066cc;font-weight:600;margin-bottom:8px}
.cfg-tbl{width:100%;font-size:13px;border-collapse:collapse}.cfg-tbl td{padding:4px 0;vertical-align:top}.cfg-tbl td.k{color:#3a3a3c;width:42%}
.step-shots{display:flex;flex-direction:column;gap:18px;margin-top:12px}
.step-shot{margin:0}
.step-shot img{width:100%;height:auto;aspect-ratio:16/10;border:1px solid #dfe3eb;border-radius:6px;display:block}
.step-shot figcaption{font-size:12px;color:#54698d;margin-top:6px;line-height:1.4}
.video-wrap{margin:22px 18px 0}.video-wrap video{width:100%;max-height:520px;background:#000;border-radius:8px;display:block}
.steps{margin:24px 18px 0}
.step{border:1px solid rgba(0,0,0,.1);background:#fafbfc;border-radius:8px;padding:14px 16px;margin-bottom:10px;border-left-width:3px}
.step.ok{border-left-color:#34C759}.step.fail{border-left-color:#FF3B30}.step.neutral{border-left-color:#86868B}
.step-row{display:flex;align-items:flex-start;gap:12px}
.step-num{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:50%;background:#0066cc;color:#fff;font-size:13px;font-weight:700;flex-shrink:0}
.step-body{flex:1;min-width:0}.step-name{font-size:14px;font-weight:600;color:#0066cc}
.step-details{font-size:13px;color:#3a3a3c;margin-top:4px}
.step-err{margin-top:6px;padding:8px 10px;background:rgba(255,59,48,.1);color:#a31515;border-radius:4px;font-size:12px;white-space:pre-wrap}
.step-img{margin-top:10px}.step-img img{display:block;width:100%;max-width:100%;height:auto;border:1px solid rgba(0,0,0,.1);border-radius:6px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
.step-side{display:flex;flex-direction:column;align-items:flex-end;gap:6px;flex-shrink:0}
.step-pill{padding:3px 10px;border-radius:12px;font-size:11px;font-weight:600}
.step-pill.ok{background:rgba(52,199,89,.18);color:#1f7a30}.step-pill.fail{background:rgba(255,59,48,.18);color:#a31515}.step-pill.neutral{background:rgba(134,134,139,.15);color:#3a3a3c}
.step-dur{color:#86868B;font-size:12px}
.vlds{margin:24px 18px 0;padding:14px 16px;background:#f5f9ff;border:1px solid rgba(0,102,204,.18);border-left:3px solid #0066cc;border-radius:8px}
.vlds h2{color:#0d7c66}.vlds table{width:100%;border-collapse:collapse;background:#fff;border-radius:6px;overflow:hidden}
/* Quiet header, matching the reference implementation exactly:
   .rw-vall th {color:#86868b; background:#fafafa; border-bottom:2px solid #e5e5ea}
   It was color:#fff on background:#0066cc — a solid blue bar — and that was drift in two ways. The
   reference has NO blue table header anywhere, and #0066cc is the spec's token for h2, not for table
   headers. Worse, the selector is scoped to the SECTION (.vlds th), so the blue also hit the general
   check table, whose own .vall thead th sets a grey colour and no background: the result was grey text
   on a blue bar, which is neither style. One header style for both tables in this section.
   (No backticks in here — this CSS lives inside a template literal, and one terminated it.) */
.vlds th{padding:8px 12px;text-align:left;font-size:12px;font-weight:600;color:#fff;background:#0066cc}.vlds th.c{text-align:center}
.vlds td{padding:8px 12px;font-size:13px;vertical-align:top}.vlds td.lbl{font-weight:500;color:#1d1d1f}.vlds td.c{text-align:center;font-weight:600}.vlds td.c.ok{color:#1f7a30}.vlds td.c.bad{color:#a31515}.vlds td.c.neutral{color:#86868B}
.vlds tr.alt{background:#fafbfc}
.footer-banner{margin:18px 18px 0;text-align:center;padding:14px 16px;border-radius:8px}
.footer-banner.pass{background:#e6f7ed;border:1px solid #4caf50;color:#1f7a30}.footer-banner.fail{background:#fdecea;border:1px solid #FF3B30;color:#a31515}
/* STOPPED is a real verdict now (Stop from the UI cleans up and reports). Without its own class it
   fell to the unstyled banner and read as neither outcome.
   The colours are the PLUGIN's, not invented: I wrote #f2f2f7/#86868B from the palette by eye and the
   reference implementation already had this exact rule. Both references carry it; check before
   choosing a value that already exists. */
.footer-banner.stop{background:#f5f5f5;border:1px solid #999;color:#3a3a3c}
.footer-banner .big{font-size:15px;font-weight:700}.footer-banner .sm{font-size:12.5px;margin-top:4px;color:#3a3a3c}
.generated{margin-top:10px;padding:12px 18px 18px;text-align:center;font-size:11.5px;color:#86868B;border-top:1px solid rgba(0,0,0,.06)}
@media print{body{background:#fff}.page{box-shadow:none}.video-wrap{display:none}.step{page-break-inside:avoid}}
`;
}
