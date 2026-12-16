// ── openPageSession — the browser is WHO the run expects, on every attempt ──
//
// The script door (the kit's `run.browser()`) gets its page here. Until 2026-12-03 it named nobody, so neither the
// first sign-in nor the retry after a refused token was checked. These tests drive the session with a fake org, a fake
// browser and a fake Login-As switch: the expected user and org match → the page is handed over; a wrong user or a
// wrong org → refused before any browser starts; a refused token whose re-issue belongs to someone else → refused,
// not accepted. Neutral fixtures throughout: no client, no real alias, no real username.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { LoginAsAuth, type AuthStrategy, type OrgCredentials } from "@rlm/infra";
import type { Browser } from "playwright";
import { BrowserIdentityError, openPageSession, type PageSessionOptions } from "./page-session";

const TOKEN_A = "00Dxx0000000000!AAAA.FIRST.TOKEN";
const TOKEN_B = "00Dxx0000000000!BBBB.SECOND.TOKEN";
const ORG_URL = "https://example-org.my.salesforce.com";
const ORG_ID = "00Dxx0000000001AAA";
const OTHER_ORG = "00Dxx0000000002AAA";
const OPERATOR = "operator@example.invalid.demo";
const SELLER = "seller@example.invalid.demo";
const SELLER_ID = "005xx0000000001AAA";

function fakeAuth(tokens: string[]): AuthStrategy & { invalidates: number } {
  let i = 0;
  return {
    kind: "sf-cli",
    invalidates: 0,
    async resolve(): Promise<OrgCredentials> {
      return { accessToken: tokens[Math.min(i, tokens.length - 1)]!, instanceUrl: ORG_URL, username: OPERATOR };
    },
    invalidate() {
      this.invalidates++;
      i++;
    },
  };
}

/** An org that knows whose each token is (user and org), and the persona a Login As would look up. 401 for an unknown token. */
function fakeOrg(owners: Record<string, { username: string; orgId: string }>, persona?: { Id: string; Username: string }) {
  const asked: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const token = String(new Headers(init?.headers).get("Authorization")).replace("Bearer ", "");
    const who = owners[token];
    if (!who) return new Response("{}", { status: 401 });
    if (String(url).includes("/query?")) {
      return new Response(JSON.stringify({ records: persona ? [{ ...persona, IsActive: true }] : [] }), { status: 200 });
    }
    asked.push(token);
    return new Response(JSON.stringify({ preferred_username: who.username, organization_id: who.orgId }), { status: 200 });
  };
  return { fetchFn, asked };
}

/** A browser whose landing page is the org's login page when the cookie is one of `refused`. */
function fakeBrowser(refused: Set<string> = new Set()) {
  const cookies: string[] = [];
  let closed = 0;
  const launch = async (): Promise<Browser> =>
    ({
      async newContext(o: { storageState: { cookies: { value: string }[] } }) {
        const token = o.storageState.cookies[0]?.value ?? "";
        cookies.push(token);
        const page = {
          async goto() {
            return null;
          },
          url: () => (refused.has(token) ? `${ORG_URL}/?ec=302` : `${ORG_URL}/lightning/page/home`),
          locator: () => ({ count: async () => 0 }),
          video: () => null,
        };
        return { newPage: async () => page, close: async () => {} };
      },
      async close() {
        closed++;
      },
    }) as unknown as Browser;
  return { launch, cookies, closed: () => closed };
}

const expectOperator = (over: Partial<{ username: string; orgId: string }> = {}): NonNullable<PageSessionOptions["identity"]> => ({
  personaId: "default",
  username: OPERATOR,
  orgId: ORG_ID,
  ...over,
});

test("page session — the org agrees on user and org → the page is handed over", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: "Operator@Example.Invalid.Demo", orgId: ORG_ID.slice(0, 15) } });
  const b = fakeBrowser();
  const s = await openPageSession({ auth: fakeAuth([TOKEN_A]), identity: expectOperator(), fetchFn: org.fetchFn, launch: b.launch });
  assert.equal(s.username, OPERATOR);
  assert.equal(s.reissued, false);
  assert.deepEqual(org.asked, [TOKEN_A], "asked once, about the token that became the cookie");
  assert.deepEqual(b.cookies, [TOKEN_A]);
});

test("page session — the token is another user's → refused before any browser starts, not retried", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: "admin@example.invalid.demo", orgId: ORG_ID } });
  const b = fakeBrowser();
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  await assert.rejects(openPageSession({ auth, identity: expectOperator(), fetchFn: org.fetchFn, launch: b.launch }), (e: unknown) => {
    assert.ok(e instanceof BrowserIdentityError);
    assert.match(e.message, /would sign in as admin@example\.invalid\.demo in Organization 00Dxx0000000001AAA, but this run expects operator@example\.invalid\.demo in Organization 00Dxx0000000001AAA/);
    assert.doesNotMatch(e.message, /AAAA\.FIRST|https?:/, "no token and no URL in the message");
    return true;
  });
  assert.equal(b.cookies.length, 0, "no browser was opened with the wrong user's cookie");
  assert.equal(auth.invalidates, 0, "a mismatch is not a dead token: nothing is re-issued");
});

test("page session — the right username in ANOTHER org → refused", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: OPERATOR, orgId: OTHER_ORG } });
  const b = fakeBrowser();
  await assert.rejects(openPageSession({ auth: fakeAuth([TOKEN_A]), identity: expectOperator(), fetchFn: org.fetchFn, launch: b.launch }), (e: unknown) => e instanceof BrowserIdentityError && /Organization 00Dxx0000000002AAA/.test(e.message));
  assert.equal(b.cookies.length, 0);
});

test("page session — a token refused on the landing, re-issued as ANOTHER user → refused, not accepted", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: OPERATOR, orgId: ORG_ID }, [TOKEN_B]: { username: "admin@example.invalid.demo", orgId: ORG_ID } });
  const b = fakeBrowser(new Set([TOKEN_A]));
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  await assert.rejects(openPageSession({ auth, identity: expectOperator(), fetchFn: org.fetchFn, launch: b.launch }), BrowserIdentityError);
  assert.equal(auth.invalidates, 1, "one re-issue, for the refused token");
  assert.deepEqual(org.asked, [TOKEN_A, TOKEN_B], "the re-issued token was asked about too");
  assert.deepEqual(b.cookies, [TOKEN_A], "the second token never became a cookie");
  assert.equal(b.closed(), 1, "the first browser was closed");
});

test("page session — a 401 when asked who the token is: one re-issue, proven again, and the right user goes on", async () => {
  const org = fakeOrg({ [TOKEN_B]: { username: OPERATOR, orgId: ORG_ID } });
  const b = fakeBrowser();
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  const s = await openPageSession({ auth, identity: expectOperator(), fetchFn: org.fetchFn, launch: b.launch });
  assert.equal(s.reissued, true);
  assert.deepEqual(b.cookies, [TOKEN_B], "the dead token never reached a browser");
});

test("page session — a 401 re-issued as ANOTHER user → refused", async () => {
  const org = fakeOrg({ [TOKEN_B]: { username: "admin@example.invalid.demo", orgId: ORG_ID } });
  const b = fakeBrowser();
  await assert.rejects(openPageSession({ auth: fakeAuth([TOKEN_A, TOKEN_B]), identity: expectOperator(), fetchFn: org.fetchFn, launch: b.launch }), BrowserIdentityError);
  assert.equal(b.cookies.length, 0);
});

test("page session — no identity named → no question asked (what a caller that names nobody gets)", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: "anyone@example.invalid.demo", orgId: OTHER_ORG } });
  const s = await openPageSession({ auth: fakeAuth([TOKEN_A]), fetchFn: org.fetchFn, launch: fakeBrowser().launch });
  assert.equal(s.username, OPERATOR);
  assert.equal(org.asked.length, 0);
});

// ── A persona reached with Login As: the operator's cookie, the operator's org, the target, the switch ──

function loginAs(fetchFn: typeof fetch, operator: AuthStrategy, orgId?: string): LoginAsAuth {
  return new LoginAsAuth({ operator, personaUsername: SELLER, fetchFn, ...(orgId ? { orgId } : {}) });
}

test("page session, Login As — operator in the expected org, target the expected user → switched and handed over", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: OPERATOR, orgId: ORG_ID } }, { Id: SELLER_ID, Username: SELLER });
  const switched: string[] = [];
  const s = await openPageSession({
    auth: loginAs(org.fetchFn, fakeAuth([TOKEN_A]), ORG_ID),
    identity: { personaId: "seller", username: SELLER, orgId: ORG_ID },
    fetchFn: org.fetchFn,
    launch: fakeBrowser().launch,
    switchUser: async (_page, to) => void switched.push(to.userId),
  });
  assert.equal(s.username, SELLER);
  assert.deepEqual(switched, [SELLER_ID], "the page is proven by the target's user Id");
  assert.deepEqual(org.asked, [TOKEN_A], "the operator's token was asked for its org");
});

test("page session, Login As — the operator's token is another org's → refused before the browser", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: OPERATOR, orgId: OTHER_ORG } }, { Id: SELLER_ID, Username: SELLER });
  const b = fakeBrowser();
  let switched = 0;
  await assert.rejects(
    openPageSession({
      auth: loginAs(org.fetchFn, fakeAuth([TOKEN_A]), ORG_ID),
      identity: { personaId: "seller", username: SELLER, orgId: ORG_ID },
      fetchFn: org.fetchFn,
      launch: b.launch,
      switchUser: async () => void switched++,
    }),
    (e: unknown) => e instanceof BrowserIdentityError && /Organization 00Dxx0000000002AAA/.test(e.message),
  );
  assert.equal(b.cookies.length, 0);
  assert.equal(switched, 0);
});

test("page session, Login As — the switch would go to another user than expected → refused", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: OPERATOR, orgId: ORG_ID } }, { Id: SELLER_ID, Username: SELLER });
  const b = fakeBrowser();
  await assert.rejects(
    openPageSession({
      auth: loginAs(org.fetchFn, fakeAuth([TOKEN_A]), ORG_ID),
      identity: { personaId: "seller", username: "dealdesk@example.invalid.demo", orgId: ORG_ID },
      fetchFn: org.fetchFn,
      launch: b.launch,
      switchUser: async () => {},
    }),
    BrowserIdentityError,
  );
  assert.equal(b.cookies.length, 0);
});

test("page session, Login As — the operator's re-issued token is another org's → refused on the retry", async () => {
  const org = fakeOrg({ [TOKEN_A]: { username: OPERATOR, orgId: ORG_ID }, [TOKEN_B]: { username: OPERATOR, orgId: OTHER_ORG } }, { Id: SELLER_ID, Username: SELLER });
  const b = fakeBrowser(new Set([TOKEN_A]));
  await assert.rejects(
    openPageSession({
      auth: loginAs(org.fetchFn, fakeAuth([TOKEN_A, TOKEN_B]), ORG_ID),
      identity: { personaId: "seller", username: SELLER, orgId: ORG_ID },
      fetchFn: org.fetchFn,
      launch: b.launch,
      switchUser: async () => {},
    }),
    BrowserIdentityError,
  );
  assert.deepEqual(b.cookies, [TOKEN_A], "only the refused first cookie reached a browser");
});
