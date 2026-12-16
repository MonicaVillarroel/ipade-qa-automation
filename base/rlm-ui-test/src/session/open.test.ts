// The retry rule, driven through fakes: no browser, no org, no CLI. What is under test is the DECISION —
// one re-issue on a refusal, none on anything else, and a provenance a report can print.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserDriver, BrowserDriverFactory, BrowserSessionOptions } from "@rlm/contracts";
import type { AuthStrategy, OrgCredentials } from "@rlm/infra";
import { openAuthenticatedSession } from "./open";
import { SessionRefusedError } from "./session";

const TOKEN_A = "00Dxx0000000000!AAAA.FIRST.TOKEN";
const TOKEN_B = "00Dxx0000000000!BBBB.SECOND.TOKEN";

/** An auth strategy that hands out `tokens` in order and counts what was asked of it. */
function fakeAuth(tokens: string[]): AuthStrategy & { resolves: number; invalidates: number } {
  let i = 0;
  return {
    kind: "sf-cli",
    resolves: 0,
    invalidates: 0,
    async resolve(): Promise<OrgCredentials> {
      this.resolves++;
      const accessToken = tokens[Math.min(i, tokens.length - 1)]!;
      return { accessToken, instanceUrl: "https://example-org.my.salesforce.com", username: "someone" };
    },
    invalidate() {
      this.invalidates++;
      i++;
    },
  };
}

const driver = {} as BrowserDriver;

/** A factory that refuses the tokens in `refuse` and records every storageState it was handed. */
function fakeOpen(refuse: Set<string>) {
  const seen: BrowserSessionOptions[] = [];
  const open: BrowserDriverFactory = async (options) => {
    seen.push(options);
    const token = options.storageState.cookies[0]?.value ?? "";
    if (refuse.has(token)) throw new SessionRefusedError("https://example-org.my.salesforce.com/?ec=302");
    return driver;
  };
  return { open, seen };
}

const base = { artifactsDir: "/dev/null", video: false } as const;

test("openAuthenticatedSession — a honoured token opens once, in memory, with both hosts", async () => {
  const auth = fakeAuth([TOKEN_A]);
  const { open, seen } = fakeOpen(new Set());
  const got = await openAuthenticatedSession({ ...base, auth, open });

  assert.equal(got.browser, driver);
  assert.equal(got.session.attempts, 1);
  assert.equal(got.session.reissued, false);
  assert.equal(auth.invalidates, 0, "nothing was invalidated on success");
  assert.equal(seen.length, 1);
  // The driver receives the OBJECT — there is no path, and nothing for a file to be.
  assert.ok(!("storageStatePath" in seen[0]!), "no path travels to the driver");
  assert.deepEqual(
    seen[0]!.storageState.cookies.map((c) => [c.domain, c.value]),
    [
      ["example-org.my.salesforce.com", TOKEN_A],
      ["example-org.lightning.force.com", TOKEN_A],
    ],
  );
  assert.equal(seen[0]!.instanceUrl, "https://example-org.my.salesforce.com", "the instance URL comes from the credentials");
});

test("openAuthenticatedSession — a refused token is re-issued ONCE through the strategy, then honoured", async () => {
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  const { open, seen } = fakeOpen(new Set([TOKEN_A]));
  const got = await openAuthenticatedSession({ ...base, auth, open });

  assert.equal(got.session.attempts, 2);
  assert.equal(got.session.reissued, true);
  assert.match(got.session.note, /re-issued/);
  assert.equal(auth.invalidates, 1, "invalidate() is what makes the CLI hand back a fresh token");
  assert.equal(auth.resolves, 2);
  assert.deepEqual(
    seen.map((s) => s.storageState.cookies[0]!.value),
    [TOKEN_A, TOKEN_B],
    "the second attempt carried the SECOND token, not the refused one again",
  );
  assert.equal(got.creds.accessToken, TOKEN_B, "the credentials handed back are the ones that worked");
});

test("openAuthenticatedSession — a second refusal propagates as itself; no third login is attempted", async () => {
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  const { open, seen } = fakeOpen(new Set([TOKEN_A, TOKEN_B]));
  await assert.rejects(openAuthenticatedSession({ ...base, auth, open }), (e: unknown) => e instanceof SessionRefusedError);
  assert.equal(seen.length, 2, "exactly two attempts — each one is a potential login row on a client org");
  assert.equal(auth.invalidates, 1);
});

test("openAuthenticatedSession — a failure that is NOT a refusal is never retried", async () => {
  // A browser that would not launch, an artifacts directory that cannot be written: re-issuing a token
  // fixes none of those, and a retry would only mask the real error behind a second copy of it.
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  let calls = 0;
  const open: BrowserDriverFactory = async () => {
    calls++;
    throw new Error("browserType.launch: executable does not exist");
  };
  await assert.rejects(openAuthenticatedSession({ ...base, auth, open }), /executable does not exist/);
  assert.equal(calls, 1);
  assert.equal(auth.invalidates, 0, "the token was not the problem, so it is not thrown away");
});

test("openAuthenticatedSession — the provenance note names no token and no URL", async () => {
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  const { open } = fakeOpen(new Set([TOKEN_A]));
  const got = await openAuthenticatedSession({ ...base, auth, open });
  for (const s of [got.session.note]) {
    assert.doesNotMatch(s, /00D[A-Za-z0-9]{12,15}!/, "no session id shape");
    assert.doesNotMatch(s, /https?:\/\//, "no URL — the note is printed into logs and reports");
  }
});

test("openAuthenticatedSession — a MAINTENANCE refusal is not answered with a re-issue (no token can fix it)", async () => {
  const auth = fakeAuth([TOKEN_A, TOKEN_B]);
  let attempts = 0;
  const open: BrowserDriverFactory = async () => {
    attempts++;
    throw new SessionRefusedError("https://example-org.my.salesforce.com/msg/maintenanceandavailable.jsp", {});
  };
  await assert.rejects(openAuthenticatedSession({ ...base, auth, open }), /scheduled maintenance/);
  assert.equal(attempts, 1, "one attempt: a second login row on a client org would buy nothing");
  assert.equal(auth.invalidates, 0);
});
