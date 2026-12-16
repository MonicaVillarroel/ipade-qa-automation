#!/usr/bin/env node
// ══════════════════════════════════════════════════════════
// ── npm test — enumerate the test files, then run them ─────
// ══════════════════════════════════════════════════════════
//
//   npm test
//
// ── Why this exists instead of `node --test "base/**/*.test.ts"` ──
//
// In that form the glob is expanded by NODE, not by the shell — the quotes exist to stop the shell
// touching it. Node's support for glob patterns as positional `--test` arguments arrived in a specific
// version, and its own documentation carries no version-history note for it, so "require the version
// that supports it" is a claim with nothing to cite. Below that version the pattern matches nothing,
// the runner has no files, and `npm test` exits **0 having run zero tests**.
//
// That failure is green, which puts it in the same family as a leak-gate pattern that silently stops
// matching: the check reports success precisely when it has stopped working. This repo already treats
// that as worse than having no check (`dep:law` exists for the same reason).
//
// So the file list is built here, with `fs`, and the count is PRINTED and asserted. No Node version
// matters, no shell is involved — which also fixes Windows, where `cmd.exe` expands nothing and would
// have left Node as the only expander anyway.
//
// Scope is `base/` and `scripts/` deliberately. Not `custom/`: an engagement holds
// `artifacts/` and `reports/` trees that reach gigabytes, and walking them on every `npm test` to find
// tests nobody has written yet is a cost with no return. Add one here when one exists.

import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// `fileURLToPath`, never `new URL(...).pathname` — on Windows the latter yields `/C:/…`, which is not
// a path any fs call accepts.
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");

const SEARCH_ROOTS = ["base", "scripts", "kit"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "artifacts", "reports", ".cache"]);
// `.test.mjs` as well as `.test.ts`, for one specific reason. A test that must import BOTH a `.ts`
// module and a `.mjs` module can only be written on the `.mjs` side: under tsx an ESM file imports a
// `.ts` file natively, while a `.ts` file importing `./x.mjs` does not resolve under this tsconfig's
// `moduleResolution: node`. `scripts/lib/cli.contract.test.mjs` is exactly that test.
const IS_TEST = /\.test\.(ts|mjs)$/;

/** Depth-first walk, collecting test files. Sorted at the end so failures are reported in a stable order. */
function collect(dir, found = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found; // a search root that does not exist is not an error
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(join(dir, entry.name), found);
    } else if (entry.isFile() && IS_TEST.test(entry.name)) {
      found.push(join(dir, entry.name));
    }
  }
  return found;
}

const files = SEARCH_ROOTS.flatMap((r) => collect(join(ROOT, r))).sort();

// A FLOOR, not `> 0`, and set from the actual count rather than guessed. Zero files is the obvious
// failure; the quiet one is discovery breaking partially — a SKIP_DIRS entry that swallows a module, or
// a rename that leaves one root empty. Then the suite still passes, with less of it running than anyone
// noticed.
//
// The default is 30 and lives HERE, not in a runner's env. It used to be set only by the CI workflow,
// with a local default of 1 — so when CI was removed the floor silently became "at least one file
// exists", and 44 test files could have become 2 without a red run. A gate whose strength depends on
// which machine invoked it is a gate that is absent exactly when the work moves.
//
// 30 rather than the current 44: a floor that equals the real count turns every deleted test into a
// build failure, which teaches people to lower the floor. It is a tripwire for discovery breaking, not
// a coverage target. Override with RLM_MIN_TEST_FILES when deliberately working with a subset.
// Validated, not coerced. `Number("")` is 0 and `Number("thirty")` is NaN, and `files.length < NaN` is
// false — so either value turned the floor OFF while looking like it had been set. That is the exact
// failure the paragraph above describes CI having caused once already, reachable a second way.
// `Number("")` is 0, and `isInteger(0)` is true — so an empty override slipped past the first version
// of this guard and set the floor to zero, which is the same disabled state by another route. An unset
// variable is the default; a SET one must be a number somebody meant.
const MIN_FILES_RAW = process.env.RLM_MIN_TEST_FILES;
const MIN_FILES = MIN_FILES_RAW === undefined ? 30 : Number(MIN_FILES_RAW.trim() || NaN);
if (!Number.isInteger(MIN_FILES) || MIN_FILES < 0) {
  console.error(
    `\n  RLM_MIN_TEST_FILES must be a non-negative whole number, got: ${JSON.stringify(MIN_FILES_RAW)}\n` +
      "  Refusing to run: an unreadable floor is an absent floor, and this one exists to catch\n" +
      "  test discovery breaking silently.\n",
  );
  process.exit(2);
}

if (files.length < MIN_FILES) {
  console.error(
    `\n  found ${files.length} test files under ${SEARCH_ROOTS.join(", ")}, expected at least ` +
      `${MIN_FILES} — refusing to report success.\n` +
      "  Either the tree moved, this script's SKIP_DIRS excludes too much, or the floor\n" +
      "  (RLM_MIN_TEST_FILES) is now higher than the suite.\n",
  );
  process.exit(1);
}

console.log(`  ${files.length} test files: ${SEARCH_ROOTS.join(", ")}`);

// `process.execPath`, not "node": no PATH lookup, so nothing to resolve and nothing to shim. Whatever
// Node is running this script runs the tests.
const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...files.map((f) => relative(ROOT, f))],
  { cwd: ROOT, stdio: "inherit" },
);

if (result.error) {
  console.error(`  could not start the test runner: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
