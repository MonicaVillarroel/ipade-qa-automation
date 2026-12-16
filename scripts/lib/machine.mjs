// ══════════════════════════════════════════════════════════
// ── What this machine has, and how to install what it lacks ──
// ══════════════════════════════════════════════════════════
//
// ONE place for the machine half of onboarding — Node, the dependencies, the Salesforce CLI, the tool's own
// Chromium. Three scripts ask these questions: `doctor` (look only), `setup` (look, then install on a yes)
// and `launch` (starts; installs dependencies only when run on its own). They used to ask them separately,
// and two copies of "are the dependencies installed" had already disagreed: doctor said yes whenever
// `node_modules` existed, while launch knew that a manifest newer than the install means NO.
//
// Zero dependencies, plain ESM — every caller must run BEFORE `npm install`, which is exactly the state
// half of these checks exist to report.
//
// ── What is installed goes INTO THE PROJECT, never into the machine ──
//
// A working install that already exists — a Node on PATH, an sf anywhere — is used as it is. What is missing
// is installed inside this clone: Node into `.node-runtime/` (by setup.sh / setup.ps1), the Salesforce CLI
// into `.sf-cli/`, the browser into Playwright's own cache. Nothing global is written, so nothing another
// project on the machine relies on can change, and "no administrator password" holds without exceptions.
// The rule was measured into existence: an earlier version installed sf with `npm install --global`, and on
// a machine whose working sf sat outside PATH that UPGRADED the CLI other projects used.
//
// ── Every install goes through the npm of THE NODE RUNNING THIS FILE ──
//
// Never `npm` from PATH when it can be avoided. A machine whose only Node is the one in `.node-runtime/` has
// that Node on PATH only inside the setup window, and a PATH can hold an npm that belongs to a different
// Node than the one running the tool. Every Node distribution ships npm beside it; `npmCommand()` finds it.

import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveExecutable, spawnCli } from "./cli.mjs";

/**
 * The Node floor. MUST equal the major in package.json `engines.node` — this file cannot read it through
 * a dependency (it runs before `npm install`), so the two are pinned by `machine.test.mjs` instead of by
 * memory. `setup.sh` / `setup.ps1` read `engines.node` themselves, so the floor has no third copy.
 */
export const NODE_FLOOR = 24;

/** The one command a person runs, per platform — named in every "fix" that needs it. */
export const SETUP_COMMAND =
  process.platform === "win32" ? "scripts\\setup.cmd" : "bash scripts/setup.sh";

/** Where setup installs the Salesforce CLI when no working one exists. Project-local and gitignored. */
export const LOCAL_SF_DIR = ".sf-cli";

const localSfBin = (root) => join(root, LOCAL_SF_DIR, "node_modules", ".bin");

// ── Finding what already exists ──────────────────────────────

/**
 * npm's global bin directory, or null — READ ONLY: it is searched for an sf that already exists there,
 * never written to. `<prefix>/bin`, or the prefix itself on Windows. Asked of npm, because the prefix is
 * configuration (`~/.npmrc` may move it anywhere, including off PATH). Once per process: it is a spawn.
 */
let globalBinCache;
export function npmGlobalBin(root) {
  if (globalBinCache !== undefined) return globalBinCache;
  const prefix = npmGlobalPrefix(root);
  globalBinCache = prefix ? (process.platform === "win32" ? prefix : join(prefix, "bin")) : null;
  return globalBinCache;
}

/**
 * npm's global prefix, or null when it cannot be known.
 *
 * npm REDACTS its own output: any UUID-shaped run of characters (the shape of a legacy npm token) is
 * printed as `***`, path segments included. Measured: a prefix under a directory named by a UUID came back
 * as a path that exists nowhere. A redacted answer is never used as a path; `npm_config_prefix`, when npm
 * was steered by it, is the same value unredacted. Otherwise null — "no global bin to search".
 */
function npmGlobalPrefix(root) {
  const r = runNpm(["prefix", "--global"], { cwd: root, encoding: "utf-8" });
  const answer = String(r.stdout ?? "").trim();
  if (r.status !== 0 || !answer) return null;
  if (!answer.includes("***")) return answer;
  const fromEnv = process.env.npm_config_prefix ?? process.env.NPM_CONFIG_PREFIX;
  return fromEnv && existsSync(fromEnv) ? fromEnv : null;
}

const pathKey = (env) => Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";

/**
 * `env` with the tool directories PATH may lack AFTER it — npm's global bin, the project-local CLI folder, and
 * the directory of the Node running this — only the ones that exist. After, never before: what the person's
 * own PATH already holds is their working install and wins; the project's `.sf-cli/` is only ever reached
 * when nothing else answers. The Node directory is there because `sf` is a Node script (`#!/usr/bin/env
 * node`): measured, an sf found off PATH still "would not run" when the only Node was the one `.node-runtime`
 * holds. `globalBin` is injectable so a test can rule the real one out.
 */
export function withLocalTools(root, env = process.env, { globalBin = npmGlobalBin(root) } = {}) {
  const key = pathKey(env);
  const current = String(env[key] ?? "").split(delimiter).filter(Boolean);
  const extra = [globalBin, localSfBin(root), dirname(process.execPath)].filter((d) => d && existsSync(d) && !current.includes(d));
  if (!extra.length) return env;
  return { ...env, [key]: [...current, ...extra].join(delimiter) };
}

/** True when `dir` is on the PATH of `env` — so a caller can say "installed, but not on your PATH". */
export function onPath(dir, env = process.env) {
  return String(env[pathKey(env)] ?? "").split(delimiter).includes(dir);
}

// ── npm ──────────────────────────────────────────────────────

/**
 * How to run npm: the `npm-cli.js` beside the running Node, or `npm` from PATH when no such file exists
 * (a Node built without npm — rare, and then PATH is all there is).
 *
 * Layout per distribution: Windows `<dir>\node.exe` + `<dir>\node_modules\npm`; everything else
 * `<prefix>/bin/node` + `<prefix>/lib/node_modules/npm`. Homebrew follows the second form.
 */
export function npmCommand(execPath = process.execPath, platform = process.platform) {
  const dir = dirname(execPath);
  const cli = join(platform === "win32" ? dir : join(dir, "..", "lib"), "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(cli) ? { cmd: execPath, pre: [cli] } : { cmd: "npm", pre: [] };
}

/** Run npm synchronously through `npmCommand()`. Same result shape as `spawnCli`. */
export function runNpm(args, options = {}) {
  const { cmd, pre } = npmCommand();
  return spawnCli(cmd, [...pre, ...args], options);
}

// ── Dependencies ─────────────────────────────────────────────

/**
 * "missing" | "stale" | "ok".
 *
 * `stale` is the case a bare `existsSync(node_modules)` cannot see: a dependency added to package.json
 * after the last install. Starting then produced an import error inside a run, which read like a bug in
 * the run. `node_modules/.package-lock.json` is npm's own record of what it last installed, so comparing
 * mtimes asks exactly "has the manifest moved since the install".
 */
export function depsState(root) {
  const stamp = join(root, "node_modules", ".package-lock.json");
  if (!existsSync(join(root, "node_modules")) || !existsSync(stamp)) return "missing";
  const installedAt = statSync(stamp).mtimeMs;
  const moved = ["package-lock.json", "package.json"].some((f) => {
    const p = join(root, f);
    return existsSync(p) && statSync(p).mtimeMs > installedAt;
  });
  return moved ? "stale" : "ok";
}

/**
 * Install the dependencies. `npm ci` on a fresh clone — exactly the lockfile, and the lockfile is never
 * rewritten, so a colleague's clone does not turn dirty on its first run. `npm install` when the manifest
 * moved: that is somebody who changed package.json, and `ci` would refuse their out-of-sync lockfile.
 */
export function installDeps(root, state = depsState(root), options = {}) {
  const ci = state === "missing" && existsSync(join(root, "package-lock.json"));
  return runNpm([ci ? "ci" : "install", "--no-audit", "--no-fund"], { cwd: root, stdio: "inherit", ...options });
}

// ── Salesforce CLI ───────────────────────────────────────────

/**
 * Where `sf` is — on PATH, in npm's global bin, or in the project's `.sf-cli/` — or null. Null is the ONLY
 * state in which `setup` installs it: an existing CLI, wherever it sits, is used and never replaced.
 */
export function findSf(root, env = process.env, opts = {}) {
  return resolveExecutable("sf", withLocalTools(root, env, opts));
}

/** Install the Salesforce CLI into `.sf-cli/` in this project. Never global — see the header. */
export function installSf(root, options = {}) {
  return runNpm(["install", "--prefix", LOCAL_SF_DIR, "@salesforce/cli", "--no-audit", "--no-fund"], {
    cwd: root,
    stdio: "inherit",
    ...options,
  });
}

// ── The tool's Chromium ──────────────────────────────────────
//
// Asked of the project's OWN Playwright, because only it knows which browser build it drives: a cache
// directory named `chromium-*` proves nothing — measured, an empty `chromium-obsolete-empty` left behind by
// another project read as "installed". So the probe asks Playwright for the executable this version
// expects, checks it exists, and then STARTS it headless and closes it — the very call the persona switch
// makes (`chromium.launch({ headless: true })`), which also needs Playwright's separate headless shell.
// A browser that is on disk but cannot start is a different finding from one that is absent.

const BROWSER_PROBE = `
import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
const out = { version: null };
try { out.version = createRequire(process.cwd() + "/")("playwright/package.json").version; } catch {}
const exe = chromium.executablePath();
out.present = Boolean(exe) && existsSync(exe);
if (out.present) {
  try {
    const b = await chromium.launch({ headless: true, timeout: 30000 });
    await b.close();
    out.started = true;
  } catch (e) {
    out.started = false;
    const msg = String(e && e.message || e);
    out.absent = /Executable doesn't exist/i.test(msg);
    out.error = msg.split("\\n").find((l) => l.trim()) ?? "unknown error";
  }
}
console.log(JSON.stringify(out));
`;

/**
 * The tool's Chromium: `{ state, version?, error? }` where state is
 *   "ok"        Playwright's own browser exists and started headless
 *   "missing"   this Playwright version's browser (or its headless shell) is not installed
 *   "broken"    it exists but would not start — reinstalling will not fix that, so nothing is offered
 *   "unchecked" Playwright itself is not installed yet, so its browser cannot be asked about
 */
export function checkBrowser(root, env = process.env) {
  if (!existsSync(join(root, "node_modules", "playwright", "package.json"))) return { state: "unchecked" };
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", BROWSER_PROBE], {
    cwd: root,
    env,
    encoding: "utf-8",
    timeout: 90_000,
  });
  let out = null;
  try {
    out = JSON.parse(String(r.stdout ?? "").trim().split("\n").pop() ?? "");
  } catch {
    // no parseable answer — reported as broken below, with what the probe printed
  }
  if (!out) return { state: "broken", error: String(r.stderr || r.error?.message || "the browser probe gave no answer").trim().split("\n")[0] };
  if (!out.present || out.absent) return { state: "missing", version: out.version };
  return out.started ? { state: "ok", version: out.version } : { state: "broken", version: out.version, error: out.error };
}

/** `playwright install chromium` with THIS Node and the project's own Playwright — never npx from PATH. */
export function installBrowser(root, options = {}) {
  const cli = join(root, "node_modules", "playwright", "cli.js");
  if (!existsSync(cli)) return { status: 1, notFound: true };
  return spawnCli(process.execPath, [cli, "install", "chromium"], { cwd: root, stdio: "inherit", ...options });
}

/** What a missing browser costs — the same sentence wherever it is said, because it was once said wrong. */
export const NO_BROWSER_COST =
  "UI tests AND every run as a persona role cannot run (Login As switches users in this browser, for API steps too); API tests as yourself can";

// ── The checks ───────────────────────────────────────────────

/**
 * The machine rungs, in order. Each is `{ id, level, text, fix, install? }`:
 *   level    "ok" | "warn" | "fail" — warn never blocks a start; fail does
 *   fix      the exact command a person runs by hand, always present when level is not "ok"
 *   install  a short label when `setup` can install it on a yes; absent when it cannot
 *
 * The browser is a WARNING, never a failure: the tool starts and API tests as yourself run without it. But
 * a warning is not "ready" — `NO_BROWSER_COST` says what it blocks, and callers must not report the persona
 * roles ready while this rung is not ok.
 */
export function machineChecks(root, env = process.env, opts = {}) {
  const rungs = [];

  const major = Number.parseInt(process.versions.node.split(".")[0], 10);
  rungs.push(
    major >= NODE_FLOOR
      ? { id: "node", level: "ok", text: `node v${process.versions.node}` }
      : {
          id: "node",
          level: "fail",
          text: `node v${process.versions.node} is too old — ${NODE_FLOOR}+ required`,
          fix: `${SETUP_COMMAND}   (installs Node ${NODE_FLOOR} into this project; or by hand: https://nodejs.org)`,
        },
  );

  const deps = depsState(root);
  rungs.push(
    deps === "ok"
      ? { id: "deps", level: "ok", text: "dependencies installed" }
      : deps === "missing"
        ? { id: "deps", level: "fail", text: "dependencies are not installed", fix: "npm ci", install: "the project's dependencies (npm ci, a few minutes the first time)" }
        : { id: "deps", level: "warn", text: "package.json moved since the last install", fix: "npm install", install: "the dependencies package.json now asks for (npm install)" },
  );

  const sfPath = findSf(root, env, opts);
  if (sfPath) {
    // A resolved path proves the file EXISTS; only running it proves it works — and on Windows `sf` is a
    // .cmd shim a direct spawn cannot run, which is what spawnCli's ladder is for.
    const v = spawnCli("sf", ["--version"], { encoding: "utf-8", env: withLocalTools(root, env, opts) });
    const line = String(v.stdout ?? "").trim().split("\n")[0] ?? "";
    const where = sfPath.startsWith(join(root, LOCAL_SF_DIR))
      ? ` (in this project's ${LOCAL_SF_DIR} — the tool uses it; a terminal of your own does not see it)`
      : onPath(dirname(sfPath), env)
        ? ""
        : ` (in ${dirname(sfPath)}, which is not on PATH — the tool finds it; add it to PATH to use sf in a terminal)`;
    // A CLI that exists but will not run is REPORTED, never reinstalled: replacing a tool other projects on
    // the machine use is not this script's decision. No `install` on that rung, on purpose.
    rungs.push(
      v.status === 0 && line
        ? { id: "sf", level: "ok", text: `sf CLI ${line.split(" ")[0]}${where}` }
        : { id: "sf", level: "warn", text: `sf CLI found at ${sfPath} but would not run`, fix: "reinstall it yourself (npm install --global @salesforce/cli) — this tool will not replace it" },
    );
  } else {
    rungs.push({
      id: "sf",
      level: "fail",
      text: "the Salesforce CLI is not installed — the tool cannot sign in to any org without it",
      fix: `npm install --prefix ${LOCAL_SF_DIR} @salesforce/cli   (what setup does: into this project, nothing global)`,
      install: "the Salesforce CLI (sf), into this project's .sf-cli folder",
    });
  }

  const b = checkBrowser(root, env);
  const pw = b.version ? `Playwright ${b.version}` : "Playwright";
  rungs.push(
    b.state === "ok"
      ? { id: "browser", level: "ok", text: `the tool's Chromium starts (${pw}) — UI tests and persona-role runs can run` }
      : b.state === "unchecked"
        ? {
            id: "browser",
            level: "warn",
            text: `the tool's Chromium — checked once the dependencies are installed. Without it, ${NO_BROWSER_COST}`,
            fix: "npm run ui:install   (after the dependencies)",
            install: "the tool's Chromium, if this Playwright version's build is missing (~150 MB, once)",
          }
        : b.state === "missing"
          ? {
              id: "browser",
              level: "warn",
              text: `the Chromium ${pw} needs is not installed — ${NO_BROWSER_COST}`,
              fix: "npm run ui:install",
              install: `the tool's Chromium for ${pw} (~150 MB, once)`,
            }
          : {
              id: "browser",
              level: "warn",
              text: `the tool's Chromium is installed but did not start: ${b.error} — ${NO_BROWSER_COST}`,
              fix: "read the error above; reinstalling the same build will not change it",
            },
  );

  return rungs;
}

/** The rungs `setup` would install, in the order it installs them — the browser after the dependencies. */
export function installPlan(rungs) {
  return rungs.filter((r) => r.level !== "ok" && r.install);
}

/**
 * What declining costs — said before the tool starts or refuses to, so "no" is an informed answer.
 * `canStart` is false when a declined item is one the tool cannot run without.
 */
export function declinedNote(plan) {
  const blocking = plan.filter((p) => p.level === "fail" && (p.id === "deps" || p.id === "sf"));
  const lines = [];
  for (const p of plan) {
    if (p.id === "deps") lines.push(p.level === "fail" ? "Without the dependencies the tool cannot start." : "The tool starts on the dependencies it has (nothing is installed); a dependency added since may be missing in a run.");
    if (p.id === "sf") lines.push("Without the Salesforce CLI the tool cannot sign in to any org.");
    if (p.id === "browser") lines.push(`Without the browser, ${NO_BROWSER_COST}.`);
  }
  return { canStart: blocking.length === 0, lines };
}

/**
 * Is an answer to `[Y/n]` a yes? Enter alone is yes, and so is anything starting with y. NO answer —
 * Ctrl-C or end of input at the prompt, which `ask` returns as null — is a no: it must never collapse into
 * the empty string that Enter produces.
 */
export function isYes(answer) {
  if (answer === null || answer === undefined) return false;
  const a = String(answer).trim().toLowerCase();
  return a === "" || a.startsWith("y");
}

/** package.json `engines.node` as a major number, or null — for the contract test and nothing else. */
export function enginesNodeMajor(root) {
  try {
    const m = String(JSON.parse(readFileSync(join(root, "package.json"), "utf-8")).engines?.node ?? "").match(/(\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}
