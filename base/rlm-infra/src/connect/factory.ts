// ══════════════════════════════════════════════════════════
// ── ConnectionFactory — cached PER ORG AND IDENTITY, never process-wide ──
// ══════════════════════════════════════════════════════════
//
// The previous implementations used a process-wide singleton; that silently breaks the
// moment one run touches two orgs — which is exactly what comparing a sandbox against
// a reference org does (HARVEST anti-pattern note). A factory instance is created at
// the composition root; two factories never share state.
//
// ── This is the ONE place identity is decided ──
//
// Every script and route obtains its connection here, and `scripts/lib/identity-source.contract.test.mjs`
// keeps it that way. So this is where a persona becomes an alias: `get(profile, "salesRep")` looks the
// role up in the org config's `personas` and builds the strategy from THAT alias; `get(profile)` builds
// it from the org's own alias, exactly as before personas existed. A role with no binding is refused by
// name — never a quiet fall-back to whoever authenticated the CLI.
//
// ── `get` decides, `open` PROVES ──
//
// `get` is synchronous and touches no network: it is what the cache is keyed on. `open` resolves the
// token and asks the org who it belongs to (`identity.ts`), refusing on a mismatch before the caller
// can create anything. A run that acts as a persona calls `open`; a read-only probe that does not care
// who it is may keep calling `get`. The identity `open` returns is the org's answer, for the run's
// identity line — PROVEN with the username, or INERT with the reason no check ran.
//
// ── Why `get` returns the strategy too ──
//
// The UI door constructed its own `SfCliAuth` beside the one inside the connection, and each held its
// own 60-second credential cache. A re-issue on one side left the other holding a different token for
// up to a minute — two live sessions on a design that claims one, and nothing that could notice. One
// call, one strategy, one cache: the connection's next request and the browser's cookie come from the
// same place, so an `invalidate()` on either reaches both.
//
// `deps` exists for the tests. The factory builds strategies itself, so a test can only observe the
// binding by supplying strategies it controls and a `fetch` it can read — the same seam `OrgConnection`
// opens for its own tests. `buildFor` is the persona-alias half of that seam.

import type { Log, OrgProfile, PersonaId, PersonaPolicy } from "@rlm/contracts";
import { OrgConnection } from "./connection";
import { ExternalClientAppAuth } from "./eca";
import { assertIdentity, assertSameOrg, IdentityUnavailableError, resolvePersona } from "./identity";
import { LoginAsAuth, type LoginAsMinter } from "./login-as";
import { SfCliAuth } from "./sf-cli";
import { DEFAULT_PERSONA_ID, type AuthStrategy, type OrgCredentials } from "./types";

/** A connection and the strategy it was built on — one identity, one credential cache. */
export interface OrgAccess {
  conn: OrgConnection;
  strategy: AuthStrategy;
}

/** What `open` learned about who this access is. Exactly one of `username` / `inert` is present. */
export type AccessIdentity =
  | { personaId: PersonaId; alias: string; username: string; verified: true }
  | { personaId: PersonaId; alias: string; verified: false; inert: string };

export interface VerifiedAccess extends OrgAccess {
  creds: OrgCredentials;
  identity: AccessIdentity;
}

/** Test seams. Production leaves all unset and gets `buildStrategy`, a bare `SfCliAuth` and the global `fetch`. */
export interface FactoryDeps {
  /** Builds the org-default strategy. */
  build?: (profile: OrgProfile) => AuthStrategy;
  /** Builds a persona's strategy from its bound alias. */
  buildFor?: (alias: string) => AuthStrategy;
  fetchFn?: typeof fetch;
  /**
   * How this process performs a Login As (`login-as.ts`), on an org whose personas are reached that way. Supplied by
   * the composition root from `rlm-ui-test`; absent → such a persona is refused by name, never run as the operator.
   */
  loginAs?: LoginAsMinter;
}

export interface OpenOptions {
  personaId?: PersonaId;
  policy?: PersonaPolicy;
}

export class ConnectionFactory {
  private readonly byKey = new Map<string, OrgAccess>();

  constructor(
    private readonly log?: Log,
    private readonly deps: FactoryDeps = {},
  ) {}

  /**
   * Resolve (or reuse) the access for this org under this identity. The org default builds from
   * `profile.alias`; a persona builds from the alias its binding names, and an unbound persona is
   * refused here, synchronously, before any token is asked for.
   */
  get(profile: OrgProfile, personaId: PersonaId = DEFAULT_PERSONA_ID): OrgAccess {
    // Keyed by everything the access is BUILT from, not by org and persona alone. A config edited while the
    // server ran (a new alias, another auth method, a persona re-bound, writesAllowed flipped) used to get the
    // OLD connection back: its strategy kept asking the old alias and `conn.profile` carried the old write
    // permission, while the runner checked the new profile — two answers to "who is this and may it write".
    const slot = `${profile.org}#${personaId}#`;
    const key = `${slot}${accessFingerprint(profile, personaId)}`;
    const existing = this.byKey.get(key);
    if (existing) return existing;
    // A different fingerprint for the same org and persona means the identity behind it changed — a rebind, a new
    // operator. The old access is DROPPED, not left beside the new one: a Login-As session minted for the previous
    // operator must not be reachable any more, and a stale entry is exactly how it would be.
    for (const k of [...this.byKey.keys()]) if (k.startsWith(slot)) this.byKey.delete(k);

    const strategy =
      personaId === DEFAULT_PERSONA_ID
        ? (this.deps.build ?? buildStrategy)(profile)
        : profile.personaAccess
          ? this.loginAsStrategy(profile, personaId)
          : (this.deps.buildFor ?? ((alias: string) => new SfCliAuth(alias)))(aliasFor(profile, personaId));
    const conn = new OrgConnection(profile, strategy, this.log, this.deps.fetchFn);
    // Credentials leave the factory only for an org that may be used: the strategy a caller gets asks the
    // connection's own gate before it hands a token out (a browser session, a persona's sign-in and an identity
    // check take their token from here, not through a request). A persona's strategy stands on the operator's,
    // which is the gated one, so it needs no wrapper of its own (and keeps its class, which callers ask for).
    // A factory given stand-ins (a strategy or a transport: tests only, see the gate's own list in connection.ts)
    // hands the stand-in out as it is.
    const standIn = !!(this.deps.build || this.deps.buildFor || this.deps.fetchFn);
    const access: OrgAccess = { conn, strategy: standIn || strategy instanceof LoginAsAuth ? strategy : gatedStrategy(strategy, conn) };
    this.byKey.set(key, access);
    return access;
  }

  /**
   * An explicit sign-in, rebind or undo for `personaId` on this org happened: its strategy must ask for its token
   * again. When it is the OPERATOR (the org default), every persona reached through it with Login As is DROPPED as well,
   * because those sessions were minted from the sign-in that just changed.
   *
   * Needed even when nothing in the profile changed: signing in again under the same alias as the same user leaves the
   * access fingerprint identical, so `get` would hand back the old access — and with it a persona session minted from
   * the previous sign-in. Dropping the Login-As accesses means the next `get` builds new ones; `invalidate` on the old
   * ones means a switch already in flight for them cannot put its result back into a cache anyone reads.
   */
  resetIdentity(profile: OrgProfile, personaId: PersonaId = DEFAULT_PERSONA_ID): void {
    const prefix = `${profile.org}#`;
    for (const [key, access] of [...this.byKey]) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length).split("#")[0];
      if (id === personaId) {
        access.strategy.invalidate();
      } else if (personaId === DEFAULT_PERSONA_ID && access.strategy instanceof LoginAsAuth) {
        access.strategy.invalidate();
        this.byKey.delete(key);
      }
    }
  }

  /**
   * A persona reached with Login As: the switch starts from the org default's strategy — the operator's own
   * sign-in, the same one that cleans up — so the persona can never outlive or outrank the person who asked for it.
   */
  private loginAsStrategy(profile: OrgProfile, personaId: PersonaId): AuthStrategy {
    const username = profile.personaAccess?.personas[personaId];
    if (!username) {
      throw new Error(
        `persona "${personaId}" is not listed in personaAccess on org "${profile.org}" ` +
          `(listed: ${Object.keys(profile.personaAccess?.personas ?? {}).join(", ") || "none"})`,
      );
    }
    return new LoginAsAuth({
      operator: this.get(profile).strategy,
      personaUsername: username,
      ...(profile.orgId ? { orgId: profile.orgId } : {}),
      ...(this.deps.loginAs ? { minter: this.deps.loginAs } : {}),
      ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {}),
    });
  }

  /**
   * `get`, then PROVE it: resolve the token and ask the org whose it is. A 401 is answered once by
   * invalidating the strategy and asking again — the same discipline `OrgConnection` applies to a
   * request — and a second refusal is the answer. With no expected username the check is INERT and
   * the returned identity says so; it is never reported as verified.
   */
  async open(profile: OrgProfile, opts: OpenOptions = {}): Promise<VerifiedAccess> {
    const who = resolvePersona(profile, opts.policy, opts.personaId);
    const access = this.get(profile, who.personaId);
    const fetchFn = this.deps.fetchFn ?? fetch;

    let creds = await access.strategy.resolve();
    // Whose ORG this token is — asked even when the username check is INERT: a token of another sandbox must
    // never be used on this org's behalf, whatever is or is not known about its user. See `assertSameOrg`.
    const orgCheck = { personaId: who.personaId, instanceUrl: profile.instanceUrl, ...(profile.orgId ? { orgId: profile.orgId } : {}) };
    if ("inert" in who) {
      await assertSameOrg(creds, orgCheck, fetchFn);
      return { ...access, creds, identity: { personaId: who.personaId, alias: who.alias, verified: false, inert: who.inert } };
    }
    if (who.username === undefined) {
      // Unreachable by construction — `resolvePersona` returns `inert` whenever it has no username —
      // but the type does not know that, and a silent `verified: true` here would be the worst outcome.
      return {
        ...access,
        creds,
        identity: { personaId: who.personaId, alias: who.alias, verified: false, inert: "no expected username" },
      };
    }

    const expected = { ...orgCheck, username: who.username };
    let actual: string;
    try {
      actual = await assertIdentity(creds, expected, fetchFn);
    } catch (e) {
      if (!(e instanceof IdentityUnavailableError) || e.status !== 401) throw e;
      this.log?.debug("identity check refused the token — re-resolving once", { org: profile.org, persona: who.personaId });
      access.strategy.invalidate();
      creds = await access.strategy.resolve();
      actual = await assertIdentity(creds, expected, fetchFn);
    }
    return { ...access, creds, identity: { personaId: who.personaId, alias: who.alias, username: actual, verified: true } };
  }
}

/** The alias a persona is bound to on this org, or a refusal that names the role. Sync, no I/O. */
/** The same strategy, whose every answer is preceded by the connection's org-use gate (kept per token: asked once). */
function gatedStrategy(raw: AuthStrategy, conn: OrgConnection): AuthStrategy {
  return {
    kind: raw.kind,
    resolve: async () => {
      const creds = await raw.resolve();
      await conn.assertUsable(creds);
      return creds;
    },
    invalidate: () => raw.invalidate(),
  };
}

function aliasFor(profile: OrgProfile, personaId: PersonaId): string {
  const binding = profile.personas?.[personaId];
  if (!binding) {
    const bound = Object.keys(profile.personas ?? {});
    throw new Error(
      `persona "${personaId}" has no binding on org "${profile.org}"` +
        (bound.length ? ` (bound here: ${bound.join(", ")})` : " (this org config declares no personas)") +
        ` — add it under "personas" in the org config, as { alias, username }`,
    );
  }
  return binding.alias;
}

/** Selection is data, not code: OrgProfile.authMethod picks the strategy. */
export function buildStrategy(profile: OrgProfile): AuthStrategy {
  switch (profile.authMethod) {
    case "sf-cli":
      return new SfCliAuth(profile.alias);
    case "external-client-app": {
      if (!profile.externalClientApp) {
        throw new Error(
          `org "${profile.org}" declares authMethod external-client-app but no externalClientApp config`,
        );
      }
      return new ExternalClientAppAuth(profile.externalClientApp);
    }
  }
}

/** What an org access is built from — a change to any of it is a different access. */
function accessFingerprint(profile: OrgProfile, personaId: PersonaId): string {
  const binding = personaId === DEFAULT_PERSONA_ID ? undefined : profile.personas?.[personaId];
  return JSON.stringify([
    profile.alias,
    // WHO is operating: a Login-As persona is minted from this person's sign-in, so another person — or the same
    // person rebound — is another access, never the previous one's session.
    profile.username ?? "",
    profile.personaAccess ?? null,
    profile.authMethod,
    profile.instanceUrl,
    profile.apiVersion ?? "",
    profile.writesAllowed ?? null,
    profile.writesAllowedReason ?? "",
    binding?.alias ?? "",
    binding?.username ?? "",
    (profile as { externalClientApp?: unknown }).externalClientApp ?? null,
  ]);
}
