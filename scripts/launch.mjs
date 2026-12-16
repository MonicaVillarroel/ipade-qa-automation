#!/usr/bin/env node
// ══════════════════════════════════════════════════════════
// ── launch — start the tool, and be the thing that restarts it ──
// ══════════════════════════════════════════════════════════
//
//   npm run launch -- custom/<client>/org/<org>.json [--port 4331] [--no-install]
//
// Zone A, so it names NO client: the org config comes in as an argument. A launcher with an
// engagement path baked in is a launcher the next client's copy silently points at the wrong org.
//
// ── Why a launcher exists at all, rather than just `npm run serve` ──
//
// The Restart button. An engagement's scenarios and steps are loaded ONCE at startup, so every edit to
// them is invisible to a running server — which once produced a report describing code that no longer
// existed. And a process genuinely cannot restart ITSELF: it holds the port, and re-exec'ing while the
// socket is bound is a race whose failure mode is a tool that never comes back.
//
// So the server EXITS with code 75 and this loop starts it again. `rlm-app/src/server.ts` implements
// the other half: it refuses the button with a 501 unless `RLM_SUPERVISED=1`, because a Restart that
// silently does nothing is worse than one that says it cannot.
//
// 75 is `EX_TEMPFAIL` from sysexits — conventionally "try again", and far from the codes a crash
// produces, so a genuine failure can never be read as a restart request.
//
// ── Ported from launch.sh, which was macOS-only ──
//
// `lsof` and `pkill` do not exist on Windows, so the bash version could not run there at all. What
// carried a CONTRACT was ported; what was a convenience for a double-clicked `.command` file was
// dropped rather than translated:
//
//   dropped  kill / kill -9 / pkill      → the busy port is REPORTED with the command that frees it
//   dropped  sourcing ~/.zshrc           → that existed because a double-clicked window has no profile
//   dropped  `open <url>`                → the URL is printed; terminals make it clickable
//   dropped  trap INT TERM               → the exit-code check is the guarantee; the trap was cosmetic
//   dropped  "Press any key to close"    → that existed so a .command window would not vanish
//
// Killing was dropped on purpose, not for portability alone: a launcher that kills what it finds on a
// port will one day kill something else. Reporting it with the exact fix is the rule the doctor
// follows, and it keeps the decision with the person.
//
// ── Takeover (2026-09-24): killing came back, narrowly ──
//
// The objection above was "it will kill something else". So the launcher stops a server only when THREE
// things are true, each read from the server itself: `/api/health` answers with THIS checkout's digest
// (it is this project), it reports its own `pid` (the signal goes where the process said it lives — never
// to whatever `lsof` finds on the port), and it reports no run in flight (a takeover mid-run would leave
// records in an org with no cleanup — the same refusal the Restart button has). Anything else on the port
// is still reported, never touched. The effect is that a double-click on an already-running tool is a
// restart, which is what a person double-clicking means.
//
// `--status` lists what answers on the default port and the nine above it, so "how many are running,
// and which is mine" is a question with a command behind it.

import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExecutable, spawnCli } from "./lib/cli.mjs";
import { askHealth } from "./lib/health.mjs";
import { depsState, installDeps, npmCommand, withLocalTools } from "./lib/machine.mjs";
import { handoffFileFor, nextConfigAfterRestart } from "./lib/restart-handoff.mjs";

// `fileURLToPath`, never `new URL(...).pathname` — the latter yields `/C:/…` on Windows.
const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const RESTART_CODE = 75;
/**
 * This platform's own port, and it is deliberately NOT the one prior art uses.
 *
 * A QA engineer runs an engagement's tool and this template on the same machine, often at the same
 * time — one to work in, one to build. Sharing a default means the second one to start either fails to
 * bind or, worse, the browser opens on the FIRST one and every screen shows another project's org
 * while looking perfectly normal.
 *
 * That second outcome is not hypothetical: it is the failure `/api/health` exists for. The launcher's
 * original check probed by trying to BIND the port and read "already in use" as "our server is already
 * running", so any process on the port satisfied it — and a page from a different checkout came back.
 * Identity is now asked for and that mechanism stays; a distinct default means the question usually
 * does not have to be asked at all.
 */
const DEFAULT_PORT = 4331;

const argv = process.argv.slice(2);
const orgConfig = argv.find((a) => !a.startsWith("--") && a.endsWith(".json"));
const portAt = argv.indexOf("--port");
const port = portAt >= 0 ? Number(argv[portAt + 1]) : DEFAULT_PORT;
const url = `http://127.0.0.1:${port}`;
const statusOnly = argv.includes("--status");
// `--no-install`: start on what is installed, install nothing. `setup` always passes it, because setup owns
// installing and has already asked: a launcher that ran `npm install` on its own after the person answered
// "no" would turn that answer into a yes. Missing dependencies are then a refusal; stale ones a warning.
const noInstall = argv.includes("--no-install");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The refusal is a SAFETY property, not argument hygiene: an org config carries the write-gate
// permission and its stated reason, so there is deliberately no default org to fall back to.
// `--status` asks a question and starts nothing, so it needs no org.
if (!orgConfig && !statusOnly) {
  console.error("\n  usage: npm run launch -- custom/<client>/org/<org>.json [--port 4331]");
  console.error("         npm run launch -- --status [--port 4331]      what answers on this port and the nine above");
  console.error("  There is no default org: an org config carries the write-gate permission.\n");
  process.exit(2);
}
if (orgConfig && !existsSync(join(ROOT, orgConfig)) && !existsSync(orgConfig)) {
  console.error(`\n  org config not found: ${orgConfig}  (relative to ${ROOT})\n`);
  process.exit(1);
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`\n  --port must be a port number, got: ${argv[portAt + 1]}\n`);
  process.exit(2);
}

/**
 * The org THIS launch was asked for, read from the config so a server already on the port can be asked
 * whether it serves the same one.
 *
 * Only `org` is read. The rest of the file — the write gate, the auth method — is the server's business,
 * and reading it here would make the launcher a second validator. A config that is not JSON is reported
 * here, once, rather than by the server inside a restart loop.
 */
function requestedOrg() {
  const file = existsSync(join(ROOT, orgConfig)) ? join(ROOT, orgConfig) : orgConfig;
  try {
    const raw = JSON.parse(readFileSync(file, "utf-8"));
    return typeof raw?.org === "string" && raw.org ? raw.org : null;
  } catch (e) {
    console.error(`\n  org config is not valid JSON: ${orgConfig}\n  ${e.message}\n`);
    process.exit(1);
  }
}

/** Is the port free? `lsof` replaced by asking the OS to bind it, which works everywhere. */
const portFree = (p) =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => probe.close(() => resolve(true)));
    probe.listen(p, "127.0.0.1");
  });

/**
 * Is a server ANSWERING there, and is it this checkout's? Distinct from "the port is taken". Compared as
 * DIGESTS of the repo root rather than `package.json`'s name, because two clones of this template share a
 * name and two clones is exactly the case to tell apart. `org: null` says an older server could not be
 * asked WHICH org it serves; a server too old to report a pid cannot be taken over, only reported.
 * `lib/health.mjs` owns the question, so `setup` asks it identically.
 */
const answering = (p = port) => askHealth(p, ROOT);

/** `--status`: one line per port that answers, on `port` and the nine above it. Starts nothing. */
async function printStatus() {
  const rows = [];
  for (let p = port; p < port + 10; p++) {
    const a = await answering(p);
    if (a.who === "none") continue;
    rows.push(
      a.who === "ours"
        ? `  ${String(p).padEnd(6)} ours     org ${String(a.org ?? "?").padEnd(18)} pid ${String(a.pid ?? "?").padEnd(7)} ${a.supervised ? "supervised  " : "bare        "} in-flight ${a.inFlight}`
        : `  ${String(p).padEnd(6)} foreign  (answers, but not this project)`,
    );
  }
  console.log(`  ports ${port}–${port + 9}:`);
  console.log(rows.length ? rows.join("\n") : "  nothing answering");
  console.log("");
}

if (statusOnly) {
  await printStatus();
  process.exit(0);
}

/**
 * Are the installed dependencies missing, or older than what the manifest asks for? `lib/machine.mjs`
 * owns the answer (doctor and setup ask the same question). Restart cannot fix this one: the supervisor
 * re-runs the server, it never installs.
 */
const depsStale = () => depsState(ROOT) !== "ok";

/** npm of the Node running this launcher — see `npmCommand` for why not whatever PATH holds. */
const NPM = npmCommand();

/** The command that frees the port, per platform — never run for the user. */
const killHint = (p) =>
  process.platform === "win32"
    ? `netstat -ano | findstr :${p}    then    taskkill /F /PID <pid>`
    : `lsof -ti tcp:${p} -sTCP:LISTEN | xargs kill`;

console.log(`\n  RLM QA Tool\n  project  ${ROOT}\n  org      ${orgConfig}\n`);

// ── Who is on this port: us, someone else, or nobody ──
//
// Three states, not two, and the middle one is why. This used to ask only "is anything answering" and
// report "already running" on any reply — so a DIFFERENT checkout of this platform serving the same
// port satisfied it, the launcher started nothing, and the page that opened belonged to that other
// repository. Measured on this machine, not imagined.
//
// It matters more than it looks: the whole point of a template is one clone per client, and the default
// port is the same in every clone, so two of them running at once is the ordinary case rather than the
// edge. `--port` is the answer, and the launcher now says so instead of claiming success.
const asked = requestedOrg();
const { who, org: served, pid, inFlight } = await answering();

if (who === "ours" && inFlight > 0) {
  // THIS project's server, and it is writing to an org right now. A takeover here would leave that run's
  // records with no cleanup — the same refusal the Restart button gives. Reported, never forced.
  console.error(`  this project is already running at ${url}${served ? ` — serving org "${served}"` : ""},`);
  console.error(`  and ${inFlight} run(s) are in flight. Stopping it now would strand their records in the org.`);
  console.error("\n  Stop the run in the UI first (Stop cleans up), then launch again.\n");
  process.exit(1);
}

const takeoverable = who === "ours" && pid && pid !== process.pid && pid !== process.ppid;

if (who === "ours" && !takeoverable && served && asked && served !== asked) {
  // THIS repository's server, serving a DIFFERENT org, and too old to report a pid — so it cannot be
  // taken over, and it must not be called "already running" either. Measured: after switching org
  // configs the UI kept the previous org's profile, `/api/limits` answered 500 for an alias whose auth
  // had been revoked, and every message was accurate while none said the obvious thing. Refused BY NAME.
  console.error(`  this project is already running at ${url} — serving org "${served}", not "${asked}".`);
  console.error("  It will not switch on its own, and a second server here would fail to bind the port.");
  console.error(`\n  either:  stop it (Ctrl-C in its window), then run this launch again — or free the port: ${killHint(port)}`);
  console.error("      or:  switch the org in the running tool's header, if both are in this engagement");
  console.error(`      or:  run this org on its own port:  npm run launch -- ${orgConfig} --port ${port + 1}\n`);
  process.exit(1);
}

if (who === "ours" && !takeoverable) {
  // A server of this project too old to report its pid — before takeover existed. It cannot be stopped
  // safely from here (the pid would have to be guessed from the port, which is the thing this launcher
  // refuses to do), so the old behaviour stands: report, start nothing.
  console.log(`  already running at ${url}${served ? ` — serving org "${served}"` : ""}`);
  // Said out loud when the org could not be asked: a silent line here would read as "same org, checked".
  if (!served) console.log("  (this server predates org reporting, so it could not be asked WHICH org it serves)");
  console.log("  (this server predates takeover, so it cannot be stopped from here)");
  console.log("  To pick up code changes: press ↻ Restart in the header, or stop it (Ctrl-C) and launch again.");
  if (depsStale()) {
    console.log("\n  package.json has moved since the last install, and Restart will NOT install it.");
    console.log("  Stop the tool (Ctrl-C in its window) and launch again, or run: npm install");
  }
  console.log("");
  process.exit(0);
}

if (who === "ours") {
  // ── Takeover ──
  // This project, identified by its digest; its own pid, reported by itself; nothing in flight. Stopping
  // it and starting fresh is what a person re-launching means — and it covers the measured case where
  // the running server served a different org than the one now asked for: the old refusal made them
  // stop it by hand, which is the same action with an extra step.
  console.log(`  this project is already running at ${url}${served ? ` — serving org "${served}"` : ""} (pid ${pid}).`);
  if (served && asked && served !== asked) console.log(`  This launch serves "${asked}" — taking over.`);
  else console.log("  Taking over: stopping it and starting fresh (this doubles as a restart).");
  try {
    process.kill(pid, "SIGTERM");
  } catch (e) {
    if (e?.code !== "ESRCH") throw e; // already gone is fine; anything else is not ours to swallow
  }
  let freed = false;
  for (let i = 0; i < 40 && !(freed = await portFree(port)); i++) await sleep(250);
  if (!freed) {
    console.error(`\n  pid ${pid} was signalled, but port ${port} is still held after 10 s.`);
    console.error(`  free it with:  ${killHint(port)}\n`);
    process.exit(1);
  }
  console.log("  stopped.\n");
}

if (who === "foreign") {
  // Refused BY NAME rather than started anyway. Starting would fail on bind, and reporting "already
  // running" would point the user at somebody else's tool.
  console.error(`  port ${port} is answering, but it is NOT this project.`);
  console.error(`  something else is served there — another checkout, or another tool entirely.`);
  console.error(`\n  use a different port:  npm run launch -- ${orgConfig} --port ${port + 1}`);
  console.error(`  or free this one:      ${killHint(port)}\n`);
  process.exit(1);
}

// Not answering, but is the port held? Starting anyway would bury a bind error in the log.
if (!(await portFree(port))) {
  console.error(`  port ${port} is held by something that is not answering.`);
  console.error(`  free it with:  ${killHint(port)}\n`);
  process.exit(1);
}

if (NPM.cmd === "npm" && !resolveExecutable("npm")) {
  console.error("  npm is not on PATH. Install Node.js (which ships npm): https://nodejs.org\n");
  process.exit(1);
}

const deps = depsState(ROOT);
if (deps === "missing" && noInstall) {
  console.error("  the dependencies are not installed, and this launch was told not to install anything.");
  console.error("  Run setup again and answer yes, or install them yourself: npm ci\n");
  process.exit(1);
} else if (deps === "stale" && noInstall) {
  console.log("  ! package.json moved since the last install — starting on what is installed (nothing was installed).");
  console.log("    A dependency added since then may be missing in a run. To install it: run setup again and answer yes.\n");
} else if (deps !== "ok") {
  console.log(deps === "stale"
    ? "  package.json moved since the last install — running npm install…"
    : "  node_modules missing — installing the dependencies first…");
  const install = installDeps(ROOT, deps);
  if (install.status !== 0) {
    console.error("  installing the dependencies failed\n");
    process.exit(1);
  }
}

console.log(`  starting the server — open ${url}`);
console.log("  (Ctrl-C stops it; this window is the log)\n");

// ── Supervisor ────────────────────────────────────────────
//
// `npm run serve` rather than a direct `tsx` call, so package.json stays the single source of the
// serve command. MEASURED before relying on it (npm 11.6.2): `npm run --silent` forwards exit 75
// verbatim and prints no `npm ERR!` block. `scripts/launch.test.mjs` pins that, so a future npm
// cannot break Restart silently.
// THIS launcher's handoff file (`restart-handoff.mjs`): the server writes the config it is on there before it
// exits to be restarted, so ↻ Restart comes back on the sandbox the header was switched to — not on the one this
// launch started with. Port and pid in the name: a second launcher on another port never sees it.
const HANDOFF = handoffFileFor(port);
// `withLocalTools`: a Salesforce CLI that setup installed into the project (no writable global prefix) is
// on PATH for the server and everything it spawns, exactly as a global one would be.
const env = { ...withLocalTools(ROOT), RLM_SUPERVISED: "1", RLM_RESTART_CODE: String(RESTART_CODE), RLM_RESTART_HANDOFF: HANDOFF };
let currentConfig = orgConfig;

for (;;) {
  const run = spawnCli(
    NPM.cmd,
    [...NPM.pre, "run", "--silent", "serve", "--", currentConfig, "--port", String(port)],
    { cwd: ROOT, env, stdio: "inherit" },
  );

  if (run.notFound) {
    console.error("\n  could not run npm to start the server.\n");
    process.exit(1);
  }
  // Ctrl-C ends the loop because its code is not 75 — the exit-code check is the guarantee here,
  // which is why no signal handler is installed.
  if (run.status !== RESTART_CODE) {
    console.log(`\n  server stopped (exit ${run.status}).\n`);
    process.exit(run.status);
  }

  console.log("\n  restart requested from the UI — reloading scenarios, steps and the base…");
  const next = nextConfigAfterRestart(HANDOFF, currentConfig, ROOT);
  if (next.note) console.log(`  ${next.note}`);
  else if (next.config !== currentConfig) console.log(`  coming back on the org the tool was switched to: ${next.config}`);
  currentConfig = next.config;
  // The port needs a moment to be released, or the fresh process fails to bind and the tool does not
  // come back. Polled, not a flat sleep: a fast release should not cost a second, and a slow one must
  // not lose the restart.
  for (let i = 0; i < 20 && !(await portFree(port)); i++) await sleep(250);
  console.log("");
}
