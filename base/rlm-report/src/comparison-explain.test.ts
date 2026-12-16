import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Finding } from "@rlm/contracts";
import { areaRows, changeHeadline, comparisonTotals, groupChanges, humanizeApiName, readableKey } from "./comparison-explain";

const f = (over: Partial<Finding>): Finding => ({ axis: "pbes", key: "K", status: "FIELD_MOVED", severity: "CRITICAL", ...over });

test("humanizeApiName — words a reader recognises, acronyms and an org's own prefix kept as written", () => {
  assert.equal(humanizeApiName("PricebookEntry", { plural: true }), "Pricebook entries");
  assert.equal(humanizeApiName("Product2", { plural: true }), "Products");
  assert.equal(humanizeApiName("ProdtAttrScope", { plural: true }), "Product attribute scopes");
  assert.equal(humanizeApiName("UsagePrdGrantBindingPolicy", { plural: true }), "Usage product grant binding policies");
  assert.equal(humanizeApiName("ExpressionSetConstraintObj", { plural: true }), "Expression set constraints");
  assert.equal(humanizeApiName("PriceAdjustmentMatrix", { plural: true }), "Price adjustment matrixes");
  assert.equal(humanizeApiName("UnitPrice"), "Unit price");
  assert.equal(humanizeApiName("netUnitPrice"), "Net unit price");
  assert.equal(humanizeApiName("UUID__c"), "UUID");
  assert.equal(humanizeApiName("ACME_Floor_Price__c"), "ACME floor price");
});

test("readableKey — the pipe-joined key as a reader reads it", () => {
  assert.equal(readableKey("PROD-1|Monthly|Standard|USD"), "PROD-1 · Monthly · Standard · USD");
});

test("groupChanges — one group per object, kind and field; worst first; one finding keeps its exact record", () => {
  const groups = groupChanges(
    [
      ...["a", "b", "c"].map((k) => f({ axis: "costBookEntries", key: k, field: "UUID__c", baseline: null, current: k, severity: "WARNING" })),
      f({ key: "P1", field: "Floor__c", baseline: null, current: 15, severityBasis: "CRITICAL: rule" }),
      f({ key: "P2", field: "Name", baseline: "x", current: "y" }),
      f({ key: "P2", field: "Desc", baseline: "x", current: null }),
      f({ status: "NOT_COMPARABLE", key: "pbes", field: "axisState", severity: "INFO" }),
    ],
    { costBookEntries: { object: "CostBookEntry" }, pbes: { object: "PricebookEntry" } },
  );
  assert.deepEqual(
    groups.map((g) => [g.area, g.what, g.changes, g.records, g.severity]),
    [
      ["Pricebook entries", "Desc cleared", 1, 1, "CRITICAL"],
      ["Pricebook entries", "Floor set", 1, 1, "CRITICAL"],
      ["Pricebook entries", "Name changed", 1, 1, "CRITICAL"],
      ["Cost book entries", "UUID set", 3, 3, "WARNING"],
    ],
  );
  assert.deepEqual(groups[1]!.single, { key: "P1", baseline: null, current: 15 });
  assert.equal(groups[1]!.basis, "CRITICAL: rule");
  assert.deepEqual(groups[3]!.pattern, { baseline: "Not set", current: "Set" });
  assert.equal(changeHeadline(groups), "3 × UUID set, 1 × Desc cleared, 1 × Floor set, and 1 other kind(s)");
});

test("areaRows — an old comparison's skipped reason is read cautiously: only the fixed 'neither side' wording is absence", () => {
  const rows = areaRows({
    coverage: {
      compared: ["pbes"],
      skipped: { a: "neither side has it (baseline x ABSENT, this capture ABSENT)", b: "this capture did not read it (timeout)" },
    },
    findings: [],
  });
  assert.equal(rows.find((r) => r.axis === "a")!.state, "absent");
  assert.equal(rows.find((r) => r.axis === "b")!.state, "unread", "anything else is a limitation, never a clean absence");
  assert.equal(rows.find((r) => r.axis === "pbes")!.rows, undefined, "no counts recorded → none invented");
});

test("comparisonTotals — records compared only when recorded; field changes vs changed records; added and removed apart", () => {
  const t = comparisonTotals({
    coverage: {
      compared: ["pbes", "products"],
      skipped: { x: "neither side has it" },
      skippedKind: { x: "absent" },
      rows: { pbes: { reference: 5, current: 5, matched: 4, added: 1, removed: 1, ambiguous: 0 }, products: { reference: 2, current: 2, matched: 2, added: 0, removed: 0, ambiguous: 0 } },
    },
    findings: [f({ key: "A", field: "X" }), f({ key: "A", field: "Y" }), f({ key: "N", status: "NEW" }), f({ key: "M", status: "MISSING" })],
  });
  assert.deepEqual(
    { ...t },
    { areas: 3, compared: 2, notCompared: 1, absent: 1, limited: 0, partial: 0, matchedRecords: 6, added: 1, removed: 1, fieldChanges: 2, changedRecords: 1 },
  );
  assert.equal(comparisonTotals({ coverage: { compared: ["pbes"], skipped: {} }, findings: [] }).matchedRecords, null);
});
