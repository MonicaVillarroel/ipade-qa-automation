// ── The create-form plan, as a step uses it — one wrapper for every object and both doors ──
//
// Account, Opportunity and Quote each need the same four acts around their create: read the form and plan
// it (refusing before anything exists), make the prerequisites, hand the door its fills, read the entered
// values back. Six call sites carried those acts by hand-copy for a day; this is the one copy.

import { billingFields, type ChainCheck, type TestAddress } from "../quote-chain";
import {
  assertPlanComplete,
  describePlan,
  doorFills,
  fillChecks,
  givenFills,
  prepareCreateForm,
  satisfyPrerequisites,
  stepFields,
  type FieldFill,
  type FormObject,
  type FormPlan,
  type PreparedForm,
} from "../create-form";
import type { FlowContext } from "./step";

/** `produced` key holding one object's plan, so `verify` reads what `run` planned. */
export const formPlanKey = (sobject: FormObject): string => `${sobject[0]!.toLowerCase()}${sobject.slice(1)}FormPlan`;

/** `produced` key holding the step's own declared fields as resolved against describe — read back by `verify`. */
const givenKey = (sobject: FormObject): string => `${formPlanKey(sobject)}Given`;

/** The engagement's declared values for one object — `scenario.fieldValues[object]`. */
export function declaredFor(f: FlowContext, sobject: string): Record<string, unknown> | undefined {
  const all = f.scenario["fieldValues"] as Record<string, Record<string, unknown>> | undefined;
  return all?.[sobject];
}

/**
 * What a step writes on its record from the scenario BY ITS OWN LOGIC, by API name — kept apart from the plan,
 * which covers only what the form REQUIRES.
 */
export interface StepValues {
  /** The bound address as the object's own address fields — `billingFields`, the one mapping. Empty: none bound. */
  address: Record<string, string>;
  /** The engagement's own fields, by API name. */
  fields: Record<string, unknown>;
}

/**
 * The Quote's own values — the ONE declaration both doors plan with: the scenario's `address` through
 * `billingFields`, and `quoteFields`. The API door sends them (the address only when the platform did not
 * copy it — `createQuote`); the UI door enters them, each found by the label describe gives it.
 */
export function quoteValues(f: FlowContext): StepValues {
  const address = f.scenario["address"] as TestAddress | undefined;
  return {
    address: address ? billingFields(address) : {},
    fields: { ...((f.scenario["quoteFields"] as Record<string, unknown> | undefined) ?? {}) },
  };
}

/**
 * The Account's own values — the scenario's `address` through `billingFields`, the same mapping the API door
 * writes it with (`createAccountAndOpportunity`). The UI door enters each part by the label describe gives
 * it; there is no typed "Billing Street" caption anywhere, so an org that relabels or translates the field
 * still gets the address.
 */
export function accountValues(f: FlowContext): StepValues {
  const address = f.scenario["address"] as TestAddress | undefined;
  return {
    address: address ? billingFields(address) : {},
    fields: { ...(f.ctx.currency ? { CurrencyIsoCode: f.ctx.currency } : {}) },
  };
}

/** The `stepFields` options a step's own values imply: their fields are the step's, so the plan never plans them. */
function ownOpts(opts: { address?: boolean; extra?: readonly string[]; values?: StepValues }): {
  address?: boolean;
  extra?: readonly string[];
} {
  const address = !!opts.address || Object.keys(opts.values?.address ?? {}).length > 0;
  const extra = [...(opts.extra ?? []), ...Object.keys(opts.values?.fields ?? {})];
  return { ...(address ? { address: true } : {}), ...(extra.length ? { extra } : {}) };
}

export interface PlannedForm {
  prepared: PreparedForm;
  /** What this door must enter or send — never a field its step sets itself. */
  fills: FieldFill[];
  /**
   * The step's own values (`values`), each with the label and control kind describe gives it — the address
   * parts first, then the declared fields. What the UI door enters beside `fills`; the API door sends the same
   * values by API name through its own create.
   */
  given: FieldFill[];
}

/**
 * Read the create form for `sobject` under the acting session, plan it for `door`, log every field's source,
 * and refuse — before anything is created — when a required field has none, or when a value the step itself
 * supplies cannot reach the record through this door. Remembers the plan for `verify`.
 */
export async function planForm(
  f: FlowContext,
  sobject: FormObject,
  door: "UI" | "API",
  opts: { who: string; address?: boolean; extra?: readonly string[]; values?: StepValues; prerequisites?: boolean },
): Promise<PlannedForm> {
  const own = stepFields(door, sobject, ownOpts(opts));
  const declared = declaredFor(f, sobject);
  const rt = f.ctx.recordTypes?.[sobject];
  const prepared = await prepareCreateForm(f.session, {
    sobject,
    ...(rt ? { recordTypeId: rt.id } : {}),
    handledByStep: own,
    ...(declared ? { declared } : {}),
    ...(opts.prerequisites === false ? { prerequisites: false } : {}),
  });
  const address = givenFills(prepared.form, opts.values?.address ?? {}, door, "the scenario's address");
  const fields = givenFills(prepared.form, opts.values?.fields ?? {}, door, "the engagement's declared field");
  prepared.plan.refused.push(...address.refused, ...fields.refused);
  f.log?.(`${opts.who} · create form ${prepared.plan.layoutId ?? "(no layout id)"} — required fields:`);
  for (const line of describePlan(prepared.plan)) f.log?.(`   ${line}`);
  const given = [...address.fills, ...fields.fills];
  for (const g of given) {
    f.log?.(`   GIVEN        ${g.label} (${g.apiName}) = "${g.display ?? String(g.value)}" — ${g.note}`);
  }
  assertPlanComplete(prepared.plan);
  f.produced[formPlanKey(sobject)] = prepared.plan;
  // Only the declared fields: the address has its own row in the chain's verify, and a second one per part
  // would state one datum twice.
  if (fields.fills.length) f.produced[givenKey(sobject)] = fields.fills;
  return { prepared, fills: doorFills(prepared.plan, own), given };
}

/** Create the plan's prerequisites on the run's Account (ledgered), logging each. */
export async function makePrerequisites(f: FlowContext, planned: PlannedForm, accountId: string, who: string): Promise<void> {
  const name = f.naming.testDataName({
    kind: "prerequisite",
    method: f.method,
    now: f.now,
    runShort: f.runShort,
    ...(f.scenarioCode ? { scenario: f.scenarioCode } : {}),
  });
  const made = await satisfyPrerequisites(f.session, planned.prepared, {
    name,
    accountId,
    declared: (sobject) => declaredFor(f, sobject),
  });
  for (const m of made) f.log?.(`${who} · ${m.referenceTo} ${String(m.value)} "${m.display}" created for ${m.label}`);
}

/** The values a door entered from the plan, as payload fields for an API create. */
export function asPayload(fills: readonly FieldFill[]): Record<string, unknown> {
  return Object.fromEntries(fills.map((fill) => [fill.apiName, fill.value]));
}

/**
 * Read back, from the org, what the plan made this door enter — one row per field (`fillChecks`) — and the
 * step's own declared fields `planForm` resolved (never the address: the chain's verify owns that row). Empty
 * when nothing was entered, so a form that needed nothing adds no rows.
 */
export async function readBackFills(
  f: FlowContext,
  sobject: FormObject,
  id: string,
  door: "UI" | "API",
  opts: { address?: boolean; extra?: readonly string[]; values?: StepValues } = {},
): Promise<ChainCheck[]> {
  const plan = f.produced[formPlanKey(sobject)] as FormPlan | undefined;
  if (!plan) return [];
  const given = (f.produced[givenKey(sobject)] as FieldFill[] | undefined) ?? [];
  const entered = [...doorFills(plan, stepFields(door, sobject, ownOpts(opts))), ...given];
  if (!entered.length) return [];
  const rows = await f.session.queryRows<Record<string, unknown>>(
    `SELECT ${entered.map((e) => e.apiName).join(", ")} FROM ${sobject} WHERE Id = '${id.replace(/'/g, "")}'`,
  );
  const step = sobject === "Quote" ? "2" : "1";
  return fillChecks(step, entered, rows[0]);
}
