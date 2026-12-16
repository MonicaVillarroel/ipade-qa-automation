// deps:record and maps:refresh: one line that runs on every shell, and only generated files are staged.

import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { generatedFiles, stepsFor } from "./refresh-generated.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("the recording sets its variable through Node, not through a shell", () => {
  const [record] = stepsFor("deps");
  assert.deepEqual(record.env, { QA_KIT_RECORD_DEPS: "1" });
  assert.ok(record.args.includes("kit/fingerprints.test.ts"));
  assert.deepEqual(stepsFor("all").map((s) => s.name), ["the dependency record", "the test index", "the structure map"]);
  assert.equal(stepsFor("everything"), null);
});

test("only the generated files that exist are staged", () => {
  const root = mkdtempSync(join(tmpdir(), "refresh-"));
  try {
    for (const f of ["custom/one/org/x.json", "custom/one/kit-deps.json", "custom/notes/readme.md", "docs/STRUCTURE.md", "docs/other.md"]) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), "x");
    }
    assert.deepEqual(generatedFiles(root), ["custom/one/kit-deps.json", "docs/STRUCTURE.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Every Markdown file and script that tells a person what to type, in the folders that travel with the tool. */
function documents(dir, out = []) {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (!["node_modules", ".git", "reports", "artifacts", "recovery", "state", "local"].includes(e.name)) documents(p, out);
    } else if (/\.(md|mjs)$/.test(e.name) && !/\.test\.mjs$/.test(e.name)) out.push(p);
  }
  return out;
}

test("no guide of the template and no command's printed advice asks for a line that cannot run in cmd.exe or PowerShell 5.1", () => {
  // The template's own documents and the scripts that print next steps. A shell script (.sh) is not in the list.
  const files = [...(existsSync(join(ROOT, "template", "files")) ? documents("template/files") : []).filter((f) => !f.includes("/samples/")), "scripts/template-export.mjs", "docs/SETUP-WITH-CLAUDE.md", "docs/START-HERE.md"].filter((f) => existsSync(join(ROOT, f)));
  const bad = [];
  for (const f of files) {
    readFileSync(join(ROOT, f), "utf8").split("\n").forEach((line, i) => {
      // A variable set in front of a command; a chain of npm or git commands. Bash-only lines (`bash …`) are the macOS/Linux column.
      if (/(^|[\s`"'(])[A-Z][A-Z0-9_]+=\S+\s+(node|npm|npx)\b/.test(line)) bad.push(`${f}:${i + 1}: a variable in front of a command: ${line.trim().slice(0, 100)}`);
      if (/\b(npm|git|node)\b[^|`\n]*&&\s*(npm|git|node)\b/.test(line)) bad.push(`${f}:${i + 1}: a && chain: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(bad, [], `use npm run deps:record / npm run maps:refresh, one command per line:\n${bad.join("\n")}`);
});
