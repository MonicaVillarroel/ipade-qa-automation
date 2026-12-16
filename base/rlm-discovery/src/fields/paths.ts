// ══════════════════════════════════════════════════════════
// ── Dot-path validation — does the key exist on THIS org? ──
// ══════════════════════════════════════════════════════════
//
// A canonical key is written as relationship dot-paths, and a wrong path does not fail loudly:
// `keyOf` renders the missing component as "" and the key stays plausible while being weaker
// than designed. So every path is checked against `describe` before it is ever selected.
//
// Each non-final segment must be a REFERENCE field's `relationshipName` — which is NOT
// derivable from the field name (`ProductClassificationAttributeId` traverses as
// `ProductClassificationAttribute`, and `ExternalDataSourceId` traverses as nothing at all).
// Polymorphic lookups add a real constraint: only fields present on EVERY target may be
// traversed, so the check verifies the leaf on each of them.
//
// This lives in the package rather than in the gate script because both need it — the script
// is the org-connected gate, and Phase 1 records the same result into the capture. Two
// implementations of one check would eventually disagree, and the disagreement would be
// invisible.

import { type AxisDef, isRefField, pathAppliesAt, pathReleaseOf, selectPaths } from "@rlm/platform";
import type { Schema } from "./schema";

export interface PathProblem {
  path: string;
  reason: string;
  /**
   * The registry declared this path absent on this release, and it is absent — so it is a known
   * weakening, not a defect. Still REPORTED (the key really is weaker here), never silently dropped:
   * the caller presents it apart from the defects rather than hiding it.
   */
  expected?: boolean;
}

/** A REQUIRED lookup an axis compares by neither its key nor a companion. */
export interface UncomparedLookup {
  field: string;
  /** Objects the lookup may point at. */
  points: string;
}

/** Lookups every object carries; bookkeeping, never axis configuration. */
const SYSTEM_LOOKUPS = new Set(["OwnerId", "CreatedById", "LastModifiedById", "RecordTypeId"]);

/**
 * Check one dot path. An ABSENT object anywhere along the way yields no problem: absence is
 * the probe's finding to report, and repeating it here would double-count one fact.
 */
async function checkPath(
  schema: Schema,
  axis: AxisDef,
  path: string,
  problems: PathProblem[],
): Promise<void> {
  const segments = path.split(".");
  const leaf = segments[segments.length - 1]!;
  let object = axis.object;

  for (let i = 0; i < segments.length - 1; i++) {
    const fields = await schema.of(object);
    if (fields === "ABSENT") return;

    const hop = fields.find((f) => f.type === "reference" && f.relationshipName === segments[i]);
    if (!hop) {
      const available = fields
        .filter((f) => f.type === "reference" && f.relationshipName)
        .map((f) => f.relationshipName)
        .join(", ");
      problems.push({
        path,
        reason: `no relationship "${segments[i]}" on ${object} — available: ${available || "none"}`,
      });
      return;
    }

    if (hop.referenceTo.length > 1) {
      // Polymorphic: the leaf must exist on EVERY target or the traversal is illegal.
      for (const target of hop.referenceTo) {
        const t = await schema.of(target);
        if (t === "ABSENT") continue;
        if (!t.some((f) => f.name === leaf)) {
          problems.push({
            path,
            reason:
              `polymorphic ${hop.name} → ${hop.referenceTo.join("|")}: ` +
              `"${leaf}" missing on ${target}`,
          });
          return;
        }
      }
    }
    object = hop.referenceTo[0] ?? object;
  }

  const fields = await schema.of(object);
  if (fields === "ABSENT") return;
  if (!fields.some((f) => f.name === leaf)) {
    problems.push({ path, reason: `no field "${leaf}" on ${object}` });
  }
}

/**
 * Every path an axis DEPENDS ON: its key, its companions, and its effective window.
 *
 * The window is here and not in `selectPaths` on purpose. `selectPaths` answers "what does discovery
 * SELECT, and what counts as declared for `uncomparedLookups`", and the window belongs to neither — it
 * is read off the row the capture already stores in full. But it is a field NAME on this object, so it
 * can be wrong in exactly the way a key path can be wrong, and with a quieter consequence: a misspelled
 * window reads `undefined`, the comparator's time rule never fires, and a row that LAPSED without
 * anyone editing it is reported as an edit nobody made.
 *
 * The platform makes that mistake easy rather than unlikely, because two spellings are in force at
 * once — `EffectiveFrom`/`EffectiveTo` on some objects against `EffectiveFromDate`/`EffectiveToDate` on
 * others. The registry's own header records that prior art hardcoded one pair and therefore covered one
 * axis of two.
 */
export function verifiedPaths(axis: AxisDef): readonly string[] {
  const win = axis.effectiveWindow ? [axis.effectiveWindow.from, axis.effectiveWindow.to] : [];
  // An `idRefs` key field is filled after the read, from another axis; what must exist on THIS object is
  // the lookup it resolves, so that is what is checked.
  const refs = Object.keys(axis.idRefs ?? {});
  return [...new Set([...selectPaths(axis).filter((p) => !isRefField(p)), ...refs, ...win])];
}

/**
 * Every key/companion/window path of one axis that does NOT resolve on this org.
 *
 * `release` is the API version the connection is using. Passing it lets a path the registry DECLARED
 * absent on this release be marked `expected` instead of BROKEN — and, in the other direction, lets a
 * stale declaration be caught: a path declared gone that `describe` still returns is reported as a
 * problem of its own, because a window nobody re-measured is how a real BROKEN path gets waved
 * through. Omitting `release` reports everything as it always did.
 */
export async function validateAxisPaths(
  schema: Schema,
  axis: AxisDef,
  release?: string,
): Promise<PathProblem[]> {
  const out: PathProblem[] = [];
  for (const path of verifiedPaths(axis)) {
    const found: PathProblem[] = [];
    await checkPath(schema, axis, path, found);
    const declared = pathReleaseOf(axis, path);
    const applies = pathAppliesAt(axis, path, release);

    if (found.length && !applies) {
      // Absent, and declared absent here. The key IS weaker on this release; the gate says so without
      // calling it a defect.
      out.push({
        path,
        expected: true,
        reason:
          `not on release ${release} by declaration${declared?.until ? ` (gone from ${declared.until})` : ""}` +
          `${declared ? ` — ${declared.because}` : ""}`,
      });
      continue;
    }
    if (!found.length && declared && !applies) {
      // The declaration says gone; describe says here. A stale window silences a gate, so it is loud.
      out.push({
        path,
        reason:
          `declared absent on release ${release} but describe RETURNS it — the window in the registry ` +
          `is stale (${declared.because})`,
      });
      continue;
    }
    out.push(...found);
  }
  return out;
}

/**
 * REQUIRED lookups whose target is compared by nothing: not in the key, and no
 * `naturalFields` companion traverses them. Their raw `*Id` is excluded from comparison by
 * rule (`isAddressField`), so a re-point of one of these is invisible.
 *
 * Reported, not enforced — some required lookups genuinely do not need comparing. Silence is
 * what must not happen.
 */
export async function uncomparedLookups(
  schema: Schema,
  axis: AxisDef,
): Promise<UncomparedLookup[]> {
  const fields = await schema.of(axis.object);
  if (fields === "ABSENT") return [];

  const declared = new Set(selectPaths(axis).map((p) => p.split(".")[0]));
  const out: UncomparedLookup[] = [];
  for (const f of fields) {
    if (f.type !== "reference" || f.nillable || SYSTEM_LOOKUPS.has(f.name)) continue;
    if (f.relationshipName && !declared.has(f.relationshipName)) {
      out.push({ field: f.name, points: f.referenceTo.join("|") });
    }
  }
  return out;
}
