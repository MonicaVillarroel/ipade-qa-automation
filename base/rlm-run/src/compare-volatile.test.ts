import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CatalogBaseline } from "@rlm/contracts";
import type { LoadedCapture } from "@rlm/discovery";
import { runCompare } from "./compare";

// An axis's `volatileFields` move on their own (a decision table's sync date moves at every refresh): they are
// captured and never compared, so a refresh is not reported as a change of configuration.

const table = (lastSync: string, status: string) => ({
  key: "Price_Table",
  DeveloperName: "Price_Table",
  LastSyncDate: lastSync,
  Status: status,
});

const baseline = (): CatalogBaseline => ({
  version: 1,
  label: "tables",
  org: "demo",
  release: "68.0",
  fromCapture: "20261204-120000-aaaaaa",
  frozenAt: "2026-12-04T12:00:00.000Z",
  frozenBy: "tester",
  epsilon: 0.005,
  axes: { decisionTables: "LIVE" },
  fieldMap: { DecisionTable: { std: ["DeveloperName", "LastSyncDate", "Status"], custom: [] } },
  context: { pricebookIds: [], sellingModelIds: [], currencies: [] },
  scope: { strategy: "all", productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: true },
  fingerprint: { pbeCount: 0, maxLastModified: null, unitPriceSum: null },
  rows: { decisionTables: [table("2026-12-01T00:00:00.000Z", "Active")] },
});

const capture = (lastSync: string, status: string): LoadedCapture =>
  ({
    captureId: "20261204-130000-bbbbbb",
    dir: "/tmp/x",
    meta: {
      schemaVersion: 1,
      captureId: "20261204-130000-bbbbbb",
      capturedAt: "2026-12-04T13:00:00.000Z",
      org: "demo",
      release: "68.0",
      toolVersion: "0.1.0",
      integrity: [],
    },
    probe: { axes: {}, probeOnly: {} },
    states: { decisionTables: "LIVE" },
    fields: {
      objects: { DecisionTable: { std: ["DeveloperName", "LastSyncDate", "Status"], custom: [] } },
      unresolvedPaths: {},
      uncomparedLookups: {},
    },
    scope: { strategy: "all", productCount: 1, pbeCount: 0, truncated: false, coversAllProducts: true },
    catalog: { decisionTables: [table(lastSync, status)] },
    gaps: {},
    identity: { index: {}, health: {} },
  }) as LoadedCapture;

test("runCompare — a decision table's refresh date moving is not a change; its status moving is", () => {
  const refreshed = runCompare({ reference: { kind: "baseline", baseline: baseline() }, capture: capture("2026-12-04T00:00:00.000Z", "Active") });
  assert.deepEqual(refreshed.findings, []);

  const deactivated = runCompare({ reference: { kind: "baseline", baseline: baseline() }, capture: capture("2026-12-04T00:00:00.000Z", "Inactive") });
  assert.deepEqual(
    deactivated.findings.map((f) => [f.status, f.field]),
    [["FIELD_MOVED", "Status"]],
  );
});
