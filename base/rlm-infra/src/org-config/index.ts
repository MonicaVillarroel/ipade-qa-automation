// ══════════════════════════════════════════════════════════
// ── Loading an OrgProfile from disk ────────────────────────
// ══════════════════════════════════════════════════════════
//
// One reader for `custom/{client}/org/{org}.json`, because five near-identical copies of it
// had appeared across the scripts and that is the defect hard rule #3 names: two variants of one
// pattern, five times over, each free to drift.
//
// `$`-prefixed keys are stripped at every level. Org configs carry a lot of WHY — `$comment`,
// `$writeGate`, `$scopeNote` — and that prose is the most valuable thing in the file for the next
// person, so the loader has to tolerate it rather than the file having to give it up.
//
// This lives in infra, not contracts: contracts must stay free of I/O.

import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { referencePath } from "../rules/reference.mjs";
import { UI_CAP_MAX, type OrgProfile } from "@rlm/contracts";
import { LOGIN_AS_ALIAS_PREFIX } from "../connect/login-as";
import { applyLocalIdentity, assertOneUserPerRole, localIdentityPath, validateLocalIdentity } from "./local-identity";

/**
 * A config file's text as JSON, a leading byte-order mark dropped. Windows PowerShell 5 writes UTF-8 WITH a BOM
 * (`Set-Content -Encoding utf8`), and `JSON.parse` refuses the BOM as an unexpected token — so a colleague who made
 * their local identity file by hand there could not load any org. The BOM carries no content; dropping it is safe.
 */
export function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
}

/** Drop `$`-prefixed documentation keys at every level of a parsed config. */
export function stripDocKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDocKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (!key.startsWith("$")) out[key] = stripDocKeys(val);
    }
    return out;
  }
  return value;
}

/**
 * What an org id may be. It is not a label: it names a DIRECTORY — `artifacts/{org}`, `baselines/{org}`,
 * `recovery/{org}` — so it is a single path segment by construction. A separator or `..` would put one org's
 * captures, baselines or cleanup ledger somewhere else entirely, and that is refused here rather than at the
 * first write.
 */
export const ORG_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidOrgId(org: unknown): org is string {
  return typeof org === "string" && ORG_ID_PATTERN.test(org) && !org.includes("..");
}

/** The annotated template beside real configs — never an org, so its file name is not held to the rule below. */
const TEMPLATE_FILE = "example.json";

/**
 * Load and validate an org profile. The validation is deliberately shallow — the required
 * identity fields only — because everything else has a working default or is checked where it is
 * used (auth by `verify-auth`, the write gate by `assertWritesAllowed`). A loader that pretended
 * to validate the whole profile would invite callers to skip those.
 */
export function loadOrgProfile(path: string): OrgProfile {
  // The reference examples are never loaded as an org: the worked example under custom/_examples/ and every
  // engagement's annotated org/example.json. Judged on the RESOLVED path, here in the loader, so that no
  // spelling of the path and no way of starting a script gets past (../rules/reference.mjs).
  // The path is judged as the file system reads it, and the SAME canonical path is the one that is read.
  const reference = referencePath(path);
  if (reference.refusal) throw new Error(`org config refused: ${reference.refusal}`);
  let parsed: unknown;
  try {
    parsed = readJsonFile(reference.canonical);
  } catch (e) {
    throw new Error(`cannot read org config ${path}: ${(e as Error).message}`);
  }

  const profile = stripDocKeys(parsed) as OrgProfile;
  for (const field of ["org", "alias", "instanceUrl", "authMethod"] as const) {
    if (!profile[field]) {
      throw new Error(`org config ${path} is missing required field "${field}"`);
    }
    if (typeof profile[field] !== "string") {
      throw new Error(`org config ${path}: "${field}" must be a string, got ${typeof profile[field]}`);
    }
  }
  if (!isValidOrgId(profile.org)) {
    throw new Error(
      `org config ${path}: "org" must be one path segment of letters, digits, ".", "_" or "-" (no "/", "\\" or ".."), ` +
        `because it names this org's artifact, baseline and ledger directories — got ${JSON.stringify(profile.org).slice(0, 80)}`,
    );
  }
  validateFileName(profile, path);
  validateIdentityFields(profile, path);
  validateCaps(profile, path);
  return applyPersonaAccess(withLocalIdentity(profile, path), path);
}

/**
 * `caps: { ui: N, sessions: M }` — `ui` is refused unless a whole number from 1 to `UI_CAP_MAX`; `sessions` (how
 * many test sessions may work against the org at once, read by `kit/slots.ts`) unless a whole number from 1 to
 * `SESSIONS_CAP_MAX`; any other key is refused. Never clamped: a config asking for 5 and silently getting 3 would
 * read as the org being slow, and a key nothing reads (`data`, a typo) would read as a setting that took effect.
 */
const SESSIONS_CAP_MAX = 8;
function validateCaps(profile: OrgProfile, path: string): void {
  const raw: unknown = profile.caps;
  if (raw === undefined) return;
  const shape = `"caps" must be { "ui": <1–${UI_CAP_MAX}>, "sessions": <1–${SESSIONS_CAP_MAX}> }`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`org config ${path}: ${shape}`);
  for (const key of Object.keys(raw)) {
    if (key !== "ui" && key !== "sessions") throw new Error(`org config ${path}: "caps.${key}" is not a setting — ${shape}`);
  }
  const ui = (raw as { ui?: unknown }).ui;
  if (ui !== undefined && !(Number.isInteger(ui) && (ui as number) >= 1 && (ui as number) <= UI_CAP_MAX)) {
    throw new Error(`org config ${path}: "caps.ui" is ${JSON.stringify(ui)} — ${shape}`);
  }
  const sessions = (raw as { sessions?: unknown }).sessions;
  if (sessions !== undefined && !(Number.isInteger(sessions) && (sessions as number) >= 1 && (sessions as number) <= SESSIONS_CAP_MAX)) {
    throw new Error(`org config ${path}: "caps.sessions" is ${JSON.stringify(sessions)} — ${shape}`);
  }
}

/**
 * `personaAccess: { via: "login-as", personas }` → the `personas` map every door already reads, so the Run as list,
 * the fitness checks and the run line need no second code path. Applied AFTER the person's local identity, because
 * the switch starts from the operator's own alias and username, which may come from there.
 *
 * Each persona gets the alias `login-as:<operator alias>` — NOT a CLI alias. The alias guard refuses `:`, so code that
 * tried to sign one in, sign it out or read its token is stopped before it can touch the operator's own sign-in.
 *
 * Refused, by name: a malformed block; `personas` declared as well (here or in the local file) — one org, one way;
 * a persona whose user IS the operator.
 */
function applyPersonaAccess(profile: OrgProfile, path: string): OrgProfile {
  const raw: unknown = profile.personaAccess;
  if (raw === undefined) return profile;
  const shape = `"personaAccess" must be { "via": "login-as", "personas": { "<personaId>": "<username>" } }`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`org config ${path}: ${shape}`);
  const a = raw as { via?: unknown; personas?: unknown };
  if (a.via !== "login-as") throw new Error(`org config ${path}: ${shape} — "via" is ${JSON.stringify(a.via)}`);
  if (!a.personas || typeof a.personas !== "object" || Array.isArray(a.personas)) throw new Error(`org config ${path}: ${shape}`);
  const entries = Object.entries(a.personas as Record<string, unknown>);
  if (!entries.length) throw new Error(`org config ${path}: personaAccess lists no personas — ${shape}`);
  for (const [id, username] of entries) {
    if (!id.trim() || typeof username !== "string" || !username.trim()) {
      throw new Error(`org config ${path}: personaAccess persona "${id}" needs a non-empty username`);
    }
  }
  if (profile.personas) {
    throw new Error(
      `org config ${path} reaches its personas with Login As (personaAccess) AND binds them as CLI aliases ("personas"` +
        `${profile.identityFile ? `, from ${profile.identityFile}` : ""}). One org, one way: remove "personas"` +
        `${profile.identityFile ? " from that local file" : ""} — the QA users are the team's on this org, reached through your own sign-in.`,
    );
  }
  const operator = profile.username?.trim().toLowerCase();
  const personas: Record<string, { alias: string; username: string }> = {};
  for (const [id, username] of entries as Array<[string, string]>) {
    if (operator && username.trim().toLowerCase() === operator) {
      throw new Error(`org config ${path}: persona "${id}" is the operator's own user (${username}) — one user may not stand for two roles`);
    }
    personas[id] = { alias: `${LOGIN_AS_ALIAS_PREFIX}${profile.alias}`, username: username.trim() };
  }
  assertOneUserPerRole(personas, `org config ${path} (personaAccess)`);
  return { ...profile, personas };
}

/**
 * The person's own identity, when they have one — `local-identity.ts` says what it may replace and why
 * nothing else. Applied HERE, in the one loader, so every door, script and route sees the same identity; a
 * local file that is present but unreadable is an error, never a quiet return to the shared identity, which
 * would run as somebody else.
 */
function withLocalIdentity(profile: OrgProfile, path: string): OrgProfile {
  const file = localIdentityPath(path);
  if (basename(path) === TEMPLATE_FILE || !existsSync(file)) {
    assertOneUserPerRole(profile.personas, `org config ${path}`);
    return profile;
  }
  let parsed: unknown;
  try {
    parsed = readJsonFile(file);
  } catch (e) {
    throw new Error(`cannot read local identity ${file}: ${(e as Error).message}`);
  }
  const local = validateLocalIdentity(stripDocKeys(parsed), profile.org, file);
  validateIdentityFields(local as unknown as OrgProfile, file);
  const merged = applyLocalIdentity(profile, local, file);
  assertOneUserPerRole(merged.personas, `local identity ${file}`);
  return merged;
}

/**
 * The file name must BE the org id. Measured as the one way two orgs could silently share captures, baselines and
 * a cleanup ledger: a config copied by hand — `cp a.json b.json`, edit the alias and the URL, forget `"org"`. Both
 * files then load, both claim the first org's directories, and nothing anywhere says so. `org:add` writes the
 * file under the org's own name, so a config it made always passes.
 */
function validateFileName(profile: OrgProfile, path: string): void {
  const file = basename(path);
  if (file === TEMPLATE_FILE) return;
  const stem = basename(path, ".json");
  if (stem !== profile.org) {
    throw new Error(
      `org config ${path}: its file is named "${stem}" but its "org" is "${profile.org}". A copied config keeps the other ` +
        `org's id and would share that org's captures, baselines and cleanup ledger. Make them the same — ` +
        `npm run org:add writes both together.`,
    );
  }
}

/**
 * The identity half of a config is the one place the shallow rule above is broken, deliberately: a
 * persona binding is a CLAIM the run will later check against the org, and a binding that is missing
 * its alias or its username cannot be checked — it can only be trusted. So the loader refuses it here,
 * naming the persona, rather than letting `open()` fail later with a stranger error.
 */
function validateIdentityFields(profile: OrgProfile, path: string): void {
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
  if (profile.username !== undefined && !nonEmpty(profile.username)) {
    throw new Error(`org config ${path}: "username" is present but not a non-empty string`);
  }
  const personas: unknown = profile.personas;
  if (personas === undefined) return;
  if (!personas || typeof personas !== "object" || Array.isArray(personas)) {
    throw new Error(`org config ${path}: "personas" must be an object of personaId → { alias, username }`);
  }
  for (const [id, binding] of Object.entries(personas as Record<string, unknown>)) {
    if (!nonEmpty(id)) throw new Error(`org config ${path}: a persona has an empty id`);
    const b = binding as { alias?: unknown; username?: unknown } | null;
    if (!b || typeof b !== "object") throw new Error(`org config ${path}: persona "${id}" must be { alias, username }`);
    for (const key of ["alias", "username"] as const) {
      if (!nonEmpty(b[key])) {
        throw new Error(`org config ${path}: persona "${id}" is missing "${key}" — a binding without it cannot be verified`);
      }
    }
  }
}
