// ══════════════════════════════════════════════════════════
// ── The Recycle Bin — a deleted report's holding cell, not its destruction ──
// ══════════════════════════════════════════════════════════
//
// A History delete MOVES `reports/{runId}/` to `reports/.trash/{runId}/`: screenshots, video,
// report.json/html, the dashboard's meta.json, all together in one `rename` — nothing is destroyed
// there. Permanent removal is `sweepExpiredTrash`'s job, and only once 30 days have passed. None of it
// touches a single Salesforce record — cleanup of what a run CREATED is the recovery ledger's job
// (DATA-LAYOUT §5), a completely different system with its own ordering and its own safety rules, and
// conflating "delete this report" with "delete what it created" would be exactly the kind of destructive
// surprise this tool goes out of its way to avoid elsewhere.
//
// A bulk sweep's own children live in THEIR OWN directories (`{runId}_p{NNN}`), named by the sweep but
// never nested under it. Every operation here treats them as the sweep's: trashed alongside it (or they
// reappear as orphans), folded into its one row in the bin (or one delete becomes three rows), restored
// with it (the mirror image). `sweepChildrenIn` is the ONE reading of which runs those are.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EngagementPaths } from "@rlm/contracts";
import { parsedRecord, readableReport, readRunResultAt, type RunResultRead } from "@rlm/run";
import { readHistoryMeta } from "./history";
import {
  ownershipRefusal,
  readSidecar,
  reportKindOf,
  reportLookupIn,
  reportOrgOf,
  reportsRoot,
  sweepChildrenIn,
  sweepChildrenOf,
} from "./reports";
import { runDirOf } from "./safe-path";

/**
 * 30 days, exactly — the Recycle Bin retention DATA-LAYOUT §3 states. Not configurable: a per-engagement
 * knob here would turn "how long is a mistake recoverable" into a fact an engagement could quietly weaken.
 */
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** A trashed run's own `deletedAt`, or null if the sidecar is missing or unreadable. */
export function trashedAt(trashRoot: string, runId: string): string | null {
  const raw = readSidecar(join(trashRoot, runId, "trash-meta.json")) as { deletedAt?: unknown } | null;
  return raw && typeof raw.deletedAt === "string" ? raw.deletedAt : null;
}

/**
 * Permanently remove whatever has sat in the Recycle Bin for 30 days or more.
 *
 * Run opportunistically — from `/api/trash` and `/api/history` — rather than on a timer: this is a
 * locally-run dashboard, not a long-lived service, and a purge tied to "the next time anyone looks at
 * runs" fires exactly as often as it needs to without a scheduler to keep alive across restarts.
 *
 * A missing or unreadable `trash-meta.json` is left alone rather than purged — the one fact this
 * function needs is WHEN a run was trashed, and guessing "old enough" from its absence risks purging
 * something before its 30 days are actually up.
 */
export function sweepExpiredTrash(
  paths: EngagementPaths,
  /**
   * The org whose expired entries may go. The bin is one directory for every org of the engagement, and the
   * purge runs from whichever org's History was opened — it must never take another org's runs with it. An
   * entry whose org was never recorded is not purged by anyone: nothing proves whose it is to remove.
   */
  org: string,
): void {
  const trashRoot = paths.trashRoot();
  if (!existsSync(trashRoot)) return;
  const lookup = reportLookupIn(trashRoot, reportsRoot(paths));
  for (const runId of readdirSync(trashRoot)) {
    if (reportOrgOf(lookup(runId), lookup) !== org) continue;
    const deletedAt = trashedAt(trashRoot, runId);
    if (!deletedAt) continue;
    const at = Date.parse(deletedAt);
    if (Number.isFinite(at) && Date.now() - at >= TRASH_RETENTION_MS) {
      try {
        rmSync(join(trashRoot, runId), { recursive: true, force: true });
      } catch {
        // Best-effort: a locked file on one entry must not stop the sweep from purging the rest.
      }
    }
  }
}

/** A trashed run's result, through the same store History reads — a bin entry is the result it was. */
function readTrashedReport(trashRoot: string, runId: string): RunResultRead {
  return readRunResultAt(join(trashRoot, runId));
}

/** One Recycle Bin row — a run's own summary plus when it was trashed and how long it has left. */
function describeTrashEntry(trashRoot: string, runId: string, read: RunResultRead, org: string | null): Record<string, unknown> {
  const deletedAt = trashedAt(trashRoot, runId);
  const daysRemaining = deletedAt
    ? Math.max(0, 30 - Math.floor((Date.now() - Date.parse(deletedAt)) / (24 * 60 * 60 * 1000)))
    : null;
  // Summary fields from whatever record parsed — a bin row is for finding a run to restore, and an
  // unfinished one is still worth finding. Its KIND says which it was, as History's row does.
  const r = parsedRecord(read);
  const readable = readableReport(read);
  return {
    runId,
    org,
    kind: readable ? reportKindOf(readable) : read.state === "absent" ? "unreadable" : read.state === "unsupported-version" ? "unsupported" : read.state,
    deletedAt,
    daysRemaining,
    method: r?.["method"],
    scenario: r?.["scenario"],
    productCode: r?.["productCode"],
    quoteName: r?.["quoteName"],
    verdict: r?.["verdict"],
    status: r?.["status"],
    counts: r?.["counts"],
    products: Array.isArray(r?.["outcomes"]) ? (r!["outcomes"] as unknown[]).length : undefined,
  };
}

/**
 * The bin's rows, newest first, a sweep's children folded into its one row — History already folds
 * them, and the bin disagreeing with that is exactly the confusion an operator would report as a bug.
 *
 * Purges whatever has aged out BEFORE listing — a listing showing something the next call would have
 * purged anyway is a stale read pretending to be current. `limit` is honoured the way `/api/history`
 * honours it and for the same reason: one trashed 200-product sweep is 201 directories.
 */
export function listTrash(paths: EngagementPaths, limit = 100, scope?: { org: string }): Array<Record<string, unknown>> {
  if (scope) sweepExpiredTrash(paths, scope.org);
  const trashRoot = paths.trashRoot();
  if (!existsSync(trashRoot)) return [];
  const lookup = reportLookupIn(trashRoot, reportsRoot(paths));
  const runIds = readdirSync(trashRoot);
  // Each entry's report.json is read ONCE and handed to both the fold and the description — the
  // first version parsed every one twice.
  const reports = new Map(runIds.map((runId) => [runId, readTrashedReport(trashRoot, runId)] as const));
  const ownedBySweep = new Set<string>();
  for (const r of reports.values()) for (const childId of sweepChildrenIn(parsedRecord(r) ?? null)) ownedBySweep.add(childId);
  // Another org's entries are dropped BEFORE `limit`, as History drops them; an entry of no provable org stays
  // listed with `org: null` and cannot be restored (`restoreRuns`).
  const ownerOf = (runId: string) => reportOrgOf(parsedRecord(reports.get(runId) ?? { state: "absent" }) ?? null, lookup);
  return runIds
    .filter((runId) => !ownedBySweep.has(runId))
    .map((runId) => ({ runId, owner: ownerOf(runId) }))
    .filter(({ owner }) => !scope || owner === null || owner === scope.org)
    .sort((a, b) => (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0))
    .slice(0, limit)
    .map(({ runId, owner }) => describeTrashEntry(trashRoot, runId, reports.get(runId) ?? { state: "absent" }, owner));
}

export interface Refusal {
  runId: string;
  reason: string;
}

/**
 * Move runs into the bin. Each runId is answered by name — moved, or refused with the reason — and a
 * refusal moves nothing of that run: a lock on the run, or on any of a sweep's children, is decided
 * before the first rename.
 *
 * A run someone locked never reaches the rename — this is the enforcement half of "lock", and it stands
 * even if a stale UI let the checkbox get ticked in the first place. A lock on a CHILD holds the parent
 * too: "a locked run cannot be deleted" must not have a back door through the sweep that owns it.
 */
export function trashRuns(
  paths: EngagementPaths,
  runIds: readonly string[],
  /** The org the request acts for — a run of another org, or of none provable, is refused whole. */
  org: string,
): { deleted: string[]; refused: Refusal[] } {
  const reportsDir = reportsRoot(paths);
  const lookup = reportLookupIn(reportsDir);
  mkdirSync(paths.trashRoot(), { recursive: true });
  const deleted: string[] = [];
  const refused: Refusal[] = [];
  for (const runId of runIds) {
    // Shape first, containment second — see `runDirOf`. This is also what keeps the DESTINATION
    // (`paths.trashDir(runId)`, built from the same string) inside the bin: a name that cannot hold
    // a separator cannot land anywhere but `.trash/{runId}`.
    const dir = runDirOf(reportsDir, runId);
    if (!dir) {
      refused.push({ runId, reason: "not a valid report directory name" });
      continue;
    }
    if (!existsSync(dir)) {
      refused.push({ runId, reason: "already gone" });
      continue;
    }
    const notOurs = ownershipRefusal(reportOrgOf(lookup(runId), lookup), org);
    if (notOurs) {
      refused.push({ runId, reason: notOurs });
      continue;
    }
    if (readHistoryMeta(reportsDir, runId).locked) {
      refused.push({ runId, reason: "locked — unlock it before deleting" });
      continue;
    }
    // The children's ids come out of a FILE, not the request, and are held to the same shape anyway.
    const children = sweepChildrenOf(dir)
      .map((childId) => ({ childId, childDir: runDirOf(reportsDir, childId) }))
      .filter((c): c is { childId: string; childDir: string } => !!c.childDir && existsSync(c.childDir));
    const lockedChild = children.find((c) => readHistoryMeta(reportsDir, c.childId).locked);
    if (lockedChild) {
      refused.push({ runId, reason: `its product run ${lockedChild.childId} is locked — unlock it first` });
      continue;
    }
    // Every child is held to the same rule, BEFORE the first rename: a sweep's `outcomes` are a list of ids in a
    // file, and a list naming another org's run must not become a way to move it.
    const foreignChild = children.find((c) => reportOrgOf(lookup(c.childId), lookup) !== org);
    if (foreignChild) {
      refused.push({ runId, reason: `its product run ${foreignChild.childId} is not this org's — nothing was moved` });
      continue;
    }
    const deletedAt = new Date().toISOString();
    for (const { childId, childDir } of children) {
      try {
        renameSync(childDir, paths.trashDir(childId));
        writeFileSync(paths.trashFile(childId, "trash-meta.json"), JSON.stringify({ deletedAt }, null, 2));
      } catch {
        // Best-effort: a child that will not move must not block trashing the parent the operator asked for.
      }
    }
    try {
      renameSync(dir, paths.trashDir(runId));
      writeFileSync(paths.trashFile(runId, "trash-meta.json"), JSON.stringify({ deletedAt }, null, 2));
      deleted.push(runId);
    } catch (e) {
      refused.push({ runId, reason: (e as Error).message });
    }
  }
  return { deleted, refused };
}

/**
 * The undo half of delete. Refused rather than overwritten when a report has since reappeared at that
 * runId (a new run cannot collide since ids carry a random suffix, but a caller resending the same
 * restore twice must not clobber whatever the first call already put back).
 *
 * Restoring a bulk sweep restores its children too, best-effort and silently — the mirror image of
 * deleting it trashing them alongside it. They were never their own row in the bin, so there is nothing
 * of theirs to report back as restored or refused.
 */
export function restoreRuns(
  paths: EngagementPaths,
  runIds: readonly string[],
  /** The org the request acts for — see `trashRuns`. */
  org: string,
): { restored: string[]; refused: Refusal[]; missing?: Array<{ runId: string; children: string[] }> } {
  const reportsDir = reportsRoot(paths);
  const lookup = reportLookupIn(paths.trashRoot(), reportsDir);
  const restored: string[] = [];
  const refused: Refusal[] = [];
  const missing: Array<{ runId: string; children: string[] }> = [];
  for (const runId of runIds) {
    // Shape first — see `runDirOf`. Both the source in the bin and the target under `reports/` are
    // built from the same checked string, so neither can be the root or a sibling tree.
    const trashDir = runDirOf(paths.trashRoot(), runId);
    const target = trashDir ? runDirOf(reportsDir, runId) : null;
    if (!trashDir || !target) {
      refused.push({ runId, reason: "not a valid report directory name" });
      continue;
    }
    if (!existsSync(trashDir)) {
      refused.push({ runId, reason: "not in the recycle bin" });
      continue;
    }
    if (existsSync(target)) {
      refused.push({ runId, reason: "a report with this runId already exists — cannot restore over it" });
      continue;
    }
    const notOurs = ownershipRefusal(reportOrgOf(lookup(runId), lookup), org);
    if (notOurs) {
      refused.push({ runId, reason: notOurs });
      continue;
    }
    // Every child the parent names is judged BEFORE the first rename. A child that IS in the bin must be provably
    // this org's — another org's, or one whose org was never recorded, refuses the whole group: restoring a
    // parent while leaving an unattributable child behind, or bringing it along, are both a decision nobody made.
    // A child the bin does not hold is a different fact — absent, not unknown — and is reported as such.
    const children = sweepChildrenOf(trashDir);
    const present = children.filter((childId) => {
      const d = runDirOf(paths.trashRoot(), childId);
      return d !== null && existsSync(d);
    });
    const notOursChild = present
      .map((childId) => ({ childId, childOrg: reportOrgOf(lookup(childId), lookup) }))
      .find((c) => c.childOrg !== org);
    if (notOursChild) {
      refused.push({
        runId,
        reason:
          notOursChild.childOrg === null
            ? `its product run ${notOursChild.childId} sits in the bin and its org was not recorded — nothing was restored`
            : `its product run ${notOursChild.childId} belongs to org "${notOursChild.childOrg}" — nothing was restored`,
      });
      continue;
    }
    const absent = children.filter((childId) => !present.includes(childId));
    try {
      renameSync(trashDir, target);
      const trashMeta = join(target, "trash-meta.json");
      if (existsSync(trashMeta)) rmSync(trashMeta, { force: true });
      restored.push(runId);
      if (absent.length) missing.push({ runId, children: absent });
    } catch (e) {
      refused.push({ runId, reason: (e as Error).message });
      continue;
    }
    for (const childId of present) {
      const childTrashDir = runDirOf(paths.trashRoot(), childId);
      const childTarget = runDirOf(reportsDir, childId);
      if (!childTrashDir || !childTarget || !existsSync(childTrashDir) || existsSync(childTarget)) continue;
      try {
        renameSync(childTrashDir, childTarget);
        const childTrashMeta = join(childTarget, "trash-meta.json");
        if (existsSync(childTrashMeta)) rmSync(childTrashMeta, { force: true });
      } catch {
        // Best-effort: the parent is already restored; a stuck child is not worth refusing the whole call.
      }
    }
  }
  // `missing` only when there is something to say — an empty list on every answer would read as a check that ran.
  return { restored, refused, ...(missing.length ? { missing } : {}) };
}
