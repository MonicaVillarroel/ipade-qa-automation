// The examples under custom/_examples/ are reference, never the kit's client: no command lists, runs or
// fingerprints anything there, before and after a client is created. And every example file says, at its top,
// that it is one.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ENGAGEMENT, ENGAGEMENT_ROOT, REPO_ROOT, findTests } from "../../kit/manifest.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CUSTOM = join(ROOT, "custom");
const EXAMPLES = join(CUSTOM, "_examples");
const present = existsSync(EXAMPLES);
const skip = !present && "this repository carries no custom/_examples/";

/** Every file under `dir`, as paths from the root with forward slashes. */
function files(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) files(join(dir, e.name), out);
    else out.push(relative(ROOT, join(dir, e.name)).split(sep).join("/"));
  }
  return out;
}

test("the kit sees exactly one engagement, and it is not the examples folder", { skip }, () => {
  const withOrg = readdirSync(CUSTOM).filter((d) => existsSync(join(CUSTOM, d, "org")));
  assert.equal(withOrg.length, 1, `folders directly under custom/ with an org/: ${withOrg.join(", ")}`);
  assert.notEqual(ENGAGEMENT, "_examples");
  assert.equal(withOrg[0], ENGAGEMENT);
  assert.ok(!existsSync(join(EXAMPLES, "org")), "custom/_examples/org/ would make the examples a second engagement");
  // The worked example DOES hold an org/ folder, one level deeper, where no reader looks: the check sees that case.
  assert.ok(existsSync(join(EXAMPLES, "filled-client", "org")), "the planted case: an org/ folder the kit must not take");
});

test("no test of the examples is listed: the library holds only tests/ and the kit's own examples", { skip }, () => {
  const found = findTests();
  const inCustom = found.filter((t) => relative(REPO_ROOT, t.dir).split(sep)[0] === "custom");
  assert.deepEqual(inCustom.map((t) => t.manifest.id), []);
  // The example's own test exists on disk and is a complete test folder: it is not listed because of where it is.
  const exampleTest = join(EXAMPLES, "filled-client", "tests", "story", "TEMPLATE-101");
  assert.ok(existsSync(join(exampleTest, "test.json")) && existsSync(join(exampleTest, "run.ts")));
  const id = JSON.parse(readFileSync(join(exampleTest, "test.json"), "utf8")).id;
  assert.ok(!found.some((t) => t.manifest.id === id), `${id} must not be in the library`);
});

test("the recorded dependency map of the tests names no file of the examples", { skip }, () => {
  const record = join(ENGAGEMENT_ROOT, "kit-deps.json");
  if (!existsSync(record)) return;
  assert.doesNotMatch(readFileSync(record, "utf8"), /custom\/_examples\//);
});

test("every file of the worked example says at its top that it is an example", { skip }, () => {
  const silent = files(join(EXAMPLES, "filled-client")).filter((f) => !/EXAMPLE/.test(readFileSync(join(ROOT, f), "utf8").slice(0, 400)));
  assert.deepEqual(silent, []);
});

test("the examples are tracked and type-checked like the rest: they sit under custom/, which tsconfig includes", { skip }, () => {
  const tracked = execFileSync("git", ["ls-files", "--", "custom/_examples"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  const onDisk = files(EXAMPLES).filter((f) => !f.endsWith(".DS_Store"));
  assert.deepEqual(onDisk.filter((f) => !tracked.includes(f)), [], "an example file git does not track is one a colleague does not get");
  const include = JSON.stringify(readFileSync(join(ROOT, "tsconfig.json"), "utf8"));
  assert.match(include, /custom\/\*\*\/\*\.ts/);
});
