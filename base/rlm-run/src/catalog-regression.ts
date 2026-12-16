// ══════════════════════════════════════════════════════════
// ── Catalog regression — a fresh read of the org, compared with a CHOSEN baseline ──
// ══════════════════════════════════════════════════════════
//
// The question a tester asks before anything else: "did the catalog change since the etalon?". The CLI has
// answered it for months in two commands (`discover`, then `compare --baseline`). The dashboard could not:
// its only catalog button read the org and offered to REPLACE the baseline — which takes today's state as the
// truth instead of checking it against yesterday's, the opposite act.
//
// So this is that question as ONE operation both doors share, and it never writes a baseline:
//
//   1. the baseline is read FIRST — an unknown or unreadable label refuses before a minute of discovery is
//      spent, and before the capture `current` points at moves;
//   2. a fresh capture is taken (read-only against the org; `current` advances, which is what a discovery is);
//   3. the capture is compared with the baseline by `runCompare`, under the engagement's severity and waivers;
//   4. the result is written as ONE published run (`report.json`, `report.html`) by `writeCatalogCompareResult`,
//      the writer the CLI uses too — so History lists both doors' runs alike.
//
// Accepting the differences — re-freezing — stays a separate, explicit act. Nothing here can do it.
//
// The discovery is a parameter (`discover`), not a call to `runDiscovery` made here: the door owns the
// connection, the locks and the engagement's scope policy, exactly as it does for its own discover button,
// and a test can hand in a capture without an org.

import type { EngagementPaths, Finding } from "@rlm/contracts";
import { stampId } from "@rlm/contracts";
import { type LoadedCapture, readCapture } from "@rlm/discovery";
import { axisById } from "@rlm/platform";
import { baselineFileOf, readCatalogBaseline } from "./baseline-store";
import { type CompareOptions, type CompareRunResult, runCompare } from "./compare";
import { beginRunResult } from "./run-result-store";

/** What the regression report renders — the shape `renderRegressionReport` (rlm-report) accepts. */
export interface CatalogRegressionReport {
  runId: string;
  org: string;
  instanceUrl?: string;
  startedAt: number;
  durationMs: number;
  reference: CompareRunResult["reference"];
  capture: {
    captureId: string;
    capturedAt: string;
    release: string;
    scopeStrategy: string;
    productCount: number;
  };
  verdict: CompareRunResult["verdict"]["verdict"];
  counts: CompareRunResult["verdict"]["counts"];
  coverage: CompareRunResult["coverage"];
  findings: Finding[];
  dimensionOf: Record<string, string>;
  /** Per axis, the sObject it reads — how the report names an area ("Pricebook entries", not `pbes`). */
  areas: Record<string, { object: string }>;
  drift: string[];
  gaps: Record<string, string>;
}

/** Injected because `rlm-run` may not import the renderer (MODULE-MAP); the doors pass `renderRegressionReport`. */
export type CatalogRegressionRenderFn = (report: CatalogRegressionReport) => string;

export interface WrittenCatalogCompare {
  runId: string;
  jsonFile: string;
  htmlFile: string;
}

/**
 * Write one catalog comparison as a published run. Moved here from `scripts/compare.ts` so the dashboard's
 * catalog regression writes the very same files — two writers of one report kind drift, and History reads both.
 */
export function writeCatalogCompareResult(input: {
  paths: EngagementPaths;
  profile: { org: string; label?: string; instanceUrl?: string };
  capture: LoadedCapture;
  result: CompareRunResult;
  startedAt: number;
  renderHtml: CatalogRegressionRenderFn;
  now?: Date;
}): WrittenCatalogCompare {
  const { paths, profile, capture, result } = input;
  const runId = stampId(input.now ?? new Date(), capture.captureId.slice(-6));
  const out = beginRunResult(paths.reportDir(runId));
  const { verdict, findings } = result;
  const jsonFile = out.record({
    runId,
    org: profile.org,
    reference: result.reference,
    capture: { captureId: capture.captureId, capturedAt: capture.meta.capturedAt },
    verdict: verdict.verdict,
    counts: verdict.counts,
    reasons: verdict.reasons,
    coverage: result.coverage,
    epsilon: result.reference.epsilon,
    drift: result.drift,
    gaps: result.gaps,
    findings,
  });
  const dimensionOf: Record<string, string> = {};
  const areas: Record<string, { object: string }> = {};
  for (const axis of [...result.coverage.compared, ...Object.keys(result.coverage.skipped)]) {
    const def = axisById.get(axis);
    if (def?.dimension) dimensionOf[axis] = def.dimension;
    if (def?.object) areas[axis] = { object: def.object };
  }
  const htmlFile = out.html(
    input.renderHtml({
      runId,
      org: profile.label ?? profile.org,
      ...(profile.instanceUrl ? { instanceUrl: profile.instanceUrl } : {}),
      startedAt: input.startedAt,
      durationMs: Date.now() - input.startedAt,
      reference: result.reference,
      capture: {
        captureId: capture.captureId,
        capturedAt: capture.meta.capturedAt,
        release: capture.meta.release,
        scopeStrategy: capture.scope.strategy,
        productCount: capture.scope.productCount,
      },
      verdict: verdict.verdict,
      counts: verdict.counts,
      coverage: result.coverage,
      findings,
      dimensionOf,
      areas,
      drift: result.drift,
      gaps: result.gaps,
    }),
  );
  out.publish({ kind: "regression", runId });
  return { runId, jsonFile, htmlFile };
}

export interface CatalogRegressionInput {
  paths: EngagementPaths;
  profile: { org: string; label?: string; instanceUrl?: string };
  /** The catalog baseline to compare with. Required — there is no default etalon. */
  label: string;
  /** Takes a fresh capture and returns its id. The door supplies it (connection, locks, scope policy). */
  discover: () => Promise<{ captureId: string }>;
  options: CompareOptions;
  renderHtml: CatalogRegressionRenderFn;
  log?: (line: string) => void;
}

export type CatalogRegressionResult =
  | {
      ok: true;
      runId: string;
      label: string;
      captureId: string;
      verdict: CompareRunResult["verdict"]["verdict"];
      counts: CompareRunResult["verdict"]["counts"];
      /** Findings per axis and status — the shape a person scans first. */
      byAxis: Record<string, Record<string, number>>;
      /** The first findings, in the comparison's order. The full list is in the report. */
      findings: Finding[];
      totalFindings: number;
      compared: number;
      notComparable: Record<string, string>;
      partial: Record<string, string>;
      drift: string[];
      gaps: Record<string, string>;
      durationMs: number;
    }
  | { ok: false; refusal: "no-label" | "no-baseline" | "unreadable-baseline"; message: string; have?: string[] };

const FIRST_FINDINGS = 25;

export async function runCatalogRegression(input: CatalogRegressionInput): Promise<CatalogRegressionResult> {
  const startedAt = Date.now();
  const log = input.log ?? (() => {});
  const label = input.label.trim();
  if (!label) {
    return { ok: false, refusal: "no-label", message: "pick the catalog baseline to compare with — there is no default etalon" };
  }

  // FIRST, before the org is read: a typo in a label must not cost a minute of discovery and move `current`.
  const read = readCatalogBaseline(input.paths, input.profile.org, label);
  if (read.state === "absent") {
    return {
      ok: false,
      refusal: "no-baseline",
      message: `no catalog baseline "${label}" for org "${input.profile.org}" at ${baselineFileOf(input.paths, input.profile.org, "catalog", label)}`,
    };
  }
  if (read.state !== "ok") {
    return {
      ok: false,
      refusal: "unreadable-baseline",
      message:
        `the catalog baseline "${label}" cannot be read: ` +
        (read.state === "corrupt" ? read.error : `baseline version ${JSON.stringify(read.version)} is not one this build reads`),
    };
  }
  const baseline = read.value;
  log(`baseline  "${baseline.label}" · from capture ${baseline.fromCapture} · frozen ${baseline.frozenAt}`);

  log("reading the org — a fresh capture (read-only)…");
  const { captureId } = await input.discover();
  const capture = readCapture(input.paths, input.profile.org, captureId);
  log(`capture   ${capture.captureId} · ${capture.scope.productCount} products · scope "${capture.scope.strategy}"`);

  const result = runCompare({ reference: { kind: "baseline", baseline }, capture, org: input.profile.org, ...input.options });
  const written = writeCatalogCompareResult({
    paths: input.paths,
    profile: input.profile,
    capture,
    result,
    startedAt,
    renderHtml: input.renderHtml,
  });
  log(`verdict   ${result.verdict.verdict} · ${result.findings.length} finding(s)`);

  const byAxis: Record<string, Record<string, number>> = {};
  for (const f of result.findings) {
    const row = (byAxis[f.axis] ??= {});
    row[f.status] = (row[f.status] ?? 0) + 1;
  }
  return {
    ok: true,
    runId: written.runId,
    label,
    captureId: capture.captureId,
    verdict: result.verdict.verdict,
    counts: result.verdict.counts,
    byAxis,
    findings: result.findings.slice(0, FIRST_FINDINGS),
    totalFindings: result.findings.length,
    compared: result.coverage.compared.length,
    notComparable: result.coverage.skipped,
    partial: result.coverage.partial ?? {},
    drift: result.drift,
    gaps: result.gaps,
    durationMs: Date.now() - startedAt,
  };
}
