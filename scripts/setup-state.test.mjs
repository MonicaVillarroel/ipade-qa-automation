// setup:state: a state is finished by the thing itself. Every interruption point has its own state and next
// step; an existing project is never sent through org:add; production stops set-up before adoption and capture.

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { EXAMPLE_ENGAGEMENT } from "./lib/org-configs.mjs";
import { checkSignIn, effectiveIdentity, identityOfConfig } from "./lib/sign-in.mjs";
import { completedRuns, gather, generatedFreshness, record, resetRecord, stateOf } from "./setup-state.mjs";

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "setup-state-"));
  for (const [path, value] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof value === "string" ? value : JSON.stringify(value));
  }
  return root;
}
const SANDBOX = { isSandbox: true, organizationType: "Enterprise Edition", trialExpirationDate: null };
const SIGNED = { asked: true, ok: true, sameOrg: true };
const RUN = (runId, verdict = "PASS") => ({ runId, verdict });
/** Facts of a finished set-up on the write road; each test takes one thing away. */
const done = (over = {}, org = {}) => ({
  deps: true, machineMissing: [], hooks: true, exampleOnly: false, clients: ["zzco"], client: "zzco", realOrgs: ["zzco-qa"], placeholder: false, defaultOrg: "zzco-qa", generatedCurrent: true, jira: null,
  org: { name: "zzco-qa", alias: "zzco-qa", aliasFrom: "the org config", instanceUrl: "https://zzco--qa.sandbox.my.salesforce.invalid", orgId: "00Dxx0000001gPLEAY", config: {}, writesAllowed: true, measured: SANDBOX, road: "write", writeVerifiedAt: "2026-12-09T10:00:00Z", capture: true, captureAgeDays: 1, runs: { "example-org-check": RUN("r1"), "example-story": RUN("r2") }, ...org },
  ...over,
});
const at = (over, org, signIn = SIGNED) => stateOf(done(over, org), signIn);

test("a finished set-up is ready; each milestone taken away is its own state, in order", () => {
  assert.equal(at().state, "ready");
  // The machine is the whole machine: the dependencies alone do not finish it.
  for (const missing of [["sf"], ["browser"], ["hooks"]]) assert.equal(at({ machineMissing: missing }).state, "machine", missing[0]);
  assert.equal(at({ deps: false }).state, "machine");
  assert.equal(at({ clients: [], client: null, exampleOnly: true, realOrgs: [], org: null }).state, "client");
  assert.equal(at({ realOrgs: [], org: null, placeholder: true, firstOrg: { alias: "zzco-qa", loginUrl: "https://test.salesforce.com" } }).state, "org-config");
  assert.equal(at({}, {}, { asked: true, ok: false, failure: "nobody is signed in" }).state, "signed-in");
  assert.equal(at({}, { measured: null }).state, "org-class");
  assert.equal(at({ placeholder: true }).state, "org-adopted");
  assert.equal(at({ defaultOrg: "example-sandbox" }).state, "org-adopted");
  // client:org changed the default, and the maps were never regenerated.
  assert.match(at({ generatedCurrent: false }).next.join("\n"), /npm run maps:refresh/);
  assert.equal(at({ generatedCurrent: false }).state, "org-adopted");
  assert.equal(at({}, { capture: false, captureAgeDays: null }).state, "capture");
  assert.equal(at({}, { captureAgeDays: 9 }).state, "capture");
  assert.equal(at({}, { road: null, writesAllowed: false }).state, "write-gate");
  // The person added the permission; write:verify was never run: the permission alone proves nothing.
  assert.equal(at({}, { writeVerifiedAt: null }).state, "write-verify");
  // One example started and never finished is not in `runs`; one finished example of two is not enough.
  assert.equal(at({}, { runs: {} }).state, "first-proofs");
  const one = at({}, { runs: { "example-org-check": RUN("r1") } });
  assert.equal(one.state, "first-proofs");
  assert.match(one.next.join("\n"), /test:run -- example-story/);
  assert.doesNotMatch(one.next.join("\n"), /test:run -- example-org-check/);
});

test("an org that is not a sandbox stops set-up before adoption and capture, on a resume too", () => {
  const prod = { isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: null };
  // Interrupted right after org:add: the placeholder is still there. The next step is NOT client:org.
  const s = at({ placeholder: true, defaultOrg: "example-sandbox" }, { measured: prod, capture: false, captureAgeDays: null });
  assert.equal(s.state, "not-a-test-org");
  assert.match(s.next.join("\n"), /STOP: .*PRODUCTION[\s\S]*do not adopt it, do not capture it/);
  assert.doesNotMatch(s.next.join("\n"), /client:org|discover/);
  // An existing, fully configured project whose org turns out not to be a sandbox.
  assert.equal(at({}, { measured: prod }).state, "not-a-test-org");
  // A trial without the person's key stops too; with it, set-up goes on.
  const trial = { isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: "2999-01-31" };
  assert.equal(at({}, { measured: trial }).state, "org-class");
  assert.equal(at({}, { measured: trial, config: { nonSandboxTrial: { allowed: true, reason: "agreed" } } }).state, "ready");
  // The config's own word "isSandbox": true is not a measurement.
  assert.equal(at({}, { measured: null, config: { isSandbox: true } }).state, "org-class");
});

test("the declined road is kept and completes: the person is not asked again", () => {
  const declined = { road: "read-only", writesAllowed: false, writeVerifiedAt: null };
  const proofs = at({}, { ...declined, runs: {} });
  assert.equal(proofs.state, "first-proofs");
  assert.match(proofs.next.join("\n"), /example-org-check/);
  assert.doesNotMatch(proofs.next.join("\n"), /example-story|write:verify|ask the person/);
  const ready = at({}, { ...declined, runs: { "example-org-check": RUN("r1") } });
  assert.equal(ready.state, "ready (read-only road)");
  assert.match(ready.next.join("\n"), /declined test records/);
});

test("a folder that came as an archive: no repository, or no commit, is the first stop, with the lines to run", () => {
  const none = at({ git: "none" });
  assert.equal(none.state, "git");
  assert.deepEqual(none.next.slice(1, 4), ["git init", "git add -A", 'git commit -m "start from the template"']);
  const empty = at({ git: "empty" });
  assert.equal(empty.state, "git");
  assert.ok(!empty.next.includes("git init"));
  assert.notEqual(at({ git: "ok" }).state, "git");
});

test("an existing project on a new colleague's machine: sign in and compare, never org:add", () => {
  const notSigned = at({}, {}, { asked: true, ok: false, failure: "nobody is signed in under this alias on this machine" });
  const text = notSigned.next.join("\n");
  assert.match(text, /org:login -- zzco-qa --instance-url https:\/\/zzco--qa\.sandbox\.my\.salesforce\.invalid/);
  assert.match(text, /org:whoami -- zzco-qa --config custom\/zzco\/org\/zzco-qa\.json/);
  assert.doesNotMatch(text.replace(/never org:add here/, ""), /org:add/);
  assert.equal(at({}, {}, { asked: true, ok: true, sameOrg: false }).state, "signed-in");
  assert.match(at({}, {}, { asked: false }).next[0], /the sign-in was not asked/);
});

test("gathered from files: the effective identity, real orgs only, completed runs only, the recorded road", () => {
  const cfg = { org: "zzco-qa", alias: "shared-alias", instanceUrl: "https://x.invalid", writesAllowed: true, writesAllowedReason: "agreed" };
  const prov = (test, org = "zzco-qa") => ({ test, org });
  const doneLine = (verdict) => `{"ev":"step"}\n{"ev":"done","verdict":"${verdict}"}\n`;
  const root = tree({
    "node_modules/tsx/package.json": "{}",
    "custom/zzco/engagement.json": { defaultOrg: "example", clientWords: ["zzco"] },
    "custom/zzco/org/zzco-qa.json": cfg,
    "custom/zzco/org/example.json": { org: "example" },
    "custom/zzco/org/notes.json": { something: 1 },
    "custom/zzco/local/identity/zzco-qa.json": { org: "zzco-qa", alias: "my-own-alias", username: "me@example.invalid" },
    // A completed run, a run that was only started, a smoke run, a run on another org, a stopped run.
    "custom/zzco/reports/r1/provenance.json": prov("example-org-check"),
    "custom/zzco/reports/r1/steps.jsonl": doneLine("PASS"),
    "custom/zzco/reports/r2/provenance.json": prov("example-story"),
    "custom/zzco/reports/r2/steps.jsonl": '{"ev":"step"}\n',
    "custom/zzco/reports/r3/provenance.json": prov("example-story"),
    "custom/zzco/reports/r3/steps.jsonl": doneLine("PASS"),
    "custom/zzco/reports/r3/report.json": { purpose: "smoke" },
    "custom/zzco/reports/r4/provenance.json": prov("example-story", "another-org"),
    "custom/zzco/reports/r4/steps.jsonl": doneLine("PASS"),
    "custom/zzco/reports/r5/steps.jsonl": doneLine("PASS"),
  });
  try {
    const f = gather(root, { machine: false });
    assert.deepEqual(f.realOrgs, ["zzco-qa"], "example.json and a stray JSON are not orgs");
    assert.equal(f.org.alias, "my-own-alias", "the local identity file is what the engine uses");
    assert.equal(f.org.aliasFrom, "your local identity file");
    assert.deepEqual(f.org.runs, { "example-org-check": { runId: "r1", verdict: "PASS" } });
    assert.deepEqual(completedRuns(join(root, "custom/zzco/reports"), "another-org"), { "example-story": { runId: "r4", verdict: "PASS" } });
    // defaultOrg "example" names the annotated template, never a real org: adoption is still owed.
    assert.equal(stateOf({ ...f, machineMissing: [], org: { ...f.org, measured: SANDBOX } }, SIGNED).state, "org-adopted");
    // The road and the measurement are read from the machine's own record.
    assert.equal(f.org.road, null);
    record(root, "zzco", "zzco-qa", { road: "read-only" });
    record(root, "zzco", "zzco-qa", { class: SANDBOX });
    const again = gather(root, { machine: false }).org;
    assert.equal(again.road, "read-only");
    assert.deepEqual(again.measured, SANDBOX);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two clients in one repository, and no client at all, are states of their own", () => {
  assert.equal(at({ clients: ["zzco", "other"] }).state, "several-clients");
  const root = tree({ [`custom/${EXAMPLE_ENGAGEMENT}/org/example-sandbox.json`]: { org: "example-sandbox" }, "node_modules/tsx/package.json": "{}" });
  try {
    const f = gather(root, { machine: false });
    assert.equal(f.exampleOnly, true);
    assert.equal(stateOf(f).state, "client");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── Fail closed ──────────────────────────────────────────────────────────────────────────────────────────────

const signedIn = { display: () => ({ ok: true, facts: { username: "me@example.invalid", id: "00Dxx0000001gPLEAY", connectedStatus: "Connected" } }) };

test("a measurement that fails NOW stops set-up, whatever was measured before; the earlier one is only shown", () => {
  const signIn = checkSignIn("zzco-qa", { org: "zzco-qa", orgId: "00Dxx0000001gPLEAY" }, { ...signedIn, measureClass: () => ({ ok: false, failure: "expired" }) });
  assert.equal(signIn.ok, true);
  assert.equal(signIn.measure.ok, false);
  assert.match(signIn.refusal, /could not be measured/);
  // Everything else says "ready", an earlier sandbox measurement included.
  const s = at({}, { measured: { ...SANDBOX, at: "2026-12-01T10:00:00Z" } }, signIn);
  assert.equal(s.state, "org-class");
  assert.equal(s.failed, true, "the command exits non-zero on it");
  assert.match(s.next.join("\n"), /STOP: the org's class could not be measured now[\s\S]*last measured on 2026-12-01: sandbox \(shown only/);
  assert.doesNotMatch(s.next.join("\n"), /discover|client:org|test:run/);
  // The read-only road is stopped the same way.
  assert.equal(at({}, { road: "read-only", writesAllowed: false, writeVerifiedAt: null }, signIn).failed, true);
});

test("one sign-in answer for set-up and doctor: the effective identity, Connected, the same org, the class", () => {
  const cfg = { org: "zzco-qa", alias: "shared-alias", orgId: "00Dxx0000001gPLEAY" };
  const root = tree({ "custom/zzco/org/zzco-qa.json": cfg, "custom/zzco/local/identity/zzco-qa.json": { alias: "my-own-alias" }, "custom/zzco/org/zzco-dev.json": { org: "zzco-dev", alias: "dev-alias" } });
  assert.deepEqual(effectiveIdentity(join(root, "custom", "zzco"), "zzco-qa", cfg), { alias: "my-own-alias", aliasFrom: "your local identity file" });
  assert.equal(identityOfConfig(join(root, "custom", "zzco", "org", "zzco-qa.json"), cfg).alias, "my-own-alias");
  assert.equal(identityOfConfig(join(root, "custom", "zzco", "org", "zzco-dev.json"), { org: "zzco-dev", alias: "dev-alias" }).alias, "dev-alias");
  rmSync(root, { recursive: true, force: true });
  const sandbox = { measureClass: () => ({ ok: true, class: "sandbox", facts: { orgId: "00Dxx0000001gPLEAY", ...SANDBOX } }) };
  assert.equal(checkSignIn("a", cfg, { ...signedIn, ...sandbox }).refusal, null);
  // Not Connected is not signed in, and nothing is measured then.
  let measured = 0;
  const expired = checkSignIn("a", cfg, { display: () => ({ ok: false, failure: "expired" }), measureClass: () => (measured++, { ok: false, failure: "other" }) });
  assert.equal(expired.ok, false);
  assert.equal(measured, 0);
  // Another org under the alias: said, and its class is not even asked.
  const other = checkSignIn("a", cfg, { display: () => ({ ok: true, facts: { id: "00Dxx0000009zzzEAA", connectedStatus: "Connected" } }), measureClass: () => (measured++, { ok: true, facts: SANDBOX }) });
  assert.equal(other.sameOrg, false);
  assert.ok(other.refusal);
  assert.equal(measured, 0);
  // Production under the right alias is refused by the one rule.
  assert.match(checkSignIn("a", cfg, { ...signedIn, measureClass: () => ({ ok: true, class: "other", facts: { orgId: "00Dxx0000001gPLEAY", isSandbox: false, organizationType: "Enterprise Edition", trialExpirationDate: null } }) }).refusal, /PRODUCTION/);
});

test("an unreadable set-up record is a stop of its own: never an empty record, never a second question in silence", () => {
  const root = tree({
    "node_modules/tsx/package.json": "{}",
    "custom/zzco/engagement.json": { defaultOrg: "zzco-qa" },
    "custom/zzco/org/zzco-qa.json": { org: "zzco-qa", alias: "zzco-qa", instanceUrl: "https://x.invalid" },
    "custom/zzco/state/setup.json": '{"orgs":{"zzco-qa":{"road":"read-on',
  });
  const f = gather(root, { machine: false });
  assert.match(f.recordProblem, /not whole JSON/);
  const s = stateOf({ ...f, hooks: true }, SIGNED);
  assert.equal(s.state, "setup-record");
  assert.equal(s.failed, true);
  assert.match(s.next.join("\n"), /--reset-record/);
  assert.doesNotMatch(s.next.join("\n"), /ask the person ONCE/);
  // And nothing writes over it.
  assert.throws(() => record(root, "zzco", "zzco-qa", { road: "write" }), /cannot be used/);
  rmSync(root, { recursive: true, force: true });
});

test("an adoption that was started and not finished goes back to client:org, also when everything else looks right", () => {
  const started = at({}, { adoption: { startedAt: "2026-12-09T10:00:00Z" } });
  assert.equal(started.state, "org-adopted");
  assert.match(started.next.join("\n"), /started[\s\S]*npm run client:org -- zzco-qa/);
  assert.doesNotMatch(started.next.join("\n"), /maps:refresh|discover/);
  assert.equal(at({}, { adoption: { startedAt: "2026-12-09T10:00:00Z", completedAt: "2026-12-09T10:00:05Z" } }).state, "ready");
  // The files an adoption stages are not in the index: the same command, not maps:refresh.
  const unstaged = at({ generatedCurrent: false, generated: { staging: ["custom/zzco/org/example-sandbox.json is gone from disk and still in the index"], stale: [] } });
  assert.match(unstaged.next.join("\n"), /client:org -- zzco-qa/);
  // A stale generated file names itself.
  assert.match(at({ generatedCurrent: false, generated: { staging: [], stale: ["the test index"] } }).next.join("\n"), /not fresh: the test index[\s\S]*maps:refresh/);
});

test("generated files are judged fresh by their own checks against the working tree, not by being there", () => {
  const root = tree({ ".git/HEAD": "x", "custom/zzco/kit-deps.json": "{}" });
  const run = (answers) => (cmd, args) => {
    if (cmd === "git") return { status: 0, stdout: args.includes("--deleted") ? answers.deleted ?? "" : answers.untracked ?? "" };
    const what = args.includes("scripts/tree.mjs") ? "tree" : args.includes("kit/fingerprints.test.ts") ? "deps" : "index";
    return { status: answers[what] ?? 0 };
  };
  assert.deepEqual(generatedFreshness(root, "zzco", run({})), { staging: [], stale: [] });
  // The placeholder was removed from disk and the index never heard of it: the tree check alone would pass.
  const cut = generatedFreshness(root, "zzco", run({ deleted: "custom/zzco/org/example-sandbox.json\n", untracked: "custom/zzco/org/zzco-qa.json\n" }));
  assert.equal(cut.staging.length, 2);
  assert.deepEqual(generatedFreshness(root, "zzco", run({ tree: 1, deps: 1, index: 1 })).stale, ["the structure map", "the dependency record", "the test index"]);
  // A dependency record that merely exists is not fresh.
  assert.deepEqual(generatedFreshness(root, "zzco", run({ deps: 1 })).stale, ["the dependency record"]);
  rmSync(root, { recursive: true, force: true });
});

test("after a reset the person is asked again: a declined answer is never replaced by the shared config's permission", () => {
  // The shared config allows writes (a colleague's reason); THIS person had declined; then the record was damaged.
  const root = tree({
    "node_modules/tsx/package.json": "{}",
    "custom/zzco/engagement.json": { defaultOrg: "zzco-qa" },
    "custom/zzco/org/zzco-qa.json": { org: "zzco-qa", alias: "zzco-qa", instanceUrl: "https://x.invalid", writesAllowed: true, writesAllowedReason: "a colleague's sentence" },
    "custom/zzco/org/zzco-dev.json": { org: "zzco-dev", alias: "zzco-dev", instanceUrl: "https://y.invalid", writesAllowed: true, writesAllowedReason: "a colleague's sentence" },
    "custom/zzco/state/setup.json": '{"orgs":{"zzco-qa":{"road":"read-only","class":{"isSandbox":tr',
  });
  const before = gather(root, { machine: false });
  assert.ok(before.recordProblem);
  const aside = resetRecord(root, before);
  assert.match(aside, /setup\.json\.unreadable-/);
  const f = gather(root, { machine: false });
  assert.equal(f.recordProblem, null);
  assert.equal(f.org.road, "pending");
  // Everything else of a finished set-up is there; only the answer is missing.
  const s = stateOf({ ...f, hooks: true, generatedCurrent: true, generated: { staging: [], stale: [] }, org: { ...f.org, measured: SANDBOX, capture: true, captureAgeDays: 1 } }, SIGNED);
  assert.equal(s.state, "write-gate");
  assert.match(s.next.join("\n"), /ask the person/);
  assert.doesNotMatch(s.next.join("\n"), /write:verify|test:run/);
  // Every org of the client is pending, not only the default one.
  assert.equal(JSON.parse(readFileSync(join(root, "custom/zzco/state/setup.json"), "utf8")).orgs["zzco-dev"].road, "pending");
  // An answer given after the reset is kept.
  record(root, "zzco", "zzco-qa", { road: "read-only", roadAt: new Date().toISOString() });
  assert.equal(gather(root, { machine: false }).org.road, "read-only");
  rmSync(root, { recursive: true, force: true });
});

test("a record whose road is not a road is the stop 'setup-record', never 'ready (read-only road)'", () => {
  const root = tree({
    "node_modules/tsx/package.json": "{}",
    "custom/zzco/engagement.json": { defaultOrg: "zzco-qa" },
    "custom/zzco/org/zzco-qa.json": { org: "zzco-qa", alias: "zzco-qa", instanceUrl: "https://x.invalid" },
    "custom/zzco/state/setup.json": { orgs: { "zzco-qa": { road: "nonsense" } } },
  });
  const f = gather(root, { machine: false });
  const s = stateOf({ ...f, hooks: true }, SIGNED);
  assert.equal(s.state, "setup-record");
  assert.match(f.recordProblem, /road/);
  rmSync(root, { recursive: true, force: true });
});
