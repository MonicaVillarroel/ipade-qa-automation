// ══════════════════════════════════════════════════════════
// ── e2e:ui --nav — what the door refuses, and what it prints while refusing ──
// ══════════════════════════════════════════════════════════
//
// Every refusal below happens BEFORE the org's identity is opened and before a browser exists, so these
// tests need no org: a temp engagement with one org config that nothing ever connects to.
//
// What is held: the door's own navigator messages are scrubbed. A value typed after `--nav`, a recipe's
// claim about which org it is for, a parser's complaint about a broken candidate — each is about to be
// printed, and none may carry a credential or the path one travels on.

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnCliAsync } from "./lib/cli.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Built at run time, so no credential-shaped literal sits in this file.
const SECRET = `00D${"a1B2c3D4e5F6g7H"}!${"AQ0AQ.FakeSessionValueForTests_0123456789"}`;
const AUTH_PATH = `/secur/${"front"}door.jsp?${"sid"}=${SECRET}`;

function engagement() {
  const root = mkdtempSync(join(tmpdir(), "e2e-ui-nav-"));
  mkdirSync(join(root, "org"));
  const config = join(root, "org", "org-a.json");
  writeFileSync(config, JSON.stringify({ org: "org-a", alias: "org-a", instanceUrl: "https://example.invalid", authMethod: "sf-cli" }));
  const candidate = join(root, "state", "navigator", "org-a", "probe", "candidate.json");
  mkdirSync(dirname(candidate), { recursive: true });
  return { config, candidate };
}

const run = (config, ...args) => spawnCliAsync("npm", ["run", "--silent", "e2e:ui", "--", config, ...args], { cwd: ROOT });
const said = (got) => `${got.stdout}\n${got.stderr}`;
const clean = (got) => {
  for (const forbidden of [SECRET, "front", "secur"]) assert.equal(said(got).includes(forbidden), false, `"${forbidden}" was printed`);
};

test("e2e:ui --nav — a value that is neither trip nor replay is refused, and what was typed is not printed back raw", async () => {
  const e = engagement();
  const got = await run(e.config, "--scenario", "probe", "--nav", AUTH_PATH);
  assert.equal(got.status, 2, said(got));
  assert.match(String(got.stderr), /--nav takes "trip" or "replay"/);
  clean(got);
});

test("e2e:ui --nav — it needs a scenario, and it is refused with a dry run", async () => {
  const e = engagement();
  const noScenario = await run(e.config, "--nav", "trip");
  assert.equal(noScenario.status, 2, said(noScenario));
  assert.match(String(noScenario.stderr), /--nav needs --scenario/);
  const dry = await run(e.config, "--scenario", "probe", "--nav", "trip", "--dry-run");
  assert.equal(dry.status, 2, said(dry));
  assert.match(String(dry.stderr), /a dry run opens no browser/);
});

test("e2e:ui --nav replay — nothing to replay, a recipe for another org, a broken candidate: refused before anything opens, and scrubbed", async () => {
  const e = engagement();
  const none = await run(e.config, "--scenario", "probe", "--nav", "replay");
  assert.equal(none.status, 2, said(none));
  assert.match(String(none.stderr), /refused — nothing was opened or created/);
  assert.match(String(none.stderr), /no recipe to replay for scenario "probe" on org "org-a"/);

  const recipe = { version: 1, org: "org-b", scenario: "probe", derivedFrom: "run-1", entries: [{ step: "x", phase: "verify", answer: "retry" }] };
  writeFileSync(e.candidate, JSON.stringify(recipe));
  const other = await run(e.config, "--scenario", "probe", "--nav", "replay");
  assert.equal(other.status, 2, said(other));
  assert.match(String(other.stderr), /is for org "org-b"/);

  writeFileSync(e.candidate, JSON.stringify({ ...recipe, org: `org-a ${AUTH_PATH}` }));
  const secretOrg = await run(e.config, "--scenario", "probe", "--nav", "replay");
  assert.equal(secretOrg.status, 2, said(secretOrg));
  clean(secretOrg);

  writeFileSync(e.candidate, `{ "version": 1, "derivedFrom": "${AUTH_PATH}", `);
  const broken = await run(e.config, "--scenario", "probe", "--nav", "replay");
  assert.equal(broken.status, 2, said(broken));
  assert.match(String(broken.stderr), /refused — nothing was opened or created/);
  clean(broken);
});
