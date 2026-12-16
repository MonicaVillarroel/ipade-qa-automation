// ══════════════════════════════════════════════════════════
// ── Test Run# — a stable, human-facing ordinal per run ──────
// ══════════════════════════════════════════════════════════
//
// `runId` (`stampId`'s `YYYYMMDD-HHMMSS-hash`) is unique and sortable, but it is not something an
// operator reads aloud or types into a bug report — "TR0042" is. This is that number: ONE
// engagement-wide sequence, shared across every door (API/UI, single/bulk), assigned once per
// TOP-LEVEL run — never per product inside a bulk sweep, which would burn hundreds of numbers on
// one sweep and defeat the point of a short, memorable identifier. The caller decides what counts
// as "top-level" (see the route layer); this module only hands out the next number.
//
// ── A number is RESERVED, by a file only one process can create ──
//
// Every number handed out is first reserved by creating `state/testrun-allocated/<n>` exclusively (`wx`): the
// kernel lets exactly one process create a given name, so two processes cannot hold one number — no lock, no
// owner to judge alive or dead, nothing to take over. The guarantee holds on ONE local filesystem and only while
// the reservation files are kept; numbers handed out before reservations existed are bounded only by the reports. The counter file is only a HINT of where to start; a stale
// or lagging hint costs a few extra attempts, never a duplicate.
//
// Two earlier designs failed, and how is why this one looks the way it does:
//   · a synchronous read-increment-write, safe in one process only — two servers on one engagement read the
//     same value, and both renamed one shared `.tmp`;
//   · a lock file with takeover — a lock older than a timeout was deleted even while its holder was alive, and
//     two waiters recovering a dead holder's lock could each delete the NEW lock the other had just taken.
//
// A reservation outlives everything else: a run that crashed before its report, a report deleted and purged
// from the bin — its number stays taken. So a broken or missing counter is recovered from the reservations,
// and from the reports for numbers handed out before reservations existed (`recover`, supplied by rlm-run,
// which may read reports). When neither can PROVE where the sequence stands, no number is given and the reason
// is said — a run without a label, never a label that already belongs to another run.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EngagementPaths } from "@rlm/contracts";

/** `TR0001`, `TR0002`, … — zero-padded to 4 digits, growing past it rather than truncating. */
export function formatTestRunNumber(n: number): string {
  return `TR${String(Math.max(1, Math.trunc(n))).padStart(4, "0")}`;
}

/** The reservations of one engagement: `state/testrun-allocated/<n>`, one empty file per number ever handed out. */
export function testRunReservation(paths: EngagementPaths) {
  const dir = join(paths.stateDir(), "testrun-allocated");
  return {
    dir,
    /** Take `n` for this caller — true when this call created the reservation, false when someone holds it. */
    reserve(n: number): boolean {
      mkdirSync(dir, { recursive: true });
      try {
        closeSync(openSync(join(dir, String(n)), "wx"));
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e;
      }
    },
    /** The highest number ever reserved, 0 when none. */
    highest(): number {
      if (!existsSync(dir)) return 0;
      let max = 0;
      for (const name of readdirSync(dir)) if (/^\d+$/.test(name)) max = Math.max(max, Number(name));
      return max;
    },
  };
}

type CounterRead = { state: "ok"; next: number } | { state: "absent" } | { state: "broken" };

function readCounter(file: string): CounterRead {
  if (!existsSync(file)) return { state: "absent" };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as { next?: unknown };
    if (typeof parsed.next === "number" && Number.isInteger(parsed.next) && parsed.next >= 1) return { state: "ok", next: parsed.next };
  } catch {
    /* broken */
  }
  return { state: "broken" };
}

/**
 * Hand out the next Test Run# for this engagement.
 *
 * Never throws: a counter that cannot be read or written must not fail the run it was meant to label. `null`
 * then — and `diagnose` is told why, when the reason is that the next number cannot be PROVEN.
 */
export function nextTestRunNumber(
  paths: EngagementPaths,
  opts: {
    /** The highest Test Run# any report records (0 when none), or null when the reports cannot be read. */
    recover?: () => number | null;
    /** Told WHY whenever no number is given — an unprovable sequence or a failure to reserve one. */
    diagnose?: (message: string) => void;
  } = {},
): string | null {
  const file = paths.testRunCounterFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    const reservations = testRunReservation(paths);
    const counter = readCounter(file);

    let start: number;
    if (counter.state === "ok") {
      start = counter.next;
    } else {
      const reserved = reservations.highest();
      let fromReports: number | null = null;
      if (opts.recover) {
        try {
          fromReports = opts.recover();
        } catch {
          fromReports = null;
        }
      }
      if (counter.state === "absent" && reserved === 0 && !opts.recover) {
        start = 1; // nothing was ever reserved and nobody asked about reports: a fresh engagement
      } else if (reserved > 0 || fromReports !== null) {
        // Reservations bound every number this build handed out; the reports bound the ones from before it.
        start = Math.max(reserved, fromReports ?? 0) + 1;
      } else {
        opts.diagnose?.(
          `no Test Run# for this run — cannot prove the next Test Run#: ${file} is ${counter.state === "broken" ? "unreadable" : "missing"}, nothing is reserved ` +
            "and the reports could not be read — no number given rather than one that may already belong to a run",
        );
        return null;
      }
      if (counter.state === "broken") renameSync(file, `${file}.corrupt-${Date.now()}`);
    }

    let n = start;
    while (!reservations.reserve(n)) n++;
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ next: n + 1 }));
    renameSync(tmp, file);
    return formatTestRunNumber(n);
  } catch (e) {
    opts.diagnose?.(`no Test Run# for this run — could not reserve one: ${(e as Error).message}`);
    return null;
  }
}

// ── The two other run identifiers, one implementation each ──
//
// Each was hand-written in every entry point that needed it — five copies of the short id across the
// scripts and five more inline in the app server, six of the commit read — and the short id came in two
// shapes (`randomUUID` hex, and `Math.random().toString(36)`), so a run's id said which door made it.

/**
 * The six-character tail of a `runId` (`stampId(now, runShortId())`), and the part of every record name
 * that keeps two concurrent runs apart (DATA-LAYOUT §5). Random rather than the commit: two runs of one
 * build started in the same second produced the SAME token when it was the commit, and so the same record
 * names — the collision this field exists to prevent.
 */
export function runShortId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 6);
}

/** The commit the tool is running from — provenance for a report or a capture, `null` outside a git checkout. */
export function gitSha(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}
