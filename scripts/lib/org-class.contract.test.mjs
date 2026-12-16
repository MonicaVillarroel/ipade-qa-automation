// The one rule about which org may be used (base/rlm-infra/src/rules/org-use.mjs), through the scripts' door and directly.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as mjs from "./org-class.mjs";
import * as ts from "../../base/rlm-infra/src/rules/org-use.mjs";

const NOW = new Date("2026-12-09T12:00:00Z");

test("a trial expiry must be a real calendar date in ISO form, in the future", () => {
  const future = ["2027-01-31", "2026-12-09", "2026-12-09T12:00:01Z", "2027-02-28T10:00:00.000+0000", "2028-02-29"];
  const never = [
    "2027-02-31", "2027-13-01", "2027-00-10", "2027-04-31", "2027-02-29", // dates the calendar does not have
    "2000-01-01", "2026-12-08", "2026-12-09T12:00:00Z", "2026-12-09T11:59:59Z", // past, and the very moment
    "", "   ", "not a date", "01/31/2027", "2027-1-5", "20270131", "2027-01-31T25:00:00Z", "tomorrow", // not ISO
    null, undefined, 20270131, {},
  ];
  for (const impl of [mjs, ts]) {
    for (const e of future) assert.equal(impl.trialStillRuns(e, NOW), true, `${JSON.stringify(e)} should count as a running trial`);
    for (const e of never) assert.equal(impl.trialStillRuns(e, NOW), false, `${JSON.stringify(e)} must never pass`);
  }
});

const SB = "00D000000000001";
const TRIAL = { nonSandboxTrial: { allowed: true, reason: "agreed for this test" } };
const trialOrg = (over = {}) => ({ isSandbox: false, trialExpirationDate: "2027-01-31", organizationType: "Enterprise Edition", ...over });

test("class and refusal: a sandbox passes, a trial needs the person's key, everything else is production and is excluded", () => {
  const cases = [
    [{ isSandbox: true, trialExpirationDate: null }, {}, "sandbox", null],
    [{ isSandbox: true, trialExpirationDate: "2000-01-01" }, {}, "sandbox", null],
    [trialOrg(), {}, "trial", /NOT a sandbox[\s\S]*nonSandboxTrial/],
    [trialOrg(), TRIAL, "trial", null],
    [trialOrg(), { nonSandboxTrial: { allowed: true, reason: "  " } }, "trial", /nonSandboxTrial/],
    [trialOrg(), { nonSandboxTrial: { allowed: "yes", reason: "x" } }, "trial", /nonSandboxTrial/],
    [trialOrg({ trialExpirationDate: null }), TRIAL, "other", /PRODUCTION[\s\S]*not even to read/],
    [trialOrg({ trialExpirationDate: "2027-02-31" }), TRIAL, "other", /PRODUCTION/],
    [trialOrg({ trialExpirationDate: "2000-01-01" }), TRIAL, "other", /PRODUCTION/],
  ];
  for (const [facts, config, cls, refusal] of cases) {
    assert.equal(mjs.classOf(facts, NOW), cls, JSON.stringify(facts));
    const r = mjs.orgRefusal(facts, config, NOW);
    if (refusal === null) assert.equal(r, null, JSON.stringify(facts));
    else assert.match(r, refusal, JSON.stringify(facts));
  }
  // The scripts' door IS the rule, not a copy of it.
  assert.equal(mjs.orgRefusal, ts.orgUseRefusal);
  assert.equal(mjs.trialStillRuns, ts.trialStillRuns);
});

test("a trial is allowed only when the org states its type, and the type the config names is that one", () => {
  assert.match(mjs.orgRefusal(trialOrg({ organizationType: "" }), TRIAL, NOW), /states no OrganizationType/);
  assert.match(mjs.orgRefusal(trialOrg({ organizationType: undefined }), TRIAL, NOW), /states no OrganizationType/);
  const typed = { nonSandboxTrial: { ...TRIAL.nonSandboxTrial, organizationType: "Developer Edition" } };
  assert.match(mjs.orgRefusal(trialOrg(), typed, NOW), /written for another org/);
  assert.equal(mjs.orgRefusal(trialOrg({ organizationType: "developer edition " }), typed, NOW), null);
});

test("no measurement, no use: absent or unreadable facts are a refusal, never a pass", () => {
  for (const facts of [null, undefined, {}, { isSandbox: "true" }, "sandbox", { trialExpirationDate: "2027-01-31" }]) {
    assert.match(mjs.orgRefusal(facts, TRIAL, NOW), /could not be measured/, JSON.stringify(facts));
    assert.throws(() => mjs.assertOrgMayBeUsed(facts, TRIAL, NOW), mjs.OrgUseRefusedError);
  }
});

test("the org asked must be the org the config names: the Ids are compared before the class", () => {
  const sandbox = { isSandbox: true, orgId: `${SB}AAA` };
  assert.equal(mjs.orgRefusal(sandbox, { orgId: SB }, NOW), null, "15 and 18 characters of one Id are the same org");
  assert.match(mjs.orgRefusal(sandbox, { orgId: "00D000000000002AAA" }, NOW), /ANOTHER org/);
  assert.match(mjs.orgRefusal({ isSandbox: true }, { orgId: SB }, NOW), /Id could not be read/);
  assert.equal(mjs.orgRefusal({ isSandbox: true }, {}, NOW), null, "a config with no Id has nothing to compare");
  // A production org under a sandbox's config is named as the wrong org first.
  assert.match(mjs.orgRefusal({ isSandbox: false, orgId: "00D000000000009" }, { orgId: SB }, NOW), /ANOTHER org/);
});
