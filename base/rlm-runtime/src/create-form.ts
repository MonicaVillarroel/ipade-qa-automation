// ══════════════════════════════════════════════════════════
// ── The create form, READ — and a plan for its required fields ──
// ══════════════════════════════════════════════════════════
//
// A UI step used to know the New Opportunity form: four fields, measured on one org. The second org's form
// for the record type its scenarios use required fourteen, among them a Contact lookup, and the save failed
// with "Review the following fields". That is the org-shape assumption docs/PORTABILITY.md warns about, and
// the only cure is the one hard rule #2 prescribes: read the form, do not know it.
//
// ── Read under the ACTING user, at run time ──
//
// Which fields a form requires is a page LAYOUT fact, and a layout is assigned per profile and record type.
// A capture taken as the org user describes that user's form; a run acting as a persona may meet another.
// So the form is read through the run's own session, for the record type the run resolved, when the run
// needs it. Two reads, both GET:
//
//   /ui-api/record-defaults/create/{object}?recordTypeId=   the layout (required, editable-for-new items)
//                                                           and the values the form starts with
//   /ui-api/object-info/{object}/picklist-values/{rtId}     each picklist's values FOR THAT record type,
//                                                           with the controlling-field map
//
// ── Every required field gets a SOURCE, and the report prints it ──
//
//   STEP          the step fills it itself (a name, the parent, the stage) — listed, not planned
//   DECLARED      the engagement named the value (`scenario.fieldValues`) — checked against what is offered
//   DEFAULTED     the form already carries a value — nothing to do on either door
//   ARBITRARY     a picklist with nothing named and no default: the first value valid under its controlling
//                 value. Marked, because a silent arbitrary choice created an opportunity EXCLUDED from the
//                 forecast once, while looking principled (see opportunity.ts)
//   PREREQUISITE  a required lookup: a record must exist to point at, created by this run and ledgered
//   NOT_OFFERED   a dependent picklist with NO value valid under its controlling value — the platform
//                 disables it and does not demand it (measured: "Review the following fields" did not list it)
//
// Anything else required — a text, number or date field with no default and no declared value — is REFUSED
// by name before the form is touched: guessing a business value is how a test starts asserting its own input.

import type { ChainCheck } from "./quote-chain";
import type { WriteSession } from "./write";

/** Where one required field's value comes from. */
export type FieldSource = "STEP" | "DECLARED" | "DEFAULTED" | "ARBITRARY" | "PREREQUISITE" | "NOT_OFFERED";

export interface PicklistValue {
  /** What the API stores. */
  value: string;
  /** What the form shows, and what a person clicks. */
  label: string;
}

export interface FormField {
  apiName: string;
  /** The label on the layout — what a UI step finds the control by. */
  label: string;
  /** The UI API data type: `String`, `Picklist`, `Reference`, `Currency`, `Date`, `Boolean`, … */
  dataType: string;
  /** The value the form starts with; null when it starts empty. */
  defaultValue: string | number | boolean | null;
  /** For a lookup: the objects it may point at. */
  referenceTo: string[];
  /** For a picklist: its values for THIS record type, and the controlling-field map. */
  picklist?: {
    values: PicklistValue[];
    /** The controlling field's API name, when this picklist is dependent. */
    controller?: string;
    /** Controlling value → the values valid under it. */
    validFor: Record<string, string[]>;
  };
}

export interface CreateForm {
  sobject: string;
  recordTypeId?: string;
  layoutId?: string;
  /** Required AND editable-for-new, in layout order. */
  required: FormField[];
  /**
   * Every field describe offers the reading user on the object, required or not, by API name — where a value
   * the step itself supplies (the bound address, the engagement's `quoteFields`) finds its label and control
   * kind (`givenFills`). Absent on a form built by hand.
   */
  fields?: Record<string, FormField>;
}

export interface FieldFill {
  apiName: string;
  label: string;
  dataType: string;
  source: FieldSource;
  /** The API value. Absent for STEP, DEFAULTED-with-nothing-to-send and NOT_OFFERED. */
  value?: string | number | boolean;
  /** The picklist LABEL for the value — what a UI step selects. */
  display?: string;
  /** For a PREREQUISITE: the object the record must be. */
  referenceTo?: string;
  /** One line for the report — why this value, in words. */
  note: string;
}

export interface FormPlan {
  sobject: string;
  layoutId?: string;
  /** In fill order: a controlling field always precedes the fields it controls. */
  fills: FieldFill[];
  /** Required fields nothing can supply — the run must not touch the form while this is non-empty. */
  refused: { apiName: string; label: string; why: string }[];
}

/** Anything that can GET a REST path relative to the data API root — the acting session in practice. */
export type FormReader = (path: string) => Promise<unknown>;

interface UiLayoutComponent {
  apiName?: string | null;
  componentType?: string;
}
interface UiLayoutItem {
  label?: string;
  required?: boolean;
  editableForNew?: boolean;
  layoutComponents?: UiLayoutComponent[];
}
interface UiRecordDefaults {
  layout?: { id?: string; sections?: { layoutRows?: { layoutItems?: UiLayoutItem[] }[] }[] };
  record?: { fields?: Record<string, { value?: unknown }> };
  objectInfos?: Record<
    string,
    {
      defaultRecordTypeId?: string;
      fields?: Record<
        string,
        { dataType?: string; label?: string; controllerName?: string | null; referenceToInfos?: { apiName: string }[] }
      >;
    }
  >;
}
interface UiPicklists {
  picklistFieldValues?: Record<
    string,
    {
      controllerValues?: Record<string, number>;
      defaultValue?: { value?: string } | null;
      values?: { value: string; label: string; validFor?: number[] }[];
    }
  >;
}

const scalar = (v: unknown): string | number | boolean | null =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null;

/**
 * The create form of `sobject` for one record type, as the reading user sees it. Read-only.
 *
 * `recordTypeId` absent means the object has no record type on offer; the picklist read then uses the
 * record type the platform itself answered with (`defaultRecordTypeId`), read from the same response.
 */
export async function readCreateForm(read: FormReader, sobject: string, recordTypeId?: string): Promise<CreateForm> {
  const q = recordTypeId ? `?recordTypeId=${encodeURIComponent(recordTypeId)}` : "";
  const defaults = (await read(`/ui-api/record-defaults/create/${sobject}${q}`)) as UiRecordDefaults;
  const rt = recordTypeId ?? defaults.objectInfos?.[sobject]?.defaultRecordTypeId;
  const lists = rt
    ? ((await read(`/ui-api/object-info/${sobject}/picklist-values/${rt}`)) as UiPicklists)
    : {};
  return formFrom(sobject, recordTypeId, defaults, lists);
}

/** Pure half of `readCreateForm`, so the shape of the two answers is testable without an org. */
export function formFrom(
  sobject: string,
  recordTypeId: string | undefined,
  defaults: UiRecordDefaults,
  lists: UiPicklists,
): CreateForm {
  const info = defaults.objectInfos?.[sobject]?.fields ?? {};
  const values = defaults.record?.fields ?? {};
  const picklists = lists.picklistFieldValues ?? {};
  const seen = new Set<string>();
  const required: FormField[] = [];

  const fieldOf = (apiName: string, layoutLabel: string | undefined): FormField => {
    const f = info[apiName] ?? {};
    const pl = picklists[apiName];
    const field: FormField = {
      apiName,
      label: layoutLabel ?? f.label ?? apiName,
      dataType: f.dataType ?? "String",
      defaultValue: scalar(values[apiName]?.value),
      referenceTo: (f.referenceToInfos ?? []).map((r) => r.apiName),
    };
    if (pl) {
      const byIndex = Object.entries(pl.controllerValues ?? {});
      const validFor: Record<string, string[]> = {};
      for (const [ctrl, idx] of byIndex) {
        validFor[ctrl] = (pl.values ?? []).filter((v) => v.validFor?.includes(idx)).map((v) => v.value);
      }
      field.picklist = {
        values: (pl.values ?? []).map((v) => ({ value: v.value, label: v.label })),
        ...(f.controllerName ? { controller: f.controllerName } : {}),
        validFor,
      };
      if (field.defaultValue === null && pl.defaultValue?.value) field.defaultValue = pl.defaultValue.value;
    }
    return field;
  };

  // The label a person reads is the layout item's when the field sits on the layout by itself; a part of a
  // compound field (an address's street) is not a layout component, so it keeps describe's own label.
  const layoutLabels = new Map<string, string>();
  for (const section of defaults.layout?.sections ?? []) {
    for (const row of section.layoutRows ?? []) {
      for (const item of row.layoutItems ?? []) {
        for (const c of item.layoutComponents ?? []) {
          if (c.componentType !== "Field" || !c.apiName) continue;
          if (item.label && !layoutLabels.has(c.apiName)) layoutLabels.set(c.apiName, item.label);
          if (!item.required || !item.editableForNew || seen.has(c.apiName)) continue;
          seen.add(c.apiName);
          required.push(fieldOf(c.apiName, item.label));
        }
      }
    }
  }
  return {
    sobject,
    ...(recordTypeId ? { recordTypeId } : {}),
    ...(defaults.layout?.id ? { layoutId: defaults.layout.id } : {}),
    required,
    fields: Object.fromEntries(Object.keys(info).map((n) => [n, fieldOf(n, layoutLabels.get(n))])),
  };
}

/**
 * The values a step supplies ITSELF — the bound address, the engagement's `quoteFields` — as fills carrying the
 * label and control kind describe gives each one, so the UI door enters exactly what the API door sends, found
 * by the label this org shows rather than by an English caption typed into the code. Pure.
 *
 * Refused by name, on both doors, when describe offers this user no such field: the API insert would fail on
 * it and the form cannot show it, so neither door should start. Refused on the UI door only when the field
 * exists but a person could not enter the value — a lookup given by Id, a checkbox (the browser port has no
 * checkbox control), a picklist value the list does not offer: the API door sends those as before, and the
 * platform answers for them.
 */
export function givenFills(
  form: CreateForm,
  given: Readonly<Record<string, unknown>>,
  door: "UI" | "API",
  note: string,
): { fills: FieldFill[]; refused: FormPlan["refused"] } {
  const fills: FieldFill[] = [];
  const refused: FormPlan["refused"] = [];
  for (const [apiName, raw] of Object.entries(given)) {
    if (raw === undefined || raw === null) continue;
    const field = form.fields?.[apiName];
    if (!field) {
      refused.push({ apiName, label: apiName, why: `${note} names it, but describe offers this user no such field on ${form.sobject}` });
      continue;
    }
    const value = raw as string | number | boolean;
    const offered = field.picklist?.values.find((v) => v.value === String(value));
    const base = { apiName, label: field.label, dataType: field.dataType };
    if (door === "UI") {
      const why =
        field.dataType === "Reference"
          ? "a lookup given by Id — a person chooses a record by name, so the form cannot take it"
          : field.dataType === "Boolean"
            ? "a checkbox — the browser port has no checkbox control"
            : field.picklist && !offered
              ? `"${String(value)}" is not among the ${field.picklist.values.length} values this form offers`
              : undefined;
      if (why) {
        refused.push({ ...base, why: `${note}: ${why}` });
        continue;
      }
    }
    fills.push({ ...base, source: "STEP", value, ...(offered ? { display: offered.label } : {}), note });
  }
  return { fills, refused };
}

export interface PlanInput {
  /** Fields the calling step fills itself, by API name. */
  handledByStep: ReadonlySet<string>;
  /** Values the engagement named for this object, by API name (`scenario.fieldValues[object]`). */
  declared?: Readonly<Record<string, unknown>>;
  /** Whether this run can create a record of `sobject` to satisfy a required lookup. */
  canCreate?: (sobject: string) => boolean;
}

/**
 * Decide, for every required field, where its value comes from — or refuse. Pure; writes nothing.
 *
 * Controlling fields are planned before their dependents, because a dependent's valid values are known only
 * once its controlling value is: the value planned for the controller, else the form's own default.
 */
export function planRequiredFields(form: CreateForm, input: PlanInput): FormPlan {
  const byName = new Map(form.required.map((f) => [f.apiName, f]));
  const planned = new Map<string, FieldFill>();
  const refused: FormPlan["refused"] = [];
  const order: FormField[] = [];
  const visiting = new Set<string>();

  // Controllers first. A controller that is not itself required is still read for its default.
  const visit = (f: FormField) => {
    if (order.includes(f) || visiting.has(f.apiName)) return;
    visiting.add(f.apiName);
    const ctrl = f.picklist?.controller ? byName.get(f.picklist.controller) : undefined;
    if (ctrl) visit(ctrl);
    order.push(f);
  };
  form.required.forEach(visit);

  const controllingValue = (f: FormField): string | undefined => {
    const name = f.picklist?.controller;
    if (!name) return undefined;
    const p = planned.get(name);
    if (p?.value !== undefined) return String(p.value);
    const d = byName.get(name)?.defaultValue;
    return d === null || d === undefined ? undefined : String(d);
  };
  const labelOf = (f: FormField, value: string) => f.picklist?.values.find((v) => v.value === value)?.label ?? value;

  for (const f of order) {
    const base = { apiName: f.apiName, label: f.label, dataType: f.dataType };
    if (input.handledByStep.has(f.apiName)) {
      planned.set(f.apiName, { ...base, source: "STEP", note: "filled by the step itself" });
      continue;
    }

    const offered = (): { ctrl?: string; valid: string[] } | undefined => {
      if (!f.picklist) return undefined;
      if (!f.picklist.controller) return { valid: f.picklist.values.map((v) => v.value) };
      const ctrl = controllingValue(f);
      return { ...(ctrl !== undefined ? { ctrl } : {}), valid: ctrl === undefined ? [] : f.picklist.validFor[ctrl] ?? [] };
    };

    const declared = input.declared?.[f.apiName];
    if (declared !== undefined && declared !== null) {
      const o = offered();
      if (o && !o.valid.includes(String(declared))) {
        refused.push({
          ...base,
          why:
            `the engagement declares "${String(declared)}", but ` +
            (o.ctrl !== undefined ? `under ${f.picklist!.controller} = "${o.ctrl}" ` : "") +
            `this form offers ${o.valid.length ? o.valid.map((v) => `"${v}"`).join(", ") : "nothing"}`,
        });
        continue;
      }
      planned.set(f.apiName, {
        ...base,
        source: "DECLARED",
        value: declared as string | number | boolean,
        ...(f.picklist ? { display: labelOf(f, String(declared)) } : {}),
        note: "named by the engagement",
      });
      continue;
    }

    if (f.defaultValue !== null) {
      planned.set(f.apiName, {
        ...base,
        source: "DEFAULTED",
        value: f.defaultValue,
        ...(f.picklist ? { display: labelOf(f, String(f.defaultValue)) } : {}),
        note: "the form starts with this value",
      });
      continue;
    }

    if (f.picklist) {
      const o = offered()!;
      if (!o.valid.length) {
        planned.set(f.apiName, {
          ...base,
          source: "NOT_OFFERED",
          note:
            o.ctrl !== undefined
              ? `no value is valid under ${f.picklist.controller} = "${o.ctrl}", so the platform disables it`
              : `its controlling field ${f.picklist.controller} has no value, so the platform disables it`,
        });
        continue;
      }
      planned.set(f.apiName, {
        ...base,
        source: "ARBITRARY",
        value: o.valid[0]!,
        display: labelOf(f, o.valid[0]!),
        note: `first of ${o.valid.length} offered` + (o.ctrl !== undefined ? ` under ${f.picklist.controller} = "${o.ctrl}"` : "") + " — nothing named it",
      });
      continue;
    }

    if (f.dataType === "Boolean") {
      // A required checkbox cannot be empty: unchecked IS its value.
      planned.set(f.apiName, { ...base, source: "DEFAULTED", value: false, note: "a checkbox is never empty" });
      continue;
    }

    if (f.dataType === "Reference") {
      const target = f.referenceTo.find((t) => input.canCreate?.(t));
      if (target) {
        planned.set(f.apiName, {
          ...base,
          source: "PREREQUISITE",
          referenceTo: target,
          note: `a ${target} this run creates and records in the ledger`,
        });
        continue;
      }
      refused.push({
        ...base,
        why: `a required lookup to ${f.referenceTo.join(" / ") || "an unknown object"} this run cannot create — declare it in scenario.fieldValues`,
      });
      continue;
    }

    refused.push({
      ...base,
      why: `required ${f.dataType} with no default — declare it in scenario.fieldValues.${form.sobject}`,
    });
  }

  return {
    sobject: form.sobject,
    ...(form.layoutId ? { layoutId: form.layoutId } : {}),
    fills: order.map((f) => planned.get(f.apiName)).filter((p): p is FieldFill => !!p),
    refused,
  };
}

/** The fills a door must SEND or ENTER — what the form would not have on its own. */
export function fillsToApply(plan: FormPlan): FieldFill[] {
  return plan.fills.filter((f) => f.source === "DECLARED" || f.source === "ARBITRARY" || f.source === "PREREQUISITE");
}

/** One line per required field, for the run log and the report. */
export function describePlan(plan: FormPlan): string[] {
  const lines = plan.fills.map(
    (f) =>
      `${f.source.padEnd(12)} ${f.label} (${f.apiName})` +
      (f.display !== undefined ? ` = "${f.display}"` : f.value !== undefined ? ` = "${String(f.value)}"` : "") +
      ` — ${f.note}`,
  );
  for (const r of plan.refused) lines.push(`REFUSED      ${r.label} (${r.apiName}) — ${r.why}`);
  return lines;
}

// ══════════════════════════════════════════════════════════
// ── PREREQUISITE — the record a required lookup points at ──
// ══════════════════════════════════════════════════════════
//
// Measured: the form required a Primary Contact, and a run creates no Contact. So the run creates one — by
// API on both doors, because it is SETUP for the record under test rather than the thing tested — hung on the
// run's own Account, named like every other test record, and recorded in the ledger the instant the org
// answers. Cleanup then removes it by that Id, after the Opportunity that points at it (the ledger unwinds in
// reverse creation order) and before the Account it hangs on.
//
// What "can create" means is read, not known: the target object's API-required fields (createable, not
// nillable, not defaulted on create) must all be ones this run can supply — a text field takes the test-data
// name, a lookup to Account takes the run's Account. Anything else and the lookup is REFUSED by name, with
// the field that stopped it.

interface RawField {
  name: string;
  type: string;
  createable?: boolean;
  nillable?: boolean;
  defaultedOnCreate?: boolean;
  custom?: boolean;
  referenceTo?: string[];
}

const TEXT_TYPES = new Set(["string", "textarea"]);

export type PrerequisiteShape =
  | { ok: true; sobject: string; build: (name: string, accountId: string) => Record<string, unknown> }
  | { ok: false; sobject: string; why: string };

/** Whether this run can create a `sobject` from a name and an Account, and how. Read-only. */
export async function prerequisiteShape(
  read: FormReader,
  sobject: string,
  /** Who will DELETE it — the cleanup identity when a run has one; the acting user otherwise. */
  readAsCleanup: FormReader = read,
): Promise<PrerequisiteShape> {
  const described = (await read(`/sobjects/${sobject}/describe`)) as {
    createable?: boolean;
    deletable?: boolean;
    fields?: RawField[];
  };
  if (described.createable === false) return { ok: false, sobject, why: `this user cannot create a ${sobject}` };
  // Creatable is half the question. A prerequisite is a record this run makes and must remove, and the
  // object is whatever the lookup points at — so `write:verify`'s readiness check over the standard chain
  // cannot have asked about it. Refused here, before anything exists, rather than left in the org.
  // Asked of the identity that deletes: a seller who cannot delete a Contact is ordinary when an admin
  // cleans up, and refusing the plan for it would be a false refusal.
  const deletable =
    readAsCleanup === read
      ? described.deletable
      : ((await readAsCleanup(`/sobjects/${sobject}/describe`)) as { deletable?: boolean }).deletable;
  if (deletable === false) {
    return { ok: false, sobject, why: `this user cannot delete a ${sobject}, so cleanup could not remove the one a run makes` };
  }
  const fields = described.fields ?? [];
  const isAccountRef = (f: RawField) => f.type === "reference" && (f.referenceTo ?? []).length === 1 && f.referenceTo![0] === "Account";
  const required = fields.filter((f) => f.createable && f.nillable === false && !f.defaultedOnCreate && f.type !== "boolean");
  const unsupplied = required.filter((f) => !TEXT_TYPES.has(f.type) && !isAccountRef(f));
  if (unsupplied.length) {
    return {
      ok: false,
      sobject,
      why: `a ${sobject} requires ${unsupplied.map((f) => `${f.name} (${f.type})`).join(", ")}, which this run cannot supply`,
    };
  }
  // The Account link, even when optional: a lookup filter commonly limits a contact-style lookup to the
  // parent's own records, and hanging the prerequisite anywhere else would fail that filter.
  const accountRef = fields.find((f) => f.createable && isAccountRef(f) && !f.custom) ?? fields.find((f) => f.createable && isAccountRef(f));
  return {
    ok: true,
    sobject,
    build: (name, accountId) => ({
      ...Object.fromEntries(required.filter((f) => TEXT_TYPES.has(f.type)).map((f) => [f.name, name])),
      ...Object.fromEntries(required.filter(isAccountRef).map((f) => [f.name, accountId])),
      ...(accountRef ? { [accountRef.name]: accountId } : {}),
    }),
  };
}

export interface PreparedForm {
  plan: FormPlan;
  /** Why a lookup target could not be created, by object — merged into the refusals' wording. */
  shapes: Map<string, PrerequisiteShape>;
  /** The form as read — what `givenFills` resolves the step's own values against, with no second read. */
  form: CreateForm;
}

/**
 * Read the form under the acting session and plan it — the one entry point BOTH doors use, so the two cannot
 * come to disagree about which fields a record needs. Read-only.
 */
export async function prepareCreateForm(
  session: Pick<WriteSession, "read"> & { readonly cleanup?: Pick<WriteSession, "read"> },
  opts: {
    sobject: string;
    recordTypeId?: string;
    handledByStep: ReadonlySet<string>;
    declared?: Readonly<Record<string, unknown>>;
    /**
     * `false` when the record being created is the one a prerequisite would hang on — the Account. A required
     * lookup on it then refuses by name instead of planning a record nothing can parent.
     */
    prerequisites?: boolean;
  },
): Promise<PreparedForm> {
  const read: FormReader = (path) => session.read(path);
  const cleaner = session.cleanup;
  const readAsCleanup: FormReader = cleaner && cleaner !== session ? (path) => cleaner.read(path) : read;
  const form = await readCreateForm(read, opts.sobject, opts.recordTypeId);
  const shapes = new Map<string, PrerequisiteShape>();
  for (const f of form.required) {
    if (opts.prerequisites === false) break;
    if (f.dataType !== "Reference" || opts.handledByStep.has(f.apiName)) continue;
    if (opts.declared?.[f.apiName] !== undefined || f.defaultValue !== null) continue;
    for (const target of f.referenceTo) {
      if (!shapes.has(target)) shapes.set(target, await prerequisiteShape(read, target, readAsCleanup));
    }
  }
  const plan = planRequiredFields(form, {
    handledByStep: opts.handledByStep,
    ...(opts.declared ? { declared: opts.declared } : {}),
    canCreate: (s) => shapes.get(s)?.ok === true,
  });
  for (const r of plan.refused) {
    const why = form.required
      .find((f) => f.apiName === r.apiName)
      ?.referenceTo.map((t) => shapes.get(t))
      .filter((s): s is Extract<PrerequisiteShape, { ok: false }> => !!s && !s.ok)
      .map((s) => s.why);
    if (why?.length) r.why += ` (${why.join("; ")})`;
  }
  return { plan, shapes, form };
}

/** Refuse, naming every field and why, when some required field has no source. Creates nothing. */
export function assertPlanComplete(plan: FormPlan): void {
  if (!plan.refused.length) return;
  throw new Error(
    `${plan.sobject}: the create form requires fields nothing can supply — ` +
      plan.refused.map((r) => `${r.label} (${r.apiName}): ${r.why}`).join("; "),
  );
}

/**
 * Create every PREREQUISITE the plan names, ledgered, and write its Id (and name) into the plan. Refuses —
 * before creating anything — when the plan still has refusals, because a half-satisfied form fails at the
 * save, after records exist.
 */
export async function satisfyPrerequisites(
  session: Pick<WriteSession, "create">,
  prepared: PreparedForm,
  input: {
    name: string;
    accountId: string;
    /**
     * The engagement's declared values for the PREREQUISITE's own object (`scenario.fieldValues[object]`),
     * merged over what this run can supply. Measured: an org's validation rule refused a Contact without an
     * email or a phone — a rule no describe reveals, so the engagement states the value.
     */
    declared?: (sobject: string) => Readonly<Record<string, unknown>> | undefined;
  },
): Promise<FieldFill[]> {
  const { plan, shapes } = prepared;
  assertPlanComplete(plan);
  const made: FieldFill[] = [];
  for (const fill of plan.fills) {
    if (fill.source !== "PREREQUISITE" || !fill.referenceTo) continue;
    const shape = shapes.get(fill.referenceTo);
    if (!shape?.ok) throw new Error(`${plan.sobject}: no way to create the ${fill.referenceTo} for ${fill.label}`);
    const declared = input.declared?.(fill.referenceTo);
    const fields = { ...shape.build(input.name, input.accountId), ...(declared ?? {}) };
    let id: string;
    try {
      id = await session.create(fill.referenceTo, fields, { Name: input.name });
    } catch (e) {
      const msg = (e as Error).message;
      // A validation rule is the org's own business rule and no read reveals it in advance — so the refusal
      // says where the engagement states the missing value, instead of leaving a reader to guess.
      throw new Error(
        `${plan.sobject}: the ${fill.referenceTo} for ${fill.label} could not be created — ${msg}` +
          (/VALIDATION|REQUIRED_FIELD/.test(msg)
            ? ` — declare the values this org requires in scenario.fieldValues.${fill.referenceTo}` +
              (declared ? ` (declared now: ${Object.keys(declared).join(", ")})` : "")
            : ""),
      );
    }
    fill.value = id;
    fill.display = input.name;
    made.push(fill);
  }
  return made;
}

/**
 * Read-back rows for what a door ENTERED from the plan — one per field, with its source in the wording.
 *
 * `decidedBy: "test"`: every one of these values was chosen by this run (named, first-offered, or the Id of
 * a record it created), so a PASS is an echo, listed as a fact; a FAIL — the org dropped or rewrote it —
 * returns to Key Validations in full. ARBITRARY says so in the row, so a reader never mistakes the tool's
 * pick for a business decision.
 */
export function fillChecks(step: string, fills: readonly FieldFill[], row: Record<string, unknown> | undefined): ChainCheck[] {
  return fills.map((f) => {
    const stored = row?.[f.apiName];
    const expected = f.value === undefined ? undefined : String(f.value);
    const actual = stored === undefined || stored === null ? undefined : String(stored);
    const shown = (v: string | undefined) => (v !== undefined && f.source === "PREREQUISITE" ? `${f.display ?? v} (${v})` : v ?? "—");
    return {
      step,
      what: `${f.label} · ${f.source}${f.source === "ARBITRARY" ? " — the tool's pick, nothing named it" : ""}`,
      status: expected !== undefined && expected === actual ? "PASS" : "FAIL",
      expected: shown(expected),
      actual: shown(actual),
      decidedBy: "test" as const,
    };
  });
}

/**
 * Whether a field is on the page layout the reading user gets for one record type — `mode` `View` for the
 * record page, `Edit` for its edit form. Read-only.
 *
 * A UI step that edits a field on the record page assumes the layout shows it. Measured: an org's Opportunity
 * layout for the scenario's record type carries no Price Book, so an inline edit of it is impossible for a
 * person there — a fact to report, not a control to hunt for.
 */
export async function layoutHasField(
  read: FormReader,
  sobject: string,
  field: string,
  opts: { recordTypeId?: string; mode?: "View" | "Edit" } = {},
): Promise<boolean> {
  const q = new URLSearchParams({ mode: opts.mode ?? "View", ...(opts.recordTypeId ? { recordTypeId: opts.recordTypeId } : {}) });
  const layout = (await read(`/ui-api/layout/${sobject}?${q.toString()}`)) as UiRecordDefaults["layout"];
  for (const section of layout?.sections ?? []) {
    for (const row of section.layoutRows ?? []) {
      for (const item of row.layoutItems ?? []) {
        if ((item.layoutComponents ?? []).some((c) => c.apiName === field)) return true;
      }
    }
  }
  return false;
}

// ══════════════════════════════════════════════════════════
// ── What each door's step fills BY ITS OWN LOGIC, per object ──
// ══════════════════════════════════════════════════════════
//
// The plan's STEP source. Kept here, in ONE table, because three readers need it and must agree: the step
// that enters the form, the API create that sends the payload, and `form:verify`, which reports a new org's
// form before anything is written. Two copies drifted once already (the Opportunity's lived in the UI step
// and in the API step separately).

/** The objects the standard chain creates through a form. */
export type FormObject = "Account" | "Opportunity" | "Quote";

/** The billing address parts a bound address fills — the compound field a layout shows, and its parts. */
const BILLING = ["BillingAddress", "BillingStreet", "BillingCity", "BillingState", "BillingPostalCode", "BillingCountry"];

/**
 * The fields a door's step sets itself. `address` when the scenario binds one (the billing fields are then
 * the step's); `extra` for fields the caller sets on purpose (the engagement's `quoteFields`, on both doors).
 *
 * `ForecastCategoryName` is the API door's too: the platform derives it from the stage on an API insert, and
 * the UI door selects the same mapping — so on neither door is it the plan's business.
 */
export function stepFields(
  door: "UI" | "API",
  sobject: FormObject,
  opts: { address?: boolean; extra?: readonly string[] } = {},
): ReadonlySet<string> {
  const byDoor: Record<"UI" | "API", Record<FormObject, readonly string[]>> = {
    UI: {
      Account: ["Name"],
      Opportunity: ["Name", "AccountId", "StageName", "CloseDate", "ForecastCategoryName"],
      Quote: ["Name", "OpportunityId"],
    },
    API: {
      // `CurrencyIsoCode` is the step's on all three: the run's currency is set on each, not a form default.
      Account: ["Name", "RecordTypeId", "CurrencyIsoCode"],
      Opportunity: [
        "Name",
        "AccountId",
        "StageName",
        "CloseDate",
        "Pricebook2Id",
        "CurrencyIsoCode",
        "RecordTypeId",
        "ForecastCategoryName",
      ],
      Quote: ["Name", "OpportunityId", "Pricebook2Id", "CurrencyIsoCode", "RecordTypeId", "SalesTransactionTypeId"],
    },
  };
  return new Set([
    ...byDoor[door][sobject],
    ...(opts.address && sobject !== "Opportunity" ? BILLING : []),
    ...(opts.extra ?? []),
  ]);
}

/** What the plan says a door must ENTER or SEND — never a field its step already sets. */
export function doorFills(plan: FormPlan, stepOwn: ReadonlySet<string>): FieldFill[] {
  return fillsToApply(plan).filter((fill) => !stepOwn.has(fill.apiName));
}
