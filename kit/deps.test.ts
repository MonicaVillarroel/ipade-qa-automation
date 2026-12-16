// Unit tests of kit/deps.ts (2026-12-03): which files a test stands on, its code fingerprint, the proof's mid-run
// check, what a change touches, and the guard that keeps the list of computed imports from rotting. Small trees in
// temporary folders; the last tests read this repository. No org.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { affectedBy, areaOf, byArea, codeShaOf, DepGraph, depsOf, DYNAMIC_LOADS, midRunChange, readImports, unlistedComputedImports, type AffectedInput, type DepRoots } from "./deps";
import { findTests, REPO_ROOT } from "./manifest";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/**
 * A checkout and an engagement folder beside it (as in a git worktree, where the engagement is the main checkout's).
 * The test `tests/story/T1` imports the kit, an action (which imports another in a cycle, a JSON file and a base
 * module that reaches outside the root and into a package), a type-only action, an action imported with inline
 * `type` bindings only, and a mixed import.
 */
function tree(): DepRoots & { root: string; put: (rel: string, body: string) => void } {
  const root = mkdtempSync(join(tmpdir(), "kit-deps-"));
  dirs.push(root);
  const put = (rel: string, body: string): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  put(
    "repo/tsconfig.json",
    `{
  // a comment, as the real one has
  "compilerOptions": { "module": "commonjs", "moduleResolution": "node", "resolveJsonModule": true, "esModuleInterop": true, "baseUrl": ".",
    "paths": { "@kit": ["kit/index.ts"], "@acts/*": ["custom/e/actions/*"], "@lib": ["base/lib/src"], "@lib/*": ["base/lib/src/*"] } }
}`,
  );
  put("repo/kit/index.ts", `export * from "./run";\n`);
  put("repo/kit/run.ts", `import { load } from "../scripts/lib/engagement";\nexport const test = load;\n`);
  put("repo/kit/other.ts", `export const nobodyImportsMe = 1;\n`);
  put("repo/scripts/lib/engagement.ts", `export async function load(file: string) { return import(file); }\n`);
  put("repo/custom/e/actions/a.ts", `import type { Run } from "@kit";\nimport { b } from "./b";\nimport { x } from "@lib";\nimport data from "./data.json";\nexport const a = (r: Run) => [b, x, data, r];\n`);
  put("repo/custom/e/actions/b.ts", `import { a } from "./a";\nexport const b = 1;\nexport const again = () => a;\n`);
  put("repo/custom/e/actions/data.json", `{ "k": 1 }`);
  put("repo/custom/e/actions/unused.ts", `export const u = 1;\n`);
  put("repo/custom/e/actions/typed.ts", `export interface T { t: 1 }\n`);
  put("repo/custom/e/actions/typed2.ts", `export interface T2 { t: 2 }\n`);
  put("repo/custom/e/actions/mixed.ts", `export interface X { x: 1 }\nexport const y = 1;\n`);
  put("repo/base/lib/src/index.ts", `import "pkg";\nimport { z } from "../../../../outside/z";\nexport const x = z;\n`);
  put("repo/node_modules/pkg/package.json", `{ "name": "pkg", "main": "index.js", "types": "index.d.ts" }`);
  put("repo/node_modules/pkg/index.js", `module.exports = {};\n`);
  put("repo/node_modules/pkg/index.d.ts", `export {};\n`);
  put("outside/z.ts", `export const z = 1;\n`);
  put(
    "repo/tests/story/T1/run.ts",
    `import { test } from "@kit";\nimport { a } from "@acts/a";\nimport type { T } from "@acts/typed";\nimport { type T2 } from "@acts/typed2";\nimport { type X, y } from "@acts/mixed";\nimport { h } from "./helper";\nexport const all = [test, a, y, h] as unknown as [T, T2, X];\n`,
  );
  put("repo/tests/story/T1/helper.ts", `export const h = 1;\n`);
  put("repo/tests/story/T1/test.json", `{}`);
  put("eng/index.ts", `import { p } from "./policy/p";\nexport const ports = { p };\n`);
  put("eng/policy/p.ts", `export const p = 1;\n`);
  put("eng/policy/p.test.ts", `test\n`);
  put("eng/scenarios/index.ts", `import { s } from "../steps/s";\nexport const scenarios = [s];\n`);
  put("eng/steps/s.ts", `export const s = 1;\n`);
  put("eng/engagement.json", JSON.stringify({ defaultOrg: "qa", $note: "a note" }));
  put("eng/org/qa.json", JSON.stringify({ org: "qa", $comment: ["about"], ui: { cap: 5, $why: "measured" } }));
  put("eng/org/dev.json", JSON.stringify({ org: "dev" }));
  put("eng/reports/r1/report.json", "{}");
  const repo = join(root, "repo");
  return { root, put, repo, tsconfig: join(repo, "tsconfig.json"), actions: join(repo, "custom/e/actions"), engagement: join(root, "eng"), engagementLabel: "custom/e" };
}

const T1 = (r: { repo: string }) => ({ dir: join(r.repo, "tests/story/T1"), script: "tests/story/T1/run.ts" });

test("the closure: relative imports, path aliases, index.ts, JSON, a cycle, the computed loads; not type-only imports, not packages, not outside the roots", () => {
  const r = tree();
  const d = depsOf(T1(r), "qa", new DepGraph(r));
  assert.deepEqual([...d.own.keys()].sort(), ["tests/story/T1/helper.ts", "tests/story/T1/run.ts"]);
  assert.deepEqual([...d.code.keys()].sort(), [
    "base/lib/src/index.ts",
    "custom/e/actions/a.ts",
    "custom/e/actions/b.ts",
    "custom/e/actions/data.json",
    "custom/e/actions/mixed.ts",
    "custom/e/engagement.json",
    "custom/e/index.ts",
    "custom/e/org/qa.json",
    "custom/e/policy/p.ts",
    "custom/e/scenarios/index.ts",
    "custom/e/steps/s.ts",
    "kit/index.ts",
    "kit/run.ts",
    "scripts/lib/engagement.ts",
  ]);
  // The listed computed loads of scripts/lib/engagement.ts: the composition root and the scenarios.
  assert.deepEqual(d.dynamic.sort(), ["custom/e/index.ts", "custom/e/scenarios/index.ts"]);
});

test("readImports: what is type-only and what is not", () => {
  const src = [
    `import type { A } from "a";`,
    `import { type B } from "b";`,
    `import { type C, c } from "c";`,
    `import D, { type E } from "d";`,
    `import "side";`,
    `export type { F } from "f";`,
    `export { type G } from "g";`,
    `export { type H, h } from "h";`,
    `export * from "star";`,
    `import I = require("i");`,
    `const j = require("j"); const k = await import("k"); const l = require(name); const m = import(\`\${x}\`);`,
  ].join("\n");
  const r = readImports(src, "x.ts");
  const typeOnly = Object.fromEntries(r.imports.map((i) => [i.spec, i.typeOnly]));
  assert.deepEqual(typeOnly, { a: true, b: true, c: false, d: false, side: false, f: true, g: true, h: false, star: false, i: false, j: false, k: false });
  assert.equal(r.computed, 2);
  // With `verbatimModuleSyntax` an import of inline `type` bindings only stays as `import {} from`: it is followed.
  const v = Object.fromEntries(readImports(src, "x.ts", { verbatimModuleSyntax: true }).imports.map((i) => [i.spec, i.typeOnly]));
  assert.equal(v["b"], false);
  assert.equal(v["g"], false);
  assert.equal(v["a"], true);
});

test("the fingerprint changes with a file of the closure or the configuration, and not with a file outside it", () => {
  const changes: [string, string, boolean][] = [
    ["repo/custom/e/actions/b.ts", "export const b = 2;\n", true],
    ["repo/kit/run.ts", `import { load } from "../scripts/lib/engagement";\nexport const test = load; // edited\n`, true],
    ["repo/base/lib/src/index.ts", `import "pkg";\nexport const x = 2;\n`, true],
    ["repo/custom/e/actions/data.json", `{ "k": 2 }`, true],
    ["eng/steps/s.ts", "export const s = 2;\n", true],
    ["eng/policy/p.ts", "export const p = 2;\n", true],
    ["eng/org/qa.json", JSON.stringify({ org: "qa", $comment: ["about"], ui: { cap: 4, $why: "measured" } }), true],
    // Not part of it:
    ["repo/custom/e/actions/unused.ts", "export const u = 2;\n", false],
    ["repo/custom/e/actions/new-action.ts", "export const n = 1;\n", false],
    ["repo/custom/e/actions/typed.ts", "export interface T { t: 3 }\n", false],
    ["repo/kit/other.ts", "export const nobodyImportsMe = 2;\n", false],
    ["outside/z.ts", "export const z = 2;\n", false],
    ["repo/tests/story/T1/helper.ts", "export const h = 2;\n", false],
    ["eng/policy/p.test.ts", "test 2\n", false],
    ["eng/org/qa.json", JSON.stringify({ $comment: ["reworded"], org: "qa", ui: { $why: "again", cap: 5 } }), false],
    ["eng/org/dev.json", JSON.stringify({ org: "dev", ui: { cap: 9 } }), false],
    ["eng/reports/r1/report.json", '{"x":1}', false],
  ];
  for (const [rel, body, counts] of changes) {
    const r = tree();
    const before = codeShaOf(T1(r), "qa", new DepGraph(r));
    r.put(rel, body);
    const now = codeShaOf(T1(r), "qa", new DepGraph(r));
    if (counts) assert.notEqual(now, before, rel);
    else assert.equal(now, before, rel);
  }
  const r = tree();
  assert.notEqual(codeShaOf(T1(r), "qa", new DepGraph(r)), codeShaOf(T1(r), "dev", new DepGraph(r)), "the org config is part of it");
});

test("the mid-run check: an edit inside the closure refuses and names the file; an edit outside it goes on", () => {
  const r = tree();
  const before = depsOf(T1(r), "qa", new DepGraph(r)).code;
  r.put("repo/custom/e/actions/unused.ts", "export const u = 3;\n");
  r.put("repo/custom/e/actions/brand-new.ts", "export const n = 1;\n");
  assert.equal(midRunChange(before, depsOf(T1(r), "qa", new DepGraph(r)).code), null);
  r.put("repo/custom/e/actions/b.ts", "export const b = 3;\n");
  assert.deepEqual(midRunChange(before, depsOf(T1(r), "qa", new DepGraph(r)).code), { files: ["custom/e/actions/b.ts"] });
  // An edit that adds an import names the new file; one that drops it names the file gone.
  const r2 = tree();
  const b2 = depsOf(T1(r2), "qa", new DepGraph(r2)).code;
  r2.put("repo/custom/e/actions/b.ts", `import { u } from "./unused";\nexport const b = u;\n`);
  assert.deepEqual(midRunChange(b2, depsOf(T1(r2), "qa", new DepGraph(r2)).code), { files: ["custom/e/actions/b.ts", "custom/e/actions/unused.ts (newly imported)"] });
  r2.put("repo/custom/e/actions/a.ts", `export const a = 1;\n`);
  assert.deepEqual(midRunChange(b2, depsOf(T1(r2), "qa", new DepGraph(r2)).code), {
    files: ["base/lib/src/index.ts (gone from what it imports)", "custom/e/actions/a.ts", "custom/e/actions/b.ts (gone from what it imports)", "custom/e/actions/data.json (gone from what it imports)"],
  });
});

test("a graph reads a file once: a second test sharing the kit does not parse it again, and a fresh graph sees an edit", () => {
  const r = tree();
  const g = new DepGraph(r);
  const first = codeShaOf(T1(r), "qa", g);
  r.put("repo/custom/e/actions/b.ts", "export const b = 4;\n");
  assert.equal(codeShaOf(T1(r), "qa", g), first, "one graph is one reading of the tree");
  assert.notEqual(codeShaOf(T1(r), "qa", new DepGraph(r)), first);
});

test("affectedBy: changed paths → the tests they touch, why, and what to run", () => {
  const tests: AffectedInput[] = [
    { id: "A", folder: "tests/story/A", status: "proven", code: new Set(["kit/run.ts", "custom/e/actions/a.ts", "custom/e/org/qa.json"]) },
    { id: "B", folder: "tests/story/B", status: "proven", code: new Set(["kit/run.ts", "custom/e/actions/b.ts"]) },
    { id: "C", folder: "tests/story/C", status: "draft", code: new Set(["kit/run.ts", "custom/e/actions/a.ts"]) },
  ];
  // An action only A and C import: A is confirmed, C (a draft) is proved, B is not touched; no smoke.
  let out = affectedBy(["custom/e/actions/a.ts", "docs/x.md"], tests);
  assert.deepEqual(out.tests.map((t) => [t.id, t.run]), [["A", "confirm"], ["C", "prove"]]);
  assert.deepEqual(out.untouched, ["docs/x.md"]);
  assert.deepEqual(out.commands, ["npm run test:prove -- C", "npm run test:confirm -- A"]);
  // A test's own script: prove it.
  out = affectedBy(["tests/story/B/run.ts", "tests/story/B/expected.json"], tests);
  assert.deepEqual(out.tests.map((t) => [t.id, t.run, t.files.map((f) => f.why)]), [["B", "prove", ["script", "script"]]]);
  // Notes, or the manifest's words only: listed, nothing to run. A manifest that changed what a run does: prove.
  out = affectedBy(["tests/story/A/NOTES.md", "tests/story/A/test.json"], tests);
  assert.deepEqual(out.tests.map((t) => [t.id, t.run]), [["A", "none"]]);
  assert.deepEqual(out.commands, []);
  out = affectedBy(["tests/story/A/test.json"], [{ ...tests[0]!, manifestChanged: true }]);
  assert.deepEqual(out.commands, ["npm run test:prove -- A"]);
  // The kit: every test, and verify and the smoke check first.
  out = affectedBy(["kit/run.ts"], tests);
  assert.deepEqual(out.commands, ["npm run verify", "npm run test:smoke", "npm run test:prove -- C", "npm run test:confirm -- A", "npm run test:confirm -- B"]);
  // A kit file no test imports: no test, but the smoke check still (it is the kit's own).
  out = affectedBy(["kit/cli.ts"], tests);
  assert.deepEqual(out.tests, []);
  assert.deepEqual(out.commands, ["npm run verify", "npm run test:smoke"]);
  // An org config touches the tests that run on it.
  assert.deepEqual(affectedBy(["custom/e/org/qa.json"], tests).tests.map((t) => t.id), ["A"]);
});

test("byArea and areaOf: the groups test:deps prints", () => {
  const r = { engagementLabel: "custom/e", actionsLabel: "custom/e/actions" };
  assert.equal(areaOf("kit/run.ts", r), "kit");
  assert.equal(areaOf("custom/e/actions/a.ts", r), "actions");
  assert.equal(areaOf("base/rlm-x/src/a.ts", r), "base/rlm-x");
  assert.equal(areaOf("scripts/lib/engagement.ts", r), "scripts/lib");
  assert.equal(areaOf("custom/e/org/qa.json", r), "configuration");
  assert.equal(areaOf("custom/e/policy/p.ts", r), "configuration");
  assert.equal(areaOf("custom/e/steps/s.ts", r), "engagement (other)");
  assert.deepEqual(
    byArea(["custom/e/index.ts", "base/b/src/x.ts", "kit/b.ts", "kit/a.ts", "base/a/src/y.ts", "custom/e/actions/q.ts"], r).map(([a, f]) => [a, f.length]),
    [["kit", 2], ["actions", 1], ["base/a", 1], ["base/b", 1], ["configuration", 1]],
  );
});

test("the guard: a computed import( or require( that DYNAMIC_LOADS does not list is found", () => {
  const r = tree();
  // The fake tree's loader holds one computed import, which the real list (two sites for that path) covers.
  assert.deepEqual(unlistedComputedImports(r.repo, ["kit", "scripts/lib"]), []);
  r.put("repo/kit/loader.ts", `export const load = (f: string) => require(f);\n`);
  r.put("repo/kit/loader.test.ts", `export const load = (f: string) => require(f);\n`);
  assert.deepEqual(unlistedComputedImports(r.repo, ["kit", "scripts/lib"]), [{ file: "kit/loader.ts", found: 1, listed: 0 }]);
});

test("this repository: every computed import( or require( under kit/, scripts/lib/ and base/*/src is listed in DYNAMIC_LOADS", () => {
  const unlisted = unlistedComputedImports(REPO_ROOT, ["kit", "scripts/lib", "base"]);
  assert.deepEqual(
    unlisted,
    [],
    `a computed import nobody listed: ${unlisted.map((u) => `${u.file} (${u.found} found, ${u.listed} listed)`).join(", ")}. Add it to DYNAMIC_LOADS in kit/deps.ts with the files it loads, so a test's closure includes them.`,
  );
  // And every listed loader still exists and still holds its computed calls: a stale line is removed, not kept.
  for (const d of DYNAMIC_LOADS) {
    const found = unlistedComputedImports(REPO_ROOT, [dirname(d.loader)], DYNAMIC_LOADS.map((x) => (x === d ? { ...x, sites: 0 } : x))).find((u) => u.file === d.loader);
    assert.equal(found?.found, d.sites, `${d.loader}: DYNAMIC_LOADS lists ${d.sites} computed call(s)`);
  }
});

test("this repository: every test's closure holds the kit and the engagement's composition root, quickly", () => {
  const t0 = performance.now();
  const g = new DepGraph();
  const tests = findTests();
  for (const t of tests) {
    const d = depsOf(t, t.manifest.orgs[0], g);
    assert.ok(d.code.has("kit/run.ts"), `${t.manifest.id}: kit/run.ts`);
    assert.ok(d.code.has("scripts/lib/engagement.ts"), `${t.manifest.id}: scripts/lib/engagement.ts`);
    assert.equal(d.dynamic.length, 2, `${t.manifest.id}: the two computed loads`);
    assert.ok(d.own.has(t.script), `${t.manifest.id}: its own script`);
    assert.ok(![...d.code.keys()].some((k) => k.includes("node_modules") || k.endsWith(".test.ts")), `${t.manifest.id}: no package, no test file`);
  }
  const ms = performance.now() - t0;
  assert.ok(ms < 3_000, `the closures of ${tests.length} tests took ${Math.round(ms)} ms`);
});
