// ══════════════════════════════════════════════════════════
// ── The baseline store — `baselines/{org}/{kind}/`, written ONE way, read ONE way ──
// ══════════════════════════════════════════════════════════
//
// A baseline is one file, so it needs no manifest — but it needed one reader. Freeze, the priced comparison,
// the run's own etalon check, the compare CLI and the dashboard's Baseline tab each opened the file
// themselves: one let a parse error escape as an exception, one turned it into an INFO row, one listed it as
// `unreadable`, and none could say "this etalon was written by a newer build". Every reader now gets the
// same four answers (`ArtifactRead`) and decides what each means for it.
//
// Writes are atomic: an etalon is what every later run measures against, and a freeze interrupted halfway
// through its write used to leave a truncated file under the etalon's own name — which the next compare
// would then fail on, or, worse, a reader would take for a smaller etalon.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  type ArtifactRead,
  type BaselineKind,
  type CatalogBaseline,
  type EngagementPaths,
  type PricedBaseline,
} from "@rlm/contracts";
import { readJsonArtifact, writeFileAtomic, writeJsonAtomic } from "@rlm/infra";

/** The one baseline format version this build reads. Both kinds declare `version: 1` in their contract. */
const BASELINE_VERSION = 1;

/** A frozen etalon on disk: its label and the file that holds it. */
export interface BaselineEntry {
  label: string;
  file: string;
}

/**
 * The etalons frozen for this org under one kind, sorted by label, so a choice among them is stable.
 * `archive/` is a directory and every entry here is a `.json` file, so the archive is never listed as an etalon.
 */
export function listBaselines(paths: EngagementPaths, org: string, kind: BaselineKind): BaselineEntry[] {
  const dir = paths.baselinesDir(org, kind);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".json"))
    .map((d) => d.name.replace(/\.json$/, ""))
    .sort()
    .map((label) => ({ label, file: paths.baselineFile(org, kind, label) }));
}

/** The file a label would live at — for a message that names it, or a refusal that says where it looked. */
export function baselineFileOf(paths: EngagementPaths, org: string, kind: BaselineKind, label: string): string {
  return paths.baselineFile(org, kind, label);
}

/**
 * Any version but the one this build reads is refused by name: too old may lack fields, too new may add
 * load-bearing ones.
 *
 * And a baseline must BE the requested org's. The folder says whose it should be; the file says whose it is —
 * every freeze records `org`. A file copied from another org's folder (or one that records no org) would
 * otherwise be compared as this org's etalon: a regression run measuring org A against org B's catalog, with
 * a verdict that looks like any other. It is refused as unreadable, with the reason, so no reader can go on
 * as if it compared — and a freeze will not replace it either. The cross-org comparison is a separate,
 * explicit mode (`--reference`), and it reads the other org's capture, never a baseline from this folder.
 */
function readBaseline<T>(file: string, org: string): ArtifactRead<T> {
  const read = readJsonArtifact<T>(file, {
    version: (v) => (v["version"] === BASELINE_VERSION ? true : { found: v["version"] }),
  });
  if (read.state !== "ok") return read;
  const recorded = (read.value as Record<string, unknown>)["org"];
  if (recorded === org) return read;
  return {
    state: "corrupt",
    error:
      typeof recorded === "string" && recorded
        ? `${basename(file)} belongs to org "${recorded}" but sits in org "${org}"'s baselines — a file copied between orgs is not this org's etalon; it is neither compared nor replaced`
        : `${basename(file)} records no org — whose etalon it is cannot be shown, so it is not compared`,
  };
}

export function readCatalogBaseline(paths: EngagementPaths, org: string, label: string): ArtifactRead<CatalogBaseline> {
  return readBaseline<CatalogBaseline>(paths.baselineFile(org, "catalog", label), org);
}

export function readPricedBaseline(paths: EngagementPaths, org: string, label: string): ArtifactRead<PricedBaseline> {
  return readBaseline<PricedBaseline>(paths.baselineFile(org, "priced", label), org);
}

/** Either kind, as a bag of fields — for a listing that describes etalons of both kinds from their own headers. */
export function readBaselineHeader(
  paths: EngagementPaths,
  org: string,
  kind: BaselineKind,
  label: string,
): ArtifactRead<Record<string, unknown>> {
  return readBaseline<Record<string, unknown>>(paths.baselineFile(org, kind, label), org);
}

/** Write an etalon atomically under its label. Returns the file. Whether replacing is allowed is the freeze's decision, not this one. */
export function writeBaseline(
  paths: EngagementPaths,
  org: string,
  kind: BaselineKind,
  label: string,
  baseline: CatalogBaseline | PricedBaseline,
): string {
  // The mirror of the read rule: an etalon is written only into the folder of the org it records.
  if (baseline.org !== org) {
    throw new Error(`refusing to write a baseline of org "${baseline.org}" into org "${org}"'s baselines`);
  }
  const file = paths.baselineFile(org, kind, label);
  writeJsonAtomic(file, baseline);
  return file;
}

/**
 * Copy the CURRENT etalon under `label` into `archive/`, byte for byte, under `stamp` (DATA-LAYOUT §2c).
 * Verbatim, not re-serialised: an archive is provenance, and a re-formatted copy is a different file.
 * Atomic like every other write here — a half-copied archive entry is a false record of the past.
 */
export function archiveBaselineFile(
  paths: EngagementPaths,
  org: string,
  kind: BaselineKind,
  label: string,
  stamp: string,
): string {
  const target = paths.baselineArchiveFile(org, kind, label, stamp);
  writeFileAtomic(target, readFileSync(paths.baselineFile(org, kind, label)));
  return target;
}
