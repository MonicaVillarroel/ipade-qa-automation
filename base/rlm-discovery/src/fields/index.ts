// ══════════════════════════════════════════════════════════
// ── Phase 1 — fields: what this org actually has ───────────
// ══════════════════════════════════════════════════════════
//
// Read-only. Reads `describe` for every object an axis touches and records THREE things:
//
//   • the field map — standard vs custom, plus what was deliberately excluded and why
//   • unresolved key paths — a dot-path this org does not confirm renders "" inside the key,
//     which is the one way a key can look healthy while being weaker than designed
//   • uncompared required lookups — a re-point nothing would notice
//
// Hard rule #2 lives here: which fields exist is READ, never a list in code. The one thing this
// module decides is which described fields are worth capturing, and it decides that by TYPE
// through the FieldPolicy port — a name list is portable to exactly zero other orgs.

import type {
  AxisId,
  DescribedField,
  FieldFacts,
  FieldMap,
  FieldPolicy,
  FieldsFile,
  Log,
  ObjectFields,
  ProbeFile,
} from "@rlm/contracts";
import {
  AuthExpiredError,
  EmergencyStopError,
  type FieldDescribe,
  type OrgConnection,
  pace,
  type PaceOptions,
  soqlIn,
} from "@rlm/infra";
import { AXES, type AxisDef } from "@rlm/platform";
import { Schema } from "./schema";
import { uncomparedLookups, validateAxisPaths } from "./paths";

export * from "./schema";
export * from "./paths";

/**
 * Field types the base never captures, and the reason for each. Type-based, so it holds on any
 * org — the whole point of classifying by type rather than by name.
 */
const EXCLUDED_TYPES: Record<string, string> = {
  base64: "blob — bytes, not a catalog fact",
  encryptedstring: "encrypted — reading it into an artifact would leak it",
  // Compound fields arrive as nested objects whose parts are ALSO separate fields. Capturing
  // both diffs the same change twice and reports one edit as two findings.
  address: "compound — its components are captured individually",
  location: "compound — its components are captured individually",
};

/**
 * The base FieldPolicy: classify by describe TYPE, never by name (the port's whole contract).
 * Everything readable is compared; volatility is the comparator's business
 * (`DEFAULT_VOLATILE_FIELDS` + `isAddressField`) plus whatever an engagement declares, because
 * "this timestamp moves on its own" is not knowable from a type.
 */
export const defaultFieldPolicy: FieldPolicy = {
  classify(_object, field) {
    return field.type in EXCLUDED_TYPES ? "ignore" : "compare";
  },
};

export interface FieldsOptions {
  log?: Log;
  paceOptions?: PaceOptions;
  /** Engagement override; the base default applies when absent. */
  fieldPolicy?: FieldPolicy;
  /** Reuse a Schema already warmed by another phase — describes are not repeated. */
  schema?: Schema;
  /**
   * Ask the org's metadata (`FieldDefinition`) which fields exist that `describe` did not offer the running
   * user, and record them per object as `hidden`. Off by default so a caller without a query path (a unit
   * test's describe-only fake) is not charged for it; `runDiscovery` turns it on.
   */
  hiddenFields?: boolean;
  /**
   * Objects described for their FIELDS only — no axis reads their rows (a quote, an order: run data). Their
   * field map and facts let a session see what a field is called and what it allows before it opens a page.
   * Never compared: a comparison reads the field map only for objects its axes read. An object the org does
   * not expose is skipped.
   */
  describeAlso?: readonly string[];
}

export interface FieldsResult {
  file: FieldsFile;
  /** The warmed describe cache, so Phase 2/3a spend no further describe calls. */
  schema: Schema;
  /** Per axis, the field names to SELECT — derived here, used by Phase 3a. */
  selectFields: Record<AxisId, string[]>;
}

/** What one field IS — label, allowed values, help, target, required, editable — from its describe. */
export function factsOf(f: FieldDescribe): FieldFacts {
  const facts: FieldFacts = { label: f.label ?? f.name, type: f.type };
  if (f.picklistEntries?.length) facts.picklist = f.picklistEntries;
  if (f.inlineHelpText) facts.help = f.inlineHelpText;
  if (f.referenceTo.length) facts.references = [...f.referenceTo];
  if (!f.nillable && f.createable === true && f.defaultedOnCreate !== true) facts.required = true;
  if (f.updateable !== undefined) facts.updateable = f.updateable;
  return facts;
}

/**
 * Fields `FieldDefinition` lists on an object while `describe` never offers them to ANY user — platform
 * bookkeeping, not configuration. Measured on two orgs: on every object compared, the one name in the
 * metadata and not in an admin's describe was `UserRecordAccessId`. Listing it as "hidden" would put the
 * same non-finding on every object and bury the real ones.
 */
const NEVER_DESCRIBED = new Set(["UserRecordAccessId"]);

/** Objects per `FieldDefinition` query — an `IN` over entity names; small, because the result is per field. */
const HIDDEN_BATCH = 5;

function isRunFatal(err: unknown): boolean {
  return err instanceof AuthExpiredError || err instanceof EmergencyStopError;
}

/**
 * Per object: the fields the org's metadata lists that `describe` did not offer — hidden from the running
 * user by field-level security. A refused metadata query is recorded per object (`hiddenUnknown`), never
 * read as "nothing hidden".
 */
export async function readHiddenFields(
  conn: OrgConnection,
  described: Readonly<Record<string, ReadonlySet<string>>>,
  opts: { log?: Log; paceOptions?: PaceOptions } = {},
): Promise<Record<string, { hidden?: string[]; hiddenUnknown?: string }>> {
  const objects = Object.keys(described).sort();
  const out: Record<string, { hidden?: string[]; hiddenUnknown?: string }> = {};
  const ask = async (batch: string[]): Promise<void> => {
    const r = await conn.query<{ QualifiedApiName: string; EntityDefinition?: { QualifiedApiName?: string } }>(
      `SELECT EntityDefinition.QualifiedApiName, QualifiedApiName FROM FieldDefinition WHERE ${soqlIn("EntityDefinition.QualifiedApiName", batch)}`,
    );
    const inMetadata: Record<string, string[]> = Object.fromEntries(batch.map((o) => [o, []]));
    for (const rec of r.records) {
      const object = rec.EntityDefinition?.QualifiedApiName;
      if (object && inMetadata[object]) inMetadata[object]!.push(rec.QualifiedApiName);
    }
    for (const object of batch) {
      const offered = described[object]!;
      const listed = inMetadata[object]!;
      if (!listed.length) {
        // An object the metadata cannot name (some platform entities are not in EntityDefinition) tells
        // nothing about what is hidden — unknown, not "none".
        out[object] = { hiddenUnknown: "FieldDefinition lists no field for this object" };
        continue;
      }
      const hidden = listed.filter((f) => !offered.has(f) && !NEVER_DESCRIBED.has(f)).sort();
      out[object] = hidden.length ? { hidden } : {};
    }
  };
  for (let i = 0; i < objects.length; i += HIDDEN_BATCH) {
    const batch = objects.slice(i, i + HIDDEN_BATCH);
    try {
      await ask(batch);
    } catch (err) {
      if (isRunFatal(err)) throw err;
      // One object can make a batch fail; ask each alone so one refusal costs one object, not five.
      for (const object of batch) {
        try {
          await ask([object]);
        } catch (e) {
          if (isRunFatal(e)) throw e;
          const reason = (e instanceof Error ? e.message : String(e)).slice(0, 200);
          out[object] = { hiddenUnknown: reason };
          opts.log?.warn("hidden fields could not be determined", { object, reason });
        }
        await pace("read", opts.paceOptions);
      }
    }
    await pace("read", opts.paceOptions);
  }
  return out;
}

const described = (f: FieldDescribe): DescribedField => ({
  name: f.name,
  type: f.type,
  custom: f.custom,
});

/** Split one object's described fields into captured std/custom and recorded exclusions. */
function classifyObject(
  object: string,
  fields: FieldDescribe[],
  policy: FieldPolicy,
): { entry: ObjectFields; capture: string[] } {
  const std: string[] = [];
  const custom: string[] = [];
  const autoNumber: string[] = [];
  const volatile: string[] = [];
  const excluded: Record<string, string> = {};
  const facts: Record<string, FieldFacts> = {};

  for (const f of fields) {
    facts[f.name] = factsOf(f);
    const verdict = policy.classify(object, described(f));
    if (verdict === "ignore") {
      excluded[f.name] = EXCLUDED_TYPES[f.type] ?? `excluded by FieldPolicy (type ${f.type})`;
      continue;
    }
    (f.custom ? custom : std).push(f.name);
    if (f.autoNumber) autoNumber.push(f.name);
    // A roll-up is a COUNT (or sum) of child rows the comparison already holds on their own axis — measured:
    // a category's `NumberOfProducts` moved by exactly the number of category-product rows added beside it,
    // one change reported twice. Captured, read beside its rows, not compared. Decided from describe, so it
    // holds on any org; a formula field is not a roll-up (see `FieldDescribe.rollup`).
    if (verdict === "volatile" || (verdict === "compare" && f.rollup)) volatile.push(f.name);
  }

  std.sort();
  custom.sort();
  const entry: ObjectFields = { std, custom };
  if (Object.keys(excluded).length) entry.excluded = excluded;
  if (autoNumber.length) entry.autoNumber = autoNumber.sort();
  if (volatile.length) entry.volatile = volatile.sort();
  entry.facts = Object.fromEntries(Object.entries(facts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { entry, capture: [...std, ...custom] };
}

/**
 * Which objects Phase 1 describes: every axis object the probe did not rule out, plus every
 * object reached by a dot-path (those are described lazily by the path checker, through the
 * same cache).
 *
 * ABSENT and UNKNOWN axes are skipped deliberately. Describing an ABSENT object wastes a call
 * to learn what the probe already recorded, and an UNKNOWN one cannot be trusted either way —
 * the probe's reason is the finding, and inventing a second attempt here would only produce a
 * second, differently-worded version of the same uncertainty.
 */
function objectsToDescribe(probe: ProbeFile): AxisDef[] {
  return AXES.filter((axis) => {
    const state = probe.axes[axis.id]?.state;
    return state === "LIVE" || state === "EMPTY";
  });
}

/** Phase 1. Read-only; spends one describe per distinct object, cached for later phases. */
export async function readFields(
  conn: OrgConnection,
  probe: ProbeFile,
  opts: FieldsOptions = {},
): Promise<FieldsResult> {
  const policy = opts.fieldPolicy ?? defaultFieldPolicy;
  const schema =
    opts.schema ??
    new Schema(conn, {
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.paceOptions ? { paceOptions: opts.paceOptions } : {}),
    });

  // Read once: every axis is judged against the same release, and `apiVersion()` is cached anyway.
  //
  // Never fatal, and `try` rather than `.catch()`: the latter handles a rejected promise and not a
  // synchronous throw, and both are reachable here. The value is optional by design — `pathAppliesAt`
  // treats an unknown release as excusing nothing, so losing it costs a classification and never a run.
  let release: string | undefined;
  try {
    release = await conn.apiVersion();
  } catch {
    release = undefined;
  }
  const objects: FieldMap = {};
  const selectFields: Record<AxisId, string[]> = {};
  const unresolvedPaths: Record<AxisId, string[]> = {};
  const expectedAbsentPaths: Record<AxisId, string[]> = {};
  const uncompared: Record<AxisId, string[]> = {};

  for (const axis of objectsToDescribe(probe)) {
    const fields = await schema.of(axis.object);
    if (fields === "ABSENT") {
      // The probe said LIVE or EMPTY and describe says absent. Not a field problem — a
      // contradiction, and recording it as "no fields" would bury it.
      opts.log?.warn("probe and describe disagree about this object", {
        object: axis.object,
        probeState: probe.axes[axis.id]?.state ?? "unknown",
      });
      continue;
    }

    const { entry, capture } = classifyObject(axis.object, fields, policy);
    objects[axis.object] = entry;
    selectFields[axis.id] = capture;

    // The release the connection is USING, so a path the registry declares absent on it is recorded as
    // a known weakening rather than as a broken key. The capture keeps both kinds — a key path that does
    // not resolve makes the key weaker whatever the reason — and the reason text says which it is.
    const problems = await validateAxisPaths(schema, axis, release);
    if (problems.length) unresolvedPaths[axis.id] = problems.map((p) => `${p.path} — ${p.reason}`);
    const expected = problems.filter((p) => p.expected).map((p) => p.path);
    if (expected.length) expectedAbsentPaths[axis.id] = expected;

    const lookups = await uncomparedLookups(schema, axis);
    if (lookups.length) uncompared[axis.id] = lookups.map((l) => `${l.field} → ${l.points}`);
  }

  for (const object of opts.describeAlso ?? []) {
    if (objects[object]) continue;
    const fields = await schema.of(object);
    if (fields === "ABSENT") continue;
    objects[object] = classifyObject(object, fields, policy).entry;
  }

  if (opts.hiddenFields) {
    const offered: Record<string, Set<string>> = {};
    for (const object of Object.keys(objects)) {
      const fields = await schema.of(object);
      if (fields !== "ABSENT") offered[object] = new Set(fields.map((f) => f.name));
    }
    const found = await readHiddenFields(conn, offered, {
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.paceOptions ? { paceOptions: opts.paceOptions } : {}),
    });
    for (const [object, h] of Object.entries(found)) Object.assign(objects[object]!, h);
  }

  return {
    file: {
      objects,
      unresolvedPaths,
      ...(Object.keys(expectedAbsentPaths).length ? { expectedAbsentPaths } : {}),
      uncomparedLookups: uncompared,
    },
    schema,
    selectFields,
  };
}
