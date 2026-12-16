// The reference examples cannot be made a command's target by naming them.

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exampleRefusal } from "./entry-guard.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("QA_ENGAGEMENT names one folder directly under custom/, never a path and never a reference folder", () => {
  for (const bad of ["_examples/filled-client", "_examples", "../x", "a/b", "_anything"]) assert.match(exampleRefusal([], { QA_ENGAGEMENT: bad }), /QA_ENGAGEMENT/, bad);
  for (const ok of [undefined, "", "some-client", "client.2"]) assert.equal(exampleRefusal([], ok === undefined ? {} : { QA_ENGAGEMENT: ok }), null, String(ok));
});

test("an org config under the examples, or the annotated example.json, is refused as an argument", () => {
  const eg = ["custom", "_examples", "filled-client", "org", "template-sandbox.json"];
  assert.match(exampleRefusal([eg.join("/")], {}), /worked examples/);
  assert.match(exampleRefusal(["--org", `./${eg.join("/")}`], {}), /worked examples/);
  assert.match(exampleRefusal([eg.join("\\")], {}), /worked examples/, "a Windows path");
  assert.match(exampleRefusal(["/abs/repo/custom/some-client/org/example.json"], {}), /annotated template/);
  for (const ok of [["custom/some-client/org/some-org.json"], ["custom/some-client/org/example-sandbox.json"], ["list"], ["--example"], ["docs/example.json"]]) assert.equal(exampleRefusal(ok, {}), null, ok.join(" "));
});

test("the refusal is in front of a real command: nothing is loaded, exit code 2", () => {
  // Any file of ours stands in for "the command": this module itself, which does nothing when run.
  const run = (args, env = {}) => spawnSync(process.execPath, ["--import", "./scripts/lib/local-tools.mjs", "scripts/lib/entry-guard.mjs", ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
  const byEnv = run([], { QA_ENGAGEMENT: "_examples/filled-client" });
  assert.equal(byEnv.status, 2, byEnv.stderr);
  assert.match(byEnv.stderr, /REFUSED: QA_ENGAGEMENT/);
  const byArg = run([["custom", "_examples", "filled-client", "org", "template-sandbox.json"].join("/")]);
  assert.equal(byArg.status, 2);
  assert.match(byArg.stderr, /REFUSED: .*worked examples/);
  assert.equal(run(["list"], { QA_ENGAGEMENT: "" }).status, 0, "the control: an ordinary command is not touched");
});
