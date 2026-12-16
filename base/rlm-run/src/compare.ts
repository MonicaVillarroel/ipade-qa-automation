// ══════════════════════════════════════════════════════════
// ── runCompare — a capture against a frozen baseline OR another org ──
// ══════════════════════════════════════════════════════════
//
// Files only. No org, no lock, no API budget: BOTH sides are artifacts, so a verdict is
// reproducible anywhere from the same two files. That is not a convenience — it is what lets a
// disputed finding be re-checked later without asking the org whether it still disagrees.
//
// Two things can play the left-hand side, and the comparator does not care which:
//
//   a frozen baseline   an etalon. A critical difference means this org REGRESSED.
//   another org         a peer. A critical difference means the two DIFFER, and which one is
//                       wrong is a question this tool has not answered.
//
// Both collapse onto one `ReferenceSide`, so there is exactly ONE comparison orchestrator. A
// second one would start identical and then only one of them would get the next fix — the same
// argument that put the flow procedure in one place.
//
// It reports DRIFT before findings. A baseline collected under a different scope, or a capture
// with an unread axis, does not produce wrong findings — it produces findings that answer a
// different question than the reader thinks. `MISSING` on an axis that failed to read is the
// failed read; `MISSING` on an axis narrowed out of scope is the narrowing. Both look exactly
// like a deleted row, and only the collection metadata can tell them apart — which is why it
// travels with the baseline, and why a peer org's capture carries the same metadata.

import type {
  AxisId,
  AxisState,
  CatalogBaseline,
  Coverage,
  EngagementPorts,
  FieldMap,
  Finding,
  KeyHealth,
  Log,
  Row,
  ScopeResult,
  SeverityPolicy,
  WaiverSet,
} from "@rlm/contracts";
import {
  applySeverity,
  applyWaivers,
  compareCatalog,
  computeVerdict,
  type ComparisonMode,
  EPSILON,
  type VerdictResult,
} from "@rlm/baseline";
import type { LoadedCapture } from "@rlm/discovery";
import { axisById } from "@rlm/platform";

/** What the current capture is compared against. Discriminated, because the WORDING differs. */
export type ComparisonReference =
  | { kind: "baseline"; baseline: CatalogBaseline }
  | {
      kind: "org";
      /** The reference org's key, e.g. the value of `OrgProfile.org`. */
      org: string;
      capture: LoadedCapture;
      /** Human label for the report; falls back to `org`. */
      label?: string;
      /**
       * `OrgProfile.isReference` for that org — CONSULTED, not decorative. An org nobody
       * designated as the etalon can still be compared against, but the report has to say that
       * nothing here establishes which side is right.
       */
      isReference?: boolean;
      /** Money tolerance to compare with. Neither side is frozen, so it has no other source. */
      epsilon?: number;
    };

/**
 * The left-hand side, normalized. Everything the comparator, the drift check and the report need,
 * with no trace of where it came from except `kind` and the words in `label`.
 */
export interface ReferenceSide {
  kind: ComparisonMode;
  /** Reads inside a sentence: `baseline "raw-catalog"`, `reference org test-org-1`. */
  label: string;
  rows: Record<AxisId, Row[]>;
  states: Record<AxisId, AxisState>;
  fieldMap: FieldMap;
  scope: ScopeResult;
  release: string;
  /** `YYYY-MM-DD` this side was fixed — frozen for a baseline, captured for an org. */
  asOf: string;
  epsilon: number;
  /** Where the tolerance came from. The spec requires the number to be visible; a number whose
   *  ORIGIN is invisible is the same trap one level up — "± 0.01" reads as authoritative either way. */
  epsilonSource: string;
  /**
   * Where this side came from, and what kind of thing that was.
   *
   * Both cases here ARE captures — a catalog baseline records the capture it was frozen from, and a
   * peer org side IS one. It is stated rather than assumed because the renderer now serves a third
   * caller whose provenance is a RUN, and a hardcoded "From capture" row above a run id is the kind
   * of false label this project treats as a defect.
   */
  provenance: { from: "capture" | "run"; id: string };
  /** A baseline is frozen BY someone; a capture is not. */
  frozenBy?: string;
  /** Axes this side did not read completely — its own gaps plus a truncated product scope. */
  gaps: Record<AxisId, string>;
  /**
   * Whether this side's keys actually HELD. A live capture measures it; a frozen baseline does not
   * carry it, because the measurement belongs to the capture it was promoted from.
   */
  keyHealth?: Record<AxisId, KeyHealth>;
}

/** The reference side without its rows — the part a report and a `report.json` carry. */
export type ComparisonSummary = Omit<
  ReferenceSide,
  "rows" | "states" | "fieldMap" | "scope" | "keyHealth" | "gaps"
> & {
  scopeStrategy: string;
  productCount: number;
};

export interface CompareRunInput {
  reference: ComparisonReference;
  capture: LoadedCapture;
  /** The org the CURRENT side came from. Supplied so a self-comparison can be named as one. */
  org?: string;
  severityPolicy?: SeverityPolicy;
  waivers?: WaiverSet;
  log?: Log;
  /**
   * `YYYY-MM-DD` this comparison runs on. Injected, because the time rule needs today and pure
   * logic never reads the clock — and because a test of "a window lapsed" must be able to say when.
   */
  runDate?: string;
}

export interface CompareRunResult {
  verdict: VerdictResult;
  findings: Finding[];
  /**
   * Which axes were compared and which could not be, with the reason. The spec requires a report
   * to state this: one that silently compares 40 of 45 axes reads exactly like one that compared
   * all 45.
   */
  coverage: Coverage;
  /**
   * Collection differences between the two sides. NOT findings: a drift note says the two sides
   * answer different questions, which is a different problem from the catalog having changed.
   */
  drift: string[];
  /** Axes the capture could not read → why. `MISSING` on these is the read, not the org. */
  gaps: Record<string, string>;
  /** What this run compared against, in the words the report must use. */
  reference: ComparisonSummary;
}

// ── Comparison policy — assembled in ONE place, from the engagement's ports ──
//
// `EngagementPorts` has carried `severity` and `waivers` since the ports were declared, and `runCompare`
// has accepted both — while the CLI called it with neither. So an engagement could write a waiver, wire
// it into `ports`, and get a verdict computed by base defaults with nothing on screen to say so. That is
// the port-that-nothing-consumes failure `scripts/lib/engagement.ts` records twice already.
//
// Every door that compares — catalog or priced, CLI or browser — builds its policy through this, so a
// policy honoured by one door and ignored by another cannot happen by forgetting. And it returns what it
// chose IN WORDS: "compared under the engagement's policy" and "compared under base defaults" must
// never print the same thing, or the defaults are silent again one level up.

/** The policy half of a comparison input, shaped for `runCompare` and `runPricedCompare`. */
export interface CompareOptions {
  severityPolicy?: SeverityPolicy;
  waivers?: WaiverSet;
}

/** Where each policy in force came from — the PROVEN-or-INERT statement a door prints. */
export interface ComparePolicySource {
  severity: "engagement" | "base default";
  /** `undefined` when the engagement declares no WaiverSet; a number (possibly 0) when it does. */
  engagementWaivers: number | undefined;
  /** One line for a person: which policy came from the engagement and which is the base default. */
  line: string;
}

/**
 * The engagement's comparison policies, and a statement of which ones are in force.
 *
 * Absent keys rather than `undefined` values, because `runCompare` distinguishes them under
 * `exactOptionalPropertyTypes` — the same convention as `discoveryPolicies`.
 */
export function compareOptionsFrom(ports?: EngagementPorts): {
  options: CompareOptions;
  source: ComparePolicySource;
} {
  const severity = ports?.severity ? "engagement" : "base default";
  const engagementWaivers = ports?.waivers ? ports.waivers.waivers.length : undefined;
  // A declared-but-empty WaiverSet is said as such: "the engagement waives nothing" is a statement
  // about the engagement, "no WaiverSet" is a statement that nobody decided.
  const waiverWords =
    engagementWaivers === undefined
      ? "none — no engagement WaiverSet, base defaults"
      : `${engagementWaivers} from the engagement's WaiverSet`;
  const severityWords =
    severity === "engagement" ? "the engagement's SeverityPolicy" : "base default — no engagement SeverityPolicy";
  return {
    options: {
      ...(ports?.severity ? { severityPolicy: ports.severity } : {}),
      ...(ports?.waivers ? { waivers: ports.waivers } : {}),
    },
    source: {
      severity,
      engagementWaivers,
      line: `policy    severity: ${severityWords} · waivers: ${waiverWords}`,
    },
  };
}

/** A frozen baseline as a reference side. */
export function referenceFromBaseline(baseline: CatalogBaseline): ReferenceSide {
  return {
    kind: "baseline",
    label: `baseline "${baseline.label}"`,
    rows: baseline.rows,
    states: baseline.axes,
    fieldMap: baseline.fieldMap,
    scope: baseline.scope,
    release: baseline.release,
    asOf: baseline.frozenAt.slice(0, 10),
    // The baseline's OWN epsilon, not the tool's current default: comparing against a different
    // tolerance than the freeze used is comparing to a different definition of "unchanged", and
    // the number is in the file precisely so that cannot happen silently.
    epsilon: baseline.epsilon,
    epsilonSource: "the baseline",
    provenance: { from: "capture", id: baseline.fromCapture },
    frozenBy: baseline.frozenBy,
    gaps: withScopeGaps(baseline.gaps, baseline.scope, baseline.rows),
  };
}

/**
 * A side's gaps, plus one per axis when its PRODUCT SCOPE was cut short. A truncated scope read some
 * products and not the rest, so every axis filtered by product is partial — and the products past the
 * cut read as MISSING (or NEW, on the other side) without this. Measured: a scope truncated to one of
 * two products reported the second CRITICAL MISSING and the verdict REGRESSION. The registry does not
 * say which axes are product-filtered, so every axis with rows is marked: absence goes unjudged on an
 * axis that was in fact complete — the under-claiming direction, never a false finding.
 */
export function withScopeGaps(
  gaps: Record<AxisId, string> | undefined,
  scope: ScopeResult,
  rows: Record<AxisId, Row[]>,
): Record<AxisId, string> {
  const out: Record<AxisId, string> = { ...(gaps ?? {}) };
  if (!scope.truncated) return out;
  for (const axis of Object.keys(rows)) {
    out[axis] ??= `the product scope was truncated at ${scope.productCount} product(s) — absence is not judged`;
  }
  return out;
}

/**
 * Another org's capture as a reference side. Note what it brings that a baseline cannot: real
 * per-axis STATES. A baseline records the states of its freeze; a live peer capture records
 * whether that org can see the axis today, which is what makes `NOT_COMPARABLE` honest across orgs.
 */
export function referenceFromOrgCapture(input: {
  org: string;
  capture: LoadedCapture;
  label?: string;
  epsilon?: number;
}): ReferenceSide {
  const { org, capture } = input;
  return {
    kind: "reference",
    label: `reference org ${input.label ?? org}`,
    rows: capture.catalog,
    states: capture.states,
    fieldMap: capture.fields.objects,
    scope: capture.scope,
    release: capture.meta.release,
    asOf: capture.meta.capturedAt.slice(0, 10),
    epsilon: input.epsilon ?? EPSILON,
    epsilonSource: input.epsilon
      ? "given for this run"
      : "the tool default — neither side is a frozen baseline",
    provenance: { from: "capture", id: capture.captureId },
    keyHealth: capture.identity.health,
    gaps: withScopeGaps(capture.gaps, capture.scope, capture.catalog),
  };
}

/**
 * What the keys could not do, on one side, in the words a report reader needs.
 *
 * The hole this closes: when two rows carry one key, the comparator keeps the FIRST and the rest
 * are never compared. `keyHealth` measures that at capture time and prints it in the discovery log —
 * and nothing carried it into the comparison, so a report could compare 10 of 12 categories and
 * read exactly like one that compared 12. That is the same defect as a silent unread axis, which
 * this project already refuses in three other places.
 *
 * A fallback is worse cross-org than on one org: a row whose whole natural key was empty falls back
 * to its record Id, and a record Id cannot match anything in another org by construction.
 */
export function keyHealthNotes(
  sideLabel: string,
  health: Record<AxisId, KeyHealth> | undefined,
): string[] {
  if (!health) return [];
  const notes: string[] = [];
  for (const [axis, h] of Object.entries(health).sort(([a], [b]) => a.localeCompare(b))) {
    if (h.collisions > 0) {
      const sample = h.collidingKeys.slice(0, 3).map((k) => `"${k}"`).join(", ");
      notes.push(
        `${sideLabel} · ${axis}: ${h.collisions} key(s) carried by more than one row of ${h.rows} — ` +
          `only the first row of each was compared${sample ? ` (e.g. ${sample})` : ""}`,
      );
    }
    if (h.fallbacks > 0) {
      notes.push(
        `${sideLabel} · ${axis}: ${h.fallbacks} row(s) had an empty natural key and fell back to a ` +
          `record Id — those cannot match a row in another org`,
      );
    }
    if (h.autoNumberKeys?.length) {
      notes.push(
        `${sideLabel} · ${axis}: the key rests on ${h.autoNumberKeys.join(", ")}, which the org auto-numbers — ` +
          `rows match only while nobody re-seeds or renumbers them`,
      );
    }
    if (h.unresolvedPaths?.length) {
      notes.push(
        `${sideLabel} · ${axis}: ${h.unresolvedPaths.length} key path(s) were not confirmed on this ` +
          `org, so that part of the key rendered empty — ${h.unresolvedPaths.slice(0, 3).join(", ")}`,
      );
    }
  }
  return notes;
}

function toReferenceSide(reference: ComparisonReference): ReferenceSide {
  return reference.kind === "baseline"
    ? referenceFromBaseline(reference.baseline)
    : referenceFromOrgCapture({
        org: reference.org,
        capture: reference.capture,
        ...(reference.label !== undefined ? { label: reference.label } : {}),
        ...(reference.epsilon !== undefined ? { epsilon: reference.epsilon } : {}),
      });
}

/**
 * What the reference side does and does not establish. Not collection drift and not a finding —
 * a claim about AUTHORITY, and it belongs at the top of a report because it frames every row
 * underneath it.
 *
 * The failure it prevents: someone points the tool at a convenient sandbox, reads 400 differences,
 * and files them as defects in the org under test. Both halves of that are wrong — the differences
 * are real and the direction is invented.
 */
export function referenceAuthorityNotes(
  reference: ComparisonReference,
  currentOrg?: string,
): string[] {
  if (reference.kind !== "org") return [];
  const notes: string[] = [];

  if (currentOrg && currentOrg === reference.org) {
    notes.push(
      `both sides are org ${reference.org} — this is a self-comparison, so any finding is a bug ` +
        `in this tool rather than a difference between orgs. That makes it the cheapest self-test.`,
    );
    return notes;
  }
  if (!reference.isReference) {
    notes.push(
      `org ${reference.org} is not declared isReference — a difference below means the two orgs ` +
        `DISAGREE, and nothing here says which one is right`,
    );
  }
  return notes;
}

/**
 * Differences in HOW the two sides were collected. Reported separately and first, because a
 * reader who takes coverage findings for content findings draws the opposite conclusion from the
 * right data.
 */
export function collectionDrift(reference: ReferenceSide, capture: LoadedCapture): string[] {
  const drift: string[] = [];
  const them = reference.label;

  if (reference.scope.strategy !== capture.scope.strategy) {
    drift.push(
      `scope strategy: ${them} "${reference.scope.strategy}" vs this capture ` +
        `"${capture.scope.strategy}" — findings mix content and coverage`,
    );
  }
  if (reference.scope.productCount !== capture.scope.productCount) {
    drift.push(
      `scope size: ${reference.scope.productCount} → ${capture.scope.productCount} products`,
    );
  }
  if (reference.scope.coversAllProducts !== capture.scope.coversAllProducts) {
    drift.push(
      `one side covers every product and the other does not ` +
        `(${them} ${reference.scope.coversAllProducts}, this capture ${capture.scope.coversAllProducts})`,
    );
  }
  if (reference.release !== capture.meta.release) {
    // A platform upgrade can add fields and change defaults; worth stating, never a finding.
    drift.push(`api release: ${them} ${reference.release} → this capture ${capture.meta.release}`);
  }

  // A field captured on one side and not the other cannot produce an honest FIELD_MOVED: the
  // comparator would read "absent" as "changed to null".
  for (const [object, fields] of Object.entries(reference.fieldMap)) {
    const now = capture.fields.objects[object];
    if (!now) {
      drift.push(`object "${object}" was captured for ${them} and is not in this capture`);
      continue;
    }
    const before = new Set([...fields.std, ...fields.custom]);
    const after = new Set([...now.std, ...now.custom]);
    const dropped = [...before].filter((f) => !after.has(f));
    const added = [...after].filter((f) => !before.has(f));
    if (dropped.length) drift.push(`${object}: ${dropped.length} field(s) no longer captured — ${dropped.slice(0, 5).join(", ")}`);
    if (added.length) drift.push(`${object}: ${added.length} new field(s) captured — ${added.slice(0, 5).join(", ")}`);
  }

  return drift;
}

/** Compare, apply policy, and return the verdict with its context. Pure over the two inputs. */
export function runCompare(input: CompareRunInput): CompareRunResult {
  const { capture } = input;
  const reference = toReferenceSide(input.reference);
  const runDate = input.runDate ?? capture.meta.capturedAt.slice(0, 10);

  const { findings: raw, coverage } = compareCatalog(
    reference.rows,
    capture.catalog,
    reference.states,
    capture.states,
    (axis) => {
      // Axis metadata comes from the platform registry — `rlm-baseline` may import nothing but
      // contracts, so the orchestrator supplies it. That seam is why the comparator stays one
      // generic function instead of learning about axes.
      const def = axisById.get(axis);
      // Auto-number fields are record addresses too — minted per row, re-minted by a reload. Read from
      // BOTH sides' field maps, because a capture taken before this was recorded carries none.
      const numbered = def
        ? [
            ...(capture.fields.objects[def.object]?.autoNumber ?? []),
            ...(reference.fieldMap[def.object]?.autoNumber ?? []),
          ]
        : [];
      const address = [...new Set([...(def?.addressFields ?? []), ...numbered])];
      // What each side MEASURED for this object. Only when both field maps exist: an old artifact without
      // one compares every field, as it always did, rather than declaring the whole schema one-sided.
      const refMap = def ? reference.fieldMap[def.object] : undefined;
      const curMap = def ? capture.fields.objects[def.object] : undefined;
      const measured =
        refMap && curMap
          ? {
              measuredFields: {
                reference: new Set([...refMap.std, ...refMap.custom]),
                current: new Set([...curMap.std, ...curMap.custom]),
              },
            }
          : {};
      // The engagement's `volatile` classification, from BOTH sides: a field either side called volatile
      // moves on its own, and comparing it would report noise as a change.
      // Plus the axis's mirrors: fields the platform copies from a record compared on its own axis.
      const volatileHere = def
        ? [
            ...(capture.fields.objects[def.object]?.volatile ?? []),
            ...(reference.fieldMap[def.object]?.volatile ?? []),
            ...(def.mirrorFields ?? []),
            ...(def.volatileFields ?? []),
          ]
        : [];
      return {
        ...measured,
        ...(volatileHere.length ? { volatileFields: new Set(volatileHere) } : {}),
        axis,
        epsilon: reference.epsilon,
        baselineDate: reference.asOf,
        runDate,
        ...(def?.moneyFields ? { moneyFields: def.moneyFields } : {}),
        ...(address.length ? { addressFields: address } : {}),
        ...(def?.effectiveWindow ? { effectiveWindow: def.effectiveWindow } : {}),
      };
    },
    // The coverage reasons are written down there and read verbatim in the report, so the noun and
    // the advice have to travel with the side. Measured on the first real cross-org run: without
    // this, four skipped axes reported "baseline ABSENT" for a comparison with no baseline in it.
    { referenceLabel: reference.label, mode: reference.kind },
    // What each side FAILED to read, including a truncated product scope. A baseline carries the gaps a
    // forced freeze accepted; one frozen before that was recorded is still caught, structurally, by
    // `measuredAvailability` when an axis has no rows at all.
    {
      current: withScopeGaps(capture.gaps, capture.scope, capture.catalog),
      reference: reference.gaps,
    },
  );

  const findings = applyWaivers(
    applySeverity(raw, input.severityPolicy, (axis) => {
      const def = axisById.get(axis);
      return def?.dimension ? { dimension: def.dimension } : {};
    }),
    input.waivers ?? { waivers: [] },
  );
  const verdict = computeVerdict(findings, reference.kind, coverage);
  // Authority first: it says what a difference MEANS, which changes how every line below reads.
  // Then what the keys could not do, then how the two sides were collected.
  const drift = [
    ...referenceAuthorityNotes(input.reference, input.org),
    ...keyHealthNotes("this capture", capture.identity.health),
    ...keyHealthNotes(reference.label, reference.keyHealth),
    ...collectionDrift(reference, capture),
  ];

  if (drift.length) {
    input.log?.warn(`collection drift between ${reference.label} and this capture`, {
      count: drift.length,
    });
  }

  const {
    rows: _rows,
    states: _states,
    fieldMap: _fieldMap,
    keyHealth: _keyHealth,
    gaps: _gaps,
    scope,
    ...summary
  } = reference;
  return {
    verdict,
    findings,
    coverage,
    drift,
    gaps: capture.gaps,
    reference: { ...summary, scopeStrategy: scope.strategy, productCount: scope.productCount },
  };
}
