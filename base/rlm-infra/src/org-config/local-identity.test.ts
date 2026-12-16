// ══════════════════════════════════════════════════════════
// ── A person's own identity file — what it may replace, and what it may never touch ──
// ══════════════════════════════════════════════════════════
//
// Every case builds a real engagement tree on disk — `org/{org}.json` beside `local/identity/{org}.json` —
// because the loader finds the local file by WHERE the shared config is, and that rule is what is tested.

import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadOrgProfile } from "./index";
import { localIdentityPath, writeLocalIdentity } from "./local-identity";

const root = mkdtempSync(join(tmpdir(), "rlm-local-identity-"));
after(() => rmSync(root, { recursive: true, force: true }));

const SHARED = {
  org: "org-a",
  alias: "org-a",
  instanceUrl: "https://org-a.example.invalid",
  orgId: "00D000000000001AAA",
  isSandbox: true,
  authMethod: "sf-cli",
  writesAllowed: true,
  writesAllowedReason: "a test org",
  clientFacing: true,
  username: "owner@example.invalid",
  personas: {
    admin: { alias: "org-a-admin", username: "owner.admin@example.invalid" },
    seller: { alias: "org-a-seller", username: "owner.seller@example.invalid" },
  },
};

let n = 0;
/** One engagement tree: the shared config(s) under `org/`, and optionally local identity files. */
function engagement(shared: Array<Record<string, unknown>>, local: Record<string, unknown> = {}): string {
  const eng = join(root, `eng-${++n}`);
  mkdirSync(join(eng, "org"), { recursive: true });
  for (const c of shared) writeFileSync(join(eng, "org", `${c["org"]}.json`), JSON.stringify(c, null, 2));
  for (const [org, body] of Object.entries(local)) {
    mkdirSync(join(eng, "local", "identity"), { recursive: true });
    writeFileSync(join(eng, "local", "identity", `${org}.json`), typeof body === "string" ? body : JSON.stringify(body, null, 2));
  }
  return eng;
}
const cfg = (eng: string, org = "org-a") => join(eng, "org", `${org}.json`);

test("the local file lives beside org/, under local/identity/, named like the shared config", () => {
  assert.equal(localIdentityPath(join("x", "eng", "org", "org-a.json")), join("x", "eng", "local", "identity", "org-a.json"));
});

test("no local file → the shared identity, and the profile says where it came from by saying nothing", () => {
  const p = loadOrgProfile(cfg(engagement([SHARED])));
  assert.equal(p.username, "owner@example.invalid");
  assert.equal(p.personas?.["seller"]?.username, "owner.seller@example.invalid");
  assert.equal(p.identityFile, undefined);
});

test("a local file replaces alias, username and the WHOLE persona map — and nothing else", () => {
  const eng = engagement([SHARED], {
    "org-a": {
      $comment: ["documentation keys are allowed here too"],
      org: "org-a",
      alias: "my-org-a",
      username: "colleague@example.invalid",
      personas: { seller: { alias: "my-org-a-seller", username: "colleague.seller@example.invalid" } },
    },
  });
  const p = loadOrgProfile(cfg(eng));
  assert.equal(p.alias, "my-org-a");
  assert.equal(p.username, "colleague@example.invalid");
  assert.deepEqual(Object.keys(p.personas ?? {}), ["seller"], "the shared admin binding is not inherited: a mix of two people's users is nobody's");
  assert.equal(p.personas?.["seller"]?.username, "colleague.seller@example.invalid");
  assert.equal(p.identityFile, localIdentityPath(cfg(eng)));
  // The org half is untouched.
  assert.equal(p.orgId, SHARED.orgId);
  assert.equal(p.instanceUrl, SHARED.instanceUrl);
  assert.equal(p.writesAllowed, true);
  assert.equal(p.clientFacing, true);
});

test("a local file may not change the org, its address or its write gate — each such key is refused by name", () => {
  for (const [key, value] of [
    ["orgId", "00D000000000002AAA"],
    ["instanceUrl", "https://elsewhere.example.invalid"],
    ["writesAllowed", true],
    ["writesAllowedReason", "because I said so"],
    ["clientFacing", false],
    ["authMethod", "external-client-app"],
    ["isSandbox", false],
    ["externalClientApp", { clientIdEnv: "X", clientSecretEnv: "Y", loginUrl: "https://x" }],
    ["label", "Another label"],
  ] as const) {
    const eng = engagement([SHARED], { "org-a": { org: "org-a", alias: "mine", [key]: value } });
    assert.throws(
      () => loadOrgProfile(cfg(eng)),
      (e: Error) => e.message.includes(`"${key}"`) && e.message.includes("alias, username, personas"),
      `"${key}" must be refused, not ignored`,
    );
  }
});

test("a local file must say which org it is for, and must be for this one", () => {
  const noOrg = engagement([SHARED], { "org-a": { alias: "mine" } });
  assert.throws(() => loadOrgProfile(cfg(noOrg)), /must name its org/);
  const other = engagement([SHARED], { "org-a": { org: "org-b", alias: "mine" } });
  assert.throws(() => loadOrgProfile(cfg(other)), /is for org "org-b", not "org-a"/);
});

test("a local binding is held to the shared rules — no alias or username, no binding", () => {
  const eng = engagement([SHARED], { "org-a": { org: "org-a", personas: { seller: { alias: "mine" } } } });
  assert.throws(() => loadOrgProfile(cfg(eng)), /persona "seller" is missing "username"/);
});

test("an unreadable local file is an error naming that file — never a silent fall back to the shared identity", () => {
  const eng = engagement([SHARED], { "org-a": "{ not json" });
  assert.throws(() => loadOrgProfile(cfg(eng)), (e: Error) => e.message.includes(localIdentityPath(cfg(eng))));
});

test("one Salesforce user cannot stand for two roles — the second role would prove nothing", () => {
  const eng = engagement([SHARED], {
    "org-a": {
      org: "org-a",
      personas: {
        admin: { alias: "a", username: "same@example.invalid" },
        seller: { alias: "b", username: "SAME@example.invalid" },
      },
    },
  });
  assert.throws(() => loadOrgProfile(cfg(eng)), /"same@example.invalid" is bound to both "admin" and "seller"/);
});

test("the person's own user MAY also be one role — when it really is that role", () => {
  const eng = engagement([SHARED], {
    "org-a": { org: "org-a", username: "me@example.invalid", personas: { admin: { alias: "org-a", username: "me@example.invalid" } } },
  });
  assert.equal(loadOrgProfile(cfg(eng)).personas?.["admin"]?.username, "me@example.invalid");
});

test("two sandboxes — a local file for one org changes nothing about the other", () => {
  const B = { ...SHARED, org: "org-b", alias: "org-b", instanceUrl: "https://org-b.example.invalid", orgId: "00D000000000002AAA" };
  const eng = engagement([SHARED, B], { "org-a": { org: "org-a", username: "colleague@example.invalid" } });
  assert.equal(loadOrgProfile(cfg(eng, "org-a")).username, "colleague@example.invalid");
  const b = loadOrgProfile(cfg(eng, "org-b"));
  assert.equal(b.username, "owner@example.invalid");
  assert.equal(b.identityFile, undefined);
});

test("two colleagues — one shared config, two local files, two identities; the org half is identical", () => {
  const anna = engagement([SHARED], { "org-a": { org: "org-a", username: "anna@example.invalid", personas: { seller: { alias: "s", username: "anna.seller@example.invalid" } } } });
  const ben = engagement([SHARED], { "org-a": { org: "org-a", username: "ben@example.invalid", personas: { seller: { alias: "s", username: "ben.seller@example.invalid" } } } });
  const a = loadOrgProfile(cfg(anna));
  const b = loadOrgProfile(cfg(ben));
  assert.equal(a.personas?.["seller"]?.username, "anna.seller@example.invalid");
  assert.equal(b.personas?.["seller"]?.username, "ben.seller@example.invalid");
  for (const k of ["org", "orgId", "instanceUrl", "writesAllowed", "writesAllowedReason", "clientFacing", "authMethod"] as const) {
    assert.deepEqual(a[k], b[k], `${k} is the shared config's, for both`);
  }
});

test("writeLocalIdentity — binds one role at a time, creates the file, and never writes the shared config", () => {
  const eng = engagement([SHARED]);
  const sharedBefore = readFileSync(cfg(eng), "utf-8");
  const file = writeLocalIdentity(cfg(eng), "org-a", { persona: { id: "seller", binding: { alias: "my-seller", username: "me.seller@example.invalid" } } });
  assert.equal(file, localIdentityPath(cfg(eng)));
  writeLocalIdentity(cfg(eng), "org-a", { persona: { id: "admin", binding: { alias: "my-admin", username: "me.admin@example.invalid" } } });
  writeLocalIdentity(cfg(eng), "org-a", { alias: "mine", username: "me@example.invalid" });
  const p = loadOrgProfile(cfg(eng));
  assert.deepEqual(p.personas, {
    seller: { alias: "my-seller", username: "me.seller@example.invalid" },
    admin: { alias: "my-admin", username: "me.admin@example.invalid" },
  });
  assert.equal(p.alias, "mine");
  assert.equal(p.username, "me@example.invalid");
  assert.equal(readFileSync(cfg(eng), "utf-8"), sharedBefore, "the shared config is byte-for-byte unchanged");
  assert.equal(existsSync(`${file}.tmp`), false, "the write is atomic — no temp file left behind");
});

test("writeLocalIdentity — refuses a binding that would put one user behind two roles, and leaves the file as it was", () => {
  const eng = engagement([SHARED]);
  writeLocalIdentity(cfg(eng), "org-a", { persona: { id: "admin", binding: { alias: "a", username: "one@example.invalid" } } });
  const before = readFileSync(localIdentityPath(cfg(eng)), "utf-8");
  assert.throws(
    () => writeLocalIdentity(cfg(eng), "org-a", { persona: { id: "seller", binding: { alias: "b", username: "one@example.invalid" } } }),
    /bound to both "admin" and "seller"/,
  );
  assert.equal(readFileSync(localIdentityPath(cfg(eng)), "utf-8"), before);
});
