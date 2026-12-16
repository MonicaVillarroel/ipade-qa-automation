import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import { baselineFileFor, baselineStatus, labelsOnDisk } from "./baselines";

function engagement() {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-baselines-")));
  const plant = (kind: "catalog" | "priced", label: string, body: string) => {
    const file = paths.baselineFile("demo", kind, label);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  return { paths, plant };
}

test("baselineStatus — nothing frozen is an empty answer with every field present", () => {
  const { paths } = engagement();
  assert.deepEqual(baselineStatus(paths, "demo"), { org: "demo", labels: [], priced: [], baselines: [] });
});

test("baselineStatus — each etalon carries its own provenance read from the file; catalog rows before priced", () => {
  const { paths, plant } = engagement();
  plant(
    "catalog",
    "raw-catalog",
    JSON.stringify({
      version: 1,
      org: "demo",
      frozenAt: "2026-07-28T12:00:00.000Z",
      frozenBy: "browser",
      fromCapture: "20260728-110000-bbbbbb",
      release: "Summer 26",
      rows: { products: [{}, {}], pricebooks: [{}] },
      scope: { productCount: 2, pbeCount: 1 },
    }),
  );
  plant(
    "priced",
    "usd-sweep",
    JSON.stringify({ version: 1, org: "demo", frozenAt: "2026-07-29T12:00:00.000Z", fromRun: "20260729-120000-cccccc", pricebook: "Standard", currency: "USD", because: "all books", epsilon: 0.01, products: [{}, {}, {}] }),
  );
  const s = baselineStatus(paths, "demo");
  assert.deepEqual(s["labels"], ["raw-catalog"]);
  assert.deepEqual(s["priced"], ["usd-sweep"]);
  const [cat, priced] = s["baselines"] as Array<Record<string, unknown>>;
  assert.deepEqual(cat, {
    kind: "catalog",
    label: "raw-catalog",
    frozenAt: "2026-07-28T12:00:00.000Z",
    frozenBy: "browser",
    fromCapture: "20260728-110000-bbbbbb",
    epsilon: null,
    release: "Summer 26",
    axes: 2,
    rows: 3,
    productCount: null,
    scopeProducts: 2,
    scopePbes: 1,
  });
  assert.equal(priced!["fromRun"], "20260729-120000-cccccc");
  assert.equal(priced!["pricebook"], "Standard");
  assert.equal(priced!["currency"], "USD");
  assert.equal(priced!["productCount"], 3);
  assert.equal(priced!["axes"], null, "a priced etalon has no axes — null, not 0, so the column reads as absent");
  assert.equal("fromCapture" in priced!, false);
  assert.equal(priced!["status"], "unrecorded", "an etalon that records no status is said to, never shown as approved");
  assert.equal("status" in cat!, false, "a catalog etalon has no candidate/approved distinction");
});

test("baselineStatus — a priced etalon's status and build are listed as the file states them", () => {
  const { paths, plant } = engagement();
  plant("priced", "smoke-candidate", JSON.stringify({ version: 1, org: "demo", status: "candidate", build: "abc1234", fromRun: "r1", products: [] }));
  plant("priced", "signed-off", JSON.stringify({ version: 1, org: "demo", status: "approved", fromRun: "r2", products: [] }));
  const rows = baselineStatus(paths, "demo")["baselines"] as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((r) => [r["label"], r["status"], r["build"] ?? null]), [
    ["signed-off", "approved", null],
    ["smoke-candidate", "candidate", "abc1234"],
  ]);
});

test("baselineStatus — a corrupt etalon is REPORTED as unreadable, never skipped", () => {
  const { paths, plant } = engagement();
  plant("catalog", "broken", "{ not json");
  const rows = baselineStatus(paths, "demo")["baselines"] as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!["label"], "broken");
  assert.equal(typeof rows[0]!["unreadable"], "string");
});

test("baselineStatus — an etalon written by a NEWER build says so, rather than reading as damaged", () => {
  const { paths, plant } = engagement();
  plant("priced", "future", JSON.stringify({ version: 2, frozenAt: "2026-07-29T12:00:00.000Z" }));
  const rows = baselineStatus(paths, "demo")["baselines"] as Array<Record<string, unknown>>;
  assert.match(String(rows[0]!["unreadable"]), /version 2 — written by a newer build/);
});

test("baselineFileFor — serves only a label the listing has; anything else answers with what it HAS", () => {
  const { paths, plant } = engagement();
  plant("catalog", "default", "{}");
  assert.deepEqual(baselineFileFor(paths, "demo", "catalog", "default"), { file: paths.baselineFile("demo", "catalog", "default") });
  assert.deepEqual(baselineFileFor(paths, "demo", "catalog", "../../org/demo"), { have: ["default"] });
  assert.deepEqual(baselineFileFor(paths, "demo", "priced", "default"), { have: [] });
  assert.deepEqual(labelsOnDisk(paths, "other-org", "catalog"), []);
});

test("baselineStatus — a baseline COPIED from another org's folder is listed unreadable with the reason, never as this org's", () => {
  const { paths, plant } = engagement();
  plant("catalog", "same-label", JSON.stringify({ version: 1, org: "other-org", frozenAt: "2026-10-19T00:00:00.000Z", fromCapture: "c1" }));
  const rows = baselineStatus(paths, "demo").baselines as Array<Record<string, unknown>>;
  const row = rows.find((b) => b["label"] === "same-label")!;
  assert.match(String(row["unreadable"]), /belongs to org "other-org" but sits in org "demo"'s baselines/);
});
