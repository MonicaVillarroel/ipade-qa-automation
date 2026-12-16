#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── org:whoami / org:login — the sign-in, with no token on the screen ──
// ══════════════════════════════════════════════════════════════════════
//
//   npm run org:whoami -- <alias> [--config custom/<client>/org/<org>.json]
//   npm run org:login  -- <alias> --instance-url <https://…> [--browser chrome|edge|firefox]
//
// `sf org display` prints the access token, in its table and in `--json` alike. A person at a terminal can
// look away; an assistant that runs the command has the token in its conversation the moment it is printed.
// So this command runs the CLI itself, keeps what it answers, and prints an ALLOWLIST: alias, username,
// instance address, org Id, API version, connected status, and the org's class (sandbox, trial, other) from
// one query. Nothing else of the answer leaves this process, whatever the CLI adds to it later.
//
// A FAILURE prints nothing of the CLI's either. Its text is only read here, to choose one of a few fixed
// sentences (`FAILURES`): a masker over free text cannot know every shape a credential takes, and an error
// of a sign-in is exactly where one turns up (a bearer header, a URL with a session in it).
//
// `org:login` is `sf org login web` (the browser opens, the person signs in there) followed by the same
// allowlisted lines. With `--config`, `whoami` also says whether the signed-in org is the one the config
// names, by org Id: the check an existing project needs on a new colleague's machine.
//
// Plain ESM, no dependency: it runs on a bare clone. The CLI is found through the project's own tool
// folders too (`lib/local-tools.mjs`, loaded by the npm script).

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnCli } from "./lib/cli.mjs";
import { FAILURES, failureOf } from "../base/rlm-infra/src/rules/failures.mjs";
import { classOf, orgRefusal } from "./lib/org-class.mjs";

/** The same shape the engine accepts for an alias (`assertSafeAlias` in rlm-infra): it reaches a command line. */
export const SAFE_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,79}$/;
/** The fields that may be printed, by the names the CLI gives them, with the label each is printed under. */
export const ALLOWED = [
  ["alias", "alias"],
  ["username", "username"],
  ["instanceUrl", "instance"],
  ["id", "org Id"],
  ["apiVersion", "API version"],
  ["connectedStatus", "status"],
];

/** What each allowlisted value must look like. A value in another shape is not printed, whatever it is. */
const SHAPES = {
  alias: /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,79}$/,
  username: /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,180}$/,
  instanceUrl: /^https:\/\/[A-Za-z0-9.-]{1,200}\/?$/,
  id: /^00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/,
  apiVersion: /^\d{1,3}\.\d$/,
  connectedStatus: /^[A-Za-z][A-Za-z ]{0,40}$/,
};

/** The allowlisted facts of one `sf org display --json` answer, or which fixed failure it is. */
export function allowlisted(answer) {
  if (!answer || typeof answer !== "object") return { ok: false, failure: "other" };
  if (answer.status !== 0 || !answer.result || typeof answer.result !== "object") return { ok: false, failure: failureOf({ stdout: `${answer.name ?? ""} ${answer.message ?? ""}` }) };
  const facts = {};
  for (const [key] of ALLOWED) {
    const v = answer.result[key];
    const text = typeof v === "string" || typeof v === "number" ? String(v) : undefined;
    if (text !== undefined && SHAPES[key].test(text)) facts[key] = text;
  }
  return { ok: true, facts };
}

const sameOrg = (a, b) => typeof a === "string" && typeof b === "string" && a.length >= 15 && b.length >= 15 && a.slice(0, 15) === b.slice(0, 15);

/** What a config says about the signed-in org: the same org, another one, or nothing to compare. */
export function againstConfig(facts, config) {
  if (!config || typeof config !== "object") return { verdict: "unreadable", line: "the config could not be read" };
  if (!config.orgId) return { verdict: "no-id", line: `the config "${config.org ?? "?"}" records no orgId: nothing to compare the sign-in with` };
  if (!facts.id) return { verdict: "no-id", line: "the Salesforce CLI named no org Id" };
  return sameOrg(facts.id, config.orgId)
    ? { verdict: "same", line: `this sign-in is the org the config "${config.org}" names (org Id matches)` }
    : { verdict: "other", line: `this sign-in is ANOTHER org than the config "${config.org}" names: the alias points somewhere else. Sign in again with the config's own alias and address` };
}

/**
 * Who is signed in under an alias: `{ ok: true, facts }`, or `{ ok: false, failure }` with one of `FAILURES`.
 * Signed in means the CLI answered AND says "Connected": an answer with any other status is `expired`.
 */
export function display(alias, run = spawnCli) {
  const r = run("sf", ["org", "display", "--target-org", alias, "--json"], { encoding: "utf8" });
  if (r.notFound || r.error) return { ok: false, failure: failureOf(r) };
  let answer;
  try {
    answer = JSON.parse(String(r.stdout ?? ""));
  } catch {
    return { ok: false, failure: failureOf(r) };
  }
  const a = allowlisted(answer);
  if (a.ok && a.facts.connectedStatus !== "Connected") return { ok: false, failure: "expired", facts: a.facts };
  return a;
}

/**
 * The org's own facts about what it is, MEASURED: one query of Organization through the CLI. Returns
 * `{ ok: true, facts: { orgId, isSandbox, organizationType, trialExpirationDate }, class }` or a fixed failure.
 * The query's answer holds no credential; still, only these four values are taken from it.
 */
export function measureClass(alias, run = spawnCli, now = new Date()) {
  const r = run("sf", ["data", "query", "--query", "SELECT Id, IsSandbox, OrganizationType, TrialExpirationDate FROM Organization LIMIT 1", "--target-org", alias, "--json"], { encoding: "utf8" });
  if (r.notFound || r.error) return { ok: false, failure: failureOf(r) };
  let row;
  try {
    const answer = JSON.parse(String(r.stdout ?? ""));
    if (answer.status !== 0) return { ok: false, failure: failureOf({ stdout: `${answer.name ?? ""} ${answer.message ?? ""}` }) };
    row = answer.result?.records?.[0];
  } catch {
    return { ok: false, failure: failureOf(r) };
  }
  if (!row || typeof row.IsSandbox !== "boolean") return { ok: false, failure: "other" };
  const type = typeof row.OrganizationType === "string" && /^[A-Za-z][A-Za-z ]{0,60}$/.test(row.OrganizationType) ? row.OrganizationType : "";
  const expiry = typeof row.TrialExpirationDate === "string" && /^[0-9T:.+Z-]{10,35}$/.test(row.TrialExpirationDate) ? row.TrialExpirationDate : null;
  // The org's own Id, so that what was measured can be held against the Id in the config.
  const orgId = typeof row.Id === "string" && /^00D[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/.test(row.Id) ? row.Id : undefined;
  const facts = { ...(orgId ? { orgId } : {}), isSandbox: row.IsSandbox, organizationType: type, trialExpirationDate: expiry };
  return { ok: true, facts, class: classOf(facts, now) };
}

function print(facts) {
  for (const [key, label] of ALLOWED) if (facts[key] !== undefined) console.log(`  ${label.padEnd(12)} ${facts[key]}`);
}

function parse(argv) {
  const out = { positional: [] };
  const flags = { "--config": "config", "--instance-url": "instanceUrl", "--browser": "browser" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a in flags) {
      if (argv[i + 1] === undefined) return { error: `${a} needs a value` };
      out[flags[a]] = argv[++i];
    } else if (a.startsWith("--")) return { error: `unknown option ${a}` };
    else out.positional.push(a);
  }
  return out;
}

function main(argv) {
  const [mode, ...rest] = argv;
  const a = parse(rest);
  const usage =
    "usage: npm run org:whoami -- <alias> [--config custom/<client>/org/<org>.json]\n" +
    "       npm run org:login  -- <alias> --instance-url <https://…> [--browser chrome|edge|firefox]";
  if (a.error || a.positional.length !== 1 || !["whoami", "login"].includes(mode)) {
    console.error(`\n  ${a.error ?? "one sf alias is needed"}\n  ${usage}\n`);
    return 2;
  }
  const alias = a.positional[0];
  if (!SAFE_ALIAS.test(alias)) {
    console.error(`\n  "${alias}" is not a usable sf alias: letters, digits, dot, underscore, at, plus and hyphen\n`);
    return 2;
  }

  if (mode === "login") {
    if (!a.instanceUrl || !/^https:\/\/[A-Za-z0-9.-]+\/?$/.test(a.instanceUrl)) {
      console.error(`\n  --instance-url must be the login address: https://<host>, nothing after it\n  ${usage}\n`);
      return 2;
    }
    if (a.browser && !/^(chrome|edge|firefox)$/.test(a.browser)) {
      console.error("\n  --browser is chrome, edge or firefox\n");
      return 2;
    }
    console.log(`\norg:login — a browser window opens now. Sign in to ${a.instanceUrl} there; nothing is typed here.`);
    const args = ["org", "login", "web", "--alias", alias, "--instance-url", a.instanceUrl, ...(a.browser ? ["--browser", a.browser] : [])];
    // Its output is kept, not shown: only this command's own lines reach the screen.
    const r = spawnCli("sf", args, { encoding: "utf8" });
    if (r.notFound || r.error || r.status !== 0) {
      console.error(`\n  ✗ not signed in: ${FAILURES[failureOf(r)]}\n    Add --browser chrome when no window appeared.\n`);
      return 1;
    }
  }

  const d = display(alias);
  if (!d.ok) {
    console.error(`\n  ✗ alias "${alias}": ${FAILURES[d.failure]}\n`);
    return 1;
  }
  console.log(`\norg:whoami — ${alias}`);
  print(d.facts);
  let code = 0;
  // What kind of org it is, asked of the org itself.
  let config;
  if (a.config) {
    try {
      config = existsSync(a.config) ? JSON.parse(readFileSync(a.config, "utf8")) : undefined;
    } catch {
      config = undefined;
    }
  }
  const m = measureClass(alias);
  if (!m.ok) {
    // No measurement is a failure of this command, not a note: nothing may go on with an org whose class is unknown.
    console.log(`  ✗ class        NOT MEASURED: ${FAILURES[m.failure]}\n    Nothing is done with an org whose class is unknown: run this again until the line says what the org is.`);
    code = 1;
  } else {
    console.log(`  class        ${m.class === "sandbox" ? "sandbox (IsSandbox true)" : m.class === "trial" ? `trial or demo org, NOT a sandbox (${m.facts.organizationType || "type not stated"}, trial until ${m.facts.trialExpirationDate})` : `NOT a sandbox and no running trial (${m.facts.organizationType || "type not stated"})`}`);
    const no = orgRefusal(m.facts, config ?? {});
    if (no) {
      console.log(`  ✗ ${no}`);
      code = 1;
    }
  }
  if (a.config) {
    const v = againstConfig(d.facts, config);
    console.log(`  ${v.verdict === "same" ? "✓" : v.verdict === "other" ? "✗" : "!"} ${v.line}`);
    if (v.verdict === "other" || v.verdict === "unreadable") code = 1;
  }
  console.log("  (the access token is never printed by this command)\n");
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));

// The fixed sentences and their categories live with the other rules (base/rlm-infra/src/rules/failures.mjs): the
// engine's own sign-in and the org-use gate report failures in the same sentences.
export { FAILURES, failureOf };
