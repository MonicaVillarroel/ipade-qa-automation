// ══════════════════════════════════════════════════════════
// ── REPORT — what a run produces (DATA-LAYOUT §3) ─────────
// ══════════════════════════════════════════════════════════

import type { Finding, Severity, Verdict } from "./core";

/** report.json — the machine-readable result. Names BOTH sides of the comparison. */
export interface RunReport {
  runId: string;
  org: string;
  /** Baseline label this run compared against. */
  baseline: string;
  /** Capture id the current side came from. */
  capture: string;
  verdict: Verdict;
  counts: Record<Lowercase<Severity>, number>;
  findings: Finding[];
  /** Which executor produced the run — swaps report labels only, never the layout. */
  method?: "UI" | "API";
  startedAt?: string;
  durationMs?: number;
}

/**
 * The report renderer, as its CALLERS see it.
 *
 * `rlm-run` may not import `rlm-report` (MODULE-MAP), which is what keeps the report format
 * swappable — so a run takes its renderer as a parameter. That parameter was typed `unknown` and
 * cast at every use, in three separate hand-written shapes: an inline structural signature in
 * `flow-report`, a different inline one in `bulk`, and `as never` in `quote-run`. Three
 * declarations of one contract is the defect the reuse rule exists to prevent, and the cast meant
 * a renderer that changed shape would compile everywhere and fail at run time.
 *
 * The parameters are `any` deliberately, and it is worth being precise about what that buys and
 * what it does not:
 *
 *   caught  — a renderer that stops returning a string, one that gains a required 6th parameter,
 *             and any call site passing the wrong ARITY, because all of them now check against
 *             ONE declaration instead of three
 *   NOT caught — the shape of each argument. Typing those properly means moving `UiReportResult`,
 *             `StepRecord`, `CartPrices` and `CheckRow` out of `rlm-report` and into this file, so
 *             that both sides can name them. That is a real option and a bigger move: those shapes
 *             are the FROZEN report spec's own vocabulary, and relocating them touches `docs/spec/`.
 *             Named here so the next reader knows it was a choice rather than an oversight.
 */
export type ReportRenderFn = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  steps: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prices: any,
  video: string | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  checks?: any,
) => string;

/**
 * Render a BULK run: its summary, an index, and every quote's own complete report in one file.
 *
 * A second injected renderer rather than a flag on the first, because the two take different things:
 * this one needs a SECTION PER PRODUCT, and each section carries its own result, steps, prices and
 * checks. Squeezing that into `ReportRenderFn`'s five positional parameters would mean overloading
 * `steps` to sometimes mean "sections", which is how one function comes to have two contracts.
 *
 * Same `any` trade-off as above, and the same reason: the argument shapes are the frozen report spec's
 * vocabulary and they live in `rlm-report`. Arity and return type are checked against ONE declaration.
 */
export type BulkReportRenderFn = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  summary: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  summaryChecks: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sections: any,
) => string;
