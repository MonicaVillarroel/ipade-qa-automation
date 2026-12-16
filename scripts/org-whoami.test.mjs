// org:whoami and org:login print an allowlist on success and one of a few fixed sentences on failure.
// Whatever the CLI answers or complains about, no credential leaves the process.

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWED, FAILURES, SAFE_ALIAS, againstConfig, allowlisted, display, failureOf, measureClass } from "./org-whoami.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Made-up values in the shapes real ones take. The credentials are the things under test.
const TOKEN = "00Dxx0000001gPL!AQEAQMadeUpTokenValue.ForTheTest_0123456789";
const BEARER = "eyJhbGciOiJSUzI1NiJ9.MadeUpOpaqueCredential.ForTheTestOnly";
const ENCODED = "00Dxx0000001gPL%21AQEAQMadeUpUrlEncodedSession";
const SECRETS = [TOKEN, BEARER, ENCODED, "MadeUpOpaqueCredential", "5Aep861MadeUpRefresh", "made-up-password"];
const NASTY =
  `Error (1): request failed\nAuthorization: Bearer ${BEARER}\naccessToken: Bearer ${BEARER}\n` +
  `GET https://example.invalid/secur/frontdoor.jsp?sid=${ENCODED}\n"accessToken": "${TOKEN}"\nrefresh 5Aep861MadeUpRefresh password made-up-password\n`;
const ANSWER = {
  status: 0,
  result: {
    id: "00Dxx0000001gPLEAY",
    apiVersion: "68.0",
    accessToken: TOKEN,
    instanceUrl: "https://example--qa.sandbox.my.salesforce.invalid",
    username: "tester@example.invalid",
    clientId: "PlatformCLI",
    connectedStatus: "Connected",
    alias: "example-qa",
    sfdxAuthUrl: "force://PlatformCLI::5Aep861MadeUpRefresh@example--qa.sandbox.my.salesforce.invalid",
    password: "made-up-password",
    somethingNew: { nested: TOKEN },
  },
};
const clean = (text) => SECRETS.forEach((s) => assert.ok(!String(text).includes(s), `a credential came out: ${s}`));

test("success: only the allowlisted fields come out, each in its own shape", () => {
  const r = allowlisted(ANSWER);
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.facts).sort(), ALLOWED.map(([k]) => k).sort());
  clean(JSON.stringify(r));
  // A credential placed INSIDE an allowlisted field is not printed: the value is not in the field's shape.
  const planted = allowlisted({ status: 0, result: { ...ANSWER.result, username: `Bearer ${BEARER}`, alias: TOKEN, instanceUrl: `https://example.invalid/?sid=${ENCODED}`, connectedStatus: `Connected ${TOKEN}` } });
  assert.deepEqual(Object.keys(planted.facts).sort(), ["apiVersion", "id"]);
  clean(JSON.stringify(planted));
});

test("failure: the CLI's text chooses one fixed sentence and is never passed on", () => {
  const cases = [
    [{ notFound: true }, "cli-missing"],
    [{ error: { code: "ENOENT", message: NASTY } }, "cli-missing"],
    [{ status: 1, stderr: `No authorization information found for x.\n${NASTY}` }, "not-signed-in"],
    [{ status: 1, stderr: `NamedOrgNotFound: ${NASTY}` }, "not-signed-in"],
    [{ status: 1, stdout: `{"name":"RefreshTokenAuthError","message":"expired access/refresh token ${TOKEN}"}` }, "expired"],
    [{ status: 1, stderr: `getaddrinfo ENOTFOUND test.salesforce.com ${NASTY}` }, "network"],
    [{ status: 1, stderr: `DomainNotFoundError ${NASTY}` }, "address"],
    [{ status: 1, error: { code: "ETIMEDOUT", message: NASTY } }, "timed-out"],
    [{ status: 1, stderr: NASTY }, "other"],
    [undefined, "other"],
  ];
  for (const [r, want] of cases) assert.equal(failureOf(r), want, JSON.stringify(r)?.slice(0, 60));
  for (const sentence of Object.values(FAILURES)) clean(sentence);
  // Through the functions a command calls: the result carries a category, never text.
  const viaDisplay = display("x", () => ({ status: 1, stdout: "not json", stderr: NASTY }));
  assert.deepEqual(viaDisplay, { ok: false, failure: "other" });
  const viaJson = allowlisted({ status: 1, name: "NamedOrgNotFoundError", message: NASTY });
  assert.deepEqual(viaJson, { ok: false, failure: "not-signed-in" });
  clean(JSON.stringify([viaDisplay, viaJson, measureClass("x", () => ({ status: 1, stdout: NASTY, stderr: NASTY }))]));
});

test("an answer whose status is not Connected is not a sign-in", () => {
  const expired = display("x", () => ({ status: 0, stdout: JSON.stringify({ status: 0, result: { ...ANSWER.result, connectedStatus: "RefreshTokenAuthError" } }) }));
  assert.equal(expired.ok, false);
  assert.equal(expired.failure, "expired");
  assert.equal(display("x", () => ({ status: 0, stdout: JSON.stringify(ANSWER) })).ok, true);
  assert.equal(display("x", () => ({ notFound: true, status: 1 })).failure, "cli-missing", "a missing CLI is 'install', not 'sign in'");
});

test("the org's class is measured from one query; a strange answer is a failure, not a class", () => {
  const answer = (row) => () => ({ status: 0, stdout: JSON.stringify({ status: 0, result: { records: [row] } }) });
  const now = new Date("2026-12-09T12:00:00Z");
  assert.equal(measureClass("x", answer({ IsSandbox: true, OrganizationType: "Enterprise Edition", TrialExpirationDate: null }), now).class, "sandbox");
  assert.equal(measureClass("x", answer({ IsSandbox: false, OrganizationType: "Enterprise Edition", TrialExpirationDate: "2027-01-31T00:00:00.000+0000" }), now).class, "trial");
  assert.equal(measureClass("x", answer({ IsSandbox: false, OrganizationType: "Enterprise Edition", TrialExpirationDate: null }), now).class, "other");
  assert.equal(measureClass("x", answer({ IsSandbox: false, TrialExpirationDate: "2027-02-31" }), now).class, "other", "an impossible date is no trial");
  assert.equal(measureClass("x", answer({ OrganizationType: "x" }), now).ok, false);
  assert.equal(measureClass("x", () => ({ status: 0, stdout: JSON.stringify({ status: 0, result: { records: [] } }) }), now).ok, false);
});

test("end to end with a failing CLI: stdout and stderr of org:login and org:whoami carry no credential", { skip: process.platform === "win32" && "a POSIX shell script stands in for the CLI" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whoami-cli-"));
  try {
    mkdirSync(join(dir, "bin"));
    // A stand-in `sf` that fails the way a real one can: its complaint holds credentials in three shapes.
    writeFileSync(join(dir, "bin", "sf"), `#!/bin/sh\ncat <<'EOT' >&2\n${NASTY}EOT\ncat <<'EOT'\n${NASTY}EOT\nexit 1\n`);
    chmodSync(join(dir, "bin", "sf"), 0o755);
    const env = { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin:${dirname(process.execPath)}` };
    for (const args of [["whoami", "some-alias"], ["login", "some-alias", "--instance-url", "https://test.salesforce.com"]]) {
      const r = spawnSync(process.execPath, ["scripts/org-whoami.mjs", ...args], { cwd: ROOT, env, encoding: "utf8" });
      assert.equal(r.status, 1, args.join(" "));
      clean(r.stdout + r.stderr);
      assert.match(r.stderr, /the Salesforce CLI failed; run it yourself in a terminal/, args.join(" "));
    }
    // And with no CLI at all: the install sentence, not the sign-in one.
    const none = spawnSync(process.execPath, ["scripts/org-whoami.mjs", "whoami", "some-alias"], { cwd: ROOT, env: { ...process.env, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    assert.match(none.stderr, /the Salesforce CLI is not installed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the sign-in is compared with the config by org Id, in either length", () => {
  const facts = allowlisted(ANSWER).facts;
  assert.equal(againstConfig(facts, { org: "example-qa", orgId: "00Dxx0000001gPLEAY" }).verdict, "same");
  assert.equal(againstConfig(facts, { org: "example-qa", orgId: "00Dxx0000001gPL" }).verdict, "same");
  assert.equal(againstConfig(facts, { org: "example-qa", orgId: "00Dyy0000009zzzEAA" }).verdict, "other");
  assert.equal(againstConfig(facts, { org: "example-qa" }).verdict, "no-id");
  assert.equal(againstConfig(facts, undefined).verdict, "unreadable");
});

test("an alias that could act on a command line is refused", () => {
  for (const ok of ["example-qa", "a", "qa.user@example.invalid", "org_1+x"]) assert.ok(SAFE_ALIAS.test(ok), ok);
  for (const bad of ["", "a b", "a;rm", "$(x)", "-x", "a|b", "a&b", "x".repeat(81)]) assert.ok(!SAFE_ALIAS.test(bad), bad);
});

// ── The command itself fails when the class was not measured ───────────────────────────────────────────────────

test("org:whoami ends non-zero when the sign-in works and the class query fails; and zero for a measured sandbox", { skip: process.platform === "win32" }, async () => {
  const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { delimiter, join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const dir = mkdtempSync(join(tmpdir(), "whoami-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "display.json"), JSON.stringify({ status: 0, result: { username: "me@example.invalid", id: "00Dxx0000001gPLEAY", connectedStatus: "Connected" } }));
    writeFileSync(join(dir, "bin", "sf"), `#!/bin/sh\ncase "$1 $2" in\n  "org display") cat "${join(dir, "display.json")}" ;;\n  "data query") cat "${join(dir, "query.json")}" ;;\nesac\n`);
    chmodSync(join(dir, "bin", "sf"), 0o755);
    const run = () => spawnSync(process.execPath, [fileURLToPath(new URL("./org-whoami.mjs", import.meta.url)), "whoami", "some-alias"], { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` } });
    writeFileSync(join(dir, "query.json"), JSON.stringify({ status: 1, name: "X", message: "expired access/refresh token" }));
    const failed = run();
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /class\s+NOT MEASURED/);
    writeFileSync(join(dir, "query.json"), JSON.stringify({ status: 0, result: { records: [{ Id: "00Dxx0000001gPLEAY", IsSandbox: true, OrganizationType: "Enterprise Edition", TrialExpirationDate: null }] } }));
    const sandbox = run();
    assert.equal(sandbox.status, 0, sandbox.stdout + sandbox.stderr);
    assert.match(sandbox.stdout, /class\s+sandbox/);
    // Production: measured, and refused.
    writeFileSync(join(dir, "query.json"), JSON.stringify({ status: 0, result: { records: [{ Id: "00Dxx0000001gPLEAY", IsSandbox: false, OrganizationType: "Enterprise Edition", TrialExpirationDate: null }] } }));
    assert.equal(run().status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
