// What `npm run test:new` writes (kit/scaffold.ts): a valid manifest for every kind, with the door the kind starts on.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KINDS, readManifest } from "./manifest";
import { scaffoldDoor, scaffoldFiles } from "./scaffold";

test("scaffold — a story or a scenario starts on the screen door, the other kinds read-only; every manifest is valid", () => {
  assert.deepEqual(Object.fromEntries(KINDS.map((k) => [k, scaffoldDoor(k)])), { org: "read", catalog: "read", pricing: "read", scenario: "ui", story: "ui" });
  for (const kind of KINDS) {
    const dir = mkdtempSync(join(tmpdir(), "scaffold-"));
    try {
      const f = scaffoldFiles(kind, "T-new", "A new test", "qa");
      writeFileSync(join(dir, "test.json"), JSON.stringify(f.manifest, null, 2) + "\n");
      // The validator a run reads the manifest through: an invalid scaffold would refuse its first run.
      const m = readManifest(dir);
      assert.equal(m.door, scaffoldDoor(kind));
      assert.deepEqual(m.writes, []);
      assert.equal(m.status, "draft");
      assert.deepEqual(m.orgs, ["qa"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("scaffold — the script is the same for both doors and uses nothing a door refuses: a query and a check", () => {
  const ui = scaffoldFiles("story", "T-ui", "On screen", "qa").script.replace("On screen", "");
  const read = scaffoldFiles("org", "T-read", "Read-only", "qa").script.replace("Read-only", "");
  assert.equal(ui, read);
  assert.match(ui, /import \{ test \} from "@kit";/);
  assert.match(ui, /run\.snap\(/);
  assert.match(ui, /run\.check\(/);
  // No write and no page in it: `run.write()` refuses a read test, and a read test opens no browser.
  assert.doesNotMatch(ui, /run\.(write|created|page|browser)\b/);
});

test("scaffold — a story's notes ask the six questions of the scenario list and hold the review and versions tables; an org check keeps the short notes", () => {
  const story = scaffoldFiles("story", "X-1", "A story", "some-org").notes;
  for (const q of ["Straight path", "Refusal", "Edges", "Failure on the way", "Control", "Regression"]) assert.match(story, new RegExp(`\\| ${q} \\|`), q);
  assert.match(story, /## Cases from review/);
  assert.match(story, /## Versions/);
  assert.equal(scaffoldFiles("scenario", "s", "A scenario", "some-org").notes.includes("| Control |"), true);
  const org = scaffoldFiles("org", "o", "An org check", "some-org").notes;
  assert.equal(org.includes("## Scenarios"), false);
});
