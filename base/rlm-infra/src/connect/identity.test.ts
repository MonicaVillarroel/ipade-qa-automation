import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile, PersonaPolicy } from "@rlm/contracts";
import { ConnectionFactory } from "./factory";
import {
  assertIdentity,
  IdentityMismatchError,
  IdentityUnavailableError,
  PersonaRefusedError,
  resolvePersona,
  sameUsername,
  whoAmI,
} from "./identity";
import { DEFAULT_PERSONA_ID, type AuthStrategy, type OrgCredentials } from "./types";

// ── Fixtures — deliberately neutral. This is Zone A: no client, no real alias, no real username. ──

const ORG: OrgProfile = {
  org: "demo",
  alias: "demo-admin",
  username: "admin@example.invalid.demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: true,
  authMethod: "sf-cli",
  personas: {
    seller: { alias: "demo-seller", username: "seller@example.invalid.demo" },
    approver: { alias: "demo-approver", username: "approver@example.invalid.demo" },
  },
};

const POLICY: PersonaPolicy = {
  roles: [
    { id: "seller", label: "QA Seller" },
    { id: "approver", label: "QA Approver" },
    { id: "auditor", label: "QA Auditor" }, // declared, deliberately NOT bound on ORG
  ],
  default: "seller",
  cleanup: "approver",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A strategy whose token the test controls, per alias, with a real-shaped cache and invalidate(). */
function strategyFor(alias: string, tokens: Record<string, string>): AuthStrategy & { resolves: number } {
  let cached: OrgCredentials | null = null;
  return {
    kind: "sf-cli",
    resolves: 0,
    async resolve() {
      this.resolves++;
      return (cached ??= { accessToken: tokens[alias] ?? `tok-${alias}`, instanceUrl: "https://i", username: alias });
    },
    invalidate() {
      cached = null;
    },
  };
}

/** userinfo answers by TOKEN — the org identifies a token, not an alias. `owners` maps token → username. */
function orgThatKnows(owners: Record<string, string>, opts: { failFirstWith?: number } = {}) {
  const calls: string[] = [];
  let first = true;
  const fetchFn: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/services/oauth2/userinfo")) {
      const token = String(new Headers(init?.headers).get("Authorization")).replace("Bearer ", "");
      calls.push(token);
      if (first && opts.failFirstWith) {
        first = false;
        return json({ error: "invalid_session" }, opts.failFirstWith);
      }
      const who = owners[token];
      return who ? json({ preferred_username: who }) : json({}, 401);
    }
    return json({ totalSize: 0, done: true, records: [] });
  };
  return { fetchFn, calls };
}

// ══════════════════════════════════════════════════════════
// ── resolvePersona — choosing WHICH identity, and refusing by name ──
// ══════════════════════════════════════════════════════════

test("resolvePersona — nothing requested, no policy → the org default, verified against the config's username", () => {
  const r = resolvePersona(ORG, undefined);
  assert.deepEqual(r, { personaId: DEFAULT_PERSONA_ID, alias: "demo-admin", username: ORG.username, source: "org-default" });
});

test("resolvePersona — org default with NO username in the config is INERT, with the reason, never verified", () => {
  const { username: _drop, ...noUsername } = ORG;
  const r = resolvePersona(noUsername, undefined);
  assert.ok("inert" in r, "must be the inert branch");
  assert.match(r.inert, /declares no username/);
  assert.equal(r.alias, "demo-admin");
});

test("resolvePersona — the policy's default is taken when nothing is requested", () => {
  const r = resolvePersona(ORG, POLICY);
  assert.equal(r.personaId, "seller");
  assert.ok(!("inert" in r) && r.alias === "demo-seller" && r.username === "seller@example.invalid.demo");
  assert.equal(r.source, "binding");
});

test("resolvePersona — a requested role wins over the policy default", () => {
  const r = resolvePersona(ORG, POLICY, "approver");
  assert.equal(r.personaId, "approver");
  assert.ok(!("inert" in r) && r.alias === "demo-approver");
});

test("resolvePersona — a role the policy does not declare is REFUSED, naming it and the declared set", () => {
  assert.throws(
    () => resolvePersona(ORG, POLICY, "intruder"),
    (e: unknown) =>
      e instanceof PersonaRefusedError &&
      e.personaId === "intruder" &&
      /not declared/.test(e.message) &&
      /seller, approver, auditor/.test(e.message),
  );
});

test("resolvePersona — a declared role with no binding on this org is REFUSED and lists EVERY unbound role", () => {
  assert.throws(
    () => resolvePersona(ORG, POLICY, "auditor"),
    (e: unknown) =>
      e instanceof PersonaRefusedError &&
      e.personaId === "auditor" &&
      /no binding on org "demo"/.test(e.message) &&
      /Unbound on this org: auditor/.test(e.message),
  );
  // Two unbound roles → both named in one refusal, not one per round trip.
  const twoMissing: PersonaPolicy = { roles: [...POLICY.roles, { id: "guest", label: "Guest" }] };
  assert.throws(() => resolvePersona(ORG, twoMissing, "guest"), /Unbound on this org: auditor, guest/);
});

test("resolvePersona — without a policy, a requested role still needs a binding, and the refusal says where to add it", () => {
  assert.throws(() => resolvePersona(ORG, undefined, "nobody"), /"personas": \{ "nobody": \{ "alias", "username" \} \}/);
  const r = resolvePersona(ORG, undefined, "seller"); // bound, so fine without a policy
  assert.equal(r.personaId, "seller");
});

// ══════════════════════════════════════════════════════════
// ── whoAmI / assertIdentity — asking the org, and the comparison ──
// ══════════════════════════════════════════════════════════

test("whoAmI — reads preferred_username from the org's userinfo, sending the token as a Bearer", async () => {
  const seen: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    seen.push(`${String(url)} ${new Headers(init?.headers).get("Authorization")}`);
    return json({ preferred_username: "Seller@Example.Invalid.Demo" });
  };
  const who = await whoAmI({ accessToken: "t1", instanceUrl: "https://i" }, fetchFn);
  assert.equal(who, "Seller@Example.Invalid.Demo");
  assert.deepEqual(seen, ["https://i/services/oauth2/userinfo Bearer t1"]);
});

test("whoAmI — a non-2xx is IdentityUnavailableError carrying the status; the token is in no message", async () => {
  await assert.rejects(
    whoAmI({ accessToken: "SECRET-TOKEN", instanceUrl: "https://i" }, async () => json({}, 401)),
    (e: unknown) => e instanceof IdentityUnavailableError && e.status === 401 && !e.message.includes("SECRET-TOKEN"),
  );
  await assert.rejects(
    whoAmI({ accessToken: "t", instanceUrl: "https://i" }, async () => json({ sub: "x" })),
    /without a preferred_username/,
  );
});

test("sameUsername — case and surrounding whitespace do not make two logins different", () => {
  assert.equal(sameUsername("Seller@Example.Invalid.Demo", " seller@example.invalid.demo "), true);
  assert.equal(sameUsername("seller@example.invalid.demo", "approver@example.invalid.demo"), false);
});

test("assertIdentity — agreement returns the ORG's spelling; disagreement is IdentityMismatchError naming both", async () => {
  const ok = await assertIdentity(
    { accessToken: "t", instanceUrl: "https://i" },
    { personaId: "seller", username: "seller@example.invalid.demo" },
    async () => json({ preferred_username: "Seller@Example.Invalid.Demo" }),
  );
  assert.equal(ok, "Seller@Example.Invalid.Demo");

  await assert.rejects(
    assertIdentity(
      { accessToken: "t", instanceUrl: "https://i" },
      { personaId: "seller", username: "seller@example.invalid.demo" },
      async () => json({ preferred_username: "admin@example.invalid.demo" }),
    ),
    (e: unknown) =>
      e instanceof IdentityMismatchError &&
      e.personaId === "seller" &&
      e.expected === "seller@example.invalid.demo" &&
      e.actual === "admin@example.invalid.demo" &&
      /authenticated as someone else/.test(e.message),
  );
});

// ══════════════════════════════════════════════════════════
// ── ConnectionFactory.get — a persona builds from ITS alias, and is cached apart ──
// ══════════════════════════════════════════════════════════

test("factory.get — a persona's strategy is built from the BOUND alias, not the org's, and each identity is its own entry", () => {
  const built: string[] = [];
  const f = new ConnectionFactory(undefined, {
    build: (p) => strategyFor(p.alias, {}),
    buildFor: (alias) => (built.push(alias), strategyFor(alias, {})),
  });
  const seller = f.get(ORG, "seller");
  const approver = f.get(ORG, "approver");
  const org = f.get(ORG);
  assert.deepEqual(built, ["demo-seller", "demo-approver"]);
  assert.notEqual(seller, approver);
  assert.notEqual(seller, org);
  assert.equal(f.get(ORG, "seller"), seller, "same org+persona → same access");
});

test("factory.get — an unbound persona is refused SYNCHRONOUSLY, by name, before any token is asked for", () => {
  let resolved = 0;
  const f = new ConnectionFactory(undefined, {
    buildFor: () => ({ kind: "sf-cli", resolve: async () => (resolved++, { accessToken: "t", instanceUrl: "https://i" }), invalidate() {} }),
  });
  assert.throws(() => f.get(ORG, "auditor"), /persona "auditor" has no binding on org "demo" \(bound here: seller, approver\)/);
  const { personas: _none, ...noPersonas } = ORG;
  assert.throws(() => f.get(noPersonas, "seller"), /declares no personas/);
  assert.equal(resolved, 0);
});

// ══════════════════════════════════════════════════════════
// ── ConnectionFactory.open — PROVEN, refused, or INERT; never a tick it did not earn ──
// ══════════════════════════════════════════════════════════

function factoryOver(fetchFn: typeof fetch, tokens: Record<string, string> = {}) {
  return new ConnectionFactory(undefined, {
    build: (p) => strategyFor(p.alias, tokens),
    buildFor: (alias) => strategyFor(alias, tokens),
    fetchFn,
  });
}

test("open — positive control: the seller's alias answers as the seller → verified, with the org's answer", async () => {
  const org = orgThatKnows({ "tok-demo-seller": "seller@example.invalid.demo" });
  const a = await factoryOver(org.fetchFn).open(ORG, { policy: POLICY, personaId: "seller" });
  assert.deepEqual(a.identity, { personaId: "seller", alias: "demo-seller", username: "seller@example.invalid.demo", verified: true });
  assert.equal(org.calls.length, 1, "one userinfo call");
  assert.equal(a.creds.accessToken, "tok-demo-seller", "the creds returned are the persona's, for the cookie");
});

test("open — NEGATIVE CONTROL: the administrator's token bound under the seller's name is REFUSED before anything runs", async () => {
  // The exact defect this layer exists for: a binding says "seller", the CLI alias behind it is
  // actually logged in as the administrator. Without this check the run would proceed green, as admin,
  // under a report that says seller.
  const mislabelled: OrgProfile = { ...ORG, personas: { seller: { alias: "demo-admin", username: "seller@example.invalid.demo" } } };
  const org = orgThatKnows({ "tok-demo-admin": "admin@example.invalid.demo" });
  await assert.rejects(
    factoryOver(org.fetchFn).open(mislabelled, { personaId: "seller" }),
    (e: unknown) =>
      e instanceof IdentityMismatchError &&
      e.expected === "seller@example.invalid.demo" &&
      e.actual === "admin@example.invalid.demo",
  );
});

test("open — a 401 from userinfo is answered ONCE: invalidate, re-resolve, ask again; the second answer stands", async () => {
  const org = orgThatKnows({ "tok-demo-seller": "seller@example.invalid.demo" }, { failFirstWith: 401 });
  const f = factoryOver(org.fetchFn);
  const a = await f.open(ORG, { personaId: "seller" });
  assert.equal(a.identity.verified, true);
  assert.equal(org.calls.length, 2, "asked twice: refused, then verified");
  assert.equal((f.get(ORG, "seller").strategy as unknown as { resolves: number }).resolves, 2, "the strategy was re-resolved after invalidate()");
});

test("open — a 401 twice is the answer: it propagates, it does not loop", async () => {
  const org = orgThatKnows({}); // knows nobody → every userinfo is 401
  await assert.rejects(factoryOver(org.fetchFn).open(ORG, { personaId: "seller" }), (e: unknown) => e instanceof IdentityUnavailableError && e.status === 401);
  assert.equal(org.calls.length, 2);
});

test("open — a non-401 failure is NOT retried: a 500 propagates on the first call", async () => {
  const org = orgThatKnows({ "tok-demo-seller": "seller@example.invalid.demo" }, { failFirstWith: 500 });
  await assert.rejects(factoryOver(org.fetchFn).open(ORG, { personaId: "seller" }), (e: unknown) => e instanceof IdentityUnavailableError && e.status === 500);
  assert.equal(org.calls.length, 1);
});

test("open — the org default with a username in its config IS verified (the check works today, before any persona)", async () => {
  const org = orgThatKnows({ "tok-demo-admin": "admin@example.invalid.demo" });
  const a = await factoryOver(org.fetchFn).open(ORG);
  assert.deepEqual(a.identity, { personaId: DEFAULT_PERSONA_ID, alias: "demo-admin", username: "admin@example.invalid.demo", verified: true });
});

test("open — the org default with NO username is INERT: no userinfo call, verified:false, and the reason", async () => {
  const org = orgThatKnows({ "tok-demo-admin": "admin@example.invalid.demo" });
  const { username: _drop, ...noUsername } = ORG;
  const a = await factoryOver(org.fetchFn).open(noUsername);
  assert.equal(a.identity.verified, false);
  assert.ok(!a.identity.verified && /declares no username/.test(a.identity.inert));
  assert.equal(org.calls.length, 0, "an INERT check asks nothing — and claims nothing");
});

test("open — a refusal from resolvePersona happens before any token is resolved", async () => {
  const org = orgThatKnows({});
  await assert.rejects(factoryOver(org.fetchFn).open(ORG, { policy: POLICY, personaId: "auditor" }), PersonaRefusedError);
  assert.equal(org.calls.length, 0);
});

// The cache key was org + persona, so a config edited while the server ran got the OLD access back — its
// strategy kept the old alias and `conn.profile` the old write permission.
test("factory.get — an EDITED profile (alias, writesAllowed) is a different access; an identical one is reused", () => {
  const f = new ConnectionFactory(undefined, { build: (p) => strategyFor(p.alias, {}) });
  const before = f.get(ORG);
  assert.equal(f.get({ ...ORG }), before, "an equal profile object reuses the access");
  const realiased = f.get({ ...ORG, alias: "demo-new" });
  assert.notEqual(realiased, before);
  assert.equal(realiased.conn.profile.alias, "demo-new");
  const revoked = f.get({ ...ORG, writesAllowed: false });
  assert.notEqual(revoked, before);
  assert.equal(revoked.conn.profile.writesAllowed, false, "the connection carries the CURRENT write permission");
});
