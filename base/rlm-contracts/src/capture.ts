// ══════════════════════════════════════════════════════════
// ── CAPTURE shapes — what discovery writes ────────────────
// ══════════════════════════════════════════════════════════
//
// A capture is the tool's ENTIRE knowledge of an org (DATA-LAYOUT §0): everything else
// reads these files, nothing else asks the org directly. A capture is immutable and
// self-describing — probe + fields + scope record HOW it was collected, so a later
// comparison can tell "the data changed" from "we collected differently".

import type { AxisId, AxisState, Row } from "./core";

/** meta.json — provenance of the capture itself. */
export interface CaptureMeta {
  captureId: string;
  capturedAt: string; // ISO 8601, stamped by the caller — pure logic never reads the clock
  org: string;
  /** API version the org served, e.g. "62.0" — discovered, not assumed. */
  release: string;
  toolVersion: string;
  gitSha?: string;
  durationMs?: number;
}

/**
 * What Phase 0 found for ONE object — the state plus the evidence for it. A bare state is
 * not enough at review time: `ABSENT` and `UNKNOWN` both need to say WHY, and a row count
 * is what separates "LIVE" as a claim from "LIVE" as a measurement.
 */
export interface AxisProbe {
  object: string;
  state: AxisState;
  /** Row count when a count was possible; null when it was not (state says why). */
  rowCount: number | null;
  /** Present for ABSENT and UNKNOWN — the org's own message, trimmed. Never a stack trace. */
  reason?: string;
}

/** The state-only projection the comparator consumes (`compareAxisStates`). */
export type ProbeResult = Record<AxisId, AxisState>;

/** probe.json — Phase 0: what this org actually has, and the evidence. */
export interface ProbeFile {
  axes: Record<AxisId, AxisProbe>;
  /**
   * Objects probed for state only, not captured as row axes. LIVE here means the org uses
   * functionality no axis covers — a finding, not a blind spot.
   */
  probeOnly: Record<string, AxisProbe>;
}

/** Narrow a ProbeFile to the state map the comparator wants. */
export function axisStates(probe: ProbeFile): ProbeResult {
  const out: ProbeResult = {};
  for (const [axis, p] of Object.entries(probe.axes)) out[axis] = p.state;
  return out;
}

/** What `describe` reported for one object, and what we did with it. */
export interface ObjectFields {
  /** Standard field API names present on this org. */
  std: string[];
  /** Custom field API names — org-specific by nature, never a cross-org expectation. */
  custom: string[];
  /**
   * Fields deliberately NOT captured → why. A capture must be able to say "we collected
   * differently" as distinct from "the data changed", and an exclusion left unrecorded makes
   * those two indistinguishable: the field simply is not there, and nothing says whether it
   * never existed or was skipped.
   */
  excluded?: Record<string, string>;
  /**
   * Captured fields the org NUMBERS itself (auto-number `Name` on many standard objects). Kept in the
   * capture and never compared: a catalog reload deletes and re-creates rows, and each new row gets a new
   * number with nothing about it changed. Measured on a real org — after a reload, a FIELD_MOVED finding on
   * `Name` for every re-created price book entry, cost book entry and category assignment, every one of
   * them a re-minted number. Absent in captures taken before this was recorded.
   */
  autoNumber?: string[];
  /**
   * Fields the engagement's FieldPolicy classified `volatile` — captured (a reader may want them) but never
   * compared, because their value moves without anyone changing the catalog. Recorded here so the verdict
   * can honour the classification: it used to be decided at discovery and then forgotten, and a volatile
   * field's change came out CRITICAL. Optional — a capture from before this was recorded carries none.
   */
  volatile?: string[];
  /**
   * Facts ABOUT each field `describe` offered, by field name: what a reader needs to tell what a value
   * means (label, allowed values) and what a user must do (required, editable). Read from the same describe
   * as the field list — no extra call. Optional: captures taken before it was recorded carry none, and
   * nothing compares it (it is metadata, not catalog rows).
   */
  facts?: Record<string, FieldFacts>;
  /**
   * Fields the org's metadata (`FieldDefinition`) lists on this object that `describe` does NOT offer the
   * running user — hidden by field-level security, so they read as absent and are never captured. A field
   * hidden and a field never created look the same in `describe`; this list is what tells them apart.
   * Platform bookkeeping that describe never offers to anyone (`UserRecordAccessId`) is left out.
   */
  hidden?: string[];
  /** Why `hidden` could not be determined for this object, when the metadata query was refused. */
  hiddenUnknown?: string;
}

/** What one field IS, as `describe` reports it. Every member but `label` and `type` is optional. */
export interface FieldFacts {
  label: string;
  type: string;
  /** ACTIVE picklist values with their labels, in the org's order. */
  picklist?: Array<{ value: string; label: string }>;
  /** The inline help text an admin wrote for the field. */
  help?: string;
  /** For a lookup: the object(s) it may point at. */
  references?: string[];
  /** A user must give it a value on create: not nillable, createable, and not defaulted by the platform. */
  required?: boolean;
  /** Whether the running user may edit it. */
  updateable?: boolean;
}

/** fields.json — Phase 1: which fields were captured, per object, from `describe`. */
export type FieldMap = Record<string, ObjectFields>;

/** fields.json — the whole Phase-1 result, field map plus what it revealed about the keys. */
export interface FieldsFile {
  objects: FieldMap;
  /**
   * Per axis: canonical-key or companion dot-paths `describe` did not confirm on this org.
   * The most dangerous thing Phase 1 can find — an unconfirmed path is NOT selected, so its
   * key component renders `""` and the key stays plausible while being weaker than designed.
   */
  unresolvedPaths: Record<AxisId, string[]>;
  /**
   * Per axis: the subset of `unresolvedPaths` the registry DECLARED absent on this release (`pathReleases`)
   * — a known weakening of the key, not a defect. Kept apart so a gate, a freeze and a comparison can tell
   * "expected here" from "broken here"; without it every upgraded org cried wolf and a forced freeze was
   * the only way through. Absent on captures written before it existed.
   */
  expectedAbsentPaths?: Record<AxisId, string[]>;
  /**
   * Per axis: REQUIRED lookups covered by neither the key nor a `naturalFields` companion.
   * Their raw `*Id` is excluded from comparison by rule, so a re-point of these is compared
   * by nothing at all. Reported for a decision — some genuinely do not need comparing.
   */
  uncomparedLookups: Record<AxisId, string[]>;
}

/** Which strategy in the ScopePolicy chain produced the scope. */
export type ScopeStrategyKind = "all" | "explicit" | "catalog" | "pricebook" | "family" | "sample";

/** scope.json — Phase 2: how the product scope was chosen, and how big it came out. */
export interface ScopeResult {
  strategy: ScopeStrategyKind;
  productCount: number;
  pbeCount: number;
  /** True when a cap cut the scope short — an honest partial, never a silent one. */
  truncated: boolean;
  /**
   * True when the scope is every product in the org. Lets Phase 3a skip the per-axis product
   * filter entirely: filtering by a list that excludes nothing costs SOQL length for no effect,
   * and on a large org that list is what breaks the query.
   */
  coversAllProducts: boolean;
  /**
   * Strategies tried before the winning one, and why each yielded nothing. A chain that fell
   * through to a narrower strategy has to say so — otherwise a capture silently scoped by
   * `sample` looks exactly like one scoped by `all`.
   */
  fellThrough?: Record<string, string>;
  /**
   * For `explicit`: product codes the policy named that this org does not have. A typo in a
   * pinned list narrows the scope silently, which is how a baseline ends up covering less than
   * anyone believes.
   */
  missingCodes?: string[];
  /**
   * Codes carried by MORE than one product in scope. Scope travels by record Id, so a twin the strategy
   * did not choose never enters the capture; this lists the case selection cannot fix — the strategy chose
   * both — whose rows then collide on the canonical key. Absent when every scoped code is unique.
   */
  duplicateCodes?: string[];
  /**
   * Per axis read THROUGH the product filter: the rows the org holds under that same filter, counted with
   * `COUNT()` over the same chunks as the read. The probe counts a whole object, so it can check only an
   * unfiltered read; this is what lets the capture check a filtered one against the org (read ≠ count is
   * an integrity problem). Absent on captures written before it existed, and for axes read unfiltered.
   */
  axisCounts?: Record<string, number>;
}

/** The pricing context a capture was taken in (spec §4) — comparisons are per-context. */
export interface PricingContext {
  pricebookIds: string[];
  sellingModelIds: string[];
  currencies: string[];
}

/** Cheap change-detector: one aggregate query. An accelerator and a report line, not a gate. */
export interface Fingerprint {
  pbeCount: number;
  maxLastModified: string | null;
  unitPriceSum: number | null;
}

/**
 * catalog.json — Phase 3a: every axis, one Row[] per axis id, INCLUDING empty ones.
 * An absent key and an empty array mean different things (zero-axis assertions).
 */
export type CatalogRows = Record<AxisId, Row[]>;

// ══════════════════════════════════════════════════════════
// ── identity.json — Id is an ADDRESS, the key is an IDENTITY ──
// ══════════════════════════════════════════════════════════
//
// A record Id answers "how do I open this record"; it cannot answer "is this the same row
// as last week". Ids are org-local and they are re-minted by every data re-seed, so a
// baseline keyed on Ids reads as 100% MISSING + 100% NEW against a byte-identical catalog.
// Canonical keys are therefore business-natural (ARCHITECTURE — Canonical keys), and the
// Id is kept beside the row for the job it IS good at: the report's drill-through link and
// any follow-up API call.
//
// This file is DERIVED from rows already captured — it costs no extra API call.

/** What one record Id turned out to be. */
export interface IdentityEntry {
  axis: AxisId;
  object: string;
  /** The canonical natural key this Id resolved to. */
  key: string;
}

/** `Id → what it is`. Resolves any Id a report shows, including ones inside a field value. */
export type IdentityIndex = Record<string, IdentityEntry>;

/**
 * How well an axis's canonical key actually held on THIS org — measured per capture, never
 * assumed. A key is a hypothesis until data exercises it; this is the evidence.
 */
export interface KeyHealth {
  rows: number;
  /**
   * Rows whose entire natural key was empty and fell back to the record Id. Such rows are
   * NOT portable across orgs and NOT stable across a re-seed — a non-zero count here is a
   * finding about the org's data (a category with no Code), not a tool defect.
   */
  fallbacks: number;
  /** Distinct keys carried by more than one row — the registry's uniqueness claim, broken. */
  collisions: number;
  /** The colliding keys themselves, capped. Evidence, not a claim. */
  collidingKeys: string[];
  /**
   * Key/natural dot-paths `describe` did not confirm on this org. A path listed here was
   * NOT selected, so part of the key silently rendered empty — the single most dangerous
   * way for a key to look healthy while being weaker than designed.
   */
  unresolvedPaths?: string[];
  /**
   * Key paths the registry declared absent on this release, and absent — not selected either, so the key
   * is weaker here too, but by a declared, measured fact rather than a defect. Not a key-health warning.
   */
  expectedAbsentPaths?: string[];
  /**
   * Key fields the org numbers itself (auto-number). Such a key is an identity minted per record — the
   * same failure as an Id fallback, worn by a field that looks natural (a prefix and a running number): a re-seed or a
   * second org renumbers every row and the comparison reads the whole axis as deleted and re-added.
   * Recorded only for an axis that has rows; an empty axis bakes no identity in.
   */
  autoNumberKeys?: string[];
}

/** identity.json — how rows on this org are identified, plus the proof it works. */
export interface IdentityFile {
  index: IdentityIndex;
  health: Record<AxisId, KeyHealth>;
}
