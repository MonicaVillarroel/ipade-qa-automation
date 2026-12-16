// ── openAuthenticatedSession — the identity half ──
//
// `open.test.ts` proves the session mechanics: one cookie, one re-issue, no file. This file proves the
// claim the UI door now makes on top of them: the browser is opened as WHO the run says, or not at all.
// Neutral fixtures throughout — Zone A names no client, no real alias, no real username.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { BrowserDriver, BrowserDriverFactory, BrowserSessionOptions } from "@rlm/contracts";
import { IdentityMismatchError, IdentityUnavailableError, type AuthStrategy, type OrgCredentials } from "@rlm/infra";
import { openAuthenticatedSession } from "./open";
import { SessionRefusedError } from "./session";

const TOKEN_A = "00Dxx0000000000!AAAA.FIRST.TOKEN";
const TOKEN_B = "00Dxx0000000000!BBBB.SECOND.TOKEN";
const ORG_URL = "https://example-org.my.salesforce.com";
const SELLER = { personaId: "seller", username: "seller@example.invalid.demo" };

function fakeAuth(tokens: string[]): AuthStrategy & { invalidates: number } {
  let i = 0;
  return {
    kind: "sf-cli",
    invalidates: 0,
    async resolve(): Promise<OrgCredentials> {
      return { accessToken: tokens[Math.min(i, tokens.length - 1)]!, instanceUrl: ORG_URL };
    },
    invalidate() {
      this.invalidates++;
      i++;
    },
  };
}

const driver = {} as BrowserDriver;

function fakeOpen(refuse: Set<string> = new Set()) {
  const seen: BrowserSessionOptions[] = [];
  const open: BrowserDriverFactory = async (options) => {
    seen.push(options);
    const token = options.storageState.cookies[0]?.value ?? "";
    if (refuse.has(token)) throw new SessionRefusedError(`${ORG_URL}/?ec=302`);
    return driver;
  };
  return { open, seen };
}

/** An org that identifies TOKENS: `owners[token]` is who it says. Records the tokens it was asked about. */
function orgThatKnows(owners: Record<string, string>) {
  const asked: string[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    const token = String(new Headers(init?.headers).get("Authorization")).replace("Bearer ", "");
    asked.push(token);
    const who = owners[token];
    return who
      ? new Response(JSON.stringify({ preferred_username: who }), { status: 200, headers: { "Content-Type": "application/json" } })
      : new Response("{}", { status: 401 });
  };
  return { fetchFn, asked };
}

const base = { artifactsDir: "/dev/null", video: false } as const;

test("identity — positive control: the org agrees → the browser opens and provenance carries the ORG's answer", async () => {
  const org = orgThatKnows({ [TOKEN_A]: "Seller@Example.Invalid.Demo" });
  const { open, seen } = fakeOpen();
  const got = await openAuthenticatedSession({ ...base, auth: fakeAuth([TOKEN_A]), open, identity: SELLER, fetchFn: org.fetchFn });

  assert.equal(got.browser, driver);
  assert.deepEqual(got.session.identity, { personaId: "seller", username: "Seller@Example.Invalid.Demo" });
  assert.match(got.session.note, /identity verified: Seller@Example\.Invalid\.Demo/);
  assert.deepEqual(org.asked, [TOKEN_A], "asked once, about the token that became the cookie");
  assert.equal(seen.length, 1);
});

test("identity — NEGATIVE CONTROL: the org names someone else → refused, and the browser is NEVER opened", async () => {
  // The defect this exists for: an alias bound as the seller is actually logged in as the administrator.
  // The cookie of the wrong user must not reach a Lightning page — not even to be closed afterwards.
  const org = orgThatKnows({ [TOKEN_A]: "admin@example.invalid.demo" });
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  const { open, seen } = fakeOpen();
  await assert.rejects(
    openAuthenticatedSession({ ...base, auth, open, identity: SELLER, fetchFn: org.fetchFn }),
    (e: unknown) => e instanceof IdentityMismatchError && e.actual === "admin@example.invalid.demo",
  );
  assert.equal(seen.length, 0, "no browser was opened with the wrong user's cookie");
  assert.equal(auth.invalidates, 0, "a mismatch is not a dead token — nothing is re-issued");
});

test("identity — a re-issued token is PROVEN AGAIN: the second token is asked about, not assumed", async () => {
  const org = orgThatKnows({ [TOKEN_A]: SELLER.username, [TOKEN_B]: SELLER.username });
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  const { open } = fakeOpen(new Set([TOKEN_A])); // the cookie with TOKEN_A is refused by the page
  const got = await openAuthenticatedSession({ ...base, auth, open, identity: SELLER, fetchFn: org.fetchFn });

  assert.equal(got.session.attempts, 2);
  assert.deepEqual(org.asked, [TOKEN_A, TOKEN_B], "identity checked on BOTH tokens");
  assert.equal(got.creds.accessToken, TOKEN_B);
});

test("identity — a re-issued token owned by someone ELSE is refused: the second proof is real", async () => {
  const org = orgThatKnows({ [TOKEN_A]: SELLER.username, [TOKEN_B]: "admin@example.invalid.demo" });
  const { open, seen } = fakeOpen(new Set([TOKEN_A]));
  await assert.rejects(
    openAuthenticatedSession({ ...base, auth: fakeAuth([TOKEN_A, TOKEN_B]), open, identity: SELLER, fetchFn: org.fetchFn }),
    IdentityMismatchError,
  );
  assert.equal(seen.length, 1, "only the first (refused) open happened; the second token never became a cookie");
});

test("identity — a 401 from userinfo is a refused token: ONE re-issue, then the second answer stands", async () => {
  const org = orgThatKnows({ [TOKEN_B]: SELLER.username }); // TOKEN_A is unknown → 401
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  const { open, seen } = fakeOpen();
  const got = await openAuthenticatedSession({ ...base, auth, open, identity: SELLER, fetchFn: org.fetchFn });

  assert.equal(auth.invalidates, 1);
  assert.equal(got.session.attempts, 2);
  assert.deepEqual(org.asked, [TOKEN_A, TOKEN_B]);
  assert.equal(seen.length, 1, "the dead token never reached the browser at all");
});

test("identity — a 401 twice propagates as itself; no third token is asked for", async () => {
  const org = orgThatKnows({});
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  await assert.rejects(
    openAuthenticatedSession({ ...base, auth, open: fakeOpen().open, identity: SELLER, fetchFn: org.fetchFn }),
    (e: unknown) => e instanceof IdentityUnavailableError && e.status === 401,
  );
  assert.equal(auth.invalidates, 1);
  assert.equal(org.asked.length, 2);
});

test("identity — no expected username → INERT, said in the note, and the org is asked nothing", async () => {
  const org = orgThatKnows({ [TOKEN_A]: SELLER.username });
  const got = await openAuthenticatedSession({ ...base, auth: fakeAuth([TOKEN_A]), open: fakeOpen().open, fetchFn: org.fetchFn });

  assert.equal(got.session.identity, undefined);
  assert.match(got.session.note, /identity not verified: no expected username/);
  assert.equal(org.asked.length, 0, "INERT asks nothing — and claims nothing");
});
