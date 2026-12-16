import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { assertSafeAlias } from "../connect/sf-cli";
import { loadOrgProfile } from "./index";

// `personaAccess` → `personas` with marker aliases; one org, one way. Neutral fixtures (Zone A).

const root = mkdtempSync(join(tmpdir(), "rlm-persona-access-"));
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function config(body: Record<string, unknown>, local?: Record<string, unknown>): string {
  const eng = join(root, `eng${n++}`);
  mkdirSync(join(eng, "org"), { recursive: true });
  const org = String(body["org"] ?? "demo");
  const path = join(eng, "org", `${org}.json`);
  writeFileSync(path, JSON.stringify(body));
  if (local) {
    mkdirSync(join(eng, "local", "identity"), { recursive: true });
    writeFileSync(join(eng, "local", "identity", `${org}.json`), JSON.stringify({ org, ...local }));
  }
  return path;
}

const BASE = {
  org: "demo",
  alias: "demo-me",
  username: "me@example.invalid.demo",
  instanceUrl: "https://demo.example.invalid",
  authMethod: "sf-cli",
  isSandbox: true,
};
const ACCESS = { via: "login-as", personas: { seller: "qa.seller@example.invalid.demo", admin: "qa.admin@example.invalid.demo" } };

test("expands into personas whose aliases the CLI guard refuses", () => {
  const p = loadOrgProfile(config({ ...BASE, personaAccess: ACCESS }));
  assert.deepEqual(Object.keys(p.personas ?? {}).sort(), ["admin", "seller"]);
  assert.equal(p.personas?.["seller"]?.username, "qa.seller@example.invalid.demo");
  const alias = p.personas?.["seller"]?.alias ?? "";
  assert.equal(alias, "login-as:demo-me");
  assert.throws(() => assertSafeAlias(alias), "a Login-As marker must never reach the CLI as an alias");
});

test("the operator comes from the person's local file, and the marker follows it", () => {
  const p = loadOrgProfile(config({ ...BASE, personaAccess: ACCESS }, { alias: "my-own", username: "colleague@example.invalid.demo" }));
  assert.equal(p.personas?.["seller"]?.alias, "login-as:my-own");
});

test("personaAccess together with persona bindings is refused — in the shared config or the local file", () => {
  assert.throws(
    () => loadOrgProfile(config({ ...BASE, personaAccess: ACCESS, personas: { seller: { alias: "x", username: "qa.seller@example.invalid.demo" } } })),
    /One org, one way/,
  );
  assert.throws(
    () => loadOrgProfile(config({ ...BASE, personaAccess: ACCESS }, { personas: { seller: { alias: "x", username: "qa.seller@example.invalid.demo" } } })),
    /remove "personas" from that local file/,
  );
});

test("a persona that is the operator's own user is refused", () => {
  assert.throws(
    () => loadOrgProfile(config({ ...BASE, personaAccess: { via: "login-as", personas: { seller: "ME@example.invalid.demo" } } })),
    /operator's own user/,
  );
});

test("a malformed block is refused by name", () => {
  assert.throws(() => loadOrgProfile(config({ ...BASE, personaAccess: { via: "password", personas: { seller: "a@b.c" } } })), /"via" is "password"/);
  assert.throws(() => loadOrgProfile(config({ ...BASE, personaAccess: { via: "login-as", personas: {} } })), /lists no personas/);
  assert.throws(() => loadOrgProfile(config({ ...BASE, personaAccess: { via: "login-as", personas: { seller: "" } } })), /needs a non-empty username/);
  assert.throws(
    () => loadOrgProfile(config({ ...BASE, personaAccess: { via: "login-as", personas: { seller: "same@x.y", admin: "SAME@x.y" } } })),
    /bound to both/,
  );
});

test("a config and a local identity file saved WITH a byte-order mark still load (Windows PowerShell 5)", () => {
  const path = config({ ...BASE, personaAccess: ACCESS }, { alias: "my-own", username: "colleague@example.invalid.demo" });
  for (const f of [path, path.replace(/org[\\/]demo\.json$/, join("local", "identity", "demo.json"))]) {
    writeFileSync(f, "\uFEFF" + readFileSync(f, "utf-8"));
  }
  const p = loadOrgProfile(path);
  assert.equal(p.username, "colleague@example.invalid.demo", "the local file was read, BOM and all");
  assert.equal(p.personas?.["seller"]?.alias, "login-as:my-own");
});
