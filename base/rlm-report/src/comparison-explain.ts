// ══════════════════════════════════════════════════════════
// ── A comparison, in words a business reader can check ──────
// ══════════════════════════════════════════════════════════
//
// The catalog and price regression reports carried every fact and answered none of the reader's questions:
// what was checked, against what, what changed, what now. A reader got `pbes`, `axis`, `FIELD_MOVED` and hundreds
// of rows in a row. These are the pure functions that turn the same comparison into those answers — ONE set, read
// by both reports, so the catalog page and the price page cannot explain the same thing two ways.
//
// Three rules hold throughout, and each one is the reason a function below looks the way it does:
//
//   • A number is printed only when it was RECORDED. A comparison written before row counts existed says
//     "not recorded"; it is never estimated from the findings, because an estimate printed as a count is a
//     claim the report cannot back.
//   • A record with several moved fields is ONE changed record. Field changes and changed records are two
//     numbers and are always printed as two.
//   • A rank is a RULE, never proven harm. Every severity is printed with the rule that gave it, and nothing
//     here says a change is safe, harmful, or whose it was — the report does not know.
//
// Tier 0, like the renderer: contracts only.

import type { AxisId, AxisRowCounts, Finding, Severity, SkippedKind } from "@rlm/contracts";

// ── Names ──────────────────────────────────────────────────

/**
 * Abbreviations the standard object API names use, expanded so a name reads as words. A fact about the
 * platform's naming, not about any org — the custom fields of an org pass through untouched apart from the
 * mechanical `__c` and the underscores.
 */
const ABBREVIATIONS: Readonly<Record<string, string>> = { prodt: "product", prd: "product", attr: "attribute", obj: "" };

/**
 * An API name as words: `PricebookEntry` → "Pricebook entry", `UnitPrice` → "Unit price"; a custom field loses
 * its suffix and its underscores and nothing else. All-capital runs stay as written (they are acronyms or an org's
 * own prefix); the API name itself is always printed beside this, so the humanised form never has to be trusted
 * on its own.
 */
export function humanizeApiName(name: string, opts: { plural?: boolean } = {}): string {
  const bare = name.replace(/__(c|r|mdt|e)$/i, "").replace(/\d+$/, "");
  const words = bare
    .split("_")
    .flatMap((part) => part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [])
    .map((w) => (w === w.toUpperCase() && w.length > 1 ? w : (ABBREVIATIONS[w.toLowerCase()] ?? w.toLowerCase())))
    .filter(Boolean);
  if (!words.length) return name;
  if (opts.plural) {
    const last = words[words.length - 1]!;
    words[words.length - 1] = /[^aeiou]y$/.test(last)
      ? `${last.slice(0, -1)}ies`
      : /s$/.test(last)
        ? last
        : /(x|ch|sh)$/.test(last)
          ? `${last}es`
          : `${last}s`;
  }
  const first = words[0]!;
  words[0] = first === first.toUpperCase() ? first : first.charAt(0).toUpperCase() + first.slice(1);
  return words.join(" ");
}

/** Where an area's name comes from: a label the caller chose, else its sObject in words, else the axis id. */
export interface AreaInfo {
  object?: string;
  label?: string;
}

export function areaLabel(axis: AxisId, areas: Record<AxisId, AreaInfo> | undefined): string {
  const a = areas?.[axis];
  if (a?.label) return a.label;
  if (a?.object) return humanizeApiName(a.object, { plural: true });
  return humanizeApiName(axis);
}

/** A canonical key as a reader sees it: its components joined by " · " rather than a pipe. */
export function readableKey(key: string): string {
  return key.split("|").filter((p) => p !== "").join(" · ");
}

// ── What changed, grouped ──────────────────────────────────

/** The kind of change a group holds — the words a reader needs, not the comparator's status code. */
export type ChangeKind = "set" | "cleared" | "changed" | "added" | "removed" | "area" | "field-coverage" | "key";

export interface ChangeGroup {
  axis: AxisId;
  area: string;
  kind: ChangeKind;
  /** The field that moved, as an API name; absent for record-level kinds. */
  field?: string;
  /** What changed, in words: "UUID set", "Unit price changed", "Record added". */
  what: string;
  /** Findings in the group = field changes for a field kind, records for a record kind. */
  changes: number;
  /** Distinct records the group touches. */
  records: number;
  /** The worst unwaived severity in the group, or the worst overall when all are waived. */
  severity: Severity;
  /** The rule behind that severity, when the comparison recorded one. */
  basis?: string;
  waived: number;
  /** Set when the group is ONE finding — then the exact key and values are shown, not a pattern. */
  single?: { key: string; baseline: unknown; current: unknown };
  /** For a multi-finding group: what the snapshot held and what is there now, when one pattern covers them all. */
  pattern?: { baseline: string; current: string };
}

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { CRITICAL: 0, WARNING: 1, INFO: 2 };

function empty(v: unknown): boolean {
  return v === null || v === undefined || v === "";
}

/** The change kind of one finding, or null for a finding that is coverage rather than content. */
export function changeKindOf(f: Finding): ChangeKind | null {
  switch (f.status) {
    case "NOT_COMPARABLE":
      return null;
    case "NEW":
      return "added";
    case "MISSING":
      return "removed";
    case "STATE_CHANGED":
      return "area";
    case "FIELD_COVERAGE":
      return "field-coverage";
    case "KEY_AMBIGUOUS":
      return "key";
    default:
      if (empty(f.baseline) && !empty(f.current)) return "set";
      if (!empty(f.baseline) && empty(f.current)) return "cleared";
      return "changed";
  }
}

function whatOf(kind: ChangeKind, field: string | undefined): string {
  const name = field ? humanizeApiName(field) : "";
  switch (kind) {
    case "set":
      return `${name} set`;
    case "cleared":
      return `${name} cleared`;
    case "changed":
      return `${name} changed`;
    case "added":
      return "Record added";
    case "removed":
      return "Record removed";
    case "area":
      return "Whole area changed state";
    case "field-coverage":
      return `${name} measured on one side only`;
    case "key":
      return "Key not unique — not compared";
  }
}

/**
 * Group the findings by area, kind and field — "UUID set on 300 cost book entries" instead of 300 rows. The
 * groups come worst-first, then largest, so the line a reader must act on is the first line.
 */
export function groupChanges(findings: readonly Finding[], areas?: Record<AxisId, AreaInfo>): ChangeGroup[] {
  const groups = new Map<string, { f: Finding[]; kind: ChangeKind }>();
  for (const f of findings) {
    const kind = changeKindOf(f);
    if (!kind) continue;
    const field = kind === "added" || kind === "removed" || kind === "area" || kind === "key" ? undefined : f.field;
    const id = `${f.axis}\u0000${kind}\u0000${field ?? ""}`;
    const g = groups.get(id) ?? { f: [], kind };
    g.f.push(f);
    groups.set(id, g);
  }
  const out: ChangeGroup[] = [];
  for (const { f: fs, kind } of groups.values()) {
    const first = fs[0]!;
    const active = fs.filter((x) => !x.waived);
    const ranked = (active.length ? active : fs).slice().sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
    const worst = ranked[0]!;
    const field = kind === "added" || kind === "removed" || kind === "area" || kind === "key" ? undefined : first.field;
    const group: ChangeGroup = {
      axis: first.axis,
      area: areaLabel(first.axis, areas),
      kind,
      ...(field ? { field } : {}),
      what: whatOf(kind, field),
      changes: fs.length,
      records: new Set(fs.map((x) => x.key)).size,
      severity: worst.severity,
      ...(worst.severityBasis ? { basis: worst.severityBasis } : {}),
      waived: fs.length - active.length,
    };
    if (fs.length === 1) group.single = { key: first.key, baseline: first.baseline, current: first.current };
    else if (kind === "set") group.pattern = { baseline: "Not set", current: "Set" };
    else if (kind === "cleared") group.pattern = { baseline: "Set", current: "Not set" };
    else if (kind === "added") group.pattern = { baseline: "Absent", current: "Present" };
    else if (kind === "removed") group.pattern = { baseline: "Present", current: "Absent" };
    out.push(group);
  }
  return out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.changes - a.changes || a.area.localeCompare(b.area) || a.what.localeCompare(b.what));
}

/** A value as a reader sees it: empty is "Not set", never `null`. */
export function readableValue(v: unknown): string {
  if (empty(v)) return "Not set";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// ── Coverage by area ───────────────────────────────────────

/**
 * Where one area stands. The states a reader must be able to tell apart, because only the first two are a
 * check that ran: `unchanged`, `changed`, `empty` (both sides hold zero records — nothing to compare, not a
 * pass), `absent` (neither side has the object), `unread` (a side has it and its read failed — error,
 * permission or cap), `one-side` (only one side can see it).
 */
export type AreaState = "unchanged" | "changed" | "empty" | "absent" | "unread" | "one-side";

export interface AreaRow {
  axis: AxisId;
  label: string;
  object?: string;
  state: AreaState;
  /** Absent when the comparison did not record row counts for this area. */
  rows?: AxisRowCounts;
  /** Distinct records with at least one field change. */
  changedRecords: number;
  fieldChanges: number;
  /** For a not-compared area: why, in the comparison's own words. */
  why?: string;
  /** For a compared area read partially: why. */
  partial?: string;
}

export interface CoverageInput {
  coverage: {
    compared: AxisId[];
    skipped: Record<AxisId, string>;
    partial?: Record<AxisId, string>;
    rows?: Record<AxisId, AxisRowCounts>;
    skippedKind?: Record<AxisId, SkippedKind>;
  };
  findings: readonly Finding[];
  areas?: Record<AxisId, AreaInfo>;
}

function isFieldChange(f: Finding): boolean {
  return f.status === "FIELD_MOVED" || f.status === "PRICE_MOVED";
}

export function areaRows(input: CoverageInput): AreaRow[] {
  const byAxis = new Map<AxisId, Finding[]>();
  for (const f of input.findings) {
    if (f.status === "NOT_COMPARABLE") continue;
    byAxis.set(f.axis, [...(byAxis.get(f.axis) ?? []), f]);
  }
  const rows: AreaRow[] = [];
  for (const axis of input.coverage.compared) {
    const fs = byAxis.get(axis) ?? [];
    const counts = input.coverage.rows?.[axis];
    const fieldChanges = fs.filter(isFieldChange);
    const state: AreaState = fs.length ? "changed" : counts && counts.reference === 0 && counts.current === 0 ? "empty" : "unchanged";
    const object = input.areas?.[axis]?.object;
    const partial = input.coverage.partial?.[axis];
    rows.push({
      axis,
      label: areaLabel(axis, input.areas),
      ...(object ? { object } : {}),
      state,
      ...(counts ? { rows: counts } : {}),
      changedRecords: new Set(fieldChanges.map((f) => f.key)).size,
      fieldChanges: fieldChanges.length,
      ...(partial ? { partial } : {}),
    });
  }
  for (const [axis, why] of Object.entries(input.coverage.skipped)) {
    const kind = input.coverage.skippedKind?.[axis];
    // An old comparison recorded only the sentence. Its kind is then read from the comparator's own fixed
    // wording for the one case worth separating — "neither side has it" — and everything else stays the
    // cautious `unread`, which a reader treats as a limitation rather than as a clean absence.
    const state: AreaState = kind ?? (/^neither side has it/.test(why) ? "absent" : "unread");
    const object = input.areas?.[axis]?.object;
    rows.push({ axis, label: areaLabel(axis, input.areas), ...(object ? { object } : {}), state, changedRecords: 0, fieldChanges: 0, why });
  }
  return rows;
}

// ── Totals a summary prints ────────────────────────────────

export interface ComparisonTotals {
  /** Areas the comparison knows of: compared + not compared. */
  areas: number;
  compared: number;
  notCompared: number;
  absent: number;
  /** Not compared for a reason that is a LIMITATION — unread, or visible on one side only. */
  limited: number;
  partial: number;
  /** Records compared field by field — null when the comparison did not record row counts. */
  matchedRecords: number | null;
  added: number;
  removed: number;
  fieldChanges: number;
  changedRecords: number;
}

export function comparisonTotals(input: CoverageInput): ComparisonTotals {
  const rows = areaRows(input);
  const compared = rows.filter((r) => r.state === "unchanged" || r.state === "changed" || r.state === "empty");
  const recorded = compared.every((r) => r.rows);
  const added = input.findings.filter((f) => f.status === "NEW").length;
  const removed = input.findings.filter((f) => f.status === "MISSING").length;
  const fieldChanges = input.findings.filter(isFieldChange);
  return {
    areas: rows.length,
    compared: compared.length,
    notCompared: rows.length - compared.length,
    absent: rows.filter((r) => r.state === "absent").length,
    limited: rows.filter((r) => r.state === "unread" || r.state === "one-side").length,
    partial: compared.filter((r) => r.partial).length,
    matchedRecords: recorded && compared.length ? compared.reduce((n, r) => n + r.rows!.matched, 0) : null,
    added,
    removed,
    fieldChanges: fieldChanges.length,
    changedRecords: new Set(fieldChanges.map((f) => `${f.axis}\u0000${f.key}`)).size,
  };
}

/** "300 × UUID set, 1 × ACME floor price set" —the groups folded ACROSS areas by what changed, largest first. */
export function changeHeadline(groups: readonly ChangeGroup[], max = 3): string {
  const byWhat = new Map<string, number>();
  for (const g of groups) byWhat.set(g.what, (byWhat.get(g.what) ?? 0) + g.changes);
  const parts = [...byWhat.entries()].sort((a, b) => b[1] - a[1]);
  const shown = parts.slice(0, max).map(([what, n]) => `${n} × ${what}`);
  return shown.join(", ") + (parts.length > max ? `, and ${parts.length - max} other kind(s)` : "");
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
