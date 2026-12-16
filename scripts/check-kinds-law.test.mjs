// ══════════════════════════════════════════════════════════════════════
// ── The import allow-list for check kinds — shown FAILING ─────────────
// ══════════════════════════════════════════════════════════════════════
//
// `check:kinds-import-allow-list` (`.dependency-cruiser.cjs`) is what keeps a read-only check from growing
// a second way to an org. A rule nobody has seen fail is a rule nobody has written, so this plants known-bad
// kinds in a throwaway tree, runs the REAL rules from the REAL config over it, and requires each planted
// file to be named in a violation — and the well-behaved kind beside them not to be.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const TREE = {
  "base/rlm-check/src/soql-text.ts": `export const soqlEscape = (v: string) => v;\n`,
  "base/rlm-check/src/outside-helper.ts": `import { request } from "node:https";\nexport const send = request;\n`,
  "base/rlm-infra/src/index.ts": `export const connection = 1;\n`,
  // well-behaved: a sibling under kinds/ and the one bridge
  "base/rlm-check/src/kinds/shared.ts": `export const one = 1;\n`,
  "base/rlm-check/src/kinds/good-kind.ts": `import { one } from "./shared";\nimport { soqlEscape } from "../soql-text";\nexport const good = soqlEscape(String(one));\n`,
  // a test file under kinds/ may use the test runner
  "base/rlm-check/src/kinds/good-kind.test.ts": `import { test } from "node:test";\nimport { good } from "./good-kind";\ntest("x", () => void good);\n`,
  // planted
  "base/rlm-check/src/kinds/planted-direct-https.ts": `import { request } from "node:https";\nexport const p1 = request;\n`,
  "base/rlm-check/src/kinds/planted-child-process.ts": `import { spawnSync } from "node:child_process";\nexport const p2 = spawnSync;\n`,
  "base/rlm-check/src/kinds/planted-transitive.ts": `import { send } from "../outside-helper";\nexport const p3 = send;\n`,
  "base/rlm-check/src/kinds/planted-infra.ts": `import { connection } from "../../../rlm-infra/src/index";\nexport const p4 = connection;\n`,
  "base/rlm-check/src/kinds/planted-borrows-a-test.ts": `import "./good-kind.test";\nexport const p5 = 1;\n`,
};

const PLANTED = Object.keys(TREE).filter((f) => f.includes("/planted-"));

test("check kinds — the import allow-list refuses every planted route and passes the well-behaved kind", () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-kinds-law-"));
  try {
    for (const [file, text] of Object.entries(TREE)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    // The REAL rules, read from the repository's config — only the two `check:` rules, so that the planted
    // tree is judged by exactly the law under test.
    writeFileSync(
      join(dir, ".dependency-cruiser.cjs"),
      `const real = require(${JSON.stringify(join(ROOT, ".dependency-cruiser.cjs"))});\n` +
        `const rules = real.forbidden.filter((r) => r.name.startsWith("check:"));\n` +
        `if (rules.length !== 2) throw new Error("expected the two check: rules, found " + rules.length);\n` +
        `module.exports = { forbidden: rules, options: { tsPreCompilationDeps: true } };\n`,
    );
    const run = spawnSync(
      process.execPath,
      [join(ROOT, "node_modules", "dependency-cruiser", "bin", "dependency-cruise.mjs"), "base", "--config", ".dependency-cruiser.cjs", "--output-type", "json"],
      { cwd: dir, encoding: "utf-8" },
    );
    assert.ok(run.stdout.trim().startsWith("{"), `depcruise printed no JSON: ${run.stderr || run.stdout}`);
    const violations = JSON.parse(run.stdout).summary.violations;
    const offenders = new Set(violations.map((v) => v.from));

    for (const file of PLANTED) {
      assert.ok(offenders.has(file), `the planted file ${file} was NOT refused — the allow-list has a hole`);
    }
    for (const file of Object.keys(TREE).filter((f) => !f.includes("/planted-"))) {
      assert.ok(!offenders.has(file), `${file} was refused but is well-behaved: ${JSON.stringify(violations.filter((v) => v.from === file))}`);
    }
    // The borrowed-exemption sample must be caught by ITS rule, not by accident of the other one.
    assert.ok(
      violations.some((v) => v.from.endsWith("planted-borrows-a-test.ts") && v.rule.name === "check:kinds-do-not-import-tests"),
      "planted-borrows-a-test.ts was not refused by check:kinds-do-not-import-tests",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
