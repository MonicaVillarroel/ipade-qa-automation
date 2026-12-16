import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type EngagementPaths } from "@rlm/contracts";
import { listReports, updateHistoryMeta } from "./history";
import { reportsRoot } from "./reports";
import { listTrash, restoreRuns, sweepExpiredTrash, trashRuns, TRASH_RETENTION_MS } from "./trash";

/** The org every fixture belongs to unless it says otherwise — reports record their org, as every writer does. */
const ORG = "demo";

function engagementWith(runs: Record<string, unknown>): { paths: EngagementPaths; reportsDir: string } {
  const root = mkdtempSync(join(tmpdir(), "rlm-trash-"));
  const paths = engagementPaths(root);
  const reportsDir = reportsRoot(paths);
  for (const [runId, report] of Object.entries(runs)) {
    mkdirSync(join(reportsDir, runId), { recursive: true });
    const r = report as Record<string, unknown>;
    writeFileSync(join(reportsDir, runId, "report.json"), JSON.stringify("org" in r ? r : { org: ORG, ...r }));
  }
  return { paths, reportsDir };
}

const SWEEP = "20260103-000000-cccccc";
const CHILD = `${SWEEP}_p001`;

test("trashRuns — moves the directory with its files, stamps deletedAt, and History no longer lists it", () => {
  const { paths, reportsDir } = engagementWith({ "run-1": { method: "API" } });
  writeFileSync(join(reportsDir, "run-1", "report.html"), "<html>");
  const out = trashRuns(paths, ["run-1"], ORG);
  assert.deepEqual(out, { deleted: ["run-1"], refused: [] });
  assert.ok(!existsSync(join(reportsDir, "run-1")));
  assert.ok(existsSync(paths.trashFile("run-1", "trash-meta.json")));
  assert.ok(existsSync(join(paths.trashDir("run-1"), "report.html")), "every file travels with the run");
  assert.deepEqual(listReports(reportsDir), []);
});

test("trashRuns — a locked run, a missing run and a runId that is not a NAME are each refused by reason", () => {
  const { paths, reportsDir } = engagementWith({ "run-1": { method: "API" } });
  updateHistoryMeta(reportsDir, "run-1", { locked: true }, ORG);
  const out = trashRuns(paths, ["run-1", "run-9", "", "..", ".trash", "a/../"], ORG);
  assert.deepEqual(out.deleted, []);
  assert.deepEqual(
    out.refused.map((r) => [r.runId, r.reason]),
    [
      ["run-1", "locked — unlock it before deleting"],
      ["run-9", "already gone"],
      ["", "not a valid report directory name"],
      ["..", "not a valid report directory name"],
      [".trash", "not a valid report directory name"],
      ["a/../", "not a valid report directory name"],
    ],
  );
  assert.ok(existsSync(join(reportsDir, "run-1", "report.json")), "reports/ survives whole");
});

test("trashRuns — a sweep takes its children along, and a locked CHILD refuses the whole sweep before anything moves", () => {
  const { paths, reportsDir } = engagementWith({
    [SWEEP]: { kind: "bulk-sweep", outcomes: [{ runId: CHILD }] },
    [CHILD]: { method: "API" },
  });
  updateHistoryMeta(reportsDir, CHILD, { locked: true }, ORG);
  const refused = trashRuns(paths, [SWEEP], ORG);
  assert.equal(refused.deleted.length, 0);
  assert.match(refused.refused[0]!.reason, new RegExp(`${CHILD} is locked`));
  assert.ok(existsSync(join(reportsDir, SWEEP)) && existsSync(join(reportsDir, CHILD)));

  updateHistoryMeta(reportsDir, CHILD, { locked: false }, ORG);
  assert.deepEqual(trashRuns(paths, [SWEEP], ORG).deleted, [SWEEP]);
  assert.ok(!existsSync(join(reportsDir, CHILD)), "the child moved with its parent");
  assert.ok(existsSync(paths.trashFile(CHILD, "trash-meta.json")));
});

test("listTrash — a sweep's children are folded into its ONE row; newest first; limit cuts after the sort", () => {
  const { paths } = engagementWith({
    [SWEEP]: { kind: "bulk-sweep", method: "API", outcomes: [{ runId: CHILD }] },
    [CHILD]: { method: "API" },
    "20260101-000000-aaaaaa": { verdict: "PASS" },
  });
  trashRuns(paths, [SWEEP, "20260101-000000-aaaaaa"], ORG);
  const entries = listTrash(paths);
  assert.deepEqual(entries.map((e) => [e["runId"], e["kind"], e["daysRemaining"]]), [
    [SWEEP, "bulk", 30],
    ["20260101-000000-aaaaaa", "regression", 30],
  ]);
  assert.equal(entries[0]!["products"], 1);
  assert.equal(listTrash(paths, 1).length, 1);
  assert.deepEqual(listTrash(engagementPaths(mkdtempSync(join(tmpdir(), "rlm-empty-")))), []);
});

test("restoreRuns — brings a run and its children back, drops the sidecar, and refuses what it cannot do by reason", () => {
  const { paths, reportsDir } = engagementWith({
    [SWEEP]: { kind: "bulk-sweep", outcomes: [{ runId: CHILD }] },
    [CHILD]: { method: "API" },
    "run-1": { method: "API" },
  });
  trashRuns(paths, [SWEEP, "run-1"], ORG);
  // A report reappears at run-1 while it sits in the bin — restoring over it would clobber it.
  mkdirSync(join(reportsDir, "run-1"));
  const out = restoreRuns(paths, [SWEEP, "run-1", "never-trashed", "../x"], ORG);
  assert.deepEqual(out.restored, [SWEEP]);
  assert.deepEqual(
    out.refused.map((r) => [r.runId, r.reason]),
    [
      ["run-1", "a report with this runId already exists — cannot restore over it"],
      ["never-trashed", "not in the recycle bin"],
      ["../x", "not a valid report directory name"],
    ],
  );
  assert.ok(existsSync(join(reportsDir, SWEEP, "report.json")));
  assert.ok(existsSync(join(reportsDir, CHILD, "report.json")), "the child came back with its parent");
  assert.ok(!existsSync(join(reportsDir, SWEEP, "trash-meta.json")), "the sidecar does not follow it out");
  assert.ok(!existsSync(join(reportsDir, CHILD, "trash-meta.json")));
  assert.equal(listReports(reportsDir).some((r) => r["runId"] === SWEEP), true);
});

test("sweepExpiredTrash — purges at 30 days, never before, and leaves an entry with no deletedAt alone", () => {
  const { paths } = engagementWith({});
  const plant = (runId: string, deletedAt: string | null) => {
    mkdirSync(paths.trashDir(runId), { recursive: true });
    writeFileSync(join(paths.trashDir(runId), "report.json"), JSON.stringify({ org: ORG, method: "API" }));
    if (deletedAt) writeFileSync(paths.trashFile(runId, "trash-meta.json"), JSON.stringify({ deletedAt }));
  };
  plant("old", new Date(Date.now() - TRASH_RETENTION_MS - 1000).toISOString());
  plant("young", new Date(Date.now() - TRASH_RETENTION_MS + 60_000).toISOString());
  plant("unknown-age", null);
  sweepExpiredTrash(paths, ORG);
  assert.ok(!existsSync(paths.trashDir("old")));
  assert.ok(existsSync(paths.trashDir("young")));
  assert.ok(existsSync(paths.trashDir("unknown-age")), "no deletedAt means no guess about age");
});

// ══════════════════════════════════════════════════════════
// ── Two orgs, one reports/ and one bin — every operation acts for ONE of them ──
// ══════════════════════════════════════════════════════════

const A = "org-a";
const B = "org-b";

test("trashRuns / restoreRuns — another org's run, and a run of no provable org, are refused by name and stay byte-for-byte", () => {
  const { paths, reportsDir } = engagementWith({
    "run-a": { org: A, method: "API", productCode: "SAME-1" },
    "run-b": { org: B, method: "API", productCode: "SAME-1" },
    "run-legacy": { org: undefined, method: "API" },
  });
  const before = readFileSync(join(reportsDir, "run-b", "report.json"), "utf-8");
  const out = trashRuns(paths, ["run-b", "run-legacy", "run-a"], A);
  assert.deepEqual(out.deleted, ["run-a"]);
  assert.match(out.refused.find((r) => r.runId === "run-b")!.reason, /belongs to org "org-b", not "org-a"/);
  assert.match(out.refused.find((r) => r.runId === "run-legacy")!.reason, /org was not recorded.*read-only/);
  assert.equal(readFileSync(join(reportsDir, "run-b", "report.json"), "utf-8"), before);
  // B's own run, trashed by B, cannot be restored from A.
  assert.deepEqual(trashRuns(paths, ["run-b"], B).deleted, ["run-b"]);
  const back = restoreRuns(paths, ["run-b"], A);
  assert.deepEqual(back.restored, []);
  assert.match(back.refused[0]!.reason, /belongs to org "org-b"/);
  assert.ok(existsSync(paths.trashDir("run-b")), "still in the bin, untouched");
});

test("trashRuns — a sweep whose outcomes name ANOTHER org's run is refused before the first rename", () => {
  const { paths, reportsDir } = engagementWith({
    [SWEEP]: { org: A, kind: "bulk-sweep", outcomes: [{ runId: CHILD }, { runId: "run-b" }] },
    [CHILD]: { org: A, method: "API" },
    "run-b": { org: B, method: "API" },
  });
  const out = trashRuns(paths, [SWEEP], A);
  assert.deepEqual(out.deleted, []);
  assert.match(out.refused[0]!.reason, /run-b is not this org's — nothing was moved/);
  for (const id of [SWEEP, CHILD, "run-b"]) assert.ok(existsSync(join(reportsDir, id, "report.json")), `${id} did not move`);
});

test("sweepExpiredTrash — the purge from org A never removes org B's expired entries, nor one of no provable org", () => {
  const { paths } = engagementWith({});
  const plant = (runId: string, org: string | null) => {
    mkdirSync(paths.trashDir(runId), { recursive: true });
    writeFileSync(join(paths.trashDir(runId), "report.json"), JSON.stringify(org ? { org, method: "API" } : { method: "API" }));
    writeFileSync(paths.trashFile(runId, "trash-meta.json"), JSON.stringify({ deletedAt: new Date(Date.now() - TRASH_RETENTION_MS - 1000).toISOString() }));
  };
  plant("old-a", A);
  plant("old-b", B);
  plant("old-legacy", null);
  sweepExpiredTrash(paths, A);
  assert.ok(!existsSync(paths.trashDir("old-a")), "A's own expired entry goes");
  assert.ok(existsSync(paths.trashDir("old-b")), "B's stays for B's purge");
  assert.ok(existsSync(paths.trashDir("old-legacy")), "an entry nobody can prove is theirs is never purged");
});

test("listTrash — another org's entries are dropped BEFORE the limit; one of no provable org is listed with org null", () => {
  const { paths } = engagementWith({
    "20261019-090000-aaaaaa": { org: A, method: "API" },
    "20261019-100000-bbbbbb": { org: B, method: "API" },
    "20261019-110000-cccccc": { org: B, method: "API" },
  });
  trashRuns(paths, ["20261019-090000-aaaaaa"], A);
  trashRuns(paths, ["20261019-100000-bbbbbb", "20261019-110000-cccccc"], B);
  const rows = listTrash(paths, 1, { org: A });
  assert.deepEqual(rows.map((r) => [r["runId"], r["org"]]), [["20261019-090000-aaaaaa", A]], "B's two newer entries did not eat A's limit");
});

test("restoreRuns — a parent of org A whose child in the bin has NO provable org is refused whole; nothing moves", () => {
  const { paths, reportsDir } = engagementWith({});
  const parent = "20261019-120000-sweepa";
  const child = `${parent}_p001`;
  // Planted straight into the bin, as a run trashed before reports recorded their org would sit there.
  mkdirSync(paths.trashDir(parent), { recursive: true });
  writeFileSync(join(paths.trashDir(parent), "report.json"), JSON.stringify({ org: A, kind: "bulk-sweep", outcomes: [{ runId: child }] }));
  writeFileSync(paths.trashFile(parent, "trash-meta.json"), JSON.stringify({ deletedAt: "2026-10-19T10:00:00.000Z" }));
  mkdirSync(paths.trashDir(child), { recursive: true });
  writeFileSync(join(paths.trashDir(child), "report.json"), JSON.stringify({ method: "API" }));
  writeFileSync(paths.trashFile(child, "trash-meta.json"), JSON.stringify({ deletedAt: "2026-10-19T10:00:00.000Z" }));
  const snapshot = () => [parent, child].map((id) => [readFileSync(join(paths.trashDir(id), "report.json"), "utf-8"), readFileSync(paths.trashFile(id, "trash-meta.json"), "utf-8")]);
  const before = snapshot();

  const out = restoreRuns(paths, [parent], A);
  assert.deepEqual(out.restored, []);
  assert.match(out.refused[0]!.reason, new RegExp(`${child}.*org was not recorded.*nothing was restored`));
  assert.deepEqual(snapshot(), before, "both directories and both sidecars are exactly as they were");
  assert.equal(existsSync(join(reportsDir, parent)), false);
  assert.equal(existsSync(join(reportsDir, child)), false);
});

test("restoreRuns — a child the parent names but the bin does not hold is reported as MISSING, not as unknown, and the parent comes back", () => {
  const { paths, reportsDir } = engagementWith({});
  const parent = "20261019-130000-sweepa";
  mkdirSync(paths.trashDir(parent), { recursive: true });
  writeFileSync(join(paths.trashDir(parent), "report.json"), JSON.stringify({ org: A, kind: "bulk-sweep", outcomes: [{ runId: `${parent}_p001` }] }));
  writeFileSync(paths.trashFile(parent, "trash-meta.json"), JSON.stringify({ deletedAt: "2026-10-19T10:00:00.000Z" }));
  const out = restoreRuns(paths, [parent], A);
  assert.deepEqual(out.restored, [parent]);
  assert.deepEqual(out.missing, [{ runId: parent, children: [`${parent}_p001`] }]);
  assert.ok(existsSync(join(reportsDir, parent, "report.json")));
});
