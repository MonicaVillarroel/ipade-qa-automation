// ══════════════════════════════════════════════════════════
// ── Identity — WHO the org says we are, checked, not assumed ──
// ══════════════════════════════════════════════════════════
//
// Three things live here, and they are one concern: choosing the identity a run should have,
// asking the org which identity it actually has, and refusing when the two disagree.
//
// ── Why ask the org, when the CLI already says who the alias is ──
//
// `sf org display` reports a username. That is the CLI's CLAIM about its own token; a config file
// carries another claim; a persona binding a third. None of them is the org. `/services/oauth2/userinfo`
// answers for the token in hand — whoever the org will treat every subsequent request as — and it is the
// only answer that cannot be wrong about that. A run labelled "as the seller" that actually went as the
// administrator is the false-PASS this project keeps finding, in its most expensive form: green, and a
// false statement. So the check is against the org, and a mismatch is a refusal before anything is
// created.
//
// ── PROVEN or INERT, never a third state ──
//
// When an expected username is known — a persona binding, or the org config's own `username` — the
// check runs and either passes or refuses. When none is known, `resolvePersona` says INERT with the
// reason, and the run's identity line prints that. It never prints a tick it did not earn.
//
// ── Where this sits ──
//
// The factory calls `assertIdentity` when it opens an access; the UI door calls it again on a re-issued
// token, because a token that changed is a token whose owner could have changed. One implementation,
// two call sites, and the driver never sees it — it receives a cookie and must stay that way.

import type { OrgProfile, PersonaId, PersonaPolicy } from "@rlm/contracts";
import { DEFAULT_PERSONA_ID, type OrgCredentials } from "./types";

// ── Choosing: which identity SHOULD this run have ──

/** The identity a run should have, fully resolved from policy + org config, or the reason it cannot be. */
export type PersonaResolution =
  | {
      personaId: PersonaId;
      /** The CLI alias to build the strategy from. */
      alias: string;
      /** The username the org must answer with. Absent only for the org default with no `username` in its config. */
      username?: string;
      /** How the alias was found — for the identity line, so a reader can tell a binding from a fallback. */
      source: "binding" | "org-default";
    }
  | { personaId: typeof DEFAULT_PERSONA_ID; alias: string; source: "org-default"; inert: string };

export class PersonaRefusedError extends Error {
  constructor(
    readonly personaId: PersonaId,
    message: string,
  ) {
    super(message);
    this.name = "PersonaRefusedError";
  }
}

/**
 * Resolve WHICH persona a run acts as and WHO that is on this org.
 *
 * - No policy and nothing requested → the org's own alias; verified against `profile.username` when the
 *   config carries one, INERT otherwise.
 * - A role requested (or the policy's default) → must be declared in the policy (when one exists) AND
 *   bound in `profile.personas`. Missing either is a refusal that names the role — and lists every
 *   declared role the org leaves unbound, because the second missing binding is found the same way as
 *   the first and should cost one round trip, not two.
 */
export function resolvePersona(
  profile: OrgProfile,
  policy: PersonaPolicy | undefined,
  requested?: PersonaId,
): PersonaResolution {
  const wanted = requested ?? policy?.default ?? DEFAULT_PERSONA_ID;

  if (wanted === DEFAULT_PERSONA_ID) {
    return profile.username
      ? { personaId: DEFAULT_PERSONA_ID, alias: profile.alias, username: profile.username, source: "org-default" }
      : {
          personaId: DEFAULT_PERSONA_ID,
          alias: profile.alias,
          source: "org-default",
          inert: `org config for "${profile.org}" declares no username — identity not verified`,
        };
  }

  if (policy && !policy.roles.some((r) => r.id === wanted)) {
    const known = policy.roles.map((r) => r.id).join(", ") || "(none)";
    throw new PersonaRefusedError(
      wanted,
      `persona "${wanted}" is not declared by this engagement's persona policy (declared: ${known})`,
    );
  }

  const bindings = profile.personas ?? {};
  const binding = bindings[wanted];
  if (!binding) {
    const declared = policy?.roles.map((r) => r.id) ?? [wanted];
    const unbound = declared.filter((id) => !bindings[id]);
    throw new PersonaRefusedError(
      wanted,
      `persona "${wanted}" has no binding on org "${profile.org}" — add "personas": { "${wanted}": { "alias", "username" } } ` +
        `to its org config. Unbound on this org: ${unbound.join(", ")}`,
    );
  }
  return { personaId: wanted, alias: binding.alias, username: binding.username, source: "binding" };
}

// ── Asking: who does the org say this token belongs to ──

export class IdentityUnavailableError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "IdentityUnavailableError";
  }
}

/**
 * The org's own answer for the token in hand. `preferred_username` is what Salesforce calls the login
 * name in this endpoint; the token itself is never logged and never part of any error message.
 */
export async function whoAmI(creds: OrgCredentials, fetchFn: typeof fetch = fetch): Promise<string> {
  return (await askWho(creds, fetchFn)).username;
}

/**
 * How long ONE userinfo request may take. It is asked BEFORE a working request and its own deadline, so without
 * one a userinfo that never answered held the run, its slot and its cleanup forever. It bounds that one request
 * only — not the whole operation, which may also resolve credentials, re-authorize after a 401 and clean up,
 * each under its own limits.
 */
export const IDENTITY_DEADLINE_MS = 30_000;

/** The identity question did not answer in time — the operation ends here, nothing else was sent. */
export class IdentityTimeoutError extends Error {
  constructor(readonly deadlineMs: number) {
    super(`no answer from the org within ${deadlineMs / 1000}s (GET /services/oauth2/userinfo) — nothing else was sent`);
    this.name = "IdentityTimeoutError";
  }
}

/**
 * The API version the REST identity question is asked at. Pinned, never "latest": the question must read the same
 * on every org, and 62.0 is served by every org this platform supports.
 */
export const IDENTITY_API_VERSION = "62.0";

/** The org's answer in full: the login name, and the Organization Id the token belongs to when the org says. */
export async function askWho(
  creds: OrgCredentials,
  fetchFn: typeof fetch = fetch,
  deadlineMs: number = IDENTITY_DEADLINE_MS,
): Promise<{ username: string; organizationId?: string; userId?: string }> {
  if (creds.session === "ui") return askWhoOverRest(creds, fetchFn, deadlineMs);
  const isDeadline = (e: unknown) => (e as Error | undefined)?.name === "TimeoutError" || (e as Error | undefined)?.name === "AbortError";
  let res: Response;
  try {
    res = await fetchFn(`${creds.instanceUrl}/services/oauth2/userinfo`, {
      headers: { Authorization: `Bearer ${creds.accessToken}` },
      // ── Never followed ──
      //
      // A redirect is never an answer to "who is this", and following one is not harmless: measured, userinfo
      // answers a browser session id with a 302 to `/secur/logout.jsp`, and a followed redirect re-sends the
      // Authorization header to that same-origin page. Asking who a session is must not be able to end it.
      redirect: "manual",
      signal: AbortSignal.timeout(deadlineMs),
    });
  } catch (e) {
    if (isDeadline(e)) throw new IdentityTimeoutError(deadlineMs);
    throw e;
  }
  if (res.status >= 300 && res.status < 400) {
    throw new IdentityUnavailableError(
      res.status,
      `the org answered "who is this token" with a redirect (HTTP ${res.status}) — not an OAuth token it accepts here`,
    );
  }
  if (!res.ok) {
    throw new IdentityUnavailableError(res.status, `the org would not say who this token belongs to (HTTP ${res.status})`);
  }
  const body = (await res.json().catch((e: unknown) => {
    if (isDeadline(e)) throw new IdentityTimeoutError(deadlineMs);
    return {};
  })) as { preferred_username?: unknown; organization_id?: unknown };
  if (typeof body.preferred_username !== "string" || !body.preferred_username) {
    throw new IdentityUnavailableError(res.status, "userinfo answered without a preferred_username");
  }
  return {
    username: body.preferred_username,
    ...(typeof body.organization_id === "string" && body.organization_id ? { organizationId: body.organization_id } : {}),
  };
}

/**
 * The same question for a browser session id (a Login-As session), which the OAuth endpoints refuse: the user from
 * `chatter/users/me`, the org from `SELECT Id FROM Organization` — both asked AS that session, so the answer is the
 * session's own, never the operator's. Redirects are not followed, for the reason `askWho` gives.
 */
async function askWhoOverRest(
  creds: OrgCredentials,
  fetchFn: typeof fetch,
  deadlineMs: number,
): Promise<{ username: string; organizationId?: string; userId?: string }> {
  const isDeadline = (e: unknown) => (e as Error | undefined)?.name === "TimeoutError" || (e as Error | undefined)?.name === "AbortError";
  const base = `${creds.instanceUrl}/services/data/v${IDENTITY_API_VERSION}`;
  const get = async (path: string): Promise<Record<string, unknown>> => {
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, {
        headers: { Authorization: `Bearer ${creds.accessToken}` },
        redirect: "manual",
        signal: AbortSignal.timeout(deadlineMs),
      });
    } catch (e) {
      if (isDeadline(e)) throw new IdentityTimeoutError(deadlineMs);
      throw e;
    }
    if (!res.ok) {
      throw new IdentityUnavailableError(res.status, `the org would not say who this session belongs to (HTTP ${res.status})`);
    }
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };
  const me = await get("/chatter/users/me");
  if (typeof me["username"] !== "string" || !me["username"]) {
    throw new IdentityUnavailableError(200, "chatter/users/me answered without a username");
  }
  const org = await get(`/query?q=${encodeURIComponent("SELECT Id FROM Organization")}`);
  const orgId = (org["records"] as Array<{ Id?: unknown }> | undefined)?.[0]?.Id;
  return {
    username: me["username"] as string,
    ...(typeof orgId === "string" && orgId ? { organizationId: orgId } : {}),
    ...(typeof me["id"] === "string" && me["id"] ? { userId: me["id"] as string } : {}),
  };
}

/**
 * A token of ANOTHER org — a persona bound to a different sandbox's alias, or an org config whose alias points at
 * the wrong sandbox. Its username can be exactly right; only the org is wrong. Refused before anything is created.
 */
export class OrgMismatchError extends Error {
  constructor(
    readonly personaId: PersonaId,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `persona "${personaId}": the token belongs to ${actual}, not to this org's ${expected} — the alias it is bound to ` +
        `is another org's. Refusing before anything is created.`,
    );
    this.name = "OrgMismatchError";
  }
}

/** Salesforce ids compare on their first 15 characters — the 18-character form only adds a case checksum. */
const sameOrgId = (a: string, b: string): boolean => a.slice(0, 15) === b.slice(0, 15);

/**
 * Is this token this org's? By Organization Id when the config recorded one (asked of the org), else by instance
 * host (what the token was issued for). Throws `OrgMismatchError`; returns the org id the org reported, if any.
 */
export async function assertSameOrg(
  creds: OrgCredentials,
  expected: { personaId: PersonaId; orgId?: string; instanceUrl: string },
  fetchFn: typeof fetch = fetch,
  known?: { organizationId?: string },
  deadlineMs: number = IDENTITY_DEADLINE_MS,
): Promise<void> {
  if (expected.orgId) {
    const reported = known ?? (await askWho(creds, fetchFn, deadlineMs));
    if (!reported.organizationId) {
      throw new IdentityUnavailableError(200, "userinfo answered without an organization_id, so the token's org cannot be checked");
    }
    if (!sameOrgId(reported.organizationId, expected.orgId)) {
      throw new OrgMismatchError(expected.personaId, `Organization ${expected.orgId}`, `Organization ${reported.organizationId}`);
    }
    return;
  }
  const host = (u: string) => {
    try {
      return new URL(u).host.toLowerCase();
    } catch {
      return u.toLowerCase();
    }
  };
  if (host(creds.instanceUrl) !== host(expected.instanceUrl)) {
    throw new OrgMismatchError(expected.personaId, `instance ${host(expected.instanceUrl)}`, `instance ${host(creds.instanceUrl)}`);
  }
}

// ── Refusing: the two answers must agree ──

export class IdentityMismatchError extends Error {
  constructor(
    readonly personaId: PersonaId,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `persona "${personaId}" expected the org to answer "${expected}" but it answered "${actual}" — ` +
        `the alias bound to this persona is authenticated as someone else. Refusing before anything is created.`,
    );
    this.name = "IdentityMismatchError";
  }
}

/** Usernames are case-insensitive on the platform; a check that was not would refuse a correct alias. */
export const sameUsername = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Ask the org, compare, refuse on disagreement. Returns the org's answer so the caller can record it —
 * the identity line prints what the ORG said, not what the config hoped.
 */
export async function assertIdentity(
  creds: OrgCredentials,
  expected: { personaId: PersonaId; username: string; orgId?: string; instanceUrl?: string },
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const who = await askWho(creds, fetchFn);
  if (!sameUsername(who.username, expected.username)) throw new IdentityMismatchError(expected.personaId, expected.username, who.username);
  // The username is right; is it the right ORG's user? See `assertSameOrg`.
  if (expected.instanceUrl !== undefined) {
    await assertSameOrg(creds, { personaId: expected.personaId, instanceUrl: expected.instanceUrl, ...(expected.orgId ? { orgId: expected.orgId } : {}) }, fetchFn, who);
  }
  return who.username;
}
