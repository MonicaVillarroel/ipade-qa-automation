import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type PricedBaseline } from "@rlm/contracts";
import { archiveBaselineFile, listBaselines, readCatalogBaseline, readPricedBaseline, writeBaseline } from "./baseline-store";

const paths = () => engagementPaths(mkdtempSync(join(tmpdir(), "rlm-baseline-store-")));

const priced = (label: string): PricedBaseline => ({
  version: 1,
  label,
  org: "demo",
  release: "67.0",
  fromRun: "20260730-101500-a3f9c1",
  frozenAt: "2026-07-30T10:20:00Z",
  frozenBy: "tester",
  epsilon: 0.005,
  currency: "USD",
  pricebook: "Standard",
  because: "a test",
  products: [],
});

test("baseline store — absent, corrupt, unsupported-version and ok are four answers, for either kind", () => {
  const p = paths();
  assert.deepEqual(readPricedBaseline(p, "demo", "nope"), { state: "absent" });

  writeBaseline(p, "demo", "priced", "good", priced("good"));
  assert.equal(readPricedBaseline(p, "demo", "good").state, "ok");

  writeFileSync(p.baselineFile("demo", "priced", "torn"), '{ "version": 1, "products": [');
  assert.equal(readPricedBaseline(p, "demo", "torn").state, "corrupt");

  // Written by a newer build: refused by name rather than read with fields this build ignores.
  writeFileSync(p.baselineFile("demo", "priced", "future"), JSON.stringify({ ...priced("future"), version: 2 }));
  assert.deepEqual(readPricedBaseline(p, "demo", "future"), { state: "unsupported-version", version: 2 });

  mkdirSync(p.baselinesDir("demo", "catalog"), { recursive: true });
  writeFileSync(p.baselineFile("demo", "catalog", "torn"), "");
  assert.equal(readCatalogBaseline(p, "demo", "torn").state, "corrupt", "an empty file is not an empty catalog");
});

test("baseline store — listing is sorted, labels only, and never lists the archive or a temp file as an etalon", () => {
  const p = paths();
  writeBaseline(p, "demo", "priced", "b", priced("b"));
  writeBaseline(p, "demo", "priced", "a", priced("a"));
  archiveBaselineFile(p, "demo", "priced", "a", "20260730-102000");
  writeFileSync(join(p.baselinesDir("demo", "priced"), ".a.json.123.ffff.rlm-tmp"), "");
  assert.deepEqual(listBaselines(p, "demo", "priced").map((b) => b.label), ["a", "b"]);
  assert.deepEqual(readdirSync(p.baselineArchiveDir("demo", "priced")), ["a-20260730-102000.json"]);
});
