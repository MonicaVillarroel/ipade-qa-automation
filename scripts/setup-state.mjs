#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── setup:state — where set-up stands, and the one next step ──────────
// ══════════════════════════════════════════════════════════════════════
//
//   npm run setup:state [-- --offline] [-- --json]
//   npm run setup:state -- --road write | read-only     record the person's answer about test records
//   node scripts/setup-state.mjs                        the same, before `npm ci`
//
// "Set me up" is asked on a fresh clone, on a clone where set-up stopped half-way, and on a project a
// colleague configured long ago. The right next step differs in each. This command looks, and names the state
// and the step. It changes nothing, with two exceptions it says out loud: it records what it MEASURED of the
// org (its class) and, with `--road`, the person's own answer, both in `custom/<client>/state/setup.json`
// (not in git; one machine's own; written atomically, scripts/lib/setup-record.mjs).
//
// It fails closed. A measurement of the org's class that FAILS stops set-up and the command exits non-zero:
// an earlier measurement is shown ("last measured on") and decides nothing. A record that cannot be read is
// reported as that, and nothing is decided from it either (`--reset-record` puts it aside, by the person's word).
//
// A state is finished only by the thing itself, never by something that looks like it:
//
//   machine      Node, the dependencies, a Salesforce CLI that runs, the test browser, the git hooks
//   client       this clone holds a client (not only the example)
//   org-config   the client has a real org's config (not the placeholder, not the annotated template)
//   signed-in    the CLI is signed in, under the identity the engine itself uses (your local identity file
//                when you have one), its status is Connected, and it is the org the config names
//   org-class    the org's class was MEASURED: a sandbox, or a trial a person allowed by name. Anything else
//                is read as production and set-up stops: production is never used, not even to read
//   org-adopted  the placeholder is gone, defaultOrg names a real org, an adoption that was started was also
//                finished (client:org records both), and the generated files are FRESH: each is checked against
//                the working tree by its own check, never by its mere existence
//   capture      this machine holds a capture of the org, a week old at most
//   write-gate   the person answered: test records allowed (and written into the config), or DECLINED
//   write-verify on the write road: `npm run write:verify` passed on this org (it records that itself)
//   first-proofs the examples were RUN to a verdict on this org: both on the write road, the read-only one
//                on the read-only road. A run that was started, or a smoke run, is not one
//
// Plain ESM with no dependency: it runs before `npm ci`.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportsIn, ageDays } from "./lib/jira-export.mjs";
import { machineChecks } from "./lib/machine.mjs";
import { classOf, orgRefusal } from "./lib/org-class.mjs";
import { readSetupRecord, setAsideSetupRecord, setupRecordFile, updateSetupRecord } from "./lib/setup-record.mjs";
import { effectiveIdentity } from "./lib/sign-in.mjs";
import { EXAMPLE_ENGAGEMENT, PLACEHOLDER_ORG, isOrgConfigFile, isRealOrg } from "./lib/org-configs.mjs";

/** A capture older than this is refreshed before a task reads it. */
export const CAPTURE_MAX_DAYS = 7;
/** The two examples every org's first proofs are made with: the read-only one and the one on screen. */
export const EXAMPLES = { readOnly: "example-org-check", screen: "example-story" };

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

/** How old the capture is, in whole days, by the newest of its files; null when there is none. */
function captureAge(current, now = Date.now()) {
  try {
    const newest = Math.max(...readdirSync(current).map((f) => statSync(join(current, f)).mtimeMs));
    return Number.isFinite(newest) ? Math.floor((now - newest) / 86_400_000) : null;
  } catch {
    return null;
  }
}

/**
 * The verdict of the newest COMPLETED run of each test on this org: a run folder whose log ends with the
 * kit's `done` line. A folder the kit made and never finished, and a run made for another purpose (a smoke
 * run, a measurement), do not count.
 */
export function completedRuns(reportsDir, org) {
  const out = {};
  if (!existsSync(reportsDir)) return out;
  for (const runId of readdirSync(reportsDir).sort()) {
    const dir = join(reportsDir, runId);
    const prov = readJson(join(dir, "provenance.json"));
    if (!prov || prov.org !== org || typeof prov.test !== "string") continue;
    if (readJson(join(dir, "report.json"))?.purpose) continue;
    let last;
    try {
      const lines = readFileSync(join(dir, "steps.jsonl"), "utf8").trim().split("\n");
      last = JSON.parse(lines[lines.length - 1]);
    } catch {
      continue;
    }
    if (last?.ev === "done" && typeof last.verdict === "string" && !last.stopped) out[prov.test] = { runId, verdict: last.verdict };
  }
  return out;
}

/**
 * Are the generated files fresh? Each is asked by its own check, against the working tree:
 *   · the files an adoption stages: nothing tracked is missing from disk under the client's org/ folder, no
 *     org config there is untracked, and the engagement's facts are not deleted (`client:org` repairs these);
 *   · the structure map: `tree --check`;
 *   · the dependency record: the guard that compares it with the files (kit/fingerprints.test.ts);
 *   · the test index: `kit/cli.ts index --check`.
 * Returns `{ staging: [...], stale: [...] }`, both empty when all is fresh.
 */
export function generatedFreshness(root, client, run = spawnSync) {
  const out = { staging: [], stale: [] };
  const git = (args) => {
    const r = run("git", args, { cwd: root, encoding: "utf8" });
    return r.status === 0 ? String(r.stdout ?? "").split("\n").filter(Boolean) : null;
  };
  if (existsSync(join(root, ".git"))) {
    const gone = git(["ls-files", "--deleted", "--", `custom/${client}/org`, `custom/${client}/engagement.json`]);
    const untracked = git(["ls-files", "--others", "--exclude-standard", "--", `custom/${client}/org`]);
    if (gone === null || untracked === null) out.staging.push("git could not be asked");
    else out.staging.push(...gone.map((f) => `${f} is gone from disk and still in the index`), ...untracked.map((f) => `${f} is not in the index`));
  }
  const node = (args) => run(process.execPath, args, { cwd: root, encoding: "utf8" }).status === 0;
  if (!node(["scripts/tree.mjs", "--check"])) out.stale.push("the structure map");
  if (!existsSync(join(root, "custom", client, "kit-deps.json")) || !node(["--import", "tsx", "--test", "kit/fingerprints.test.ts"])) out.stale.push("the dependency record");
  if (!node(["--import", "tsx", "kit/cli.ts", "index", "--check"])) out.stale.push("the test index");
  return out;
}

/** What the project's files and this machine say. Nothing is changed and no org is asked. */
export function gather(root, { machine = true } = {}) {
  const custom = join(root, "custom");
  const withOrg = existsSync(custom) ? readdirSync(custom).filter((d) => existsSync(join(custom, d, "org"))) : [];
  const clients = withOrg.filter((d) => d !== EXAMPLE_ENGAGEMENT);
  const client = clients.length === 1 ? clients[0] : null;
  const f = { deps: existsSync(join(root, "node_modules", "tsx")), machineMissing: [], hooks: false, exampleOnly: clients.length === 0 && withOrg.includes(EXAMPLE_ENGAGEMENT), clients, client, realOrgs: [], placeholder: false, defaultOrg: undefined, org: null, firstOrg: undefined, generatedCurrent: null, generated: null, jira: null, recordProblem: null };
  // A folder that came as an archive is not a repository yet, or is one with no commit: the hooks, the checks
  // and the client's creation all ask git, so this comes before the machine (rehearsal of 2026-12-12).
  if (machine) {
    // The folder's OWN repository: unzipped inside another repository, git would answer for the outer one.
    if (!existsSync(join(root, ".git"))) f.git = "none";
    else {
      try {
        execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root, stdio: "ignore" });
        f.git = "ok";
      } catch {
        f.git = "empty";
      }
    }
  }
  try {
    f.hooks = /scripts[\\/]hooks$/.test(execFileSync("git", ["config", "core.hooksPath"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    f.hooks = false;
  }
  if (machine) {
    // The same checks doctor makes: Node, the dependencies, a CLI that runs, the test browser.
    try {
      f.machineMissing = machineChecks(root).filter((r) => r.level !== "ok").map((r) => r.id);
    } catch {
      f.machineMissing = ["machine checks failed to run"];
    }
    if (!f.hooks) f.machineMissing.push("hooks");
  }
  if (!client) return f;
  const dir = join(custom, client);
  const facts = readJson(join(dir, "engagement.json")) ?? {};
  f.defaultOrg = facts.defaultOrg;
  f.firstOrg = facts.$firstOrg;
  const jira = exportsIn(join(dir, "project", "jira"));
  f.jira = jira.length ? { name: jira[jira.length - 1].name, ageDays: ageDays(jira[jira.length - 1]) } : null;
  for (const file of readdirSync(join(dir, "org")).filter((x) => x.endsWith(".json"))) {
    const name = file.slice(0, -5);
    if (name === PLACEHOLDER_ORG && isOrgConfigFile(file)) f.placeholder = true;
    else if (isRealOrg(name, readJson(join(dir, "org", file)))) f.realOrgs.push(name);
  }
  const chosen = f.realOrgs.includes(f.defaultOrg) ? f.defaultOrg : f.realOrgs[0];
  if (!chosen) return f;
  const cfg = readJson(join(dir, "org", `${chosen}.json`));
  // The identity the engine uses: a person's own local file overrides the shared config's alias.
  const who = effectiveIdentity(dir, chosen, cfg);
  // The record: absent, readable, or UNREADABLE. An unreadable one is said, and nothing is taken from it.
  const read = readSetupRecord(setupRecordFile(root, client));
  if (read.status === "unreadable") f.recordProblem = read.problem;
  const record = read.doc.orgs?.[chosen] ?? {};
  const runs = completedRuns(join(dir, "reports"), chosen);
  f.org = {
    name: chosen,
    alias: who.alias,
    aliasFrom: who.aliasFrom,
    instanceUrl: cfg.instanceUrl,
    orgId: cfg.orgId,
    config: cfg,
    writesAllowed: cfg.writesAllowed === true && typeof cfg.writesAllowedReason === "string" && cfg.writesAllowedReason.trim() !== "",
    measured: record.class ?? null,
    road: record.road ?? null,
    writeVerifiedAt: record.writeVerifiedAt ?? null,
    adoption: record.adoption ?? null,
    capture: existsSync(join(dir, "artifacts", chosen, "current")),
    captureAgeDays: captureAge(join(dir, "artifacts", chosen, "current")),
    runs,
  };
  if (f.deps && existsSync(join(root, "scripts", "tree.mjs"))) {
    f.generated = generatedFreshness(root, client);
    f.generatedCurrent = f.generated.staging.length === 0 && f.generated.stale.length === 0;
  }
  return f;
}

/** Write one org's part of `custom/<client>/state/setup.json`, merging, atomically. Throws on an unreadable record. */
export function record(root, client, org, patch) {
  updateSetupRecord(setupRecordFile(root, client), org, patch);
}

/**
 * The road this person is on: "write", "read-only", or null when they have not answered. With NO record of an
 * answer, a config that already allows writes (with its reason) stands for a yes: a project a colleague set up.
 * "pending" is a recorded "not answered": after a reset of the record the person is asked again, and the shared
 * config's permission, which is someone else's sentence, is never taken for this person's consent.
 */
export function roadOf(org) {
  if (org.road === "pending") return null;
  return org.road ?? (org.writesAllowed ? "write" : null);
}

/**
 * Put an unreadable record aside and start a new one in which every org's answer is PENDING. Returns the name
 * the old file was kept under. `f` is what `gather` returned.
 */
export function resetRecord(root, f) {
  const file = setupRecordFile(root, f.client);
  const aside = setAsideSetupRecord(file);
  const at = new Date().toISOString();
  for (const org of f.realOrgs) updateSetupRecord(file, org, { road: "pending", roadAt: at });
  return aside;
}

/**
 * The state and the next step, from the facts. `signIn` is what the CLI said about the org's alias:
 * `{ asked, ok, sameOrg, failure }`, or `{ asked: false }`.
 */
export function stateOf(f, signIn = { asked: false }) {
  const c = f.client ?? "<client>";
  const cfg = f.org ? `custom/${c}/org/${f.org.name}.json` : null;
  if (f.clients.length > 1) return { state: "several-clients", next: [`one client per repository: this one holds ${f.clients.join(", ")}. Ask the person which is the client; the other belongs in its own repository`] };
  if (f.git === "none" || f.git === "empty") {
    return {
      state: "git",
      next: [
        f.git === "none" ? "this folder is not a git repository yet (it came as an archive, not as a clone): make it one, with a first commit" : "this git repository has no commit yet: make the first one",
        ...(f.git === "none" ? ["git init"] : []),
        "git add -A",
        'git commit -m "start from the template"',
        "then: npm run setup:state",
      ],
    };
  }
  if (!f.deps || f.machineMissing.length) {
    return { state: "machine", next: [`not ready on this machine: ${[...new Set([...(f.deps ? [] : ["deps"]), ...f.machineMissing])].map((m) => (m === "deps" ? "the dependencies (npm ci; or npm install when package.json moved)" : m === "sf" ? "the Salesforce CLI" : m === "browser" ? "the test browser (npm run ui:install)" : m === "hooks" ? "the git hooks (npm run hooks:install)" : m)).join(", ")}`, "bash setup.sh --install-only --yes   (Windows: setup.cmd --install-only --yes), after the person agreed to the list", "npm run hooks:install", "npm run doctor -- --offline          every line must have a tick"] };
  }
  if (!f.client) {
    return {
      state: "client",
      next: f.exampleOnly
        ? ["read custom/README.md; ask the client's name, the sandbox's alias and login address, where the stories are", "npm run client:new -- <name> --org-alias <alias> --login-url <url> [--project <path>] [--prefix <T…>]"]
        : ["no folder under custom/ holds an org/ folder: this is neither a clone of the template nor a client's project. Clone again"],
    };
  }
  if (!f.realOrgs.length) {
    const alias = f.firstOrg?.alias ?? "<alias>";
    const url = f.firstOrg?.loginUrl ?? "<the sandbox's login address>";
    return { state: "org-config", next: [`npm run org:login -- ${alias} --instance-url ${url}`, `npm run org:add -- ${c} --alias ${alias}`, `npm run org:whoami -- ${alias}     (the line "class" must say sandbox)`, `npm run client:org -- ${alias}`] };
  }
  // The sign-in, under the identity the engine uses.
  if (signIn.asked && !signIn.ok) {
    return { state: "signed-in", next: [`not signed in as ${f.org.alias} (the alias of ${f.org.aliasFrom}): ${signIn.failure}`, `npm run org:login -- ${f.org.alias} --instance-url ${f.org.instanceUrl}`, `npm run org:whoami -- ${f.org.alias} --config ${cfg}`, "never org:add here: the config exists; this machine only needs its own sign-in"] };
  }
  if (signIn.asked && signIn.sameOrg === false) {
    return { state: "signed-in", next: [`the alias ${f.org.alias} is signed in to ANOTHER org than ${cfg} names. Sign in again with the config's own address:`, `npm run org:login -- ${f.org.alias} --instance-url ${f.org.instanceUrl}`] };
  }
  // The record of what was measured and answered cannot be read: nothing is decided from it, and it is not
  // taken for an empty one (that would ask a person again what they declined, without saying why).
  if (f.recordProblem) {
    return { state: "setup-record", failed: true, next: [`STOP: the set-up record custom/${c}/state/setup.json cannot be used: ${f.recordProblem}. It held what was measured of the org, the person's answer about test records, and whether write:verify passed and an adoption was finished`, "tell the person exactly that; nothing was written over it. With their word, put it aside and start the record again:", "npm run setup:state -- --reset-record     (the file is kept under a dated name; the org is measured again, and the person is asked again about test records)"] };
  }
  const unasked = signIn.asked ? [] : [`(the sign-in was not asked: npm run org:whoami -- ${f.org.alias} --config ${cfg})`];
  // A measurement that was tried now and FAILED stops everything: the earlier one is shown and decides nothing.
  if (signIn.asked && signIn.measure && !signIn.measure.ok) {
    const last = f.org.measured ? `last measured${f.org.measured.at ? ` on ${String(f.org.measured.at).slice(0, 10)}` : ""}: ${classOf(f.org.measured)} (shown only; it decides nothing today)` : "it was never measured on this machine";
    return { state: "org-class", failed: true, next: [`STOP: the org's class could not be measured now: ${signIn.measure.failure}`, last, `npm run org:whoami -- ${f.org.alias} --config ${cfg}     until the line "class" says what the org is; nothing else is run against the org before that`] };
  }
  // The org's class, measured. Without a measurement nothing after this point is done.
  // A record made before the org's Id was kept with it cannot be held against the config: measured again.
  if (!f.org.measured || (f.org.config?.orgId && !f.org.measured.orgId)) return { state: "org-class", next: [...unasked, "the org's class was never measured on this machine (or was recorded without the org's Id): run  npm run setup:state  without --offline (it asks the org one question and records the answer)"] };
  const refusal = orgRefusal(f.org.measured, f.org.config);
  if (refusal) return { state: classOf(f.org.measured) === "other" ? "not-a-test-org" : "org-class", next: [`STOP: ${refusal}`, "do not adopt it, do not capture it, do not run anything against it"] };
  if (f.placeholder || !f.realOrgs.includes(f.defaultOrg)) return { state: "org-adopted", next: [...unasked, `npm run client:org -- ${f.org.name}`] };
  // An adoption that was started and not finished is finished by the same command, whatever else looks right.
  if (f.org.adoption?.startedAt && !f.org.adoption.completedAt) return { state: "org-adopted", next: [...unasked, `the adoption of ${f.org.name} was started (${String(f.org.adoption.startedAt).slice(0, 16)}) and never finished: the same command completes it, the staging included`, `npm run client:org -- ${f.org.name}`] };
  if (f.generated?.staging.length) return { state: "org-adopted", next: [...unasked, `the index does not hold the adopted files yet (${f.generated.staging.join("; ")}):`, `npm run client:org -- ${f.org.name}`] };
  if (f.generatedCurrent === false) return { state: "org-adopted", next: [...unasked, `not fresh: ${(f.generated?.stale ?? []).join(", ") || "the generated files"}. Generate them again:`, "npm run maps:refresh"] };
  if (!f.org.capture || f.org.captureAgeDays === null || f.org.captureAgeDays > CAPTURE_MAX_DAYS) {
    const why = !f.org.capture || f.org.captureAgeDays === null ? "this machine has no capture of the org" : `the capture is ${f.org.captureAgeDays} days old`;
    return { state: "capture", next: [...unasked, `${why}: tell the person it is a read-only capture (nothing is created or changed, a few minutes), then run it yourself:`, `npm run discover -- ${cfg}`, "npm run org:find -- quote"] };
  }
  // The person's answer about test records. Asked once; a "no" is an answer and is kept.
  const road = roadOf(f.org);
  if (!road) {
    return { state: "write-gate", next: [...unasked, ...(f.org.road === "pending" ? ["the set-up record was reset, so the earlier answer is unknown: whatever the config says, the question is asked again"] : []), "ask the person ONCE whether this sandbox may hold test records, and record the answer:", `yes: THEY add writesAllowed and its reason to ${cfg}; then  npm run setup:state -- --road write`, "no:  npm run setup:state -- --road read-only     (they are not asked again)"] };
  }
  if (road === "write") {
    if (!f.org.writesAllowed) return { state: "write-gate", next: [...unasked, `the person said yes, and ${cfg} does not hold writesAllowed with its reason yet: THEY add both, in their own words`] };
    if (!f.org.writeVerifiedAt) return { state: "write-verify", next: [...unasked, `npm run write:verify -- ${cfg} --dry-run`, `npm run write:verify -- ${cfg}     (one Account, created and deleted by Id; it records its own success)`] };
  }
  const need = road === "write" ? [EXAMPLES.readOnly, EXAMPLES.screen] : [EXAMPLES.readOnly];
  const missing = need.filter((id) => !f.org.runs[id]);
  if (missing.length) return { state: "first-proofs", next: [...unasked, ...missing.map((id) => `npm run test:run -- ${id}     (no completed run of it on ${f.org.name} yet)`), `npm run launch -- ${cfg}`] };
  return road === "write"
    ? { state: "ready", next: [...unasked, "set-up is done. To test something: write  test story <key>"] }
    : { state: "ready (read-only road)", next: [...unasked, "set-up is done on the read-only road: the person declined test records, so write:verify, the example on screen and every test through the screen were not run. Reading the org, the capture and read-only tests work", "if they change their mind:  npm run setup:state -- --road write"] };
}

async function main(argv) {
  const known = new Set(["--offline", "--json", "--road", "--reset-record"]);
  const roadAt = argv.indexOf("--road");
  const road = roadAt >= 0 ? argv[roadAt + 1] : undefined;
  const rest = argv.filter((a, i) => !(i === roadAt + 1 && roadAt >= 0));
  if (rest.some((a) => !known.has(a)) || (roadAt >= 0 && !["write", "read-only"].includes(road))) {
    console.error("\n  usage: npm run setup:state [-- --offline] [-- --json]\n         npm run setup:state -- --road write | read-only\n         npm run setup:state -- --reset-record     (an unreadable record is put aside)\n");
    return 2;
  }
  const flags = new Set(rest);
  const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  let f = gather(root);
  if (flags.has("--reset-record")) {
    if (!f.client || !f.recordProblem) {
      console.error("\n  there is no unreadable set-up record here: nothing was put aside\n");
      return 1;
    }
    const aside = resetRecord(root, f);
    console.log(`\n  the unreadable record was put aside as ${aside}\n  the org is measured again now; the person is asked again whether the sandbox may hold test records`);
    f = gather(root);
  }
  if (road && f.recordProblem) {
    console.error(`\n  the answer was NOT recorded: the set-up record cannot be used (${f.recordProblem}). Run  npm run setup:state  and follow it\n`);
    return 1;
  }
  if (road) {
    if (!f.client || !f.org) {
      console.error("\n  there is no real org config yet: the answer about test records belongs to an org\n");
      return 1;
    }
    record(root, f.client, f.org.name, { road, roadAt: new Date().toISOString() });
    console.log(`\n  recorded for ${f.org.name}: ${road === "write" ? "test records are allowed (the reason is the person's own, in the org config)" : "test records DECLINED: the read-only road; the person is not asked again"}`);
    f = gather(root);
  }
  let signIn = { asked: false };
  if (!flags.has("--offline") && f.org && f.deps) {
    // The allowlisted answer only: no credential reaches this process's output (org-whoami.mjs).
    // The same question doctor asks, through the same function (scripts/lib/sign-in.mjs).
    const { checkSignIn } = await import("./lib/sign-in.mjs");
    signIn = checkSignIn(f.org.alias, f.org.config);
    if (signIn.measure?.ok && !f.recordProblem) {
      record(root, f.client, f.org.name, { class: { ...signIn.measure.facts, at: new Date().toISOString() } });
      f = gather(root);
    }
  }
  const s = stateOf(f, signIn);
  // A failed measurement and an unreadable record are failures of this command, not states to pass through.
  const code = s.failed ? 1 : 0;
  if (flags.has("--json")) {
    const { config: _config, ...org } = f.org ?? {};
    console.log(JSON.stringify({ state: s.state, failed: s.failed === true, next: s.next, facts: { ...f, org: f.org ? org : null }, signIn }));
    return code;
  }
  const mark = (ok) => (ok ? "✓" : "·");
  console.log("\nsetup:state — it changes nothing but its own record of what it measured (custom/<client>/state/setup.json, not in git)");
  console.log(`  ${mark(f.deps && !f.machineMissing.length)} machine: ${f.deps && !f.machineMissing.length ? "Node, dependencies, Salesforce CLI, test browser, git hooks" : `missing: ${[...new Set([...(f.deps ? [] : ["deps"]), ...f.machineMissing])].map((m) => (m === "deps" ? "the dependencies (npm ci; or npm install when package.json moved)" : m === "sf" ? "the Salesforce CLI" : m === "browser" ? "the test browser (npm run ui:install)" : m === "hooks" ? "the git hooks (npm run hooks:install)" : m)).join(", ")}`}`);
  console.log(`  ${mark(!!f.client)} client: ${f.client ?? (f.exampleOnly ? "none yet (only the example)" : "none")}`);
  console.log(`  ${mark(f.realOrgs.length > 0)} org config: ${f.realOrgs.join(", ") || "none"}${f.placeholder ? "   (the placeholder is still here)" : ""}`);
  console.log(`  ${mark(f.realOrgs.includes(f.defaultOrg))} default org: ${f.defaultOrg ?? "not set"}`);
  if (f.org) {
    const o = f.org;
    console.log(`  ${signIn.asked ? mark(signIn.ok && signIn.sameOrg !== false) : "?"} signed in as ${o.alias} (${o.aliasFrom}): ${signIn.asked ? (signIn.ok ? `${signIn.username ?? "yes"}${signIn.sameOrg === false ? "  (ANOTHER org)" : ""}` : "no") : "not asked"}`);
    if (f.recordProblem) console.log(`  ✗ set-up record: UNREADABLE (${f.recordProblem})`);
    const failedNow = signIn.asked && signIn.measure && !signIn.measure.ok;
    console.log(`  ${failedNow ? "✗" : mark(o.measured && !orgRefusal(o.measured, o.config))} class of the org, measured: ${failedNow ? "NOT MEASURED now; " : ""}${o.measured ? `${failedNow ? "last measured: " : ""}${classOf(o.measured)}${o.measured.at ? ` (on ${String(o.measured.at).slice(0, 10)})` : ""}` : "never measured on this machine"}`);
    if (o.adoption?.startedAt) console.log(`  ${mark(!!o.adoption.completedAt)} adoption of the org: ${o.adoption.completedAt ? "finished" : "STARTED, NOT FINISHED (npm run client:org)"}`);
    console.log(`  ${mark(f.generatedCurrent !== false)} generated files: ${f.generatedCurrent === null ? "not checked" : f.generatedCurrent ? "fresh" : `NOT fresh: ${[...(f.generated?.staging ?? []), ...(f.generated?.stale ?? [])].join("; ")}`}`);
    console.log(`  ${mark(o.capture && o.captureAgeDays !== null && o.captureAgeDays <= CAPTURE_MAX_DAYS)} capture of the org: ${o.capture && o.captureAgeDays !== null ? `${o.captureAgeDays} day(s) old${o.captureAgeDays > CAPTURE_MAX_DAYS ? " (older than a week)" : ""}` : "none on this machine"}`);
    console.log(`  ${mark(!!roadOf(o))} test records: ${o.road === "pending" ? "NOT ANSWERED (the record was reset: ask again)" : o.road === "read-only" ? "DECLINED by the person (read-only road)" : o.writesAllowed ? "allowed by a person, in the config" : o.road === "write" ? "the person said yes; the config does not say it yet" : "not asked yet"}`);
    if (roadOf(o) === "write") console.log(`  ${mark(!!o.writeVerifiedAt)} write:verify passed: ${o.writeVerifiedAt ? String(o.writeVerifiedAt).slice(0, 10) : "not yet"}`);
    for (const id of Object.values(EXAMPLES)) console.log(`  ${mark(!!o.runs[id])} ${id}: ${o.runs[id] ? `${o.runs[id].verdict} (run ${o.runs[id].runId})` : "no completed run on this org"}`);
  }
  if (f.client) console.log(`  ${mark(!!f.jira)} Jira export: ${f.jira ? `${f.jira.name}, ${f.jira.ageDays} day(s) old` : `none (custom/${f.client}/project/jira/; npm run jira -- take)`}`);
  console.log(`\n  state: ${s.state}\n  next:`);
  for (const n of s.next) console.log(`    ${n}`);
  console.log("");
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => process.exit(c));
