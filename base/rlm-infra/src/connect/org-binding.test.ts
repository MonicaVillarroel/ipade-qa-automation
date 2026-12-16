// ══════════════════════════════════════════════════════════
// ── A connection works only for the org it was built for — on EVERY path, not only `open()` ──
// ══════════════════════════════════════════════════════════
//
// The org check lived in `ConnectionFactory.open`; `get().conn` — what discovery, the catalog regression, the
// accounts picker and every read-only route use — never ran it. A profile of org A holding a token of org B then
// read B and could write B's catalog into A's capture. Each case below drives the transport with a fake `fetch`
// and records every call: before the org is proven, the only call allowed is the identity question itself.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { OrgConnection } from "./connection";
import { ConnectionFactory } from "./factory";
import type { AuthStrategy, OrgCredentials } from "./types";

const ORG_A = "00D000000000001AAA";
const ORG_B = "00D000000000002AAA";
const HOST_A = "https://org-a.my.salesforce.com";
const HOST_B = "https://org-b.my.salesforce.com";

const PROFILE_A: OrgProfile = {
  org: "org-a",
  alias: "org-a",
  instanceUrl: HOST_A,
  orgId: ORG_A,
  isSandbox: true,
  authMethod: "sf-cli",
  apiVersion: "68.0",
} as OrgProfile;

/** Which org each token belongs to, as the org would answer `userinfo`. */
const ORG_OF_TOKEN: Record<string, string> = { "token-a": ORG_A, "token-a2": ORG_A, "token-b": ORG_B };

/** A transport that answers userinfo by token, everything else with `work`, and records every call. */
function recordingFetch(work: (url: string, token: string) => Response = () => json({ totalSize: 0, done: true, records: [] })) {
  const calls: Array<{ url: string; token: string }> = [];
  const fetchFn = (async (url: string, init: { headers: Record<string, string> }) => {
    const token = init.headers["Authorization"]!.replace("Bearer ", "");
    calls.push({ url, token });
    if (url.endsWith("/services/oauth2/userinfo")) {
      const org = ORG_OF_TOKEN[token];
      return org ? json({ preferred_username: "someone@example.invalid", organization_id: org }) : json([{ errorCode: "INVALID_SESSION_ID" }], 401);
    }
    return work(url, token);
  }) as unknown as typeof fetch;
  return { calls, fetchFn, working: () => calls.filter((c) => !c.url.endsWith("/services/oauth2/userinfo")) };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A strategy handing out the given credentials in order — each `invalidate` moves to the next. */
function strategy(...seq: OrgCredentials[]): AuthStrategy & { invalidated: number } {
  let i = 0;
  const s = {
    kind: "sf-cli" as const,
    invalidated: 0,
    async resolve() {
      return seq[Math.min(i, seq.length - 1)]!;
    },
    invalidate() {
      s.invalidated++;
      i++;
    },
  };
  return s as unknown as AuthStrategy & { invalidated: number };
}

test("get().conn — a profile of org A holding org B's token is refused before any working query", async () => {
  const net = recordingFetch();
  const f = new ConnectionFactory(undefined, { build: () => strategy({ accessToken: "token-b", instanceUrl: HOST_A }), fetchFn: net.fetchFn });
  await assert.rejects(() => f.get(PROFILE_A).conn.query("SELECT Id FROM Product2"), (e: Error) => {
    assert.equal(e.name, "OrgMismatchError");
    assert.match(e.message, /Organization 00D000000000002AAA, not to this org's Organization 00D000000000001AAA/);
    assert.equal(e.message.includes("token-b"), false, "the token itself is never part of a message");
    return true;
  });
  assert.deepEqual(net.working(), [], "no query, describe or write reached the org");
});

test("get().conn — with no recorded org id, a token issued for another INSTANCE is refused with no network call at all", async () => {
  const net = recordingFetch();
  const { orgId: _drop, ...noId } = PROFILE_A as OrgProfile & { orgId?: string };
  const f = new ConnectionFactory(undefined, { build: () => strategy({ accessToken: "token-b", instanceUrl: HOST_B }), fetchFn: net.fetchFn });
  await assert.rejects(() => f.get(noId as OrgProfile).conn.query("SELECT Id FROM Product2"), /instance org-b\.my\.salesforce\.com, not to this org's instance org-a\.my\.salesforce\.com/);
  assert.deepEqual(net.calls, []);
});

test("open() — the same token is refused there too, and nothing but the identity question is asked", async () => {
  const net = recordingFetch();
  const f = new ConnectionFactory(undefined, { build: () => strategy({ accessToken: "token-b", instanceUrl: HOST_A }), fetchFn: net.fetchFn });
  await assert.rejects(() => f.open(PROFILE_A), /OrgMismatch|Organization 00D000000000002AAA/);
  assert.deepEqual(net.working(), []);
});

test("a token is proven ONCE: two queries on one verified token ask userinfo once", async () => {
  const net = recordingFetch();
  const conn = new OrgConnection(PROFILE_A, strategy({ accessToken: "token-a", instanceUrl: HOST_A }), undefined, net.fetchFn);
  await conn.query("SELECT Id FROM Product2");
  await conn.query("SELECT Id FROM Pricebook2");
  assert.equal(net.calls.filter((c) => c.url.endsWith("/userinfo")).length, 1);
  assert.equal(net.working().length, 2);
});

test("after a 401 the NEW token is proven again — org A's earlier proof does not cover a refreshed token of org B", async () => {
  // token-a is accepted, then expires; the strategy's next resolve hands out org B's token.
  let expired = false;
  const net = recordingFetch((url, token) => {
    if (token === "token-a" && expired) return json([{ errorCode: "INVALID_SESSION_ID", message: "expired" }], 401);
    return json({ totalSize: 0, done: true, records: [] });
  });
  const auth = strategy({ accessToken: "token-a", instanceUrl: HOST_A }, { accessToken: "token-b", instanceUrl: HOST_A });
  const conn = new OrgConnection(PROFILE_A, auth, undefined, net.fetchFn);
  await conn.query("SELECT Id FROM Product2");
  expired = true;
  await assert.rejects(() => conn.query("SELECT Id FROM Pricebook2"), /Organization 00D000000000002AAA/);
  assert.equal(auth.invalidated, 1);
  assert.deepEqual(
    net.working().map((c) => c.token),
    ["token-a", "token-a"],
    "the refreshed token B carried no working request — only its identity was asked",
  );
});

test("after a 401 a refreshed token of the SAME org is proven and the request goes through", async () => {
  let expired = false;
  const net = recordingFetch((url, token) => {
    if (token === "token-a" && expired) return json([{ errorCode: "INVALID_SESSION_ID" }], 401);
    return json({ totalSize: 1, done: true, records: [{ Id: "x" }] });
  });
  const conn = new OrgConnection(PROFILE_A, strategy({ accessToken: "token-a", instanceUrl: HOST_A }, { accessToken: "token-a2", instanceUrl: HOST_A }), undefined, net.fetchFn);
  await conn.query("SELECT Id FROM Product2");
  expired = true;
  const r = await conn.query("SELECT Id FROM Pricebook2");
  assert.equal(r.records.length, 1);
  assert.deepEqual(
    net.calls.filter((c) => c.url.endsWith("/userinfo")).map((c) => c.token),
    ["token-a", "token-a2"],
  );
});

// The identity question has a deadline of its own. It ran with none — before the working request's own
// deadline — so a userinfo that never answered held the run, its slot and its cleanup forever.
test("a userinfo that never answers ends the operation with an error, and no working request is sent", { timeout: 5000 }, async () => {
  const working: string[] = [];
  const fetchFn = ((url: string, init: { signal?: AbortSignal }) => {
    if (!url.endsWith("/services/oauth2/userinfo")) {
      working.push(url);
      return Promise.resolve(json({ totalSize: 0, done: true, records: [] }));
    }
    // Hangs until the caller gives up — honouring the abort signal, as real fetch does.
    return new Promise((_ok, fail) => init.signal?.addEventListener("abort", () => fail(init.signal!.reason)));
  }) as unknown as typeof fetch;
  const conn = new OrgConnection(PROFILE_A, strategy({ accessToken: "token-a", instanceUrl: HOST_A }), undefined, fetchFn, { identityDeadlineMs: 200 });
  const started = Date.now();
  await assert.rejects(() => conn.query("SELECT Id FROM Product2"), /no answer from the org within 0\.2s \(GET \/services\/oauth2\/userinfo\)/);
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(working, [], "the working request never went out");
});
