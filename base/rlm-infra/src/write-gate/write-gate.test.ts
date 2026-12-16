import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import {
  assertWritesAllowed,
  evaluateWriteGate,
  type OrgClassification,
  prefixSweepAllowed,
  WritesRefusedError,
} from "./index";

const profile = (over: Partial<OrgProfile> = {}): OrgProfile => ({
  org: "demo-org",
  alias: "demo",
  instanceUrl: "https://example.my.salesforce.com",
  isSandbox: false,
  authMethod: "sf-cli",
  ...over,
});

const org = (over: Partial<OrgClassification> = {}): OrgClassification => ({
  name: "Demo Co",
  isSandbox: false,
  organizationType: "Enterprise Edition",
  trialExpirationDate: null,
  ...over,
});

const allowed = { writesAllowed: true, writesAllowedReason: "demo/POC org for this engagement" };

test("gate — refuses when the config half is missing, and names the file to edit", () => {
  const v = evaluateWriteGate(profile(), org({ isSandbox: true }));
  assert.equal(v.allowed, false);
  assert.match(v.refusal!, /writesAllowed is not true/);
  assert.match(v.refusal!, /org\/demo-org\.json/, "must point at the fix, not at the code");
});

test("gate — a permission with no stated reason is not a decision", () => {
  const v = evaluateWriteGate(profile({ writesAllowed: true }), org({ isSandbox: true }));
  assert.equal(v.allowed, false);
  assert.match(v.refusal!, /writesAllowedReason/);
  // whitespace is not a reason either
  const blank = evaluateWriteGate(
    profile({ writesAllowed: true, writesAllowedReason: "   " }),
    org({ isSandbox: true }),
  );
  assert.equal(blank.allowed, false);
});

// The whole reason the gate is two checks: the config alone can be copy-pasted onto the
// wrong org, so an org that looks like production is refused even when the config permits it.
test("gate — config permits, org looks like production → still refused", () => {
  const v = evaluateWriteGate(profile(allowed), org()); // no sandbox, no trial expiry
  assert.equal(v.allowed, false);
  assert.match(v.refusal!, /looks like production/);
  assert.match(v.refusal!, /Enterprise Edition/, "the refusal states what it saw");
});

test("gate — a real sandbox passes and records BOTH halves as the reason", () => {
  const v = evaluateWriteGate(profile(allowed), org({ isSandbox: true }));
  assert.equal(v.allowed, true);
  assert.match(v.because!, /demo\/POC org/); // the human half
  assert.match(v.because!, /IsSandbox true/); // the org half
});

// A trial org is a class of its own: its expiry alone no longer passes, and with its own permission it
// passes as a trial, never as a sandbox. (org-class.test.ts holds the cases one by one.)
test("gate — IsSandbox false + a trial expiry is refused without nonSandboxTrial, and passes with it as a TRIAL", () => {
  const now = new Date("2026-12-09T00:00:00Z");
  const trialOrg = org({ trialExpirationDate: "2027-07-11" });
  const refused = evaluateWriteGate(profile(allowed), trialOrg, now);
  assert.equal(refused.allowed, false);
  assert.match(refused.refusal!, /nonSandboxTrial/);
  const v = evaluateWriteGate(profile({ ...allowed, nonSandboxTrial: { allowed: true, reason: "a trial org for this unit test" } }), trialOrg, now);
  assert.equal(v.allowed, true);
  assert.equal(v.orgClass, "trial");
  assert.match(v.because!, /NOT a sandbox — trial class .*TrialExpirationDate 2027-07-11/);
});

test("assertWritesAllowed — throws WritesRefusedError, returns the reason when allowed", () => {
  assert.throws(() => assertWritesAllowed(profile(), org({ isSandbox: true })), WritesRefusedError);
  const because = assertWritesAllowed(profile(allowed), org({ isSandbox: true }));
  assert.match(because, /IsSandbox true/);
});

// A prefix sweep deletes by INFERENCE and can reach records the tool never created. On an org
// shown to clients that is never acceptable; deletion by recorded Id stays available.
test("prefixSweepAllowed — never on a client-facing org", () => {
  assert.equal(prefixSweepAllowed(profile({ ...allowed, clientFacing: true })), false);
  assert.equal(prefixSweepAllowed(profile(allowed)), true);
});
