import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import { type CaptureInput, fingerprintOf, writeCapture } from "@rlm/discovery";
import { promoteBaseline } from "@rlm/baseline";
import { runCatalogRegression, type CatalogRegressionReport } from "./catalog-regression";
import { readRunResult } from "./run-result-store";

// The dashboard's catalog regression, offline: a capture on disk stands in for the fresh read, and the
// assertions are the promises the operation makes — the baseline is read first and never written, the
// comparison is the CLI's, and the run is published like the CLI's.

const ORG = "demo";
const LABEL = "etalon";

function engagement(prices: { a: number; b: number }) {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-catreg-")));
  const catalog = (p: { a: number; b: number }) => ({
    pbes: [
      { key: "PROD-1|Monthly|Standard|USD", ProductCode: "PROD-1", UnitPrice: p.a },
      { key: "PROD-2|Monthly|Standard|USD", ProductCode: "PROD-2", UnitPrice: p.b },
    ],
  });
  const capture = (captureId: string, p: { a: number; b: number }): CaptureInput =>
    ({
      paths,
      org: ORG,
      captureId,
      capturedAt: "2026-10-15T12:00:00.000Z",
      release: "67.0",
      toolVersion: "0.1.0",
      probe: { axes: { pbes: { object: "PricebookEntry", state: "LIVE", rowCount: 2 } }, probeOnly: {} },
      fields: { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} },
      scope: { strategy: "all", productCount: 2, pbeCount: 2, truncated: false, coversAllProducts: true },
      catalog: catalog(p),
      identity: { index: {}, health: { pbes: { rows: 2, fallbacks: 0, collisions: 0, collidingKeys: [] } } },
      context: { pricebookIds: [], sellingModelIds: [], currencies: ["USD"] },
    }) as unknown as CaptureInput;
  const frozen = capture("20261014-120000-aaaaaa", { a: 140, b: 260 });
  writeCapture(frozen);
  const file = paths.baselineFile(ORG, "catalog", LABEL);
  mkdirSync(join(paths.root, "baselines", ORG, "catalog"), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify(
      promoteBaseline({
        label: LABEL,
        org: ORG,
        release: "67.0",
        fromCapture: frozen.captureId,
        frozenAt: "2026-10-14T12:05:00.000Z",
        frozenBy: "a-test",
        axes: { pbes: "LIVE" },
        fieldMap: {},
        context: frozen.context,
        scope: frozen.scope,
        fingerprint: fingerprintOf(catalog({ a: 140, b: 260 })),
        rows: catalog({ a: 140, b: 260 }),
      }),
      null,
      2,
    )}\n`,
  );
  let discovered = 0;
  const discover = async () => {
    discovered++;
    const fresh = capture("20261015-120000-bbbbbb", prices);
    writeCapture(fresh);
    return { captureId: fresh.captureId };
  };
  const rendered: CatalogRegressionReport[] = [];
  return {
    paths,
    file,
    discover,
    discovered: () => discovered,
    rendered,
    renderHtml: (r: CatalogRegressionReport) => {
      rendered.push(r);
      return "<html></html>";
    },
  };
}

const profile = { org: ORG, label: "Demo" };

test("catalog regression — an unchanged catalog is a PASS, published as a run, and the baseline is untouched", async () => {
  const e = engagement({ a: 140, b: 260 });
  const before = readFileSync(e.file, "utf-8");
  const out = await runCatalogRegression({ paths: e.paths, profile, label: LABEL, discover: e.discover, options: {}, renderHtml: e.renderHtml });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.verdict, "PASS");
  assert.equal(out.totalFindings, 0);
  assert.equal(out.captureId, "20261015-120000-bbbbbb", "compared the FRESH capture, not the one the baseline came from");
  assert.equal(readFileSync(e.file, "utf-8"), before, "a regression run never writes the baseline");
  const run = readRunResult(e.paths, out.runId);
  assert.equal(run.state, "ok", "the run is published, as the CLI's is");
  assert.match(e.rendered[0]?.reference.label ?? "", /etalon/);
});

test("catalog regression — a moved price is a REGRESSION, counted by axis and status", async () => {
  const e = engagement({ a: 140, b: 999 });
  const out = await runCatalogRegression({ paths: e.paths, profile, label: LABEL, discover: e.discover, options: {}, renderHtml: e.renderHtml });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.verdict, "REGRESSION");
  assert.equal(out.totalFindings, 1);
  assert.deepEqual(out.byAxis, { pbes: { PRICE_MOVED: 1 } });
  assert.equal(out.findings[0]?.key, "PROD-2|Monthly|Standard|USD");
});

test("catalog regression — an unknown baseline refuses BEFORE the org is read, and no run is written", async () => {
  const e = engagement({ a: 140, b: 260 });
  const out = await runCatalogRegression({ paths: e.paths, profile, label: "no-such", discover: e.discover, options: {}, renderHtml: e.renderHtml });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "no-baseline");
  assert.equal(e.discovered(), 0, "a typo in a label must not cost a discovery or move `current`");
  assert.equal(existsSync(join(e.paths.root, "reports")), false);
});

test("catalog regression — no label is refused: there is no default etalon", async () => {
  const e = engagement({ a: 140, b: 260 });
  const out = await runCatalogRegression({ paths: e.paths, profile, label: "  ", discover: e.discover, options: {}, renderHtml: e.renderHtml });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.refusal, "no-label");
  assert.equal(e.discovered(), 0);
});
