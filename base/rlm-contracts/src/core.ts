// ══════════════════════════════════════════════════════════
// ── Core vocabulary — one Row, one comparator ─────────────
// ══════════════════════════════════════════════════════════
//
// Every axis — products, PBEs, components, attributes, adjustments — is captured as the
// same shape, so there is ONE generic comparator, not eighteen typed ones. Adding an
// axis is a registration in rlm-platform's axis registry; nothing here changes.

/**
 * Axis identifier. Deliberately a string, not a union: the axis SET is owned by the
 * rlm-platform registry (tier 1), and contracts (tier 0) must not need editing when the
 * nineteenth axis is registered.
 */
export type AxisId = string;

/**
 * What the Phase-0 probe found for an axis on THIS org. An absent axis is a captured
 * state, never a missing branch in code — LIVE→EMPTY between runs is a regression even
 * when no rows remain.
 *
 * `UNKNOWN` is the state most tools lack, and lacking it produces a WRONG DIAGNOSIS rather
 * than a missing one. "The object is not here" and "we were not allowed to ask" are
 * different facts: fold the second into ABSENT and a revoked permission gets reported as a
 * deleted object, sending someone to search the catalog for a change that never happened.
 * Prior art we inherited this from deliberately keeps permission-denied text OUT of its
 * absence matcher for exactly this reason. Also covers a describable-but-not-queryable
 * object, where no count can be taken by design.
 */
export type AxisState = "LIVE" | "EMPTY" | "ABSENT" | "UNKNOWN";

/**
 * One captured record. `key` is the canonical composite identity, defined per axis in
 * rlm-platform — never an array position, never a memory of a previous org.
 */
export interface Row {
  key: string;
  [field: string]: unknown;
}

/** Severity of a single finding — assigned by SeverityPolicy, per client. */
export type Severity = "CRITICAL" | "WARNING" | "INFO";

/**
 * What the comparator concluded about one key. `NEW` is not `PASS`: a row without an
 * etalon is unverified, not passing.
 */
export type FindingStatus =
  | "MISSING" // in baseline, gone from current
  | "NEW" // in current, no etalon
  | "FIELD_MOVED" // overlap, a non-money field changed
  | "PRICE_MOVED" // overlap, a money field moved beyond tolerance
  | "STATE_CHANGED" // axis state drifted while both sides were readable (LIVE→EMPTY)
  /**
   * An axis could not be compared at all — present on one side only, or unreadable. The regression
   * spec makes this its own outcome rather than a diff, and the reason is that reporting
   * "we could not look" as a defect trains people to ignore the defects. It must equally never be
   * silent: a report that compares 40 of 45 axes reads exactly like one that compared all 45.
   */
  | "NOT_COMPARABLE"
  /**
   * A canonical key that occurs MORE THAN ONCE on a side. Its rows are not value-compared: which one to
   * compare against is a guess, and a guess made the verdict depend on SOQL row order — the same data in
   * a different order flipped PASS to PRICE_MOVED.
   */
  | "KEY_AMBIGUOUS"
  /**
   * A field measured on ONE side only (in its field map, absent from the other's) — a schema or access
   * change, said once per axis. Compared per row as a value it read as `null → x` on every row, so one
   * new checkbox reported the whole catalog as changed.
   */
  | "FIELD_COVERAGE";

/**
 * Run verdict: any CRITICAL → REGRESSION; else any WARNING → ATTENTION; else PASS.
 *
 * `DIFFERS` is REGRESSION's twin for the cross-org comparison, and the distinction is not
 * cosmetic. A frozen baseline is an etalon: a critical difference from it means something
 * *regressed* — it used to be right and now is not. Another org is a PEER: a critical
 * difference means the two orgs disagree, and which of them is wrong is a separate question
 * the tool has not answered. Reporting that as REGRESSION accuses this org of breaking
 * something on the strength of a comparison that cannot support the claim, which is the same
 * defect `NOT_COMPARABLE` exists to prevent one level down. Same severity, same red, honest word.
 *
 * `NOT_COMPARABLE` is the verdict when NOTHING was compared — `Coverage.compared` is empty. It is
 * decided in `computeVerdict` and nowhere else, because it used to be decided twice: the verdict
 * said PASS over zero coverage (an INFO-only finding set never fails), and the HTML renderer derived
 * its own "nothing comparable" from the coverage and printed NOT A PASS above the same result. JSON,
 * console, exit code and HTML now read one word. Neither green nor red: nothing was measured.
 */
export type Verdict = "REGRESSION" | "DIFFERS" | "ATTENTION" | "PASS" | "NOT_COMPARABLE";

/** One finding — names the exact path that moved. "The objects differ" is not a finding. */
export interface Finding {
  axis: AxisId;
  key: string;
  status: FindingStatus;
  severity: Severity;
  /** The field that moved; absent for row-level statuses (MISSING/NEW/STATE_CHANGED). */
  field?: string;
  baseline?: unknown;
  current?: unknown;
  /** Set when a WaiverSet entry suppressed this finding from the verdict. */
  waived?: boolean;
  /**
   * Which rule gave this finding its severity, in words — "CRITICAL: a field change on a pricing record is
   * behavioural by the standard rules". A report prints it beside the severity so a rank is never read as
   * proven business harm. Set by `applySeverity`; absent on findings written before it existed.
   */
  severityBasis?: string;
  /**
   * Why this is what it is, in one sentence, for the reader rather than the machine —
   * "changed because an effective date passed, nobody edited it", "not price-impacting: a change,
   * not a defect". An INFO row without a note is indistinguishable from noise, and noise is what
   * gets a suite switched off.
   */
  note?: string;
}

/**
 * Which axes a comparison actually covered, and which it could not. The regression spec requires
 * this to be stated: *"A report that silently compares two of six dimensions reads exactly like
 * one that compared all six."* It is the difference between a verdict and a claim.
 */
export interface Coverage {
  compared: AxisId[];
  /** Axis → why it was not comparable. */
  skipped: Record<AxisId, string>;
  /**
   * Compared axes whose read on one side was cut short → why, and how many rows that left unjudged.
   * Such an axis IS in `compared` — the rows present on both sides were compared — but a row absent
   * from the partial side is not reported MISSING (or NEW), because its absence is the cap's, not the
   * org's. Absent when every compared axis was read whole.
   */
  partial?: Record<AxisId, string>;
  /**
   * Per compared axis, how many rows each side held and how they met — the numbers a report prints as
   * "records compared". Counted by canonical key, so a record with three moved fields is ONE matched record.
   * Absent on a comparison written before it was recorded; a reader says "not recorded" rather than
   * estimating it from the findings.
   */
  rows?: Record<AxisId, AxisRowCounts>;
  /** Per skipped axis, WHICH kind of "not compared" it is — the sentence in `skipped` says why, this says what. */
  skippedKind?: Record<AxisId, SkippedKind>;
}

/**
 * One compared axis, counted by key. `matched` holds keys present once on both sides — the rows whose fields
 * were compared. `added`/`removed` are keys on one side only, and are NOT counted on a side whose read was cut
 * short (`Coverage.partial`): there the absence is the cap's. `ambiguous` keys occur more than once on a side
 * and were not compared at all.
 */
export interface AxisRowCounts {
  reference: number;
  current: number;
  matched: number;
  added: number;
  removed: number;
  ambiguous: number;
}

/**
 * Why an axis was not compared, as a kind a report can name:
 * `absent` — neither side has the object; `unread` — a side has it and its read failed (error, permission, cap);
 * `one-side` — only one side can see it, so there is nothing to compare it with.
 */
export type SkippedKind = "absent" | "unread" | "one-side";
