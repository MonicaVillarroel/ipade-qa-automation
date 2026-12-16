// The production boundary, case by case: a sandbox passes on its own fact; a trial org is a separate class
// that needs its own permission and an expiry in the future; everything else is read as production.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { classifyOrg, evaluateWriteGate, trialStillRuns, type OrgClassification } from "./index";

const NOW = new Date("2026-12-09T12:00:00Z");
const profile = (over: Partial<OrgProfile> = {}): OrgProfile => ({
  org: "unit-org",
  alias: "unit-org",
  instanceUrl: "https://example.invalid",
  isSandbox: false,
  authMethod: "sf-cli",
  writesAllowed: true,
  writesAllowedReason: "a unit test",
  ...over,
});
const org = (over: Partial<OrgClassification> = {}): OrgClassification => ({ name: "Unit Co", isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: null, ...over });
const TRIAL = { nonSandboxTrial: { allowed: true, reason: "a trial org agreed for this test" } };

test("a sandbox passes on IsSandbox alone and is reported as a sandbox", () => {
  const v = evaluateWriteGate(profile(), org({ isSandbox: true }), NOW);
  assert.equal(v.allowed, true);
  assert.equal(v.orgClass, "sandbox");
  assert.match(v.because!, /org: sandbox \(IsSandbox true\)/);
});

test("not a sandbox, no trial permission: refused whatever the expiry says — the earlier gate passed all three of these", () => {
  for (const expiry of ["2027-07-11", "2000-01-01", ""]) {
    const v = evaluateWriteGate(profile(), org({ trialExpirationDate: expiry }), NOW);
    assert.equal(v.allowed, false, `expiry ${JSON.stringify(expiry)}`);
    assert.match(v.refusal!, /looks like production/);
  }
});

test("with the trial permission, an expiry that is empty, past, unreadable, not ISO or a date the calendar does not have never passes", () => {
  // "2027-02-31" is read by a lenient parser as 3 March 2027: a future date made of an impossible one.
  for (const expiry of ["", "   ", "2000-01-01", "2026-12-09T11:59:59Z", "not a date", null, "2027-02-31", "2027-13-01", "2027-04-31", "01/31/2027", "2027-1-5", "2027-01-31T25:00:00Z"]) {
    const v = evaluateWriteGate(profile(TRIAL), org({ trialExpirationDate: expiry }), NOW);
    assert.equal(v.allowed, false, `expiry ${JSON.stringify(expiry)}`);
    assert.match(v.refusal!, /looks like production/);
    assert.equal(v.orgClass, "other");
  }
});

test("with the trial permission and an expiry in the future it passes as a TRIAL, never as a sandbox", () => {
  const v = evaluateWriteGate(profile(TRIAL), org({ trialExpirationDate: "2027-01-31" }), NOW);
  assert.equal(v.allowed, true);
  assert.equal(v.orgClass, "trial");
  assert.match(v.because!, /NOT a sandbox — trial class/);
  assert.doesNotMatch(v.because!, /org: sandbox/);
});

test("the trial permission needs allowed true AND a reason, and never replaces writesAllowed", () => {
  const trialOrg = org({ trialExpirationDate: "2027-01-31" });
  for (const bad of [{ allowed: false, reason: "x" }, { allowed: true, reason: "  " }, { allowed: "yes" as unknown as boolean, reason: "x" }]) {
    assert.equal(evaluateWriteGate(profile({ nonSandboxTrial: bad }), trialOrg, NOW).allowed, false, JSON.stringify(bad));
  }
  const { writesAllowed: _w, ...rest } = profile(TRIAL);
  assert.equal(evaluateWriteGate(rest as OrgProfile, trialOrg, NOW).allowed, false);
});

test("the organization type must be stated by the org, and must equal the one the permission names when it names one", () => {
  const future = "2027-01-31";
  assert.match(evaluateWriteGate(profile(TRIAL), org({ trialExpirationDate: future, organizationType: " " }), NOW).refusal!, /no OrganizationType/);
  const named = profile({ nonSandboxTrial: { allowed: true, reason: "r", organizationType: "Developer Edition" } });
  assert.match(evaluateWriteGate(named, org({ trialExpirationDate: future, organizationType: "Enterprise Edition" }), NOW).refusal!, /written for another org/);
  assert.equal(evaluateWriteGate(named, org({ trialExpirationDate: future, organizationType: "developer edition" }), NOW).allowed, true);
});

test("classifyOrg and trialStillRuns: the facts alone", () => {
  assert.equal(classifyOrg({ isSandbox: true, trialExpirationDate: null }, NOW), "sandbox");
  assert.equal(classifyOrg({ isSandbox: false, trialExpirationDate: "2027-01-31" }, NOW), "trial");
  assert.equal(classifyOrg({ isSandbox: false, trialExpirationDate: "2000-01-01" }, NOW), "other");
  assert.equal(classifyOrg({ isSandbox: false, trialExpirationDate: null }, NOW), "other");
  assert.equal(trialStillRuns("2026-12-09T12:00:00Z", NOW), false, "the very moment is not the future");
  assert.equal(trialStillRuns("2028-02-29", NOW), true, "a leap day is a real date");
  assert.equal(trialStillRuns("2027-02-29", NOW), false, "and the same day of a common year is not");
  assert.equal(trialStillRuns("2027-01-31T00:00:00.000+0000", NOW), true, "the form Salesforce answers in");
  assert.equal(trialStillRuns(undefined, NOW), false);
});

// ── One trial rule: the gate and the org-use rule never disagree ───────────────────────────────────────────────

import { assertOrgUsable, OrgUseRefusedError, orgUseRefusal } from "../rules";
import type { OrgConnection } from "../connect";

test("what the write gate refuses of an org, the org-use rule refuses too, and the other way round", () => {
  const facts = [
    org({ isSandbox: true }),
    org({ trialExpirationDate: "2027-01-31" }),
    org({ trialExpirationDate: "2027-01-31", organizationType: "" }),
    org({ trialExpirationDate: "2027-01-31", organizationType: "Developer Edition" }),
    org({ trialExpirationDate: "2000-01-01" }),
    org({ trialExpirationDate: "2027-02-31" }),
    org(),
  ];
  const configs: Partial<OrgProfile>[] = [
    {},
    TRIAL,
    { nonSandboxTrial: { allowed: true, reason: "  " } },
    { nonSandboxTrial: { allowed: true, reason: "agreed", organizationType: "Developer Edition" } },
    { nonSandboxTrial: { allowed: true, reason: "agreed", organizationType: "enterprise edition" } },
    { nonSandboxTrial: { allowed: false, reason: "agreed" } },
  ];
  let allowed = 0;
  for (const f of facts) {
    for (const c of configs) {
      const gate = evaluateWriteGate(profile(c), f, NOW).allowed;
      const use = orgUseRefusal(f, profile(c), NOW) === null;
      assert.equal(gate, use, `${JSON.stringify(f)} with ${JSON.stringify(c)}: gate ${gate}, org-use ${use}`);
      if (gate) allowed++;
    }
  }
  assert.ok(allowed >= 8 && allowed < facts.length * configs.length, "the samples cover both answers");
});

/** A connection that answers the one classification query and counts every other call. */
function connection(row: Record<string, unknown> | Error): { conn: OrgConnection; others: () => number } {
  let others = 0;
  const conn = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === "query") {
          return async (soql: string) => {
            if (!/FROM Organization/.test(soql)) others++;
            if (row instanceof Error) throw row;
            return { records: [row] };
          };
        }
        if (name === "then") return undefined;
        return (..._a: unknown[]) => {
          others++;
          throw new Error(`(test) ${String(name)} was called on an org that may not be used`);
        };
      },
    },
  ) as unknown as OrgConnection;
  return { conn, others: () => others };
}

test("asked of a live connection: production is refused on its own answer, for reading as for writing; nothing else is asked of it", async () => {
  const prod = connection({ Id: "00Dxx0000001gPLEAY", Name: "Unit Co", IsSandbox: false, OrganizationType: "Enterprise Edition", TrialExpirationDate: null });
  // No write permission is involved: this is the question a read-only run asks.
  await assert.rejects(assertOrgUsable(prod.conn, profile({ writesAllowed: false })), (e: Error) => e instanceof OrgUseRefusedError && /PRODUCTION/.test(e.message));
  assert.equal(prod.others(), 0);
  const sandbox = connection({ Id: "00Dxx0000001gPLEAY", Name: "Unit Co", IsSandbox: true, OrganizationType: "Enterprise Edition", TrialExpirationDate: null });
  assert.equal((await assertOrgUsable(sandbox.conn, profile())).isSandbox, true);
  // The config names another org than the one that answers.
  await assert.rejects(assertOrgUsable(sandbox.conn, profile({ orgId: "00Dxx0000009zzzEAA" })), /ANOTHER org/);
  // The org cannot be asked: refused, never passed.
  await assert.rejects(assertOrgUsable(connection(new Error("INVALID_SESSION_ID")).conn, profile()), (e: Error) => e instanceof OrgUseRefusedError && /could not be measured/.test(e.message));
});
