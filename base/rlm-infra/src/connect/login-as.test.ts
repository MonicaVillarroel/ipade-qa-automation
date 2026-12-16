import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { OrgConnection } from "./connection";
import { ConnectionFactory } from "./factory";
import { askWho, IdentityUnavailableError } from "./identity";
import { LoginAsAuth, LoginAsRefusedError, LoginAsUnavailableError, loginAsPath, type LoginAsMinter } from "./login-as";
import type { AuthStrategy, OrgCredentials } from "./types";

// Neutral fixtures — Zone A: no client, no real org, user or token.

const INSTANCE = "https://demo.example.invalid";
const ORG_ID = "00D000000000001AAA";
const OPERATOR = "operator@example.invalid.demo";
const PERSONA = "qa.seller@example.invalid.demo";
const PERSONA_ID = "005000000000001AAA";
const PERSONA_SID = "00D000000000001!PERSONA_SESSION_value";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function operatorStrategy(): AuthStrategy & { invalidated: number } {
  return {
    kind: "sf-cli",
    invalidated: 0,
    async resolve(): Promise<OrgCredentials> {
      return { accessToken: "00D000000000001!OPERATOR_token", instanceUrl: INSTANCE, username: OPERATOR };
    },
    invalidate() {
      this.invalidated++;
    },
  };
}

interface OrgFake {
  user?: { Id: string; Username: string; IsActive: boolean } | null;
  /** Who `chatter/users/me` says the persona session is. */
  me?: { username: string; id: string };
  sessionOrg?: string;
  calls: Array<{ url: string; auth: string; redirect: string | undefined }>;
}

function orgFetch(o: OrgFake): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = String((init?.headers as Record<string, string> | undefined)?.["Authorization"] ?? "");
    o.calls.push({ url, auth, redirect: init?.redirect });
    if (url.includes("/services/oauth2/userinfo")) return new Response("", { status: 302, headers: { Location: "/secur/logout.jsp" } });
    if (url.includes("chatter/users/me")) return json({ username: o.me?.username ?? PERSONA, id: o.me?.id ?? PERSONA_ID });
    const q = decodeURIComponent(url.split("q=")[1] ?? "");
    if (q.includes("FROM Organization")) return json({ records: [{ Id: o.sessionOrg ?? ORG_ID }] });
    if (q.includes("FROM User")) return json({ records: o.user === null ? [] : [o.user ?? { Id: PERSONA_ID, Username: PERSONA, IsActive: true }] });
    return json({}, 404);
  }) as typeof fetch;
}

/** `null` → no minter at all (an entry point that opened no browser); omitted → one that switches successfully. */
function auth(o: OrgFake, minter: LoginAsMinter | null = async () => PERSONA_SID) {
  return new LoginAsAuth({ operator: operatorStrategy(), personaUsername: PERSONA, orgId: ORG_ID, ...(minter ? { minter } : {}), fetchFn: orgFetch(o) });
}

test("the Login-As path carries ids only — no session, encoded", () => {
  const p = loginAsPath(ORG_ID, PERSONA_ID);
  assert.ok(p.startsWith("/servlet/servlet.su?oid=00D000000000001AAA&suorgadminid=005000000000001AAA&"), p);
  assert.ok(!/sid=|otp=|token/i.test(p), p);
});

test("a switched session is proven over REST, user AND org, before it is handed out — and cached", async () => {
  const o: OrgFake = { calls: [] };
  let minted = 0;
  const a = auth(o, async ({ target }) => {
    minted++;
    assert.equal(target.userId, PERSONA_ID, "the target's Id was asked of the org");
    assert.equal(target.orgId, ORG_ID);
    return PERSONA_SID;
  });
  const creds = await a.resolve();
  assert.equal(creds.session, "ui");
  assert.equal(creds.username, PERSONA);
  assert.equal(creds.accessToken, PERSONA_SID);
  assert.ok(!o.calls.some((c) => c.url.includes("userinfo")), "userinfo must never be asked about a browser session");
  assert.ok(o.calls.filter((c) => c.auth.includes("PERSONA_SESSION")).every((c) => c.redirect === "manual"));
  await a.resolve();
  assert.equal(minted, 1, "a second resolve reuses the proven session");
  a.invalidate();
  await a.resolve();
  assert.equal(minted, 2, "invalidate drops it");
});

test("no browser given to this entry point → refused by name, never the operator", async () => {
  await assert.rejects(auth({ calls: [] }, null).resolve(), LoginAsUnavailableError);
});

test("an unknown, an inactive, or the operator's own user is refused before any switch", async () => {
  const never: LoginAsMinter = async () => assert.fail("must not switch");
  await assert.rejects(auth({ calls: [], user: null }, never).resolve(), /no such user/);
  await assert.rejects(auth({ calls: [], user: { Id: PERSONA_ID, Username: PERSONA, IsActive: false } }, never).resolve(), /inactive/);
  await assert.rejects(auth({ calls: [], user: { Id: PERSONA_ID, Username: OPERATOR, IsActive: true } }, never).resolve(), /IS the operator/);
});

test("a switch that landed on another user, or another org, is refused", async () => {
  await assert.rejects(auth({ calls: [], me: { username: OPERATOR, id: "005000000000009AAA" } }).resolve(), (e: unknown) => {
    assert.ok(e instanceof LoginAsRefusedError);
    assert.match((e as Error).message, /belongs to operator@/);
    return true;
  });
  await assert.rejects(auth({ calls: [], sessionOrg: "00D000000000002AAA" }).resolve(), /Organization 00D000000000002AAA, not 00D000000000001AAA/);
});

test("a browser error that quotes a url with a session is redacted in the refusal", async () => {
  const leaky: LoginAsMinter = async () => {
    throw new Error("page.goto: net::ERR navigating to https://x/secur/frontdoor.jsp?sid=00D000000000001!AQSECRETvalue");
  };
  await assert.rejects(auth({ calls: [] }, leaky).resolve(), (e: unknown) => {
    assert.ok(e instanceof LoginAsRefusedError);
    assert.ok(!(e as Error).message.includes("AQSECRETvalue"), (e as Error).message);
    return true;
  });
});

test("askWho never follows a redirect: userinfo's 302 to logout is a refusal, not a page to visit", async () => {
  const o: OrgFake = { calls: [] };
  await assert.rejects(
    askWho({ accessToken: "t", instanceUrl: INSTANCE }, orgFetch(o)),
    (e: unknown) => e instanceof IdentityUnavailableError && e.status === 302,
  );
  assert.equal(o.calls[0]?.redirect, "manual");
});

test("askWho asks a browser session over REST — the session's own user and org", async () => {
  const o: OrgFake = { calls: [] };
  const who = await askWho({ accessToken: PERSONA_SID, instanceUrl: INSTANCE, session: "ui" }, orgFetch(o));
  assert.deepEqual(who, { username: PERSONA, organizationId: ORG_ID, userId: PERSONA_ID });
  assert.ok(!o.calls.some((c) => c.url.includes("userinfo")));
});

// ── The factory: which strategy, and no session outliving the operator who minted it ──

const PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo-me",
  username: OPERATOR,
  orgId: ORG_ID,
  instanceUrl: INSTANCE,
  isSandbox: true,
  authMethod: "sf-cli",
  personaAccess: { via: "login-as", personas: { seller: PERSONA } },
  personas: { seller: { alias: "login-as:demo-me", username: PERSONA } },
};

test("a persona on a Login-As org gets a LoginAsAuth built on the operator's own strategy", () => {
  const operator = operatorStrategy();
  const f = new ConnectionFactory(undefined, { build: () => operator, loginAs: async () => PERSONA_SID });
  const s = f.get(PROFILE, "seller").strategy;
  assert.ok(s instanceof LoginAsAuth);
  assert.equal(s.kind, "login-as");
  assert.equal(s.personaUsername, PERSONA);
});

test("another operator — or the same one rebound — never reaches the previous operator's persona access", () => {
  const f = new ConnectionFactory(undefined, { build: () => operatorStrategy(), loginAs: async () => PERSONA_SID });
  const first = f.get(PROFILE, "seller");
  const other = f.get({ ...PROFILE, username: "colleague@example.invalid.demo", alias: "demo-colleague" }, "seller");
  assert.notEqual(other, first);
  const again = f.get(PROFILE, "seller");
  assert.notEqual(again, first, "the first operator's access was dropped when the identity changed, not kept beside the new one");
});

// ── Review 2026-10-21: a re-sign-in must reach persona sessions; a hung look-up must end ──

test("the operator signing in again with the SAME alias and username drops every Login-As persona access", async () => {
  let minted = 0;
  const f = new ConnectionFactory(undefined, {
    build: () => operatorStrategy(),
    loginAs: async () => (minted++, PERSONA_SID),
    fetchFn: orgFetch({ calls: [] }),
  });
  const before = f.get(PROFILE, "seller");
  await before.strategy.resolve();
  assert.equal(minted, 1);
  f.resetIdentity(PROFILE); // the operator (org default) signed in again — nothing in the profile changed
  const after = f.get(PROFILE, "seller");
  assert.notEqual(after, before, "a new access, not the one minted from the previous sign-in");
  await after.strategy.resolve();
  assert.equal(minted, 2, "the persona is switched again from the new sign-in");
  await before.strategy.resolve();
  assert.equal(minted, 3, "the dropped access's own cache was cleared too, so nothing still holding it reuses the old session");
});

test("resetting a persona alone leaves the operator's other personas in place", () => {
  const f = new ConnectionFactory(undefined, { build: () => operatorStrategy(), loginAs: async () => PERSONA_SID });
  const two: OrgProfile = {
    ...PROFILE,
    personaAccess: { via: "login-as", personas: { seller: PERSONA, admin: "qa.admin@example.invalid.demo" } },
    personas: { ...PROFILE.personas, admin: { alias: "login-as:demo-me", username: "qa.admin@example.invalid.demo" } },
  };
  const admin = f.get(two, "admin");
  f.resetIdentity(two, "seller");
  assert.equal(f.get(two, "admin"), admin);
});

test("a switch already in flight when the reset came answers its caller but never lands in the cache", async () => {
  let release!: (sid: string) => void;
  let calls = 0;
  const a = auth({ calls: [] }, async () => {
    calls++;
    return calls === 1 ? new Promise<string>((r) => (release = r)) : PERSONA_SID;
  });
  const first = a.resolve();
  await new Promise((r) => setImmediate(r));
  a.invalidate(); // the reset arrives while the first switch is still running
  const second = a.resolve();
  release(PERSONA_SID);
  await first;
  await second;
  assert.equal(calls, 2, "after the reset a NEW switch ran instead of waiting for the old one");
  await a.resolve();
  assert.equal(calls, 2, "the cache holds the second switch's session, not the first");
});

test("a user look-up that never answers ends at its deadline with a reason, and nothing is switched", async () => {
  const hung = ((_: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
  const a = new LoginAsAuth({
    operator: operatorStrategy(),
    personaUsername: PERSONA,
    orgId: ORG_ID,
    minter: async () => assert.fail("must not switch"),
    fetchFn: hung,
    lookupDeadlineMs: 50,
  });
  await assert.rejects(a.resolve(), (e: unknown) => {
    assert.ok(e instanceof LoginAsRefusedError);
    assert.match((e as Error).message, /did not answer the user look-up within 0\.05s — nothing was switched/);
    return true;
  });
});

// ── Smoke finding 2026-10-21: the write path asked userinfo through `request`, which follows redirects ──

/** The profile without a recorded org id, so the transport compares hosts and these tests count only `whoIs`. */
const { orgId: _orgId, ...NO_ORG_ID } = PROFILE;

test("OrgConnection.whoIs asks a Login-As session over REST and never touches userinfo", async () => {
  const o: OrgFake = { calls: [] };
  const session: AuthStrategy = {
    kind: "login-as",
    resolve: async () => ({ accessToken: PERSONA_SID, instanceUrl: INSTANCE, username: PERSONA, session: "ui" }),
    invalidate: () => {},
  };
  const conn = new OrgConnection(NO_ORG_ID, session, undefined, orgFetch(o));
  assert.deepEqual(await conn.whoIs(), { userId: PERSONA_ID, organizationId: ORG_ID });
  assert.ok(!o.calls.some((c) => c.url.includes("userinfo")), "a browser session must never be sent to userinfo");
});

test("OrgConnection.whoIs does not follow userinfo's redirect for an OAuth token — it reports nothing instead", async () => {
  const o: OrgFake = { calls: [] };
  const conn = new OrgConnection(NO_ORG_ID, operatorStrategy(), undefined, orgFetch(o));
  assert.deepEqual(await conn.whoIs(), {});
  const asked = o.calls.filter((c) => c.url.includes("userinfo"));
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.redirect, "manual");
  assert.ok(!o.calls.some((c) => c.url.includes("logout")), "the logout page was never requested");
});

// ── Review finding: a recovered look-up must switch with the REFRESHED operator, not the expired one ──

test("old token -> 401 -> fresh token -> look-up succeeds: the minter receives only the fresh credentials", async () => {
  const FRESH_INSTANCE = "https://fresh.example.invalid";
  let issued = 0;
  const operator: AuthStrategy = {
    kind: "sf-cli",
    resolve: async () =>
      issued === 0
        ? { accessToken: "OLD_operator_token", instanceUrl: INSTANCE, username: OPERATOR }
        : { accessToken: "FRESH_operator_token", instanceUrl: FRESH_INSTANCE, username: OPERATOR },
    invalidate: () => void issued++,
  };
  const o: OrgFake = { calls: [] };
  const inner = orgFetch(o);
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const auth = String((init?.headers as Record<string, string> | undefined)?.["Authorization"] ?? "");
    if (String(input).includes("FROM+User") || decodeURIComponent(String(input)).includes("FROM User")) {
      if (auth.includes("OLD_operator_token")) return json([{ errorCode: "INVALID_SESSION_ID", message: "expired" }], 401);
    }
    return inner(input, init);
  }) as typeof fetch;
  const seen: OrgCredentials[] = [];
  const a = new LoginAsAuth({
    operator,
    personaUsername: PERSONA,
    orgId: ORG_ID,
    minter: async ({ operator: op, target }) => {
      seen.push(op);
      assert.equal(target.instanceUrl, FRESH_INSTANCE);
      return PERSONA_SID;
    },
    fetchFn,
  });
  const creds = await a.resolve();
  assert.equal(issued, 1, "the operator was invalidated exactly once");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.accessToken, "FRESH_operator_token", "the minter got the refreshed token, never the expired one");
  assert.equal(seen[0]?.instanceUrl, FRESH_INSTANCE);
  assert.equal(creds.instanceUrl, FRESH_INSTANCE, "the switched session's instanceUrl comes from the refreshed operator");
});

// ── Review finding: whoIs has ONE bounded refresh over every identity path ──

/** An org config WITH an org id, so `proveOrg` asks the org (and its 401 is the case under test). */
const WITH_ORG_ID = { ...NO_ORG_ID, orgId: ORG_ID };

function rotating(session?: "ui") {
  const state = { resolved: 0, invalidated: 0 };
  const strategy: AuthStrategy = {
    kind: session ? "login-as" : "sf-cli",
    resolve: async () => {
      state.resolved++;
      return {
        accessToken: `${session ? "00D000000000001!SESS" : "tok"}_${state.invalidated}`,
        instanceUrl: INSTANCE,
        username: OPERATOR,
        ...(session ? { session } : {}),
      };
    },
    invalidate: () => void state.invalidated++,
  };
  return { state, strategy };
}

test("whoIs — OAuth with an org id: the proof's first 401 earns exactly one invalidate and re-resolve, then answers", async () => {
  const { state, strategy } = rotating();
  let userinfo = 0;
  const fetchFn = (async (input: string | URL | Request) => {
    assert.ok(String(input).includes("/oauth2/userinfo"));
    userinfo++;
    // The first token is refused; the refreshed one answers (for the proof and for whoIs's own question).
    return state.invalidated === 0 ? json({}, 401) : json({ user_id: PERSONA_ID, organization_id: ORG_ID, preferred_username: OPERATOR });
  }) as typeof fetch;
  const conn = new OrgConnection(WITH_ORG_ID, strategy, undefined, fetchFn);
  assert.deepEqual(await conn.whoIs(), { userId: PERSONA_ID, organizationId: ORG_ID });
  assert.equal(state.invalidated, 1);
  assert.equal(state.resolved, 2);
  assert.equal(userinfo, 3, "refused proof, then proof + question with the fresh token");
});

test("whoIs — OAuth with an org id: a second 401 is a refusal, not a second refresh", async () => {
  const { state, strategy } = rotating();
  const conn = new OrgConnection(WITH_ORG_ID, strategy, undefined, (async () => json({}, 401)) as typeof fetch);
  await assert.rejects(conn.whoIs(), /expired or invalid/);
  assert.equal(state.invalidated, 1, "exactly one invalidate");
});

test("whoIs — UI session: the first 401 earns exactly one invalidate and re-resolve; a second 401 is a refusal", async () => {
  const ok = (url: string) =>
    url.includes("chatter/users/me") ? json({ username: PERSONA, id: PERSONA_ID }) : json({ records: [{ Id: ORG_ID }] });
  {
    const { state, strategy } = rotating("ui");
    const fetchFn = (async (input: string | URL | Request) => (state.invalidated === 0 ? json({}, 401) : ok(String(input)))) as typeof fetch;
    const conn = new OrgConnection(WITH_ORG_ID, strategy, undefined, fetchFn);
    assert.deepEqual(await conn.whoIs(), { userId: PERSONA_ID, organizationId: ORG_ID });
    assert.equal(state.invalidated, 1);
  }
  {
    const { state, strategy } = rotating("ui");
    const conn = new OrgConnection(WITH_ORG_ID, strategy, undefined, (async () => json({}, 401)) as typeof fetch);
    await assert.rejects(conn.whoIs(), (e: unknown) => e instanceof IdentityUnavailableError || (e as Error).name === "AuthExpiredError");
    assert.equal(state.invalidated, 1, "exactly one invalidate, then a refusal");
  }
});

test("whoIs — an org mismatch is refused at once, with no refresh", async () => {
  const { state, strategy } = rotating();
  const conn = new OrgConnection(WITH_ORG_ID, strategy, undefined, (async () =>
    json({ user_id: PERSONA_ID, organization_id: "00D000000000009AAA", preferred_username: OPERATOR })) as typeof fetch);
  await assert.rejects(conn.whoIs(), /belongs to Organization 00D000000000009AAA/);
  assert.equal(state.invalidated, 0);
});
