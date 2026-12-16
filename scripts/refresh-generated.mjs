#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── deps:record / maps:refresh — the generated files, on any shell ────
// ══════════════════════════════════════════════════════════════════════
//
//   npm run deps:record      record what every test stands on  (custom/<client>/kit-deps.json)
//   npm run maps:refresh     the same, then the test index (tests/INDEX.md) and the structure map (docs/STRUCTURE.md)
//
// The recording used to be written as `QA_KIT_RECORD_DEPS=1 node --import tsx --test kit/fingerprints.test.ts`
// and the map as `git add -A && npm run tree && git add -A`. Neither line runs in cmd.exe or in Windows
// PowerShell 5.1: a variable cannot be set in front of a command there, and `&&` is not an operator. These
// two commands do the same through Node, so every document names one line that runs everywhere.
//
// What is staged: only the files this command generated. The structure map is drawn from the files git
// tracks, so a new file of yours appears in it once you have added it yourself.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The steps of one mode, as data: what to run, with which environment. No shell is involved in any of them. */
export function stepsFor(mode) {
  const record = { name: "the dependency record", args: ["--import", "tsx", "--test", "kit/fingerprints.test.ts"], env: { QA_KIT_RECORD_DEPS: "1" }, quiet: true };
  if (mode === "deps") return [record];
  if (mode === "all") {
    return [
      record,
      { name: "the test index", args: ["--import", "tsx", "kit/cli.ts", "index"], env: {} },
      { name: "the structure map", args: ["scripts/tree.mjs"], env: {}, stageFirst: true },
    ];
  }
  return null;
}

/** The engagement directories of `root`: those under custom/ that hold an org/ folder. */
function engagements(root) {
  const custom = join(root, "custom");
  return existsSync(custom) ? readdirSync(custom).filter((d) => existsSync(join(custom, d, "org"))) : [];
}

/** The generated files that exist, as paths from the root: what this command may stage. */
export function generatedFiles(root) {
  const files = engagements(root).map((e) => `custom/${e}/kit-deps.json`);
  files.push("tests/INDEX.md", "docs/STRUCTURE.md");
  return files.filter((f) => existsSync(join(root, f)));
}

function stage(root) {
  const files = generatedFiles(root);
  if (files.length && existsSync(join(root, ".git"))) execFileSync("git", ["add", "--", ...files], { cwd: root });
}

function main(argv) {
  const steps = stepsFor(argv[0]);
  if (!steps) {
    console.error("\n  usage: npm run deps:record   |   npm run maps:refresh\n");
    return 2;
  }
  if (!existsSync(join(ROOT, "node_modules", "tsx"))) {
    console.error("\n  the dependencies are not installed: npm ci   (or: bash setup.sh --install-only, setup.cmd on Windows)\n");
    return 1;
  }
  for (const s of steps) {
    if (s.stageFirst) stage(ROOT);
    const r = spawnSync(process.execPath, s.args, { cwd: ROOT, env: { ...process.env, ...s.env }, encoding: "utf8", stdio: s.quiet ? "pipe" : "inherit" });
    if (r.status !== 0) {
      if (s.quiet) process.stderr.write(String(r.stdout ?? "") + String(r.stderr ?? ""));
      console.error(`\n  ✗ ${s.name} was not written (exit ${r.status}). Nothing after it was run.\n`);
      return 1;
    }
    console.log(`  ✓ ${s.name}`);
  }
  stage(ROOT);
  console.log(`  staged: ${generatedFiles(ROOT).join(", ")}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
