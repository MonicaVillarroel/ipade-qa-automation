// ══════════════════════════════════════════════════════════════════════
// ── template:export — what goes into a template, and what never does ──
// ══════════════════════════════════════════════════════════════════════
//
// Each test builds a small project of its own in a temporary folder (a git repository with a tool side, a
// client and a `template/`), exports it, and looks at the result. The client here is made up ("zzco": a name no client will have); no
// word of a real client stands in this file.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NEVER, applyEdits, clientTerms, exportTemplate, findClientWords, planExport, pointAtExampleClient } from "./template-export.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });

function write(root, path, text, mode) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode) chmodSync(file, mode);
}

const TSCONFIG = '{ "compilerOptions": { "paths": { "@actions/*": ["custom/zzco/actions/*"] } } }\n';

/** A project: tool files, the client "zzco" with one org, a story test, a template folder, and things that must stay behind. */
function project(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "tpl-export-src-"));
  git(root, "init", "-q", "-b", "main");
  const files = {
    "kit/run.ts": "export const run = 1;\n",
    "kit/README.md": "How to write a test.\nExample: the Widget Pro quote.\n",
    "base/engine.ts": "export const engine = 1;\n",
    "scripts/tool.mjs": "console.log('tool');\n",
    "scripts/hooks/pre-commit": "#!/bin/sh\nexit 0\n",
    "docs/ARCHITECTURE.md": "The engine.\n",
    "docs/HISTORY.md": "The history of this project, not exported.\n",
    "package.json": '{ "name": "tool" }\n',
    "tsconfig.json": TSCONFIG,
    ".gitignore": "node_modules/\n.env\ncustom/*/reports/\n",
    "custom/README.md": "One directory per engagement.\n",
    "custom/zzco/engagement.json": JSON.stringify({ defaultOrg: "zzco-qa", clientWords: ["zzco", "zzc_"], project: { path: "~/work/Zzco_Analysis" } }),
    "custom/zzco/org/zzco-qa.json": JSON.stringify({
      org: "zzco-qa",
      alias: "zzco-qa",
      orgId: "00Dxx0000001gPLEAY",
      instanceUrl: "https://zzco--qa.sandbox.my.salesforce.com",
      personaAccess: { via: "login-as", personas: { salesRep: "qa.rep@tester.example.zzcoqa" } },
      $externalClientAppExample: { externalClientApp: { loginUrl: "https://test.salesforce.com" } },
    }),
    "custom/zzco/org/example.json": JSON.stringify({ org: "example-demo", alias: "example-demo", label: "Demo" }),
    "custom/zzco/actions/quote.ts": "export const quote = 'zzco';\n",
    "tests/story/WID-12/run.ts": "// the client's test\n",
    "tests/INDEX.md": "# Tests of zzco\n",
    "template/export.json": JSON.stringify({
      exampleClient: "sample-client",
      include: ["kit/", "base/", "scripts/", "docs/ARCHITECTURE.md", "custom/README.md", "package.json", "tsconfig.json", ".gitignore"],
      exclude: [],
    }),
    "template/files/CLAUDE.md": "The method.\n",
    "template/files/custom/sample-client/engagement.json": '{ "clientWords": ["zz-placeholder"] }\n',
    "template/files/custom/sample-client/actions/index.ts": "export {};\n",
    "template/files/tests/INDEX.md": "# Tests\n",
    ...extra,
  };
  for (const [path, text] of Object.entries(files)) if (text !== null) write(root, path, text, path.endsWith("pre-commit") ? 0o755 : undefined);
  git(root, "add", "-A");
  // Present on disk, never tracked: none of these may travel.
  write(root, "untracked-notes.md", "a note nobody committed\n");
  write(root, ".env", "SECRET=1\n");
  write(root, "custom/zzco/reports/run-1/report.html", "<html>zzco</html>\n");
  write(root, "node_modules/pkg/index.js", "module.exports = 1;\n");
  write(root, "kit/untracked.ts", "export const not = 1;\n");
  return root;
}

const emptyTarget = () => mkdtempSync(join(tmpdir(), "tpl-export-dst-"));
const cleanup = (...dirs) => dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));

test("the tool and the template's own files are written; the client, its tests, untracked files and secrets are not", () => {
  const source = project();
  const target = emptyTarget();
  try {
    const r = exportTemplate({ source, target });
    assert.deepEqual(r.hits, []);
    for (const f of ["kit/run.ts", "base/engine.ts", "scripts/tool.mjs", "docs/ARCHITECTURE.md", "custom/README.md", "package.json", ".gitignore"]) assert.ok(existsSync(join(target, f)), f);
    // template/files/** lands at the root, and template/ itself travels so that the next export can be made from the target.
    assert.equal(readFileSync(join(target, "CLAUDE.md"), "utf8"), "The method.\n");
    assert.equal(readFileSync(join(target, "tests/INDEX.md"), "utf8"), "# Tests\n");
    assert.ok(existsSync(join(target, "custom/sample-client/actions/index.ts")));
    assert.ok(existsSync(join(target, "template/export.json")));
    assert.ok(existsSync(join(target, "template/files/CLAUDE.md")));
    for (const f of ["custom/zzco", "tests/story", "docs/HISTORY.md", "untracked-notes.md", ".env", "node_modules", "kit/untracked.ts"]) assert.ok(!existsSync(join(target, f)), `${f} must stay behind`);
    // The actions alias names the example client, and an executable stays executable.
    assert.match(readFileSync(join(target, "tsconfig.json"), "utf8"), /"custom\/sample-client\/actions\/\*"/);
    assert.ok(statSync(join(target, "scripts/hooks/pre-commit")).mode & 0o100);
  } finally {
    cleanup(source, target);
  }
});

test("the never-list holds whatever the include list says", () => {
  const source = project({
    "template/export.json": JSON.stringify({ exampleClient: "sample-client", include: ["kit/", "custom/", "tests/", ".env.local", "package.json", "tsconfig.json"], exclude: [] }),
    ".env.example": "NAME=\n",
  });
  try {
    git(source, "add", "-f", ".env");
    const { plan } = planExport(source);
    const paths = [...plan.keys()];
    assert.ok(!paths.some((p) => p.startsWith("custom/zzco/")), "an engagement's directory");
    assert.ok(!paths.some((p) => p.startsWith("tests/story/")), "the client's tests");
    assert.ok(!paths.includes(".env"), "a tracked .env");
    assert.ok(paths.includes("custom/sample-client/engagement.json"), "the example client comes from template/files/");
    for (const p of ["custom/zzco/org/zzco-qa.json", "tests/story/WID-12/run.ts", ".env", ".env.local", "a/node_modules/x.js", ".claude/worktrees/w/kit/run.ts"]) assert.ok(NEVER.some((re) => re.test(p)), p);
    for (const p of [".env.example", "custom/README.md", "base/rlm-ui-test/src/session/open.ts", "base/rlm-infra/src/artifacts/index.ts", "kit/local.ts"]) assert.ok(!NEVER.some((re) => re.test(p)), p);
  } finally {
    cleanup(source);
  }
});

test("the export is the same twice: same files, same bytes", () => {
  const source = project();
  const a = emptyTarget();
  const b = emptyTarget();
  try {
    const ra = exportTemplate({ source, target: a });
    const rb = exportTemplate({ source, target: b });
    assert.deepEqual(ra.written, rb.written);
    assert.deepEqual(ra.written, [...ra.written].sort());
    for (const f of ra.written) assert.ok(readFileSync(join(a, f)).equals(readFileSync(join(b, f))), f);
  } finally {
    cleanup(source, a, b);
  }
});

test("a target that is not empty is refused without --replace, and nothing in it changes", () => {
  const source = project();
  const target = emptyTarget();
  try {
    write(target, "old.txt", "old\n");
    assert.throws(() => exportTemplate({ source, target }), /not empty/);
    assert.equal(readFileSync(join(target, "old.txt"), "utf8"), "old\n");
    assert.ok(!existsSync(join(target, "kit")));
    // --replace needs a git repository: without one there is no telling what was the old content.
    assert.throws(() => exportTemplate({ source, target, replace: true }), /not the root of a git repository/);
    assert.equal(readFileSync(join(target, "old.txt"), "utf8"), "old\n");
  } finally {
    cleanup(source, target);
  }
});

test("--replace removes the tracked files of the target and never an untracked one", () => {
  const source = project();
  const target = emptyTarget();
  try {
    git(target, "init", "-q", "-b", "main");
    write(target, "old-engine/main.ts", "old\n");
    write(target, "kit/run.ts", "the old kit\n");
    git(target, "add", "-A");
    write(target, "custom/other-work/notes.md", "someone's untracked work\n");
    write(target, "loose.txt", "untracked\n");
    const r = exportTemplate({ source, target, replace: true });
    assert.deepEqual(r.removed.sort(), ["kit/run.ts", "old-engine/main.ts"]);
    assert.ok(!existsSync(join(target, "old-engine")), "a tracked file of the old content, and its emptied folder");
    assert.equal(readFileSync(join(target, "kit/run.ts"), "utf8"), "export const run = 1;\n");
    assert.equal(readFileSync(join(target, "custom/other-work/notes.md"), "utf8"), "someone's untracked work\n");
    assert.equal(readFileSync(join(target, "loose.txt"), "utf8"), "untracked\n");
    // An untracked leftover is not part of the template, so the word check does not read it.
    assert.deepEqual(r.hits, []);
  } finally {
    cleanup(source, target);
  }
});

test("the target must be outside the source", () => {
  const source = project();
  try {
    assert.throws(() => exportTemplate({ source, target: join(source, "out") }), /outside the source/);
    assert.throws(() => exportTemplate({ source, target: source }), /outside the source/);
  } finally {
    cleanup(source);
  }
});

test("the client's words are read from its own side: clientWords, folder, org name, alias, Id in both forms, host, usernames, project folder, story prefix, extraWords", () => {
  const source = project({ "custom/zzco/template-export.json": JSON.stringify({ extraWords: ["Widget Pro", "abc"] }) });
  try {
    const terms = clientTerms(source, "sample-client");
    for (const t of ["zzco", "zzc_", "zzco-qa", "00dxx0000001gpleay", "00dxx0000001gpl", "zzco--qa.sandbox.my.salesforce.com", "zzco--qa", "qa.rep@tester.example.zzcoqa", "zzco_analysis", "wid-", "widget pro"]) assert.ok(terms.includes(t), t);
    // Not a client's: Salesforce's shared login host, the annotated template's values, a word under four characters.
    for (const t of ["test.salesforce.com", "test", "example-demo", "demo", "abc"]) assert.ok(!terms.includes(t), t);
  } finally {
    cleanup(source);
  }
});

test("a client word anywhere in the result fails the export with file and line", () => {
  const source = project({
    "kit/run.ts": "export const run = 1;\n// learned on the ZZCO sandbox\n",
    "docs/ARCHITECTURE.md": "The engine.\n\nSee story WID-12.\n",
    "template/files/CLAUDE.md": "The method.\nOrg 00Dxx0000001gPL is the test org.\n",
  });
  const target = emptyTarget();
  try {
    const r = exportTemplate({ source, target });
    const where = r.hits.map((h) => h.split(": ")[0]);
    assert.ok(where.includes("kit/run.ts:2"), r.hits.join("\n"));
    assert.ok(where.includes("docs/ARCHITECTURE.md:3"), r.hits.join("\n"));
    // Every file is searched, the template's own included, in both places it lands.
    assert.ok(where.includes("CLAUDE.md:2") && where.includes("template/files/CLAUDE.md:2"), r.hits.join("\n"));
  } finally {
    cleanup(source, target);
  }
});

test("the check sees a word in a path, skips a binary file, and finds nothing in clean text", () => {
  const root = mkdtempSync(join(tmpdir(), "tpl-export-words-"));
  try {
    write(root, "docs/zzco-notes.md", "nothing here\n");
    write(root, "clean.md", "a quote for a customer\n");
    writeFileSync(join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x61, 0x63, 0x6d, 0x65]));
    const hits = findClientWords(root, ["docs/zzco-notes.md", "clean.md", "image.bin"], ["zzco"]);
    assert.equal(hits.length, 1);
    assert.match(hits[0], /^docs\/zzco-notes\.md:0: the path itself/);
  } finally {
    cleanup(root);
  }
});

test("the client's replacements are applied to exported tool files, and one that no longer matches fails before anything is written", () => {
  const edits = { extraWords: ["widget pro"], replace: [{ file: "kit/README.md", find: "the Widget Pro quote", replace: "a quote with one product" }], everywhere: [{ find: "Springfield", replace: "Exampleville" }] };
  const source = project({ "custom/zzco/template-export.json": JSON.stringify(edits), "base/engine.ts": "export const city = 'Springfield'; // Springfield HQ\n" });
  const target = emptyTarget();
  try {
    const r = exportTemplate({ source, target });
    assert.deepEqual(r.hits, []);
    assert.equal(readFileSync(join(target, "kit/README.md"), "utf8"), "How to write a test.\nExample: a quote with one product.\n");
    assert.equal(readFileSync(join(target, "base/engine.ts"), "utf8"), "export const city = 'Exampleville'; // Exampleville HQ\n");
    // The source itself is never edited.
    assert.match(readFileSync(join(source, "kit/README.md"), "utf8"), /Widget Pro/);
  } finally {
    cleanup(source, target);
  }
  const stale = project({ "custom/zzco/template-export.json": JSON.stringify({ replace: [{ file: "kit/README.md", find: "words that are gone", replace: "words never written" }] }) });
  const t2 = emptyTarget();
  try {
    git(t2, "init", "-q", "-b", "main");
    write(t2, "keep.txt", "tracked\n");
    git(t2, "add", "-A");
    assert.throws(() => exportTemplate({ source: stale, target: t2, replace: true }), /stand 0 times in kit\/README\.md/);
    assert.equal(readFileSync(join(t2, "keep.txt"), "utf8"), "tracked\n", "refused before the old content was removed");
  } finally {
    cleanup(stale, t2);
  }
});

test("an edit: once is applied, already applied is accepted, twice or never is refused", () => {
  const e = [{ file: "a.ts", find: "old words", replace: "new words", from: "x.json" }];
  assert.equal(applyEdits("a.ts", "some old words here", e), "some new words here");
  assert.equal(applyEdits("a.ts", "some new words here", e), "some new words here");
  assert.equal(applyEdits("b.ts", "old words", e), "old words", "another file is left alone");
  assert.throws(() => applyEdits("a.ts", "old words and old words", e), /stand 2 times/);
  assert.throws(() => applyEdits("a.ts", "neither", e), /stand 0 times/);
});

test("the actions alias is pointed at the example client, and a tsconfig without it is refused", () => {
  assert.equal(pointAtExampleClient(TSCONFIG, "sample-client"), TSCONFIG.replace("custom/zzco/", "custom/sample-client/"));
  assert.throws(() => pointAtExampleClient('{ "compilerOptions": {} }', "sample-client"), /no "@actions\/\*" alias/);
});

test("this repository: the plan holds the tool, the template's files and nothing of an engagement", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { cfg, plan } = planExport(root);
  const paths = [...plan.keys()];
  assert.ok(paths.includes("kit/run.ts") && paths.includes("scripts/template-export.mjs") && paths.includes("package.json"));
  assert.ok(paths.includes("CLAUDE.md") && paths.includes("template/export.json"), "the template's own files");
  const underCustom = paths.filter((p) => /^custom\/[^/]+\//.test(p));
  // Under custom/: the example client, and the reference examples (a folder the kit never takes for a client).
  assert.ok(underCustom.length > 0 && underCustom.every((p) => p.startsWith(`custom/${cfg.exampleClient}/`) || p.startsWith("custom/_examples/")), underCustom.filter((p) => !p.startsWith(`custom/${cfg.exampleClient}/`)).slice(0, 3).join(", "));
  assert.deepEqual(paths.filter((p) => p.startsWith("tests/")), ["tests/INDEX.md"]);
});
