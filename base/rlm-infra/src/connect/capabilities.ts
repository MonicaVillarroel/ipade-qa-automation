// ══════════════════════════════════════════════════════════
// ── What a persona's user can actually DO — asked of the platform as that user ──
// ══════════════════════════════════════════════════════════
//
// `rights.ts` compares the NAMES of a user's assignments with the role's spec. That says the user was set up
// like the role; it does not say what the set-up amounts to. A permission set keeps its name when Modify All
// Data is added to it, a profile keeps its name when its object permissions change, a group's aggregate is
// stale while it recalculates, and a muting set takes away rights its group's members still list.
//
// So this asks the platform, through the identity's OWN connection, the questions only the platform can
// answer for that user: its describe of each object — object CRUD, the fields it can see and edit, the record
// types available to it — and `UserPermissionAccess`, its system permissions. Both are the platform's own sum
// of profile, sets, groups and muting. Objects like QuoteLineItem, whose access is inherited from a parent and
// which carry no permission rows of their own, are answered correctly the same way.
//
// An object the user cannot see at all answers its describe with NOT_FOUND: that is "no operation", stated.
// Any other error propagates — a throttled or broken answer is never read as "no access", and never as a pass.

import type { FieldAccess, ObjectAccess, PersonaCapabilities } from "@rlm/contracts";
import { SalesforceRestError } from "./connection";

/** The part of the identity's own connection this needs. */
export interface CapabilityReader {
  request(path: string): Promise<unknown>;
  query<T = Record<string, unknown>>(soql: string): Promise<{ records: T[] }>;
}

export interface ObservedCapabilities {
  objects: Record<string, Record<ObjectAccess, boolean>>;
  fields: Record<string, Record<FieldAccess, boolean>>;
  system: Record<string, boolean>;
  recordTypes: Record<string, boolean>;
}

interface ObjectDescribe {
  queryable?: boolean;
  createable?: boolean;
  updateable?: boolean;
  deletable?: boolean;
  fields?: Array<{ name: string; updateable?: boolean }>;
  recordTypeInfos?: Array<{ developerName?: string; available?: boolean }>;
}

const NONE: Record<ObjectAccess, boolean> = { read: false, create: false, edit: false, delete: false };

/** Every object the spec names — directly, through a field, or through a record type — described once. */
function objectsNamed(spec: PersonaCapabilities): string[] {
  const names = new Set<string>(Object.keys(spec.objects ?? {}));
  for (const key of [...Object.keys(spec.fields ?? {}), ...(spec.recordTypes?.require ?? [])]) names.add(key.split(".")[0]!);
  return [...names].sort();
}

export async function readCapabilities(conn: CapabilityReader, spec: PersonaCapabilities): Promise<ObservedCapabilities> {
  const described = new Map<string, ObjectDescribe | null>();
  for (const name of objectsNamed(spec)) {
    try {
      described.set(name, (await conn.request(`/sobjects/${encodeURIComponent(name)}/describe`)) as ObjectDescribe);
    } catch (e) {
      if (e instanceof SalesforceRestError && e.status === 404) described.set(name, null);
      else throw e;
    }
  }

  const observed: ObservedCapabilities = { objects: {}, fields: {}, system: {}, recordTypes: {} };
  for (const name of Object.keys(spec.objects ?? {})) {
    const d = described.get(name);
    observed.objects[name] = d
      ? { read: Boolean(d.queryable), create: Boolean(d.createable), edit: Boolean(d.updateable), delete: Boolean(d.deletable) }
      : { ...NONE };
  }
  for (const key of Object.keys(spec.fields ?? {})) {
    const [object, field] = key.split(".") as [string, string];
    const f = described.get(object)?.fields?.find((x) => x.name.toLowerCase() === (field ?? "").toLowerCase());
    // Describe lists only the fields the user can read: absent IS "cannot read".
    observed.fields[key] = { read: Boolean(f), edit: Boolean(f?.updateable) };
  }
  for (const key of spec.recordTypes?.require ?? []) {
    const [object, dev] = key.split(".") as [string, string];
    const rt = described.get(object)?.recordTypeInfos?.find((r) => r.developerName === dev);
    observed.recordTypes[key] = Boolean(rt?.available);
  }

  const perms = [...new Set([...(spec.systemPermissions?.require ?? []), ...(spec.systemPermissions?.forbid ?? [])])];
  if (perms.length) {
    const row = (await conn.query<Record<string, unknown>>(`SELECT ${perms.map((p) => `Permissions${p}`).join(", ")} FROM UserPermissionAccess`)).records[0];
    if (!row) throw new Error("UserPermissionAccess returned no row for this user — its system permissions are unknown");
    for (const p of perms) observed.system[p] = row[`Permissions${p}`] === true;
  }
  return observed;
}

/** Every way `observed` departs from `spec`, as sentences — empty when the user can do exactly what is stated. */
export function judgeCapabilities(spec: PersonaCapabilities, observed: ObservedCapabilities): string[] {
  const problems: string[] = [];
  for (const [object, rule] of Object.entries(spec.objects ?? {})) {
    const has = observed.objects[object] ?? NONE;
    for (const op of rule.require ?? []) if (!has[op]) problems.push(`cannot ${op} ${object} — the role needs it`);
    for (const op of rule.forbid ?? []) if (has[op]) problems.push(`CAN ${op} ${object} — forbidden for the role`);
  }
  for (const [field, rule] of Object.entries(spec.fields ?? {})) {
    const has = observed.fields[field] ?? { read: false, edit: false };
    for (const op of rule.require ?? []) if (!has[op]) problems.push(`cannot ${op} ${field} — the role needs it`);
    for (const op of rule.forbid ?? []) if (has[op]) problems.push(`CAN ${op} ${field} — forbidden for the role`);
  }
  for (const p of spec.systemPermissions?.require ?? []) if (!observed.system[p]) problems.push(`lacks system permission ${p} — the role needs it`);
  for (const p of spec.systemPermissions?.forbid ?? []) if (observed.system[p]) problems.push(`HAS system permission ${p} — forbidden for the role`);
  for (const rt of spec.recordTypes?.require ?? []) if (!observed.recordTypes[rt]) problems.push(`record type ${rt} is not available to the user`);
  return problems;
}
