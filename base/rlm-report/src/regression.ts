// ══════════════════════════════════════════════════════════
// ── The catalog-regression report — SAME format, no new layout ──
// ══════════════════════════════════════════════════════════
//
// `docs/spec/report-format.md` answers the "what layout" question itself:
//
//   "**No new layout** — the frozen format already groups the validations table by category,
//    allows config-card rows, and sanctions an optional Prices extension."
//
// So this file invents no section, no colour and no font. It reuses the frozen shell — CSS,
// `esc`, the formatters, the three verdict gradients — and fills the SAME sections with a
// comparison instead of a quote run:
//
//   Header       verdict gradient · what was compared against what
//   Summary      banner + the 4-stat grid
//   Config       Environment + "Compared against" (baseline provenance, epsilon, releases)
//                and the COVERAGE line the spec demands
//   Steps        one SYNTHETIC step per dimension — a sanctioned optional extension
//                ("verdict module with synthetic steps"), which is what lets the fixed
//                4-stat grid read naturally for a run that has no steps of its own
//   Validations  findings grouped BY DIMENSION, `field | expected (baseline) | actual | status`
//   Footer       banner + generated line
//
// Two spec rules shape the numbers rather than the markup, and both exist to stop a report
// claiming more than it measured:
//
//   • "INFO is never a disguised pass. The success rate excludes INFO rows and renders `—`
//      when nothing was comparable."
//   • a NEUTRAL verdict for "nothing was comparable" — never PASS, never FAIL.
//
// Tier 0: contracts only. It receives a finished result and knows nothing about SOQL, orgs or
// files — which is why the same object renders from a CLI, an Express route or a test.

import type { AxisId, Coverage, Finding, Severity, Verdict } from "@rlm/contracts";
import type { AreaInfo } from "./comparison-explain";
import {
  css,
  DEFAULT_BRANDING,
  esc,
  fmtDate,
  fmtDuration,
  fmtTime,
  GRADIENT,
  type ReportBranding,
} from "./render";

/**
 * The left-hand side of the comparison — a frozen baseline, or another org's capture.
 *
 * ONE renderer serves both, exactly as one renderer serves UI and API runs: `kind` swaps LABELS
 * and the verdict wording, never a section, a colour or an order. What it may not do is leave the
 * baseline words in place for a peer org — a heading is a claim, and "compared against the frozen
 * baseline" over a cross-org diff is a false one with correct numbers underneath it.
 */
export interface RegressionReferenceInfo {
  kind: "baseline" | "reference";
  /**
   * WHAT was compared, as one noun in the four places the wording names a subject.
   *
   * Measured before choosing this over a third `kind`: of the eleven strings in the `baseline`
   * vocabulary, SEVEN are already correct for a price comparison — `Baseline`, `Frozen`,
   * "UNVERIFIED CHANGES", "NO REGRESSION", `Expected (baseline)`. Only four say "CATALOG", and for
   * prices those are false statements: a price regression is not a catalog regression, and that
   * distinction is the reason two kinds of baseline exist at all.
   *
   * So the subject is a parameter and not a new vocabulary — the same shape as `method: "UI" | "API"`,
   * which the frozen spec already blesses for swapping labels and nothing else. It is also orthogonal
   * to `kind`: a cross-org comparison of PRICES is expressible without a fifth entry appearing.
   *
   * Defaults to "Catalog", so every existing caller renders exactly as before.
   */
  subject?: "Catalog" | "Price";
  /** Reads inside a sentence: `baseline "raw-catalog"`, `reference org test-org-1`. */
  label: string;
  /**
   * Where this side came FROM, and which kind of thing that was.
   *
   * Replaces a bare `fromCapture`, which a priced baseline cannot supply without lying: its numbers
   * were never in a capture, they came from a RUN. The row label follows the value rather than being
   * hardcoded, so the report cannot say "From capture" above a run id.
   */
  provenance: { from: "capture" | "run"; id: string };
  /** When this side was fixed — frozen for a baseline, captured for an org. */
  asOf: string;
  /** A baseline is frozen BY someone; a peer capture is not. */
  frozenBy?: string;
  release: string;
  /** The money tolerance used — the spec requires it to be visible. */
  epsilon: number;
  /** …and where it came from: "± 0.01" reads as authoritative whether or not anyone chose it. */
  epsilonSource?: string;
  scopeStrategy?: string;
  productCount?: number;
}

export interface RegressionCaptureInfo {
  captureId: string;
  /** When the current side was read or run. Not rendered by the layout in force; accepted so callers may pass it. */
  capturedAt?: string;
  release: string;
  scopeStrategy?: string;
  productCount?: number;
}

/**
 * One price of one product, snapshot beside this run. Accepted from callers and NOT rendered: the frozen
 * layout (report-format.md §7) has no per-product price table in a comparison report, so these rows are
 * carried for the machine-readable result only.
 */
export interface PriceRow {
  product: string;
  metric: string;
  currency?: string;
  baseline?: number | null;
  current?: number | null;
  change?: number;
  result: "unchanged" | "changed" | "not-compared" | "not-received" | "not-in-run" | "not-in-snapshot";
  reason?: string;
}

export interface RegressionReportInput {
  runId: string;
  /** Org label for the header — a sandbox name, never an id. */
  org: string;
  instanceUrl?: string;
  startedAt?: number;
  durationMs?: number;
  branding?: ReportBranding;

  reference: RegressionReferenceInfo;
  capture: RegressionCaptureInfo;

  verdict: Verdict;
  counts: { critical: number; warning: number; info: number };
  coverage: Coverage;
  findings: Finding[];
  /** axis → dimension, supplied by the caller so validations group the way the spec asks. */
  dimensionOf?: Record<AxisId, string>;
  /** Collection differences — stated, never counted as findings. */
  drift?: string[];
  /** Axes the capture could not read → why. */
  gaps?: Record<string, string>;
  // The four fields below are accepted from callers and deliberately NOT rendered: the frozen format has no
  // section or stat for them (see the spec-in-force note in the PR). Callers keep passing them.
  /** Per axis, the sObject it reads and/or a label. Not rendered. */
  areas?: Record<AxisId, AreaInfo>;
  /** A priced baseline's status. Not rendered. */
  approval?: "candidate" | "approved" | "unrecorded";
  /** Conditions the snapshot's prices hold under. Not rendered. */
  conditions?: Array<{ label: string; value: string }>;
  /** The price table of a price comparison. Not rendered. */
  prices?: PriceRow[];
}

/** One dimension as a synthetic step — the sanctioned way to fill a step-shaped section. */
interface SyntheticStep {
  name: string;
  status: "passed" | "failed" | "skipped";
  detail: string;
  findings: Finding[];
}

const STATUS_LABEL: Record<Severity, string> = {
  CRITICAL: "FAIL",
  WARNING: "WARN",
  INFO: "INFO",
};

/**
 * Every word that differs between the two comparisons, in ONE table.
 *
 * Scattered ternaries are how a renderer ends up half-migrated: the banner says DIFFERS and the
 * footer still says the catalog regressed. Adding a third comparison means adding a column here
 * and nothing else — which is the test of whether the wording really is only wording.
 */
const WORDING = {
  baseline: {
    // `{subject}` is substituted by `wordingFor` — the only variable part of this table, and the
    // reason a price comparison needs no vocabulary of its own.
    title: "{subject} Regression Report",
    generatedAs: "{subject} Regression",
    referenceRow: "Baseline",
    fixedAtRow: "Frozen",
    bannerFail: "❌ {SUBJECT} REGRESSION",
    bannerAttention: "⚠️ UNVERIFIED CHANGES",
    bannerPass: "✅ NO REGRESSION",
    footerFail: "✗ {SUBJECT} REGRESSION",
    footerAttention: "⚠ UNVERIFIED CHANGES",
    footerPass: "✓ NO REGRESSION",
    expectedHeader: "Expected (baseline)",
  },
  reference: {
    title: "Cross-Org {subject} Comparison",
    generatedAs: "Cross-Org Comparison",
    referenceRow: "Reference org",
    fixedAtRow: "Captured",
    bannerFail: "❌ DIFFERS FROM REFERENCE",
    bannerAttention: "⚠️ UNVERIFIED DIFFERENCES",
    bannerPass: "✅ MATCHES REFERENCE",
    footerFail: "✗ DIFFERS FROM REFERENCE",
    footerAttention: "⚠ UNVERIFIED DIFFERENCES",
    footerPass: "✓ MATCHES REFERENCE",
    expectedHeader: "Reference org",
  },
} as const satisfies Record<RegressionReferenceInfo["kind"], Record<string, string>>;

/**
 * Resolve the wording for a report, substituting its subject.
 *
 * `{subject}` in title case for prose, `{SUBJECT}` upper for the banners — the banners are shouted in
 * the frozen layout and a lower-case word there would be a layout change, not a label change.
 */
function wordingFor(ref: RegressionReferenceInfo): Record<keyof (typeof WORDING)["baseline"], string> {
  const subject = ref.subject ?? "Catalog";
  const out = {} as Record<keyof (typeof WORDING)["baseline"], string>;
  for (const [k, v] of Object.entries(WORDING[ref.kind])) {
    out[k as keyof (typeof WORDING)["baseline"]] = v.replace(/\{subject\}/g, subject).replace(/\{SUBJECT\}/g, subject.toUpperCase());
  }
  return out;
}

/**
 * The two verdicts that colour a report red. Both mean "unwaived CRITICAL"; they differ only in
 * what may be CLAIMED about the org under test, which the verdict word itself carries.
 */
function failedVerdict(v: Verdict): boolean {
  return v === "REGRESSION" || v === "DIFFERS";
}

/**
 * Nothing was compared. The verdict says so in one word (`NOT_COMPARABLE`); an empty `compared` list says it too,
 * for a result written before that verdict existed. Either way it is NEUTRAL — never PASS, never FAIL.
 */
function isNothingComparable(input: RegressionReportInput): boolean {
  return input.verdict === "NOT_COMPARABLE" || input.coverage.compared.length === 0;
}

/** Group findings into synthetic steps by dimension, keeping skipped coverage visible. */
export function syntheticSteps(input: RegressionReportInput): SyntheticStep[] {
  const dimOf = (axis: AxisId) => input.dimensionOf?.[axis] ?? axis;
  const byDim = new Map<string, Finding[]>();

  for (const axis of input.coverage.compared) {
    const dim = dimOf(axis);
    if (!byDim.has(dim)) byDim.set(dim, []);
  }
  for (const f of input.findings) {
    if (f.status === "NOT_COMPARABLE") continue; // those are coverage, not content
    const dim = dimOf(f.axis);
    byDim.set(dim, [...(byDim.get(dim) ?? []), f]);
  }

  const steps: SyntheticStep[] = [...byDim.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dim, findings]) => {
      const active = findings.filter((f) => !f.waived);
      const failed = active.some((f) => f.severity === "CRITICAL");
      const warned = active.some((f) => f.severity === "WARNING");
      // A read cut short is compared on the rows both sides hold; say so, so "unchanged" is not read as "whole".
      const partial = input.coverage.compared
        .filter((axis) => dimOf(axis) === dim && input.coverage.partial?.[axis])
        .map((axis) => `${axis}: ${input.coverage.partial![axis]}`);
      return {
        name: dim,
        status: failed || warned ? ("failed" as const) : ("passed" as const),
        detail:
          (findings.length
            ? `${findings.length} finding(s)` +
              (findings.some((f) => f.waived) ? ` · ${findings.filter((f) => f.waived).length} waived` : "")
            : "unchanged") + (partial.length ? ` · read only partly — ${partial.join(" · ")}` : ""),
        findings,
      };
    });

  // Not-comparable dimensions become SKIPPED steps rather than vanishing. A run that quietly
  // omitted them would show a clean stat grid over a narrower question than the reader assumes.
  const skippedDims = new Map<string, string[]>();
  for (const [axis, why] of Object.entries(input.coverage.skipped)) {
    const dim = dimOf(axis);
    skippedDims.set(dim, [...(skippedDims.get(dim) ?? []), `${axis}: ${why}`]);
  }
  for (const [dim, reasons] of [...skippedDims.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (byDim.has(dim)) continue; // partly compared — it is already a real step
    steps.push({
      name: dim,
      status: "skipped",
      detail: `not comparable — ${reasons.length} axis/axes: ${reasons.join(" · ")}`,
      findings: [],
    });
  }
  return steps;
}

function pill(label: string, value: string): string {
  return `<div class="pill"><div class="stat-l">${esc(label)}</div><div class="stat-v">${esc(value)}</div></div>`;
}
function stat(value: string, label: string): string {
  return `<div class="stat"><div class="stat-v">${esc(value)}</div><div class="stat-l">${esc(label)}</div></div>`;
}
function cfgRow(label: string, value: string, raw = false): string {
  return `<tr><td>${esc(label)}</td><td>${raw ? value : esc(value)}</td></tr>`;
}

/** Render the catalog-regression report as one self-contained HTML document. */
export function renderRegressionReport(input: RegressionReportInput): string {
  const brand = input.branding ?? DEFAULT_BRANDING;
  const steps = syntheticSteps(input);

  // The spec's success-rate rule: INFO rows are excluded, and when NOTHING was comparable the
  // rate renders "—" instead of a number that would read as a pass.
  const comparable = steps.filter((s) => s.status !== "skipped");
  const passedSteps = comparable.filter((s) => s.status === "passed").length;
  const failedSteps = comparable.filter((s) => s.status === "failed").length;
  const nothingComparable = isNothingComparable(input);
  const rate = nothingComparable || !comparable.length
    ? "—"
    : `${Math.round((passedSteps / comparable.length) * 100)}%`;

  const grad = nothingComparable
    ? GRADIENT.neutral
    : failedVerdict(input.verdict)
      ? GRADIENT.fail
      : input.verdict === "PASS"
        ? GRADIENT.pass
        : GRADIENT.neutral; // ATTENTION: unverified rows are not a pass and not a failure

  const words = wordingFor(input.reference);
  const bannerText = nothingComparable
    ? "⚠️ NOTHING WAS COMPARABLE"
    : failedVerdict(input.verdict)
      ? words.bannerFail
      : input.verdict === "ATTENTION"
        ? words.bannerAttention
        : words.bannerPass;

  const start = input.startedAt ? new Date(input.startedAt) : null;
  const dur = input.durationMs ?? 0;
  const startStr = start ? fmtTime(start) : "—";
  const endStr = start && dur ? fmtTime(new Date(start.getTime() + dur)) : "—";
  const dateStr = start ? fmtDate(start) : "—";
  const testId = input.runId.replace(/^(compare|run)[-_]?/i, "TC_");
  const orgUpper = (input.org || brand.defaultSandbox).toUpperCase();

  const releaseDrifted = input.reference.release !== input.capture.release;

  const validations = renderValidations(input);

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Salesforce ${esc(orgUpper)} — ${esc(words.title)} — ${esc(testId)}</title>
<style>${css()}</style></head><body><div class="page">

<header class="hdr" style="background:${grad}">
  <div class="hdr-title">Salesforce ${esc(orgUpper)} — ${esc(words.title)}</div>
  <div class="hdr-sub">${esc(input.reference.label)} vs capture ${esc(input.capture.captureId)}</div>
  <div class="hdr-meta">Test ID: ${esc(testId)} | ${esc(brand.toolName)} · API (read-only comparison)</div>
  <div class="pills">
    ${pill("START", startStr)}${pill("END", endStr)}${pill("DURATION", fmtDuration(dur))}${pill("DATE", dateStr)}
  </div>
</header>

<section class="summary" style="background:${grad}">
  <div class="summary-banner">${bannerText}</div>
  <div class="stat-grid">
    ${stat(`${passedSteps}/${comparable.length}`, "Dimensions Passed")}${stat(rate, "Success Rate")}${stat(String(failedSteps), "With Findings")}${stat(fmtDuration(dur), "Duration")}
  </div>
</section>

<div class="cfg-wrap">
  <div class="cfg-card">
    <div class="cfg-title">Environment</div>
    <table class="cfg-tbl">
      ${cfgRow("Application", brand.application)}
      ${cfgRow("Org", input.org)}
      ${cfgRow("API version", releaseDrifted
        ? `<strong>${esc(input.capture.release)}</strong> — ${esc(input.reference.label)} was ${esc(input.reference.release)}`
        : esc(input.capture.release), true)}
      <!-- Transport is GONE, by the report-format amendment of 2026-08-05, and the flow renderer
           applied it while this one did not. A report is read by the business, and "REST (read-only)"
           describes OUR mechanism rather than the client's system. The amendment also records WHY one
           copy survived a removal: it rendered twice, here and in the footer. Both are gone now.
           (No backticks in this comment: it lives inside a template literal, and one would end it —
           the same trap the CSS block further down already carries a warning about.) -->
      ${cfgRow(
        "Money tolerance",
        `± ${input.reference.epsilon}` +
          (input.reference.epsilonSource ? ` (from ${input.reference.epsilonSource})` : ""),
      )}
    </table>
  </div>
  <div class="cfg-card">
    <div class="cfg-title">Compared against</div>
    <table class="cfg-tbl">
      ${cfgRow(words.referenceRow, input.reference.label)}
      ${cfgRow(
        words.fixedAtRow,
        input.reference.asOf.slice(0, 10) +
          (input.reference.frozenBy ? ` by ${input.reference.frozenBy}` : ""),
      )}
      ${cfgRow(
        input.reference.provenance.from === "run" ? "From run" : "From capture",
        `<code>${esc(input.reference.provenance.id)}</code>`,
        true,
      )}
      ${cfgRow("This capture", `<code>${esc(input.capture.captureId)}</code>`, true)}
      ${cfgRow("Scope", `${esc(input.capture.scopeStrategy ?? "—")} · ${input.capture.productCount ?? "—"} products`)}
      ${cfgRow(
        "Coverage",
        `${input.coverage.compared.length} axis/axes compared, ` +
          `${Object.keys(input.coverage.skipped).length} not comparable` +
          (partialAxes(input).length ? ` (${partialAxes(input).length} of the compared read only partly)` : ""),
      )}
    </table>
  </div>
</div>

${renderCoverageNote(input)}
${renderDrift(input)}

<section class="steps">
  <h2>Dimensions</h2>
  ${steps
    .map((s, i) => {
      const pillClass = s.status === "passed" ? "pass" : s.status === "failed" ? "fail" : "";
      const pillText = s.status === "passed" ? "PASS" : s.status === "failed" ? "FINDINGS" : "SKIPPED";
      return `<div class="step">
    <div class="step-row">
      <div class="step-num">${i + 1}</div>
      <div class="step-body">
        <div class="step-name">${esc(s.name)}</div>
        <div class="step-details">${esc(s.detail)}</div>
      </div>
      <div class="step-side"><span class="step-pill ${pillClass}">${esc(pillText)}</span></div>
    </div>
  </div>`;
    })
    .join("\n")}
</section>

${validations}

<section class="footer-banner ${failedVerdict(input.verdict) ? "fail" : input.verdict === "PASS" && !nothingComparable ? "pass" : ""}">
  <div>${nothingComparable ? "⚠ NOT A PASS" : failedVerdict(input.verdict) ? words.footerFail : input.verdict === "ATTENTION" ? words.footerAttention : words.footerPass}</div>
  <div class="sm">${esc(footerSentence(input, nothingComparable))}</div>
</section>
<div class="generated">Generated by ${esc(brand.toolName)} · ${esc(words.generatedAs)} · ${esc(dateStr)}${start ? ", " + esc(startStr) : ""}</div>
</div></body></html>`;
}

function partialAxes(input: RegressionReportInput): string[] {
  return input.coverage.compared.filter((axis) => input.coverage.partial?.[axis]);
}

function footerSentence(input: RegressionReportInput, nothingComparable: boolean): string {
  const ref = input.reference;
  if (nothingComparable) {
    return (
      "No axis could be compared, so this run neither passed nor failed. Re-capture, or compare " +
      "against a side that covers what this org has."
    );
  }
  const skipped = Object.keys(input.coverage.skipped).length;
  const partial = partialAxes(input).length;
  // A read cut short is compared on the rows both sides hold: a row past the cap is neither found nor missed.
  const partialTail = partial ? ` ${partial} axis/axes were read only partly — a row beyond the cap is neither found nor missed.` : "";
  const tail =
    (skipped
      ? ` ${skipped} axis/axes were not comparable and are listed above — they were not checked.`
      : partial
        ? ""
        : " Every registered axis this org has was compared.") + partialTail;

  if (ref.kind === "reference") {
    // The sentence a cross-org report lives or dies by. A difference from a peer says the two orgs
    // disagree; saying anything stronger would blame this org on evidence that cannot support it.
    if (failedVerdict(input.verdict)) {
      return (
        `${input.counts.critical} critical difference(s) from ${ref.label}. Which side is correct ` +
        `is not established by this comparison — it says the two orgs disagree.${tail}`
      );
    }
    if (input.verdict === "ATTENTION") {
      return (
        `No critical difference, but ${input.counts.warning} unverified difference(s) — a row present ` +
        `on one side only, or a change on an axis the spec does not rank. Neither is the same as ` +
        `the two orgs agreeing.${tail}`
      );
    }
    return `This catalog matches ${ref.label}.${tail}`;
  }

  if (failedVerdict(input.verdict)) {
    return `${input.counts.critical} critical finding(s) against ${ref.label}.${tail}`;
  }
  if (input.verdict === "ATTENTION") {
    // It used to name ONE cause ("a new row has no etalon"), and a WARNING has two: a row with no
    // etalon, and any change on an axis the spec does not rank. Read on a real run whose only
    // finding was a FIELD_MOVED, the sentence described something that had not happened.
    return (
      `No critical finding, but ${input.counts.warning} unverified change(s) — a row with no etalon, ` +
      `or a change on an axis the spec does not rank. Neither is the same as passing.${tail}`
    );
  }
  return `The catalog matches ${ref.label}.${tail}`;
}

/** The coverage line the spec asks for, verbatim in intent: what was compared, what was skipped. */
function renderCoverageNote(input: RegressionReportInput): string {
  const skipped = Object.entries(input.coverage.skipped);
  if (!skipped.length) return "";
  return `<section class="vlds">
  <h2>Not comparable — ${skipped.length} axis/axes</h2>
  <table class="cfg-tbl">
    <tr><th>Axis</th><th>Why it could not be compared</th></tr>
    ${skipped.map(([axis, why]) => `<tr><td><code>${esc(axis)}</code></td><td>${esc(why)}</td></tr>`).join("\n    ")}
  </table>
</section>`;
}

function renderDrift(input: RegressionReportInput): string {
  const drift = input.drift ?? [];
  const gaps = Object.entries(input.gaps ?? {});
  if (!drift.length && !gaps.length) return "";
  return `<section class="vlds">
  <h2>Collection differences — not findings</h2>
  <table class="cfg-tbl">
    ${drift.map((d) => `<tr><td>drift</td><td>${esc(d)}</td></tr>`).join("\n    ")}
    ${gaps.map(([axis, why]) => `<tr><td>unread axis</td><td><code>${esc(axis)}</code>: ${esc(why)}</td></tr>`).join("\n    ")}
  </table>
</section>`;
}

/**
 * Key Validations, grouped BY DIMENSION, each row `field | expected | actual | status`.
 * The `Expected` header names its SOURCE — "expected" from a frozen baseline, from a peer org and
 * from a price book are three different claims, and the column is where a reader learns which.
 */
function renderValidations(input: RegressionReportInput): string {
  const active = input.findings.filter((f) => f.status !== "NOT_COMPARABLE");
  if (!active.length) return "";

  const dimOf = (axis: AxisId) => input.dimensionOf?.[axis] ?? axis;
  const byDim = new Map<string, Finding[]>();
  for (const f of active) {
    const dim = dimOf(f.axis);
    byDim.set(dim, [...(byDim.get(dim) ?? []), f]);
  }

  const groups = [...byDim.entries()].sort(([a], [b]) => a.localeCompare(b));
  const rows = groups
    .map(([dim, findings]) => {
      const body = findings
        .slice(0, MAX_ROWS_PER_DIMENSION)
        .map((f) => {
          const cls = f.severity === "CRITICAL" ? "fail" : f.severity === "WARNING" ? "" : "";
          // A row-level finding has no field; its status (NEW, MISSING, KEY_AMBIGUOUS…) is what tells them apart.
          const where = f.field ? `${f.axis} · ${f.field}` : `${f.axis} · ${f.status}`;
          const note = f.note ? `<div class="sm">${esc(f.note)}</div>` : "";
          const waived = f.waived ? ` <span class="sm">(waived)</span>` : "";
          return `<tr>
      <td><code>${esc(f.key)}</code><div class="sm">${esc(where)}</div>${note}</td>
      <td>${esc(fmtValue(f.baseline))}</td>
      <td>${esc(fmtValue(f.current))}</td>
      <td><span class="status ${cls}">${esc(STATUS_LABEL[f.severity])}</span>${waived}</td>
    </tr>`;
        })
        .join("\n    ");
      const more =
        findings.length > MAX_ROWS_PER_DIMENSION
          ? `<tr><td colspan="4" class="sm">… ${findings.length - MAX_ROWS_PER_DIMENSION} more finding(s) in this dimension — see report.json</td></tr>`
          : "";
      return `<tr><td colspan="4"><strong>${esc(dim)}</strong> — ${findings.length} finding(s)</td></tr>
    ${body}
    ${more}`;
    })
    .join("\n    ");

  return `<section class="vlds">
  <h2>Key Validations</h2>
  <table class="cfg-tbl">
    <tr><th>Key / field</th><th>${esc(wordingFor(input.reference).expectedHeader)}</th><th>Actual</th><th>Status</th></tr>
    ${rows}
  </table>
</section>`;
}

/**
 * Rows shown per dimension before the table defers to `report.json`. A 2 364-row catalog can
 * produce hundreds of findings on one dimension, and a report nobody scrolls to the end of is a
 * report nobody reads — the cap is stated in the row that replaces the rest, never silent.
 */
const MAX_ROWS_PER_DIMENSION = 40;

function fmtValue(v: unknown): string {
  if (v === undefined) return "—";
  if (v === null) return "null";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
