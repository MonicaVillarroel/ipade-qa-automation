// client:new on a temporary copy: what it changes, what it refuses before changing anything, and that a
// failure after the first change puts everything back.
// The example's folder is always named through EXAMPLE_ENGAGEMENT: the shared folders name no engagement by path.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { PUSH_TARGET_TEXT, markerHits, newClient, plan } from "./client-new.mjs";
import { EXAMPLE_ENGAGEMENT } from "./lib/org-configs.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const EX = ["custom", EXAMPLE_ENGAGEMENT].join("/");
/** A path under a client's folder, assembled: this file writes out no `custom/<some name>/` of a client. */
const under = (name, ...rest) => ["custom", name, ...rest].join("/");
const ZZ = under("zzco");
const COMMIT = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m"];

function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A committed copy shaped like a clone of the template. */
function clone() {
  const root = mkdtempSync(join(tmpdir(), "client-new-"));
  git(root, "init", "-q", "-b", "main");
  write(root, `${EX}/engagement.json`, JSON.stringify({ $doc: "notes stay", defaultOrg: "example-sandbox", clientWords: ["zz-placeholder"] }, null, 2));
  write(root, `${EX}/org/example-sandbox.json`, '{ "org": "example-sandbox" }\n');
  write(root, `${EX}/actions/index.ts`, "export {};\n");
  write(root, `${EX}/policy/naming.ts`, 'export const naming = namingPolicy("TQA");\n');
  write(root, "tsconfig.json", `{ "compilerOptions": { "paths": { "@actions/*": ["${EX}/actions/*"] } } }\n`);
  write(root, "docs/STRUCTURE.md", `what one engagement looks like: ../${EX}/ENGAGEMENT.md\n`);
  write(root, ".push-target", "https://example.invalid/the/template.git\n");
  // The reference examples: a filled client one level down, with an org/ folder of its own.
  write(root, "custom/_examples/filled-client/engagement.json", '{ "$example": "EXAMPLE", "clientWords": ["clientname"] }\n');
  write(root, "custom/_examples/filled-client/org/template-sandbox.json", '{ "$example": "EXAMPLE", "org": "template-sandbox" }\n');
  // The tool's own code, where the boundary check will search for the client's word.
  write(root, "kit/run.ts", "// the api of a run: steps, checks\nexport const qa = 1;\n");
  write(root, "scripts/tool.mjs", "console.log('tool');\n");
  git(root, "add", "-A");
  git(root, ...COMMIT, "template");
  return root;
}
const state = (root) => `${git(root, "rev-parse", "HEAD").trim()}\n${git(root, "status", "--porcelain")}`;
const refused = (fn, re) =>
  assert.throws(fn, (e) => {
    assert.match(e.message, re);
    assert.equal(e.changed, false, "a refusal has changed nothing");
    return true;
  });

test("the example becomes the client, and everything that names the engagement follows", () => {
  const root = clone();
  try {
    const r = newClient({ root, name: "zzco", orgAlias: "zzco-qa", loginUrl: "https://test.salesforce.com", project: "~/work/zzco-stories", prefix: "TZC", generate: false });
    assert.ok(!existsSync(join(root, EX)), "the example is gone");
    const facts = JSON.parse(readFileSync(join(root, ZZ + "/engagement.json"), "utf8"));
    assert.deepEqual(facts.clientWords, ["zzco"]);
    assert.deepEqual(facts.project, { path: "~/work/zzco-stories", stories: "stories/{key}" });
    assert.equal(facts.$firstOrg.alias, "zzco-qa");
    assert.equal(facts.$firstOrg.loginUrl, "https://test.salesforce.com");
    assert.equal(facts.$doc, "notes stay");
    // The org is not connected by this command: the placeholder config and the default org stay.
    assert.equal(facts.defaultOrg, "example-sandbox");
    assert.ok(existsSync(join(root, ZZ + "/org/example-sandbox.json")));
    assert.match(readFileSync(join(root, ZZ + "/policy/naming.ts"), "utf8"), /namingPolicy\("TZC"\)/);
    assert.match(readFileSync(join(root, "tsconfig.json"), "utf8"), /"custom\/zzco\/actions\/\*"/);
    assert.match(readFileSync(join(root, "docs/STRUCTURE.md"), "utf8"), new RegExp(`${ZZ}/ENGAGEMENT\\.md`));
    // No remote is named: every line is a comment, so the pre-push hook has nothing to allow.
    const target = readFileSync(join(root, ".push-target"), "utf8");
    assert.equal(target, PUSH_TARGET_TEXT);
    assert.deepEqual(target.split("\n").filter((l) => l.trim() && !l.startsWith("#")), []);
    // Everything it changed is staged, nothing is left unstaged, and nothing is committed.
    const status = git(root, "status", "--porcelain").split("\n").filter(Boolean);
    assert.ok(status.some((l) => l.includes(`${ZZ}/engagement.json`)), status.join("\n"));
    assert.deepEqual(status.filter((l) => l[1] !== " "), []);
    assert.equal(git(root, "log", "--oneline").trim().split("\n").length, 1);
    assert.equal(r.to, ZZ);
    // The examples stay as they were, and are not taken for a second client: now or by a later command.
    assert.equal(readFileSync(join(root, "custom/_examples/filled-client/org/template-sandbox.json"), "utf8"), '{ "$example": "EXAMPLE", "org": "template-sandbox" }\n');
    assert.ok(!status.some((l) => l.includes("_examples")), status.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only the files it wrote are staged: a person's untracked file under docs/ is left alone", () => {
  const root = clone();
  try {
    write(root, "docs/my-notes.md", "not for this commit\n");
    write(root, "loose.txt", "untracked\n");
    newClient({ root, name: "zzco", generate: false });
    const status = git(root, "status", "--porcelain").split("\n").filter(Boolean);
    assert.ok(status.includes("?? docs/my-notes.md"), status.join("\n"));
    assert.ok(status.includes("?? loose.txt"), status.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refused before anything changes: unsafe names, shipped names, values a later step would refuse, a dirty tree, a second client", () => {
  const root = clone();
  try {
    const before = state(root);
    for (const name of ["", "A", "Zzco", "../x", "a/b", "a b", "-zz", "zz!", "x".repeat(60)]) refused(() => newClient({ root, name, generate: false }), /not a usable client name/);
    for (const name of [EXAMPLE_ENGAGEMENT, "template-client", "template", "example", "example-sandbox"]) refused(() => newClient({ root, name, generate: false }), /the template itself uses/);
    assert.equal(EXAMPLE_ENGAGEMENT, "template-client", "the example's folder is named for what it is");
    // "template" can never be a client's word, as a name or as a marker: the tool's own files are full of it.
    refused(() => newClient({ root, name: "my-template-co", generate: false }), /the word "template" is the tool's own/);
    refused(() => newClient({ root, name: "zzco", marker: "TemplateCo", generate: false }), /the word "template" is the tool's own/);
    for (const name of ["con", "nul", "com1"]) refused(() => newClient({ root, name, generate: false }), /device name on Windows/);
    refused(() => newClient({ root, name: "zzco", orgAlias: "a b; rm", generate: false }), /not a usable sf alias/);
    // Valid for the CLI, refused later as an org config's name: 80 characters, "..".
    refused(() => newClient({ root, name: "zzco", orgAlias: "x".repeat(70), generate: false }), /not a valid name of an org config/);
    refused(() => newClient({ root, name: "zzco", orgAlias: "zz..qa", generate: false }), /not a valid name of an org config/);
    refused(() => newClient({ root, name: "zzco", orgAlias: "example-sandbox", generate: false }), /the template ships in org/);
    refused(() => newClient({ root, name: "zzco", loginUrl: "http://test.salesforce.com", generate: false }), /not a login address/);
    refused(() => newClient({ root, name: "zzco", loginUrl: "https://x.example/path?sid=1", generate: false }), /not a login address/);
    refused(() => newClient({ root, name: "zzco", prefix: 'T");x', generate: false }), /not a usable prefix/);
    assert.equal(state(root), before);

    // A tracked change that is not committed.
    writeFileSync(join(root, "tsconfig.json"), readFileSync(join(root, "tsconfig.json"), "utf8") + "\n");
    refused(() => newClient({ root, name: "zzco", generate: false }), /not committed/);
    git(root, "checkout", "--", "tsconfig.json");

    // The name is taken, by a folder that is not an engagement.
    mkdirSync(join(root, ZZ));
    refused(() => newClient({ root, name: "zzco", generate: false }), /already exists/);

    // The repository is already a client's: an engagement beside the example, even an untracked one.
    mkdirSync(join(root, under("other", "org")), { recursive: true });
    refused(() => newClient({ root, name: "newzz", generate: false }), /already holds a client \(other\)/);
    assert.ok(existsSync(join(root, EX, "engagement.json")), "still nothing changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a name that stands in the tool's own files is refused before anything changes; --marker gives the boundary word separately", () => {
  const root = clone();
  try {
    const before = state(root);
    // "api" and "qa" are in the copy's kit/run.ts, as they are in any real tool: the boundary check would fail on them.
    assert.deepEqual(markerHits(root, "api"), ["kit/run.ts:1"]);
    refused(() => newClient({ root, name: "api", generate: false }), /already stands in the tool's own files \(kit\/run\.ts:\d+\)/);
    // Two letters would match half the code: refused as a marker whatever the files hold.
    refused(() => newClient({ root, name: "qa", generate: false }), /three characters or more/);
    assert.equal(state(root), before);
    // The same folder name with a word of its own for the check.
    newClient({ root, name: "qa", marker: "zzquality", generate: false });
    assert.deepEqual(JSON.parse(readFileSync(join(root, under("qa", "engagement.json")), "utf8")).clientWords, ["zzquality"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an untracked or ignored file inside the example's folder is refused before anything changes: the way back could not keep it", () => {
  const root = clone();
  try {
    write(root, ".gitignore", "*.local.json\n");
    git(root, "add", "-A");
    git(root, ...COMMIT, "ignore rule");
    write(root, `${EX}/my-notes.md`, "a person's own notes\n");
    write(root, `${EX}/org/me.local.json`, '{ "mine": true }\n');
    const before = state(root);
    refused(() => newClient({ root, name: "zzco", generate: false, failAfter: "rename" }), /holds 2 file\(s\) git does not track \(.*my-notes\.md.*me\.local\.json|holds 2 file\(s\) git does not track \(.*me\.local\.json.*my-notes\.md/);
    assert.equal(state(root), before);
    assert.equal(readFileSync(join(root, EX, "my-notes.md"), "utf8"), "a person's own notes\n");
    assert.equal(readFileSync(join(root, EX, "org", "me.local.json"), "utf8"), '{ "mine": true }\n');
    // Moved out, the command runs; a failure then loses nothing, because there is nothing git does not have.
    rmSync(join(root, EX, "my-notes.md"));
    rmSync(join(root, EX, "org", "me.local.json"));
    newClient({ root, name: "zzco", generate: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a folder name whose path is already written out in the tool's own files is refused, whatever the marker", () => {
  const root = clone();
  try {
    write(root, "scripts/some.test.mjs", `const fixture = "${under("qa", "engagement.json")}";\n`);
    git(root, "add", "-A");
    git(root, ...COMMIT, "a fixture that names a client's folder");
    const before = state(root);
    refused(() => newClient({ root, name: "qa", marker: "zzquality", generate: false }), /the path "custom\/qa\/" is already written out in the tool's own files \(scripts\/some\.test\.mjs:1\)/);
    assert.equal(state(root), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file the edits cannot be applied to is found by the preflight: a reformatted alias line, a broken engagement.json", () => {
  const a = clone();
  try {
    // A committed formatting change of the actions alias: the array on several lines.
    writeFileSync(join(a, "tsconfig.json"), `{ "compilerOptions": { "paths": { "@actions/*": [\n  "${EX}/actions/*"\n] } } }\n`);
    git(a, "add", "-A");
    git(a, ...COMMIT, "reformatted");
    const before = state(a);
    refused(() => newClient({ root: a, name: "zzco", generate: false }), /tsconfig\.json: expected one "@actions\/\*"/);
    assert.equal(state(a), before);
    assert.ok(existsSync(join(a, EX, "engagement.json")), "the example was not renamed");
  } finally {
    rmSync(a, { recursive: true, force: true });
  }
  const b = clone();
  try {
    writeFileSync(join(b, EX, "engagement.json"), "{ not json");
    git(b, "add", "-A");
    git(b, ...COMMIT, "broken");
    const before = state(b);
    refused(() => newClient({ root: b, name: "zzco", generate: false }), /cannot be read as JSON/);
    assert.throws(() => plan({ root: b, name: "zzco" }), /cannot be read as JSON/);
    assert.equal(state(b), before);
  } finally {
    rmSync(b, { recursive: true, force: true });
  }
});

test("a failure after the first change puts everything back, and says so", () => {
  for (const at of ["rename", "writes", "stage"]) {
    const root = clone();
    try {
      write(root, "loose.txt", "untracked, the person's\n");
      const before = state(root);
      assert.throws(
        () => newClient({ root, name: "zzco", prefix: "TZC", generate: false, failAfter: at }),
        (e) => {
          assert.match(e.message, /Everything was put back/, at);
          assert.equal(e.rolledBack, true, at);
          assert.equal(e.changed, false, at);
          return true;
        },
      );
      assert.equal(state(root), before, `after a failure at "${at}" the tree is as it started`);
      assert.ok(existsSync(join(root, EX, "engagement.json")) && !existsSync(join(root, ZZ)), at);
      assert.match(readFileSync(join(root, "tsconfig.json"), "utf8"), new RegExp(`${EX}/actions`), at);
      assert.equal(readFileSync(join(root, "loose.txt"), "utf8"), "untracked, the person's\n", "an untracked file is never touched");
      // And the command can simply be run again.
      newClient({ root, name: "zzco", generate: false });
      assert.ok(existsSync(join(root, ZZ + "/engagement.json")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("without the installed tool the generated files are owed, and the caller is told", () => {
  const root = clone();
  try {
    const r = newClient({ root, name: "zzco" });
    assert.deepEqual(r.owed, ["npm ci", "npm run maps:refresh"]);
    assert.ok(existsSync(join(root, ZZ + "/engagement.json")), "the client itself is created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a second run is refused: the example is gone, and the client exists", () => {
  const root = clone();
  try {
    newClient({ root, name: "zzco", generate: false });
    git(root, ...COMMIT, "client");
    refused(() => newClient({ root, name: "zzco", generate: false }), /already exists/);
    refused(() => newClient({ root, name: "newzz", generate: false }), /already holds a client \(zzco\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the commands that write what set-up is resumed from write it atomically, through the one helper", async () => {
  const { readFileSync: read } = await import("node:fs");
  const { fileURLToPath: path } = await import("node:url");
  for (const file of ["client-new.mjs", "client-org.mjs", "setup-state.mjs"]) {
    const text = read(path(new URL(`./${file}`, import.meta.url)), "utf8");
    assert.doesNotMatch(text, /\bwriteFileSync\(/, `${file} writes a file in place`);
    assert.match(text, /lib\/setup-record\.mjs/, `${file} does not use the atomic helper`);
  }
});
