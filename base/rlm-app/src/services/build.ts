// ══════════════════════════════════════════════════════════
// ── Build identity — WHICH code this process runs, and whether the disk has moved on ──
// ══════════════════════════════════════════════════════════
//
// A long-lived server has two facts about itself that no request can see from the outside: the commit
// it loaded, and whether a source file has been written since. `/api/operations` serves them so the
// page can ask for a restart BEFORE a run; `/api/core/run` prints them into the run log so a report
// can be tied to a commit; `/api/health` hashes the repository root so the launcher can tell this
// checkout from another one on the same port. Three routes, one set of facts, read here.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gitSha } from "@rlm/infra";

// The commit read lives in `rlm-infra/testrun` (`gitSha`) — one implementation for every entry point.
export { gitSha };

/**
 * The commit this PROCESS loaded, read once at startup.
 *
 * ── Why a long-lived server needs to say this out loud ──
 *
 * A run from the browser goes through the engagement's scenario module, and `tsx` loads that module
 * ONCE, when the process starts. Edit a scenario and the running server keeps the old one — so a run
 * reports steps, addresses and a verdict that are all correct about code from hours ago, and the
 * report looks perfectly healthy while describing something that no longer exists. That happened
 * (2026-07-30): a scenario split into two, and the server ran the un-split one for three commits.
 *
 * A restart is the fix. Noticing that a restart is NEEDED is the hard part, which is why the run log
 * states the build and warns when the tree has moved on — the CLI has printed its build all along,
 * and the route never did.
 */
export const STARTUP_SHA = gitSha();

/** When this process began loading modules. Everything on disk newer than this is code it never read. */
export const STARTUP_AT = Date.now();

/**
 * The repository root, derived from THIS file's location rather than `process.cwd()` so it does not
 * depend on where the server was started from. It covers both zones — the base's modules AND the
 * engagement's scenario module, which is the file most likely to be edited between runs.
 */
export const REPO_ROOT = resolve(__dirname, "..", "..", "..", "..");

/**
 * The newest `.ts` mtime under a root, or 0. Bounded on purpose: it skips the directories that change
 * on every run (`artifacts/`, `reports/`, `recovery/`) and `node_modules`, because including them
 * would make the check fire always and therefore mean nothing.
 */
export function newestSourceMtime(root: string, depth = 0): number {
  if (depth > 6 || !existsSync(root)) return 0;
  let newest = 0;
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const full = join(root, e.name);
    if (e.isDirectory()) {
      if (["node_modules", "artifacts", "reports", "recovery", "dist"].includes(e.name)) continue;
      newest = Math.max(newest, newestSourceMtime(full, depth + 1));
    } else if (e.name.endsWith(".ts")) {
      try {
        newest = Math.max(newest, statSync(full).mtimeMs);
      } catch {
        /* a file that vanished mid-walk is not a staleness signal */
      }
    }
  }
  return newest;
}

/**
 * Is this process running code older than what is on disk?
 *
 * A commit comparison alone is not enough, and finding that out is the point: the working tree can be
 * edited without committing — which is exactly how the stale scenarios were produced — and then both
 * shas match while the files differ. Mtimes answer the question that is actually being asked: was any
 * source file written after this process loaded its modules?
 */
export function staleSources(roots: readonly string[], since: number): boolean {
  return roots.some((r) => newestSourceMtime(r) > since);
}

/** Both signals, read now — a commit the tree moved past, and files written since startup. */
export interface BuildStaleness {
  treeSha: string | null;
  /** The tree is on a different commit than the one this process loaded. */
  movedOn: boolean;
  /** A source file was written after this process started, committed or not. */
  edited: boolean;
}

export function buildStaleness(roots: readonly string[] = [REPO_ROOT]): BuildStaleness {
  const treeSha = gitSha();
  return {
    treeSha,
    movedOn: Boolean(STARTUP_SHA && treeSha && STARTUP_SHA !== treeSha),
    edited: staleSources(roots, STARTUP_AT),
  };
}

/** The run log's warning when either signal fired, or null — composed once for every door that runs. */
export function staleRunWarning(s: BuildStaleness): string | null {
  if (!s.movedOn && !s.edited) return null;
  return (
    `⚠ this server is running code OLDER than what is on disk` +
    (s.movedOn ? ` — started on build ${STARTUP_SHA!.slice(0, 7)}, tree is now ${s.treeSha!.slice(0, 7)}` : "") +
    (s.edited ? ` — source files have been edited since it started` : "") +
    `. Scenarios and steps are loaded ONCE at startup, so this run will use the old ones. ` +
    `Restart the server to pick up changes.`
  );
}

/**
 * WHICH repository is answering — the identity `/api/health` serves the launcher.
 *
 * The identity is the repo ROOT, not `package.json`'s `name`: two clones of this template share a
 * name and are exactly the case that has to be distinguished.
 *
 * HASHED, never sent as a path. An absolute root is `/Users/<person>/…` — a machine path carrying a
 * username and a directory layout, which is precisely what the leak gate's structural tier exists to
 * keep out of files. The gate cannot see this one: it scans files, not runtime responses. Binding is
 * localhost by default so the exposure is normally machine-local, but `opts.host` exists and
 * `0.0.0.0` is a supported intent — on a shared host the path would then leave the machine.
 *
 * A digest keeps identity exactly as sharp: two clones hash differently, the same clone hashes the
 * same. `realpathSync` first, so a symlinked checkout (on macOS `/tmp` really is `/private/tmp`)
 * does not read as a different project than itself.
 */
export function projectId(): string {
  return createHash("sha256").update(realpathSync(REPO_ROOT)).digest("hex");
}
