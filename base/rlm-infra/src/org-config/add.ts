// ══════════════════════════════════════════════════════════
// ── Adding an org — measure it, then write its config ──────
// ══════════════════════════════════════════════════════════
//
// Two entry points add an org: `npm run org:add` in a terminal and the UI's "Add sandbox". Both write a
// config whose every value was READ from the org, never typed — and both must write the same document,
// or the second to be edited becomes the one that is wrong. So the measuring and the writing live here;
// each entry point only decides how it learned the alias and the instance.
//
// ── What is never written, by either ──
//
// **No `writesAllowed`.** It is the HUMAN half of the two-check write gate and needs a stated reason — a
// sentence no tool can compose. That is also why adding an org from a browser is acceptable at all: the
// file it writes grants nothing. The permission is still added by hand, in git, where it is reviewed.
// **No secret** (`authMethod: "sf-cli"`), and **no `apiVersion`** (discovered per run, so an upgrade is
// never pinned out).

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isOrgConfigFile, type OrgProfile } from "@rlm/contracts";
import { ConnectionFactory } from "../connect";
import { classifyOrg, readOrgClassification, type OrgClassification } from "../write-gate";
import { loadOrgProfile } from "./index";
import { writeLocalIdentity } from "./local-identity";

/** An org name is a file name and a directory key: the same shape an alias may take, minus `@` and `+`. */
const ORG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export interface OrgIdentityInput {
  /** The config's key and file name. */
  org: string;
  /** The `sf` CLI alias the org is authenticated under. */
  alias: string;
  /** The org's own instance URL — what the CLI stored, not the login URL typed to reach it. */
  instanceUrl: string;
  username?: string;
  isReference?: boolean;
}

export interface MeasuredOrg extends OrgIdentityInput {
  facts: OrgClassification;
  apiVersion: string;
  /** IsSandbox or a TrialExpirationDate — the ORG half of the write gate would pass. */
  nonProd: boolean;
}

/**
 * Ask the org what it is, through the factory — the same connection path every run takes — and the same
 * reader the write gate uses, so the facts a config records are the facts the gate will judge.
 */
export async function measureOrg(input: OrgIdentityInput, factory = new ConnectionFactory()): Promise<MeasuredOrg> {
  if (!ORG_NAME.test(input.org)) {
    throw new Error(`org name "${input.org}" must be letters, digits, ".", "_" or "-" (it becomes a file name)`);
  }
  // Provisional: `isSandbox` is required to construct a profile and is NOT what gets written — the value
  // on disk is the org's answer below.
  const provisional: OrgProfile = {
    org: input.org,
    alias: input.alias,
    instanceUrl: input.instanceUrl,
    isSandbox: false,
    authMethod: "sf-cli",
  };
  const { conn } = factory.get(provisional);
  const apiVersion = await conn.apiVersion();
  const facts = await readOrgClassification(conn);
  return { ...input, facts, apiVersion, nonProd: classifyOrg(facts) !== "other" };
}

/** The config document — plain JSON with `$` documentation keys the loader strips. */
export function orgConfigDocument(m: MeasuredOrg, today: string): Record<string, unknown> {
  return {
    $comment: [
      "OrgProfile adapter input, written by `npm run org:add` or the UI's Add sandbox — every value below was",
      "MEASURED, not assumed.",
      `Read from the org on ${today}:`,
      `  IsSandbox ${m.facts.isSandbox} · OrganizationType ${m.facts.organizationType} · ` +
        `TrialExpirationDate ${m.facts.trialExpirationDate ?? "none"} · API v${m.apiVersion}`,
      "",
      "NEVER store a token, client id or client secret here. Secrets come from env;",
      "rlm-infra/secrets loads and redacts them. See docs/ARCHITECTURE.md — Connect.",
      "",
      "apiVersion is deliberately omitted: the connection DISCOVERS the highest version the org",
      "serves, so a platform upgrade does not silently pin us to an old one.",
    ],
    org: m.org,
    label: m.facts.name || m.org,
    alias: m.alias,
    instanceUrl: m.instanceUrl,
    // No `username`: WHO added the org is that person's fact, and goes to their local identity file
    // (`writeOrgConfig`) — a colleague cloning the repo would otherwise inherit another person's user.
    // Every token opened on this org is held to this id (connect/factory `open`) — measured, never typed.
    ...(m.facts.orgId ? { orgId: m.facts.orgId } : {}),
    isSandbox: m.facts.isSandbox,
    $isReference: [
      "TRUE marks the golden-baseline org: the one truth other orgs are tested against.",
      "Between two orgs where NEITHER is the reference, a difference means they DISAGREE — not that",
      "one is wrong — and the cross-org report says exactly that. Setting this to make a report",
      "quieter invents an authority that does not exist.",
    ],
    isReference: m.isReference === true,
    $writeGate: [
      "writesAllowed is absent, which means NO — and neither org:add nor the UI will ever add it.",
      "It is the HUMAN half of a two-check gate and needs a stated reason: a sentence about this",
      "engagement that no tool can write. The ORG half is already answered above:",
      m.nonProd
        ? m.facts.isSandbox
          ? "  this org reports IsSandbox true, so the org half would pass."
          : "  this org is NOT a sandbox; it reports a trial expiry in the future. A trial org is a separate class: the org half passes only with nonSandboxTrial { allowed, reason } in this file as well."
        : "  this org reports IsSandbox false AND no trial expiry in the future — it looks like PRODUCTION, and the org half would REFUSE.",
      "",
      "To allow writes, add both of these by hand and run `npm run write:verify` first:",
      '  "writesAllowed": true,',
      '  "writesAllowedReason": "<why this org may be written to, in one sentence>"',
    ],
    authMethod: "sf-cli",
    $externalClientAppExample: {
      $comment:
        "Set authMethod to 'external-client-app' and add this block for the headless/CI path. Values are env var NAMES, never the secrets themselves.",
      authMethod: "external-client-app",
      externalClientApp: {
        clientIdEnv: "RLM_ECA_CLIENT_ID",
        clientSecretEnv: "RLM_ECA_CLIENT_SECRET",
        loginUrl: "https://test.salesforce.com",
        scopes: ["api", "refresh_token", "web"],
        $scopeNote: "`web` is required only if this org's UI tests need a frontdoor session.",
      },
    },
  };
}

/**
 * The config already in `orgDir` that claims the CLI alias `m` would claim, if there is one.
 *
 * The registry refuses BOTH of two configs that share an alias (`listOrgs`: which org a name means would be a
 * matter of file order). (It refuses a shared org id too, but that cannot be reached from here: the loader
 * requires a config's file name to BE its org id, so the same id is the same file, refused above as existing.) So a second config written beside the first does not add an org — it takes the first
 * one away: measured on a live onboarding pass, where `org:add` under a new name for an alias already in use
 * left the dashboard refusing to start on either file. The rule is asked HERE, before anything is written,
 * so adding can never produce the state loading refuses.
 *
 * A file that does not load claims nothing the registry would count, so it is not a collision; the registry
 * reports it as broken on its own.
 */
function collidingConfig(orgDir: string, m: MeasuredOrg): string | undefined {
  if (!existsSync(orgDir)) return undefined;
  for (const file of readdirSync(orgDir).filter(isOrgConfigFile).sort()) {
    let existing: OrgProfile;
    try {
      existing = loadOrgProfile(join(orgDir, file));
    } catch {
      continue;
    }
    if (existing.alias === m.alias) return file;
  }
  return undefined;
}

/**
 * Write the config into `orgDir` and prove the loader accepts it. Refuses to overwrite: an existing
 * config may carry a hand-written `writesAllowed` and its reason, which a re-measure must never erase.
 * Refuses, before writing anything, a config that would collide with one already there (`collidingConfig`).
 * Returns the path written.
 */
export function writeOrgConfig(orgDir: string, m: MeasuredOrg, today: string): string {
  const target = join(orgDir, `${m.org}.json`);
  if (existsSync(target)) throw new Error(`${target} already exists — refusing to overwrite it`);
  const clash = collidingConfig(orgDir, m);
  if (clash) {
    throw new Error(
      `${join(orgDir, clash)} already declares alias "${m.alias}" — nothing was written. ` +
        `Two configs of one engagement that claim one alias are BOTH refused when they are loaded, ` +
        `so a second one would make the existing config unusable too. Use that config, or sign in under a different alias.`,
    );
  }
  mkdirSync(orgDir, { recursive: true });
  writeFileSync(target, `${JSON.stringify(orgConfigDocument(m, today), null, 2)}\n`);
  // Read back through the REAL loader before claiming success: the document is a plain literal with
  // `$` keys, so `tsc` cannot check its field names, and a slip there once went green while every command
  // that loads the file would have rejected it.
  // The person who signed in is recorded as THEIR identity on this org, in their gitignored local file.
  if (m.username) writeLocalIdentity(target, m.org, { alias: m.alias, username: m.username });
  const loaded = loadOrgProfile(target);
  if (loaded.alias !== m.alias) {
    throw new Error(`wrote ${target} but the loader reads alias "${loaded.alias}", expected "${m.alias}"`);
  }
  return target;
}
