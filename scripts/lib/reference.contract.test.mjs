// The reference examples are refused on RESOLVED paths, by the one rule the loaders and the entry guard share
// (base/rlm-infra/src/rules/reference.mjs): the spelling of a path does not get it past.

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementDirRefusal, engagementNameRefusal, referencePath, referencePathRefusal } from "../../base/rlm-infra/src/rules/reference.mjs";
import { exampleRefusal } from "./entry-guard.mjs";

function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reference-")));
  for (const d of ["custom/_examples/filled-client/org", "custom/some-client/org"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "custom/_examples/filled-client/org/template-sandbox.json"), "{}");
  writeFileSync(join(root, "custom/some-client/org/example.json"), "{}");
  writeFileSync(join(root, "custom/some-client/org/some-org.json"), "{}");
  return root;
}

test("every spelling of a reference path is the same path: dot segments, a walk up and down, an absolute path, a link", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worked = ["custom/_examples/filled-client/org/template-sandbox.json", "custom/./_examples/filled-client/org/template-sandbox.json", "./custom/some-client/../_examples/filled-client/org/template-sandbox.json", "custom//_examples/filled-client", join(root, "custom/_examples/filled-client/org/template-sandbox.json")];
  for (const p of worked) assert.match(referencePathRefusal(p, root), /worked examples/, p);
  const template = ["custom/some-client/org/example.json", "custom/some-client/org/./example.json", "custom/some-client/org/../org/example.json"];
  for (const p of template) assert.match(referencePathRefusal(p, root), /annotated template/, p);
  for (const p of ["custom/some-client/org/some-org.json", "custom/some-client/org/example-sandbox.json", "custom/some-client", "docs/example.json", "list"]) assert.equal(referencePathRefusal(p, root), null, p);
  if (process.platform !== "win32") {
    symlinkSync(join(root, "custom/_examples/filled-client"), join(root, "custom/looks-real"));
    assert.match(referencePathRefusal("custom/looks-real/org/template-sandbox.json", root), /worked examples/, "a link into the examples");
  }
});

test("the entry guard judges resolved paths too, and an engagement named without custom/ in front", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(exampleRefusal(["custom/./_examples/filled-client/org/template-sandbox.json"], {}, root), /worked examples/);
  assert.match(exampleRefusal(["custom/some-client/org/./example.json"], {}, root), /annotated template/);
  // `org:add -- _examples/filled-client --alias x`: the engagement is given as a name under custom/.
  assert.match(exampleRefusal(["_examples/filled-client", "--alias", "x"], {}, root), /worked examples/);
  assert.match(exampleRefusal(["./_examples/filled-client/"], {}, root), /worked examples/);
  assert.equal(exampleRefusal(["some-client", "--alias", "x"], {}, root), null);
  assert.equal(exampleRefusal(["custom/some-client/org/some-org.json"], {}, root), null);
});

test("a client is one folder directly under custom/, judged on the resolved path", (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(engagementDirRefusal(join("custom", "some-client"), root, root), null);
  assert.equal(engagementDirRefusal(join("custom", ".", "some-client", "."), root, root), null);
  for (const bad of ["_examples/filled-client", "_examples", "some-client/org", "../custom/_examples", ".", "..", "some-client/../_examples"]) assert.ok(engagementDirRefusal(join("custom", bad), root, root), bad);
  for (const bad of ["_examples", "a/b", "..", ".", "", "_x", undefined, "a\\b"]) assert.ok(engagementNameRefusal(bad), String(bad));
  for (const ok of ["some-client", "client.2", "A1"]) assert.equal(engagementNameRefusal(ok), null, ok);
});

test("a link followed by `..` is judged as the file system reads it, and the path to READ is the path that was judged", { skip: process.platform === "win32" }, (t) => {
  const root = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "custom/_examples/filled-client/actions"), { recursive: true });
  // custom/some-client/link → the worked example's actions folder. Lexically, link/.. is custom/some-client;
  // on disk it is custom/_examples/filled-client.
  symlinkSync(join(root, "custom/_examples/filled-client/actions"), join(root, "custom/some-client/link"));
  const sneaky = "custom/some-client/link/../org/template-sandbox.json";
  const r = referencePath(sneaky, root);
  assert.equal(r.canonical, join(root, "custom/_examples/filled-client/org/template-sandbox.json"), "what the file system would open");
  assert.match(r.refusal, /worked examples/);
  assert.match(referencePathRefusal(sneaky, root), /worked examples/);
  assert.match(exampleRefusal([sneaky], {}, root), /worked examples/);
  // The other way round: a path that LOOKS like an example and is a client's file is judged by where it really is.
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "custom/some-client/org"), join(root, "elsewhere/orgs"));
  const plain = referencePath("elsewhere/orgs/some-org.json", root);
  assert.equal(plain.refusal, null);
  assert.equal(plain.canonical, join(root, "custom/some-client/org/some-org.json"));
  // A path that does not exist yet is still canonical as far as it exists, and `..` past a missing part is plain.
  assert.equal(referencePath("custom/some-client/org/new/../later.json", root).canonical, join(root, "custom/some-client/org/later.json"));
});
