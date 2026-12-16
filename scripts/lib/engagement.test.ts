// The scenario loader replaced five hand-written copies, and each case below is a way one of them went
// wrong while reading as working: a broken module that ran base defaults, a typed name that became no
// scenario because an optional export was missing, a sweep that picked a flow by position.
//
// Fixtures are real modules in temp directories, imported through the same path the scripts use. Each
// test gets its OWN directory: the ESM loader caches by URL, so two tests sharing one file would read
// whichever module was imported first.

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { FlowScenario } from "@rlm/run";
import { loadEngagementPorts, loadScenarioModule, resolveScenario, ScenarioRefusedError } from "./engagement";

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** An engagement root, with `scenarios/index.ts` holding `source` — or no scenarios directory at all. */
function engagementRoot(source?: string): string {
  const root = mkdtempSync(join(tmpdir(), "rlm-scenarios-"));
  made.push(root);
  if (source !== undefined) {
    mkdirSync(join(root, "scenarios"));
    writeFileSync(join(root, "scenarios", "index.ts"), source);
  }
  return root;
}

const two: readonly FlowScenario[] = [{ name: "quote-only" }, { name: "quote-with-one-line" }];

/** Run `fn`, return the ScenarioRefusedError message it threw; anything else fails the test. */
async function refusal(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof ScenarioRefusedError, `expected ScenarioRefusedError, got: ${String(e)}`);
    return e.message;
  }
  throw new Error("expected a refusal, and the call returned");
}

// ══ Loading ══

test("no scenarios/index.ts → absent, with no scenarios (the base steps are a real path)", async () => {
  const got = await loadScenarioModule(engagementRoot());
  assert.equal(got.source, "absent");
  assert.deepEqual(got.scenarios, []);
});

test("a module with a SYNTAX error refuses, naming the file — it never becomes base defaults", async () => {
  // `serve`, `form:verify` and `bulk` all used to swallow this and run the base steps.
  const root = engagementRoot("export const scenarios = [;\n");
  const said = await refusal(() => loadScenarioModule(root));
  assert.match(said, /failed to load/);
  assert.ok(said.includes(join(root, "scenarios", "index.ts")), `the path is named: ${said}`);
});

test("a module that THROWS while importing refuses, carrying the original message", async () => {
  const root = engagementRoot('throw new Error("fixture-import-blew-up");\nexport const scenarios = [];\n');
  const said = await refusal(() => loadScenarioModule(root));
  assert.ok(said.includes(join(root, "scenarios", "index.ts")), `the path is named: ${said}`);
  assert.match(said, /fixture-import-blew-up/, "the module's own error survives, so the cause is readable");
});

test("a module whose OWN import is missing refuses — absence is the file, not the error text", async () => {
  // "Cannot find module" is also what this says; reading that text as "no scenarios" was the old hole.
  const root = engagementRoot('import "./not-there-at-all";\nexport const scenarios = [];\n');
  const said = await refusal(() => loadScenarioModule(root));
  assert.match(said, /not-there-at-all/);
});

test("a module exporting no `scenarios` is loaded with none, and says it was loaded", async () => {
  const got = await loadScenarioModule(engagementRoot("export const somethingElse = 1;\n"));
  assert.equal(got.source, "loaded");
  assert.deepEqual(got.scenarios, []);
});

test("a `scenarios` export that is not an array refuses rather than reading as none", async () => {
  const said = await refusal(() => loadScenarioModule(engagementRoot('export const scenarios = { name: "x" };\n')));
  assert.match(said, /not as an array/);
});

test("a name resolves from the ARRAY even when the module exports no `scenarioByName`", async () => {
  // `e2e:quote` and `e2e:ui` called `mod.scenarioByName?.(wanted)`: without the export, `--scenario`
  // produced undefined and the run went ahead on base defaults.
  const root = engagementRoot('export const scenarios = [{ name: "alpha" }, { name: "beta" }];\n');
  const { scenarios } = await loadScenarioModule(root);
  assert.equal(resolveScenario(scenarios, "beta", { whenUnnamed: "first" })?.name, "beta");
});

// ══ Choosing ══

test("an unknown name refuses with the names that exist", async () => {
  const said = await refusal(() => resolveScenario(two, "quote-onyl", { whenUnnamed: "first" }));
  assert.match(said, /no scenario named "quote-onyl"/);
  assert.match(said, /Available: quote-only \| quote-with-one-line/);
});

test("a name asked of an engagement with no scenarios refuses rather than running defaults", async () => {
  const said = await refusal(() => resolveScenario([], "quote-only", { whenUnnamed: "required" }));
  assert.match(said, /defines none/);
});

test('"first" with no name takes the engagement\'s first scenario; with none, the base default', () => {
  assert.equal(resolveScenario(two, undefined, { whenUnnamed: "first" })?.name, "quote-only");
  assert.equal(resolveScenario([], undefined, { whenUnnamed: "first" }), undefined);
});

test('"required" with two scenarios and no name refuses, listing both', async () => {
  const said = await refusal(() => resolveScenario(two, undefined, { whenUnnamed: "required" }));
  assert.match(said, /a scenario name is required/);
  assert.match(said, /quote-only \| quote-with-one-line/);
});

test('"required" with exactly one scenario takes it — one is not a choice by position', () => {
  assert.equal(resolveScenario([two[0]!], undefined, { whenUnnamed: "required" })?.name, "quote-only");
  assert.equal(resolveScenario([], undefined, { whenUnnamed: "required" }), undefined);
});

test("prefer narrows only the UNNAMED choice — a capability default, never an override of a name", async () => {
  const prices = (sc: { name: string }) => sc.name === "quote-with-one-line";
  assert.equal(resolveScenario(two, undefined, { whenUnnamed: "first", prefer: prices })?.name, "quote-with-one-line");
  assert.equal(resolveScenario(two, "quote-only", { whenUnnamed: "first", prefer: prices })?.name, "quote-only");
  assert.equal(resolveScenario(two, undefined, { whenUnnamed: "first", prefer: () => false }), undefined);
});

// ── The composition root, same rule ──
//
// The ports loader caught EVERY import error and fell back to defaults, so a syntax error in `index.ts`
// dropped the engagement's naming prefix and personas from a write run while the log said "base defaults".

/** An engagement root with `index.ts` holding `source`, or none at all. */
function compositionRoot(source?: string): string {
  const root = mkdtempSync(join(tmpdir(), "rlm-ports-"));
  made.push(root);
  if (source !== undefined) writeFileSync(join(root, "index.ts"), source);
  return root;
}

test("ports — no index.ts is base defaults, said out loud", async () => {
  const said: string[] = [];
  assert.equal(await loadEngagementPorts(compositionRoot(), (m) => said.push(m)), undefined);
  assert.match(said.join(" "), /no engagement index\.ts/);
});

test("ports — an index.ts that fails to load REFUSES rather than running on defaults", async () => {
  const root = compositionRoot("export const ports = { naming: ; }\n");
  await assert.rejects(() => loadEngagementPorts(root), /composition root failed to load — refusing/);
});

test("ports — an index.ts that exports no ports is base defaults, said out loud", async () => {
  const said: string[] = [];
  assert.equal(await loadEngagementPorts(compositionRoot("export const other = 1;\n"), (m) => said.push(m)), undefined);
  assert.match(said.join(" "), /exports no `ports`/);
});
