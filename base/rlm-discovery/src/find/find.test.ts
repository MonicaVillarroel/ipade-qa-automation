import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { AutomationFile } from "../automation";
import type { LoadedCapture } from "../capture";
import { findInCapture, headline, renderFind } from "./index";

const NOW = new Date("2026-12-04T12:00:00.000Z");

/** A small capture: two objects with facts, one hidden field, promotions and price entries, automation on Quote. */
function fixture(over: { capturedAt?: string; sample?: boolean } = {}): LoadedCapture {
  return {
    captureId: "20261204-100000-abc123",
    dir: "/nowhere",
    meta: {
      schemaVersion: 1,
      captureId: "20261204-100000-abc123",
      capturedAt: over.capturedAt ?? "2026-12-04T10:00:00.000Z",
      org: "demo",
      release: "68.0",
      toolVersion: "0.1.0",
      integrity: [],
      ...(over.sample ? { scopeFallback: { used: "sample", fellThrough: { catalog: "no rows" }, sample: true } } : {}),
    },
    probe: { axes: { promotions: { object: "Promotion", state: "LIVE", rowCount: 7 }, pbes: { object: "PricebookEntry", state: "LIVE", rowCount: 1 } }, probeOnly: {} },
    states: { promotions: "LIVE", pbes: "LIVE" },
    fields: {
      objects: {
        PricebookEntry: {
          std: ["UnitPrice"],
          custom: ["Floor_Price__c"],
          facts: {
            UnitPrice: { label: "List Price", type: "currency", required: true },
            Floor_Price__c: { label: "Floor Price", type: "currency", help: "The lowest price a seller may quote" },
          },
          hidden: ["Secret_Cost__c"],
        },
        Quote: {
          std: ["Status"],
          custom: [],
          facts: { Status: { label: "Status", type: "picklist", picklist: [{ value: "Draft", label: "Draft" }, { value: "Presented", label: "Presented" }] } },
        },
      },
      unresolvedPaths: {},
      uncomparedLookups: {},
    },
    scope: over.sample
      ? { strategy: "sample", productCount: 1, pbeCount: 1, truncated: false, coversAllProducts: false, fellThrough: { catalog: "no rows" } }
      : { strategy: "catalog", productCount: 1, pbeCount: 1, truncated: false, coversAllProducts: false },
    catalog: {
      promotions: Array.from({ length: 7 }, (_, i) => ({ key: `Spring Sale ${i}|SP${i}`, Name: `Spring Sale ${i}`, PromotionCode: `SP${i}`, IsActive: true, Id: `0c8${i}` })),
      pbes: [{ key: "P-1|Monthly|Standard|USD", UnitPrice: 10, Floor_Price__c: 8 }],
    },
    gaps: {},
    identity: { index: {}, health: {} },
  } as unknown as LoadedCapture;
}

const automation: AutomationFile = {
  objects: ["Quote"],
  validationRules: [
    { object: "Quote", name: "Floor_Price_Needs_Approval", active: true, errorMessage: "Below the floor price", errorField: null, description: null, formula: "Floor_Breach__c" },
    { object: "Account", name: "Phone_Required", active: false, errorMessage: "Phone", errorField: null, description: null },
  ],
  flows: [
    { apiName: "Quote_After_Save", label: "Quote after save", processType: "AutoLaunchedFlow", triggerType: "RecordAfterSave", triggerObject: "Quote", recordTriggerType: "Update", isActive: true, versionNumber: 2, namespace: null },
  ],
  triggers: [{ object: "Quote", name: "QuoteTrigger", status: "Active", events: ["before update"] }],
  approvalProcesses: [{ name: "Deal desk", developerName: "Deal_Desk", object: "Quote", state: "Active", type: "Approval" }],
  unreadable: {},
};

test("find — a field by its label and help, with its facts; every word must match", () => {
  const r = findInCapture(fixture(), automation, ["floor", "PRICE"], { now: NOW });
  assert.deepEqual(r.fields.map((f) => `${f.object}.${f.field}`), ["PricebookEntry.Floor_Price__c"]);
  assert.deepEqual(r.automation!.validationRules.map((v) => v.name), ["Floor_Price_Needs_Approval"], "the rule's message matches too");
  assert.equal(findInCapture(fixture(), automation, ["floor", "nothing"], { now: NOW }).fields.length, 0);
  const text = renderFind(r);
  assert.match(text, /PricebookEntry\.Floor_Price__c {2}"Floor Price" {2}currency/);
  assert.match(text, /help: The lowest price a seller may quote/);
  assert.match(text, /formula: Floor_Breach__c/);
});

test("find — a hidden field is said to be hidden from the running user", () => {
  const r = findInCapture(fixture(), null, ["secret"], { now: NOW });
  assert.deepEqual(r.fields, [{ object: "PricebookEntry", field: "Secret_Cost__c", hidden: true }]);
  assert.match(renderFind(r), /Secret_Cost__c {2}HIDDEN FROM THE RUNNING USER/);
});

test("find — rows by key or name, capped per axis, with how many more", () => {
  const r = findInCapture(fixture(), null, ["spring"], { now: NOW, rowsPerAxis: 3 });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0]!.total, 7);
  assert.equal(r.rows[0]!.rows.length, 3);
  assert.equal(r.rows[0]!.more, 4);
  assert.equal(r.rows[0]!.rows[0]!.fields["PromotionCode"], "SP0");
  assert.equal("Id" in r.rows[0]!.rows[0]!.fields, false, "an Id is an address, not a telling field");
  assert.match(renderFind(r), /… and 4 more/);
});

test("find — words in an object's name show its custom fields and every row, not its bookkeeping", () => {
  const cap = fixture();
  cap.fields.objects["Margin_Config__mdt"] = {
    std: ["DeveloperName", "Language"],
    custom: ["Threshold_VP__c"],
    facts: { Threshold_VP__c: { label: "Threshold VP", type: "double" } },
  };
  cap.catalog["marginConfig"] = [{ key: "Default", DeveloperName: "Default", Threshold_VP__c: 20 }];
  cap.probe.axes["marginConfig"] = { object: "Margin_Config__mdt", state: "LIVE", rowCount: 1 };
  const r = findInCapture(cap, null, ["margin"], { now: NOW });
  assert.deepEqual(r.fields.map((f) => f.field), ["Threshold_VP__c"]);
  assert.deepEqual(r.rows.map((a) => [a.axis, a.total]), [["marginConfig", 1]]);
  assert.equal(r.rows[0]!.rows[0]!.fields["Threshold_VP__c"], 20);
});

test("find --object — fields, rows, and every rule, flow, trigger and approval on that object only", () => {
  const r = findInCapture(fixture(), automation, [], { now: NOW, object: "Quote" });
  assert.deepEqual(r.fields.map((f) => f.field), ["Status"]);
  assert.equal(r.objectRows, undefined, "no axis reads quotes");
  assert.deepEqual(r.automation!.validationRules.map((v) => v.object), ["Quote"]);
  assert.equal(r.automation!.flows.length, 1);
  assert.equal(r.automation!.triggers.length, 1);
  assert.equal(r.automation!.approvalProcesses.length, 1);
  const text = renderFind(r);
  assert.match(text, /values: Draft, Presented/);
  assert.match(text, /rows in the capture: none/);
  assert.deepEqual(findInCapture(fixture(), automation, [], { now: NOW, object: "Promotion" }).objectRows, { promotions: 7 });
});

test("find — the first line names the capture and its age, loudly when old or scoped by the sample", () => {
  assert.match(headline(findInCapture(fixture(), automation, ["x"], { now: NOW }).about), /^capture 20261204-100000-abc123 of demo, taken 2026-12-04 10:00Z, 0\.1 day\(s\) old$/);
  const old = headline(findInCapture(fixture({ capturedAt: "2026-11-20T10:00:00.000Z", sample: true }), automation, ["x"], { now: NOW }).about);
  assert.match(old, /OLDER THAN 7 DAYS/);
  assert.match(old, /SCOPE FELL BACK TO "SAMPLE" — PRODUCTS ARE A SAMPLE/);
  assert.match(headline(findInCapture(fixture(), null, ["x"], { now: NOW }).about), /no automation part/);
});
