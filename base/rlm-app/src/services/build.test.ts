import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildStaleness, projectId, staleRunWarning, STARTUP_SHA } from "./build";

// `newestSourceMtime` / `staleSources` are proven in ../staleness.test.ts against a temp tree. What is
// proven here is the composition every door reads: the two signals, and the one warning built from them.

test("staleRunWarning — nothing to say when neither signal fired", () => {
  assert.equal(staleRunWarning({ treeSha: "abc", movedOn: false, edited: false }), null);
});

test("staleRunWarning — names the build it started on and the one the tree is on now", () => {
  const warning = staleRunWarning({ treeSha: "1234567890", movedOn: Boolean(STARTUP_SHA), edited: true });
  assert.ok(warning, "a warning is expected when a signal fired");
  assert.match(warning, /source files have been edited since it started/);
  if (STARTUP_SHA) assert.match(warning, new RegExp(`started on build ${STARTUP_SHA.slice(0, 7)}, tree is now 1234567`));
  assert.match(warning, /Restart the server/);
});

test("buildStaleness — an empty root list can only report a commit move, never an edit", () => {
  const s = buildStaleness([]);
  assert.equal(s.edited, false);
  assert.equal(typeof s.movedOn, "boolean");
});

test("projectId — a 64-hex digest, stable across calls, never a path", () => {
  const a = projectId();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(projectId(), a);
});
