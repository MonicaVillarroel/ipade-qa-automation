import { strict as assert } from "node:assert";
import { test } from "node:test";
import { describePlan, fillsToApply, formFrom, givenFills, planRequiredFields, readCreateForm } from "./create-form";

// ══════════════════════════════════════════════════════════
// ── A form shaped the way the UI API answered on a real org ──
// ══════════════════════════════════════════════════════════
//
// The shape that broke the four-field assumption: a dependent picklist chain whose leaf is valid only under
// ONE controlling value, a required lookup to another object, defaults the form starts with, and the step's
// own fields among them. Names are generic on purpose — the zone this test lives in carries no org's fields.

const item = (apiName: string, label: string, required = true, editableForNew = true) => ({
  label,
  required,
  editableForNew,
  layoutComponents: [{ componentType: "Field", apiName }],
});

const DEFAULTS = {
  layout: {
    id: "00hLAYOUT",
    sections: [
      {
        layoutRows: [
          // The DEPENDENT is laid out before its controller — planning must still take the controller first.
          { layoutItems: [item("Name", "Deal Name"), item("SubKind", "Sub Kind")] },
          { layoutItems: [item("Kind", "Kind"), item("Band", "Band")] },
          { layoutItems: [item("PrimaryContact", "Primary Contact"), item("Amount", "Amount", false)] },
          { layoutItems: [item("Region", "Region"), item("ReadOnly", "Read Only", true, false)] },
          { layoutItems: [item("Flag", "Flag"), item("Name", "Deal Name")] },
        ],
      },
    ],
  },
  record: { fields: { Kind: { value: "New" }, Band: { value: null }, Region: { value: null } } },
  objectInfos: {
    Deal: {
      defaultRecordTypeId: "012DEFAULT",
      fields: {
        Name: { dataType: "String", label: "Deal Name" },
        Kind: { dataType: "Picklist" },
        SubKind: { dataType: "Picklist", controllerName: "Kind" },
        Band: { dataType: "Picklist" },
        PrimaryContact: { dataType: "Reference", referenceToInfos: [{ apiName: "Contact" }] },
        Region: { dataType: "String" },
        Flag: { dataType: "Boolean" },
      },
    },
  },
};

const LISTS = {
  picklistFieldValues: {
    Kind: {
      controllerValues: {},
      values: [
        { value: "New", label: "New", validFor: [] },
        { value: "Leaving", label: "Leaving", validFor: [] },
      ],
    },
    SubKind: {
      controllerValues: { New: 0, Leaving: 1 },
      values: [
        { value: "price", label: "Price", validFor: [1] },
        { value: "service", label: "Service", validFor: [1] },
      ],
    },
    Band: {
      controllerValues: {},
      values: [
        { value: "B1", label: "Band One", validFor: [] },
        { value: "B2", label: "Band Two", validFor: [] },
      ],
    },
  },
};

const form = () => formFrom("Deal", "012RT", DEFAULTS, LISTS);

test("form — only required AND editable-for-new fields, once each, with the defaults the form starts with", () => {
  const f = form();
  assert.equal(f.layoutId, "00hLAYOUT");
  assert.deepEqual(
    f.required.map((r) => r.apiName),
    ["Name", "SubKind", "Kind", "Band", "PrimaryContact", "Region", "Flag"],
    "Amount is optional, Read Only is not editable for new, and the repeated Name is one field",
  );
  const kind = f.required.find((r) => r.apiName === "Kind")!;
  assert.equal(kind.defaultValue, "New");
  const sub = f.required.find((r) => r.apiName === "SubKind")!;
  assert.equal(sub.picklist?.controller, "Kind");
  assert.deepEqual(sub.picklist?.validFor, { New: [], Leaving: ["price", "service"] });
  assert.deepEqual(f.required.find((r) => r.apiName === "PrimaryContact")!.referenceTo, ["Contact"]);
});

test("plan — every required field gets a source, and the controller is planned before its dependent", () => {
  const plan = planRequiredFields(form(), {
    handledByStep: new Set(["Name"]),
    declared: { Region: "North" },
    canCreate: (s) => s === "Contact",
  });
  const by = Object.fromEntries(plan.fills.map((p) => [p.apiName, p]));
  assert.deepEqual(plan.refused, []);
  assert.equal(by["Name"]!.source, "STEP");
  assert.equal(by["Kind"]!.source, "DEFAULTED");
  // Valid ONLY under "Leaving"; the form starts on "New" — the platform disables it and does not demand it.
  assert.equal(by["SubKind"]!.source, "NOT_OFFERED");
  assert.match(by["SubKind"]!.note, /under Kind = "New"/);
  assert.equal(by["Band"]!.source, "ARBITRARY");
  assert.equal(by["Band"]!.value, "B1");
  assert.equal(by["Band"]!.display, "Band One", "a UI step selects the LABEL; the API sends the value");
  assert.equal(by["PrimaryContact"]!.source, "PREREQUISITE");
  assert.equal(by["PrimaryContact"]!.referenceTo, "Contact");
  assert.equal(by["Region"]!.source, "DECLARED");
  assert.equal(by["Flag"]!.source, "DEFAULTED");

  const order = plan.fills.map((p) => p.apiName);
  assert.ok(order.indexOf("Kind") < order.indexOf("SubKind"), "controller first, whatever the layout order");
  assert.deepEqual(
    fillsToApply(plan).map((p) => p.apiName),
    ["Band", "PrimaryContact", "Region"],
    "only what the form would not have on its own is entered or sent",
  );
});

test("plan — a DECLARED controlling value changes what the dependent may take", () => {
  const plan = planRequiredFields(form(), {
    handledByStep: new Set(["Name"]),
    declared: { Kind: "Leaving", Region: "North", SubKind: "service" },
    canCreate: () => true,
  });
  const by = Object.fromEntries(plan.fills.map((p) => [p.apiName, p]));
  assert.equal(by["Kind"]!.source, "DECLARED");
  assert.equal(by["SubKind"]!.source, "DECLARED");
  assert.equal(by["SubKind"]!.display, "Service");
});

test("plan — NEGATIVE: a declared value the form does not offer under its controller is REFUSED by name", () => {
  const plan = planRequiredFields(form(), {
    handledByStep: new Set(["Name"]),
    declared: { Region: "North", SubKind: "price" },
    canCreate: () => true,
  });
  assert.equal(plan.refused.length, 1);
  assert.equal(plan.refused[0]!.apiName, "SubKind");
  assert.match(plan.refused[0]!.why, /declares "price", but under Kind = "New" this form offers nothing/);
});

test("plan — NEGATIVE: a required text with no default, and a lookup nobody can create, are REFUSED", () => {
  const plan = planRequiredFields(form(), { handledByStep: new Set(["Name"]) });
  assert.deepEqual(plan.refused.map((r) => r.apiName).sort(), ["PrimaryContact", "Region"]);
  assert.match(plan.refused.find((r) => r.apiName === "Region")!.why, /scenario\.fieldValues\.Deal/);
  assert.match(describePlan(plan).join("\n"), /REFUSED +Region \(Region\)/);
});

test("form — every DESCRIBED field, required or not, labelled by the layout when it sits there and by describe otherwise", () => {
  const f = form();
  assert.deepEqual(Object.keys(f.fields ?? {}).sort(), ["Band", "Flag", "Kind", "Name", "PrimaryContact", "Region", "SubKind"]);
  assert.equal(f.fields!["Name"]!.label, "Deal Name");
  assert.equal(f.fields!["Band"]!.label, "Band", "describe gave no label; the layout item did");
  assert.deepEqual(f.fields!["Band"]!.picklist?.values.map((v) => v.label), ["Band One", "Band Two"]);
  assert.equal(f.fields!["Amount"], undefined, "on the layout but not described — not a field this user can be told about");
});

// ══ GIVEN — the values a step supplies itself, resolved against the same read ══

test("given — each value takes describe's label and control kind; a picklist value carries its LABEL for the UI", () => {
  const { fills, refused } = givenFills(form(), { Band: "B2", Region: "North", Ignored: undefined }, "UI", "the scenario");
  assert.deepEqual(refused, []);
  assert.deepEqual(
    fills.map((g) => [g.apiName, g.label, g.dataType, g.source, g.value, g.display]),
    [
      ["Band", "Band", "Picklist", "STEP", "B2", "Band Two"],
      ["Region", "Region", "String", "STEP", "North", undefined],
    ],
  );
});

test("given — NEGATIVE: a field describe does not offer refuses on BOTH doors, by name", () => {
  for (const door of ["UI", "API"] as const) {
    const { fills, refused } = givenFills(form(), { Ghost: "x" }, door, "the scenario");
    assert.deepEqual(fills, []);
    assert.equal(refused.length, 1, door);
    assert.match(refused[0]!.why, /describe offers this user no such field on Deal/);
  }
});

test("given — NEGATIVE: a lookup by Id, a checkbox and an unoffered picklist value refuse on the UI door only", () => {
  const values = { PrimaryContact: "003X", Flag: true, Band: "B9" };
  const ui = givenFills(form(), values, "UI", "the scenario");
  assert.deepEqual(ui.fills, []);
  assert.deepEqual(ui.refused.map((r) => r.apiName), ["PrimaryContact", "Flag", "Band"]);
  assert.match(ui.refused[0]!.why, /lookup given by Id/);
  assert.match(ui.refused[1]!.why, /checkbox/);
  assert.match(ui.refused[2]!.why, /"B9" is not among the 2 values/);
  const api = givenFills(form(), values, "API", "the scenario");
  assert.deepEqual(api.refused, [], "the API door sends them as before; the platform answers for them");
  assert.deepEqual(api.fills.map((g) => g.apiName), ["PrimaryContact", "Flag", "Band"]);
});

test("read — both GETs go to the acting session, the picklists for the resolved record type", async () => {
  const paths: string[] = [];
  const read = async (path: string) => {
    paths.push(path);
    return path.includes("record-defaults") ? DEFAULTS : LISTS;
  };
  const f = await readCreateForm(read, "Deal", "012RT");
  assert.deepEqual(paths, ["/ui-api/record-defaults/create/Deal?recordTypeId=012RT", "/ui-api/object-info/Deal/picklist-values/012RT"]);
  assert.equal(f.required.length, 7);

  paths.length = 0;
  await readCreateForm(read, "Deal");
  assert.equal(paths[1], "/ui-api/object-info/Deal/picklist-values/012DEFAULT", "no record type → the one the platform answered with");
});

// ══ PREREQUISITE — created from a name and the run's Account, or refused with the field that stopped it ══

const CONTACT_DESCRIBE = {
  createable: true,
  fields: [
    { name: "Id", type: "id", createable: false, nillable: false },
    { name: "LastName", type: "string", createable: true, nillable: false, defaultedOnCreate: false },
    { name: "FirstName", type: "string", createable: true, nillable: true },
    { name: "OwnerId", type: "reference", createable: true, nillable: false, defaultedOnCreate: true, referenceTo: ["User"] },
    { name: "AccountId", type: "reference", createable: true, nillable: true, referenceTo: ["Account"] },
    { name: "DoNotCall", type: "boolean", createable: true, nillable: false, defaultedOnCreate: true },
  ],
};

test("prerequisite — a Contact takes the test name in its required text and hangs on the run's Account", async () => {
  const { prerequisiteShape } = await import("./create-form");
  const shape = await prerequisiteShape(async () => CONTACT_DESCRIBE, "Contact");
  assert.ok(shape.ok);
  if (shape.ok) assert.deepEqual(shape.build("Test_XX_UI_1", "001ACC"), { LastName: "Test_XX_UI_1", AccountId: "001ACC" });
});

test("prerequisite — NEGATIVE: an object requiring a value this run cannot supply is refused, naming the field", async () => {
  const { prerequisiteShape } = await import("./create-form");
  const shape = await prerequisiteShape(
    async () => ({ fields: [...CONTACT_DESCRIBE.fields, { name: "Birthdate", type: "date", createable: true, nillable: false }] }),
    "Contact",
  );
  assert.equal(shape.ok, false);
  if (!shape.ok) assert.match(shape.why, /requires Birthdate \(date\)/);
});

test("prerequisite — NEGATIVE: an object this user can create but not DELETE is refused before anything exists", async () => {
  const { prerequisiteShape } = await import("./create-form");
  const shape = await prerequisiteShape(async () => ({ ...CONTACT_DESCRIBE, deletable: false }), "Contact");
  assert.equal(shape.ok, false);
  if (!shape.ok) assert.match(shape.why, /cannot delete a Contact/);
});

test("prerequisite — deletability is asked of the CLEANUP identity: a seller who cannot delete is fine when the cleaner can", async () => {
  const { prerequisiteShape } = await import("./create-form");
  const asSeller = async () => ({ ...CONTACT_DESCRIBE, deletable: false });
  const asCleaner = async () => ({ ...CONTACT_DESCRIBE, deletable: true });
  assert.equal((await prerequisiteShape(asSeller, "Contact", asCleaner)).ok, true);
  const refused = await prerequisiteShape(asCleaner, "Contact", asSeller);
  assert.equal(refused.ok, false, "a cleaner who cannot delete it refuses, whatever the actor may do");
});

test("prepare + satisfy — the lookup is created, ledgered through create(), and its Id lands in the plan", async () => {
  const { prepareCreateForm, satisfyPrerequisites } = await import("./create-form");
  const read = async (path: string) =>
    path.includes("record-defaults") ? DEFAULTS : path.includes("picklist-values") ? LISTS : CONTACT_DESCRIBE;
  const prepared = await prepareCreateForm({ read }, {
    sobject: "Deal",
    recordTypeId: "012RT",
    handledByStep: new Set(["Name"]),
    declared: { Region: "North" },
  });
  const created: [string, Record<string, unknown>][] = [];
  const made = await satisfyPrerequisites(
    { create: async (s: string, fields: Record<string, unknown>) => (created.push([s, fields]), "003NEW") },
    prepared,
    { name: "Test_XX_UI_1", accountId: "001ACC" },
  );
  assert.deepEqual(created, [["Contact", { LastName: "Test_XX_UI_1", AccountId: "001ACC" }]]);
  assert.equal(made[0]!.value, "003NEW");
  assert.equal(made[0]!.display, "Test_XX_UI_1", "the UI selects the prerequisite in its lookup by this name");
});

test("satisfy — NEGATIVE: a plan with refusals creates NOTHING", async () => {
  const { prepareCreateForm, satisfyPrerequisites } = await import("./create-form");
  const read = async (path: string) =>
    path.includes("record-defaults") ? DEFAULTS : path.includes("picklist-values") ? LISTS : CONTACT_DESCRIBE;
  const prepared = await prepareCreateForm({ read }, { sobject: "Deal", recordTypeId: "012RT", handledByStep: new Set(["Name"]) });
  let creates = 0;
  await assert.rejects(
    () => satisfyPrerequisites({ create: async () => (creates++, "x") }, prepared, { name: "n", accountId: "a" }),
    /Region \(Region\): required String with no default/,
  );
  assert.equal(creates, 0);
});

test("satisfy — the engagement's values for the prerequisite's OWN object are merged in (a rule no describe shows)", async () => {
  const { prepareCreateForm, satisfyPrerequisites } = await import("./create-form");
  const read = async (path: string) =>
    path.includes("record-defaults") ? DEFAULTS : path.includes("picklist-values") ? LISTS : CONTACT_DESCRIBE;
  const prepared = await prepareCreateForm({ read }, { sobject: "Deal", recordTypeId: "012RT", handledByStep: new Set(["Name"]), declared: { Region: "N" } });
  const created: Record<string, unknown>[] = [];
  await satisfyPrerequisites({ create: async (_s: string, fields: Record<string, unknown>) => (created.push(fields), "003") }, prepared, {
    name: "Test_XX_UI_1",
    accountId: "001ACC",
    declared: (s) => (s === "Contact" ? { Email: "qa@example.com" } : undefined),
  });
  assert.deepEqual(created[0], { LastName: "Test_XX_UI_1", AccountId: "001ACC", Email: "qa@example.com" });
});

test("satisfy — a validation refusal on the prerequisite says WHERE to declare the missing value", async () => {
  const { prepareCreateForm, satisfyPrerequisites } = await import("./create-form");
  const read = async (path: string) =>
    path.includes("record-defaults") ? DEFAULTS : path.includes("picklist-values") ? LISTS : CONTACT_DESCRIBE;
  const prepared = await prepareCreateForm({ read }, { sobject: "Deal", recordTypeId: "012RT", handledByStep: new Set(["Name"]), declared: { Region: "N" } });
  await assert.rejects(
    () =>
      satisfyPrerequisites(
        { create: async () => { throw new Error("FIELD_CUSTOM_VALIDATION_EXCEPTION: enter an email (POST /sobjects/Contact)"); } },
        prepared,
        { name: "n", accountId: "a" },
      ),
    /Contact for Primary Contact could not be created — FIELD_CUSTOM_VALIDATION_EXCEPTION.*scenario\.fieldValues\.Contact/,
  );
});
