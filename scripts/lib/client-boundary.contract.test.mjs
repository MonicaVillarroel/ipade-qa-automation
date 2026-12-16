// ══════════════════════════════════════════════════════════════════════
// ── Contract: the client stays on its side of the boundary ────────────
// ══════════════════════════════════════════════════════════════════════
//
// Three folders are the tool and serve any client: `kit/`, `base/`, `scripts/`. Everything a client brings
// lives in `custom/<client>/` (org configs, actions in the org, policies, baselines) and in `tests/`.
// The tool reaches the client only by lookup: `kit/manifest.ts` finds the engagement directory, and the
// `@actions/*` alias in tsconfig.json points at its actions.
//
// What this holds:
//   1. No client word in a tracked file of the three folders. The words are the client's own list
//      (`clientWords` in `custom/<client>/engagement.json`), so this file names none of them.
//   2. No file of the three folders imports an action or reaches into `custom/<name>/` by a literal path.
//   3. The `@actions/*` alias points at a directory that exists and belongs to the one engagement.
//
// Why a gate and not a habit: before 2026-12-03 the client's name sat in five places of `kit/` (the
// engagement path, the default org, three messages) and all seven actions of the client's org lived in
// `kit/actions/`; nothing objected. The template is made from these three folders, so a word that slips
// in here is a word that ships to the next client.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHARED = ["kit", "base", "scripts"];
const TEXT = /\.(ts|mjs|cjs|js|json|md|html|css|sh|ps1|cmd|command|py|yml|yaml)$/;

const engagements = existsSync(join(ROOT, "custom")) ? readdirSync(join(ROOT, "custom")).filter((d) => existsSync(join(ROOT, "custom", d, "org"))) : [];
const facts = engagements.map((name) => {
  const file = join(ROOT, "custom", name, "engagement.json");
  return { name, ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) };
});
const words = [...new Set(facts.flatMap((f) => f.clientWords ?? []).map((w) => String(w).toLowerCase()))];
const tracked = execFileSync("git", ["ls-files", "--", ...SHARED], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => TEXT.test(f) && existsSync(join(ROOT, f)));

/** Every line of the shared folders that `find` objects to, as `file:line: text`. */
function hits(find) {
  const out = [];
  for (const file of tracked) {
    readFileSync(join(ROOT, file), "utf8").split("\n").forEach((line, i) => {
      if (find(line, file)) out.push(`${file}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  return out;
}

test("an engagement lists the words that mark its text", () => {
  for (const f of facts) assert.ok(Array.isArray(f.clientWords) && f.clientWords.length, `custom/${f.name}/engagement.json must list "clientWords": without them nothing keeps this client out of kit/, base/ and scripts/`);
});

test("no client word in kit/, base/ or scripts/", () => {
  if (!words.length) return;
  const found = hits((line) => {
    const low = line.toLowerCase();
    return words.some((w) => low.includes(w));
  });
  assert.deepEqual(found, [], `a client's word in the shared folders. Move the line under custom/<client>/ or tests/, or say it without the client:\n${found.join("\n")}`);
});

test("the shared folders reach a client by lookup, never by name", () => {
  // Assembled here so that this file does not hold the forms it hunts.
  const byPath = new RegExp(`custom/(${engagements.map((e) => e.replace(/[^\w-]/g, "")).join("|") || "\u0000"})/`);
  const byAlias = new RegExp(`["']@act` + `ions/`);
  // A guide may show a script importing an action; code of the shared folders may not do it.
  const found = hits((line, file) => byPath.test(line) || (!file.endsWith(".md") && byAlias.test(line) && /\b(import|require)\b/.test(line)));
  assert.deepEqual(found, [], `kit/, base/ and scripts/ must not import an action or name an engagement's directory:\n${found.join("\n")}`);
});

test("the actions alias points at the engagement's actions", () => {
  const tsconfig = readFileSync(join(ROOT, "tsconfig.json"), "utf8");
  const m = /"@actions\/\*":\s*\["custom\/([^/"]+)\/actions\/\*"\]/.exec(tsconfig);
  assert.ok(m, 'tsconfig.json must map "@actions/*" to custom/<client>/actions/*');
  assert.ok(engagements.includes(m[1]), `tsconfig.json maps @actions/* to custom/${m[1]}/, which is not an engagement here (${engagements.join(", ") || "none"})`);
  assert.ok(existsSync(join(ROOT, "custom", m[1], "actions", "index.ts")), `custom/${m[1]}/actions/index.ts is missing: the live session loads the actions from it`);
});

test("the check sees a planted word", () => {
  const planted = ["cli", "ent", "x"].join("");
  const sees = (line, list) => list.some((w) => line.toLowerCase().includes(w));
  assert.equal(sees(`const org = "${planted.toUpperCase()}-qa";`, [planted]), true);
  assert.equal(sees("const org = defaultOrg();", [planted]), false);
});
