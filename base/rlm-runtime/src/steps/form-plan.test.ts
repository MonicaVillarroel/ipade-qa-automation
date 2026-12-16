import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { BrowserDriver } from "@rlm/contracts";
import { accountValues, planForm, quoteValues, readBackFills } from "./form-plan";
import type { FlowContext } from "./step";
import { enterFills } from "./ui/forms";

// ══════════════════════════════════════════════════════════
// ── The Quote's own values — ONE declaration, both doors, labels from describe ──
// ══════════════════════════════════════════════════════════
//
// The defect this pins: the UI Quote step typed the address into five English captions written in the code,
// and read a second, label-keyed copy of the engagement's quote fields declared beside the API door's
// API-name copy — nothing kept the two in step, and an org that relabels a field broke the UI door alone.
// Now both doors plan from `quoteValues`, and every label is the one this org's describe answers with. The
// labels below are deliberately NOT the platform's stock captions, so a hardcoded caption cannot pass.

const item = (apiName: string, label: string, required = true) => ({
  label,
  required,
  editableForNew: true,
  layoutComponents: [{ componentType: "Field", apiName }],
});

const QUOTE_DEFAULTS = {
  layout: {
    id: "00hQUOTE",
    sections: [
      {
        layoutRows: [
          { layoutItems: [item("Name", "Quote Name"), item("OpportunityId", "Opportunity Name")] },
          // A declared field the form also REQUIRES: it must stay the step's on both doors, never ARBITRARY.
          { layoutItems: [item("Term", "Contract Term"), item("Band", "Band")] },
          // The compound address: its parts are not layout components, so each keeps describe's label.
          { layoutItems: [{ label: "Invoice Address", required: false, editableForNew: true, layoutComponents: [{ componentType: "Field", apiName: "BillingAddress" }] }] },
        ],
      },
    ],
  },
  record: { fields: {} },
  objectInfos: {
    Quote: {
      defaultRecordTypeId: "012QDEF",
      fields: {
        Name: { dataType: "String", label: "Quote Name" },
        OpportunityId: { dataType: "Reference", label: "Opportunity", referenceToInfos: [{ apiName: "Opportunity" }] },
        Term: { dataType: "Picklist", label: "Term" },
        Band: { dataType: "Picklist", label: "Band" },
        BillingAddress: { dataType: "Address", label: "Invoice Address" },
        BillingStreet: { dataType: "TextArea", label: "Invoice Street" },
        BillingCity: { dataType: "String", label: "Invoice Town" },
        BillingState: { dataType: "String", label: "Invoice Region" },
        BillingPostalCode: { dataType: "String", label: "Invoice Postcode" },
        BillingCountry: { dataType: "String", label: "Invoice Nation" },
      },
    },
  },
};

const QUOTE_LISTS = {
  picklistFieldValues: {
    Term: { controllerValues: {}, values: [{ value: "24", label: "24 Months", validFor: [] }] },
    Band: { controllerValues: {}, values: [{ value: "B1", label: "Band One", validFor: [] }] },
  },
};

// The Account's form: the same compound-address shape, relabelled so a typed "Billing Street" cannot pass.
const ACCOUNT_DEFAULTS = {
  layout: {
    id: "00hACCT",
    sections: [{ layoutRows: [{ layoutItems: [item("Name", "Account Name")] }] }],
  },
  record: { fields: {} },
  objectInfos: {
    Account: {
      defaultRecordTypeId: "012ADEF",
      fields: {
        Name: { dataType: "String", label: "Account Name" },
        BillingStreet: { dataType: "TextArea", label: "Bill-to Street" },
        BillingCity: { dataType: "String", label: "Bill-to Town" },
        BillingState: { dataType: "String", label: "Bill-to Region" },
        BillingPostalCode: { dataType: "String", label: "Bill-to Postcode" },
        BillingCountry: { dataType: "String", label: "Bill-to Nation" },
      },
    },
  },
};

const ADDRESS = { street: "1 Example Way", city: "Sampletown", state: "ST", postalCode: "00000", country: "Exampleland" };

function context(scenario: Record<string, unknown>) {
  const queries: string[] = [];
  const session = {
    read: async (path: string) =>
      path.includes("record-defaults/create/Quote")
        ? QUOTE_DEFAULTS
        : path.includes("record-defaults/create/Account")
          ? ACCOUNT_DEFAULTS
          : QUOTE_LISTS,
    queryRows: async (soql: string) => {
      queries.push(soql);
      return [{ Term: "24", Band: "B1", BillingStreet: ADDRESS.street }];
    },
  };
  const f = { session, ctx: {}, scenario, produced: {}, log: () => {} } as unknown as FlowContext;
  return { f, queries };
}

test("Quote plan — the UI and API doors carry the SAME own values, each labelled by describe, none by a typed caption", async () => {
  const scenario = { address: ADDRESS, quoteFields: { Term: "24" } };
  const ui = await planForm(context(scenario).f, "Quote", "UI", { who: "Quote (UI)", values: quoteValues(context(scenario).f) });
  const api = await planForm(context(scenario).f, "Quote", "API", { who: "Quote", values: quoteValues(context(scenario).f) });

  const names = (p: typeof ui) => p.given.map((g) => g.apiName);
  assert.deepEqual(names(ui), ["BillingStreet", "BillingCity", "BillingState", "BillingPostalCode", "BillingCountry", "Term"]);
  assert.deepEqual(names(ui), names(api), "one declaration, one set of fields, whichever door");

  assert.deepEqual(
    ui.given.map((g) => [g.label, g.display ?? String(g.value)]),
    [
      ["Invoice Street", ADDRESS.street],
      ["Invoice Town", ADDRESS.city],
      ["Invoice Region", ADDRESS.state],
      ["Invoice Postcode", ADDRESS.postalCode],
      ["Invoice Nation", ADDRESS.country],
      ["Contract Term", "24 Months"],
    ],
    "the address parts by describe's label, the declared picklist by the layout's label and its value's label",
  );

  // The required declared field is the step's on both doors — entered once from `given`, never re-planned.
  for (const p of [ui, api]) {
    assert.equal(p.prepared.plan.fills.find((x) => x.apiName === "Term")?.source, "STEP");
    assert.equal(p.fills.some((x) => x.apiName === "Term" || x.apiName.startsWith("Billing")), false);
  }
  assert.deepEqual(ui.fills.map((x) => x.apiName), ["Band"], "only what the form needs beyond the step's own values");
});

test("Quote (UI) — the given values reach the form through describe's labels and each control's own kind", async () => {
  const scenario = { address: ADDRESS, quoteFields: { Term: "24" } };
  const { f } = context(scenario);
  const ui = await planForm(f, "Quote", "UI", { who: "Quote (UI)", values: quoteValues(f) });
  const calls: string[] = [];
  const browser = {
    fillField: async (label: string, value: string) => (calls.push(`fill ${label}=${value}`), true),
    selectOption: async (label: string, value: string) => (calls.push(`select ${label}=${value}`), true),
    selectLookup: async (label: string, value: string) => (calls.push(`lookup ${label}=${value}`), true),
  } as unknown as BrowserDriver;
  await enterFills(f, browser, "Quote (UI)", ui.given);
  assert.deepEqual(calls, [
    `fill Invoice Street=${ADDRESS.street}`,
    `fill Invoice Town=${ADDRESS.city}`,
    `fill Invoice Region=${ADDRESS.state}`,
    `fill Invoice Postcode=${ADDRESS.postalCode}`,
    `fill Invoice Nation=${ADDRESS.country}`,
    "select Contract Term=24 Months",
  ]);
});

test("Quote plan — no address and no quote fields: nothing given, and the plan is unchanged", async () => {
  const { f } = context({});
  const ui = await planForm(f, "Quote", "UI", { who: "Quote (UI)", values: quoteValues(f) });
  assert.deepEqual(ui.given, []);
  // Term is required and nothing named it: the plan picks, as before.
  assert.equal(ui.prepared.plan.fills.find((x) => x.apiName === "Term")?.source, "ARBITRARY");
});

test("Quote plan — NEGATIVE: a declared field describe does not offer refuses on BOTH doors before anything is made", async () => {
  for (const door of ["UI", "API"] as const) {
    const { f } = context({ quoteFields: { Ghost: "x" } });
    await assert.rejects(
      () => planForm(f, "Quote", door, { who: "Quote", values: quoteValues(f) }),
      /Ghost \(Ghost\): the engagement's declared field names it, but describe offers this user no such field on Quote/,
    );
    assert.equal(f.produced["quoteFormPlan"], undefined, `${door}: refused before the plan was remembered`);
  }
});

test("Quote verify — each declared value is read back ONCE across the API twin and the UI door; the address is not re-read here", async () => {
  const scenario = { address: ADDRESS, quoteFields: { Term: "24" } };
  const { f, queries } = context(scenario);
  await planForm(f, "Quote", "UI", { who: "Quote (UI)", values: quoteValues(f) });

  // What the UI step's verify does: the API twin's read-back first, then its own, minus what is covered.
  const twin = await readBackFills(f, "Quote", "0Q0X", "API", { values: quoteValues(f) });
  const covered = new Set(twin.map((c) => c.what));
  const own = (await readBackFills(f, "Quote", "0Q0X", "UI", { values: quoteValues(f) })).filter((c) => !covered.has(c.what));
  const all = [...twin, ...own];

  assert.deepEqual(all.map((c) => c.what).sort(), ["Band · ARBITRARY — the tool's pick, nothing named it", "Contract Term · STEP"]);
  assert.equal(all.find((c) => c.what === "Contract Term · STEP")?.status, "PASS");
  assert.ok(queries.every((q) => !/Billing/.test(q)), "the address is the chain verify's one row, never a second read here");
});

test("Account (UI) — the address is entered by describe's labels from the API door's mapping, never a typed caption", async () => {
  const { f } = context({ address: ADDRESS });
  const ui = await planForm(f, "Account", "UI", { who: "Account (UI)", values: accountValues(f), prerequisites: false });
  assert.deepEqual(
    ui.given.map((g) => [g.apiName, g.label]),
    [
      ["BillingStreet", "Bill-to Street"],
      ["BillingCity", "Bill-to Town"],
      ["BillingState", "Bill-to Region"],
      ["BillingPostalCode", "Bill-to Postcode"],
      ["BillingCountry", "Bill-to Nation"],
    ],
  );
  assert.deepEqual(accountValues(context({}).f).address, {}, "no address bound: nothing given");
});

test("Account (UI) — run currency overrides the form default, using the org's labels, and is read back", async () => {
  const { f } = context({});
  f.ctx.currency = "CAD";
  const defaults = structuredClone(ACCOUNT_DEFAULTS);
  defaults.layout.sections[0]!.layoutRows[0]!.layoutItems.push(item("CurrencyIsoCode", "Deal denomination"));
  Object.assign(defaults.objectInfos.Account.fields, { CurrencyIsoCode: { dataType: "Picklist", label: "Denomination" } });
  Object.assign(defaults.record.fields, { CurrencyIsoCode: { value: "USD" } });
  f.session.read = async (path: string) => path.includes("record-defaults") ? defaults : {
    picklistFieldValues: { CurrencyIsoCode: { controllerValues: {}, values: [
      { value: "USD", label: "US dollars", validFor: [] },
      { value: "CAD", label: "Canadian dollars", validFor: [] },
    ] } },
  };
  const planned = await planForm(f, "Account", "UI", { who: "Account (UI)", values: accountValues(f), prerequisites: false });
  const calls: string[] = [];
  await enterFills(f, { selectOption: async (label: string, value: string) => (calls.push(`${label}=${value}`), true) } as unknown as BrowserDriver,
    "Account (UI)", planned.given);
  assert.deepEqual(calls, ["Deal denomination=Canadian dollars"]);
  assert.equal(planned.fills.some((fill) => fill.apiName === "CurrencyIsoCode"), false);
  for (const currency of ["CAD", "USD"]) {
    f.session.queryRows = async <T>() => [{ CurrencyIsoCode: currency }] as T[];
    const checks = await readBackFills(f, "Account", "001A", "UI", { values: accountValues(f) });
    assert.equal(checks[0]?.status, currency === "CAD" ? "PASS" : "FAIL");
    assert.equal(checks[0]?.expected, "CAD");
    assert.equal(checks[0]?.actual, currency);
  }
});

test("Account currency — no run currency supplies no field; unavailable currency refuses before creation", async () => {
  const { f } = context({});
  assert.deepEqual(accountValues(f).fields, {});
  f.ctx.currency = "CAD";
  await assert.rejects(() => planForm(f, "Account", "UI", {
    who: "Account (UI)", values: accountValues(f), prerequisites: false,
  }), /CurrencyIsoCode/);
  assert.equal(f.produced["accountFormPlan"], undefined);
});
