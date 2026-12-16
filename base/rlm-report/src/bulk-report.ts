// ══════════════════════════════════════════════════════════
// ── The bulk report — one file, one full report per quote ──
// ══════════════════════════════════════════════════════════
//
// A bulk run priced N products on N quotes. Its report used to be the SUMMARY only: a Key Validations
// table with one row per product, expected beside actual. That answers "did they all pass" and nothing
// else — for a product that failed there was no way to see which step broke, what the quote looked
// like, or what the org actually returned, because the per-product HTML is deliberately not written
// (207 report files is not a report — owner, 2026-07-30).
//
// So the whole report for every quote now lives in ONE file, and the summary's own Key Validations
// table is what jumps to them — each of its rows links to that product's section further down.
//
// ── What is new here, and what is deliberately not ──
//
// The report format is a frozen spec (`docs/spec/report-format.md`), and its adaptation clause allows
// optional extensions "ported from an existing implementation, never re-invented". There is no prior
// art for one file holding N reports — the source project renders each product's report as its own
// document on demand (`REV src/ui-tests/report-html.ts`), so a port was not available. What made this
// safe to build anyway is that **nothing inside a report changed**:
//
//   · every per-product section is `renderReportBody` — the frozen renderer, unmodified, the same
//     function and the same output the Single test produces. Not a summary of it that could drift
//   · the navigation is the frozen Key Validations table itself, using the `link` field `CheckRow`
//     already had. No new table, no new colour, no new component — see the note below about the
//     separate index that existed for one commit
//   · the shell and the stylesheet appear ONCE, which is the reason `renderReportBody` was split out
//     of `renderReportHtml` at all. Concatenating whole documents would emit N `<html>` elements and
//     N copies of the CSS
//
// So the only invention is the CONTAINER and the navigation, and the sections it contains are exactly
// what the spec froze. That distinction is what makes this an extension rather than a redesign, and it
// is written here because a future reader will otherwise reasonably ask.
//
// ── Anchors are `p001`, matching the child run id ──
//
// A sweep names each product's run `{sweepRunId}_p{NNN}`. The anchors reuse that suffix, so a summary
// row's link, a directory on disk and a section in this file all name the same thing. Deriving the
// anchor from the product CODE instead would need escaping and would break the moment two entries of
// one product are swept.

// The report shapes live in `render.ts`, not in contracts — a deliberate boundary noted in
// `ReportRenderFn`'s own comment: moving the frozen spec's vocabulary into contracts is a bigger
// decision than this file should take.
import {
  css,
  esc,
  renderReportBody,
  videoDataUri,
  type CheckRow,
  type ReportPrices,
  type ReportStep,
  type UiReportResult,
} from "./render";

/**
 * One product's place in the file: its own complete report, and nothing else.
 *
 * It also carried `verdict`, `expected` and `actual` while the separate index table existed. Removed
 * with it: the summary's check row already holds all three, and a second copy of a price in a second
 * shape is how two numbers for one fact start to disagree.
 */
export interface BulkSection {
  /** 1-based, and it becomes the anchor `p001` — the same suffix as the product's run id. */
  index: number;
  code: string;
  /** Everything `renderReportBody` needs. Absent → no section, and the summary row carries no link. */
  result?: UiReportResult;
  steps?: ReportStep[];
  prices?: ReportPrices | null;
  checks?: CheckRow[];
  /**
   * The product's own recording, by FILENAME only — read back from that run's `report.json`, which
   * records exactly this so a report rendered on a different machine (or a different run entirely,
   * for a UI Bulk sweep whose products never ran here) can still find it. Resolved against
   * `result.artifactsDir`, the same directory `renderReportBody` already reads that run's screenshots
   * from — a run whose own video could not be found this way could not find its screenshots either.
   */
  video?: string | null;
}

const anchorOf = (index: number): string => `p${String(index).padStart(3, "0")}`;

// ── There is NO index table here, and there was for exactly one commit ──
//
// It listed every product with its expected price, actual price and status, above a summary whose Key
// Validations table lists every product with its expected price, actual price and status. The owner saw
// the duplication in the first render. The rows were identical because they are the same fact.
//
// So the SUMMARY's own table is the index: `bulk.ts` puts `link: "#pNNN"` on each of its check rows,
// and `renderReportBody` renders an in-page link with a `↓` instead of a new-tab link with a `↗`. One
// table, the frozen one, doing both jobs — which is what the reuse rule asks for and what the second
// table quietly refused.

/**
 * One document: the sweep's summary — whose check rows link downward — then every quote's own report.
 *
 * `summary` and `summaryChecks` are exactly what the sweep already passed to `renderReportHtml`, so
 * the top of the file is unchanged from what it produced before.
 */
export function renderBulkReportHtml(
  summary: UiReportResult,
  summaryChecks: CheckRow[],
  sections: readonly BulkSection[],
): string {
  const withReports = sections.filter((s) => s.result);
  const bodies = withReports
    .map((s) => {
      // `scroll-margin-top` is deliberately not needed: this page has no sticky header, so an anchor
      // lands where it says it does. If one is ever added, that is the fix — not an offset here.
      const back =
        `<div class="generated" style="padding-top:14px">` +
        `<a class="lnk" href="#bulk-index">↑ back to the list of quotes</a></div>`;
      return (
        `<div id="${anchorOf(s.index)}">` +
        renderReportBody(
          s.result!,
          s.steps ?? [],
          s.prices ?? null,
          videoDataUri(s.result!.artifactsDir, s.video),
          s.checks ?? [],
        ) +
        back +
        `</div>`
      );
    })
    .join("\n");

  // The executor from the summary, read the way `reportTitle` reads it: the method swaps labels, and this one
  // said API for a UI sweep too.
  const kind = summary.method === "API" ? "API" : "UI";
  const title =
    `Salesforce ${(summary.sandbox || "").toUpperCase()} bulk ${kind} test report — ` +
    `${sections.length} product(s) — ${summary.runId}`;

  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1.0"/>\n` +
    `<title>${esc(title)}</title>\n` +
    // ONE copy of the stylesheet for the whole file — the point of the body/shell split.
    `<style>${css()}</style></head><body>` +
    // The anchor goes on the SUMMARY's validations section only — one id, not one per product body.
    // The summary is the only body that omits Test Configuration: every product section below carries
    // the same Environment card, so the summary's copy is the first of N+1 identical ones.
    renderReportBody(summary, [], null, null, summaryChecks, {
      checksAnchor: "bulk-index",
      omitConfig: true,
    }) +
    bodies +
    `</body></html>`
  );
}
