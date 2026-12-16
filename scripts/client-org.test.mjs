// client:org on a temporary copy: a sandbox is adopted, anything else is refused before a change; the acts
// after org:add are one command that completes itself on a retry, the index included.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { PLACEHOLDER, adoptOrg } from "./client-org.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
const C = ["custom", "zzco"].join("/");
function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const SANDBOX = () => ({ ok: true, facts: { isSandbox: true, organizationType: "Enterprise Edition", trialExpirationDate: null } });
const PROD = () => ({ ok: true, facts: { isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: null } });
const TRIAL = () => ({ ok: true, facts: { isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: "2999-01-31" } });

/** A client after client:new and org:add: the placeholder and the real config side by side. */
function project({ withReal = true, defaultOrg = PLACEHOLDER, real = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "client-org-"));
  git(root, "init", "-q", "-b", "main");
  write(root, `${C}/engagement.json`, JSON.stringify({ $doc: "notes stay", defaultOrg, clientWords: ["zzco"] }, null, 2));
  write(root, `${C}/org/${PLACEHOLDER}.json`, JSON.stringify({ org: PLACEHOLDER }));
  write(root, `${C}/org/example.json`, JSON.stringify({ org: "client-sandbox" }));
  write(root, ".gitignore", "custom/*/state/\n");
  git(root, "add", "-A");
  git(root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "client");
  if (withReal) write(root, `${C}/org/zzco-qa.json`, JSON.stringify({ org: "zzco-qa", alias: "zzco-qa", writesAllowed: true, writesAllowedReason: "a person's sentence", ...real }));
  return root;
}
const facts = (root) => JSON.parse(readFileSync(join(root, `${C}/engagement.json`), "utf8"));
const status = (root) => git(root, "status", "--porcelain").split("\n").filter(Boolean);

test("a sandbox: the placeholder goes, the real org becomes the default, everything is staged, the config is untouched", () => {
  const root = project();
  try {
    const before = readFileSync(join(root, `${C}/org/zzco-qa.json`), "utf8");
    const r = adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false });
    assert.equal(r.done.length, 2);
    assert.ok(!existsSync(join(root, `${C}/org/${PLACEHOLDER}.json`)));
    assert.equal(facts(root).defaultOrg, "zzco-qa");
    assert.equal(facts(root).$doc, "notes stay");
    assert.equal(readFileSync(join(root, `${C}/org/zzco-qa.json`), "utf8"), before, "the person's write permission is theirs");
    assert.ok(existsSync(join(root, `${C}/org/example.json`)), "the annotated template stays");
    assert.deepEqual(status(root).filter((l) => l[1] !== " "), [], status(root).join("\n"));
    // What was measured is kept for setup:state.
    assert.equal(JSON.parse(readFileSync(join(root, `${C}/state/setup.json`), "utf8")).orgs["zzco-qa"].class.isSandbox, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("not a sandbox: refused before anything changes; a trial only with the person's own key", () => {
  const root = project();
  try {
    const before = status(root).join("\n");
    for (const [measure, re] of [[PROD, /PRODUCTION[\s\S]*not even to read/], [TRIAL, /NOT a sandbox[\s\S]*nonSandboxTrial/], [() => ({ ok: false, failure: "nobody is signed in" }), /could not be measured \(nobody is signed in\)/]]) {
      assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure, generate: false }), (e) => re.test(e.message) && e.changed.length === 0);
      assert.equal(status(root).join("\n"), before);
      assert.ok(existsSync(join(root, `${C}/org/${PLACEHOLDER}.json`)) && facts(root).defaultOrg === PLACEHOLDER);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const allowed = project({ real: { nonSandboxTrial: { allowed: true, reason: "agreed with the owner" } } });
  try {
    adoptOrg({ root: allowed, org: "zzco-qa", measure: TRIAL, generate: false });
    assert.equal(facts(allowed).defaultOrg, "zzco-qa");
  } finally {
    rmSync(allowed, { recursive: true, force: true });
  }
});

test("a failure after the files were changed says what changed, and the next run completes the staging", () => {
  const root = project();
  try {
    assert.throws(
      () => adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false, failAt: "stage" }),
      (e) => {
        assert.equal(e.changed.length, 2, "it does not say 'nothing was changed'");
        assert.match(e.changed.join("\n"), /removed[\s\S]*defaultOrg → zzco-qa/);
        return true;
      },
    );
    // The files are changed and nothing is staged: the state the old code then called complete.
    assert.equal(facts(root).defaultOrg, "zzco-qa");
    assert.ok(status(root).some((l) => l[1] !== " "), "unstaged changes are left by the failure");
    const again = adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false });
    assert.deepEqual(again.done, []);
    assert.equal(again.already.length, 2);
    assert.deepEqual(status(root).filter((l) => l[1] !== " "), [], "the retry reconciled the index");
    assert.ok(status(root).some((l) => l.startsWith("D ") && l.includes(PLACEHOLDER)), status(root).join("\n"));
    assert.ok(status(root).some((l) => l.startsWith("A ") && l.includes("zzco-qa.json")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("defaultOrg \"example\" is never a real org; a real default a person named is kept", () => {
  const eg = project({ defaultOrg: "example" });
  try {
    adoptOrg({ root: eg, org: "zzco-qa", measure: SANDBOX, generate: false });
    assert.equal(facts(eg).defaultOrg, "zzco-qa", "the annotated template's file exists and still is not an org");
  } finally {
    rmSync(eg, { recursive: true, force: true });
  }
  const root = project();
  try {
    adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false });
    write(root, `${C}/org/zzco-dev.json`, JSON.stringify({ org: "zzco-dev", alias: "zzco-dev" }));
    const r = adoptOrg({ root, org: "zzco-dev", measure: SANDBOX, generate: false });
    assert.equal(facts(root).defaultOrg, "zzco-qa");
    assert.match(r.already.join(" | "), /defaultOrg stays zzco-qa/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refused before anything changes: no config yet, the placeholder's or the template's own name, a config that names another org", () => {
  const root = project({ withReal: false });
  try {
    const before = status(root).join("\n");
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false }), /is written by  npm run org:add/);
    assert.throws(() => adoptOrg({ root, org: PLACEHOLDER, measure: SANDBOX, generate: false }), /the placeholder, not an org/);
    assert.throws(() => adoptOrg({ root, org: "example", measure: SANDBOX, generate: false }), /the annotated template, not an org/);
    assert.equal(status(root).join("\n"), before);
    write(root, `${C}/org/zzco-qa.json`, JSON.stringify({ org: "other" }));
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false }), /names its org "other"/);
    assert.ok(existsSync(join(root, `${C}/org/${PLACEHOLDER}.json`)));
    assert.equal(facts(root).defaultOrg, PLACEHOLDER);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── Interruptions: the original stays whole, and an unfinished adoption is on record ───────────────────────────

import * as nodeFs from "node:fs";
const record = (root) => JSON.parse(readFileSync(join(root, `${C}/state/setup.json`), "utf8")).orgs["zzco-qa"];

test("a write of engagement.json that is cut off leaves the original whole, and the same command then finishes", () => {
  const root = project();
  try {
    const before = readFileSync(join(root, `${C}/engagement.json`), "utf8");
    // The disk fails at the moment the new engagement.json would take its name, after part of it was written.
    const fs = { ...nodeFs, renameSync: (from, to) => (String(to).endsWith("engagement.json") ? (() => { throw Object.assign(new Error("(test) disk full"), { code: "ENOSPC" }); })() : nodeFs.renameSync(from, to)) };
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false, fs }), (e) => /disk full/.test(e.message) && e.changed.length === 1);
    assert.equal(readFileSync(join(root, `${C}/engagement.json`), "utf8"), before, "the facts the retry needs are whole");
    assert.deepEqual(nodeFs.readdirSync(join(root, C)).filter((f) => f.includes(".tmp")), [], "no temporary file is left");
    assert.ok(record(root).adoption.startedAt && !record(root).adoption.completedAt, "the adoption is on record as started, not finished");
    const again = adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false });
    assert.equal(facts(root).defaultOrg, "zzco-qa");
    assert.ok(again.done.some((l) => /defaultOrg/.test(l)));
    assert.ok(record(root).adoption.completedAt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("adoption is 'started' before the first change and 'complete' only after staging AND regeneration", () => {
  const root = project();
  try {
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false, failAt: "stage" }), /index could not be written/);
    assert.ok(record(root).adoption.startedAt);
    assert.equal(record(root).adoption.completedAt, undefined, "staging failed: not complete");
    // Staging done, the generated files still owed (the tool is not installed in this copy): still not complete.
    const owed = adoptOrg({ root, org: "zzco-qa", measure: SANDBOX });
    assert.ok(owed.owed.length > 0);
    assert.equal(record(root).adoption.completedAt, undefined, "regeneration is owed: not complete");
    const done = adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false });
    assert.deepEqual(done.owed, []);
    assert.ok(record(root).adoption.completedAt);
    // The class that was measured is kept beside it.
    assert.equal(record(root).class.isSandbox, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the org that answers must be the org the config names; a trial must pass the whole trial rule; no measurement, no adoption", () => {
  const root = project({ real: { orgId: "00Dxx0000001gPLEAY", nonSandboxTrial: { allowed: true, reason: "agreed", organizationType: "Developer Edition" } } });
  try {
    const before = status(root).join("\n");
    const other = () => ({ ok: true, facts: { orgId: "00Dxx0000009zzzEAA", isSandbox: true } });
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: other, generate: false }), (e) => /ANOTHER org/.test(e.message) && e.changed.length === 0);
    const noId = () => ({ ok: true, facts: { isSandbox: true } });
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: noId, generate: false }), /Id could not be read/);
    // A trial whose type is not the one the config was written for: the write gate would refuse it, so adoption does.
    const trial = () => ({ ok: true, facts: { orgId: "00Dxx0000001gPLEAY", isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: "2999-01-31" } });
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: trial, generate: false }), /written for another org/);
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: () => ({ ok: false, failure: "the sign-in has expired" }), generate: false }), /could not be measured/);
    assert.equal(status(root).join("\n"), before, "nothing changed in any of the four");
    assert.ok(!existsSync(join(root, `${C}/state/setup.json`)), "and nothing was recorded");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unreadable set-up record stops the adoption before anything changes; it is not written over", () => {
  const root = project();
  try {
    write(root, `${C}/state/setup.json`, '{"orgs":{"zzco-qa":{"road":"read-on');
    const before = status(root).join("\n");
    assert.throws(() => adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false }), (e) => /set-up record[\s\S]*cannot be used/.test(e.message) && e.changed.length === 0);
    assert.equal(status(root).join("\n"), before);
    assert.equal(readFileSync(join(root, `${C}/state/setup.json`), "utf8"), '{"orgs":{"zzco-qa":{"road":"read-on');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failure to write the completion mark is a PARTIAL completion: what was done is said, with the line that finishes it", () => {
  const root = project();
  try {
    // Everything works until the very last write of the record.
    let writes = 0;
    const fs = { ...nodeFs, renameSync: (from, to) => (String(to).endsWith("setup.json") && ++writes >= 2 ? (() => { throw Object.assign(new Error("(test) disk full"), { code: "ENOSPC" }); })() : nodeFs.renameSync(from, to)) };
    assert.throws(
      () => adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false, fs }),
      (e) => {
        assert.ok(e.changed.length >= 2, "the changes that were made are listed");
        assert.match(e.message, /completion[\s\S]*could not be recorded/);
        assert.equal(e.partial, true);
        return true;
      },
    );
    // The project itself is adopted and staged; only the mark is missing, so set-up comes back here.
    assert.equal(facts(root).defaultOrg, "zzco-qa");
    assert.deepEqual(status(root).filter((l) => l[1] !== " "), []);
    assert.equal(record(root).adoption.completedAt, undefined);
    adoptOrg({ root, org: "zzco-qa", measure: SANDBOX, generate: false });
    assert.ok(record(root).adoption.completedAt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
