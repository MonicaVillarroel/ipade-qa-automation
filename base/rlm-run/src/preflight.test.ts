import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { OrgConnection, type AuthStrategy, type FieldDescribe, type SObjectFlags } from "@rlm/infra";
import { STANDARD_STEPS, UI_STEPS, type FlowStep } from "@rlm/runtime";
import { judgeObjectAccess, newPreflightCache, preflight, requiredFieldGaps } from "./preflight";

// ══════════════════════════════════════════════════════════
// ── Preflight — every blocker, before anything exists ──────
// ══════════════════════════════════════════════════════════
//
// A permission the acting or the cleanup user lacks used to surface mid-chain: Account and Opportunity
// created, then a refusal at step 2 — or worse, at cleanup, where a refusal leaves the records behind.

const step = (id: string, over: Partial<FlowStep> = {}): FlowStep =>
  ({ id, name: `step ${id}`, tag: "standard", run: async () => {}, verify: async () => [], ...over }) as FlowStep;

const flags = (entries: Record<string, Partial<SObjectFlags>>): Map<string, SObjectFlags> =>
  new Map(Object.entries(entries).map(([name, f]) => [name, { name, queryable: true, deletable: true, createable: true, ...f }]));

const CHAIN = [
  step("1", { creates: ["Account", "Opportunity"] }),
  step("2", { creates: ["Quote"] }),
  step("11", { creates: ["Order"], adopts: [{ sobject: "OrderItem", foreignKey: "OrderId", parentKey: "orderId" }] }),
];
const ALL = flags({ Account: {}, Opportunity: {}, Quote: {}, Order: {}, OrderItem: {} });

test("judgeObjectAccess — an acting user who may create everything, and a cleanup user who may delete it: no blocker", () => {
  const out = judgeObjectAccess(CHAIN, ALL, ALL);
  assert.deepEqual(out.blockers, []);
  assert.match(out.lines.join("\n"), /create Account, Opportunity, Quote, Order confirmed for the acting user · delete Account, Opportunity, Quote, Order, OrderItem/);
});

test("judgeObjectAccess — a persona who cannot create a Quote is refused BEFORE its Account exists, naming the step", () => {
  const out = judgeObjectAccess(CHAIN, flags({ Account: {}, Opportunity: {}, Quote: { createable: false }, Order: {} }), ALL);
  assert.deepEqual(out.blockers, ["Quote (step 2): the acting user may not create it"]);
});

test("judgeObjectAccess — a cleanup user who cannot delete an Account, or an ADOPTED object, is a blocker: records would stay", () => {
  const out = judgeObjectAccess(CHAIN, ALL, flags({ Account: { deletable: false }, Opportunity: {}, Quote: {}, Order: {}, OrderItem: { deletable: false } }));
  assert.equal(out.blockers.length, 2, "every blocker, not the first");
  assert.match(out.blockers[0]!, /^Account \(step 1\): the cleanup user may not delete it — what the run creates there would stay/);
  assert.match(out.blockers[1]!, /^OrderItem \(step 11\): the cleanup user may not delete it/);
});

test("judgeObjectAccess — an object the user cannot see at all is a blocker of its own kind", () => {
  const out = judgeObjectAccess([step("2", { creates: ["Quote"] })], flags({}), flags({ Quote: {} }));
  assert.match(out.blockers[0]!, /Quote \(step 2\): not visible to the acting user/);
});

test("judgeObjectAccess — a createable flag the org did not state is UNCONFIRMED: neither a refusal nor a pass", () => {
  // It used to fall through: no blocker, and the ordinary access line listed the object as checked.
  const unstated = new Map([["Quote", { name: "Quote", queryable: true, deletable: true } as SObjectFlags]]);
  const out = judgeObjectAccess([step("2", { creates: ["Quote"] })], unstated, unstated);
  assert.deepEqual(out.blockers, [], "no answer is not a 'no'");
  assert.deepEqual(out.unconfirmed, ["Quote (step 2): the org did not state whether the acting user may create it"]);
  assert.match(out.lines[0]!, /create nothing confirmed for the acting user/, "never listed as confirmed");
  assert.match(out.lines.join("\n"), /UNCONFIRMED — Quote \(step 2\).*the check is incomplete for it/);
});

test("judgeObjectAccess — a kept run asks nothing of the cleanup user, and says so", () => {
  const out = judgeObjectAccess(CHAIN, ALL, undefined);
  assert.deepEqual(out.blockers, []);
  assert.match(out.lines[0]!, /cleanup not checked — records are kept/);
});

test("judgeObjectAccess — a step that declares no `creates` is INERT out loud; `[]` is a declaration", () => {
  const out = judgeObjectAccess([step("4"), step("7", { creates: [] })], ALL, ALL);
  assert.deepEqual(out.blockers, []);
  assert.match(out.lines.join("\n"), /INERT for step\(s\) 4 — no `creates` declared/);
  assert.doesNotMatch(out.lines.join("\n"), /INERT for step\(s\) [^\n]*7/);
});

test("every base step, on both doors, declares what it creates — none is unchecked by default", () => {
  const undeclared = [...STANDARD_STEPS, ...UI_STEPS].filter((s) => !s.creates).map((s) => `${s.executor ?? "API"} ${s.id}`);
  assert.deepEqual(undeclared, []);
});

// ── The field half — one implementation, shared with `npm run fields:verify` ──

test("requiredFieldGaps — a hidden field and an absent object are both reported, with the group's reason", async () => {
  const describe = async (o: string) =>
    o === "Quote" ? ([{ name: "Name" }, { name: "Seen__c" }] as FieldDescribe[]) : ("ABSENT" as const);
  const gaps = await requiredFieldGaps(
    {
      groups: [
        { object: "Quote", fields: ["Name", "Seen__c", "Hidden__c"], reason: "the margin check reads it" },
        { object: "Missing_Object__c", fields: ["X__c"], reason: "step 9 writes it" },
      ],
    },
    describe,
  );
  assert.deepEqual(gaps, [
    { object: "Quote", reason: "the margin check reads it", missing: ["Hidden__c"] },
    { object: "Missing_Object__c", reason: "step 9 writes it", missing: "object-absent" },
  ]);
});

// ── preflight() against a fake org: asked once per identity, as that identity ──

const PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: true,
  authMethod: "sf-cli",
  writesAllowed: true,
  writesAllowedReason: "unit test",
};
const auth = (): AuthStrategy => ({ kind: "sf-cli", resolve: async () => ({ accessToken: "tok", instanceUrl: "https://i" }), invalidate() {} });

/** A connection whose global describe answers with these flags, and which counts what it was asked. */
function org(sobjects: Array<{ name: string; createable?: boolean; deletable?: boolean }>, fields: string[] = []) {
  const asked: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    const u = String(url);
    asked.push(u.replace(/^.*\/v62\.0/, ""));
    const body = u.endsWith("/sobjects")
      ? { sobjects: sobjects.map((s) => ({ queryable: true, createable: true, deletable: true, ...s })) }
      : { fields: fields.map((name) => ({ name, type: "string" })) };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { asked, conn: new OrgConnection(PROFILE, auth(), undefined, fetchFn) };
}

test("preflight — the acting user creates, the CLEANUP user deletes: each asked as itself", async () => {
  const acting = org([{ name: "Account" }, { name: "Opportunity" }, { name: "Quote" }]);
  const cleanup = org([{ name: "Account", deletable: false }, { name: "Opportunity" }, { name: "Quote" }]);
  const out = await preflight({ conn: acting.conn, cleanupConn: cleanup.conn, steps: CHAIN.slice(0, 2), keep: false });
  assert.deepEqual(out.blockers, ["Account (step 1): the cleanup user may not delete it — what the run creates there would stay in the org"]);
  assert.match(out.lines.join("\n"), /fields {6}INERT — the engagement declares no requiredFields/);
});

test("preflight — a sweep's units share the SWEEP's cache, so the org is asked once, not once per unit", async () => {
  const one = org([{ name: "Quote" }]);
  const cache = newPreflightCache();
  for (let i = 0; i < 3; i++) await preflight({ conn: one.conn, steps: [step("2", { creates: ["Quote"] })], keep: false, cache });
  assert.equal(one.asked.filter((u) => u.endsWith("/sobjects")).length, 1);
});

test("preflight — a permission withdrawn between two RUNS on one connection is seen by the second", async () => {
  // Measured in review: a cache keyed by the connection — which the server reuses across runs — kept answering
  // "may create" after the permission was gone, and the org was asked once.
  let createable = true;
  const asked: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ sobjects: [{ name: "Quote", queryable: true, deletable: true, createable }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const conn = new OrgConnection(PROFILE, auth(), undefined, fetchFn);
  const steps = [step("2", { creates: ["Quote"] })];
  assert.deepEqual((await preflight({ conn, steps, keep: true })).blockers, []);
  createable = false;
  assert.deepEqual((await preflight({ conn, steps, keep: true })).blockers, ["Quote (step 2): the acting user may not create it"]);
  assert.equal(asked.length, 2);
});

test("preflight — declared fields are checked as the ACTING user, and a hidden one blocks the run", async () => {
  const acting = org([{ name: "Quote" }], ["Name"]);
  const out = await preflight({
    conn: acting.conn,
    steps: [step("2", { creates: ["Quote"] })],
    keep: true,
    requiredFields: { groups: [{ object: "Quote", fields: ["Name", "Hidden__c"], reason: "a step reads it" }] },
  });
  assert.equal(out.blockers.length, 1);
  assert.match(out.blockers[0]!, /^Quote\.Hidden__c: not readable by the acting user .* — a step reads it$/);
  assert.ok(acting.asked.some((u) => u.includes("/sobjects/Quote/describe")), acting.asked.join(" "));
});

test("judgeObjectAccess — a step that may create its form's prerequisite says the list is NOT complete", () => {
  // Measured on a live dry run: step 1 created a record its create form requires, and the access line
  // listed Account, Opportunity, Quote as if that were everything.
  const out = judgeObjectAccess([step("1", { creates: ["Account", "Opportunity"], createsFormPrerequisites: true })], ALL, ALL);
  assert.match(out.lines.join("\n"), /INERT for a create form's prerequisite record \(step 1\)/);
});
