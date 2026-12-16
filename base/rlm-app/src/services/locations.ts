// ══════════════════════════════════════════════════════════
// ── The engagement's site fixtures — the addresses the locations step creates recipients from ──
// ══════════════════════════════════════════════════════════
//
// Zone A reads them without knowing anything client-specific, because a fixture's COLUMNS are the
// platform's own field names (DATA-LAYOUT §4). What is client-specific is which addresses, and that
// stays in the engagement's `data/locations/`.
//
// Two things are served, because the UI needs to answer two different questions:
//   · `sets`  — the fixtures that exist and how many sites each has. This is what a run uses;
//               a scenario names one of these files today.
//   · `pool`  — every DISTINCT address across the sets, so the form can offer a short sample
//               and a random draw without a second round trip.
// The full pool is served and the FORM decides how much to render: 160 addresses is a small
// payload and a hopeless dropdown, so the size problem belongs to the view, not the wire.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { EngagementPaths } from "@rlm/contracts";
import { readCsvFile } from "@rlm/infra";

export interface LocationSet {
  /** The BASENAME — display only; no reader opens a fixture by it. */
  file: string;
  /**
   * Relative to the ENGAGEMENT ROOT (`data/locations/x.csv`), which is the form a scenario's
   * `addressFrom`, the CLI's `--addresses` and the sweep's `addressesFrom` all take, resolved as
   * `${paths.root}/${f}`. A form that posted the basename would post something no reader can open.
   */
  path: string;
  /** -1 for a fixture that could not be read — named, never skipped. */
  siteCount: number;
  columns: string[];
}

export interface Locations {
  sets: LocationSet[];
  pool: Array<Record<string, string>>;
  because?: string;
}

export function listLocations(paths: EngagementPaths): Locations {
  const dir = paths.locationsDir();
  if (!existsSync(dir)) {
    return { sets: [], pool: [], because: "this engagement supplies no data/locations" };
  }
  const files = readdirSync(dir).filter((f) => f.endsWith(".csv")).sort();
  // The prefix is derived from `paths.locationsDir()` rather than typed here: "never invent a path"
  // applies to a view as much as to a module, and this is the one place that knows the layout.
  const relDir = paths.locationsDir().slice(paths.root.length).replace(/^\/+/, "");
  const sets: LocationSet[] = [];
  // Keyed by the address itself, so the same site appearing in two files is one entry.
  const pool = new Map<string, Record<string, string>>();
  for (const f of files) {
    let rows;
    try {
      rows = readCsvFile(join(dir, f));
    } catch (e) {
      // A malformed fixture is NAMED, never skipped: silently dropping it would make the set
      // list look complete while a run that referenced the file would still fail.
      sets.push({ file: f, path: `${relDir}/${f}`, siteCount: -1, columns: [`unreadable: ${(e as Error).message}`] });
      continue;
    }
    sets.push({ file: f, path: `${relDir}/${f}`, siteCount: rows.length, columns: Object.keys(rows[0] ?? {}) });
    for (const r of rows) {
      const key = [r["ServiceStreet"], r["ServiceCity"], r["ServiceState"], r["ServicePostalCode"]]
        .map((v) => (v ?? "").trim())
        .join("|");
      if (key.replace(/\|/g, "") === "") continue;
      if (!pool.has(key)) pool.set(key, r as Record<string, string>);
    }
  }
  return {
    // Ordered by SIZE, not by filename. Sorted by name the sets read 10, 100, 3, 50, because the count
    // is embedded in the filename and string order puts "100" next to "10" — the one ordering a size
    // list must not have.
    sets: sets.map((s) => ({ ...s, path: `data/locations/${s.file}` })).sort((a, b) => a.siteCount - b.siteCount),
    pool: [...pool.values()],
  };
}
