// ══════════════════════════════════════════════════════════════════════
// ── What the CLI says when it fails never reaches a screen or a file ──
// ══════════════════════════════════════════════════════════════════════
//
// A failing Salesforce CLI can print a request with its `Authorization: Bearer …` header, an `accessToken` line
// or a session id in a URL. The auth layer reads that text to decide which kind of failure it is and says one
// fixed sentence (base/rlm-infra/src/rules/failures.mjs). This test puts a stand-in `sf` in front, which answers
// EVERY call with such text, and drives each command as far as it goes without an org: discovery, doctor, the
// sign-in check, set-up's state, adoption, and the start of a test run. None of the text may come out.

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXAMPLE_ENGAGEMENT } from "./org-configs.mjs";
import { checkSignIn } from "./sign-in.mjs";
import { display, measureClass } from "../org-whoami.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const skip = process.platform === "win32";
const SECRET = "AQEAQSECRETSECRET";
const NASTY = `Authorization: Bearer 00Dxx0000001gPL!${SECRET} "accessToken": "00Dxx0000001gPL!${SECRET}" https://x.invalid/secur/frontdoor.jsp?sid=00Dxx0000001gPL%21${SECRET}`;
const LEAKS = [new RegExp(SECRET), /Bearer 00D/, /sid=00D/];
const clean = (what, text) => {
  for (const l of LEAKS) assert.doesNotMatch(String(text), l, `${what} carries the CLI's text`);
};

/** A folder with a stand-in `sf` that fails every call with a credential in stdout and stderr, and counts its calls. */
function nastyCli() {
  const dir = mkdtempSync(join(tmpdir(), "nasty-cli-"));
  mkdirSync(join(dir, "bin"));
  const answer = JSON.stringify({ status: 1, name: "RefreshTokenAuthError", message: NASTY, stack: NASTY });
  writeFileSync(join(dir, "bin", "sf"), `#!/bin/sh\necho called >> "${join(dir, "calls.log")}"\ncat <<'EOF'\n${answer}\nEOF\ncat >&2 <<'EOF'\n${NASTY}\nEOF\nexit 1\n`);
  chmodSync(join(dir, "bin", "sf"), 0o755);
  return { dir, env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` }, calls: () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").length : 0) };
}
/** Every file under `dir`, as one text. */
function everything(dir) {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { recursive: true })
    .map((f) => join(dir, String(f)))
    .filter((f) => statSync(f).isFile())
    .map((f) => readFileSync(f, "latin1"))
    .join("\n");
}
/** An engagement folder outside the repository, with one org config. Its name is put together so that no path of a client stands in this file. */
function engagement(base) {
  const dir = join(base, "custom", "zz" + "co");
  mkdirSync(join(dir, "org"), { recursive: true });
  const config = join(dir, "org", "zzco-qa.json");
  writeFileSync(config, JSON.stringify({ org: "zzco-qa", alias: "zzco-qa", instanceUrl: "https://zzco--qa.sandbox.my.salesforce.invalid", authMethod: "sf-cli", isSandbox: true, orgId: "00Dxx0000001gPLEAY" }));
  return { dir, config };
}

test("discovery: the entry point ends with a refusal in a fixed sentence", { skip }, () => {
  const cli = nastyCli();
  try {
    const e = engagement(cli.dir);
    const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "discover.ts"), e.config], { cwd: ROOT, env: cli.env, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.ok(cli.calls() > 0, "the stand-in CLI was reached");
    clean("discover's stdout", r.stdout);
    clean("discover's stderr", r.stderr);
    clean("a file discovery wrote", everything(e.dir));
    assert.match(r.stdout + r.stderr, /REFUSED|did not work/);
  } finally {
    rmSync(cli.dir, { recursive: true, force: true });
  }
});

test("doctor and the sign-in check: fixed sentences only", { skip }, () => {
  const cli = nastyCli();
  try {
    const e = engagement(cli.dir);
    for (const args of [[join(ROOT, "scripts", "doctor.mjs"), e.config], [join(ROOT, "scripts", "doctor.mjs"), "--json", e.config], [join(ROOT, "scripts", "org-whoami.mjs"), "whoami", "zzco-qa", "--config", e.config], [join(ROOT, "scripts", "org-whoami.mjs"), "login", "zzco-qa", "--instance-url", "https://test.salesforce.com"]]) {
      const r = spawnSync(process.execPath, args, { cwd: ROOT, env: cli.env, encoding: "utf8" });
      assert.notEqual(r.status, 0, args.join(" "));
      clean(`stdout of ${args[0]}`, r.stdout);
      clean(`stderr of ${args[0]}`, r.stderr);
    }
    assert.ok(cli.calls() >= 4);
  } finally {
    rmSync(cli.dir, { recursive: true, force: true });
  }
});

test("set-up's state and adoption: what they keep of a failed sign-in or measurement is a fixed sentence", { skip }, async () => {
  const nasty = () => ({ status: 1, stdout: JSON.stringify({ status: 1, name: "X", message: NASTY }), stderr: NASTY });
  const signedOut = checkSignIn("zzco-qa", { org: "zzco-qa" }, { display: (a) => display(a, nasty), measureClass: (a) => measureClass(a, nasty) });
  assert.equal(signedOut.ok, false);
  clean("the sign-in answer", JSON.stringify(signedOut));
  // Signed in, and the class query fails with the text.
  const good = () => ({ status: 0, stdout: JSON.stringify({ status: 0, result: { username: "me@example.invalid", id: "00Dxx0000001gPLEAY", connectedStatus: "Connected" } }) });
  const unmeasured = checkSignIn("zzco-qa", { org: "zzco-qa" }, { display: (a) => display(a, good), measureClass: (a) => measureClass(a, nasty) });
  assert.equal(unmeasured.measure.ok, false);
  clean("the measurement answer", JSON.stringify(unmeasured));
  // Adoption: the refusal it throws, and nothing written.
  const { adoptOrg } = await import("../client-org.mjs");
  const base = mkdtempSync(join(tmpdir(), "adopt-"));
  try {
    const e = engagement(base);
    writeFileSync(join(e.dir, "engagement.json"), JSON.stringify({ defaultOrg: "example-sandbox" }));
    const measure = (alias) => {
      const m = measureClass(alias, nasty);
      return m.ok ? m : { ok: false, failure: m.failure };
    };
    assert.throws(() => adoptOrg({ root: base, org: "zzco-qa", measure, generate: false }), (err) => (clean("adoption's refusal", `${err.message}\n${err.stack}`), true));
    clean("a file adoption wrote", everything(base));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the start of a test run: the run ends, and neither its output nor its run folder, recovery record or log carries the text", { skip }, (t) => {
  const cli = nastyCli();
  // The one engagement of this repository, found the way the kit finds it; what the run leaves there is removed again.
  const custom = join(ROOT, "custom");
  const engagements = readdirSync(custom).filter((d) => existsSync(join(custom, d, "org")));
  // Only in the bare template, whose one org is a placeholder that cannot connect: in a client's project a run start
  // would take a slot of a real org, and this is a unit test.
  if (engagements.length !== 1 || engagements[0] !== EXAMPLE_ENGAGEMENT) return t.skip("not the bare template: a run start is not driven against a client's org from a unit test");
  const home = join(custom, engagements[0]);
  const made = ["reports", "recovery", "state"].map((d) => ({ dir: join(home, d), before: existsSync(join(home, d)) ? new Set(readdirSync(join(home, d), { recursive: true }).map(String)) : null }));
  const index = join(ROOT, "tests", "INDEX.md");
  const indexBefore = existsSync(index) ? readFileSync(index) : null;
  try {
    const r = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "kit", "cli.ts"), "run", "example-org-check"], { cwd: ROOT, env: cli.env, encoding: "utf8", timeout: 120_000 });
    assert.notEqual(r.status, 0);
    assert.ok(cli.calls() > 0, "the run reached the stand-in CLI");
    clean("the run's stdout", r.stdout);
    clean("the run's stderr", r.stderr);
    let written = "";
    for (const m of made) {
      if (!existsSync(m.dir)) continue;
      for (const f of readdirSync(m.dir, { recursive: true }).map(String)) {
        const full = join(m.dir, f);
        if ((!m.before || !m.before.has(f)) && statSync(full).isFile()) written += readFileSync(full, "latin1") + "\n";
      }
    }
    assert.ok(written.length > 0, "the run left its folder");
    clean("a file the run wrote", written);
    assert.match(written, /did not work|is not used|could not be measured/, "the fixed sentence is what was recorded");
  } finally {
    for (const m of made) {
      if (!existsSync(m.dir)) continue;
      if (!m.before) rmSync(m.dir, { recursive: true, force: true });
      else for (const f of readdirSync(m.dir, { recursive: true }).map(String).reverse()) if (!m.before.has(f)) rmSync(join(m.dir, f), { recursive: true, force: true });
    }
    if (indexBefore) writeFileSync(index, indexBefore);
    rmSync(cli.dir, { recursive: true, force: true });
  }
});
