// ══════════════════════════════════════════════════════════════════════
// ── Every way to an org goes through the gated connection ─────────────
// ══════════════════════════════════════════════════════════════════════
//
// The org-use gate is inside `OrgConnection` (requests) and `ConnectionFactory` (credentials). That holds only
// while nothing reaches an org another way. This test LISTS every site in the tool's code that could: a
// connection constructed by hand, a direct HTTP call to an org, a CLI call that reads an org's data, a
// credential taken from a strategy that did not come from the factory, a stand-in injected outside a test.
// Each must be the gate's own home or be on the short list below with its reason. A new site fails the test
// until someone decides where it belongs; an entry that no longer matches anything fails it too.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CONNECTION = "base/rlm-infra/src/connect/connection.ts";
const FACTORY = "base/rlm-infra/src/connect/factory.ts";

/** The forms a way past the gate can take, each proven on a planted sample below. */
export const FORMS = {
  newConnection: /new OrgConnection\(/,
  directHttp: /(?:\bfetch|fetchFn)\(\s*[`"'][^`"']*(?:\/services\/|frontdoor\.jsp)|(?:\bfetch|fetchFn)\(\s*`\$\{[^}]*(?:instanceUrl|loginUrl|origin|base)\}/,
  cliData: /"data",\s*"query"|"sobject",\s*"describe"|"api",\s*"request"|"apex",\s*"run"/,
  bareStrategy: /new (?:SfCliAuth|ExternalClientAppAuth)\(/,
  standIn: /gateStandIn|new ConnectionFactory\([^)]*\b(?:build|buildFor|fetchFn)\b|new OrgConnection\([^,()]+,[^,()]+,[^,()]+,\s*[^)\s]/,
};

/** Where each form may stand outside tests, and why. Nothing else may. */
const ALLOWED = [
  { file: CONNECTION, forms: ["directHttp", "standIn"], reason: "HOME of the gate: `requestOnce` (behind it), the classification question itself, and the identity question (userinfo), which reads no org data" },
  { file: FACTORY, forms: ["newConnection", "bareStrategy", "standIn"], reason: "HOME: the one place a connection and its strategy are made; the strategy it hands out is the gated one" },
  { file: "base/rlm-infra/src/connect/identity.ts", forms: ["directHttp"], reason: "the identity questions (whose token is this): userinfo and the user's own row; they are how a token is held to its org, before the gate" },
  { file: "base/rlm-infra/src/connect/eca.ts", forms: ["directHttp"], reason: "the OAuth token request: authentication, no org data" },
  { file: "base/rlm-infra/src/connect/login-as.ts", forms: ["directHttp"], reason: "looks up the persona's user with the OPERATOR's token, which it takes from the factory's gated strategy: the gate has passed before this line can run" },
  { file: "scripts/verify-auth.ts", forms: ["newConnection", "bareStrategy"], reason: "probes each declared auth path on its own strategy; every request still leaves through OrgConnection, so through the gate" },
  { file: "scripts/measure-ui-sessions.ts", forms: ["directHttp"], reason: "revokes the browser sessions the measurement itself opened (an OAuth endpoint), with a token from the factory's gated strategy" },
  { file: "scripts/org-whoami.mjs", forms: ["cliData"], reason: "the classification question itself, asked through the CLI before the engine is installed: one row of Organization" },
];

const isTest = (f) => /\.test\.(ts|mjs)$|(^|\/)test-support\.ts$/.test(f);
const tracked = () =>
  execFileSync("git", ["ls-files", "--", "base", "kit", "scripts", "custom"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => /\.(ts|mjs|js|cjs)$/.test(f) && !/\.d\.m?ts$/.test(f) && !f.includes("/public/") && !f.startsWith("custom/_examples/"));
const codeLines = (file) =>
  readFileSync(`${ROOT}/${file}`, "utf8")
    .split("\n")
    .map((text, i) => ({ text, line: i + 1 }))
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l.text));

test("each form is proven on a planted sample, and a plain line is clean", () => {
  const planted = {
    newConnection: "const conn = new OrgConnection(profile, strategy);",
    directHttp: "const res = await fetch(`${creds.instanceUrl}/services/data/v66.0/query?q=x`, {",
    cliData: 'run("sf", ["data", "query", "--query", soql, "--target-org", alias]);',
    bareStrategy: "const auth = new SfCliAuth(profile.alias);",
    standIn: "new OrgConnection(profile, strategy, log, myFetch)",
  };
  for (const [form, sample] of Object.entries(planted)) assert.match(sample, FORMS[form], form);
  assert.match('await fetchFn("https://x.my.salesforce.com/services/oauth2/userinfo")', FORMS.directHttp);
  assert.match("new ConnectionFactory(undefined, { build: () => fake })", FORMS.standIn);
  assert.match("new OrgConnection(p, a, undefined, f, { gateStandIn: true })", FORMS.standIn);
  for (const clean of ["const { conn } = new ConnectionFactory(log).get(profile);", "new OrgConnection(profile, strategy)", "new ConnectionFactory(undefined, { loginAs: minter })", "await conn.query(soql)", 'await fetch(`http://127.0.0.1:${port}/api/health`)']) {
    for (const [form, re] of Object.entries(FORMS)) if (form !== "newConnection") assert.doesNotMatch(clean, re, `${form}: ${clean}`);
  }
});

test("every site that could reach an org past the gate is the gate's home or on the list, with its reason", () => {
  const files = tracked();
  assert.ok(files.length > 300, `expected the whole tool, saw ${files.length} files`);
  const hits = [];
  for (const file of files.filter((f) => !isTest(f))) {
    for (const l of codeLines(file)) for (const [form, re] of Object.entries(FORMS)) if (re.test(l.text)) hits.push({ file, form, line: l.line, text: l.text.trim().slice(0, 110) });
  }
  const allowed = (h) => ALLOWED.some((a) => a.file === h.file && a.forms.includes(h.form));
  assert.deepEqual(hits.filter((h) => !allowed(h)).map((h) => `${h.file}:${h.line}  [${h.form}]  ${h.text}`), [], "these reach an org, or could, without passing the gate's homes: route them through ConnectionFactory and OrgConnection, or add them to ALLOWED with the reason");
  const stale = ALLOWED.flatMap((a) => a.forms.filter((form) => !hits.some((h) => h.file === a.file && h.form === form)).map((form) => `${a.file} — ${form}`));
  assert.deepEqual(stale, [], "these entries match nothing any more: remove them");
  for (const a of ALLOWED) assert.ok(a.reason.length > 30, a.file);
});

test("inside the connection, the gate stands before the request, and nothing but the three named calls uses the transport", () => {
  const text = readFileSync(`${ROOT}/${CONNECTION}`, "utf8");
  const once = text.slice(text.indexOf("  private async requestOnce("));
  const gate = once.indexOf("await this.assertUsable(creds);");
  assert.ok(gate > 0 && gate < once.indexOf("this.fetchFn(url"), "the gate is asked before the request is sent");
  assert.ok(gate < once.indexOf("await this.apiVersion()"), "and before the API version is discovered");
  assert.ok(once.indexOf("await this.proveOrg(creds);") < gate, "after the token was held to its org");
  // The transport is called in three places: the question, the request, the identity answer.
  const calls = text.split("\n").filter((l) => /this\.fetchFn\(/.test(l) && !/^\s*(\/\/|\*)/.test(l));
  assert.equal(calls.length, 3, calls.join("\n"));
  // The gate is not conditional on anything but the stand-in.
  assert.match(text, /async assertUsable\(creds: OrgCredentials\): Promise<void> \{\n    if \(this\.opts\.gateStandIn !== true && this\.fetchFn !== fetch\) return;/);
});

test("the factory hands a caller the gated strategy unless it was given a stand-in", () => {
  const text = readFileSync(`${ROOT}/${FACTORY}`, "utf8");
  assert.match(text, /strategy: standIn \|\| strategy instanceof LoginAsAuth \? strategy : gatedStrategy\(strategy, conn\)/);
  assert.match(text, /operator: this\.get\(profile\)\.strategy,/, "a persona stands on the operator's gated strategy");
  assert.match(text, /await conn\.assertUsable\(creds\);/);
});
