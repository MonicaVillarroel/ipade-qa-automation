// ══════════════════════════════════════════════════════════
// ── The report store — what `reports/{runId}/` holds, read ONE way ──
// ══════════════════════════════════════════════════════════
//
// History, the Recycle Bin and the file route all read the same directory, and each used to carry its
// own parse of `report.json`, its own reading of a sweep's `outcomes`, and its own classification of
// what kind of run a report describes. Three readings of one field is how they come to disagree — a
// child folded in History and listed in the bin, or a sweep filed as a flow run on one tab only. So the
// primitives live here, and the two stores above them (`history.ts`, `trash.ts`) compose them.

import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { type EngagementPaths, RUN_ID_SHAPE } from "@rlm/contracts";
import { isValidOrgId, readJsonArtifact } from "@rlm/infra";
import { parsedRecord, readRunResultAt, type ReportJson } from "@rlm/run";

export type { ReportJson };

/**
 * `reports/` itself. The contract names every file UNDER it (`reportDir`, `reportFile`, `trashRoot`)
 * but not the root, so the one composition of it lives here rather than in each store.
 */
export function reportsRoot(paths: EngagementPaths): string {
  return join(paths.root, "reports");
}

/**
 * One of the DASHBOARD's own sidecars (`meta.json`, `trash-meta.json`) — or null when absent or unreadable.
 *
 * Not a run's result: those are read only through the run-result store (`readRunResultAt`), which tells
 * absent from corrupt from unfinished. A sidecar is the dashboard's own annotation, and for it both absent
 * and unreadable mean the same honest default — "no annotation" — so the null is right HERE and nowhere else.
 */
export function readSidecar(file: string): Record<string, unknown> | null {
  const r = readJsonArtifact<Record<string, unknown>>(file);
  return r.state === "ok" ? r.value : null;
}

/**
 * If a report is a bulk sweep's summary, the runIds of the products it swept — whether or not those
 * children are actually beside it on disk. Empty for anything else (null, not a sweep).
 *
 * Reads the SWEEP'S OWN claim (its `outcomes`), not a directory listing — a child that failed to move
 * for some reason must still be named as belonging to the sweep, not treated as its own independent,
 * unowned row. ONE definition for the delete route (children to move), the bin (children to fold) and
 * restore (children to bring back), because three readings of one field is how they come to disagree.
 */
export function sweepChildrenIn(r: ReportJson | null): string[] {
  if (!r || r["kind"] !== "bulk-sweep") return [];
  return ((r["outcomes"] as Array<Record<string, unknown>>) ?? [])
    .map((o) => (o && typeof o["runId"] === "string" ? o["runId"] : ""))
    .filter(Boolean);
}

/**
 * The same, for the sweep whose result is in `runDir` — read through the run-result store.
 *
 * Ownership is read from any record that PARSES, published or not: an unfinished sweep's `outcomes` still
 * name the runs it made, and a delete or restore that ignored them would strand its children as orphans.
 */
export function sweepChildrenOf(runDir: string): string[] {
  return sweepChildrenIn(parsedRecord(readRunResultAt(runDir)) ?? null);
}

// ══════════════════════════════════════════════════════════
// ── WHOSE report is this — one answer, from what the report itself recorded ──
// ══════════════════════════════════════════════════════════
//
// `reports/` is one directory for the whole engagement, and an engagement can test several orgs. Every operation
// that lists or changes a report — History, its star / note / lock, delete, the Recycle Bin, restore, the 30-day
// purge, a direct `/reports/…` URL — asks THIS function which org a report belongs to, and acts only on the
// active org's. One reading, because two would let History hide a run that delete still reaches.
//
// The answer comes only from what was RECORDED, in this order:
//   1. `org` — every report writer records it from 2026-10-19 (bulk sweeps and catalog comparisons earlier);
//   2. a flow report's `sandbox` — flow writers have always filled it with the machine org id, never the label;
//      held to the org-id shape, so a display label could never pass for one;
//   3. a bulk sweep that predates `org`: the org its own product runs recorded — all of them, and only if they agree;
//   4. a priced comparison that predates `org`: the org of the sweep it compared (`comparedRun`).
// Nothing else. Not the date, not the active org, not a run id's shape: a report whose org cannot be shown is
// UNKNOWN, listed as such and left alone — never assigned to whichever org happens to be active.

/** Read a report record by run id — from `reports/` or, for the bin, from `.trash/`. */
export type ReportLookup = (runId: string) => ReportJson | null;

export function reportLookupIn(...dirs: string[]): ReportLookup {
  return (runId) => {
    for (const dir of dirs) {
      const r = parsedRecord(readRunResultAt(join(dir, runId)));
      if (r) return r;
    }
    return null;
  };
}

/** The org a report belongs to, or null when nothing it recorded shows one — see the rules above. */
export function reportOrgOf(r: ReportJson | null, lookup?: ReportLookup, depth = 0): string | null {
  if (!r) return null;
  if (isValidOrgId(r["org"])) return r["org"];
  if (!r["kind"] && r["method"] && isValidOrgId(r["sandbox"])) return r["sandbox"];
  if (!lookup || depth > 1) return null;
  if (r["kind"] === "bulk-sweep") {
    const orgs = new Set(sweepChildrenIn(r).map((id) => reportOrgOf(lookup(id), lookup, depth + 1)));
    return orgs.size === 1 ? ([...orgs][0] ?? null) : null;
  }
  if (r["kind"] === "priced-regression" && typeof r["comparedRun"] === "string") {
    return reportOrgOf(lookup(r["comparedRun"]), lookup, depth + 1);
  }
  return null;
}

/**
 * May a request acting for `org` change this report (star, note, lock, delete, restore)? A report of another org,
 * or of no provable org, is refused — the reason names which.
 */
export function ownershipRefusal(owner: string | null, org: string): string | null {
  if (owner === org) return null;
  return owner === null
    ? "its org was not recorded (a report from before reports named their org) — it is read-only here"
    : `it belongs to org "${owner}", not "${org}" — switch to that org to change it`;
}

/**
 * THREE kinds share `reports/{runId}/`. A catalog **regression** carries a `verdict` and a baseline. A
 * **flow** run carries a `method` and a scenario. A **bulk** run carries `kind: "bulk-sweep"` and was
 * classified as `"unknown"` until 2026-07-30 — it has neither `method` nor `verdict`, so it fell
 * through both tests and rendered as a row with no status at all.
 *
 * ORDER MATTERS: `bulk-sweep` is tested FIRST because a sweep's report also records a `method` (it has
 * one — every product ran through API or UI). Testing `method` first would file every bulk run as a
 * single flow run, which is the classification this function exists to fix.
 */
export type ReportKind = "bulk" | "flow" | "regression" | "unknown";

export function reportKindOf(r: ReportJson): ReportKind {
  return r["kind"] === "bulk-sweep" ? "bulk" : r["method"] ? "flow" : r["verdict"] ? "regression" : "unknown";
}

/**
 * A `/reports/…` URL, parsed ONCE into the run directory it serves from and the file inside it — or null.
 *
 * The file and the run judged for ownership must come from the same parse. They did not: the run id was the
 * first RAW segment and the file the decoded whole, so `<B>%2Freport.html` resolved to B's file while the
 * owner was looked up for a run called `<B>/report.html` — unknown, therefore served. So: decode exactly once
 * (malformed → null, never a throw), refuse a backslash or an empty, `.` or `..` segment outright, take the
 * first segment as the run id and hold it to the run-id shape (which also refuses `.trash`), and resolve the
 * rest inside THAT run's directory. A double-encoded separator stays a literal `%2F` in a file name and finds
 * nothing.
 */
export function reportRequestFor(reportsDir: string, rawRel: string): { runId: string; file: string } | null {
  let rel: string;
  try {
    rel = decodeURIComponent(rawRel.split("?")[0] ?? "");
  } catch {
    return null;
  }
  if (rel.includes("\\") || rel.includes("\0")) return null;
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  const [runId, ...rest] = segments;
  if (!runId || !RUN_ID_SHAPE.test(runId) || !rest.length) return null;
  const runDir = resolve(reportsDir, runId);
  const file = resolve(runDir, ...rest);
  if (!file.startsWith(runDir + sep)) return null;
  try {
    return existsSync(file) && statSync(file).isFile() ? { runId, file } : null;
  } catch {
    return null;
  }
}
