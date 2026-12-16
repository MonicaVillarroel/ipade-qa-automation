// ══════════════════════════════════════════════════════════════════════
// ── Contract: a run's result and a baseline are touched through their STORE ──
// ══════════════════════════════════════════════════════════════════════
//
// The format of a run's result (`reports/{runId}/`) used to be known by six places, each with its own
// reading of it: the flow writer, the sweep writer and child reader, freeze, the priced comparison, the
// compare CLI, and the dashboard — with `null` standing for both "no such run" and "the file is torn", and
// nothing able to tell a half-written result from a finished one. The run-result store
// (`rlm-run/src/run-result-store.ts`) and the baseline store (`rlm-run/src/baseline-store.ts`) are now the
// ONE writer and the ONE reader of each, built on `rlm-infra/artifacts` (atomic write, typed read, manifest).
//
// This test keeps a seventh reader from appearing. It scans the source for the two forms a caller uses to
// reach those files without the store, and every hit must be in an allowlist that names its reason:
//
//   a quoted "report.json" / "report.html" / "published.json"   a result file named at a call site
//   .baselineFile( .baselinesDir( .baselineArchiveFile( .baselineArchiveDir(
//                                                               a baseline path built at a call site
//
// Same discipline as `identity-source.contract.test.mjs`: both directions (a hit outside the allowlist
// fails, and a stale allowlist entry fails), and each form PROVEN against a planted sample, so a regex that
// quietly stopped matching cannot pass. Comment lines are not code and are skipped — the prose in this
// codebase names these files constantly, and a guard that fired on prose would be switched off.
//
// ── What it is, honestly ──
//
// A tripwire, not a proof. It catches the form these calls are WRITTEN in: a file name assembled from parts,
// or a path built by hand from `paths.root`, passes. Tests are not scanned — they plant legacy and corrupt
// results on purpose, which is the one thing a test of the store's states has to be able to do.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCAN_ROOTS = ["base", "scripts", "custom"];
const IS_SOURCE = /\.(ts|mjs|cjs|js)$/;
const IS_TEST = /\.test\.(ts|mjs)$/;

export const FORMS = {
  resultFile: {
    re: /["'](?:report\.json|report\.html|published\.json)["']/,
    label: "a run-result file named at a call site (\"report.json\" / \"report.html\" / \"published.json\")",
  },
  baselinePath: {
    re: /\.(?:baselineFile|baselinesDir|baselineArchiveFile|baselineArchiveDir)\(/,
    label: "a baseline path built at a call site (paths.baselineFile / baselinesDir / baselineArchive*)",
  },
};

export const ALLOWED = [
  {
    file: "scripts/jira-post.mjs",
    forms: ["resultFile"],
    reason: "a read-only look at a finished run to draft its comment in the tracker: it reads report.json's verdicts, findings and video path, and sends report.html's bytes as an attachment; it never writes a run's file. Plain ESM run by node without tsx, like setup-state.mjs, so it cannot import the store",
  },
  {
    file: "scripts/setup-state.mjs",
    forms: ["resultFile"],
    reason: "set-up's read-only look at a run: it reads ONE key of report.json (`purpose`, to leave smoke and measuring runs out of 'the first proofs were run') and never writes; it runs before `npm ci`, so it cannot import the store",
  },
  {
    file: "base/rlm-app/src/services/report-download.ts",
    forms: ["resultFile"],
    reason: "the download of a report to send: it hands out the rendered page (report.html) as bytes, alone or in a zip; it never writes it and reads no result from it — the test's id for the file name comes through readRunResultAt",
  },
  {
    file: "base/rlm-run/src/run-result-store.ts",
    forms: ["resultFile"],
    reason: "HOME — the one writer and reader of a run's result; the file names have to be written somewhere",
  },
  {
    file: "base/rlm-run/src/baseline-store.ts",
    forms: ["baselinePath"],
    reason: "HOME — the one writer and reader of an etalon",
  },
  {
    file: "base/rlm-contracts/src/paths.ts",
    forms: ["resultFile"],
    reason: "the contract's path builders (DATA-LAYOUT: the only place path strings exist) declare the report file names as a type",
  },
  {
    file: "base/rlm-contracts/src/artifact.ts",
    forms: ["resultFile"],
    reason: "the manifest's file name is a contract constant (`PUBLISHED_MANIFEST`), shared by the writer and every reader",
  },
];

function sourceFiles() {
  const out = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...SCAN_ROOTS],
    { cwd: ROOT, encoding: "utf-8" },
  );
  return out
    .split("\n")
    .filter((f) => f && IS_SOURCE.test(f) && !IS_TEST.test(f))
    .sort();
}

/** A line that is only a comment. Prose names these files all the time, and prose reads nothing. */
const isCommentLine = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

/** The forms one line of source matches. Pure — this is what the planted samples exercise. */
export function classifyLine(line) {
  if (isCommentLine(line)) return [];
  return Object.entries(FORMS)
    .filter(([, form]) => form.re.test(line))
    .map(([key]) => key);
}

function scan(files) {
  const hits = [];
  for (const file of files) {
    const lines = readFileSync(join(ROOT, file), "utf-8").split("\n");
    lines.forEach((text, i) => {
      for (const form of classifyLine(text)) hits.push({ file, line: i + 1, form });
    });
  }
  return hits;
}

const allowedFor = (file) => ALLOWED.find((a) => a.file === file);

test("artifact store — the scan reaches both stores and the consumers they replaced", () => {
  const files = sourceFiles();
  for (const f of [
    "base/rlm-run/src/run-result-store.ts",
    "base/rlm-run/src/baseline-store.ts",
    "base/rlm-run/src/freeze.ts",
    "base/rlm-app/src/services/history.ts",
    "scripts/compare.ts",
  ]) {
    assert.ok(files.includes(f), `${f} must be in the scanned set; the walker is broken if it is not`);
  }
  assert.ok(files.length > 50, `expected the whole source tree, saw ${files.length} files`);
});

test("artifact store — no code outside the stores reads or writes report.json, report.html or a baseline by hand", () => {
  const violations = scan(sourceFiles()).filter((h) => {
    const entry = allowedFor(h.file);
    return !entry || !entry.forms.includes(h.form);
  });
  assert.deepEqual(
    violations,
    [],
    "\n\nA run's result and a baseline are read and written through their stores (rlm-run). These lines go around them:\n" +
      violations.map((v) => `  ${v.file}:${v.line}  —  ${FORMS[v.form].label}`).join("\n") +
      "\n\nUse beginRunResult / readRunResult / readRunResultAt / readSweepResult / readRunFile, or" +
      "\nlistBaselines / readCatalogBaseline / readPricedBaseline / writeBaseline. If this file genuinely" +
      "\nmust bypass them, add it to ALLOWED in this test WITH the reason.\n",
  );
});

test("artifact store — every allowlist entry still matches, for every form it claims (a stale exception fails)", () => {
  const hits = scan(sourceFiles());
  const stale = [];
  for (const entry of ALLOWED) {
    for (const form of entry.forms) {
      if (!hits.some((h) => h.file === entry.file && h.form === form)) stale.push(`${entry.file}  —  ${form}`);
    }
  }
  assert.deepEqual(stale, [], "\n\nThese allowlist entries no longer match anything — remove them:\n" + stale.map((s) => `  ${s}`).join("\n") + "\n");
});

// ── Negative controls. The samples are ASSEMBLED at run time, so this file never holds the forms it hunts. ──

test("artifact store — each form is PROVEN against a planted sample — the very lines the stores replaced — and a plain line is clean", () => {
  const q = '"';
  const planted = {
    // freeze.ts and priced-compare.ts, before: their own join onto the sweep's report.json
    resultFile: `const sweepFile = join(paths.reportDir(input.fromRun), ${q}report${".json"}${q});`,
    // etalon.ts, compare.ts, services/baselines.ts, before: a baseline path built at the call site
    baselinePath: `const file = paths.${"baseline"}File(org, "priced", label);`,
  };
  for (const [form, line] of Object.entries(planted)) {
    assert.deepEqual(classifyLine(line), [form], `form "${form}" must flag its own sample: ${line}`);
  }
  // The other two result names, and the directory form of the baseline path.
  assert.deepEqual(classifyLine(`writeFileSync(join(dir, '${"report"}.html'), html);`), ["resultFile"]);
  assert.deepEqual(classifyLine(`existsSync(join(dir, ${q}${"published"}.json${q}))`), ["resultFile"]);
  assert.deepEqual(classifyLine(`readdirSync(paths.${"baselines"}Dir(org, "priced"))`), ["baselinePath"]);

  // The positive half: lines that must NOT trip it — a URL to a report page, a prose comment, the store's API.
  assert.deepEqual(classifyLine("reportUrl: `/reports/${runId}/report.html`,"), [], "a URL is not a file access");
  assert.deepEqual(classifyLine(`  // a sweep's own ${q}report.json${q} is what a priced freeze reads`), [], "prose is not code");
  assert.deepEqual(classifyLine(`const r = readRunResult(paths, runId);`), []);
  assert.deepEqual(classifyLine(`const b = readPricedBaseline(paths, org, label);`), []);
});
