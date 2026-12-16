// ══════════════════════════════════════════════════════════════════════
// ── compare — the CLI seam, offline ───────────────────────────────────
// ══════════════════════════════════════════════════════════════════════
//
// The verdict ENGINE is thoroughly covered by unit tests: `rlm-run/src/run.test.ts` walks PASS →
// REGRESSION → waiver-suppressed PASS → cross-org DIFFERS, and `rlm-baseline` does the same for priced
// baselines. None of that touches `scripts/compare.ts`.
//
// What is untested there is the SEAM: argv parsing, resolving an engagement root from a config path,
// reading a capture through `current`, reading a baseline off disk, and the exit code CI gates on. A
// break in any of those produces a command that does not run, or worse, one that runs and reports the
// wrong thing — and no unit test would notice, because none of them spawns the script.
//
// So this spawns it, three times, over a fixture built by the repo's OWN writers:
//
//   1. a baseline frozen FROM the capture       → PASS, exit 0
//   2. the same baseline with one price moved   → REGRESSION, exit 1
//   3. a baseline label that does not exist     → non-zero, and NOT a verdict
//
// Case 1 is the cheapest possible self-test and `compare.ts` says so itself: any finding when comparing
// a capture against a baseline frozen from it is a bug in the tool, not a change in an org.
//
// No org is touched — `compare` reads only files, which is what makes the verdict reproducible anywhere
// from the same artifacts — any machine, any platform, no credentials.
//
// ── Why the fixture is BUILT and not hand-authored ──
//
// A capture is eight files with schemas, and a baseline carries provenance the comparator validates.
// Hand-written JSON would be valid on the day it was written and silently stale after the next schema
// change — passing while testing a shape the tool no longer produces. `writeCapture` and
// `promoteBaseline` are the same functions the real commands use, so the fixture cannot drift from
// what the tool actually reads.

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
// Imported from the concrete modules, not the package barrels: a barrel is `export * from …`, and that
// re-export does not survive being pulled into an `.mjs` through tsx — the names come back undefined.
// Reaching past the barrel is the price of a test that can see both a `.ts` module and a `.mjs` one.
import { engagementPaths } from "../base/rlm-contracts/src/paths.ts";
import { fingerprintOf, writeCapture } from "../base/rlm-discovery/src/capture/index.ts";
import { promoteBaseline } from "../base/rlm-baseline/src/freeze.ts";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const ORG = "smoke-org";
const CAPTURE_ID = "20260804-120000-5m0k31";
const LABEL = "smoke";

const engagementRoot = mkdtempSync(join(tmpdir(), "rlm-compare-smoke-"));
const paths = engagementPaths(engagementRoot);
after(() => rmSync(engagementRoot, { recursive: true, force: true }));

// ── The org config. `compare.ts` derives the engagement root from its PATH — dirname twice — so it
//    has to sit at <root>/org/<name>.json and not anywhere else.
const configPath = join(engagementRoot, "org", `${ORG}.json`);
mkdirSync(join(engagementRoot, "org"), { recursive: true });
writeFileSync(
  configPath,
  `${JSON.stringify(
    {
      org: ORG,
      label: "Compare smoke fixture",
      alias: ORG,
      instanceUrl: "https://example.invalid",
      isSandbox: true,
      authMethod: "sf-cli",
    },
    null,
    2,
  )}\n`,
);

// ── The capture, written by the real writer ──
const catalog = {
  pbes: [
    { key: "PROD-1|Monthly|Standard|USD", ProductCode: "PROD-1", UnitPrice: 140 },
    { key: "PROD-2|Monthly|Standard|USD", ProductCode: "PROD-2", UnitPrice: 260 },
  ],
};
const captureInput = {
  paths,
  org: ORG,
  captureId: CAPTURE_ID,
  capturedAt: "2026-08-04T12:00:00.000Z",
  release: "67.0",
  toolVersion: "0.1.0",
  probe: { axes: { pbes: { object: "PricebookEntry", state: "LIVE", rowCount: 2 } }, probeOnly: {} },
  fields: { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} },
  scope: { strategy: "all", productCount: 2, pbeCount: 2, truncated: false, coversAllProducts: true },
  catalog,
  identity: {
    index: {},
    health: { pbes: { rows: 2, fallbacks: 0, collisions: 0, collidingKeys: [] } },
  },
  context: { pricebookIds: [], sellingModelIds: [], currencies: ["USD"] },
};
writeCapture(captureInput);

// ── The baseline, promoted from that capture by the real promoter ──
const baselineFile = paths.baselineFile(ORG, "catalog", LABEL);
mkdirSync(join(engagementRoot, "baselines", ORG, "catalog"), { recursive: true });
const baseline = promoteBaseline({
  label: LABEL,
  org: ORG,
  release: "67.0",
  fromCapture: CAPTURE_ID,
  frozenAt: "2026-08-04T12:05:00.000Z",
  frozenBy: "compare-smoke",
  axes: { pbes: "LIVE" },
  fieldMap: {},
  context: captureInput.context,
  scope: captureInput.scope,
  fingerprint: fingerprintOf(catalog),
  rows: catalog,
});
const writeBaseline = (b) => writeFileSync(baselineFile, `${JSON.stringify(b, null, 2)}\n`);
writeBaseline(baseline);

/** Spawn the real CLI. `process.execPath`, so no PATH lookup and no shim to resolve. */
function compare(...extra) {
  const run = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/compare.ts", configPath, ...extra],
    { cwd: ROOT, encoding: "utf-8" },
  );
  return { status: run.status, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

test("compare — a baseline frozen FROM the capture is a PASS, and exits 0", () => {
  const { status, out } = compare("--baseline", LABEL, "--quiet");
  assert.match(out, /VERDICT: PASS/, out.slice(-1500));
  assert.equal(status, 0, "CI gates on this exit code");
  // The seam itself: the script had to resolve the engagement root from the config path, read the
  // capture through `current`, and find the baseline. Any of those failing lands here.
  assert.match(out, new RegExp(`capture ${CAPTURE_ID}`), "it read the capture through current");
  assert.match(out, /comparing a capture against a baseline frozen FROM IT/, "and noticed it is a self-test");
});

test("compare — a moved price is a REGRESSION, and exits 1", () => {
  // Move ONE price by 1.00. Everything else about the two sides is identical, so the finding can only
  // come from the field that moved — which is what makes this a test of the comparison and not of the
  // fixture.
  const moved = JSON.parse(JSON.stringify(baseline));
  const rows = moved.rows.pbes;
  const row = rows.find((r) => r.key === "PROD-1|Monthly|Standard|USD");
  assert.ok(row, "the fixture must contain the row this test moves");
  row.UnitPrice = 141;
  writeBaseline(moved);

  const { status, out } = compare("--baseline", LABEL);
  assert.match(out, /VERDICT: REGRESSION/, out.slice(-2000));
  assert.equal(status, 1, "REGRESSION must exit non-zero or CI cannot gate on it");
  assert.match(out, /PRICE_MOVED|UnitPrice/, "and it names the field that moved");

  writeBaseline(baseline); // leave the fixture as the next test expects it
});

test("compare — a baseline that does not exist is never reported as a PASS", () => {
  // The property under test is narrow and worth stating: a MISSING artifact must not read as agreement.
  // A comparison that silently passed because it found nothing to compare against is the most expensive
  // false green this tool could produce.
  const { status, out } = compare("--baseline", "no-such-label");
  assert.notEqual(status, 0, "a missing baseline must not exit 0");
  assert.doesNotMatch(out, /VERDICT: PASS/, "and must not print a passing verdict");

  // The limitation this case used to pin is CLOSED. It exited 1 — the same code as REGRESSION — so a
  // CI job gating on `exit 1` could not tell "the catalog moved" from "the baseline file is missing",
  // and the message it printed was a raw `ENOENT` with no way forward. Now it is 2, the code the whole
  // family uses for "you pointed me at the wrong thing", and the text names the label, the path and the
  // command that creates one. The priced door had always answered this way; the two agree now.
  assert.equal(status, 2, "a missing baseline is a bad argument, not a regression");
  assert.match(out, /no catalog baseline "no-such-label"/, "it names the label that was asked for");
  assert.match(out, /npm run freeze/, "and the command that would create one");
  assert.doesNotMatch(out, /ENOENT/, "never the raw filesystem error it used to leak");
});

test("compare — a TORN baseline exits 2 naming it, never REGRESSION's exit 1 with a raw parse error", () => {
  // Read through the baseline store: corrupt is its own answer. Before, `JSON.parse` threw into the outer
  // catch — `compare failed: Unexpected end of JSON input`, exit 1 — the code CI reads as "the catalog moved".
  writeFileSync(baselineFile, '{ "version": 1, "rows": {');
  try {
    const { status, out } = compare("--baseline", LABEL);
    assert.equal(status, 2, out.slice(-800));
    assert.match(out, /cannot be read: .*not valid JSON/);
  } finally {
    writeBaseline(baseline);
  }
});

test("compare — its report is PUBLISHED: report.json carries the format version, and published.json lists both files", () => {
  const { out } = compare("--baseline", LABEL, "--quiet");
  const m = /report → (\S+report\.json)/.exec(out);
  assert.ok(m, out.slice(-800));
  const dir = dirname(m[1]);
  const manifest = JSON.parse(readFileSync(join(dir, "published.json"), "utf-8"));
  assert.equal(manifest.kind, "regression");
  assert.deepEqual(manifest.files, ["report.html", "report.json"]);
  assert.equal(JSON.parse(readFileSync(m[1], "utf-8")).formatVersion, 1);
});
