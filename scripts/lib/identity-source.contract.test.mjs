// ══════════════════════════════════════════════════════════════════════
// ── Contract: identity is decided in ONE place ────────────────────────
// ══════════════════════════════════════════════════════════════════════
//
// `ConnectionFactory` (rlm-infra/connect) is where the tool decides WHO connects to an org. It existed
// for a long time with no production caller: twelve call sites had copied the same line instead —
// `new OrgConnection(profile, new SfCliAuth(profile.alias))` — and the copy cost nothing while there
// was one identity, because twelve copies of one decision give one answer. It starts costing the day a
// second identity exists: every copy is then a place where a run can proceed as the wrong user and no
// check downstream can tell, because the request never passed through the place that checks.
//
// This test keeps the thirteenth copy from appearing. It scans the source for the FOUR ways a caller
// can reach an org without the factory, and every hit must be in an allowlist that names its reason:
//
//   new SfCliAuth(                  a strategy built by hand
//   new ExternalClientAppAuth(      the other strategy, built by hand
//   new OrgConnection(              a connection over a homemade strategy
//   a quoted "--target-org" / "-o"  an `sf` spawn that carries an alias — the worst of the four, because
//                                   the CLI supplies the identity itself and nothing in the tool sees it
//
// ── Both directions, or the guard is weaker than it reads ──
//
// A hit outside the allowlist fails — that is the guard. An allowlist entry that no longer matches
// anything ALSO fails: a stale exception is a door left open under a sign that says it is closed.
// And each form is planted as a synthetic sample and must be flagged, so a regex that quietly stopped
// matching cannot pass — the same rule every tier of the leak gate obeys (PROVEN, never silently absent).
//
// ── What it is, honestly ──
//
// A tripwire, not a proof. It catches the form these calls are WRITTEN in. An alias smuggled through a
// variable rather than a quoted literal passes; so does anything a reviewer waves through. It exists
// so the ordinary way of adding a script — copy the neighbour — goes red instead of quietly forking
// the identity decision again.
//
// `.mjs`, and scanned with `git ls-files --cached --others --exclude-standard`, for the reasons the
// leak gate gives: an ESM test can see both `base/` and `scripts/`, and a scan of TRACKED files only
// cannot see the violation in the commit that introduces it.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCAN_ROOTS = ["base", "scripts", "custom"];
const IS_SOURCE = /\.(ts|mjs|cjs|js)$/;
const IS_TEST = /\.test\.(ts|mjs)$/;

/** The four forms. Keyed so an allowlist entry can name exactly which ones it is entitled to. */
export const FORMS = {
  sfCli: { re: /\bnew SfCliAuth\(/, label: "a strategy built by hand (SfCliAuth)" },
  eca: { re: /\bnew ExternalClientAppAuth\(/, label: "a strategy built by hand (ExternalClientAppAuth)" },
  conn: { re: /\bnew OrgConnection\(/, label: "a connection over a homemade strategy (OrgConnection)" },
  aliasFlag: { re: /["'](?:--target-org|-o)["']/, label: "an sf spawn carrying an alias (quoted --target-org / -o)" },
};

/**
 * Every place allowed to bypass the factory, with the reason it may. A reason is not decoration: the
 * next reader decides whether the exception still holds by reading it, and an entry without one is a
 * permission nobody can revoke because nobody knows what it was for.
 */
export const ALLOWED = [
  {
    file: "base/rlm-app/src/services/org-open.ts",
    forms: ["aliasFlag"],
    reason: "Open Salesforce for a person: `sf org open` for the active org's alias. It makes no connection and reads no token; the CLI hands a single-use address to the browser",
  },
  {
    file: "base/rlm-infra/src/connect/factory.ts",
    forms: ["sfCli", "eca", "conn"],
    reason: "HOME — the one place identity is decided; the strategies and the connection are built here",
  },
  {
    file: "base/rlm-infra/src/connect/sf-cli.ts",
    forms: ["aliasFlag"],
    reason: "HOME — the strategy that spawns `sf org display` for an alias; the flag has to be written somewhere",
  },
  {
    file: "scripts/verify-auth.ts",
    forms: ["sfCli", "eca", "conn"],
    reason: "compares the auth METHODS an org declares, so it builds each strategy — and a connection over each — on purpose",
  },
  {
    file: "scripts/org-add.ts",
    forms: ["aliasFlag"],
    reason:
      "onboarding: asks the CLI what the alias IS (instance, username) before any org config exists, in order to " +
      "write that config — metadata about the alias, never a data request under it. Its connection comes from the " +
      "factory now (rlm-infra/org-config/add.ts), shared with the UI's Add sandbox",
  },
  {
    file: "scripts/org-whoami.mjs",
    forms: ["aliasFlag"],
    reason:
      "asks the CLI who is signed in under an alias, runs before `npm ci` (so it cannot import the engine), and exists " +
      "to keep the CLI's answer OFF the screen: it prints an allowlist of non-secret fields and never the token. " +
      "Its one data request under the alias is the single row of Organization that says what kind of org it is; doctor and setup:state ask through it",
  },
  {
    file: "base/rlm-runtime/src/test-support.ts",
    forms: ["conn"],
    reason: "builds a connection over a FAKE strategy and a fake fetch for tests; no identity is decided",
  },
];

/** Tracked AND untracked source under the scan roots — the same reach the leak gate has. */
function sourceFiles() {
  const out = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...SCAN_ROOTS],
    { cwd: ROOT, encoding: "utf-8" },
  );
  return out
    .split("\n")
    .filter((f) => f && IS_SOURCE.test(f) && !IS_TEST.test(f))
    .sort();
}

/** The forms one line of source matches. Pure — this is what the planted samples exercise. */
export function classifyLine(line) {
  return Object.entries(FORMS)
    .filter(([, form]) => form.re.test(line))
    .map(([key]) => key);
}

/** Every `{ file, line, form }` in the scanned tree. */
function scan(files) {
  const hits = [];
  for (const file of files) {
    const lines = readFileSync(join(ROOT, file), "utf-8").split("\n");
    lines.forEach((text, i) => {
      for (const form of classifyLine(text)) hits.push({ file, line: i + 1, form });
    });
  }
  return hits;
}

const allowedFor = (file) => ALLOWED.find((a) => a.file === file);

// ── The scan scanned something. A tripwire over zero files is the leak gate's Tier-1e failure again. ──

test("identity — the scan reaches both homes, so an empty result could never read as clean", () => {
  const files = sourceFiles();
  for (const home of ["base/rlm-infra/src/connect/factory.ts", "base/rlm-infra/src/connect/sf-cli.ts"]) {
    assert.ok(files.includes(home), `${home} must be in the scanned set; the walker is broken if it is not`);
  }
  assert.ok(files.length > 50, `expected the whole source tree, saw ${files.length} files`);
});

// ── The guard: every bypass is in the allowlist, for THAT form ──

test("identity — every way past ConnectionFactory is an allowlisted file with a stated reason", () => {
  const violations = scan(sourceFiles()).filter((h) => {
    const entry = allowedFor(h.file);
    return !entry || !entry.forms.includes(h.form);
  });
  assert.deepEqual(
    violations,
    [],
    "\n\nidentity is decided in ConnectionFactory (rlm-infra/connect). These lines decide it somewhere else:\n" +
      violations.map((v) => `  ${v.file}:${v.line}  —  ${FORMS[v.form].label}`).join("\n") +
      "\n\nRoute the call through `new ConnectionFactory().get(profile)` — it returns { conn, strategy }." +
      "\nIf this file genuinely must bypass the factory, add it to ALLOWED in this test WITH the reason.\n",
  );
});

// ── The reverse: an exception that matches nothing is a door left open under a sign ──

test("identity — every allowlist entry still matches, for every form it claims (a stale exception fails)", () => {
  const hits = scan(sourceFiles());
  const stale = [];
  for (const entry of ALLOWED) {
    for (const form of entry.forms) {
      if (!hits.some((h) => h.file === entry.file && h.form === form)) stale.push(`${entry.file}  —  ${form}`);
    }
  }
  assert.deepEqual(
    stale,
    [],
    "\n\nThese allowlist entries no longer match anything — remove them, or the guard is weaker than it reads:\n" +
      stale.map((s) => `  ${s}`).join("\n") +
      "\n",
  );
});

// ── Negative controls: each form flags its own planted sample ──
//
// The samples are ASSEMBLED at run time so this file never contains the forms it hunts, and so a test
// that is excluded from the scan by its suffix still cannot pass on a regex that matches nothing.

test("identity — each of the four forms is PROVEN against a planted sample, and a plain line is clean", () => {
  const planted = {
    sfCli: `const auth = new ${"SfCli"}Auth(profile.alias);`,
    eca: `return new ${"ExternalClientApp"}Auth(profile.externalClientApp);`,
    conn: `const conn = new ${"Org"}Connection(profile, strategy);`,
    aliasFlag: `spawnCli("sf", ["org", "display", ${'"'}--target-org${'"'}, alias]);`,
  };
  for (const [form, line] of Object.entries(planted)) {
    assert.deepEqual(classifyLine(line), [form], `form "${form}" must flag its own sample: ${line}`);
  }
  // The short flag too — doctor writes it that way, and a regex that only knew the long form would
  // pass doctor by accident rather than by allowlist.
  assert.deepEqual(classifyLine(`spawnCli("sf", ["org", "display", ${'"'}-o${'"'}, alias]);`), ["aliasFlag"]);

  // The positive half of a negative control: an ordinary line matches NOTHING, so a form that answered
  // "yes" to everything (and would route every file to the allowlist) could not pass.
  assert.deepEqual(classifyLine(`const conn = new ConnectionFactory().get(profile).conn;`), []);
  assert.deepEqual(classifyLine(`// exec("sf org display --target-org " + alias) would make an alias a shell string`), []);
});

// ── The literal count the plan asked for, stated once so a reader need not derive it ──

// Was three: `org:add` built its own strategy until adding an org moved to rlm-infra/org-config/add.ts,
// which takes its connection from the factory. A count that only ever goes down is the point.
test("identity — `new SfCliAuth(` survives in exactly two files outside tests: the home and one exception", () => {
  const files = new Set(scan(sourceFiles()).filter((h) => h.form === "sfCli").map((h) => h.file));
  assert.deepEqual([...files].sort(), ["base/rlm-infra/src/connect/factory.ts", "scripts/verify-auth.ts"]);
});
