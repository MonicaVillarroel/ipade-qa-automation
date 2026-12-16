import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runDirOf, safeJoin } from "./safe-path";

// `safeJoin`'s own traversal cases are proven over HTTP in server.test.ts; what is proven here is the
// second guard — the one that exists because `safeJoin` admits the root ITSELF.

test("runDirOf — every spelling of 'the root itself' is refused, not resolved to reports/", () => {
  const root = mkdtempSync(join(tmpdir(), "rlm-rundir-"));
  for (const bad of ["", ".", "./", "/", "a/../", "..", "../x", ".trash", "a/b", "%2e%2e", 42, null, undefined]) {
    assert.equal(runDirOf(root, bad), null, `expected ${JSON.stringify(bad)} to be refused`);
  }
});

test("runDirOf — a run id in the stamped shape, and a bulk child's _pNNN, resolve to their own directory", () => {
  const root = mkdtempSync(join(tmpdir(), "rlm-rundir-"));
  assert.equal(runDirOf(root, "20260728-110200-b7e2d4"), resolve(root, "20260728-110200-b7e2d4"));
  assert.equal(runDirOf(root, "20260728-110200-b7e2d4_p007"), resolve(root, "20260728-110200-b7e2d4_p007"));
});

test("runDirOf — a name longer than the shape allows is refused rather than truncated", () => {
  const root = mkdtempSync(join(tmpdir(), "rlm-rundir-"));
  assert.equal(runDirOf(root, "a".repeat(121)), resolve(root, "a".repeat(121)));
  assert.equal(runDirOf(root, "a".repeat(122)), null);
});

test("safeJoin and runDirOf agree on a valid name — the second guard adds a refusal, never a different path", () => {
  const root = mkdtempSync(join(tmpdir(), "rlm-rundir-"));
  assert.equal(runDirOf(root, "run-1"), safeJoin(root, "run-1"));
});
