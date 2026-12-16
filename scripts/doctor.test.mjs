// ══════════════════════════════════════════════════════════
// ── doctor --json — one document on stdout, on every path ──
// ══════════════════════════════════════════════════════════
//
// `--json` exists so another command can read doctor's rungs instead of copying them, and a reader of
// JSON has no use for "mostly JSON". Each path that used to speak to a person is run here and its WHOLE
// stdout parsed — including the paths that take an org config, where a heading was printed first.
//
// No org is asked: a stand-in `sf` first on PATH answers every call, and writes down what it was asked.

import { strict as assert } from "node:assert";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const DOCTOR = fileURLToPath(new URL("./doctor.mjs", import.meta.url));
const made = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** A throwaway directory with a stand-in `sf` whose `org display` exits with `displayStatus`. */
function layout(displayStatus = 1) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rlm-doctor-")));
  made.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "sf"),
    `#!/bin/sh\necho "$@" >> "${join(dir, "sf-calls.log")}"\n` +
      `case "$1 $2" in\n  "org display") exit ${displayStatus} ;;\n  "org list") echo '{"result":{"nonScratchOrgs":[]}}' ;;\n  *) echo "@salesforce/cli/0.0.0 test" ;;\nesac\n`,
  );
  chmodSync(join(bin, "sf"), 0o755);
  mkdirSync(join(dir, "node_modules"));
  // "Installed" means npm's own record of the install exists (lib/machine.mjs depsState), not just the directory.
  writeFileSync(join(dir, "node_modules", ".package-lock.json"), "{}");
  mkdirSync(join(dir, "custom", "some-engagement", "org"), { recursive: true });
  writeFileSync(join(dir, "custom", "some-engagement", "org", "dev.json"), '{"alias":"an-alias"}');
  return dir;
}

function doctor(dir, args) {
  const run = spawnSync(process.execPath, [DOCTOR, ...args], {
    cwd: dir,
    encoding: "utf-8",
    env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` },
  });
  return { code: run.status, out: run.stdout, calls: () => readFileSync(join(dir, "sf-calls.log"), "utf-8").trim().split("\n") };
}

const skip = process.platform === "win32";
const CONFIG = join("custom", "some-engagement", "org", "dev.json");

test("doctor --json — no config: stdout is one document", { skip }, () => {
  const r = doctor(layout(), ["--json"]);
  const doc = JSON.parse(r.out);
  assert.equal(doc.offline, false);
  assert.ok(doc.rungs.length >= 5);
  assert.ok(r.calls().includes("org list --json"), "without --offline the org list IS asked");
});

test("doctor --json — WITH a config: still one document, and the config's rungs are in it", { skip }, () => {
  const r = doctor(layout(1), ["--json", CONFIG]);
  const doc = JSON.parse(r.out);
  assert.ok(doc.rungs.some((x) => x.level === "bad" && /"an-alias" is not authenticated/.test(x.text)));
  assert.equal(r.code, 1);
});

test("doctor --json — a config that does not exist: one document, saying so", { skip }, () => {
  const r = doctor(layout(), ["--json", join("custom", "some-engagement", "org", "missing.json")]);
  const doc = JSON.parse(r.out);
  assert.ok(doc.rungs.some((x) => x.level === "bad" && /no such config file/.test(x.text)));
});

test("doctor --offline --json — with a config: nothing is asked of an org, and the skipped rungs are named", { skip }, () => {
  const r = doctor(layout(), ["--offline", "--json", CONFIG]);
  const doc = JSON.parse(r.out);
  assert.deepEqual(r.calls(), ["--version"], "the stand-in was reached, and only for its version");
  assert.equal(doc.rungs.filter((x) => x.level === "not-run").length, 2, "the org list and the config's org");
  assert.equal(r.code, 0);
});

test("doctor — without --json the conversation is unchanged: the heading for a config is still printed", { skip }, () => {
  const r = doctor(layout(1), [CONFIG]);
  assert.match(r.out, /Can this machine run a test\?/);
  assert.match(r.out, /And the org in .*dev\.json\?/);
  assert.match(r.out, /Not ready — fix the ✗ rungs above/);
});

test("doctor --offline — does not print a readiness verdict over rungs that did not run", { skip }, () => {
  const r = doctor(layout(), ["--offline"]);
  assert.match(r.out, /The offline rungs pass\. No org was asked/);
  assert.doesNotMatch(r.out, /\bReady\b/);
});

// ── What counts as an org config, and what counts as a hook (2026-12-07) ──

test("doctor — a JSON file in org/ that names no alias and is not named as its org is not an org config: not counted, not suggested", { skip }, () => {
  const dir = layout();
  const org = join(dir, "custom", "some-engagement", "org");
  // Sorts before dev.json: it was the file the closing line offered to `npm run discover`. It names the org it is about.
  writeFileSync(join(org, "a-list-of-shares.json"), '{"org":"dev","shares":[1,2]}');
  writeFileSync(join(org, "broken.json"), "{not json");
  // A config without an alias that names itself as its org is one (the alias is asked for by rung 8).
  writeFileSync(join(org, "other.json"), '{"org":"other"}');
  const doc = JSON.parse(doctor(dir, ["--offline", "--json"]).out);
  assert.deepEqual(doc.engagements, [{ name: "some-engagement", orgs: ["dev.json", "other.json"] }]);
  assert.equal(doc.firstOrgConfig, join("custom", "some-engagement", "org", "dev.json"));
  assert.ok(doc.rungs.some((x) => x.level === "ok" && /some-engagement \(2\)/.test(x.text)), JSON.stringify(doc.rungs));
});

test("doctor — an engagement whose only JSON names no alias has no org config yet", { skip }, () => {
  const dir = layout();
  writeFileSync(join(dir, "custom", "some-engagement", "org", "dev.json"), '{"shares":[]}');
  const doc = JSON.parse(doctor(dir, ["--offline", "--json"]).out);
  assert.equal(doc.firstOrgConfig, null);
  assert.ok(doc.rungs.some((x) => x.level === "warn" && /none has an org config yet/.test(x.text)));
});

/**
 * The layout as a git repository whose `core.hooksPath` is `hooksPath`. `hook`: "runnable", "not-executable" or
 * "none" in `my-hooks/`; `kit`: the repository also holds the kit's own hook, `scripts/hooks/pre-commit`.
 */
function repoWithHooksPath(hooksPath, hook, kit = false) {
  const dir = layout();
  const git = (...args) => assert.equal(spawnSync("git", args, { cwd: dir, encoding: "utf-8" }).status, 0, `git ${args.join(" ")}`);
  git("init", "-q");
  mkdirSync(join(dir, "my-hooks"));
  if (hook !== "none") writeFileSync(join(dir, "my-hooks", "pre-commit"), "#!/bin/sh\necho someone else's hook\n");
  if (hook === "runnable") chmodSync(join(dir, "my-hooks", "pre-commit"), 0o755);
  if (kit) {
    mkdirSync(join(dir, "scripts", "hooks"), { recursive: true });
    writeFileSync(join(dir, "scripts", "hooks", "pre-commit"), "#!/bin/sh\necho the kit's gates\n");
    chmodSync(join(dir, "scripts", "hooks", "pre-commit"), 0o755);
  }
  git("config", "core.hooksPath", hooksPath(dir));
  return dir;
}
const hookRung = (dir) => JSON.parse(doctor(dir, ["--offline", "--json"]).out).rungs.find((x) => /pre-commit hook/.test(x.text));

test("doctor — the kit's own hook, by a relative or an absolute path or as a copy elsewhere, is the installed hook with its gates named", { skip }, () => {
  for (const path of [() => "scripts/hooks", (dir) => join(dir, "scripts", "hooks")]) {
    const rung = hookRung(repoWithHooksPath(path, "none", true));
    assert.equal(rung.level, "ok");
    assert.match(rung.text, /^pre-commit hook installed \(type-check · dep:check\)$/);
    // The gates doctor names are the gates the hook runs: each one is an `npm run` line of the hook, and no other is named.
    const hook = readFileSync(fileURLToPath(new URL("./hooks/pre-commit", import.meta.url)), "utf8");
    const named = /\(([^)]*)\)$/.exec(rung.text)[1].split(" · ");
    for (const gate of named) assert.match(hook, new RegExp(`npm run --silent ${gate}\\b`), `doctor names "${gate}", which the hook does not run`);
    assert.deepEqual([...hook.matchAll(/npm run --silent ([\w:-]+)/g)].map((m) => m[1]).sort(), [...named].sort());
  }
  // The main checkout's hooks folder seen from a worktree: another path, the same hook.
  const dir = repoWithHooksPath((d) => join(d, "my-hooks"), "none", true);
  copyFileSync(join(dir, "scripts", "hooks", "pre-commit"), join(dir, "my-hooks", "pre-commit"));
  chmodSync(join(dir, "my-hooks", "pre-commit"), 0o755);
  assert.match(hookRung(dir).text, /^pre-commit hook installed \(type-check/);
});

test("doctor — another pre-commit hook that can run is reported as installed at its path, without the kit's gates attributed to it", { skip }, () => {
  for (const path of [() => "my-hooks", (dir) => join(dir, "my-hooks")]) {
    const dir = repoWithHooksPath(path, "runnable", true);
    const rung = hookRung(dir);
    assert.equal(rung.level, "ok");
    assert.equal(rung.text, `a pre-commit hook is installed at ${join(dir, "my-hooks", "pre-commit")} (not the kit's own, scripts/hooks: what it checks is its own business)`);
    assert.doesNotMatch(rung.text, /type-check|dep:check|leaks/);
  }
});

test("doctor — a pre-commit file git will not run (not executable), or a hooks folder without one: the warning stays", { skip }, () => {
  const notRunnable = hookRung(repoWithHooksPath(() => "my-hooks", "not-executable"));
  assert.equal(notRunnable.level, "warn");
  assert.match(notRunnable.text, /is not executable, so git does not run it/);
  assert.match(notRunnable.fix, /^chmod \+x /);
  assert.equal(hookRung(repoWithHooksPath(() => "my-hooks", "none")).level, "warn");
});

// ── The org rung asks the same question set-up asks (scripts/lib/sign-in.mjs) ──────────────────────────────────

const ORG_ID = "00Dxx0000001gPLEAY";
/** A stand-in `sf` that answers `org display --json` and the class query from files, and logs every call. */
function signedLayout({ status = "Connected", query = { Id: ORG_ID, IsSandbox: true, OrganizationType: "Enterprise Edition", TrialExpirationDate: null }, local = true } = {}) {
  const dir = layout();
  writeFileSync(join(dir, "display.json"), JSON.stringify({ status: 0, result: { username: "me@example.invalid", id: ORG_ID, connectedStatus: status } }));
  writeFileSync(join(dir, "query.json"), query ? JSON.stringify({ status: 0, result: { records: [query] } }) : JSON.stringify({ status: 1, name: "X", message: "expired access/refresh token" }));
  writeFileSync(
    join(dir, "bin", "sf"),
    `#!/bin/sh\necho "$@" >> "${join(dir, "sf-calls.log")}"\n` +
      `case "$1 $2" in\n  "org display") cat "${join(dir, "display.json")}" ;;\n  "data query") cat "${join(dir, "query.json")}" ;;\n  "org list") echo '{"result":{"nonScratchOrgs":[]}}' ;;\n  *) echo "@salesforce/cli/0.0.0 test" ;;\nesac\n`,
  );
  writeFileSync(join(dir, "custom", "some-engagement", "org", "dev.json"), JSON.stringify({ org: "dev", alias: "an-alias", orgId: ORG_ID }));
  if (local) {
    mkdirSync(join(dir, "custom", "some-engagement", "local", "identity"), { recursive: true });
    writeFileSync(join(dir, "custom", "some-engagement", "local", "identity", "dev.json"), JSON.stringify({ alias: "my-own-alias" }));
  }
  return dir;
}
const orgRungs = (r) => JSON.parse(r.out).rungs;

test("doctor asks under the identity the engine uses: the person's own alias, not the shared config's", { skip }, () => {
  const r = doctor(signedLayout(), ["--json", CONFIG]);
  assert.ok(orgRungs(r).some((x) => x.level === "ok" && /"my-own-alias" \(your local identity file\).*Connected/.test(x.text)), r.out);
  const calls = r.calls().filter((c) => /^(org display|data query)/.test(c));
  assert.ok(calls.length >= 2 && calls.every((c) => c.includes("my-own-alias") && !c.includes("an-alias")), calls.join(" | "));
  // Without a local identity file it is the config's alias.
  assert.ok(doctor(signedLayout({ local: false }), ["--json", CONFIG]).calls().some((c) => /^org display.*an-alias/.test(c)));
});

test("doctor: an answer that does not say Connected is not signed in, whatever the exit code", { skip }, () => {
  const r = doctor(signedLayout({ status: "RefreshTokenAuthError" }), ["--json", CONFIG]);
  assert.ok(orgRungs(r).some((x) => x.level === "bad" && /"my-own-alias" is not authenticated/.test(x.text)), r.out);
  assert.equal(r.code, 1);
});

test("doctor: an org that may not be used stops the org rungs; nothing connected is run against it", { skip }, () => {
  const prod = doctor(signedLayout({ query: { Id: ORG_ID, IsSandbox: false, OrganizationType: "Enterprise Edition", TrialExpirationDate: null } }), ["--json", CONFIG]);
  assert.ok(orgRungs(prod).some((x) => x.level === "bad" && /PRODUCTION/.test(x.text)), prod.out);
  assert.ok(!orgRungs(prod).some((x) => /axis key|auth path/.test(x.text)), "the connected gates were not run");
  assert.equal(prod.code, 1);
  // A measurement that fails is a failure, not a pass.
  const unknown = doctor(signedLayout({ query: null }), ["--json", CONFIG]);
  assert.ok(orgRungs(unknown).some((x) => x.level === "bad" && /could not be measured/.test(x.text)), unknown.out);
  assert.ok(!orgRungs(unknown).some((x) => /axis key|auth path/.test(x.text)));
  // Another org under the alias.
  const other = doctor(signedLayout({ query: { Id: "00Dxx0000009zzzEAA", IsSandbox: true } }), ["--json", CONFIG]);
  assert.ok(orgRungs(other).some((x) => x.level === "bad" && /ANOTHER org/.test(x.text)), other.out);
});
