// ══════════════════════════════════════════════════════════
// ── runPricedCompare — a sweep against the frozen PRICED baseline ──
// ══════════════════════════════════════════════════════════
//
// "Does the pricing ENGINE still compute what it computed?" A frozen priced baseline on one side, a
// sweep's own `report.json` on the other. Two files in, a result value out: no org, no lock, no budget.
// The right-hand side is a SWEEP rather than a capture because computed prices were never in a capture —
// that asymmetry is the whole reason the priced kind exists (DATA-LAYOUT §2b).
//
// ── Why this is not left in the CLI script ──
//
// It lived in `scripts/compare.ts`, and the cost showed in exactly the place this module exists to
// prevent: the catalog door took the engagement's policy through `runCompare`, the priced door called
// `applySeverity(…, undefined, …)` and never saw a waiver. Logic in a script has nowhere to put a test
// and no second door to share it with — the same argument that moved freezing into `freeze.ts`.
//
// What stays at the door is presentation: printing, writing the report files, exit codes.
//
// ── Refusals are values, never thrown ──
//
// "There is no baseline under that label" is an answer a person has to read, not an exceptional
// condition — the convention `freezePricedFromRun` set. A corrupt file used to propagate as a raw JSON
// parse exception; both sides are now read through their stores, and an unreadable one is a refusal that
// names the file and the reason — still a fault surfaced (the door exits non-zero), now one a person can act on.

import {
  type EngagementPaths,
  type Finding,
  type PricedBaseline,
  type PricedProduct,
  stampId,
} from "@rlm/contracts";
import { runShortId } from "@rlm/infra";
import {
  applySeverity,
  applyWaivers,
  comparePriced,
  computeVerdict,
  PRICED_AXIS,
  type PricedComparison,
  pricedRow,
  type VerdictResult,
} from "@rlm/baseline";
import type { CompareOptions } from "./compare";
import { baselineFileOf, readPricedBaseline } from "./baseline-store";
import { beginRunResult, describeUnreadable, readSweepResult, type SweepReportFile } from "./run-result-store";

export interface PricedCompareInput extends CompareOptions {
  paths: EngagementPaths;
  org: string;
  /** The priced baseline's label. No default, for the reason the catalog door has none. */
  label: string;
  /** The sweep whose `report.json` is the current side. */
  fromRun: string;
}

export type PricedCompareRefusal =
  | "no-baseline"
  | "unreadable-baseline"
  | "no-run"
  | "unpublished-run"
  | "not-a-sweep"
  | "wrong-org";

export interface RefusedPricedCompare {
  ok: false;
  refusal: PricedCompareRefusal;
  /** Printed verbatim by a door — it carries the path and, where there is one, the fixing command. */
  message: string;
}

export interface PricedCompareRun {
  ok: true;
  baseline: PricedBaseline;
  /** The sweep's own `runId` as it recorded it. May be absent on an old sweep — the door falls back. */
  comparedRun?: string;
  /** When that sweep started, as it recorded it — a report says "run on" from this, never from the time of rendering. */
  comparedAt?: string;
  /** The sweep projected onto the comparator's shape — the same rule the freeze uses. */
  products: PricedProduct[];
  comparison: PricedComparison;
  /** Ranked by the severity policy in force, then marked by the waivers in force. */
  findings: Finding[];
  verdict: VerdictResult;
}

export type PricedCompareResult = PricedCompareRun | RefusedPricedCompare;

/**
 * The ONE judgement of a priced comparison: rank by the engagement's severity policy, mark its waivers,
 * compute the verdict with the coverage. Both priced doors call it — the offline compare and the etalon
 * rows inside a run. Measured before it existed: the run ranked with `applySeverity(…, undefined)` and
 * never saw a waiver, so one comparator gave two decisions — a waived price move FAILed the run and
 * passed the compare.
 */
export function judgePriced(
  comparison: PricedComparison,
  options: CompareOptions = {},
): { findings: Finding[]; verdict: VerdictResult } {
  // Every priced finding sits on the one priced axis, whose dimension is pricing by definition.
  const findings = applyWaivers(
    applySeverity(comparison.findings, options.severityPolicy, () => ({ dimension: "pricing" })),
    options.waivers ?? { waivers: [] },
  );
  // With the coverage: a refused or empty comparison is the verdict NOT_COMPARABLE, so report.json and the
  // door's exit code can no longer disagree about whether anything was measured.
  return { findings, verdict: computeVerdict(findings, "baseline", comparison.coverage) };
}

/** Load both sides, compare, rank, waive, and compute the verdict. Pure over the two files. */
export function runPricedCompare(input: PricedCompareInput): PricedCompareResult {
  const baselineFile = baselineFileOf(input.paths, input.org, "priced", input.label);
  const etalon = readPricedBaseline(input.paths, input.org, input.label);
  if (etalon.state === "absent") {
    return {
      ok: false,
      refusal: "no-baseline",
      message: `no priced baseline at ${baselineFile}. Freeze one: npm run freeze -- … --from-run <runId>`,
    };
  }
  // A corrupt etalon used to escape as a raw JSON parse exception. It is a refusal that names the file now —
  // still loud (the door exits non-zero), and now it says what to look at.
  if (etalon.state !== "ok") {
    return {
      ok: false,
      refusal: "unreadable-baseline",
      message:
        `the priced baseline at ${baselineFile} cannot be read: ` +
        (etalon.state === "corrupt" ? etalon.error : `baseline version ${JSON.stringify(etalon.version)} is not one this build reads`),
    };
  }
  const baseline = etalon.value;

  const sweepDir = input.paths.reportDir(input.fromRun);
  const read = readSweepResult(input.paths, input.fromRun);
  if (read.state === "absent") {
    return { ok: false, refusal: "no-run", message: `no run at ${sweepDir}.` };
  }
  if (read.state === "not-a-sweep") {
    return {
      ok: false,
      refusal: "not-a-sweep",
      message: `${sweepDir} is a "${read.kind}" run, not a sweep — it prices one product.`,
    };
  }
  // An unfinished, corrupt or unknown-format sweep is not compared: a verdict over half a result would be a
  // verdict about the crash. Legacy IS compared — reading is not approving — and the comparison says so.
  if (read.state !== "ok" && read.state !== "legacy") {
    return { ok: false, refusal: "unpublished-run", message: `run ${input.fromRun} cannot be compared: ${describeUnreadable(read)}.` };
  }
  const sweep: SweepReportFile = read.value;

  // Whose prices: a sweep of another org compared as this one's would put one org's numbers under the
  // other's name. A sweep too old to say is compared, with the gap stated.
  if (sweep.org && sweep.org !== input.org) {
    return {
      ok: false,
      refusal: "wrong-org",
      message: `run ${input.fromRun ?? sweep.runId ?? ""} measured org "${sweep.org}", not "${input.org}".`,
    };
  }

  // Project the sweep the same way the freeze does, so the two sides are built by one rule. A second
  // projection here is how the etalon and the run come to disagree about what a product IS.
  const products: PricedProduct[] = (sweep.outcomes ?? []).map((out) => ({
    code: out.code,
    ...(out.expectedUnitPrice !== undefined ? { expectedUnitPrice: out.expectedUnitPrice } : {}),
    priced: (out.prices?.lines ?? []).length > 0,
    lines: out.prices?.lines ?? [],
    ...(out.prices?.subtotal !== undefined ? { subtotal: out.prices.subtotal } : {}),
    ...(out.prices?.grandTotal !== undefined ? { grandTotal: out.prices.grandTotal } : {}),
    // The conditions this unit priced under — judged against the etalon's by `comparePriced`, exactly as the
    // run's own inline check judges them.
    ...(out.prices?.contexts?.[out.code] ? { context: out.prices.contexts[out.code] } : {}),
  }));

  // ── "Was it measured" is answered by the DATA, not by the run's verdict ──
  //
  // `prices` absent means the pricing step never ran, so nobody asked; `prices` present with an empty
  // `lines` means it ran and priced nothing, which is a real finding. Reading a verdict instead was
  // fragile in two ways at once: a new verdict value would silently reclassify (the door had a
  // hardcoded PASSED/FAILED pair), and it is wrong TODAY — a product that failed BEFORE the pricing
  // step counts as tested by any verdict test, and its absent prices then read as `priced: false`,
  // producing a false price regression for a question nobody put. Same doctrine as `null` is not `0`
  // in `moneyEqual`, and UNKNOWN is not ABSENT on a probe: the absence of an answer is not an answer.
  const notMeasured = (sweep.outcomes ?? []).filter((out) => !out.prices).map((out) => out.code);

  const comparison = comparePriced(baseline, {
    products,
    currency: sweep.currency ?? "",
    pricebook: sweep.pricebook ?? "",
    // A sweep written before this field existed reads as a SLICE, which under-claims coverage rather
    // than inventing regressions — the safe direction for a missing fact.
    ...(sweep.fullWidth !== undefined ? { fullWidth: sweep.fullWidth } : {}),
    notMeasured,
  });
  const { findings, verdict } = judgePriced(comparison, input);

  if (!sweep.org) comparison.notes.push("the sweep records no org (written before sweeps did) — its org was not verified");
  if (read.state === "legacy") {
    comparison.notes.push("the sweep predates published results (no published.json) — read as legacy; nothing shows its writer finished");
  }
  return {
    ok: true,
    baseline,
    ...(sweep.runId !== undefined ? { comparedRun: sweep.runId } : {}),
    ...(typeof sweep.startedAt === "string" ? { comparedAt: sweep.startedAt } : {}),
    products,
    comparison,
    findings,
    verdict,
  };
}

// ══════════════════════════════════════════════════════════
// ── The priced comparison as a published run — one writer for the CLI and the dashboard ──
// ══════════════════════════════════════════════════════════
//
// Moved from `scripts/compare.ts` for the reason the catalog writer moved: the dashboard compares a sweep with a
// priced etalon too, and two writers of one report kind drift. The report states the etalon's STATUS in its
// reference label: comparing with a candidate detects that a computed price changed, and says nothing about
// whether the price was ever right — a reader of the page must not have to open the baseline file to learn that.

/** What the regression renderer takes for a priced comparison — the shape `renderRegressionReport` accepts. */
export interface PricedRegressionReport {
  runId: string;
  org: string;
  startedAt: number;
  durationMs: number;
  reference: {
    kind: "baseline";
    subject: "Price";
    label: string;
    provenance: { from: "run"; id: string };
    asOf: string;
    frozenBy: string;
    release: string;
    epsilon: number;
    epsilonSource: string;
    productCount: number;
  };
  capture: { captureId: string; capturedAt?: string; release: string; productCount: number };
  verdict: VerdictResult["verdict"];
  counts: VerdictResult["counts"];
  coverage: PricedComparison["coverage"];
  findings: Finding[];
  dimensionOf: Record<string, string>;
  areas: Record<string, { label: string }>;
  approval: "candidate" | "approved" | "unrecorded";
  conditions: Array<{ label: string; value: string }>;
  prices: PricedPriceRow[];
}

/** One price figure of one product, snapshot beside the run — the shape the renderer's price table takes. */
export interface PricedPriceRow {
  product: string;
  metric: string;
  currency?: string;
  baseline?: number | null;
  current?: number | null;
  change?: number;
  result: "unchanged" | "changed" | "not-compared" | "not-received" | "not-in-run" | "not-in-snapshot";
  reason?: string;
}

/** The price figures a single-line product is compared on, in the order a reader reads a quote line. */
const PRICE_FIGURES = ["unitPrice", "listPrice", "netUnitPrice", "totalPrice"] as const;
/** A multi-line product is compared on its totals only — `pricedRow` says why. */
const TOTAL_FIGURES = ["subtotal", "grandTotal"] as const;

/**
 * The price table of a comparison, product by product and figure by figure — built from the SAME projection the
 * comparator uses (`pricedRow`), and from the comparison's own verdict per product, so the table cannot call a
 * product compared that the comparison excluded. A product whose conditions differ, or that got no price, is
 * stated with its reason and never shown as a match.
 */
export function pricedPriceRows(run: Pick<PricedCompareRun, "baseline" | "products" | "comparison">, epsilon: number): PricedPriceRow[] {
  const snap = new Map(run.baseline.products.map((p) => [p.code, p]));
  const now = new Map(run.products.map((p) => [p.code, p]));
  const out: PricedPriceRow[] = [];
  for (const standing of run.comparison.products) {
    const b = snap.get(standing.code);
    const c = now.get(standing.code);
    const bRow = b ? pricedRow(b) : undefined;
    const cRow = c ? pricedRow(c) : undefined;
    const lines = (b?.lines.length ?? 0) > 1 || (c?.lines.length ?? 0) > 1 ? TOTAL_FIGURES : PRICE_FIGURES;
    const currency = (b?.lines[0]?.currencyIsoCode ?? c?.lines[0]?.currencyIsoCode ?? b?.context?.currency) as string | undefined;
    const reason = standing.reasons?.length ? standing.reasons.join("; ") : undefined;
    for (const metric of lines) {
      const bv = bRow?.[metric] as number | null | undefined;
      const cv = cRow?.[metric] as number | null | undefined;
      if (bv === undefined && cv === undefined && standing.status === "compared") continue; // a figure neither side carries
      const both = typeof bv === "number" && typeof cv === "number";
      const result: PricedPriceRow["result"] =
        standing.status === "excluded"
          ? "not-compared"
          : standing.status === "unmeasured"
            ? "not-received"
            : standing.status === "not-attempted"
              ? "not-in-run"
              : !b
                ? "not-in-snapshot"
                : both && Math.abs(cv - bv) <= epsilon
                  ? "unchanged"
                  : "changed";
      out.push({
        product: standing.code,
        metric,
        ...(currency ? { currency } : {}),
        ...(bv !== undefined ? { baseline: bv } : {}),
        ...(cv !== undefined ? { current: cv } : {}),
        ...(both ? { change: Math.round((cv - bv) * 1e6) / 1e6 } : {}),
        result,
        ...(reason && result !== "unchanged" && result !== "changed" ? { reason } : {}),
      });
    }
  }
  return out;
}

/**
 * The conditions the snapshot's prices were computed under, as a reader names them — one value when every
 * product shares it, "varies by product" when they do not, nothing when none recorded it.
 */
export function pricedConditions(baseline: PricedBaseline): Array<{ label: string; value: string }> {
  const contexts = baseline.products.map((p) => p.context).filter((c): c is NonNullable<typeof c> => Boolean(c));
  const one = (label: string, pick: (c: (typeof contexts)[number]) => unknown) => {
    const values = [...new Set(contexts.map((c) => JSON.stringify(pick(c) ?? null)))];
    if (!contexts.length || (values.length === 1 && values[0] === "null")) return [];
    return [{ label, value: values.length === 1 ? String(JSON.parse(values[0]!)) : "varies by product" }];
  };
  return [
    ...one("Price book", (c) => c.pricebook),
    ...one("Currency", (c) => c.currency),
    ...one("Selling model", (c) => c.sellingModel),
    ...one("Quantity", (c) => c.quantity),
    ...one("Discount %", (c) => c.discountPercent),
    ...one("Products per quote", (c) => c.productsOnQuote),
    ...one("Run as", (c) => c.persona),
  ];
}

/** Injected — `rlm-run` may not import the renderer (MODULE-MAP); the doors pass `renderRegressionReport`. */
export type PricedRegressionRenderFn = (report: PricedRegressionReport) => string;

/** The etalon's status in words a report and a page print — "unrecorded" is said, never assumed approved. */
export function pricedBaselineStatus(baseline: Pick<PricedBaseline, "status">): "candidate" | "approved" | "unrecorded" {
  return baseline.status ?? "unrecorded";
}

/**
 * How many products the verdict actually speaks for, and the words a headline must carry when that is not all
 * of them.
 *
 * The verdict stays what it is — a NOT_COMPARABLE row does not fail it, by design — but a headline that prints
 * "unchanged" over two products while one of them was excluded for its pricing context, or never priced, is a
 * green over half the evidence. Measured on a real sweep, 2026-10-15: a quantity change and a product with no
 * prices each printed "✓ PRICES UNCHANGED" with 1 of 2 products compared. `note` is null only when every
 * product the etalon and the run share was compared.
 */
export function pricedCoverage(comparison: Pick<PricedComparison, "products">): { compared: number; total: number; note: string | null } {
  const total = comparison.products.length;
  const compared = comparison.products.filter((p) => p.status === "compared").length;
  return { compared, total, note: compared === total ? null : `only ${compared} of ${total} product(s) compared — the rest are named with their reasons` };
}

export function writePricedCompareResult(input: {
  paths: EngagementPaths;
  profile: { org: string; label?: string };
  run: PricedCompareRun;
  /** The sweep that was compared, as the caller named it — used when the sweep recorded no runId of its own. */
  fromRun: string;
  startedAt: number;
  renderHtml: PricedRegressionRenderFn;
  now?: Date;
}): { runId: string; jsonFile: string; htmlFile: string } {
  const { run } = input;
  const { baseline, products, comparison: result, findings, verdict } = run;
  const status = pricedBaselineStatus(baseline);
  const runId = stampId(input.now ?? new Date(), runShortId());
  const out = beginRunResult(input.paths.reportDir(runId));
  const jsonFile = out.record({
    kind: "priced-regression",
    runId,
    // WHOSE comparison, as a machine id — a priced report recorded none, so the dashboard could not tell which
    // org's History it belonged to. The baseline and the sweep are both this org's (the compare refuses otherwise).
    org: input.profile.org,
    baseline: baseline.label,
    baselineStatus: status,
    fromRun: baseline.fromRun,
    comparedRun: run.comparedRun,
    ...verdict,
    coverage: result.coverage,
    partial: result.partial,
    products: result.products,
    marks: result.marks,
    findings,
  });
  const htmlFile = out.html(
    input.renderHtml({
      runId,
      org: input.profile.label ?? input.profile.org,
      startedAt: input.startedAt,
      durationMs: Date.now() - input.startedAt,
      reference: {
        kind: "baseline",
        subject: "Price",
        // The status is its own row in the report ("Candidate — a snapshot for comparison; not approved by the
        // business"), so the label stays a name a reader can find on the Baselines tab.
        label: `snapshot "${baseline.label}"`,
        provenance: { from: "run", id: baseline.fromRun },
        asOf: baseline.frozenAt.slice(0, 10),
        frozenBy: baseline.frozenBy,
        release: baseline.release,
        epsilon: baseline.epsilon,
        epsilonSource: "the priced baseline",
        productCount: baseline.products.length,
      },
      capture: {
        captureId: run.comparedRun ?? input.fromRun,
        // When the SWEEP ran — it was the time of rendering, which is when nothing was priced.
        ...(run.comparedAt ? { capturedAt: run.comparedAt } : {}),
        release: baseline.release,
        productCount: products.length,
      },
      verdict: verdict.verdict,
      counts: verdict.counts,
      coverage: result.coverage,
      findings,
      dimensionOf: { [PRICED_AXIS]: "pricing" },
      areas: { [PRICED_AXIS]: { label: "Products priced on quotes" } },
      approval: status,
      conditions: pricedConditions(baseline),
      prices: pricedPriceRows(run, baseline.epsilon),
    }),
  );
  out.publish({ kind: "priced-regression", runId });
  return { runId, jsonFile, htmlFile };
}
