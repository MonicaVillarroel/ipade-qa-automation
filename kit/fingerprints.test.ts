// The compatibility guard (docs/REDESIGN.md §11.5, step B1.1, 2026-12-04). It fails the moment a change of the tool
// would turn a proven test into "changed since proven", or would move what an existing test stands on.
//
// Three parts:
//   1. For every test and example whose proof records them: `manifestShaOf(manifest) === proven.manifestSha` and
//      `scriptShaOfDir(dir) === proven.scriptSha`. The proofs on disk are the fixtures, read through `findTests`,
//      so this file names no client path.
//   2. Fixed vectors of `resultSigOf` for every criterion shape in use: the same rows give the same signature
//      (version 1), so a proof's result signature keeps its meaning.
//   3. The whole dependency map of every test (`depsOf(...).code`: each file and its hash, on every org the test
//      runs on), recorded once and compared at every run of `npm test`. The record names client files and test
//      ids, so it is kept on the client's side (`<engagement>/kit-deps.json`), not in `kit/`.
//
// Part 3 is the guard of phase B1 (new files only, no test's code moves). A change that is MEANT to move what tests
// stand on (a new version of an action, the B2 wave of kit changes) records the map again, in the same commit:
//
//   QA_KIT_RECORD_DEPS=1 node --import tsx --test kit/fingerprints.test.ts
//
// and the moved tests are then confirmed (`npm run test:affected` names them). A test added after the record is
// listed as new and not compared; a test of the record that is gone fails, since a test does not vanish unseen.
//
// The map is computed from this checkout's own engagement folder, also in a git worktree (where a run reads the
// main checkout's configuration): a test of the code judges the code of its own commit.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resultSigOf, type ResultRow } from "./confirm";
import { DEP_ROOTS, DepGraph, depsOf, type DepRoots } from "./deps";
import { ENGAGEMENT_PATH, findTests, manifestShaOf, REPO_ROOT, scriptShaOfDir, type FoundTest } from "./manifest";

/** Where the recorded dependency map is kept: the engagement's folder of this checkout. */
const RECORD = join(REPO_ROOT, ENGAGEMENT_PATH, "kit-deps.json");
const RECORDING = process.env["QA_KIT_RECORD_DEPS"] === "1";

interface DepsRecord {
  $doc: string;
  /** The commit the map was recorded at (the working tree may have held more). */
  recordedAt: string;
  /** Test id → org → file label → content hash. */
  tests: Record<string, Record<string, Record<string, string>>>;
}

/** The roots of this checkout: its own engagement folder, under the same label a run uses. */
const ROOTS: DepRoots = { ...DEP_ROOTS, engagement: join(REPO_ROOT, ENGAGEMENT_PATH) };

/** Every org a test runs on: its manifest's, and the one its proof was made on. The same list `test:affected` reads. */
const orgsOf = (t: FoundTest): string[] => [...new Set([...t.manifest.orgs, ...(t.manifest.proven?.org ? [t.manifest.proven.org] : [])])];

function currentMap(): DepsRecord["tests"] {
  const g = new DepGraph(ROOTS);
  const out: DepsRecord["tests"] = {};
  for (const t of findTests()) {
    const byOrg: Record<string, Record<string, string>> = {};
    for (const org of orgsOf(t)) {
      const code = depsOf(t, org, g).code;
      byOrg[org] = Object.fromEntries([...code.keys()].sort().map((k) => [k, code.get(k)!]));
    }
    out[t.manifest.id] = byOrg;
  }
  return out;
}

const head = (): string => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
};

// ── 1. the proofs on disk still describe the tests ──

test("guard — every proof's manifest and script hashes still match the test (no proven test reads 'changed since proven')", (t) => {
  const tests = findTests().filter((x) => x.manifest.status === "proven" && x.manifest.proven);
  // A repository before its first proof has nothing to compare: skipped and said, never passed.
  if (!tests.length) return void t.skip("no proven test in this repository yet: nothing to compare");
  // A change of the tool moves a hash for EVERY test (the function changed). A test whose own script or manifest
  // was edited and waits for its new proof differs alone: that is the ordinary "changed since proven" state of
  // work in hand, named here and not failed, or one session's edit would fail everyone's `npm test`.
  const manifestOff: string[] = [];
  const scriptOff: string[] = [];
  let withManifestSha = 0;
  for (const x of tests) {
    const p = x.manifest.proven!;
    if (p.manifestSha) {
      withManifestSha += 1;
      if (manifestShaOf(x.manifest) !== p.manifestSha) manifestOff.push(x.manifest.id);
    }
    if (scriptShaOfDir(x.dir) !== p.scriptSha) scriptOff.push(x.manifest.id);
  }
  const edited = [...new Set([...manifestOff, ...scriptOff])];
  if (edited.length) t.diagnostic(`changed since proven (edited, waiting for a proof): ${edited.join(", ")}`);
  assert.ok(
    tests.length < 2 || scriptOff.length < tests.length,
    `scriptShaOfDir differs from the proof for every proven test: the function changed, not the tests (${scriptOff.join(", ")})`,
  );
  assert.ok(
    withManifestSha < 2 || manifestOff.length < withManifestSha,
    `manifestShaOf differs from the proof for every proven test: the function changed, not the tests (${manifestOff.join(", ")})`,
  );
});

// ── 2. the result signature keeps its meaning ──

/** One vector per row shape in use: plain, under a criterion, not run, INFO and FAIL, names that carry run data. */
const VECTORS: { name: string; rows: ResultRow[]; acs: Record<string, string>; verdict: string }[] = [
  { name: "no rows", rows: [], acs: {}, verdict: "INFO" },
  {
    name: "plain rows, no criterion",
    rows: [
      { group: "Price books", field: "the USD book is active", status: "PASS" },
      { group: "Price books", field: "the CAD book is active", status: "PASS" },
    ],
    acs: {},
    verdict: "PASS",
  },
  {
    name: "rows under criteria, one not run, one FAIL",
    rows: [
      { group: "Quote", field: "the quote has a number", ac: "AC1", status: "PASS" },
      { group: "Quote", field: "the line has its price", ac: "AC2", status: "FAIL" },
      { group: "Could not be checked", field: "the approval mail", ac: "AC3", missing: true, status: "INFO" },
    ],
    acs: { AC1: "PASS", AC2: "FAIL", AC3: "INFO" },
    verdict: "FAIL",
  },
  {
    name: "names with run ids, record Ids, amounts, dates and quoted values (masked)",
    rows: [
      { group: 'Quote "Q-00012345" of run 20261204-043010-7d8d3b', field: "line 0QL8Y00000AbCdE unit price 1,234.50 on 2026-12-04T10:00:00Z", ac: "AC1", status: "PASS" },
      { group: "Customer Test_ab12cd_ account", field: "quote number 000123456", ac: "AC1", status: "PASS" },
    ],
    acs: { AC1: "PASS" },
    verdict: "PASS",
  },
  {
    name: "an INFO row beside a PASS under one criterion",
    rows: [
      { group: "Promotions", field: "the promotion is listed", ac: "AC4", status: "PASS" },
      { group: "Promotions", field: "the CAD price is missing (known)", ac: "AC4", status: "INFO" },
    ],
    acs: { AC4: "PASS" },
    verdict: "PASS",
  },
];
// Recorded on 2026-12-04 from `resultSigOf` at the commit B1 started from.
const PINNED: Record<string, string> = {
  "no rows": "v1:689496b8e3e2e036",
  "plain rows, no criterion": "v1:b741388c0591d847",
  "rows under criteria, one not run, one FAIL": "v1:3bccaaf7b77f3d29",
  "names with run ids, record Ids, amounts, dates and quoted values (masked)": "v1:6d0f3eb7bb1419b9",
  "an INFO row beside a PASS under one criterion": "v1:5aeaf912cb211fc8",
};

test("guard — resultSigOf gives the pinned value for every row shape in use (version 1)", () => {
  const got = Object.fromEntries(VECTORS.map((v) => [v.name, resultSigOf(v.rows, v.acs, v.verdict)]));
  assert.deepEqual(got, PINNED, "resultSigOf changed: every proof's result signature would stop matching its replays");
  // Order of rows and of criteria does not count.
  const v = VECTORS[2]!;
  assert.equal(resultSigOf([...v.rows].reverse(), Object.fromEntries(Object.entries(v.acs).reverse()), v.verdict), PINNED[v.name]);
  // What varies between runs is masked: another run id, record Id, amount, date and quoted value give the same value.
  const m = VECTORS[3]!;
  const other: ResultRow[] = [
    { group: 'Quote "Q-00099999" of run 20261205-101112-abcdef', field: "line 0QL8Y00000ZyXwV unit price 9,999.99 on 2026-12-05T11:12:13Z", ac: "AC1", status: "PASS" },
    { group: "Customer Test_ef34ab_ account", field: "quote number 000987654", ac: "AC1", status: "PASS" },
  ];
  assert.equal(resultSigOf(other, m.acs, m.verdict), PINNED[m.name]);
});

// ── 3. no test's dependency map moves ──

/** The guard watches the tool's own files. An action or a test's own file is the work of the session that tests
 *  with it: `npm run test:affected` names what such a change touches, and it must not fail everyone's `npm test`. */
const isTool = (f: string): boolean => /^(kit|base|scripts)\//.test(f);

test("guard — the dependency map of every existing test is the one recorded (no file added, gone or changed)", (t) => {
  const now = currentMap();
  if (RECORDING) {
    const rec: DepsRecord = {
      $doc: "What every test stood on when recorded (kit/fingerprints.test.ts, docs/REDESIGN.md §11.5): test id → org → file → content hash. Compared by npm test; recorded again only by a change that is meant to move what tests stand on: QA_KIT_RECORD_DEPS=1 node --import tsx --test kit/fingerprints.test.ts",
      recordedAt: head(),
      tests: now,
    };
    writeFileSync(RECORD, JSON.stringify(rec, null, 2) + "\n");
    t.diagnostic(`recorded the dependency map of ${Object.keys(now).length} test(s) in ${ENGAGEMENT_PATH}/kit-deps.json`);
    return;
  }
  assert.ok(existsSync(RECORD), `no recorded dependency map at ${ENGAGEMENT_PATH}/kit-deps.json: record it with QA_KIT_RECORD_DEPS=1 node --import tsx --test kit/fingerprints.test.ts`);
  const rec = JSON.parse(readFileSync(RECORD, "utf8")) as DepsRecord;
  const moved: string[] = [];
  for (const [id, orgs] of Object.entries(rec.tests)) {
    const cur = now[id];
    if (!cur) {
      moved.push(`${id}: the test is gone`);
      continue;
    }
    for (const [org, files] of Object.entries(orgs)) {
      const c = cur[org];
      if (!c) {
        moved.push(`${id} on ${org}: no longer runs on this org`);
        continue;
      }
      for (const [f, h] of Object.entries(files)) {
        if (!isTool(f)) continue;
        if (!(f in c)) moved.push(`${id} on ${org}: ${f} is no longer imported`);
        else if (c[f] !== h) moved.push(`${id} on ${org}: ${f} changed`);
      }
      for (const f of Object.keys(c)) if (isTool(f) && !(f in files)) moved.push(`${id} on ${org}: ${f} is newly imported`);
    }
  }
  const added = Object.keys(now).filter((id) => !(id in rec.tests));
  if (added.length) t.diagnostic(`tests newer than the record, not compared: ${added.join(", ")}`);
  assert.deepEqual(
    moved,
    [],
    `what existing tests stand on moved since the record (${rec.recordedAt.slice(0, 12)}):\n${moved.join("\n")}\n` +
      `If this change is meant to move it (a new version of an action, the kit's B2 wave), record the map again in the same commit ` +
      `(QA_KIT_RECORD_DEPS=1 node --import tsx --test kit/fingerprints.test.ts) and confirm the tests npm run test:affected names.`,
  );
});
