import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestSourceMtime, staleSources } from "./server";

// The check that says "this server is running older code than what is on disk". It exists because a
// stale process produces a report that is internally CONSISTENT and describes code nobody has any
// more — measured 2026-07-30, when a scenario split in two and the running server kept the un-split
// one for three commits while every run looked healthy.
// `zone` is an ARBITRARY directory name, not a claim about the repo layout: `newestSourceMtime`
// takes its root as an argument and skips by a fixed list (node_modules, artifacts, reports,
// recovery, dist), so any name outside that list behaves identically. It read `packages` until the
// zones were renamed, which made it look like a binding that had to be updated in step — it never
// was. Named neutrally so the next rename can leave it alone.
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "rlm-stale-"));
  mkdirSync(join(root, "zone", "x", "src"), { recursive: true });
  writeFileSync(join(root, "zone", "x", "src", "a.ts"), "export const a = 1;");
  return root;
};

test("newestSourceMtime — finds a nested .ts and reports its mtime", () => {
  const root = fixture();
  const file = join(root, "zone", "x", "src", "a.ts");
  const when = new Date("2026-07-30T12:00:00Z");
  utimesSync(file, when, when);
  assert.equal(newestSourceMtime(root), when.getTime());
});

// The directories a run WRITES to change on every run. Counting them would make the warning fire
// always, and a warning that always fires is one nobody reads.
test("newestSourceMtime — skips what a run writes, so the check keeps meaning something", () => {
  const root = fixture();
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(join(root, "zone", "x", "src", "a.ts"), old, old);
  for (const noisy of ["artifacts", "reports", "recovery", "node_modules", "dist"]) {
    mkdirSync(join(root, noisy), { recursive: true });
    const f = join(root, noisy, "fresh.ts");
    writeFileSync(f, "export const fresh = 1;");
    const now = new Date("2026-07-30T12:00:00Z");
    utimesSync(f, now, now);
  }
  assert.equal(newestSourceMtime(root), old.getTime(), "only real sources count");
});

test("staleSources — true only when a source is newer than the process start", () => {
  const root = fixture();
  const file = join(root, "zone", "x", "src", "a.ts");
  const t = new Date("2026-07-30T12:00:00Z").getTime();
  utimesSync(file, new Date(t), new Date(t));
  assert.equal(staleSources([root], t + 1000), false, "edited before start → not stale");
  assert.equal(staleSources([root], t - 1000), true, "edited after start → stale");
});

// A root that is not there is not a staleness signal: the check is diagnostics and must never be the
// thing that breaks a run.
test("newestSourceMtime — a missing root is 0, never a throw", () => {
  assert.equal(newestSourceMtime(join(tmpdir(), "rlm-does-not-exist-", String(process.pid))), 0);
});
