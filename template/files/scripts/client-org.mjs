#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── client:org — the real org takes the placeholder's place ───────────
// ══════════════════════════════════════════════════════════════════════
//
//   npm run client:org -- <org>          <org> is the config's name: custom/<client>/org/<org>.json
//
// After `npm run org:add` has written a real org's config, four things remain: delete the placeholder config,
// name the real org as the default, record what tests stand on again, regenerate the maps. This is the one
// command for them.
//
// ── It adopts a sandbox, and nothing else ──
//
// Before anything changes, the org's class is MEASURED (one query through the Salesforce CLI; the config's own
// `isSandbox` is a note, not a measurement). A sandbox is adopted. A trial or demo org is adopted only when a
// person wrote `nonSandboxTrial` with a reason into its config. Anything else is read as production and is
// refused: production is never used, not even to read.
//
// ── Plan first, then change, and say truthfully what happened ──
//
// Everything is read and decided first (`plan`). A refusal there has changed nothing. Then the two files are
// changed and the index is brought to exactly the intended state: staging is done on EVERY run, also when the
// files were already right, so a run that was cut off between the change and the staging is completed by the
// next one. A failure after the first change is reported as what it is, with what was changed and the one
// command that finishes it: this same command.
//
// ── Interrupted, it is found again ──
//
// Before its first change the command writes "adoption started" into the set-up record
// (`custom/<client>/state/setup.json`), and "adoption complete" only after the staging AND the regeneration of
// the generated files succeeded. `npm run setup:state` sends back here while the first stands without the
// second. Every file this command writes is written atomically (scripts/lib/setup-record.mjs): a write that is
// cut off leaves the original whole, so the retry always finds the facts it needs. A set-up record that cannot
// be read stops the command before anything changes.
//
// It never writes an org's config (that is `org:add`'s), never touches `writesAllowed`, commits nothing.
// Plain ESM with no dependency.

import { execFileSync, spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { orgRefusal } from "./lib/org-class.mjs";
import { EXAMPLE_ENGAGEMENT, PLACEHOLDER_ORG, isRealOrg } from "./lib/org-configs.mjs";
import { readSetupRecord, setupRecordFile, updateSetupRecord, writeJsonAtomic } from "./lib/setup-record.mjs";
import { effectiveIdentity } from "./lib/sign-in.mjs";

export const PLACEHOLDER = PLACEHOLDER_ORG;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** The one client of this repository: the folder under custom/ with an org/, the example excepted. */
export function clientOf(root) {
  const custom = join(root, "custom");
  const found = existsSync(custom) ? readdirSync(custom).filter((d) => d !== EXAMPLE_ENGAGEMENT && existsSync(join(custom, d, "org"))) : [];
  if (found.length === 1) return found[0];
  throw new Error(found.length ? `several clients under custom/ (${found.join(", ")}): one client, one repository` : "no client here yet: npm run client:new -- <name>");
}

/**
 * What the command will do, decided without changing anything. Throws with the reason when it cannot be done.
 * `measure(alias)` asks the org what it is and returns `{ ok, facts }` or `{ ok: false, failure }`.
 */
export function plan({ root, org, measure }) {
  const client = clientOf(root);
  const dir = `custom/${client}`;
  if (org === PLACEHOLDER || org === "example") throw new Error(`"${org}" is ${org === PLACEHOLDER ? "the placeholder" : "the annotated template"}, not an org`);
  const configPath = `${dir}/org/${org}.json`;
  if (!existsSync(join(root, configPath))) throw new Error(`${configPath} is not here: the org's config is written by  npm run org:add -- ${client} --alias <alias>`);
  let config;
  try {
    config = readJson(join(root, configPath));
  } catch (e) {
    throw new Error(`${configPath} cannot be read as JSON: ${e.message}`);
  }
  if (!isRealOrg(org, config)) throw new Error(`${configPath} names its org "${config?.org}", not "${org}": the file's name and its "org" must be the same`);
  const factsPath = `${dir}/engagement.json`;
  let facts;
  try {
    facts = readJson(join(root, factsPath));
  } catch (e) {
    throw new Error(`${factsPath} cannot be read as JSON: ${e.message}`);
  }

  // The record this command writes its own progress into must be usable before anything is changed.
  const rec = readSetupRecord(setupRecordFile(root, client));
  if (rec.status === "unreadable") throw new Error(`the set-up record ${dir}/state/setup.json cannot be used: ${rec.problem}. Nothing was written over it: run  npm run setup:state  and follow it`);

  // The class, measured now, under the identity the engine uses. No measurement, no adoption; and the org that
  // answers must be the org the config names (the one rule: base/rlm-infra/src/rules/org-use.mjs).
  const { alias } = effectiveIdentity(join(root, dir), org, config);
  const m = measure(alias);
  if (!m.ok) throw new Error(`the org's class could not be measured (${m.failure}), and an org is adopted only after it was. Sign in (npm run org:login -- ${alias} --instance-url ${config.instanceUrl ?? "<address>"}) and run this again`);
  const no = orgRefusal(m.facts, config);
  if (no) throw new Error(no);

  const placeholder = `${dir}/org/${PLACEHOLDER}.json`;
  // The default stays only when it already names a REAL org by the canonical rule: not the placeholder, not
  // `example` (whose file exists and is the annotated template), not a name without a config.
  const current = facts.defaultOrg;
  let currentIsReal = false;
  if (typeof current === "string" && existsSync(join(root, dir, "org", `${current}.json`))) {
    try {
      currentIsReal = isRealOrg(current, readJson(join(root, dir, "org", `${current}.json`)));
    } catch {
      currentIsReal = false;
    }
  }
  return {
    client, dir, org, configPath, factsPath, placeholder, measured: m.facts,
    removePlaceholder: existsSync(join(root, placeholder)),
    newDefault: current === org || currentIsReal ? null : org,
    keptDefault: currentIsReal && current !== org ? current : null,
    facts,
  };
}

/**
 * Do what is not done yet. Returns `{ client, done, already, owed }`. Throws an Error whose `changed` lists
 * what was changed before the failure (empty for a refusal of the plan).
 * `generate: false` leaves out the step that needs the installed tool; `failAt` is the test's own hook.
 */
export function adoptOrg({ root, org, measure, generate = true, failAt, fs = nodeFs }) {
  root = resolve(root);
  let p;
  try {
    p = plan({ root, org, measure });
  } catch (e) {
    throw Object.assign(new Error(e.message), { changed: [] });
  }
  const done = [];
  const already = [];
  const changed = [];
  const recordFile = setupRecordFile(root, p.client);
  // "Started", with what was measured, BEFORE the first change. A failure here has changed nothing of the project.
  try {
    updateSetupRecord(recordFile, org, { class: { ...p.measured, at: new Date().toISOString() }, adoption: { startedAt: new Date().toISOString() } }, fs);
  } catch (e) {
    throw Object.assign(new Error(`the adoption could not be recorded as started, so it was not started: ${e.message.split("\n")[0]}`), { changed: [] });
  }
  try {
    if (p.removePlaceholder) {
      rmSync(join(root, p.placeholder));
      changed.push(`${p.placeholder} removed`);
      done.push(`${p.placeholder} removed: a real org is configured`);
    } else already.push("the placeholder config is gone");
    if (p.newDefault) {
      const was = p.facts.defaultOrg;
      writeJsonAtomic(join(root, p.factsPath), { ...p.facts, defaultOrg: p.newDefault }, fs);
      changed.push(`${p.factsPath}: defaultOrg → ${p.newDefault}`);
      done.push(`${p.factsPath}: defaultOrg ${was === undefined ? "set to" : `${was} →`} ${p.newDefault}`);
    } else already.push(p.keptDefault ? `defaultOrg stays ${p.keptDefault} (a real org a person named; ${org} is a second org)` : `defaultOrg is ${org}`);
    if (failAt === "stage") throw new Error("(test) the index could not be written");
    // The index is brought to the intended state on EVERY run, whatever this run changed: the removal of the
    // placeholder, the engagement's facts, the org's config: these three paths only.
    if (existsSync(join(root, ".git"))) {
      const g = (args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      // The placeholder is gone from disk: gone from the index too, whether or not the index still had it.
      g(["rm", "--cached", "--ignore-unmatch", "-q", "--", p.placeholder]);
      g(["add", "--", p.factsPath, p.configPath]);
    }
  } catch (e) {
    throw Object.assign(new Error(`${e.message.split("\n")[0]}`), { changed });
  }

  const owed = [];
  if (generate) {
    if (!existsSync(join(root, "node_modules", "tsx"))) owed.push("npm ci", "npm run maps:refresh");
    else {
      const r = spawnSync(process.execPath, ["scripts/refresh-generated.mjs", "all"], { cwd: root, encoding: "utf8" });
      if (r.status === 0) done.push("the dependency record, the test index and the structure map: generated again");
      else owed.push("npm run maps:refresh");
    }
  }
  // "Complete" only now: staged, and nothing of the generated files owed.
  if (!owed.length) {
    try {
      const started = readSetupRecord(recordFile).doc.orgs?.[org]?.adoption?.startedAt;
      updateSetupRecord(recordFile, org, { adoption: { startedAt: started ?? new Date().toISOString(), completedAt: new Date().toISOString() } }, fs);
    } catch (e) {
      // Everything was done and only the mark is missing: a partial completion, said as one, never "nothing changed".
      throw Object.assign(new Error(`the adoption was carried out, and its completion could not be recorded (${e.message.split("\n")[0]}), so set-up will send you here once more`), { changed: [...changed, ...done.filter((d) => !changed.some((c) => d.startsWith(c.split(":")[0]))), "the index holds the adopted files"], partial: true });
    }
  }
  return { client: p.client, done, already, owed };
}

async function main(argv) {
  const usage = "usage: npm run client:org -- <org>     (the name of custom/<client>/org/<org>.json)";
  if (argv.length !== 1 || argv[0].startsWith("--")) {
    console.error(`\n  one org name is needed\n  ${usage}\n`);
    return 2;
  }
  const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  const { measureClass, FAILURES } = await import("./org-whoami.mjs");
  const measure = (alias) => {
    const m = measureClass(alias);
    return m.ok ? m : { ok: false, failure: FAILURES[m.failure] };
  };
  let r;
  try {
    r = adoptOrg({ root, org: argv[0], measure });
  } catch (e) {
    if (!e.changed?.length) console.error(`\n  REFUSED before anything was changed: ${e.message}\n  ${usage}\n`);
    else if (e.partial) console.error(`\n  PARTLY DONE. These were carried out:\n${e.changed.map((c) => `    · ${c}`).join("\n")}\n  what is missing: ${e.message}\n  Run the same command again: it changes nothing more and records the completion.\n`);
    else console.error(`\n  FAILED after these changes were made:\n${e.changed.map((c) => `    · ${c}`).join("\n")}\n  the failure: ${e.message}\n  Nothing is lost. Run the same command again: it completes what is left, the staging included.\n`);
    return 1;
  }
  console.log(`\nclient:org — ${argv[0]} (client ${r.client})`);
  for (const l of r.done) console.log(`  ✓ ${l}`);
  for (const l of r.already) console.log(`  · already: ${l}`);
  for (const l of r.owed) console.log(`  ! still to run: ${l}`);
  console.log(r.owed.length ? "\n  Not finished: run the lines above, then this command again.\n" : `\n  Done. Next: npm run verify   then   npm run setup:state\n`);
  return r.owed.length ? 3 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => process.exit(c));
