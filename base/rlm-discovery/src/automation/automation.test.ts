import { strict as assert } from "node:assert";
import { test } from "node:test";
import { AuthExpiredError, type OrgConnection } from "@rlm/infra";
import { automationSummary, readAutomation } from "./index";

const noPace = { paceOptions: { sleeper: async () => {} } };

/** Tooling answers through `request`, standard SOQL through `query`; each from a table of regexes. */
function fakeConn(tooling: Array<[RegExp, unknown[] | Error]>, soql: Array<[RegExp, unknown[] | Error]>) {
  const seen: string[] = [];
  const answer = (table: Array<[RegExp, unknown[] | Error]>, q: string) => {
    seen.push(q);
    for (const [rx, a] of table) {
      if (!rx.test(q)) continue;
      if (a instanceof Error) throw a;
      return a;
    }
    return [];
  };
  const conn = {
    async request(path: string) {
      const q = decodeURIComponent(path.replace(/^\/tooling\/query\?q=/, ""));
      return { records: answer(tooling, q), done: true };
    },
    async query(q: string) {
      const records = answer(soql, q);
      return { records, totalSize: records.length, truncated: false };
    },
  } as unknown as OrgConnection;
  return { conn, seen };
}

test("readAutomation — validation rules with their formulas, flows, triggers and approval processes", async () => {
  const { conn, seen } = fakeConn(
    [
      [/SELECT Metadata FROM ValidationRule WHERE Id = 'v1'/, [{ Metadata: { errorConditionFormula: "Discount__c > 0.5" } }]],
      [
        /FROM ValidationRule WHERE EntityDefinition\.QualifiedApiName IN/,
        [
          {
            Id: "v1",
            ValidationName: "Max_Discount",
            Active: true,
            ErrorMessage: "Too much",
            ErrorDisplayField: null,
            Description: null,
            EntityDefinition: { QualifiedApiName: "Quote" },
          },
        ],
      ],
    ],
    [
      [
        /FROM FlowDefinitionView/,
        [
          {
            ApiName: "Quote_After_Save",
            Label: "Quote after save",
            ProcessType: "AutoLaunchedFlow",
            TriggerType: "RecordAfterSave",
            TriggerObjectOrEvent: { QualifiedApiName: "Quote" },
            RecordTriggerType: "Update",
            IsActive: true,
            VersionNumber: 3,
            NamespacePrefix: null,
          },
        ],
      ],
      [/FROM ApexTrigger/, [{ Name: "QuoteTrigger", TableEnumOrId: "Quote", Status: "Active", UsageBeforeInsert: true, UsageAfterUpdate: true }]],
      [/FROM ProcessDefinition/, [{ Name: "Deal desk", DeveloperName: "Deal_Desk", TableEnumOrId: "Quote", State: "Active", Type: "Approval" }]],
    ],
  );
  const a = await readAutomation(conn, ["Quote", "Product2", "Quote"], noPace);
  assert.deepEqual(a.objects, ["Product2", "Quote"]);
  assert.deepEqual(a.validationRules, [
    { object: "Quote", name: "Max_Discount", active: true, errorMessage: "Too much", errorField: null, description: null, formula: "Discount__c > 0.5" },
  ]);
  assert.equal(a.flows[0]!.triggerObject, "Quote");
  assert.equal(a.flows[0]!.versionNumber, 3);
  assert.deepEqual(a.triggers[0]!.events, ["before insert", "after update"]);
  assert.equal(a.approvalProcesses[0]!.developerName, "Deal_Desk");
  assert.deepEqual(a.unreadable, {});
  assert.ok(seen.some((q) => /TableEnumOrId IN \('Product2','Quote'\)/.test(q)));
  assert.match(automationSummary(a), /^1 validation rules · 1 flows · 1 Apex triggers · 1 approval processes$/);
});

test("readAutomation — a refused part is NAMED, never an empty list that reads as 'none'", async () => {
  const { conn } = fakeConn([[/FROM ValidationRule/, new Error("INSUFFICIENT_ACCESS: tooling")]], []);
  const a = await readAutomation(conn, ["Quote"], noPace);
  assert.match(a.unreadable["validationRules"]!, /INSUFFICIENT_ACCESS/);
  assert.match(automationSummary(a), /UNREADABLE: validationRules/);
});

test("readAutomation — too many rules for formula reads: headers kept, the skip recorded", async () => {
  const rules = Array.from({ length: 3 }, (_, i) => ({ Id: `v${i}`, ValidationName: `R${i}`, Active: true, EntityDefinition: { QualifiedApiName: "Quote" } }));
  const { conn, seen } = fakeConn([[/FROM ValidationRule WHERE EntityDefinition/, rules]], []);
  const a = await readAutomation(conn, ["Quote"], { ...noPace, maxFormulaReads: 2 });
  assert.equal(a.validationRules.length, 3);
  assert.match(a.unreadable["validationRuleFormulas"]!, /3 rules, above the 2/);
  assert.ok(!seen.some((q) => q.includes("SELECT Metadata")));
});

test("readAutomation — a run-fatal error aborts", async () => {
  const { conn } = fakeConn([[/FROM ValidationRule/, new AuthExpiredError("expired")]], []);
  await assert.rejects(() => readAutomation(conn, ["Quote"], noPace), AuthExpiredError);
});
