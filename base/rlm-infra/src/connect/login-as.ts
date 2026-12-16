// ══════════════════════════════════════════════════════════
// ── LoginAsAuth — a persona reached with Salesforce's own Login As ──
// ══════════════════════════════════════════════════════════
//
// The operator signs in ONLY as themselves. A run that names a persona on an org declaring
// `personaAccess: { via: "login-as" }` is switched into that persona's QA user by the platform — the same
// "Login" an administrator presses in Setup → Users. Nobody holds a QA user's password, MFA factor or token,
// and Setup Audit Trail records who logged in as whom.
//
// ── What was measured before this was written (on a sandbox, with several QA users and more than one operator) ──
//
//   - The switch needs NO session in any url: the operator's own token as the browser's `sid` cookie (the UI
//     door's existing session), then a plain navigation to `/servlet/servlet.su?oid=…&suorgadminid=…` — ids only.
//     The browser becomes the persona with no password, passkey or MFA prompt, the privileged user included.
//   - The persona session's `sid` (on the my-domain host) serves the REST API as the persona, and keeps doing so
//     after the browser that made it is closed. The operator's own token and CLI stay alive.
//   - Two such sessions — the same persona twice, or two personas — live side by side; neither ends the other.
//   - The OAuth endpoints refuse it: `/services/oauth2/userinfo` answers with a 302 to `/secur/logout.jsp`. So
//     identity is asked over REST for it (`identity.ts`, `session: "ui"`).
//   - Injecting that `sid` into a SECOND browser as a cookie does not log in — and ENDS the session. So a UI run
//     never receives this token: its own browser performs the switch (`BrowserDriver.switchUser`).
//
// ── Why a browser at all, and why it is a port ──
//
// Login As is a browser flow; there is no API to mint the session. The browser belongs to `rlm-ui-test` (tier 3)
// and this module is tier 0, so the switch arrives as a function — `LoginAsMinter` — that the composition root
// passes in. An entry point that passed none refuses a Login-As persona BY NAME; it never falls back to the
// operator, which would run a "seller" test with the operator's rights.

import { redactText } from "../log/redact";
import { askWho, IDENTITY_API_VERSION, IDENTITY_DEADLINE_MS, sameUsername } from "./identity";
import type { OrgProfile } from "@rlm/contracts";
import type { OperationLocks } from "../lock";
import type { AuthStrategy, OrgCredentials } from "./types";

/**
 * The alias the loader gives a Login-As persona. Deliberately NOT a CLI alias — `:` fails the alias guard in
 * `sf-cli.ts` — so a sign-in, sign-out or token read attempted with it is refused there instead of touching the
 * operator's own sign-in, which shares the rest of the string.
 */
export const LOGIN_AS_ALIAS_PREFIX = "login-as:";
export const isLoginAsAlias = (alias: string): boolean => alias.startsWith(LOGIN_AS_ALIAS_PREFIX);

/**
 * Will a run as `persona` on this org switch users with Login As? Answered from the profile alone — BEFORE anything is
 * opened — because the first Login As happens inside the opening (`LoginAsAuth.resolve` → the minter), and the
 * protection that must cover it has to be taken before it.
 */
export function reachesWithLoginAs(profile: OrgProfile, persona: string | undefined): boolean {
  const binding = persona ? profile.personas?.[persona] : undefined;
  return binding !== undefined && isLoginAsAlias(binding.alias);
}

/** Why a Login-As switch runs alone — one sentence, said wherever the exclusivity is asked for. */
export const LOGIN_AS_EXCLUSIVE = "a Login-As switch — concurrent switches into one persona are not measured";

/**
 * Every Login-As switch, from any door, made under an EXCLUSIVE lease on the org's ui plane — so no switch happens
 * while another persona run holds the plane, nor beside the org's own-user browser runs. Inside a context that
 * already holds the pool exclusively (a persona run that took it before opening its identity), the switch just runs.
 *
 * The lease is the PROCESS's registry: a second registry in one process would share its pid, and the slot files are
 * the only thing that makes another process wait. `orgOf` names the org the switch belongs to from the instance it
 * targets; the composition root knows the mapping.
 */
export function exclusiveMinter(
  minter: LoginAsMinter,
  locks: OperationLocks,
  orgOf: (instanceUrl: string) => string | undefined,
): LoginAsMinter {
  return (input) => {
    let org = orgOf(input.target.instanceUrl);
    if (!org) {
      try {
        org = new URL(input.target.instanceUrl).host;
      } catch {
        org = input.target.instanceUrl;
      }
    }
    return locks.withExclusive(
      { org, plane: "ui", type: "Login As switch", detail: input.target.username, exclusive: LOGIN_AS_EXCLUSIVE },
      () => minter(input),
    );
  };
}

/** The Login-As navigation for a signed-in administrator's browser. Ids only — no session ever travels in it. */
export function loginAsPath(orgId: string, userId: string, target = "/lightning/page/home"): string {
  const q = (v: string) => encodeURIComponent(v);
  return `/servlet/servlet.su?oid=${q(orgId)}&suorgadminid=${q(userId)}&retURL=${q(target)}&targetURL=${q(target)}`;
}

/** Who to switch into — asked of the org as the operator, never taken from a config alone. */
export interface LoginAsTarget {
  instanceUrl: string;
  orgId: string;
  userId: string;
  username: string;
}

/**
 * The port: switch a browser that starts as `operator` into `target` and hand back the persona's session id on the
 * my-domain host. Implemented by `rlm-ui-test` (`loginAsMinter`). Must throw `LoginAsRefusedError` /
 * `LoginAsUnavailableError` with a reason and never put a url or a cookie into a message.
 */
export type LoginAsMinter = (input: { operator: OrgCredentials; target: LoginAsTarget }) => Promise<string>;

/** The platform said no — a reason a person can act on, never a url. */
export class LoginAsRefusedError extends Error {
  constructor(
    readonly personaUsername: string,
    reason: string,
  ) {
    super(`Login As ${personaUsername} was refused: ${redactText(reason)}`);
    this.name = "LoginAsRefusedError";
  }
}

/** This entry point cannot perform a Login As at all — no browser was given to it, or none could start. */
export class LoginAsUnavailableError extends Error {
  constructor(message: string) {
    super(redactText(message));
    this.name = "LoginAsUnavailableError";
  }
}

export interface LoginAsAuthOptions {
  /** The operator's own strategy — the person's CLI sign-in. Cleanup and the switch both start from it. */
  operator: AuthStrategy;
  personaUsername: string;
  /** The org config's Organization Id, when recorded; otherwise the org's own answer is used. */
  orgId?: string;
  /** Absent → every resolve refuses with `LoginAsUnavailableError`. */
  minter?: LoginAsMinter;
  fetchFn?: typeof fetch;
  /** How long the look-up of the persona may take — the identity question's own limit unless a test shortens it. */
  lookupDeadlineMs?: number;
}

export class LoginAsAuth implements AuthStrategy {
  readonly kind = "login-as" as const;
  private cached: OrgCredentials | null = null;
  private inflight: Promise<OrgCredentials> | null = null;
  /**
   * Bumped by every `invalidate`. A switch started under an older generation still answers the caller that asked
   * for it, but never lands in the cache: after a reset, the next `resolve` must not be handed a session minted from
   * the sign-in that was just replaced.
   */
  private generation = 0;

  constructor(private readonly o: LoginAsAuthOptions) {}

  get personaUsername(): string {
    return this.o.personaUsername;
  }

  /**
   * What a UI browser STARTS with: the operator's own session. A persona session must never be handed to a second
   * browser (measured to end it), so the browser that runs the test signs in as the operator and switches itself.
   */
  operatorCredentials(): Promise<OrgCredentials> {
    return this.o.operator.resolve();
  }

  /** Drop the operator's cached token — the one re-issue a refused operator cookie earns. */
  invalidateOperator(): void {
    this.o.operator.invalidate();
  }

  /** The persona as the org knows it, asked AS THE OPERATOR: its Id and state, and the org's id. */
  async target(): Promise<LoginAsTarget> {
    return (await this.targetFor(await this.o.operator.resolve(), true)).target;
  }

  async resolve(): Promise<OrgCredentials> {
    if (this.cached) return this.cached;
    if (this.inflight) return this.inflight;
    const generation = this.generation;
    const p: Promise<OrgCredentials> = this.mint()
      .then((creds) => {
        if (generation === this.generation) this.cached = creds;
        return creds;
      })
      .finally(() => {
        // Only its OWN slot: after an invalidate a newer switch may already be in flight, and must not be orphaned.
        if (this.inflight === p) this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  invalidate(): void {
    this.generation++;
    this.cached = null;
    this.inflight = null;
  }

  private async mint(): Promise<OrgCredentials> {
    if (!this.o.minter) {
      throw new LoginAsUnavailableError(
        `persona ${this.o.personaUsername} is reached with Login As, and this entry point opened no browser to perform ` +
          "it. Run it from a door that can (the dashboard, `npm run e2e:*`, `npm run auth:verify`).",
      );
    }
    // `targetFor` hands back the operator it ACTUALLY used: after a 401 that is the refreshed one, and the minter
    // (which signs the browser in) and `instanceUrl` below must come from it, not from the expired one.
    const { target, operator } = await this.targetFor(await this.o.operator.resolve(), true);
    let sid: string;
    try {
      sid = await this.o.minter({ operator, target });
    } catch (e) {
      if (e instanceof LoginAsRefusedError || e instanceof LoginAsUnavailableError) throw e;
      throw new LoginAsRefusedError(target.username, (e as Error).message.split("\n")[0] ?? "unknown error");
    }
    const creds: OrgCredentials = { accessToken: sid, instanceUrl: operator.instanceUrl, username: target.username, session: "ui" };

    // ── Proven before it is used: the session's OWN answer, user and org ──
    const who = await askWho(creds, this.o.fetchFn ?? fetch);
    if (!sameUsername(who.username, target.username) || (who.userId && !sameId(who.userId, target.userId))) {
      throw new LoginAsRefusedError(target.username, `the switched session belongs to ${who.username}, not to ${target.username}`);
    }
    if (!who.organizationId || !sameId(who.organizationId, target.orgId)) {
      throw new LoginAsRefusedError(
        target.username,
        `the switched session answered for Organization ${who.organizationId ?? "(none)"}, not ${target.orgId}`,
      );
    }
    return creds;
  }

  private async targetFor(operator: OrgCredentials, retry: boolean): Promise<{ target: LoginAsTarget; operator: OrgCredentials }> {
    const fetchFn = this.o.fetchFn ?? fetch;
    const username = this.o.personaUsername;
    const soql = `SELECT Id, Username, IsActive FROM User WHERE Username = '${username.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    const deadlineMs = this.o.lookupDeadlineMs ?? IDENTITY_DEADLINE_MS;
    let res: Response;
    let body: { records?: Array<{ Id: string; Username: string; IsActive: boolean }> } = {};
    try {
      res = await fetchFn(`${operator.instanceUrl}/services/data/v${IDENTITY_API_VERSION}/query?q=${encodeURIComponent(soql)}`, {
        headers: { Authorization: `Bearer ${operator.accessToken}` },
        redirect: "manual",
        // A look-up that never answers must not hold the run, its slot and the switch forever.
        signal: AbortSignal.timeout(deadlineMs),
      });
      if (res.ok) body = (await res.json()) as typeof body;
    } catch (e) {
      const name = (e as Error | undefined)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new LoginAsRefusedError(username, `the org did not answer the user look-up within ${deadlineMs / 1000}s — nothing was switched`);
      }
      throw e;
    }
    if (res.status === 401 && retry) {
      this.o.operator.invalidate();
      return this.targetFor(await this.o.operator.resolve(), false);
    }
    if (!res.ok) {
      throw new LoginAsRefusedError(username, `the operator's session could not look the user up (HTTP ${res.status})`);
    }
    const rows = body.records ?? [];
    const user = rows[0];
    if (!user) throw new LoginAsRefusedError(username, "no such user on this org — check personaAccess in the org config");
    if (!user.IsActive) throw new LoginAsRefusedError(username, "the user is inactive on this org");
    if (operator.username && sameUsername(operator.username, user.Username)) {
      throw new LoginAsRefusedError(username, "that user IS the operator — one user may not stand for two roles");
    }
    const orgId = this.o.orgId ?? (await askWho(operator, fetchFn)).organizationId;
    if (!orgId) throw new LoginAsRefusedError(username, "the org's id could not be established, so the switch cannot be checked");
    return { target: { instanceUrl: operator.instanceUrl, orgId, userId: user.Id, username: user.Username }, operator };
  }
}

/** Salesforce ids compare on their first 15 characters. */
const sameId = (a: string, b: string): boolean => a.slice(0, 15) === b.slice(0, 15);
