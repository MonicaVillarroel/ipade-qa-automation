import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import type { ConnectionFactory } from "@rlm/infra";
import {
  authStatus,
  describeActiveOrg,
  limitsSummary,
  listOrgs,
  onboardStatus,
  orgByAlias,
  orgKindLabel,
  sandboxRows,
} from "./orgs";

function orgDirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rlm-orgs-"));
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

const config = (org: string, alias = org) =>
  JSON.stringify({ org, alias, instanceUrl: "https://example.my.salesforce.com", isSandbox: true, authMethod: "sf-cli" });

/** A factory that answers with whatever the test plants — the class is never constructed. */
function fakeFactory(behaviour: { limits?: () => Promise<unknown>; resolve?: () => Promise<{ username: string }>; query?: () => Promise<unknown> }) {
  return {
    get: () => ({
      conn: { limits: behaviour.limits ?? (() => Promise.resolve({})), query: behaviour.query ?? (() => Promise.resolve({ records: [] })) },
      strategy: { resolve: behaviour.resolve ?? (() => Promise.reject(new Error("no token"))) },
    }),
  } as unknown as ConnectionFactory;
}

test("listOrgs — sorted by file, the example skipped, a broken file REPORTED rather than dropped", () => {
  const dir = orgDirWith({
    "uat.json": config("uat"),
    "dev.json": config("dev"),
    "broken.json": "{ not json",
    "example.json": config("example"),
    "notes.txt": "ignored",
  });
  const orgs = listOrgs(dir);
  assert.deepEqual(
    orgs.map((o) => [o.file, o.profile?.org ?? null, Boolean(o.error)]),
    [
      ["broken.json", null, true],
      ["dev.json", "dev", false],
      ["uat.json", "uat", false],
    ],
  );
  assert.deepEqual(listOrgs(join(dir, "missing")), []);
});

// A record of shares kept beside the org configs parses as JSON and is no org: it was listed as an
// "unreadable" sandbox with a Switch button. It is skipped silently; a file that does not parse still shows.
test("listOrgs — a JSON file that is not an org config (no alias) is skipped silently", () => {
  const dir = orgDirWith({
    "dev.json": config("dev"),
    "shares.json": JSON.stringify({ org: "dev", user: "qa.rep", why: "manual read shares" }),
    "list.json": "[1, 2]",
    "broken.json": "{",
  });
  assert.deepEqual(
    listOrgs(dir).map((o) => o.file),
    ["broken.json", "dev.json"],
  );
});

test("listOrgs — two configs claiming one org id, or one alias, are BOTH refused: never the first one taken", () => {
  const dir = orgDirWith({
    "org-a.json": config("org-a", "shared-alias"),
    "org-b.json": config("org-b", "shared-alias"),
    "org-c.json": config("org-c"),
    // A hand copy keeps the other org's id: refused by the loader itself (file name ≠ org).
    "org-d.json": config("org-c", "org-d"),
  });
  const orgs = listOrgs(dir);
  const byFile = new Map(orgs.map((o) => [o.file, o]));
  assert.match(byFile.get("org-a.json")!.error ?? "", /alias "shared-alias" is also used by org-b\.json.*neither can be activated/);
  assert.match(byFile.get("org-b.json")!.error ?? "", /alias "shared-alias" is also used by org-a\.json/);
  assert.equal(byFile.get("org-a.json")!.profile, undefined, "an ambiguous entry carries no profile, so it cannot be switched to");
  assert.equal(orgByAlias(orgs, "shared-alias"), undefined, "the alias resolves to nothing rather than to whichever file sorts first");
  assert.equal(byFile.get("org-c.json")!.profile?.org, "org-c", "an unambiguous config is untouched");
  assert.match(byFile.get("org-d.json")!.error ?? "", /its file is named "org-d" but its "org" is "org-c"/);
});

test("onboardStatus and sandboxRows — the broken entry is counted as unreadable and rendered as a row that says so", () => {
  const dir = orgDirWith({ "dev.json": config("dev"), "broken.json": "{" });
  const orgs = listOrgs(dir);
  const status = onboardStatus(orgs);
  assert.equal(status["hasSandboxes"], true);
  assert.equal(status["count"], 1);
  assert.match((status["unreadable"] as string[])[0]!, /^broken\.json: /);
  assert.deepEqual(sandboxRows(orgs, "dev"), [
    { alias: "broken.json", label: "broken.json — unreadable", method: "cli", active: false, broken: true },
    { alias: "dev", label: "dev", method: "cli", active: true },
  ]);
  assert.equal(orgByAlias(orgs, "dev")?.org, "dev");
  assert.equal(orgByAlias(orgs, "nope"), undefined);
  assert.deepEqual(onboardStatus([]), { hasSandboxes: false, activeConfigured: true, count: 0 });
});

const profile = { org: "dev", alias: "dev", instanceUrl: "https://example.my.salesforce.com" } as unknown as OrgProfile;

test("authStatus — a dead token and an unreachable host are told apart, because the UI's fix differs", async () => {
  assert.deepEqual(await authStatus(fakeFactory({ limits: () => Promise.resolve({}) }), profile), { authed: true, reachable: true });
  const noToken = await authStatus(fakeFactory({ limits: () => Promise.reject(new Error("No authorization information found")) }), profile);
  assert.deepEqual(noToken, { authed: false, reachable: true, reason: "No authorization information found" });
  const offline = await authStatus(fakeFactory({ limits: () => Promise.reject(new Error("getaddrinfo ENOTFOUND host")) }), profile);
  assert.equal(offline["authed"], false);
  assert.equal(offline["reachable"], false);
});

test("orgKindLabel — read from the org's own answer, never assumed from the word sandbox", () => {
  assert.equal(orgKindLabel({ name: "x", isSandbox: true, organizationType: "Enterprise Edition", trialExpirationDate: null }), "Sandbox");
  assert.equal(orgKindLabel({ name: "x", isSandbox: false, organizationType: "Developer Edition", trialExpirationDate: "2026-12-31" }), "Demo / trial");
  assert.equal(orgKindLabel({ name: "x", isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: null }), "Production (Enterprise Edition)");
});

test("describeActiveOrg — username and kind are OMITTED, never guessed, when the org cannot be asked", async () => {
  const silent = await describeActiveOrg(fakeFactory({ query: () => Promise.reject(new Error("offline")) }), profile);
  assert.deepEqual(silent, { alias: "dev", label: "dev", instanceUrl: "https://example.my.salesforce.com", method: "cli" });
  const answered = await describeActiveOrg(
    fakeFactory({
      resolve: () => Promise.resolve({ username: "qa@example.test" }),
      query: () => Promise.resolve({ records: [{ Name: "x", IsSandbox: true, OrganizationType: "Enterprise Edition", TrialExpirationDate: null }] }),
    }),
    profile,
  );
  assert.equal(answered["username"], "qa@example.test");
  assert.equal(answered["kind"], "Sandbox");
});

test("limitsSummary — dailyUsed is derived from Max and Remaining; storage rides along only when present", () => {
  assert.deepEqual(limitsSummary({ DailyApiRequests: { Max: 1000, Remaining: 250 } }, "dev"), {
    org: "dev",
    dailyMax: 1000,
    dailyUsed: 750,
    remaining: 250,
    remainingPct: 25,
  });
  const withStorage = limitsSummary({ DailyApiRequests: { Max: 10, Remaining: 10 }, DataStorageMB: { Max: 200, Remaining: 50 } }, "dev");
  assert.equal(withStorage["storageUsed"], 150);
  assert.equal(withStorage["storageMax"], 200);
  assert.deepEqual(limitsSummary({}, "dev"), { error: "org /limits returned no DailyApiRequests" });
});
