// ══════════════════════════════════════════════════════════════════════
// ── Contract: a browser gets its Salesforce session ONE way ───────────
// ══════════════════════════════════════════════════════════════════════
//
// The API token the tool already holds is set as the `sid` cookie on both of the org's hosts
// (`base/rlm-ui-test/src/session/session.ts`, `buildStorageState`). Measured on the QA sandbox on
// 2026-12-02: a record page opens as the first navigation, 12 contexts held on one token with no
// eviction, and no LoginHistory row appeared (SPEC.md, Browser login).
//
// This test keeps a second way from appearing. It scans the source for the forms another way is written
// in, and every hit must be in an allowlist that names its reason:
//
//   chromium.launch( / .newContext(      a browser or a context started at a call site
//   frontdoor.jsp                        a one-click login link navigated to
//   "org", "open"                        the CLI asked for such a link
//   input[name="username"] … .fill(      a login form typed into
//   storageState: "<path>" / storageState({ path   a session kept in a file
//
// Both directions, as the other contract tests here: a hit outside the allowlist fails, and an allowlist
// entry that no longer matches anything fails. Each form is proven against a planted sample. Comment
// lines are skipped. Tests are not scanned.
//
// A tripwire, not a proof: it catches the forms these calls are written in.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCAN_ROOTS = ["base", "scripts", "custom", "kit", "tests"];
const IS_SOURCE = /\.(ts|mjs|cjs|js)$/;
const IS_TEST = /\.test\.(ts|mjs)$/;

const FORMS = {
  launch: { re: /\bchromium\s*\.\s*launch(PersistentContext)?\s*\(|\.newContext\s*\(/, sample: "const b = await chromium.launch({ headless: true });" },
  frontdoor: { re: /goto\([^)]*frontdoor\.jsp|frontdoor\.jsp\?sid=\$\{/, sample: "await page.goto(`${u}/secur/frontdoor.jsp?sid=${t}`);" },
  cliOpen: { re: /["']org["']\s*,\s*["']open["']|\borg open\b.*--url-only/, sample: 'sf(["org", "open", "-o", ORG, "--url-only"])' },
  loginForm: { re: /(username|password|#username|#password)[^\n]*\)\s*\.\s*(fill|type)\s*\(/i, sample: 'await page.locator("#username").fill(user);' },
  stateFile: { re: /storageState\s*:\s*["'`]|storageState\s*\(\s*\{\s*path/, sample: 'await context.storageState({ path: "session.json" });' },
};

/** path → { form: reason }. A file not listed here may contain none of the forms. */
const ALLOWED = {
  "base/rlm-ui-test/src/drivers/lightning.ts": {
    launch: "the label-based driver; its context takes the cookie object built by session.ts",
  },
  "base/rlm-ui-test/src/session/page-session.ts": {
    launch: "the script door; its context takes the cookie object built by session.ts",
  },
  "base/rlm-ui-test/src/session/login-as.ts": {
    launch: "the API's persona session: a headless context starts on the operator's cookie and switches by Login As",
  },
  "scripts/measure-ui-sessions.ts": {
    launch: "the measurement of this very rule: N contexts on the one cookie",
  },
  "scripts/measure-login-as-aura.ts": {
    launch: "the measurement behind `takeOwnSession`: operator contexts on the one cookie at work inside Lightning, a switch from the shared session and one from a session of its own",
  },
  "scripts/measure-login-as-parallel.ts": {
    launch: "the measurement of what a Login As does to the sessions beside it: operator contexts on the one cookie, a switch among them",
  },
  "base/rlm-app/src/services/org-open.ts": {
    cliOpen: "the dashboard's Open Salesforce button: the PERSON'S own Chrome, never a test's browser; the CLI opens it and no address or token is read here (no --url-only)",
  },
  "scripts/lib/machine.mjs": {
    launch: "doctor's check that Chromium starts at all; it opens no org",
  },
};

function sourceFiles() {
  const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "--", ...SCAN_ROOTS], { cwd: ROOT, encoding: "utf-8" });
  return listed.split("\n").filter((f) => f && IS_SOURCE.test(f) && !IS_TEST.test(f));
}

function hitsIn(text) {
  const found = new Set();
  for (const line of text.split("\n")) {
    const code = line.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) continue;
    for (const [form, { re }] of Object.entries(FORMS)) if (re.test(line)) found.add(form);
  }
  return found;
}

test("every form is proven against a planted sample", () => {
  for (const [form, { sample }] of Object.entries(FORMS)) {
    assert.ok(hitsIn(sample).has(form), `the pattern for "${form}" no longer matches its own sample`);
  }
  assert.equal(hitsIn("// await chromium.launch() in a comment").size, 0, "a comment line must not count");
});

test("a browser session starts only where the allowlist says, and only by the cookie", () => {
  const seen = {};
  const unexpected = [];
  for (const file of sourceFiles()) {
    const found = hitsIn(readFileSync(join(ROOT, file), "utf-8"));
    for (const form of found) {
      if (ALLOWED[file]?.[form]) (seen[file] ??= new Set()).add(form);
      else unexpected.push(`${file}: ${form}`);
    }
  }
  assert.deepEqual(unexpected, [], "a browser session is started or signed in outside the one way — use openPageSession or openAuthenticatedSession");
  const stale = [];
  for (const [file, forms] of Object.entries(ALLOWED)) {
    for (const form of Object.keys(forms)) if (!seen[file]?.has(form)) stale.push(`${file}: ${form}`);
  }
  assert.deepEqual(stale, [], "allowlist entries that match nothing — remove them");
});

test("every allowed browser start takes its session from buildStorageState", () => {
  for (const file of ["base/rlm-ui-test/src/session/page-session.ts", "base/rlm-ui-test/src/session/login-as.ts", "scripts/measure-ui-sessions.ts", "scripts/measure-login-as-parallel.ts", "scripts/measure-login-as-aura.ts"]) {
    assert.match(readFileSync(join(ROOT, file), "utf-8"), /buildStorageState\(/, `${file} starts a context without the cookie builder`);
  }
  // The driver receives the object through its options; the two doors that call it build it.
  assert.match(readFileSync(join(ROOT, "base/rlm-ui-test/src/session/open.ts"), "utf-8"), /storageState: buildStorageState\(/);
});
