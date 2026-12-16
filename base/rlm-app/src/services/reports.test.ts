import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import { readSidecar, reportKindOf, reportRequestFor, reportsRoot, sweepChildrenIn, sweepChildrenOf } from "./reports";

test("reportRequestFor — a FILE inside ONE run's directory, and that run; nothing else: a directory, a missing file, a traversal", () => {
  const root = mkdtempSync(join(tmpdir(), "rlm-reports-"));
  const reportsDir = join(root, "reports");
  mkdirSync(join(reportsDir, "run-1"), { recursive: true });
  writeFileSync(join(reportsDir, "run-1", "report.html"), "<html>");
  writeFileSync(join(root, "secret.txt"), "must never be served");

  assert.deepEqual(reportRequestFor(reportsDir, "run-1/report.html"), { runId: "run-1", file: resolve(reportsDir, "run-1", "report.html") });
  assert.deepEqual(reportRequestFor(reportsDir, "run-1/report.html?x=1"), { runId: "run-1", file: resolve(reportsDir, "run-1", "report.html") }, "a query string is not part of the path");
  assert.equal(reportRequestFor(reportsDir, "run-1"), null, "a directory is not a report file");
  assert.equal(reportRequestFor(reportsDir, "run-1/missing.html"), null);
  assert.equal(reportRequestFor(reportsDir, ""), null, "the root itself is a directory");
  for (const hostile of ["../secret.txt", "..%2Fsecret.txt", "run-1/../../secret.txt", "/../secret.txt", "run-1%2F..%2F..%2Fsecret.txt", "%E0%A4%A", "run-1%5Creport.html"]) {
    assert.equal(reportRequestFor(reportsDir, hostile), null, `expected ${hostile} to be refused`);
  }
  // Decoded ONCE: a double-encoded separator is a literal "%2F" in a file name, and finds nothing.
  assert.equal(reportRequestFor(reportsDir, "run-1%252Freport.html"), null);
});

test("reportsRoot — reports/ under the engagement root, the one composition of a path the contract does not name", () => {
  const paths = engagementPaths("/tmp/x");
  assert.equal(reportsRoot(paths), join("/tmp/x", "reports"));
});

// A run's result is no longer read here at all (the run-result store reads it, and tells absent from
// corrupt). What stays is the DASHBOARD's own sidecar, for which absent and unreadable both mean "none".
test("readSidecar — a missing or half-written sidecar is null, never a throw", () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-reports-"));
  writeFileSync(join(dir, "bad.json"), "{ not json");
  writeFileSync(join(dir, "good.json"), JSON.stringify({ starred: true }));
  assert.equal(readSidecar(join(dir, "missing.json")), null);
  assert.equal(readSidecar(join(dir, "bad.json")), null);
  assert.deepEqual(readSidecar(join(dir, "good.json")), { starred: true });
});

test("sweepChildrenIn — the sweep's OWN outcomes, strings only; anything that is not a sweep has none", () => {
  assert.deepEqual(sweepChildrenIn(null), []);
  assert.deepEqual(sweepChildrenIn({ method: "API" }), []);
  assert.deepEqual(sweepChildrenIn({ kind: "bulk-sweep" }), []);
  assert.deepEqual(sweepChildrenIn({ kind: "bulk-sweep", outcomes: [{ runId: "a" }, {}, null, { runId: 7 }, { runId: "b" }] }), ["a", "b"]);
  const dir = mkdtempSync(join(tmpdir(), "rlm-reports-"));
  writeFileSync(join(dir, "report.json"), JSON.stringify({ kind: "bulk-sweep", outcomes: [{ runId: "c" }] }));
  assert.deepEqual(sweepChildrenOf(dir), ["c"]);
  assert.deepEqual(sweepChildrenOf(join(dir, "nope")), []);
});

test("reportKindOf — bulk is tested BEFORE method, because a sweep's report records a method too", () => {
  assert.equal(reportKindOf({ kind: "bulk-sweep", method: "API", verdict: "PASS" }), "bulk");
  assert.equal(reportKindOf({ method: "UI", verdict: "PASS" }), "flow");
  assert.equal(reportKindOf({ verdict: "PASS" }), "regression");
  assert.equal(reportKindOf({}), "unknown");
});
