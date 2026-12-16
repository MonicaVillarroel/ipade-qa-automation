// ══════════════════════════════════════════════════════════
// ── The ONE generic comparator — UNION of baseline ∪ current ──
// ══════════════════════════════════════════════════════════
//
// Every axis flows through this same function (spec §8). Any proposal that adds a
// typed per-axis diff is reintroducing the duplication this project exists to remove.
//
//   in both          → field-by-field compare
//   only in baseline → MISSING   (it was there, it is gone)
//   only in current  → NEW       (no etalon — NEW is not PASS)
//
// Pure logic over Row[]: no org, no clock, no I/O. Axis metadata (money fields) is
// PASSED IN by the orchestrator — rlm-baseline may import nothing but contracts, so
// it never asks the platform registry itself.
//
// Output is deterministically ordered (by key, then field) and independent of input
// row order — the order-independence gate in compare.test.ts locks this (HARVEST #47).

import type { AxisId, AxisRowCounts, AxisState, Coverage, Finding, Row, SkippedKind } from "@rlm/contracts";
import {
  DEFAULT_VOLATILE_FIELDS,
  EPSILON,
  isAddressField,
  moneyEqual,
  stableStringify,
} from "./normalize";

/**
 * The field name used for a purely date-driven change — a row whose effective window lapsed while
 * its stored values stayed identical. Named rather than inferred so severity can rank it
 * deterministically instead of pattern-matching a message.
 */
export const EFFECTIVE_WINDOW_FIELD = "effectiveWindow";

/**
 * What the CURRENT side is being compared against, which decides what a critical difference may be
 * CALLED and how every coverage reason is worded.
 *
 * `"baseline"` — a frozen etalon: it used to be right, so a critical difference is a REGRESSION.
 * `"reference"` — another org: a peer, so a critical difference is that the two DIFFER, and the tool
 * has not established which one is wrong. See `Verdict` in contracts for the full argument.
 *
 * It lives here rather than beside `computeVerdict` because the comparator needs it first: the
 * wording starts at the coverage reasons, one level below the verdict.
 */
export type ComparisonMode = "baseline" | "reference";

/**
 * A finding before SeverityPolicy has spoken. `row` rides along for the policy's benefit and is
 * dropped by `applySeverity`: ranking an attribute change needs `IsPriceImpacting`, which is a
 * VALUE on the row, but a report does not need a copy of every changed row inside every finding.
 */
export type RawFinding = Omit<Finding, "severity"> & { row?: Row };

export interface AxisCompareConfig {
  axis: AxisId;
  /** Fields compared with the money tolerance — from the platform axis registry. */
  moneyFields?: readonly string[];
  /** Extends the base volatile set (FieldPolicy adapter output goes here). */
  volatileFields?: ReadonlySet<string>;
  /**
   * Fields that are record ADDRESSES under a name `isAddressField` cannot recognise — from the
   * axis registry, which is where a schema fact belongs. Excluded exactly as `*Id` is: kept in the
   * capture for drill-through, never compared.
   */
  addressFields?: readonly string[];
  epsilon?: number;
  /**
   * Field names of the row's effective-date window, from the platform axis registry. When present,
   * the comparator applies the spec's TIME RULE: a row whose window lapsed between the freeze and
   * the run changed without anyone editing anything.
   */
  effectiveWindow?: { readonly from: string; readonly to: string };
  /** `YYYY-MM-DD` the baseline was frozen on — one half of the time rule. Injected, never read. */
  baselineDate?: string;
  /** `YYYY-MM-DD` this comparison is running on — the other half. */
  runDate?: string;
  /**
   * Which side's read of this axis was cut short (`measuredAvailability`). A key absent from a partial
   * side is not judged: absent from a partial CURRENT read it is not MISSING, absent from a partial
   * REFERENCE it is not NEW — the cap removed it, not the org.
   */
  partial?: { readonly reference?: boolean; readonly current?: boolean };
  /**
   * The fields each side MEASURED (its field map's std + custom for this axis's object). When both are
   * given, a field in only one of them is not value-compared — it gets one `FIELD_COVERAGE` finding for
   * the axis instead. A field in neither (a relationship dot-path, a natural field) compares as before.
   * Absent when either side has no field map (old artifacts): every field compares, as it always did.
   */
  measuredFields?: { readonly reference: ReadonlySet<string>; readonly current: ReadonlySet<string> };
}

/**
 * Was a row in force on a given date? An open end (`null`) means "still in force"; an open start
 * means "always was". Dates are compared as `YYYY-MM-DD` strings, which sorts correctly and avoids
 * dragging a timezone into a question that does not have one.
 */
export function effectiveOn(from: unknown, to: unknown, onDate: string): boolean {
  const f = typeof from === "string" && from ? from.slice(0, 10) : null;
  const t = typeof to === "string" && to ? to.slice(0, 10) : null;
  if (f && onDate < f) return false;
  if (t && onDate > t) return false;
  return true;
}

/**
 * Rows keyed by canonical key, and the keys that occur more than once. A duplicate used to collapse to
 * the FIRST occurrence under a comment promising a fingerprint check that nothing read — so the verdict
 * depended on SOQL row order. An ambiguous key is now reported and not value-compared.
 */
function byKey(rows: Row[]): { map: Map<string, Row>; ambiguous: Map<string, number> } {
  const map = new Map<string, Row>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
    if (!map.has(row.key)) map.set(row.key, row);
  }
  const ambiguous = new Map([...counts].filter(([, n]) => n > 1));
  return { map, ambiguous };
}

/**
 * How the two sides of one axis met, counted by canonical key — by the SAME rules `compareAxis` judges with, so
 * the numbers a report prints are the rows the comparison actually looked at. A key on one side only is not
 * counted as added/removed when that side's opposite was read partially (the cap removed it, not the org), and
 * an ambiguous key is counted apart, because its rows were never compared.
 */
export function axisRowCounts(
  baseline: Row[],
  current: Row[],
  partial?: { readonly reference?: boolean; readonly current?: boolean },
): AxisRowCounts {
  const b = byKey(baseline);
  const c = byKey(current);
  const counts: AxisRowCounts = { reference: baseline.length, current: current.length, matched: 0, added: 0, removed: 0, ambiguous: 0 };
  for (const key of new Set([...b.map.keys(), ...c.map.keys()])) {
    if (b.ambiguous.has(key) || c.ambiguous.has(key)) counts.ambiguous++;
    else if (b.map.has(key) && c.map.has(key)) counts.matched++;
    else if (b.map.has(key)) { if (!partial?.current) counts.removed++; }
    else if (!partial?.reference) counts.added++;
  }
  return counts;
}

export function compareAxis(baseline: Row[], current: Row[], cfg: AxisCompareConfig): RawFinding[] {
  const money = new Set(cfg.moneyFields ?? []);
  const epsilon = cfg.epsilon ?? EPSILON;
  const volatile = cfg.volatileFields
    ? new Set([...DEFAULT_VOLATILE_FIELDS, ...cfg.volatileFields])
    : DEFAULT_VOLATILE_FIELDS;
  const declaredAddress = new Set(cfg.addressFields ?? []);

  const baseKeyed = byKey(baseline);
  const currKeyed = byKey(current);
  const base = baseKeyed.map;
  const curr = currKeyed.map;
  const keys = [...new Set([...base.keys(), ...curr.keys()])].sort();

  // Fields measured on one side only: one finding per axis and field, and never a value comparison.
  const oneSided = new Set<string>();
  const findings: RawFinding[] = [];
  const mf = cfg.measuredFields;
  if (mf) {
    for (const [field, side] of [
      ...[...mf.reference].filter((f) => !mf.current.has(f)).map((f) => [f, "the reference"] as const),
      ...[...mf.current].filter((f) => !mf.reference.has(f)).map((f) => [f, "this capture"] as const),
    ].sort(([a], [b]) => a.localeCompare(b))) {
      if (volatile.has(field) || isAddressField(field) || declaredAddress.has(field)) continue;
      oneSided.add(field);
      findings.push({
        axis: cfg.axis,
        key: cfg.axis,
        status: "FIELD_COVERAGE",
        field,
        note: `measured on ${side} only — added, removed, hidden by field-level security or excluded by policy; its values were not compared`,
      });
    }
  }

  for (const key of keys) {
    const ambiguity = [baseKeyed.ambiguous.get(key) && `${baseKeyed.ambiguous.get(key)}× in the reference`, currKeyed.ambiguous.get(key) && `${currKeyed.ambiguous.get(key)}× in this capture`].filter(Boolean);
    if (ambiguity.length) {
      findings.push({
        axis: cfg.axis,
        key,
        status: "KEY_AMBIGUOUS",
        note: `the canonical key is not unique (${ambiguity.join(", ")}) — its rows were not compared, because which one to compare is a guess`,
      });
      continue;
    }
    const b = base.get(key);
    const c = curr.get(key);
    if (b && !c) {
      if (!cfg.partial?.current) findings.push({ axis: cfg.axis, key, status: "MISSING" });
      continue;
    }
    if (!b && c) {
      if (cfg.partial?.reference) continue;
      // The row rides along: an attribute definition that appears is CRITICAL when it is
      // price-impacting and INFO when it is not, and only the row knows which.
      findings.push({ axis: cfg.axis, key, status: "NEW", row: c! });
      continue;
    }
    // ── The TIME RULE, before any field diff ──
    //
    // A row can stop being in force with nobody editing it: its effective window simply lapsed.
    // The stored values are then IDENTICAL and the only thing that changed is today's date. The
    // spec is explicit that reporting this as a defect trains people to ignore the real ones, so
    // it is INFO with the dates — and it is reported even though no field moved, because silence
    // would hide a row that has stopped applying.
    const win = cfg.effectiveWindow;
    if (win && cfg.baselineDate && cfg.runDate) {
      const wasInForce = effectiveOn(b![win.from], b![win.to], cfg.baselineDate);
      const nowInForce = effectiveOn(c![win.from], c![win.to], cfg.runDate);
      const windowUnchanged = b![win.from] === c![win.from] && b![win.to] === c![win.to];
      if (windowUnchanged && wasInForce !== nowInForce) {
        findings.push({
          axis: cfg.axis,
          key,
          status: "FIELD_MOVED",
          field: EFFECTIVE_WINDOW_FIELD,
          baseline: wasInForce ? "in force" : "not in force",
          current: nowInForce ? "in force" : "not in force",
          note:
            `changed because an effective date passed, not because anyone edited it — ` +
            `window ${String(b![win.from] ?? "open")} … ${String(b![win.to] ?? "open")}, ` +
            `frozen ${cfg.baselineDate}, run ${cfg.runDate}`,
        });
      }
    }

    // overlap — field-by-field over the union of field names.
    // Address fields are skipped by rule, not by list: a lookup Id differs in every org and
    // after every re-seed, so comparing it reports one real change as a diff on every row.
    // What the lookup MEANS is compared through the axis's `naturalFields` dot-paths.
    const fields = [...new Set([...Object.keys(b!), ...Object.keys(c!)])]
      .filter(
        (f) => f !== "key" && !volatile.has(f) && !isAddressField(f) && !declaredAddress.has(f) && !oneSided.has(f),
      )
      .sort();
    for (const field of fields) {
      const bv = b![field] ?? null;
      const cv = c![field] ?? null;
      if (money.has(field)) {
        if (!moneyEqual(bv, cv, epsilon)) {
          findings.push({ axis: cfg.axis, key, status: "PRICE_MOVED", field, baseline: bv, current: cv, row: c! });
        }
        continue;
      }
      const same =
        bv === cv ||
        (typeof bv === "object" && typeof cv === "object" && stableStringify(bv) === stableStringify(cv));
      if (!same) {
        findings.push({ axis: cfg.axis, key, status: "FIELD_MOVED", field, baseline: bv, current: cv, row: c! });
      }
    }
  }
  return findings;
}

/**
 * An axis state as the COMPARISON sees it: the probe's word, or `UNREAD` — the probe placed the axis
 * readable and its rows were never read. Not an `AxisState`, because the probe can never say it: it is
 * the probe's claim corrected by what the catalog read actually got.
 */
export type AvailabilityState = AxisState | "UNREAD";

/** An axis whose rows can be compared at all — both sides were read. */
function isReadable(state: AvailabilityState): boolean {
  return state === "LIVE" || state === "EMPTY";
}

/** One side, measured: what it can be compared on, and why not where it cannot. */
export interface MeasuredSide {
  states: Record<AxisId, AvailabilityState>;
  /** Axes the probe placed readable whose rows were not read → why. They compare as `UNREAD`. */
  unread: Record<AxisId, string>;
  /** Axes read, but cut short → why. Compared, with absence from this side left unjudged. */
  partial: Record<AxisId, string>;
}

/**
 * Was this axis MEASURED on this side? The one place that answers it.
 *
 * The probe's state says whether the org HAS the axis; it does not say whether the catalog read then
 * got its rows. A read that failed keeps the probe's LIVE, records a named gap and writes no rows — and
 * the comparator read "no rows" as `[]`, so every reference row came out MISSING, CRITICAL, with the axis
 * listed under `compared`. A read truncated at `maxRowsPerAxis` wrote some rows and the same gap, and the
 * remainder took the same path. Both decided by STRUCTURE, which old captures and baselines already have:
 *
 *   readable state, no rows entry      → UNREAD (the gap's reason, or that no rows were recorded) —
 *                                        a baseline frozen over a failed read lands here too: it
 *                                        carries the probe's state and no rows, and no gaps field
 *   readable state, rows AND a gap     → partial — compared, absence unjudged
 *   anything else                      → the probe's state, unchanged
 */
export function measuredAvailability(
  states: Record<AxisId, AxisState>,
  rows: Record<AxisId, Row[]>,
  gaps: Record<AxisId, string> = {},
): MeasuredSide {
  const out: MeasuredSide = { states: {}, unread: {}, partial: {} };
  for (const [axis, state] of Object.entries(states)) {
    if (!isReadable(state)) {
      out.states[axis] = state;
      continue;
    }
    const gap = gaps[axis];
    if (rows[axis] === undefined) {
      out.states[axis] = "UNREAD";
      out.unread[axis] = gap ?? `no rows were recorded for it although its state is ${state}`;
      continue;
    }
    if (gap !== undefined) out.partial[axis] = gap;
    out.states[axis] = state;
  }
  return out;
}

/**
 * How to TALK about the left-hand side. The reasons this function writes land verbatim in the
 * report's coverage table, so a hardcoded "baseline" there is a false statement in a cross-org run
 * — the same defect as a banner that says DIFFERS above a footer that says regression. Injected
 * rather than inferred, because this module knows nothing about where either side came from.
 */
export interface AvailabilityContext {
  /** Names the left side inside a sentence: `baseline "raw-catalog"`, `reference org test-org-1`. */
  referenceLabel?: string;
  /** Which comparison this is — it changes the ADVICE, not just the noun. */
  mode?: ComparisonMode;
  /** Why each `UNREAD` axis was not read, per side — `MeasuredSide.unread`. Read into the reason. */
  unread?: { readonly reference?: Record<AxisId, string>; readonly current?: Record<AxisId, string> };
}

/**
 * Compare the collection configuration itself, and decide per axis whether comparing its ROWS
 * means anything. Three outcomes the spec distinguishes and most tools collapse:
 *
 *   both sides unreadable   → not compared, and SAID so (coverage.skipped) — no finding, because
 *                             there is nothing to report about an axis neither side has
 *   readable on ONE side    → `NOT_COMPARABLE` (INFO): present in the baseline and gone from this
 *                             org means we cannot look, not that the catalog broke; present now and
 *                             absent from the baseline means re-capture to cover it
 *   readable on BOTH        → compared, and a LIVE→EMPTY drift is a real regression: the rows
 *                             themselves disappeared while we could still see the axis
 *
 * The middle case is the one that makes a green PASS honest. Without it an axis this org lacks
 * simply produces nothing, and a report that compared 40 of 45 axes reads exactly like one that
 * compared all 45.
 */
export function compareAxisAvailability(
  baseline: Record<AxisId, AvailabilityState>,
  current: Record<AxisId, AvailabilityState>,
  ctx: AvailabilityContext = {},
): { findings: RawFinding[]; coverage: Coverage } {
  const them = ctx.referenceLabel ?? "the baseline";
  // A peer org cannot be re-frozen, so the advice for an axis only THIS org has differs. Getting
  // this wrong is not a typo: it sends the reader to freeze a baseline that is not in the picture.
  const uncoveredAdvice =
    ctx.mode === "reference"
      ? `the reference org does not have this axis, so there is nothing here to compare against`
      : `re-capture and re-freeze to bring it under comparison`;

  const axes = [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort();
  const findings: RawFinding[] = [];
  const coverage: Coverage = { compared: [], skipped: {} };
  const skippedKind: Record<AxisId, SkippedKind> = {};

  for (const axis of axes) {
    const b = baseline[axis] ?? "ABSENT";
    const c = current[axis] ?? "ABSENT";
    const bOk = isReadable(b);
    const cOk = isReadable(c);

    if (!bOk && !cOk) {
      skippedKind[axis] = b === "UNREAD" || c === "UNREAD" ? "unread" : "absent";
      coverage.skipped[axis] =
        b === "UNREAD" || c === "UNREAD"
          ? `not read on ${b === "UNREAD" && c === "UNREAD" ? "either side" : b === "UNREAD" ? them : "this capture"} (${ctx.unread?.reference?.[axis] ?? ctx.unread?.current?.[axis] ?? "no reason recorded"})`
          : `neither side has it (${them} ${b}, this capture ${c})`;
      continue;
    }
    if (bOk && !cOk) {
      skippedKind[axis] = c === "UNREAD" ? "unread" : "one-side";
      // UNREAD is not the org's answer: the org HAS the axis and this capture failed to read it. Saying "this
      // org reports UNREAD" would send a reader after the org; the read's own reason sends them after the read.
      const why =
        c === "UNREAD"
          ? `this capture did not read it (${ctx.unread?.current?.[axis] ?? "no reason recorded"}) — re-discover to compare it`
          : `${them} covers this axis, this org reports ${c}`;
      coverage.skipped[axis] = why;
      findings.push({
        axis,
        key: axis,
        status: "NOT_COMPARABLE",
        field: "axisState",
        baseline: b,
        current: c,
        note: `${why} — nothing could be compared here, so this is not a defect and not a pass`,
      });
      continue;
    }
    if (!bOk && cOk) {
      skippedKind[axis] = b === "UNREAD" ? "unread" : "one-side";
      const why =
        b === "UNREAD"
          ? `${them} never read it (${ctx.unread?.reference?.[axis] ?? "no reason recorded"}) — it holds no rows to compare against`
          : `this org has the axis (${c}); ${them} does not cover it`;
      coverage.skipped[axis] = why;
      findings.push({
        axis,
        key: axis,
        status: "NOT_COMPARABLE",
        field: "axisState",
        baseline: b,
        current: c,
        note: `${why} — ${uncoveredAdvice}`,
      });
      continue;
    }

    coverage.compared.push(axis);
    // Both readable: a state drift here means the ROWS went away, which the row comparison would
    // report as MISSING anyway — but it also reports it once, at axis level, so a reader sees the
    // shape of the change before its 900 instances.
    if (b !== c) {
      findings.push({
        axis,
        key: axis,
        status: "STATE_CHANGED",
        field: "axisState",
        baseline: b,
        current: c,
        note: "the axis is still readable — its rows changed, not our access to it",
      });
    }
  }
  if (Object.keys(skippedKind).length) coverage.skippedKind = skippedKind;
  return { findings, coverage };
}

/**
 * Compare every axis of a frozen baseline against a capture: availability first, then rows for the
 * axes where comparing rows means something.
 *
 * Rows are NOT compared for a not-comparable axis. Doing so would turn every baseline row into a
 * MISSING finding whose real cause is that this org does not have the axis — the exact confusion
 * `NOT_COMPARABLE` exists to prevent.
 */
export function compareCatalog(
  baselineRows: Record<AxisId, Row[]>,
  currentRows: Record<AxisId, Row[]>,
  baselineStates: Record<AxisId, AxisState>,
  currentStates: Record<AxisId, AxisState>,
  configFor: (axis: AxisId) => AxisCompareConfig,
  ctx: AvailabilityContext = {},
  gaps: { reference?: Record<AxisId, string>; current?: Record<AxisId, string> } = {},
): { findings: RawFinding[]; coverage: Coverage } {
  // MEASURED availability, not the probe's: an axis whose read failed is UNREAD and never compared, one whose
  // read was cut short is compared with absence on that side left unjudged. See `measuredAvailability`.
  const ref = measuredAvailability(baselineStates, baselineRows, gaps.reference);
  const cur = measuredAvailability(currentStates, currentRows, gaps.current);
  const { findings, coverage } = compareAxisAvailability(ref.states, cur.states, {
    ...ctx,
    unread: { reference: ref.unread, current: cur.unread },
  });
  const partial: Record<AxisId, string> = {};
  const rows: Record<AxisId, AxisRowCounts> = {};
  for (const axis of coverage.compared) {
    const refPartial = ref.partial[axis];
    const curPartial = cur.partial[axis];
    if (refPartial !== undefined || curPartial !== undefined) {
      partial[axis] = [refPartial && `reference: ${refPartial}`, curPartial && `this capture: ${curPartial}`].filter(Boolean).join(" · ");
    }
    rows[axis] = axisRowCounts(baselineRows[axis] ?? [], currentRows[axis] ?? [], {
      reference: refPartial !== undefined,
      current: curPartial !== undefined,
    });
    findings.push(
      ...compareAxis(baselineRows[axis] ?? [], currentRows[axis] ?? [], {
        ...configFor(axis),
        ...(refPartial !== undefined || curPartial !== undefined
          ? { partial: { reference: refPartial !== undefined, current: curPartial !== undefined } }
          : {}),
      }),
    );
  }
  if (Object.keys(partial).length) coverage.partial = partial;
  coverage.rows = rows;
  return { findings, coverage };
}
