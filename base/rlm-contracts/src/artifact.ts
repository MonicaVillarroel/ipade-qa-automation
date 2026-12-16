// ══════════════════════════════════════════════════════════
// ── ARTIFACT — how a stored result is read, and when it counts as written ──
// ══════════════════════════════════════════════════════════
//
// Types only (MODULE-MAP tier 0). The I/O lives in `rlm-infra/artifacts` (generic: an atomic write, a typed
// read, a manifest) and in `rlm-run`'s stores (one reader and one writer per artifact kind). They are
// declared here so every tier — the app's History, a sweep reading its children, a freeze — names the
// SAME outcomes rather than each inventing its own `null`.
//
// ── Why a read has four answers and not one `null` ──
//
// `readReportJson` answered `null` for a file that was not there AND for one that did not parse. Those are
// opposite facts: the first is "nothing ran here", the second is "something ran and its record is broken".
// Collapsed, History could not tell an empty directory from a damaged run, and a freeze could not tell "no
// such sweep" from "the sweep's file is torn". Each consumer now decides explicitly what each state means
// for IT — the reader never decides that on its behalf.

/** One JSON artifact, read. `absent` and `corrupt` are different facts and are never merged. */
export type ArtifactRead<T> =
  | { state: "ok"; value: T }
  | { state: "absent" }
  | { state: "corrupt"; error: string }
  | { state: "unsupported-version"; version: unknown };

/**
 * The format of a run's result directory (`reports/{runId}/`) — `report.json` records it as
 * `formatVersion`, and the manifest records it as well.
 *
 * 1 — the first version that publishes: the files are written, then `published.json` LAST. A
 *     `report.json` with no `formatVersion` was written before publication existed (DATA-LAYOUT §3,
 *     *Legacy*). Raise this only for a change a reader of version 1 would misread; an additive field is
 *     not one.
 */
export const RUN_RESULT_FORMAT_VERSION = 1;

/** The kinds of result that share `reports/{runId}/`. The manifest names it; the readers do not guess it. */
export type RunResultKind = "flow" | "bulk-sweep" | "regression" | "priced-regression";

/**
 * `published.json` — written LAST, atomically, once every other file of a result is on disk.
 *
 * A directory without it is not a published result. Readers check that every listed file exists, so a
 * manifest is a claim the reader can test rather than one it has to trust.
 */
export interface PublishedManifest {
  formatVersion: number;
  kind: RunResultKind;
  runId: string;
  /** ISO instant the manifest was written — the moment the result became readable as a whole. */
  publishedAt: string;
  /** Every file of the result, relative to its directory, `/`-separated, sorted. Never the manifest itself. */
  files: string[];
}

/** The manifest's own file name — the one name every publication and every reader agree on. */
export const PUBLISHED_MANIFEST = "published.json";
