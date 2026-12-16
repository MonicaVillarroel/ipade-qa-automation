// setup:report: one file for the tool's owner about how set-up went on this machine. It holds no secret: no
// token, no value of a proxy variable (names only), usernames masked to their domain, the home folder as "~".

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHANGES_HEADING, buildReport, fixesIn, mask, mergeReport, proxyNames, reportPath, writeReport } from "./setup-report.mjs";

const ENV = {
  HTTPS_PROXY: "http://jane.doe:Pa55w0rd@proxy.corp.example:8080",
  http_proxy: "http://10.1.2.3:3128",
  NO_PROXY: "localhost,.corp.example",
  npm_config_https_proxy: "http://jane.doe:Pa55w0rd@proxy.corp.example:8080",
  NODE_EXTRA_CA_CERTS: "/Users/jane.doe/certs/corp-root.pem",
  SHELL: "/bin/zsh",
  PATH: "/usr/bin",
};
const HOME = "/Users/jane.doe";
const NASTY = [
  "signed in as jane.doe@client-corp.example (alias qa)",
  'Authorization: Bearer 00Dxx0000001gPL!AQEAQSECRETSECRET.tok',
  '"accessToken": "00Dxx0000001gPL!AQEAQOTHERSECRET"',
  "https://x.my.salesforce.com/secur/frontdoor.jsp?sid=00Dxx0000001gPL%21AQEAQURLSECRET&retURL=/",
  "proxy http://jane.doe:Pa55w0rd@proxy.corp.example:8080 refused",
  "/Users/jane.doe/projects/qa/node_modules missing",
  "org Id 00Dxx0000001gPLEAY",
].join("\n");
const facts = (over = {}) => ({ at: new Date("2026-12-09T15:00:00Z"), os: { platform: "win32", release: "10.0.22631", arch: "x64" }, shell: "/bin/zsh", versions: { node: "v24.1.0", npm: "11.0.0", sf: "@salesforce/cli/2.70.0", git: "2.47.0" }, machine: [{ id: "browser", level: "fail", text: "the test browser is not installed" }], state: NASTY, doctor: NASTY, failed: { command: `npm run org:login -- qa  # ${NASTY}`, exit: 1 }, env: ENV, home: HOME, ...over });

test("nothing secret is in the report: no token, no proxy value, no whole username, no home folder", () => {
  const text = buildReport(facts());
  for (const secret of [/AQEAQ/, /Pa55w0rd/, /jane\.doe/, /proxy\.corp\.example/, /10\.1\.2\.3/, /corp-root\.pem/, /Bearer 00D/, /sid=00D/]) assert.doesNotMatch(text, secret);
  // What is not secret stays, and the report says which is which.
  assert.match(text, /…@client-corp\.example/);
  assert.match(text, /00Dxx0000001gPLEAY/);
  assert.match(text, /org Ids are kept/i);
  assert.match(text, /win32[\s\S]*10\.0\.22631/);
  assert.match(text, /npm run org:login -- qa[\s\S]*exit 1/);
});

test("proxy variables are reported by NAME, set or not, in either case; never by value", () => {
  const names = proxyNames(ENV);
  assert.deepEqual(names.filter((n) => n.set).map((n) => n.name).sort(), ["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "NO_PROXY", "http_proxy", "npm_config_https_proxy"].sort());
  assert.ok(names.some((n) => n.name === "HTTP_PROXY" && !n.set));
  for (const n of names) assert.deepEqual(Object.keys(n).sort(), ["name", "set"]);
  const text = buildReport(facts());
  assert.match(text, /HTTPS_PROXY\s*\|\s*set/);
  assert.match(text, /ALL_PROXY\s*\|\s*not set/);
});

test("the mask: tokens, session ids, credentials in URLs, usernames, the home folder, and the values of the proxy variables", () => {
  const out = mask(NASTY, { env: ENV, home: HOME });
  for (const secret of [/AQEAQ/, /Pa55w0rd/, /jane\.doe/]) assert.doesNotMatch(out, secret);
  assert.match(out, /~\/projects\/qa/);
  assert.equal(mask("nothing here", { env: {}, home: "" }), "nothing here");
  assert.equal(mask(undefined, { env: {}, home: "" }), "");
});

test("what Claude wrote under 'What I had to change' survives a new report, and its entries are counted", () => {
  const first = buildReport(facts());
  assert.equal(fixesIn(first), 0);
  const edited = `${first.trimEnd()}\n\n### 1. Step 3: the test browser\n\nwrong: the download was blocked\nfix: HTTPS_PROXY for the session\n\n### 2. Step 6: sign-in\n\nfix: --browser chrome\n`;
  const again = mergeReport(edited, buildReport(facts({ versions: { node: "v24.2.0", npm: "11.0.0", sf: "x", git: "y" } })));
  assert.match(again, /v24\.2\.0/);
  assert.doesNotMatch(again, /v24\.1\.0/);
  assert.match(again, /### 1\. Step 3: the test browser[\s\S]*### 2\. Step 6: sign-in/);
  assert.equal(again.split(CHANGES_HEADING).length, 2, "the section stands once");
  assert.equal(fixesIn(again), 2);
});

test("the file goes where git does not take it: the client's local folder, or the root's ignored name before there is a client", () => {
  const root = mkdtempSync(join(tmpdir(), "setup-report-"));
  try {
    assert.equal(reportPath(root, null), join(root, "setup-report.md"));
    assert.equal(reportPath(root, "zzco"), join(root, "custom", "zzco", "local", "setup-report.md"));
    mkdirSync(join(root, "custom", "zzco"), { recursive: true });
    const p = writeReport(root, "zzco", facts());
    assert.equal(p.fixes, 0);
    writeFileSync(p.path, `${readFileSync(p.path, "utf8")}\n### 1. something\n`);
    assert.equal(writeReport(root, "zzco", facts()).fixes, 1);
    assert.doesNotMatch(readFileSync(p.path, "utf8"), /AQEAQ|Pa55w0rd/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
