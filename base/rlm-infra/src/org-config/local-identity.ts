// ══════════════════════════════════════════════════════════
// ── A person's own identity on an org — the one part of an org config that differs per colleague ──
// ══════════════════════════════════════════════════════════
//
// An org config answers two questions with two different owners. WHICH org this is — its id, its address,
// whether the tool may write there — is the engagement's, decided once and committed. WHO the tool is on it —
// the CLI alias, the username behind it, the user standing for each persona — is a person's: a colleague
// signs in as their own user and binds their own QA users to the same roles. Keeping both in the shared file
// made the second question everyone's, so every colleague either edited a committed file or ran as somebody
// else.
//
// So the second half may come from `local/identity/{org}.json`, beside `org/`, gitignored. It may carry
// `alias`, `username` and `personas` and NOTHING else — every other key is refused by name rather than
// ignored, because a local file that could set `orgId`, `instanceUrl` or `writesAllowed` would be a second,
// uncommitted place to decide which org this is and whether it may be written to: the two-check write gate
// would be one person's edit away from one check. When the file sets `personas` it replaces the whole map,
// never merges: a mix of one person's seller and another's administrator is nobody's set of users.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { OrgProfile, PersonaBinding, PersonaId } from "@rlm/contracts";

/** The only keys a local identity file may set, besides `org` (which names the file's org) and `$` documentation. */
export const LOCAL_IDENTITY_KEYS = ["alias", "username", "personas"] as const;

/** `custom/{engagement}/org/{org}.json` → `custom/{engagement}/local/identity/{org}.json`. */
export function localIdentityPath(configPath: string): string {
  return join(dirname(dirname(configPath)), "local", "identity", basename(configPath));
}

/** What a local identity file holds, `$` keys already stripped. */
export interface LocalIdentity {
  org: string;
  alias?: string;
  username?: string;
  personas?: Record<PersonaId, PersonaBinding>;
}

/**
 * Check a parsed (documentation-stripped) local identity file against the org it sits beside. Throws naming
 * the file and the key; returns the file's content typed.
 */
export function validateLocalIdentity(parsed: unknown, org: string, file: string): LocalIdentity {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`local identity ${file}: must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj["org"] !== "string" || !obj["org"]) {
    throw new Error(`local identity ${file}: must name its org ("org": "${org}"), so a file copied from another sandbox cannot pass as this one's`);
  }
  if (obj["org"] !== org) {
    throw new Error(`local identity ${file}: is for org "${obj["org"]}", not "${org}" — it would bind another sandbox's users here`);
  }
  for (const key of Object.keys(obj)) {
    if (key === "org" || (LOCAL_IDENTITY_KEYS as readonly string[]).includes(key)) continue;
    throw new Error(
      `local identity ${file}: "${key}" cannot be set here — a local file may set only ${LOCAL_IDENTITY_KEYS.join(", ")}. ` +
        `The org's id, address and write gate come from the shared config, so they are decided once for the whole team.`,
    );
  }
  for (const key of ["alias", "username"] as const) {
    if (obj[key] !== undefined && (typeof obj[key] !== "string" || !(obj[key] as string).trim())) {
      throw new Error(`local identity ${file}: "${key}" is present but not a non-empty string`);
    }
  }
  return obj as unknown as LocalIdentity;
}

/** The shared profile with the local file's identity laid over it — the org half untouched. */
export function applyLocalIdentity(profile: OrgProfile, local: LocalIdentity, file: string): OrgProfile {
  return {
    ...profile,
    ...(local.alias !== undefined ? { alias: local.alias } : {}),
    ...(local.username !== undefined ? { username: local.username } : {}),
    ...(local.personas !== undefined ? { personas: local.personas } : {}),
    identityFile: file,
  };
}

/**
 * One Salesforce user behind two roles makes the second role prove nothing — its tests run with the first
 * role's rights. The org's own user MAY also be one role: a colleague whose own account already IS the
 * administrator need not create a second one. Usernames compare case-insensitively, as Salesforce's do.
 */
export function assertOneUserPerRole(personas: Readonly<Record<PersonaId, PersonaBinding>> | undefined, where: string): void {
  const seen = new Map<string, { id: PersonaId; username: string }>();
  for (const [id, b] of Object.entries(personas ?? {})) {
    const key = typeof b?.username === "string" ? b.username.trim().toLowerCase() : "";
    if (!key) continue;
    const first = seen.get(key);
    if (first) {
      throw new Error(
        `${where}: "${first.username}" is bound to both "${first.id}" and "${id}" — each role needs its own user, or the second proves nothing`,
      );
    }
    seen.set(key, { id, username: b.username });
  }
}

/** One change to a local identity: the person's own user, and/or one role's binding. */
export interface LocalIdentityChange {
  alias?: string;
  username?: string;
  persona?: { id: PersonaId; binding: PersonaBinding };
}

const HEADER = [
  "WHO you are on this org — your own CLI alias and username, and the user behind each persona role.",
  "Yours alone: this file is gitignored and never shared. The org's id, address and write gate come from",
  "the shared config beside `org/`; this file cannot change them, and the tool refuses one that tries.",
  "Written by the dashboard's Run as → Connect after each sign-in, with the username the ORG answered.",
  "No password or token belongs here — the sf CLI holds the tokens.",
];

/**
 * Record one change in the person's local identity file, creating it if needed, and return its path. The
 * shared config is never written. The result is checked before it replaces the old file — a change that
 * would put one user behind two roles is refused and the file stays as it was — and the write is atomic.
 */
export function writeLocalIdentity(configPath: string, org: string, change: LocalIdentityChange): string {
  const file = localIdentityPath(configPath);
  let current: Record<string, unknown> = { $comment: HEADER, org };
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, "utf-8").replace(/^\uFEFF/, "")) as Record<string, unknown>; // a BOM: see readJsonFile
    } catch (e) {
      throw new Error(`local identity ${file}: cannot be read (${(e as Error).message}) — fix or remove it before binding`);
    }
  }
  const next: Record<string, unknown> = { ...current };
  if (change.alias !== undefined) next["alias"] = change.alias;
  if (change.username !== undefined) next["username"] = change.username;
  if (change.persona) {
    next["personas"] = { ...((current["personas"] as Record<string, unknown> | undefined) ?? {}), [change.persona.id]: change.persona.binding };
  }
  const plain = Object.fromEntries(Object.entries(next).filter(([k]) => !k.startsWith("$")));
  validateLocalIdentity(plain, org, file);
  assertOneUserPerRole(plain["personas"] as Record<PersonaId, PersonaBinding> | undefined, `local identity ${file}`);

  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  return file;
}
