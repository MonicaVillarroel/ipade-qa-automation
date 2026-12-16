// ══════════════════════════════════════════════════════════
// ── Phase 3a — read the catalog into Rows ──────────────────
// ══════════════════════════════════════════════════════════
//
// Read-only. One axis at a time, one SELECT per axis, built from what Phase 1 measured — never
// from a field list in code (hard rule #2).
//
// Three decisions carry their weight here:
//
// 1. **A path Phase 1 could not confirm is EXCLUDED from the SELECT.** Including it fails the
//    whole query; excluding it silently would leave that key component rendering "" — a key
//    that looks fine and identifies less than designed. So it is dropped AND recorded in
//    `KeyHealth.unresolvedPaths`, where a reviewer can see the key is weaker than it reads.
//
// 2. **Rows are FLAT, keyed by dot-path.** `{"Product2.ProductCode": "PROD-1"}`, not
//    `{Product2: {ProductCode: "PROD-1"}}`. The comparator names the field that moved, and
//    `Product2.ProductCode` is a sentence while `Product2` plus a JSON blob is a puzzle. It also
//    stops one change being reported twice — once as the nested object and once as its member.
//
// 3. **An axis that fails to read becomes a NAMED GAP, never an empty array** (HARVEST #59).
//    `catalog.json` distinguishes an absent key from `[]`: empty means "we read it and there was
//    nothing", and a failed read that wrote `[]` would compare clean against a populated
//    baseline — every row reported MISSING, cause invisible.

import type {
  AxisId,
  CatalogRows,
  FieldsFile,
  IdentityFile,
  IdentityIndex,
  KeyHealth,
  Log,
  ProbeFile,
  Row,
  ScopeResult,
} from "@rlm/contracts";
import {
  AuthExpiredError,
  EmergencyStopError,
  type OrgConnection,
  pace,
  type PaceOptions,
  soqlInChunks,
} from "@rlm/infra";
import { type AxisDef, axisById, isRefField, keyHealthOf, keyOf, refField, selectPaths } from "@rlm/platform";

/** REST bookkeeping on every record; never a catalog fact. */
const REST_META = "attributes";

export interface CatalogOptions {
  log?: Log;
  paceOptions?: PaceOptions;
  /** Opt into an explicit partial per axis instead of failing on a huge result. */
  maxRowsPerAxis?: number;
}

export interface CatalogReadResult {
  rows: CatalogRows;
  identity: IdentityFile;
  /**
   * Axes that could not be read → why. A gap is a named absence: the axis has no entry in
   * `rows`, so nothing downstream can mistake it for "read, and empty".
   */
  gaps: Record<AxisId, string>;
  /**
   * Per axis read THROUGH the product filter: how many rows the org holds under that same filter, counted
   * with `COUNT()` over the same chunks. The probe's count is of the whole object, so it cannot check a
   * filtered read; this can, and the integrity check compares the two (`ScopeResult.axisCounts`).
   */
  scopedCounts: Record<AxisId, number>;
}

function isRunFatal(err: unknown): boolean {
  return err instanceof AuthExpiredError || err instanceof EmergencyStopError;
}

/**
 * The product-code path this axis filters on, if any. Derived from the key rather than
 * configured: an axis whose identity includes a product code is exactly an axis a product scope
 * can narrow, and deriving it means adding an axis never means remembering to add a filter.
 */
export function productScopePath(axis: AxisDef): string | null {
  return axis.keyFields.find((p) => p === "ProductCode" || p.endsWith(".ProductCode")) ?? null;
}

/**
 * The same relationship's RECORD Id — what a scoped read filters on. `ProductCode` → `Id`,
 * `Product2.ProductCode` → `Product2.Id`. Derived from `productScopePath`, so the key still decides WHICH
 * product an axis belongs to; only the value compared changes from the code to the record. A code is
 * shared by twins (two active products, one code); an Id is not — see `ScopeOutcome.productIds`.
 */
export function productIdScopePath(axis: AxisDef): string | null {
  const path = productScopePath(axis);
  if (!path) return null;
  return path === "ProductCode" ? "Id" : `${path.slice(0, -".ProductCode".length)}.Id`;
}

/** Own scalar fields plus confirmed dot-paths — the SELECT list, deduplicated. */
function selectListFor(
  axis: AxisDef,
  ownFields: readonly string[],
  unresolved: ReadonlySet<string>,
): string[] {
  const paths = selectPaths(axis).filter((p) => p.includes(".") && !isRefField(p) && !unresolved.has(p));
  // `Id` is always selected: it is the report's drill-through link, the cleanup handle and the
  // key's fallback. It is carried, never compared (`isAddressField`).
  return [...new Set(["Id", ...ownFields, ...paths])];
}

/**
 * Flatten one REST record into a Row: scalars as-is, nested objects as dot-paths.
 *
 * Then NORMALISE the dot-paths that were selected. REST answers a null lookup with the bare
 * relationship set to null (`ProductSellingModel: null`) and a populated one with the nested
 * object, so a naive flatten gives rows of the SAME axis different field names depending on
 * whether a lookup happens to be filled. The comparator survives that, but a finding would be
 * named `ProductSellingModel` on one row and `ProductSellingModel.Name` on another — the same
 * fact wearing two names. Every selected path is present on every row, null where it is null.
 */
function toRow(axis: AxisDef, record: Record<string, unknown>, paths: readonly string[]): Row {
  const row: Row = { key: keyOf(axis, record) };

  const walk = (value: unknown, prefix: string): void => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === REST_META) continue;
        walk(v, prefix ? `${prefix}.${k}` : k);
      }
      return;
    }
    if (prefix) row[prefix] = value;
  };

  for (const [field, value] of Object.entries(record)) {
    if (field === REST_META) continue;
    walk(value, field);
  }

  for (const path of paths) {
    if (!path.includes(".")) continue;
    if (!(path in row)) row[path] = null;
    // Drop the bare relationship name a null lookup left behind; the dot-path now carries it.
    const parent = path.split(".")[0]!;
    if (parent in row && row[parent] === null) delete row[parent];
  }
  return row;
}

/** Read ONE axis. Throws only on a run-fatal error; anything else is the caller's gap. */
async function readAxis(
  conn: OrgConnection,
  axis: AxisDef,
  ownFields: readonly string[],
  unresolved: ReadonlySet<string>,
  scope: ScopeResult,
  productIds: readonly string[],
  opts: CatalogOptions,
): Promise<{ rows: Row[]; truncated: boolean; scopedCount?: number }> {
  const selected = selectListFor(axis, ownFields, unresolved);
  const select = selected.join(", ");

  // The filter is skipped when the scope covers every product: a list that excludes nothing
  // costs SOQL length for no effect, and on a large org that length is what breaks the query.
  const path = axis.scoped && !scope.coversAllProducts ? productIdScopePath(axis) : null;

  if (!path) {
    const result = await conn.query<Record<string, unknown>>(
      `SELECT ${select} FROM ${axis.object}`,
      opts.maxRowsPerAxis !== undefined ? { maxRows: opts.maxRowsPerAxis } : {},
    );
    return {
      rows: result.records.map((r) => toRow(axis, r, selected)),
      truncated: result.truncated,
    };
  }

  // ── The scoped read, split to stay under the URI limit ──
  //
  // `soqlInChunks` rather than `tolerantQueryChunked`, deliberately: this function throws on a real
  // error by contract ("anything else is the caller's gap"), and the tolerant path would convert a
  // missing object into data. The probe has already placed this axis LIVE, so an INVALID_TYPE here is
  // a genuine surprise and must not be swallowed on its way to becoming an empty axis.
  const fragments = soqlInChunks(path, [...productIds]);
  const rows: Row[] = [];
  let truncated = false;
  // The same filter, counted. `COUNT()` over chunks SUMS correctly because the chunks partition the Id
  // list (the pattern `countPbes` uses), so the capture can check a filtered read against the org the way
  // it checks an unfiltered one against the probe. Without it a scoped read that lost rows was invisible.
  let scopedCount = 0;

  // `maxRowsPerAxis` is a budget for the AXIS, so it is spent across the chunks rather than granted to
  // each one — the obvious per-chunk version silently multiplies the cap by the chunk count, and the
  // row count is exactly what a baseline compares.
  let remaining = opts.maxRowsPerAxis;

  for (const inFragment of fragments) {
    if (remaining !== undefined && remaining <= 0) {
      truncated = true;
      break;
    }
    const counted = await conn.query(`SELECT COUNT() FROM ${axis.object} WHERE ${inFragment}`);
    scopedCount += counted.totalSize;
    const result = await conn.query<Record<string, unknown>>(
      `SELECT ${select} FROM ${axis.object} WHERE ${inFragment}`,
      remaining !== undefined ? { maxRows: remaining } : {},
    );
    for (const r of result.records) rows.push(toRow(axis, r, selected));
    truncated ||= result.truncated;
    if (remaining !== undefined) remaining -= result.records.length;
  }

  return { rows, truncated, scopedCount };
}

/**
 * Phase 3a. Reads every axis the probe placed LIVE, plus EMPTY ones as empty arrays — an axis
 * read and found empty is a captured fact, and LIVE→EMPTY between runs is a regression even
 * with no rows on either side.
 *
 * ABSENT and UNKNOWN axes get no entry at all: their state is the finding, already in
 * `probe.json`, and inventing `[]` for them would assert we looked and saw nothing.
 */
export async function readCatalog(
  conn: OrgConnection,
  probe: ProbeFile,
  fields: FieldsFile,
  scope: ScopeResult,
  /** The scope's product RECORDS — `ScopeOutcome.productIds`. Codes would pull in twins; see there. */
  productIds: readonly string[],
  selectFields: Record<AxisId, string[]>,
  opts: CatalogOptions = {},
): Promise<CatalogReadResult> {
  const rows: CatalogRows = {};
  const health: Record<AxisId, KeyHealth> = {};
  const index: IdentityIndex = {};
  const gaps: Record<AxisId, string> = {};
  const scopedCounts: Record<AxisId, number> = {};

  for (const [axisId, p] of Object.entries(probe.axes)) {
    if (p.state !== "LIVE" && p.state !== "EMPTY") continue;
    const axis = axisById.get(axisId);
    if (!axis) continue;

    const unresolvedRaw = fields.unresolvedPaths[axisId] ?? [];
    // Phase 1 records "path — reason"; the path is the part the SELECT must avoid — declared or not.
    const unresolved = new Set(unresolvedRaw.map((entry) => entry.split(" — ")[0]!));
    // What key health REPORTS splits them: a path declared absent on this release is a known weakening,
    // not a defect, and must not read as one before a freeze (it blocked every freeze on an upgraded org).
    const expectedAbsent = new Set(fields.expectedAbsentPaths?.[axisId] ?? []);
    const broken = [...unresolved].filter((path) => !expectedAbsent.has(path)).sort();
    const declared = [...unresolved].filter((path) => expectedAbsent.has(path)).sort();
    const markPaths = (h: KeyHealth) => {
      if (broken.length) h.unresolvedPaths = broken;
      if (declared.length) h.expectedAbsentPaths = declared;
    };

    if (p.state === "EMPTY") {
      rows[axisId] = [];
      health[axisId] = { rows: 0, collisions: 0, fallbacks: 0, collidingKeys: [] };
      markPaths(health[axisId]!);
      continue;
    }

    try {
      const { rows: axisRows, truncated, scopedCount } = await readAxis(
        conn,
        axis,
        selectFields[axisId] ?? [],
        unresolved,
        scope,
        productIds,
        opts,
      );
      rows[axisId] = axisRows;
      if (scopedCount !== undefined) scopedCounts[axisId] = scopedCount;

      const measured = keyHealthOf(
        axis,
        axisRows as unknown as Record<string, unknown>[],
      );
      health[axisId] = measured;
      markPaths(measured);
      // A key on a field the org numbers itself is an Id wearing a natural name (see `KeyHealth`).
      const numbered = new Set(fields.objects[axis.object]?.autoNumber ?? []);
      const autoKeys = axis.keyFields.filter((k) => numbered.has(k));
      if (autoKeys.length && axisRows.length) measured.autoNumberKeys = autoKeys;

      for (const row of axisRows) {
        const id = row["Id"];
        if (typeof id === "string" && id) {
          index[id] = { axis: axisId, object: axis.object, key: row.key };
        }
      }

      if (truncated) {
        // Recorded as a gap even though rows were returned: a partial axis compared against a
        // complete baseline reports the remainder as MISSING, and the cause must be visible.
        gaps[axisId] = `read truncated at maxRowsPerAxis=${opts.maxRowsPerAxis} — partial axis`;
      }
      opts.log?.debug("axis read", { axis: axisId, rows: axisRows.length });
    } catch (err) {
      if (isRunFatal(err)) throw err;
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      gaps[axisId] = reason;
      opts.log?.warn("axis read failed — recorded as a named gap, not as empty", {
        axis: axisId,
        reason,
      });
    }

    await pace("read", opts.paceOptions);
  }

  resolveIdRefs(rows, index, health, fields);
  return { rows, identity: { index, health }, gaps, scopedCounts };
}

/**
 * Fill every `idRefs` field from the axis that read the target, then key those rows again.
 *
 * After the loop, not inside it, so the order axes are read in never matters. A target the capture does not
 * hold (its axis EMPTY, ABSENT or a gap, or the row out of scope) leaves the field `null` and the key
 * component empty — which key health then measures, as it does for an unresolved path.
 */
export function resolveIdRefs(
  rows: CatalogRows,
  index: IdentityIndex,
  health: Record<AxisId, KeyHealth>,
  fields: FieldsFile,
): void {
  for (const [axisId, axisRows] of Object.entries(rows)) {
    const axis = axisById.get(axisId);
    const refs = Object.entries(axis?.idRefs ?? {});
    if (!axis || !refs.length) continue;
    for (const row of axisRows) {
      for (const [field, target] of refs) {
        const id = row[field];
        const hit = typeof id === "string" ? index[id] : undefined;
        row[refField(field, target)] = hit && hit.axis === target ? hit.key : null;
      }
      row.key = keyOf(axis, row as unknown as Record<string, unknown>);
      const id = row["Id"];
      if (typeof id === "string" && index[id]) index[id] = { ...index[id]!, key: row.key };
    }
    const previous = health[axisId];
    const measured = keyHealthOf(axis, axisRows as unknown as Record<string, unknown>[]);
    if (previous?.unresolvedPaths) measured.unresolvedPaths = previous.unresolvedPaths;
    if (previous?.expectedAbsentPaths) measured.expectedAbsentPaths = previous.expectedAbsentPaths;
    const numbered = new Set(fields.objects[axis.object]?.autoNumber ?? []);
    const autoKeys = axis.keyFields.filter((k) => numbered.has(k));
    if (autoKeys.length && axisRows.length) measured.autoNumberKeys = autoKeys;
    health[axisId] = measured;
  }
}

/**
 * keyHealth findings worth a human's attention before a baseline is frozen. Freezing a key that
 * rests on Id fallbacks bakes in an identity that will not survive a data re-seed, and a
 * colliding key silently merges two rows into one.
 */
export function keyHealthWarnings(identity: IdentityFile): string[] {
  const out: string[] = [];
  for (const [axis, h] of Object.entries(identity.health)) {
    if (h.fallbacks > 0) {
      out.push(`${axis}: ${h.fallbacks}/${h.rows} rows have no natural key and fell back to Id`);
    }
    if (h.collisions > 0) {
      out.push(
        `${axis}: ${h.collisions} key(s) carried by more than one row — e.g. ${h.collidingKeys
          .slice(0, 3)
          .join(", ")}`,
      );
    }
    if (h.unresolvedPaths?.length) {
      out.push(`${axis}: ${h.unresolvedPaths.length} key path(s) this org does not confirm`);
    }
    if (h.autoNumberKeys?.length) {
      out.push(
        `${axis}: the key rests on ${h.autoNumberKeys.join(", ")}, which the org auto-numbers — ` +
          `a re-seed or another org renumbers every row`,
      );
    }
  }
  return out;
}
