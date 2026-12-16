// The org-use gate lives INSIDE the connection: whoever made the connection and whatever it is asked, the first
// thing that leaves it is the one question about what the org is, and for an org that may not be used it is also
// the last. These tests drive the real OrgConnection over a stand-in transport with the gate turned on.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { OrgUseRefusedError } from "../rules";
import { OrgConnection } from "./connection";
import { ConnectionFactory } from "./factory";
import { SfCliAuth, SignInFailedError } from "./sf-cli";
import type { AuthStrategy } from "./types";

const NASTY = 'Authorization: Bearer 00Dxx0000001gPL!AQEAQSECRET\n"accessToken": "00Dxx0000001gPL!AQEAQOTHER"\nfrontdoor.jsp?sid=00Dxx0000001gPL%21AQEAQURL';
const SECRETS = [/AQEAQ/, /Bearer/, /accessToken/, /sid=/];
const profile: OrgProfile = { org: "unit-org", alias: "unit-org", instanceUrl: "https://unit.example.invalid", isSandbox: true, authMethod: "sf-cli", apiVersion: "66.0" };
const auth = (tokens = ["token-1"]): AuthStrategy & { resolved: number } => {
  let i = 0;
  const a = { kind: "sf-cli" as const, resolved: 0, resolve: async () => (a.resolved++, { accessToken: tokens[Math.min(i, tokens.length - 1)]!, instanceUrl: profile.instanceUrl }), invalidate: () => void i++ };
  return a;
};
const ORG = { Id: "00Dxx0000001gPLEAY", Name: "Unit Co", OrganizationType: "Enterprise Edition", TrialExpirationDate: null };
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A transport that answers the classification question with `org` and everything else with a row, and logs every URL. */
function transport(org: Record<string, unknown> | (() => Response | Promise<Response>)): { fetchFn: typeof fetch; urls: string[]; data: () => string[] } {
  const urls: string[] = [];
  const fetchFn = (async (url: string) => {
    urls.push(url);
    if (/FROM%20Organization/.test(url)) return typeof org === "function" ? org() : json({ records: [org] });
    if (/\/sobjects\/?$/.test(url)) return json({ sobjects: [{ name: "Account" }] });
    if (/\/limits/.test(url)) return json({ DailyApiRequests: { Max: 100, Remaining: 90 } });
    return json({ records: [{ Id: "001xx0000000001AAA", Name: "A customer" }], done: true, totalSize: 1, fields: [] });
  }) as unknown as typeof fetch;
  return { fetchFn, urls, data: () => urls.filter((u) => !/FROM%20Organization/.test(u)) };
}
const gated = (t: { fetchFn: typeof fetch }, a: AuthStrategy = auth(), p: OrgProfile = profile): OrgConnection => new OrgConnection(p, a, undefined, t.fetchFn, { gateStandIn: true, retryDelaysMs: [], identityDeadlineMs: 50 });

test("production: every kind of read is refused, and the only thing that left the connection is the one question", async () => {
  const t = transport({ ...ORG, IsSandbox: false });
  const conn = gated(t);
  for (const read of [() => conn.query("SELECT Id, Name FROM Account"), () => conn.describe("Account"), () => conn.sobjectNames(), () => conn.limits(), () => conn.request("/services/data/v66.0/sobjects/Account/001"), () => conn.request("/sobjects/Account", { method: "POST", body: { Name: "x" } })]) {
    await assert.rejects(read(), (e: Error) => e instanceof OrgUseRefusedError && /PRODUCTION/.test(e.message));
  }
  assert.deepEqual(t.data(), [], "no account search, no describe, no limits, no write reached the org");
  assert.ok(t.urls.length >= 1 && t.urls.every((u) => /FROM%20Organization/.test(u)));
});

test("a sandbox: the question is asked once per token, before the first read, and the reads go through", async () => {
  const t = transport({ ...ORG, IsSandbox: true });
  const conn = gated(t);
  const rows = await conn.query<{ Name: string }>("SELECT Id, Name FROM Account");
  assert.equal(rows.records[0]?.Name, "A customer");
  await conn.limits();
  await conn.query("SELECT Id FROM Account");
  assert.match(t.urls[0]!, /FROM%20Organization/, "the question came first");
  assert.equal(t.urls.filter((u) => /FROM%20Organization/.test(u)).length, 1, "and once: kept for the life of the connection");
  assert.equal(t.data().length, 3);
});

test("a trial nobody allowed, another org than the config names, and no usable answer are refused; an allowed trial is used", async () => {
  const trial = { ...ORG, IsSandbox: false, TrialExpirationDate: "2999-01-31" };
  await assert.rejects(gated(transport(trial)).query("SELECT Id FROM Account"), /nonSandboxTrial/);
  const allowed = { ...profile, nonSandboxTrial: { allowed: true, reason: "agreed" } };
  assert.equal((await gated(transport(trial), auth(), allowed).query("SELECT Id FROM Account")).records.length, 1);
  await assert.rejects(gated(transport({ ...trial, OrganizationType: "Developer Edition" }), auth(), { ...profile, nonSandboxTrial: { allowed: true, reason: "agreed", organizationType: "Enterprise Edition" } }).query("SELECT Id FROM Account"), /written for another org/);
  // The Id of the org that answers is held against the config's (the host matches, the Id does not).
  const t = transport({ ...ORG, Id: "00Dxx0000009zzzEAA", IsSandbox: true });
  const other = new OrgConnection(profile, auth(), undefined, t.fetchFn, { gateStandIn: true });
  await assert.rejects((other as unknown as { assertUsable: (c: unknown) => Promise<void> }).assertUsable.call(Object.assign(other, { profile: { ...profile, orgId: "00Dxx0000001gPLEAY" } }), { accessToken: "t", instanceUrl: profile.instanceUrl }), /ANOTHER org/);
  for (const answer of [() => json({ records: [] }), () => json([{ errorCode: "INVALID_TYPE", message: NASTY }], 400), () => json({ records: [{ Id: ORG.Id }] }), () => new Response("not json", { status: 200 })]) {
    const silent = transport(answer);
    await assert.rejects(gated(silent).query("SELECT Id FROM Account"), (e: Error) => e instanceof OrgUseRefusedError && /could not be measured/.test(e.message) && SECRETS.every((s) => !s.test(e.message)));
    assert.deepEqual(silent.data(), []);
  }
});

test("a transport that fails with a credential in its error: refused in a fixed sentence, the text is not repeated", async () => {
  const t = transport(() => Promise.reject(new Error(NASTY)));
  await assert.rejects(gated(t).query("SELECT Id FROM Account"), (e: Error) => {
    assert.ok(e instanceof OrgUseRefusedError);
    for (const s of SECRETS) assert.doesNotMatch(`${e.message}\n${e.stack}\n${String((e as { cause?: unknown }).cause ?? "")}`, s);
    return true;
  });
});

test("an expired token on the question is an expired token: one refresh, then the question again with the new one", async () => {
  let asked = 0;
  const t = transport(() => (asked++ === 0 ? json([{ errorCode: "INVALID_SESSION_ID", message: "expired" }], 401) : json({ records: [{ ...ORG, IsSandbox: true }] })));
  const a = auth(["old", "new"]);
  assert.equal((await gated(t, a).query("SELECT Id FROM Account")).records.length, 1);
  assert.equal(asked, 2);
  assert.equal(a.resolved, 2);
});

test("the gate is ON unless the transport is a stand-in; the stand-in is the tests' own door and is said so", async () => {
  const t = transport({ ...ORG, IsSandbox: false });
  // A stand-in transport without the knob: this connection reaches no org, and the gate does not ask.
  assert.equal((await new OrgConnection(profile, auth(), undefined, t.fetchFn).query("SELECT Id FROM Account")).records.length, 1);
  assert.equal(t.urls.filter((u) => /FROM%20Organization/.test(u)).length, 0);
  // The real transport: the gate asks before anything. (The host is reserved and resolves nowhere: the question fails, so it is a refusal.)
  const real = new OrgConnection(profile, auth(), undefined, undefined, { retryDelaysMs: [] });
  await assert.rejects(real.query("SELECT Id FROM Account"), (e: Error) => e instanceof OrgUseRefusedError && /could not be measured/.test(e.message));
});

test("the factory hands out credentials only behind the same gate (a browser session and a persona's sign-in take theirs from it)", async () => {
  // With the real transport and the real strategy classes, the strategy a caller gets is not the bare one.
  const factory = new ConnectionFactory();
  const access = factory.get(profile);
  assert.ok(!(access.strategy instanceof SfCliAuth), "the bare CLI strategy does not leave the factory");
  assert.equal(access.strategy.kind, "sf-cli");
  // A stand-in strategy is handed out as it is: tests only (the contract test refuses a non-test file that injects one).
  const standIn = auth();
  assert.equal(new ConnectionFactory(undefined, { build: () => standIn }).get(profile).strategy, standIn);
});

test("the CLI sign-in fails in a fixed sentence: what the CLI printed is not carried by the error", async () => {
  const exec = async () => {
    throw Object.assign(new Error(`Command failed: sf org display\n${NASTY}`), { stdout: JSON.stringify({ status: 1, name: "X", message: `expired access/refresh token ${NASTY}` }), stderr: NASTY, code: 1 });
  };
  const cli = new SfCliAuth("unit-alias", { exec } as never);
  await assert.rejects(cli.resolve(), (e: Error) => {
    assert.ok(e instanceof SignInFailedError);
    assert.equal(e.failure, "expired");
    for (const s of SECRETS) assert.doesNotMatch(`${e.message}\n${e.stack}\n${JSON.stringify(e)}\n${String((e as { cause?: unknown }).cause ?? "")}`, s);
    return true;
  });
  const garbage = new SfCliAuth("unit-alias", { exec: async () => ({ stdout: NASTY, stderr: "" }) } as never);
  await assert.rejects(garbage.resolve(), (e: Error) => e instanceof SignInFailedError && SECRETS.every((s) => !s.test(e.message)));
});
