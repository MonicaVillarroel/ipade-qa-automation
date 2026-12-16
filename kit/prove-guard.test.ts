// The proof's guard for a test edited while it is being proven (kit/prove-guard.ts), without an org.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { manifestShaOf, scriptShaOfDir, type TestManifest } from "./manifest";
import { ownMoved, ownPrintOf } from "./prove-guard";

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const tmp = (name: string): string => {
  const d = mkdtempSync(join(tmpdir(), `prove-guard-${name}-`));
  made.push(d);
  return d;
};

const ACCEPTANCE = [
  { id: "AC1", text: "A quote of a new customer takes the price book of its currency" },
  { id: "AC2", text: "The quote's page shows what the org holds" },
];

test("ownMoved — a manifest edited after the proof began is seen: what a run does, not its words; the script too", () => {
  const dir = tmp("own");
  const m: TestManifest = { id: "T-own", kind: "story", title: "t", source: "s", orgs: ["qa"], door: "ui", writes: [], covers: ["x"], acceptance: ACCEPTANCE, status: "draft" };
  const write = (over: Partial<TestManifest> = {}): void => writeFileSync(join(dir, "test.json"), JSON.stringify({ ...m, ...over }, null, 2));
  write();
  writeFileSync(join(dir, "run.ts"), "// v1\n");
  writeFileSync(join(dir, "NOTES.md"), "# notes\n");
  const before = ownPrintOf(dir);
  assert.deepEqual(before, { script: scriptShaOfDir(dir), manifest: manifestShaOf(m) });
  assert.equal(ownMoved(before, dir), null);
  // Words about the test, its status and its notes do not count.
  write({ title: "another title", covers: ["y"], status: "proven", proven: { runs: ["a", "b"], scriptSha: before.script } });
  writeFileSync(join(dir, "NOTES.md"), "# notes, longer\n");
  assert.equal(ownMoved(before, dir), null);
  // A criterion's text edited while a replay runs.
  write({ acceptance: [{ id: "AC1", text: "reworded between the replays" }, ACCEPTANCE[1]!] });
  assert.equal(ownMoved(before, dir), "what its test.json makes a run do changed");
  write({ writes: ["Order"] });
  assert.equal(ownMoved(before, dir), "what its test.json makes a run do changed");
  writeFileSync(join(dir, "run.ts"), "// v2\n");
  assert.equal(ownMoved(before, dir), "its script or a file beside it and what its test.json makes a run do changed");
  write();
  assert.equal(ownMoved(before, dir), "its script or a file beside it changed");
  // A file caught in the middle of being written is a change, never a pass.
  writeFileSync(join(dir, "test.json"), "{ torn");
  assert.match(ownMoved(before, dir) ?? "", /^its test\.json or script cannot be read/);
});
