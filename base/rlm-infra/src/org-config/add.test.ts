import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConnectionFactory } from "../connect";
import type { AuthStrategy } from "../connect";
import { measureOrg, orgConfigDocument, writeOrgConfig, type MeasuredOrg } from "./add";
import { loadOrgProfile } from "./index";
import { localIdentityPath } from "./local-identity";

// Adding an org writes a file the write gate later reads. Two properties matter more than any other:
// every fact in it came from the org, and it never grants writing — whoever, and whatever the org says.

function orgAnswering(row: Record<string, unknown>) {
  const strategy = {
    async resolve() {
      return { accessToken: "t", instanceUrl: "https://lab.my.salesforce.com" };
    },
    invalidate() {},
  } as unknown as AuthStrategy;
  const fetchFn = (async (url: string) => {
    if (url.endsWith("/services/data")) return new Response(JSON.stringify([{ version: "66.0" }, { version: "67.0" }]));
    if (url.includes("Organization")) return new Response(JSON.stringify({ records: [row], totalSize: 1, done: true }));
    return new Response("[]", { status: 404 });
  }) as unknown as typeof fetch;
  return new ConnectionFactory(undefined, { build: () => strategy, fetchFn });
}

const SANDBOX = { Name: "Lab Co", IsSandbox: true, OrganizationType: "Unlimited Edition", TrialExpirationDate: null };
const PROD = { Name: "Real Co", IsSandbox: false, OrganizationType: "Enterprise Edition", TrialExpirationDate: null };
const input = { org: "lab-uat", alias: "lab-uat", instanceUrl: "https://lab.my.salesforce.com", username: "u@example.com" };

test("measureOrg — the facts are the ORG's, read through the factory with the write gate's own reader", async () => {
  const m = await measureOrg(input, orgAnswering(SANDBOX));
  assert.equal(m.facts.isSandbox, true);
  assert.equal(m.facts.name, "Lab Co");
  assert.equal(m.apiVersion, "67.0");
  assert.equal(m.nonProd, true);
});

test("measureOrg — an org name that cannot be a file name is refused before the org is asked", async () => {
  await assert.rejects(measureOrg({ ...input, org: "../escape" }, orgAnswering(SANDBOX)), /becomes a file name/);
});

test("orgConfigDocument — NEGATIVE CONTROL: never writesAllowed, even for a sandbox the org half would pass", async () => {
  for (const row of [SANDBOX, PROD]) {
    const doc = orgConfigDocument(await measureOrg(input, orgAnswering(row)), "2026-09-24");
    assert.equal("writesAllowed" in doc, false);
    assert.equal("writesAllowedReason" in doc, false);
    assert.equal(doc["authMethod"], "sf-cli");
    assert.equal("apiVersion" in doc, false, "discovered per run, never pinned");
  }
});

test("orgConfigDocument — a production-looking org is SAID to be one in the file", async () => {
  const m = await measureOrg(input, orgAnswering(PROD));
  assert.equal(m.nonProd, false);
  assert.match(JSON.stringify(orgConfigDocument(m, "2026-09-24")), /looks like PRODUCTION/);
});

test("writeOrgConfig — written, and read back through the real loader", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-orgadd-"));
  const path = writeOrgConfig(dir, await measureOrg(input, orgAnswering(SANDBOX)), "2026-09-24");
  const loaded = loadOrgProfile(path);
  assert.equal(loaded.alias, "lab-uat");
  assert.equal(loaded.isSandbox, true);
  assert.equal(loaded.writesAllowed, undefined);
});

test("writeOrgConfig — refuses to overwrite: an existing config may carry a hand-written permission", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-orgadd-"));
  const existing = join(dir, "lab-uat.json");
  writeFileSync(existing, '{"writesAllowed": true, "writesAllowedReason": "hand-written"}');
  const m: MeasuredOrg = await measureOrg(input, orgAnswering(SANDBOX));
  assert.throws(() => writeOrgConfig(dir, m, "2026-09-24"), /already exists — refusing to overwrite/);
  assert.match(readFileSync(existing, "utf-8"), /hand-written/, "the permission survives untouched");
});

// ── Adding can never produce what loading refuses ──
//
// The registry refuses BOTH of two configs that share an alias. A second config written beside the
// first therefore took the first one away — found on a live onboarding pass. The writer asks first.
test("writeOrgConfig — an alias another config already uses is refused BEFORE anything is written; the first config stays as it was", async () => {
  const eng = mkdtempSync(join(tmpdir(), "rlm-orgadd-clash-"));
  const orgDir = join(eng, "org");
  const first = writeOrgConfig(orgDir, await measureOrg(input, orgAnswering(SANDBOX)), "2026-09-24");
  const firstText = readFileSync(first, "utf-8");
  const identityDir = join(eng, "local", "identity");
  const identitiesBefore = existsSync(identityDir) ? readdirSync(identityDir).sort() : [];

  const again = await measureOrg({ ...input, org: "lab-uat-second" }, orgAnswering(SANDBOX));
  assert.throws(
    () => writeOrgConfig(orgDir, again, "2026-09-24"),
    (e: Error) => /lab-uat\.json already declares alias "lab-uat" — nothing was written/.test(e.message),
  );
  assert.deepEqual(readdirSync(orgDir).sort(), ["lab-uat.json"], "no second config file");
  assert.deepEqual(existsSync(identityDir) ? readdirSync(identityDir).sort() : [], identitiesBefore, "no second local identity file");
  assert.equal(readFileSync(first, "utf-8"), firstText, "the first config is byte-for-byte what it was");
  assert.equal(loadOrgProfile(first).alias, "lab-uat", "and it still loads");
});

test("writeOrgConfig — POSITIVE CONTROL: a second org with its own alias is added beside the first, and both load", async () => {
  const orgDir = join(mkdtempSync(join(tmpdir(), "rlm-orgadd-two-")), "org");
  const first = writeOrgConfig(orgDir, await measureOrg(input, orgAnswering(SANDBOX)), "2026-09-24");
  const second = writeOrgConfig(orgDir, await measureOrg({ ...input, org: "lab-dev", alias: "lab-dev" }, orgAnswering(SANDBOX)), "2026-09-24");
  assert.equal(loadOrgProfile(first).alias, "lab-uat");
  assert.equal(loadOrgProfile(second).alias, "lab-dev");
  assert.deepEqual(readdirSync(orgDir).sort(), ["lab-dev.json", "lab-uat.json"]);
});

test("writeOrgConfig — a config that does not load claims nothing: it does not block an add (the registry reports it as broken)", async () => {
  const orgDir = join(mkdtempSync(join(tmpdir(), "rlm-orgadd-broken-")), "org");
  mkdirSync(orgDir, { recursive: true });
  writeFileSync(join(orgDir, "broken.json"), "{ not json");
  // …and a copy renamed by hand: the loader refuses a file whose name is not its org id, so it claims nothing either.
  writeFileSync(join(orgDir, "renamed.json"), JSON.stringify({ org: "lab-uat", alias: "lab-uat", instanceUrl: "https://lab.my.salesforce.com", authMethod: "sf-cli" }));
  const path = writeOrgConfig(orgDir, await measureOrg(input, orgAnswering(SANDBOX)), "2026-09-24");
  assert.equal(loadOrgProfile(path).alias, "lab-uat");
});

test("writeOrgConfig — WHO added the org is that person's fact: the username goes to their local identity file, never the shared config", async () => {
  const eng = mkdtempSync(join(tmpdir(), "rlm-orgadd-eng-"));
  const orgDir = join(eng, "org");
  const path = writeOrgConfig(orgDir, await measureOrg(input, orgAnswering(SANDBOX)), "2026-10-19");
  const shared = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  assert.equal("username" in shared, false, "a colleague cloning the repo must not inherit another person's user");
  const local = JSON.parse(readFileSync(localIdentityPath(path), "utf-8")) as Record<string, unknown>;
  assert.equal(local["org"], "lab-uat");
  assert.equal(local["username"], "u@example.com");
  assert.equal(loadOrgProfile(path).username, "u@example.com", "the adder still runs as themselves, verified");
});
