import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resolveTransactionContext } from "../context";
import { namingPolicy } from "../naming";
import { createOk, fakeOrg, json, openSession, type Handler } from "../test-support";
import { stepAccountOpportunity, stepQuote } from "./standard";
import type { FlowContext } from "./step";
import { uiCreateOpportunity } from "./ui/opportunity";

test("Opportunity (UI) — checks org currency at step 1, and omits the field without run currency", async () => {
  for (const currency of ["CAD", "USD", undefined]) {
    const queries: string[] = [];
    const f = {
      ctx: { currency, stageName: "Open", pricebookId: "book" }, scenario: {},
      produced: { opportunityId: "o", accountId: "a" },
      browser: { screenshot: async () => null, pathShows: async () => true },
      session: { queryRows: async (soql: string) => {
        queries.push(soql);
        return [{ AccountId: "a", StageName: "Open", CurrencyIsoCode: "USD", Pricebook2Id: "book" }];
      } },
    } as unknown as FlowContext;
    const checks = await uiCreateOpportunity.verify!(f);
    const check = checks.find((c) => c.what === "Opportunity currency");
    assert.equal(check?.status, currency ? (currency === "USD" ? "PASS" : "FAIL") : undefined);
    assert.equal(queries[0]!.includes("CurrencyIsoCode"), !!currency);
    if (currency === "CAD") {
      assert.equal(check?.step, "1");
      assert.equal(check?.expected, "CAD");
      assert.equal(check?.actual, "USD");
    }
  }
});

test("Quote step — both doors' shared verify checks the stored currency against the run", async () => {
  for (const currency of ["CAD", "USD", undefined]) {
    const reads: string[][] = [];
    const f = {
      ctx: { currency }, scenario: {}, produced: { quoteId: "q", quoteName: "Quote", opportunityId: "o" },
      session: { readBack: async (_object: string, _id: string, fields: string[]) => {
        reads.push(fields);
        return { Name: "Quote", OpportunityId: "o", CurrencyIsoCode: "USD", Pricebook2Id: null };
      } },
    } as unknown as FlowContext;
    const checks = await stepQuote.verify!(f);
    const check = checks.find((c) => c.what === "Quote currency");
    assert.equal(check?.status, currency ? (currency === "USD" ? "PASS" : "FAIL") : undefined);
    assert.equal(reads[0]!.includes("CurrencyIsoCode"), !!currency);
  }
});

// ══════════════════════════════════════════════════════════
// ── Step 1 on the API door applies the SAME create-form plan the UI door enters ──
// ══════════════════════════════════════════════════════════
//
// The defect this pins: an API insert does not enforce a page layout, so the API door created an Opportunity
// with none of the fields the UI form would not save without, and the two doors verified different records.
// Now both read the form. These tests fix the order that makes cleanup correct — the prerequisite is created
// AFTER the Account it hangs on and BEFORE the Opportunity that points at it, so the ledger unwinds
// Opportunity → prerequisite → Account — and that a refusal creates nothing.

const describe = (sobject: string, types: string[]): Handler => ({
  match: new RegExp(`/sobjects/${sobject}/describe`),
  method: "GET",
  respond: () =>
    json({
      fields: [],
      recordTypeInfos: types.map((name, i) => ({
        name,
        recordTypeId: `012${sobject.slice(0, 3)}${i}`,
        available: true,
        defaultRecordTypeMapping: i === 0,
        master: false,
      })),
    }),
});

const soql = (contains: string, records: unknown[]): Handler => ({
  match: new RegExp(`/query\\?q=.*${contains}`),
  method: "GET",
  respond: () => json({ records, totalSize: records.length, done: true }),
});

const field = (apiName: string, label: string) => ({
  label,
  required: true,
  editableForNew: true,
  layoutComponents: [{ componentType: "Field", apiName }],
});

function formHandlers(extraRequired: { apiName: string; label: string }[]): Handler[] {
  return [
    {
      match: /\/ui-api\/record-defaults\/create\/Opportunity\?recordTypeId=012Opp1/,
      method: "GET",
      respond: () =>
        json({
          layout: {
            id: "00hFORM",
            sections: [
              {
                layoutRows: [
                  { layoutItems: [field("Name", "Deal Name"), field("AccountId", "Account")] },
                  { layoutItems: [field("StageName", "Stage"), field("CloseDate", "Close Date")] },
                  { layoutItems: [field("PrimaryContact", "Primary Contact"), field("Band", "Band")] },
                  { layoutItems: extraRequired.map((e) => field(e.apiName, e.label)) },
                ],
              },
            ],
          },
          record: { fields: {} },
          objectInfos: {
            Opportunity: {
              fields: {
                PrimaryContact: { dataType: "Reference", referenceToInfos: [{ apiName: "Contact" }] },
                Band: { dataType: "Picklist" },
                Region: { dataType: "String" },
              },
            },
          },
        }),
    },
    {
      match: /\/ui-api\/object-info\/Opportunity\/picklist-values\/012Opp1/,
      method: "GET",
      respond: () =>
        json({
          picklistFieldValues: {
            Band: { controllerValues: {}, values: [{ value: "B1", label: "Band One", validFor: [] }] },
          },
        }),
    },
    {
      match: /\/sobjects\/Contact\/describe/,
      method: "GET",
      respond: () =>
        json({
          createable: true,
          fields: [
            { name: "LastName", type: "string", createable: true, nillable: false, defaultedOnCreate: false },
            { name: "AccountId", type: "reference", createable: true, nillable: true, referenceTo: ["Account"] },
          ],
        }),
    },
  ];
}

/** The Account's create form: Name, plus whatever the test makes required. */
function accountForm(required: { apiName: string; label: string }[]): Handler[] {
  return [
    {
      match: /\/ui-api\/record-defaults\/create\/Account\?recordTypeId=/,
      method: "GET",
      respond: () =>
        json({
          layout: {
            id: "00hACCOUNT",
            sections: [{ layoutRows: [{ layoutItems: [field("Name", "Account Name"), ...required.map((r) => field(r.apiName, r.label))] }] }],
          },
          record: { fields: {} },
          objectInfos: { Account: { fields: { Segment: { dataType: "String" } } } },
        }),
    },
    {
      match: /\/ui-api\/object-info\/Account\/picklist-values\//,
      method: "GET",
      respond: () => json({ picklistFieldValues: {} }),
    },
  ];
}

async function flow(extraRequired: { apiName: string; label: string }[] = [], accountRequired: { apiName: string; label: string }[] = []) {
  const { fetchFn, calls } = fakeOrg([
    describe("Account", ["Business"]),
    // The scenario names the SECOND type — the form must be read for it, not for the default.
    describe("Opportunity", ["Channel", "Direct"]),
    describe("Quote", ["Standard"]),
    soql("OpportunityStage", [{ ApiName: "Qualification", ForecastCategoryName: "Pipeline" }]),
    soql("Pricebook2", [{ Id: "01sSTD", Name: "Standard Price Book" }]),
    ...formHandlers(extraRequired),
    ...accountForm(accountRequired),
    createOk("Account", "001ACC"),
    createOk("Contact", "003CON"),
    createOk("Opportunity", "006OPP"),
  ]);
  const { session, conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29), opportunityRecordType: "Direct" });
  const f = {
    session,
    ctx,
    naming: namingPolicy("Test_XX"),
    runShort: "ab12cd",
    now: new Date(2026, 6, 29),
    method: "API",
    scenario: {},
    produced: {},
  } as unknown as FlowContext;
  return { f, calls };
}

test("step 1 (API) — the lookup's record is made between the Account and the Opportunity, and the plan's values are sent", async () => {
  const { f, calls } = await flow();
  await stepAccountOpportunity.run(f);

  const posts = calls.filter((c) => c.method === "POST").map((c) => c.url.replace(/.*\/sobjects\//, ""));
  assert.deepEqual(posts, ["Account", "Contact", "Opportunity"], "the ledger unwinds this in reverse — the order cleanup needs");

  const contact = calls.find((c) => c.method === "POST" && c.url.endsWith("/sobjects/Contact"))!;
  assert.equal(contact.body?.["AccountId"], "001ACC", "hung on the run's own Account");

  const opp = calls.find((c) => c.method === "POST" && c.url.endsWith("/sobjects/Opportunity"))!.body!;
  assert.equal(opp["PrimaryContact"], "003CON", "PREREQUISITE — the Id of the record just made");
  assert.equal(opp["Band"], "B1", "ARBITRARY — the same pick the UI door would enter");
  assert.equal(opp["RecordTypeId"], "012Opp1");
  assert.equal(opp["AccountId"], "001ACC", "a plan can never overwrite what the step sets");
});

test("step 1 (API) — NEGATIVE: a required field nothing can supply refuses with NOTHING created", async () => {
  const { f, calls } = await flow([{ apiName: "Region", label: "Region" }]);
  await assert.rejects(() => stepAccountOpportunity.run(f), /Region \(Region\): required String with no default/);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "the org is untouched");
});

test("step 1 (API) — a DECLARED value fills what would otherwise refuse", async () => {
  const { f, calls } = await flow([{ apiName: "Region", label: "Region" }]);
  (f.scenario as Record<string, unknown>)["fieldValues"] = { Opportunity: { Region: "North" } };
  await stepAccountOpportunity.run(f);
  const opp = calls.find((c) => c.method === "POST" && c.url.endsWith("/sobjects/Opportunity"))!.body!;
  assert.equal(opp["Region"], "North");
});

test("step 1 (API) — the ACCOUNT's form is planned too: a required field refuses with nothing created, a declared one is sent", async () => {
  const refused = await flow([], [{ apiName: "Segment", label: "Segment" }]);
  await assert.rejects(() => stepAccountOpportunity.run(refused.f), /Account: the create form requires.*Segment/);
  assert.equal(refused.calls.filter((c) => c.method === "POST").length, 0, "refused before the Account existed");

  const declared = await flow([], [{ apiName: "Segment", label: "Segment" }]);
  (declared.f.scenario as Record<string, unknown>)["fieldValues"] = { Account: { Segment: "SMB" } };
  await stepAccountOpportunity.run(declared.f);
  const account = declared.calls.find((c) => c.method === "POST" && c.url.endsWith("/sobjects/Account"))!.body!;
  assert.equal(account["Segment"], "SMB");
  assert.match(String(account["Name"]), /^Test_XX_/, "the plan never overrides the run's own name");
});
