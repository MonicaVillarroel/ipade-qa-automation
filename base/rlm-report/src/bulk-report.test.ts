import { strict as assert } from "node:assert";
import { test } from "node:test";
import { renderBulkReportHtml, type BulkSection } from "./bulk-report";
import { renderReportHtml, type CheckRow, type UiReportResult } from "./render";

// ══════════════════════════════════════════════════════════
// ── The bulk file's structural invariants ─────────────────
// ══════════════════════════════════════════════════════════
//
// These are the properties a browser depends on and a reader cannot check by eye: exactly one document
// shell, exactly one stylesheet, every link landing somewhere, and each section being the REAL report
// rather than a summary of one. They are the reason `renderReportBody` was split out of
// `renderReportHtml`, so they are tested rather than assumed.

const result = (over: Partial<UiReportResult> = {}): UiReportResult =>
  ({
    runId: "20260730-120000-abcdef",
    artifactsDir: "/nowhere",
    sandbox: "DEMO",
    method: "API",
    status: "completed",
    ...over,
  }) as UiReportResult;

const section = (i: number, code: string, over: Partial<BulkSection> = {}): BulkSection => ({
  index: i,
  code,
  result: result({ runId: `20260730-120000-abcdef_p00${i}`, productCode: code }),
  steps: [],
  prices: null,
  checks: [],
  ...over,
});

/**
 * A summary row as `bulk.ts` builds it: the comparison AND the jump, in one row.
 *
 * `link` is passed rather than defaulted, and OMITTED when absent instead of set to `undefined` —
 * `exactOptionalPropertyTypes` is on, and an explicit undefined is not the same as a missing key.
 */
const row = (code: string, link?: string, over: Partial<CheckRow> = {}): CheckRow =>
  ({
    group: "Pricing sweep · USD",
    field: code,
    ...(link ? { link } : {}),
    expected: "10",
    actual: "10",
    status: "PASS",
    ...over,
  }) as CheckRow;

test("bulk report — ONE document shell and ONE stylesheet, whatever the width", () => {
  const html = renderBulkReportHtml(
    result(),
    [row("AAA-1", "#p001"), row("BBB-2", "#p002"), row("CCC-3", "#p003")],
    [section(1, "AAA-1"), section(2, "BBB-2"), section(3, "CCC-3")],
  );
  // Concatenating whole reports would give one <html> and one <style> PER product — not a document a
  // browser is required to render sensibly, and 3× the CSS.
  assert.equal((html.match(/<html/g) ?? []).length, 1);
  assert.equal((html.match(/<style>/g) ?? []).length, 1);
  assert.equal((html.match(/<!DOCTYPE/gi) ?? []).length, 1);
});

test("bulk report — every link in the summary lands on a section that exists", () => {
  const html = renderBulkReportHtml(result(), [row("AAA-1", "#p001"), row("BBB-2", "#p002")], [
    section(1, "AAA-1"),
    section(2, "BBB-2"),
  ]);
  const links = [...html.matchAll(/href="#(p\d{3})"/g)].map((m) => m[1]!);
  assert.deepEqual([...new Set(links)], ["p001", "p002"]);
  for (const anchor of links) {
    assert.ok(html.includes(`id="${anchor}"`), `${anchor} is linked but has no section`);
  }
});

test("bulk report — an in-page link does NOT open a new tab", () => {
  const html = renderBulkReportHtml(result(), [row("AAA-1", "#p001")], [section(1, "AAA-1")]);
  // `target="_blank"` on `#p001` would reload the whole document in a second tab — for a bulk file
  // measured in megabytes that is a visible stall in place of a scroll.
  assert.ok(html.includes(`<a class="lnk" href="#p001">AAA-1 ↓</a>`));
  assert.ok(!/href="#p001"[^>]*target/.test(html));
});

test("bulk report — an EXTERNAL link keeps its new tab and its own glyph", () => {
  const html = renderBulkReportHtml(
    result(),
    [row("AAA-1", "https://example.my.salesforce.com/001")],
    [section(1, "AAA-1")],
  );
  assert.ok(html.includes(`target="_blank"`));
  assert.ok(html.includes("AAA-1 ↗"), "the outward arrow, not the downward one");
});

test("bulk report — a product with no artifacts gets no section, and nothing links to one", () => {
  const html = renderBulkReportHtml(
    result(),
    // `bulk.ts` omits the link for exactly this case; the row still reports the product.
    [row("AAA-1", "#p001"), row("BBB-2", undefined, { status: "FAIL", actual: "crashed" })],
    [section(1, "AAA-1"), { index: 2, code: "BBB-2" }],
  );
  assert.ok(html.includes("BBB-2"), "it still appears in the summary");
  // A link to a section that does not exist is worse than no link: it silently does nothing.
  assert.ok(!html.includes('href="#p002"'));
  assert.ok(!html.includes('id="p002"'));
  assert.ok(html.includes('id="p001"'), "the one that DOES have artifacts is unaffected");
});

test("bulk report — a section IS a full single-run report, not a summary of one", () => {
  const one = section(1, "AAA-1");
  const html = renderBulkReportHtml(result(), [row("AAA-1", "#p001")], [one]);
  // The frozen renderer's own output for that product must appear verbatim. This is the property that
  // stops the per-product view from drifting away from what a Single test shows.
  const single = renderReportHtml(one.result!, [], null, null, []);
  const body = single.slice(single.indexOf('<div class="page">'), single.lastIndexOf("</div>") + 6);
  assert.ok(html.includes(body), "the product's section is the single renderer's body, unchanged");
});

test("bulk report — only the SUMMARY's table carries the return anchor", () => {
  const html = renderBulkReportHtml(result(), [row("AAA-1", "#p001"), row("BBB-2", "#p002")], [
    section(1, "AAA-1"),
    section(2, "BBB-2"),
  ]);
  // One id, not one per product body — duplicate ids make the target ambiguous, and every section
  // renders the same Key Validations component.
  assert.equal((html.match(/id="bulk-index"/g) ?? []).length, 1);
  assert.equal((html.match(/href="#bulk-index"/g) ?? []).length, 2, "one back-link per section");
});

test("bulk report — a single run's report is untouched by the anchor parameter", () => {
  // The anchor is opt-in. A Single test must not grow an id it never had.
  const single = renderReportHtml(result(), [], null, null, [row("AAA-1")]);
  assert.ok(!single.includes('id="bulk-index"'));
});

test("bulk report — no products still produces a readable document", () => {
  const html = renderBulkReportHtml(result(), [], []);
  assert.equal((html.match(/<html/g) ?? []).length, 1);
});

test("bulk report — the title names the executor the sweep ran on, as a single run's title does", () => {
  // Measured: a UI sweep's report was titled "bulk API test report" — the method swaps labels, and this one
  // label was fixed. A reader filing the report by its tab title files a browser sweep as an API one.
  const title = (method: "UI" | "API") =>
    /<title>([^<]*)<\/title>/.exec(renderBulkReportHtml(result({ method }), [], [section(1, "AAA-1")]))![1]!;
  assert.match(title("UI"), /bulk UI test report/);
  assert.doesNotMatch(title("UI"), /API/);
  assert.match(title("API"), /bulk API test report/);
});
