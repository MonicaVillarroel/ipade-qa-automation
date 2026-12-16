// ══════════════════════════════════════════════════════════════════════
// ── local-tools — the project's own Node and sf CLI, for every command ─
// ══════════════════════════════════════════════════════════════════════
//
// `setup` installs what a machine lacks INTO the project: a Salesforce CLI under `.sf-cli/` when the global
// npm folder is not writable, and (through setup.sh / setup.ps1) a Node under `.node-runtime/`. `setup`,
// `doctor` and `launch` found those through `withLocalTools`; every other command called a bare `sf` with
// the PATH it inherited, so on such a machine doctor said "ready" and `org:add`, `discover` and every test
// failed to find the CLI.
//
// This file is loaded before every npm entry point (`--import ./scripts/lib/local-tools.mjs` in
// package.json; `local-tools.contract.test.mjs` holds that for every script). It changes `process.env` of the
// command's own process, so the engine's bare `sf` and every child process the command starts resolve the
// same tools. Nothing is changed when the person's own PATH already holds everything: their install wins,
// the project's folders are added AFTER it (`withLocalTools` says why).
//
// npm's global bin is not asked for here: that is a spawn of npm, paid by every command for a case `setup`
// and `doctor` already handle and report.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { guardEntry } from "./entry-guard.mjs";
import { withLocalTools } from "./machine.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Put the project's tool folders on the PATH of `env`, in place. Returns the folders added. */
export function applyLocalTools(root = ROOT, env = process.env) {
  const out = withLocalTools(root, env, { globalBin: null });
  if (out === env) return [];
  const key = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const before = new Set(String(env[key] ?? "").split(process.platform === "win32" ? ";" : ":"));
  env[key] = out[key];
  return String(out[key]).split(process.platform === "win32" ? ";" : ":").filter((d) => d && !before.has(d));
}

// Before anything else of the command: a reference example is never its target (entry-guard.mjs).
guardEntry();
applyLocalTools();
