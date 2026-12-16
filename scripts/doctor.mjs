#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── doctor — can THIS machine run a test, and what is missing? ─────────
// ══════════════════════════════════════════════════════════════════════
//
// A ladder of rungs, each one checked and each FAILING rung printing the exact command that fixes it.
// Harvested from the shipped CPQ plugin's connect check, whose rule is the part worth keeping: *never
// report a problem without the command that resolves it* — a colleague reading "auth failed" has to go
// and ask; one reading `sf org login web -a myorg` does not.
//
// Read-only and offline except the last two rungs, which ask the org. Safe to run any time.
//
//   npm run doctor                                    prerequisites only
//   npm run doctor -- custom/<c>/org/<o>.json     also the org and its auth
//   node scripts/doctor.mjs --offline --json          the rungs that ask NOTHING of an org, as one JSON
//                                                     document
//
// ── `--offline` and `--json` exist so another command can REUSE these rungs instead of copying them ──
//
// A command that must say whether the machine is ready and must never touch an org needs exactly these
// rungs, and a second copy of them would drift from this one on the first edit. So doctor can be asked for
// its offline half, as data: `--offline` skips every rung that asks an org and says so (a rung that did
// not run is reported as not run, never as passed); `--json` prints the rungs and nothing else.
//
// ── Why this is Node and not bash ──
//
// It was `doctor.sh`, which cannot run on Windows — and doctor is the FIRST command a new machine
// runs, so a doctor that needs a working environment to tell you your environment is broken is the one
// script that must not have prerequisites. It has none: plain Node, no dependencies, and it works
// before `npm install`, which is exactly the state rung 2 exists to report.
//
// Three things the bash version got wrong on Windows, all fixed here:
//
//   `command -v sf`             does not exist on Windows → resolveExecutable (PATH × PATHEXT)
//   the browser directory       only ~/Library/Caches and ~/.cache were checked, so it reported
//                               "no browser" on Windows even with one installed
//   spawning `sf`               `sf` is a .cmd shim there → spawnCli's ComSpec ladder
//
// ── Look only; `setup` is the twin that installs ──
//
// The machine rungs (Node, dependencies, sf CLI, browser) come from `lib/machine.mjs`, which `setup` reads
// too — one definition of "installed", so the doctor and the installer cannot disagree about a machine.

import { accessSync, constants, existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnCli } from "./lib/cli.mjs";
import { NO_BROWSER_COST, findSf, machineChecks, withLocalTools } from "./lib/machine.mjs";
import { EXAMPLE_ENGAGEMENT, isOrgConfigFile, preferredEngagement } from "./lib/org-configs.mjs";
import { checkSignIn, identityOfConfig } from "./lib/sign-in.mjs";
import { SAFE_ALIAS, display, measureClass } from "./org-whoami.mjs";

const argv = process.argv.slice(2);
const config = argv.find((a) => a.endsWith(".json"));
const offline = argv.includes("--offline");
const asJson = argv.includes("--json");
/** Every rung as data, in order — what `--json` prints. */
const rungs = [];
// In `--json` mode stdout carries ONE document, so the conversation goes nowhere.
const say = asJson ? () => {} : (line) => console.log(line);

const tty = process.stdout.isTTY;
const B = tty ? "\x1b[1m" : "";
const G = tty ? "\x1b[32m" : "";
const R = tty ? "\x1b[31m" : "";
const Y = tty ? "\x1b[33m" : "";
const D = tty ? "\x1b[2m" : "";
const N = tty ? "\x1b[0m" : "";

let failed = 0;
let warned = 0;
const ok = (m) => {
  rungs.push({ level: "ok", text: m });
  say(`  ${G}✓${N} ${m}`);
};
const bad = (m, fix) => {
  rungs.push({ level: "bad", text: m, fix });
  say(`  ${R}✗${N} ${m}\n    ${D}fix:${N} ${fix}`);
  failed++;
};
const soft = (m, fix) => {
  rungs.push({ level: "warn", text: m, fix });
  say(`  ${Y}!${N} ${m}\n    ${D}fix:${N} ${fix}`);
  warned++;
};
/** A rung that did NOT run. Said out loud: "not asked" must never read as "fine". */
const notRun = (m, how) => {
  rungs.push({ level: "not-run", text: m, fix: how });
  say(`  ${D}· ${m}\n    to check it: ${how}${N}`);
};

say(`\n${B}Can this machine run a test?${N}`);

// ── 1-4. The machine: Node, dependencies, the sf CLI, the browser for UI tests ──
//
// Each rung, its level and its fix are `lib/machine.mjs`'s — read there for why the browser is a warning
// and why "dependencies installed" compares the install against the manifest rather than checking a
// directory exists.
const ROOT = process.cwd();
const machine = machineChecks(ROOT);
for (const rung of machine) {
  if (rung.level === "ok") ok(rung.text);
  else if (rung.level === "fail") bad(rung.text, rung.fix);
  else soft(rung.text, rung.fix);
}
// Remembered for the closing line: without the browser, persona roles are NOT ready — Login As switches users
// in it for API steps too — so "ready" may never be said of them while this rung is a warning.
const browserReady = machine.find((r) => r.id === "browser")?.level === "ok";
const sfPath = findSf(ROOT);
const sfEnv = withLocalTools(ROOT);

// ── 5. The pre-commit hook — a WARNING, because it is a local setting ─
//
// `core.hooksPath` cannot be committed for anyone: it is per-clone by design. So a fresh clone has no
// hook until someone runs one command, and nothing would say so — which is why this rung exists rather
// than a line in the README that a reader may not reach.
//
// A warning and not a failure: the gates all run without it, by hand. What the hook
// adds is catching a red gate at the moment of committing, which is the one thing a human check cannot
// reliably do — the failure it was written for was a mistake in the checking command itself.
//
// The setting may be written as `scripts/hooks` (what `npm run hooks:install` writes), as an absolute path, or
// with `~`: all but the first were reported as "no pre-commit hook" while the hook ran at every commit
// (2026-12-07). So the question asked is the one that matters: does the folder git is pointed at hold a
// pre-commit hook? `--type=path` lets git expand `~`; a relative path is relative to the working tree, where
// git runs hooks.
const hooksPath = spawnCli("git", ["config", "--type=path", "--get", "core.hooksPath"], { encoding: "utf-8" });
//
// Two more things are asked (review, 2026-12-07). The file must be one git will RUN: on POSIX a hook that is
// not executable is skipped by git, with a hint at best. And the kit's gates are named only for the kit's
// own hook: the one in this checkout's scripts/hooks, by path or by content (a worktree is pointed at the main
// checkout's folder, another path with the same hook). Any other hook is reported as what it is.
const hooksDir = String(hooksPath.stdout ?? "").trim();
const hookFile = hooksDir ? join(resolve(ROOT, hooksDir), "pre-commit") : "";
const kitHook = join(ROOT, "scripts", "hooks", "pre-commit");
const runnable = (file) => {
  if (process.platform === "win32") return true;
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const sameHook = (a, b) => {
  try {
    return resolve(a) === resolve(b) || readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
};
if (!hookFile || !existsSync(hookFile)) {
  soft("no pre-commit hook — a red gate can reach a commit", "npm run hooks:install");
} else if (!runnable(hookFile)) {
  soft(`the pre-commit hook at ${hookFile} is not executable, so git does not run it — a red gate can reach a commit`, `chmod +x ${hookFile}`);
} else if (sameHook(hookFile, kitHook)) {
  ok("pre-commit hook installed (type-check · dep:check)");
} else {
  ok(`a pre-commit hook is installed at ${hookFile} (not the kit's own, scripts/hooks: what it checks is its own business)`);
}

// ── 6. An engagement to run against, AND an org config inside it ──────
//
// A directory alone is not enough, and counting directories is how this rung came to report a clone as
// ready when it could not run anything: the shipped example carries `org/example.json` only, the
// composition root skips that file BY NAME, and so the engagement loads zero orgs. Every command on the
// Quick start path takes an `org/{org}.json` argument, so "an engagement exists" and "there is something
// to run against" are different questions and this rung was answering the easier one.
//
// The skip rule (`example.json` is a template, not an org) is CANONICAL in
// `base/rlm-contracts/src/paths.ts` and imported here through `scripts/lib/org-configs.mjs` — a
// plain-ESM twin, because this file must run BEFORE `npm install` (rung 2 exists to report exactly that
// state) and so can never reach a TypeScript module. The two are pinned together by
// `scripts/lib/org-configs.contract.test.mjs`, the same arrangement as the ComSpec ladder in `cli.mjs`.
//
// It counts CANDIDATES and does not validate them: a second validator would be a second source of truth
// for what a valid profile is. `npm run doctor -- <org.json>` is the authoritative check, and it loads
// the file through the real loader.
//
// One thing is asked of a candidate: that it says it is an org config, by naming an sf alias (what rung 8
// asks first) or by naming itself as its org (`"org"` equal to the file's name, the rule the test kit reads
// the folder by). Other JSON kept in org/ (a list of shares made for one org, a data file) was counted as an
// org config and offered as the argument of `npm run discover` (2026-12-07).
const saysItIsAnOrgConfig = (dir, fileName) => {
  try {
    const c = JSON.parse(readFileSync(join(dir, fileName), "utf-8"));
    return (typeof c.alias === "string" && c.alias !== "") || c.org === fileName.slice(0, -".json".length);
  } catch {
    return false;
  }
};
let engagements = [];
try {
  engagements = readdirSync("custom", { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      let orgs = [];
      try {
        orgs = readdirSync(join("custom", d.name, "org"))
          .filter(isOrgConfigFile)
          .filter((f) => saysItIsAnOrgConfig(join("custom", d.name, "org"), f));
      } catch {
        // No org/ directory yet — an engagement scaffolded but not yet pointed at an org.
      }
      return { name: d.name, orgs };
    });
} catch {
  // No custom/ directory at all — reported below.
}
const withOrgs = engagements.filter((e) => e.orgs.length);
// The engagement every printed command names. NOT `engagements[0]`: that was the worked example whenever
// it was present, because it sorts first — and a newcomer following the printed command wrote a real
// org's config into the one directory that must never carry one. When the example is all there is, the
// fix is a real engagement directory, and the hint says so instead of offering the example.
const suggested = preferredEngagement(engagements.map((e) => e.name));
const onlyExample = suggested === null || suggested === EXAMPLE_ENGAGEMENT;
const orgAddHint = onlyExample
  ? `create custom/<name>/ — see custom/README.md   (no engagement directory other than the example "${EXAMPLE_ENGAGEMENT}" is present)`
  : `npm run org:add -- ${suggested} --alias <your-sf-alias>`;
if (!engagements.length) {
  bad("no custom/ directory", "create custom/<name>/ — see custom/README.md");
} else if (withOrgs.length) {
  ok(
    `engagement(s) with an org config: ${withOrgs
      .map((e) => `${e.name} (${e.orgs.length})`)
      .join(" · ")}`,
  );
} else {
  // A WARNING, not a failure: every offline gate still passes, and this IS the expected state of a
  // fresh clone. What it must not do is stay silent and let the closing line claim readiness.
  soft(
    `engagement(s) present but none has an org config yet: ${engagements.map((e) => e.name).join(" ")}`,
    orgAddHint,
  );
}

// ── 7. Authenticated orgs ────────────────────────────────────────────
if (offline) {
  notRun("authenticated orgs — not asked (--offline)", "npm run doctor");
} else if (sfPath) {
  const list = spawnCli("sf", ["org", "list", "--json"], { encoding: "utf-8", env: sfEnv });
  let aliases = [];
  try {
    const parsed = JSON.parse(String(list.stdout ?? "").slice(String(list.stdout ?? "").search(/[[{]/)));
    const r = parsed.result ?? {};
    aliases = [...(r.nonScratchOrgs ?? []), ...(r.scratchOrgs ?? [])]
      .map((o) => o.alias || o.username)
      .filter(Boolean);
  } catch {
    // Unparseable output is treated as "no orgs", which is what the bash version did too.
  }
  if (aliases.length) ok(`authenticated org(s): ${aliases.join(" ")}`);
  else bad("no authenticated org", "npm run org:login -- <the org's alias>   (npm run setup:state names the alias and the step)");
}

// ── 8-9. The org named by a config — only when one is given ──────────
if (config && offline) {
  notRun(`the org in ${config} — not asked (--offline)`, `npm run doctor -- ${config}`);
} else if (config) {
  say(`\n${B}And the org in ${config}?${N}`);
  if (!existsSync(config)) {
    // The fix is the command that MEASURES the org, never "copy example.json and edit it" — a hand-typed
    // config is how a value measured on one org ends up describing another.
    bad("no such config file", orgAddHint);
  } else {
    // The same question set-up asks, through the same function (scripts/lib/sign-in.mjs): the identity the
    // ENGINE uses (a person's own local identity file before the shared config's alias), an answer that says
    // "Connected" (not an exit code), the org the config names, and the org's class measured now. An org that
    // may not be used, or whose class could not be measured, ends the org rungs: nothing connected runs.
    let cfgDoc;
    try {
      cfgDoc = JSON.parse(readFileSync(config, "utf-8"));
    } catch {
      // Unparseable config — reported as a missing alias, which is the actionable half.
    }
    const who = identityOfConfig(resolve(config), cfgDoc);
    const alias = typeof who.alias === "string" ? who.alias : "";
    const withEnv = (cmd, args, opts) => spawnCli(cmd, args, { ...opts, env: sfEnv });
    const signIn = alias && sfPath && SAFE_ALIAS.test(alias) ? checkSignIn(alias, cfgDoc, { display: (a) => display(a, withEnv), measureClass: (a) => measureClass(a, withEnv) }) : null;
    if (!alias) {
      bad("the config declares no alias", `add "alias": "<your sf alias>" to ${config}`);
    } else if (!sfPath) {
      bad("cannot check the org without the sf CLI", "npm install --global @salesforce/cli");
    } else if (!signIn) {
      bad(`"${alias}" is not a usable sf alias`, `correct the alias in ${who.aliasFrom}`);
    } else if (!signIn.ok) {
      bad(`alias "${alias}" is not authenticated (the alias of ${who.aliasFrom}): ${signIn.failure}`, `npm run org:login -- ${alias} --instance-url <the org's login address>`);
    } else if (signIn.refusal) {
      bad(`alias "${alias}" (${who.aliasFrom}) is signed in, and this org is not used: ${signIn.refusal}`, `npm run org:whoami -- ${alias} --config ${config}`);
    } else {
      ok(`alias "${alias}" (${who.aliasFrom}) is signed in, status Connected, ${signIn.sameOrg === true ? "to the org the config names" : "the config records no org Id to compare"}; class: ${signIn.measure.class}`);
      // The two org-connected gates the project already ships — run them, do not re-implement.
      for (const [script, good, warn] of [
        ["keys:verify", "every axis key path resolves on this org", "some axis key paths do not resolve on this org"],
        ["auth:verify", "every declared auth path works", "an auth path declared in the config does not work"],
      ]) {
        const run = spawnCli("npm", ["run", "--silent", script, "--", config], { encoding: "utf-8", env: sfEnv });
        // `notFound` first, and this is the branch `cli.mjs` has always documented `doctor` as having.
        // It did not: every call site read `.status` alone, so an npm that could not be SPAWNED was
        // reported as "some axis key paths do not resolve on this org" — a wrong diagnosis handed over
        // with a fix command that cannot run either.
        if (run.notFound) {
          soft("npm could not be started, so this gate did not run", "install Node.js (which ships npm): https://nodejs.org");
        } else if (run.status === 0) ok(good);
        else soft(warn, `npm run ${script} -- ${config}   (read the output)`);
      }
    }
  }
}

// ── The closing line names the NEXT command, and it has to be runnable ─
//
// It used to print `npm run e2e:quote -- <org.json>` whenever nothing failed — including on a clone with
// no org config, where there is no `<org.json>` to pass. A first instruction that cannot be followed is
// worse than none: it reads as the tool being broken rather than as a step still owed.
//
// A config passed as an ARGUMENT wins over anything found under `custom/`, and that is not a
// preference: it is the config whose org was actually just checked. Found on a live run — a config held
// outside the repository passed every org rung, and the closing line still said "point it at an org",
// because it was reading only the directory scan. Telling someone to do the thing they just did reads as
// the tool not having noticed.
const firstOrg = config
  ? config
  : withOrgs[0]
    ? `custom/${withOrgs[0].name}/org/${withOrgs[0].orgs[0]}`
    : null;
if (asJson) {
  // The rungs and the three facts a caller needs to word its own verdict. No verdict sentence here: the
  // caller did not run the org rungs, so "ready" is not this document's to say.
  console.log(
    JSON.stringify({
      offline,
      failed,
      warned,
      rungs,
      engagements,
      firstOrgConfig: firstOrg,
      exampleEngagement: EXAMPLE_ENGAGEMENT,
    }),
  );
  process.exit(failed ? 1 : 0);
}
console.log("");
if (failed) {
  console.log(`${R}${B}Not ready — fix the ✗ rungs above, then run this again.${N}\n`);
} else if (offline) {
  // Not "Ready": the rungs that ask the org did not run, and a verdict over rungs nobody ran is the tick
  // that means nothing.
  console.log(
    `${Y}${B}The offline rungs pass. No org was asked (--offline).${N}\n` +
      `  npm run doctor${firstOrg ? ` -- ${firstOrg}` : ""}\n`,
  );
} else if (!firstOrg) {
  console.log(
    `${Y}${B}Offline gates are ready. Point it at an org next:${N}\n` +
      `  sf org login web -a <your-alias>\n` +
      (onlyExample
        ? `  create custom/<name>/                     (see custom/README.md)\n` +
          `  npm run org:add -- <name> --alias <your-alias>\n`
        : `  npm run org:add -- ${suggested} --alias <your-alias>\n`),
  );
} else if (!browserReady) {
  console.log(
    `${Y}${B}Ready for API tests as yourself only. NOT ready for UI tests or persona roles — ${NO_BROWSER_COST}.${N}\n` +
      `  npm run ui:install   (or run setup and say yes to the browser)\n` +
      `  npm run discover -- ${firstOrg}\n`,
  );
} else if (warned) {
  console.log(
    `${Y}${B}Ready for tests. The ! rungs above are still worth fixing.${N}\n` +
      `  npm run discover -- ${firstOrg}\n`,
  );
} else {
  console.log(`${G}${B}Ready. Try:${N} npm run discover -- ${firstOrg}\n`);
}
process.exit(failed ? 1 : 0);
