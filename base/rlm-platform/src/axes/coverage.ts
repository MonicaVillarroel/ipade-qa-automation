// ══════════════════════════════════════════════════════════
// ── Coverage per SURFACE — what a screen may honestly claim ──
// ══════════════════════════════════════════════════════════
//
// ── The defect this exists to prevent ──
//
// An Attributes screen rendered `"No product attributes discovered in this org."` That sentence can
// be true of ONE axis (`productAttributes`, EMPTY) and false about the org at the same time, because
// the attribute library — definitions, picklists, values, categories — lives on other axes entirely
// and can be full while nothing is attached to a product yet. Four distinct facts collapse into one
// sentence, and the reader concludes the org is bare:
//
//   LIVE     rows are there
//   EMPTY    we asked, and there are none
//   ABSENT   the object does not exist on this org
//   UNKNOWN  we were blocked from asking, or never asked
//
// The rest of this platform already refuses that collapse: `NOT_COMPARABLE` rather than a count of
// meaningless findings, a coverage line beside every verdict, `NEW` is not `PASS`. A screen was the
// one place it was still happening, so a screen gets the same treatment — it states which axes it
// covers and what each one answered.
//
// ── Pure, and it takes exactly what a capture already has ──
//
// No I/O and no reader: tier 1 owns platform knowledge, not files. The inputs are what `readCapture`
// returns and what the catalog route already serves — so this can be called by the server, by a CLI,
// or by a test with a literal, and none of them needs a different shape.
//
// ── Why `rows` is `number | null` and not `0` ──
//
// `0` means "asked, and there are none". `null` means "this axis has no rows entry in the capture at
// all", which is what an ABSENT object looks like: the query was never runnable. Writing `0` for both
// would let a screen say "0 rows" about an object that cannot be queried on this org — the same
// false precision that once made a soft-deleted record read as "gone".

import type { AxisId, AxisState, KeyHealth } from "@rlm/contracts";
import { AXES, type AxisDef, type Surface } from "./registry";

/** The seven surfaces, in the order a screen should offer them. Derived from the registry. */
export const SURFACES: readonly Surface[] = [
  "catalog",
  "products",
  "attributes",
  "structure",
  "pricing",
  "rules",
  "usage",
  "promotions",
  "context",
  "fulfillment",
  "settings",
];

export interface AxisCoverage {
  axis: AxisId;
  /** The sObject, so a reader can check the org themselves. */
  object: string;
  state: AxisState;
  /** Row count from the capture; `null` when the capture holds no rows entry for this axis. */
  rows: number | null;
  /** Rows whose canonical key fell back to an Id — identity weaker than designed. */
  keyFallbacks?: number;
  /** Rows sharing a key: those rows are silently dropped from any comparison. */
  keyCollisions?: number;
  /** The key is an honest proposal no row has ever exercised. */
  keyUnproven?: boolean;
  /** Why this axis produced nothing, when the capture recorded a reason. */
  gap?: string;
}

export interface SurfaceCoverage {
  surface: Surface;
  axes: readonly AxisCoverage[];
  /** Counts BY STATE — never a single "covered" number, which is what hid the four facts. */
  live: number;
  empty: number;
  absent: number;
  unknown: number;
  /** Sum of `rows` across the surface's axes; `null` entries contribute nothing. */
  rows: number;
  /** Axes whose keys fell back or collided — a screen showing them is showing weakened identity. */
  keyProblems: number;
}

export interface CoverageInput {
  states: Readonly<Record<string, AxisState>>;
  rowCounts: Readonly<Record<string, number>>;
  keyHealth?: Readonly<Record<string, KeyHealth>>;
  gaps?: Readonly<Record<string, string>>;
}

/**
 * One `AxisCoverage` per axis of one surface, plus the by-state counts that surface may claim.
 *
 * An axis the capture says nothing about is reported as `UNKNOWN` rather than omitted: a screen that
 * silently drops the axes it could not measure is a screen claiming complete coverage of whatever is
 * left, which is the same lie in a smaller font.
 */
export function coverageOf(surface: Surface, input: CoverageInput): SurfaceCoverage {
  const axes = AXES.filter((a) => a.surface === surface).map((a) => axisCoverage(a, input));
  const by = (s: AxisState): number => axes.filter((a) => a.state === s).length;
  return {
    surface,
    axes,
    live: by("LIVE"),
    empty: by("EMPTY"),
    absent: by("ABSENT"),
    unknown: by("UNKNOWN"),
    rows: axes.reduce((sum, a) => sum + (a.rows ?? 0), 0),
    keyProblems: axes.filter((a) => (a.keyFallbacks ?? 0) > 0 || (a.keyCollisions ?? 0) > 0).length,
  };
}

/** Every surface, in `SURFACES` order. The seven screens' coverage in one pass over the capture. */
export function coverageBySurface(input: CoverageInput): readonly SurfaceCoverage[] {
  return SURFACES.map((s) => coverageOf(s, input));
}

/**
 * The columns a screen shows for one axis — DERIVED, never a list typed into a renderer.
 *
 * A captured row carries every field the field policy classified, which for a product object is
 * dozens. Dumping them makes a table nobody reads; picking favourites in the renderer makes a fact
 * about one org into code (hard rule #2). So the registry decides, and it already knows: the key IS
 * the business identity, `naturalFields` are the lookups whose target matters, `moneyFields` are what
 * a money tolerance is applied to, and `effectiveWindow` is what decides whether a row is in force.
 * Anything outside that is noise on a screen and is a click away in the org.
 *
 * Order is meaningful: identity first, then meaning, then money, then the window.
 */
export function displayColumnsOf(axis: AxisDef): readonly string[] {
  return [
    ...new Set([
      ...axis.keyFields,
      ...(axis.naturalFields ?? []),
      ...(axis.moneyFields ?? []),
      ...(axis.effectiveWindow ? [axis.effectiveWindow.from, axis.effectiveWindow.to] : []),
    ]),
  ];
}

function axisCoverage(axis: AxisDef, input: CoverageInput): AxisCoverage {
  const health = input.keyHealth?.[axis.id];
  const rows = Object.prototype.hasOwnProperty.call(input.rowCounts, axis.id)
    ? input.rowCounts[axis.id]!
    : null;
  return {
    axis: axis.id,
    object: axis.object,
    // An axis the probe never reported is UNKNOWN — "we did not ask" is a state, not an absence.
    state: input.states[axis.id] ?? "UNKNOWN",
    rows,
    ...(health && health.fallbacks > 0 ? { keyFallbacks: health.fallbacks } : {}),
    ...(health && health.collisions > 0 ? { keyCollisions: health.collisions } : {}),
    ...(axis.keyUnproven ? { keyUnproven: true } : {}),
    ...(input.gaps?.[axis.id] ? { gap: input.gaps[axis.id]! } : {}),
  };
}
