#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── setup — ONE command from a fresh clone to the tool in the browser ──
// ══════════════════════════════════════════════════════════════════════
//
//   bash scripts/setup.sh                macOS / Linux — makes sure Node is there, then runs this file
//   scripts\setup.cmd                    Windows — the same, through setup.ps1 (prepared, not yet verified there)
//   npm run setup                        when Node is already installed
//
//   … --check                look only: what this machine has and lacks (the doctor) — installs nothing
//   … --yes                  install what is missing without asking
//   … --ask                  ask even without a terminal, reading the answers from stdin (scripted runs, tests)
//   … --install-only         install what is missing, start nothing
//   … <org.json>             start on this org config instead of asking which one
//   … --port <n>             start on this port (default: the launcher's)
//   … --no-open              do not open the browser
//
// The same command every day: nothing is installed again once it is there, so a second run is just a
// start. Order of work:
//
//   1. the machine — Node, dependencies, sf CLI, the tool's Chromium (`lib/machine.mjs`, shared with doctor)
//   2. what is missing — LISTED first, installed only on ONE yes for the whole list (Enter = yes). Into this
//      project, except the browser for UI tests: Playwright keeps it in its cache in the user's folder
//   3. which org — the only config there is, or a numbered choice
//   4. start — `launch.mjs --no-install` does the starting (port identity, takeover, Restart); this file
//      opens the browser only once THE STARTED server answers, and says what to do first in it
//
// ── This file owns installing; the launcher it starts installs nothing ──
//
// A "no" here must stay a no. The launcher, run on its own, installs stale dependencies before starting — so
// it is always started from here with `--no-install`. Measured before this rule: answering "no" to stale
// dependencies, then watching the launcher run `npm install` anyway.
//
// ── A run with no terminal installs nothing unless told to ──
//
// Prior art installed silently whenever stdin was not a terminal. Here that takes `--yes`: a change to a
// machine needs an answer, and "nobody could be asked" is not one. `--ask` reads answers from stdin instead.
//
// ── Why this one opens the browser when launch.mjs deliberately does not ──
//
// launch dropped `open <url>` because it is also the thing a developer re-runs all day, where a new tab each
// time is noise. This is the command for a person who has never seen the tool: the page opening IS the
// confirmation that it worked. `--no-open` turns it off.
//
// Zone A: no engagement is named here. The org config is an argument or a choice among what the clone has.

import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { askHealth, isTheStartedServer } from "./lib/health.mjs";
import {
  NO_BROWSER_COST,
  SETUP_COMMAND,
  checkBrowser,
  declinedNote,
  installBrowser,
  installDeps,
  installPlan,
  installSf,
  isYes,
  machineChecks,
  withLocalTools,
} from "./lib/machine.mjs";
import { EXAMPLE_ENGAGEMENT, isOrgConfigFile } from "./lib/org-configs.mjs";

// `fileURLToPath`, never `new URL(...).pathname` — the latter yields `/C:/…` on Windows.
const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const DEFAULT_PORT = 4331; // launch.mjs's default — passed explicitly so this file knows where to look

const argv = process.argv.slice(2);
const checkOnly = argv.includes("--check");
const assumeYes = argv.includes("--yes");
const installOnly = argv.includes("--install-only");
const noOpen = argv.includes("--no-open");
const configArg = argv.find((a) => !a.startsWith("--") && a.endsWith(".json"));
const portAt = argv.indexOf("--port");
const port = portAt >= 0 ? Number(argv[portAt + 1]) : DEFAULT_PORT;
const interactive = Boolean(process.stdin.isTTY) || argv.includes("--ask");

const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const G = c(32), R = c(31), Y = c(33), B = c(1), D = c(2);
const mark = { ok: G("✓"), warn: Y("!"), fail: R("✗") };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`\n  --port must be a port number, got: ${argv[portAt + 1]}\n`);
  process.exit(2);
}

// One reader for every question. Ctrl-C or end of input at a prompt is "no answer", returned as null —
// never as the empty string Enter gives. With --ask, give the answers a script needs on one line each.
let rl = null;
let inputEnded = false;
async function ask(question) {
  if (inputEnded) return null;
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.once("close", () => (inputEnded = true));
  }
  try {
    return await rl.question(question);
  } catch {
    console.log("");
    return null;
  }
}
const closeAsk = () => rl?.close();

// ── --check: the doctor, with this Node ──
//
// Not `npm run doctor`: on a machine whose Node lives only in `.node-runtime`, npm may not be on PATH
// outside the setup window, and the doctor needs none.
if (checkOnly) {
  const child = spawn(process.execPath, [join(ROOT, "scripts", "doctor.mjs"), ...(configArg ? [configArg] : [])], {
    cwd: ROOT,
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 1));
} else {
  await main();
}

async function main() {
  console.log(`\n${B("RLM QA Tool — setup")}\n  ${D(ROOT)}\n`);

  // ── 1. The machine ──
  let rungs = machineChecks(ROOT);
  for (const r of rungs) console.log(`  ${mark[r.level]} ${r.text}`);
  const node = rungs.find((r) => r.id === "node");
  if (node.level === "fail") {
    // setup.sh / setup.ps1 install Node before this file runs; reaching here means it was run directly.
    console.log(R(B(`\n  Node is too old to go on. Run ${SETUP_COMMAND} — it installs Node into this project first.\n`)));
    process.exit(1);
  }

  // ── 2. What is missing — listed, then installed on a yes ──
  const plan = installPlan(rungs);
  let consented = true;
  if (plan.length) {
    console.log(`\n  ${B("Missing on this machine")} ${D("— one yes covers the whole list. Into this project, except the test browser (Playwright's cache in your user folder); nothing global, no administrator password:")}`);
    for (const p of plan) console.log(`    • ${p.install}`);
    if (assumeYes) {
      console.log(D("  --yes: installing without asking"));
    } else if (!interactive) {
      // See the header: no terminal is not consent.
      console.log(Y(`\n  No terminal to answer in, so nothing was installed. Run it in a terminal, or add --yes.\n`));
      process.exit(1);
    } else {
      consented = isYes(await ask(`  Install now? [Y/n] `));
    }
    if (!consented) {
      console.log(Y(`\n  Nothing installed. When ready, run the same command again: ${SETUP_COMMAND}`));
      const note = declinedNote(plan);
      for (const l of note.lines) console.log(note.canStart ? D(`  ${l}`) : R(B(`  ${l}`)));
      if (!note.canStart || installOnly) {
        console.log("");
        closeAsk();
        process.exit(note.canStart ? 0 : 1);
      }
      console.log(D("  The tool starts anyway, on what is installed — the launcher installs nothing either."));
    }
  }

  if (consented && plan.length) {
    for (const p of plan) {
      // The browser is asked about AGAIN here: before the dependencies were in, Playwright could not say which
      // build it needs, so "missing" may have been "unchecked". Installed only if this version's build is absent.
      if (p.id === "browser") {
        const now = checkBrowser(ROOT);
        if (now.state === "ok") continue;
        if (now.state === "broken") {
          console.log(Y(`\n  The tool's Chromium is on disk but did not start: ${now.error}`));
          console.log(D("  Reinstalling the same build will not change that, so it was left as it is."));
          continue;
        }
      }
      console.log(`\n  ${D(`installing ${p.install}…`)}\n`);
      const r = p.id === "deps" ? installDeps(ROOT) : p.id === "sf" ? installSf(ROOT) : installBrowser(ROOT);
      if (r.status !== 0) {
        console.log(R(B(`\n  Installing ${p.install} failed (exit ${r.status}).`)));
        console.log(`    ${D("most often:")} the network — a company proxy or VPN blocks the download; check it, then run ${SETUP_COMMAND} again`);
        console.log(`    ${D("by hand:")} ${p.fix}`);
      }
    }
    // Asked again, never assumed: an install that exits 0 without the thing on disk is still a "no".
    console.log(`\n  ${B("After installing:")}`);
    rungs = machineChecks(ROOT);
    for (const r of rungs) console.log(`  ${mark[r.level]} ${r.text}`);
  }

  const blocking = rungs.filter((r) => r.level === "fail");
  if (blocking.length) {
    console.log(R(B(`\n  Cannot start yet — fix the ✗ above (${blocking.map((r) => r.id).join(", ")}), then run ${SETUP_COMMAND} again.`)));
    for (const r of blocking) console.log(`    ${D("by hand:")} ${r.fix}`);
    console.log("");
    closeAsk();
    process.exit(1);
  }
  const browserReady = rungs.find((r) => r.id === "browser")?.level === "ok";
  if (installOnly) {
    console.log(G(B(`\n  Installed — nothing was started. Next: npm run setup:state (it names the next step; where set-up installed Node into this folder: bash tool.sh setup:state, on Windows tool.cmd setup:state)`)));
    if (!browserReady) console.log(Y(`  Not ready for persona roles: ${NO_BROWSER_COST}.`));
    console.log("");
    closeAsk();
    process.exit(0);
  }

  // ── 3. Which org ──
  const config = configArg ?? (await chooseConfig());
  closeAsk();
  if (!config) process.exit(1);

  // ── 4. Start ──
  await start(config, browserReady);
}

/** Every real org config in the clone, as repo-relative paths — the worked example's never counts. */
function orgConfigs() {
  const found = [];
  let engagements = [];
  try {
    engagements = readdirSync(join(ROOT, "custom"), { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== EXAMPLE_ENGAGEMENT);
  } catch {
    return found;
  }
  for (const e of engagements) {
    try {
      for (const f of readdirSync(join(ROOT, "custom", e.name, "org")).filter(isOrgConfigFile).sort()) {
        found.push(`custom/${e.name}/org/${f}`);
      }
    } catch {
      // an engagement with no org/ yet has nothing to start on
    }
  }
  return found;
}

async function chooseConfig() {
  const configs = orgConfigs();
  if (!configs.length) {
    console.log(Y(B("\n  No org to start on yet — this clone has no org config.")));
    console.log(`    ${D("next:")} sf org login web -a <your-alias>   then   npm run org:add -- <engagement> --alias <your-alias>\n`);
    return null;
  }
  if (configs.length === 1) return configs[0];
  console.log(`\n  ${B("Which org?")}`);
  configs.forEach((cfg, i) => console.log(`    ${i + 1}. ${cfg}`));
  if (!interactive) {
    console.log(Y(`\n  No terminal to answer in — name one:  ${SETUP_COMMAND} ${configs[0]}\n`));
    return null;
  }
  const a = await ask(`  Number [1]: `);
  if (a === null) return null;
  const n = a.trim() === "" ? 1 : Number(a.trim());
  if (!Number.isInteger(n) || n < 1 || n > configs.length) {
    console.log(Y(`\n  "${a.trim()}" is not one of 1–${configs.length}. Run it again, or name one:  ${SETUP_COMMAND} ${configs[0]}\n`));
    return null;
  }
  return configs[n - 1];
}

/** The `org` a config names — what the started server must report before the browser opens on it. */
function orgOf(config) {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, config), "utf-8"));
    return typeof raw?.org === "string" && raw.org ? raw.org : null;
  } catch {
    return null; // the launcher reports an unreadable config itself, once
  }
}

function openBrowser(url) {
  if (noOpen) return;
  try {
    const [cmd, args] =
      process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
    spawn(cmd, args, { stdio: "ignore", detached: true }).unref();
  } catch {
    // the URL is printed anyway
  }
}

function sayRunning(url, browserReady) {
  openBrowser(url);
  console.log(G(B(`\n  ✓ the tool is running — ${url}`)));
  console.log(`    ${D("next:")} sign in as YOURSELF only, once per sandbox: Run as → Org user → Connect…`);
  console.log(`    ${D("      ")} the persona roles need no sign-in of their own — the tool reaches them with Login As from your user`);
  if (!browserReady) console.log(Y(`    ! not ready for persona roles yet: ${NO_BROWSER_COST} — run ${SETUP_COMMAND} again and say yes to the browser`));
  console.log(`    ${D("stop it:")} Ctrl-C in this window — press Stop in the tool first if a test is running\n`);
}

async function start(config, browserReady) {
  const url = `http://127.0.0.1:${port}`;
  const org = orgOf(config);
  // Whatever holds the port BEFORE the launcher runs. If it is this project's server, the launcher may take it
  // over — and in the moment before it stops, the old one still answers. It must not be mistaken for the new one.
  const before = await askHealth(port, ROOT, 1500);
  const previousPid = before.who === "ours" ? before.pid : null;

  console.log(`\n  ${D(`starting on ${config} — the log follows in this window`)}`);
  // Ctrl-C reaches the launcher and the server too; this process waits for them to finish rather than dying
  // first and leaving their output to a closed parent.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {});
  const child = spawn(process.execPath, [join(ROOT, "scripts", "launch.mjs"), config, "--port", String(port), "--no-install"], {
    cwd: ROOT,
    stdio: "inherit",
    env: withLocalTools(ROOT),
  });
  let exited = null;
  child.on("exit", (code) => (exited = code ?? 1));

  // Opened only on THE STARTED server: this checkout, this org, supervised, a new pid. A foreign server on the
  // port, or this project's old one mid-takeover, is never announced — the launcher says what it found.
  let announced = false;
  for (let i = 0; i < 180 && exited === null; i++) {
    if (isTheStartedServer(await askHealth(port, ROOT, 1500), { org, previousPid })) {
      sayRunning(url, browserReady);
      announced = true;
      break;
    }
    await sleep(500);
  }
  await new Promise((r) => (exited !== null ? r() : child.on("exit", r)));
  // The launcher exits 0 without starting anything when this project's server is already up and cannot be
  // taken over. Announce THAT server only if it is the one asked for — never on a bare "something answered".
  if (!announced && exited === 0) {
    const h = await askHealth(port, ROOT, 1500);
    if (h.who === "ours" && h.org === org) sayRunning(url, browserReady);
  }
  process.exit(exited ?? 0);
}
