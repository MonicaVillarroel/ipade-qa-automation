import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadOrgProfile, stripDocKeys } from "./index";

const dir = mkdtempSync(join(tmpdir(), "rlm-org-config-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const BASE = { org: "demo", alias: "demo", instanceUrl: "https://i", isSandbox: true, authMethod: "sf-cli" };

/**
 * Write a config and return its path — every case is a real file, because the loader reads files. Each case gets
 * its own directory and the file is named after its `org`, as `org:add` names it; `fileName` overrides that for
 * the cases about the name itself.
 */
function config(name: string, body: unknown, fileName?: string): string {
  const sub = join(dir, name);
  mkdirSync(sub, { recursive: true });
  const org = (body as { org?: unknown })?.org;
  const p = join(sub, fileName ?? `${typeof org === "string" && org ? org : name}.json`);
  writeFileSync(p, JSON.stringify(body, null, 2));
  return p;
}

test("loadOrgProfile — a config without identity fields still loads (they are optional)", () => {
  const p = loadOrgProfile(config("plain", BASE));
  assert.equal(p.org, "demo");
  assert.equal(p.username, undefined);
  assert.equal(p.personas, undefined);
});

test("loadOrgProfile — personas load, and `$` documentation keys are stripped at every level", () => {
  const p = loadOrgProfile(
    config("bound", {
      ...BASE,
      username: "admin@example.invalid",
      $personas: ["why these exist"],
      personas: {
        seller: { alias: "demo-seller", username: "seller@example.invalid", $note: "how it was authenticated" },
      },
    }),
  );
  assert.equal(p.username, "admin@example.invalid");
  assert.deepEqual(p.personas, { seller: { alias: "demo-seller", username: "seller@example.invalid" } });
  assert.ok(!("$personas" in p), "top-level docs stripped");
});

test("loadOrgProfile — a binding missing its username is REFUSED naming the persona and the key", () => {
  assert.throws(
    () => loadOrgProfile(config("no-username", { ...BASE, personas: { seller: { alias: "demo-seller" } } })),
    /persona "seller" is missing "username" — a binding without it cannot be verified/,
  );
});

test("loadOrgProfile — a binding missing its alias, or with an empty one, is REFUSED", () => {
  assert.throws(
    () => loadOrgProfile(config("no-alias", { ...BASE, personas: { seller: { username: "s@example.invalid" } } })),
    /persona "seller" is missing "alias"/,
  );
  assert.throws(
    () => loadOrgProfile(config("blank-alias", { ...BASE, personas: { seller: { alias: "  ", username: "s@example.invalid" } } })),
    /persona "seller" is missing "alias"/,
  );
});

test("loadOrgProfile — personas that is not an object, or a binding that is not one, is REFUSED", () => {
  assert.throws(() => loadOrgProfile(config("array", { ...BASE, personas: ["seller"] })), /"personas" must be an object/);
  assert.throws(() => loadOrgProfile(config("scalar", { ...BASE, personas: { seller: "demo-seller" } })), /persona "seller" must be \{ alias, username \}/);
});

test("loadOrgProfile — a present but empty username is REFUSED (absent is fine; blank is a lie)", () => {
  assert.throws(() => loadOrgProfile(config("blank-user", { ...BASE, username: "" })), /"username" is present but not a non-empty string/);
});

test("loadOrgProfile — the required-field check still runs first, and names the field", () => {
  const { alias: _drop, ...noAlias } = BASE;
  assert.throws(() => loadOrgProfile(config("no-org-alias", noAlias)), /missing required field "alias"/);
});

test("stripDocKeys — recursion reaches arrays and nested objects, and leaves scalars alone", () => {
  assert.deepEqual(stripDocKeys({ a: 1, $b: 2, c: [{ $d: 3, e: 4 }], f: { $g: 5, h: "x" } }), { a: 1, c: [{ e: 4 }], f: { h: "x" } });
  assert.equal(stripDocKeys("s"), "s");
});

// ── The org id names directories — and the file name must be it ──

test("loadOrgProfile — a config COPIED from another org (file name ≠ org) is refused, naming both", () => {
  const p = config("copied", { ...BASE, org: "org-a", alias: "org-b" }, "org-b.json");
  assert.throws(() => loadOrgProfile(p), /its file is named "org-b" but its "org" is "org-a".*share that org's captures, baselines and cleanup ledger/);
  assert.equal(loadOrgProfile(config("right", { ...BASE, org: "org-b", alias: "org-b" })).org, "org-b", "the same body under its own name loads");
});

test("loadOrgProfile — the template example.json is not held to the file-name rule (it is never an org)", () => {
  assert.equal(loadOrgProfile(config("template", { ...BASE, org: "example-demo" }, "example.json")).org, "example-demo");
});

test("loadOrgProfile — an org id that is not one safe path segment is refused before anything uses it", () => {
  for (const bad of ["../other", "a/b", "a\\b", "..", ".hidden", "", " spaced", "x".repeat(70)]) {
    assert.throws(() => loadOrgProfile(config(`bad-${Math.random().toString(36).slice(2)}`, { ...BASE, org: bad }, "bad.json")), /"org"|missing required field "org"/, JSON.stringify(bad));
  }
});

test("loadOrgProfile — identity fields of the wrong TYPE are refused, not coerced", () => {
  assert.throws(() => loadOrgProfile(config("num-org", { ...BASE, org: 42 }, "42.json")), /"org" must be a string, got number/);
  assert.throws(() => loadOrgProfile(config("obj-alias", { ...BASE, alias: { a: 1 } })), /"alias" must be a string, got object/);
});

test("loadOrgProfile — caps.ui: absent is the default, 1 to UI_CAP_MAX loads, anything else is REFUSED by name", () => {
  assert.equal(loadOrgProfile(config("caps-absent", BASE)).caps, undefined, "absent → the platform default of 1");
  assert.deepEqual(loadOrgProfile(config("caps-ok", { ...BASE, caps: { ui: 3 } })).caps, { ui: 3 });
  for (const [name, caps, why] of [
    ["caps-zero", { ui: 0 }, /"caps.ui" is 0/],
    ["caps-wide", { ui: 4 }, /"caps.ui" is 4/],
    ["caps-text", { ui: "2" }, /"caps.ui" is "2"/],
    ["caps-half", { ui: 1.5 }, /"caps.ui" is 1.5/],
    ["caps-data", { data: 5 }, /"caps.data" is not a setting/],
    ["caps-shape", [2], /"caps" must be/],
  ] as const) {
    assert.throws(() => loadOrgProfile(config(name, { ...BASE, caps })), why, name);
  }
});
