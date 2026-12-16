import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { MeasuredOrg } from "@rlm/infra";
import { addOrg, type OrgAddDeps } from "./org-add";

// Adding an org from a browser is acceptable only because the file it writes grants nothing. What these
// pin is the order: everything refusable without a browser is refused before a person is asked to sign in.

function harness(over: Partial<OrgAddDeps> = {}) {
  const frames: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const deps: OrgAddDeps = {
    existing: () => [{ org: "lab-dev", alias: "lab-dev" }],
    validateAlias: (a) => {
      if (/[;&|]/.test(a)) throw new Error(`alias "${a}" may contain only …`);
    },
    login: async (i) => (calls.push(`login ${i.alias} ${i.instanceUrl}`), { username: "me@example.com", instanceUrl: "https://lab.my.salesforce.com" }),
    measure: async (i) => {
      calls.push(`measure ${i.org} ${i.instanceUrl}`);
      return { ...i, apiVersion: "67.0", nonProd: true, facts: { name: "Lab UAT", isSandbox: true, organizationType: "Unlimited Edition", trialExpirationDate: null } } as MeasuredOrg;
    },
    write: (m) => (calls.push(`write ${m.org}`), `/x/org/${m.org}.json`),
    send: (f) => void frames.push(f as Record<string, unknown>),
    ...over,
  };
  return { deps, frames, calls };
}

test("addOrg — sign in, measure the org at the instance the CLI STORED, write, and say writes stay off", async () => {
  const { deps, frames, calls } = harness();
  await addOrg(deps, { alias: "lab-uat", loginUrl: "https://test.salesforce.com/" });
  assert.deepEqual(calls, [
    "login lab-uat https://test.salesforce.com",
    // My Domain, not the generic login URL typed into the form.
    "measure lab-uat https://lab.my.salesforce.com",
    "write lab-uat",
  ]);
  const done = frames.at(-1)!;
  assert.equal(done["type"], "done");
  assert.match(String(done["message"]), /Writes stay off until writesAllowed.*by hand/);
});

test("addOrg — an org or alias this engagement already has is refused BEFORE any browser opens", async () => {
  for (const body of [{ alias: "lab-dev", loginUrl: "https://test.salesforce.com" }, { alias: "x", org: "lab-dev", loginUrl: "https://test.salesforce.com" }]) {
    const { deps, frames, calls } = harness();
    await addOrg(deps, body);
    assert.deepEqual(calls, []);
    assert.match(String(frames[0]!["message"]), /already has/);
  }
});

test("addOrg — a bad alias or a non-https login URL never reaches the CLI", async () => {
  for (const body of [{ alias: "a;rm", loginUrl: "https://test.salesforce.com" }, { alias: "ok", loginUrl: "http://evil/x?y" }, { loginUrl: "https://test.salesforce.com" }]) {
    const { deps, frames, calls } = harness();
    await addOrg(deps, body);
    assert.deepEqual(calls, []);
    assert.equal(frames[0]!["type"], "error");
  }
});

test("addOrg — the org cannot be measured: the login is kept, nothing is written, and it says so", async () => {
  const { deps, frames, calls } = harness({
    measure: async () => {
      throw new Error("the org answered 403");
    },
  });
  await addOrg(deps, { alias: "lab-uat", loginUrl: "https://test.salesforce.com" });
  assert.equal(calls.some((c) => c.startsWith("write")), false);
  assert.match(String(frames.at(-1)!["message"]), /signed in, but the config was not written: the org answered 403/);
});
