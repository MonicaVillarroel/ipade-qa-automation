// ══════════════════════════════════════════════════════════
// ── Normalisation — the difference between a suite and a nuisance ──
// ══════════════════════════════════════════════════════════
//
// Strip what changes on its own, and compare money with a stated tolerance — get
// either wrong and the suite reports a regression every day, which is how a suite
// gets switched off (HARVEST #3, #11).

// `EPSILON` and `moneyEqual` live in `rlm-contracts` (money.ts) so the runtime and the run can share the
// rule instead of copying it; re-exported here for this module's existing importers.
export { EPSILON, moneyEqual } from "@rlm/contracts";

/**
 * Fields excluded from field-by-field compare on every axis: system bookkeeping that
 * moves on its own. Deliberately NARROWER than the runtime-quote volatile list —
 * `EffectiveFrom`/`EffectiveTo` on adjustments are real configuration facts here, not
 * run-date renderings. This is the base default; FieldPolicy (a port) extends it per client.
 *
 * Id-shaped names (`Id`, `OwnerId`, `CreatedById`, every `*Id` lookup) are NOT listed here:
 * `isAddressField` covers them by rule. One mechanism per job — an explicit list beside a
 * predicate that already matches is the second variant of one pattern this project treats
 * as a defect, and it silently disagrees the moment the list is edited.
 */
export const DEFAULT_VOLATILE_FIELDS: ReadonlySet<string> = new Set([
  "attributes",
  "SystemModstamp",
  "CreatedDate",
  "LastModifiedDate",
  "LastViewedDate",
  "LastReferencedDate",
  "IsDeleted",
]);

/**
 * Is this field an ADDRESS rather than a fact? `Id` and every `*Id` lookup identify where a
 * record lives, not what it says — and they are re-minted by any data re-seed and differ in
 * every org. Comparing them turns one real change into a diff on every row.
 *
 * The coverage this gives up is bought back deliberately: an axis whose lookup TARGET
 * matters declares a dot-path companion in `naturalFields` (`ProductRelationshipType.Name`
 * beside `ProductRelationshipTypeId`), so a re-point is compared by meaning. Excluding the
 * Id without declaring the companion is what loses coverage — the axis registry is where
 * that is decided, and `verify-axis-keys` is what reports an undeclared one.
 *
 * Deliberately NOT applied to a field merely *containing* "Id": only exact `Id` and a
 * trailing `Id` on a longer name, which is the platform's own lookup convention.
 */
export function isAddressField(field: string): boolean {
  return field === "Id" || (field.length > 2 && field.endsWith("Id"));
}

/** Deterministic serialisation for nested values — key order must not fork a diff. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const body = Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",");
  return `{${body}}`;
}
