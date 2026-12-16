// ══════════════════════════════════════════════════════════════════════
// ── Contract: the architecture's own rules, held by a gate rather than by habit ──
// ══════════════════════════════════════════════════════════════════════
//
// `dep:law` holds the tiers: which module may import which. It cannot see four things a review of this
// platform found drifting, each of them a rule stated somewhere and held by nobody:
//
//   1. PUBLIC SURFACE — a module is reached through its `index.ts`. tsconfig maps `@rlm/x/*` for every
//      module, so `@rlm/runtime/create-form` compiled and silently made an internal file a dependency of a
//      script; the module's surface then said nothing about what others relied on.
//   2. MUTATIONS — a request that changes an org (POST, PATCH, PUT, DELETE) is written in `WriteSession`
//      (rlm-runtime/write.ts), behind the write gate, the ledger and the delete guard. Anywhere else it is a
//      write none of those see.
//   3. ONE READING OF A REQUEST — every door that starts a run (`executeRun`, `runBulkSweep`, `runQuoteFlow`)
//      reads its request through the shared normalizer (`commands.ts`). Doors once read the same request
//      their own way: `address` against `quoteAddress`, a quantity checked on one door only.
//   4. THE BROWSER CALLS WHAT THE SERVER SERVES — the dashboard's scripts sit outside the dependency graph, so
//      no gate saw a page keep calling a route that had been removed (`/api/ui/bulk/finish` was deleted the
//      moment UI Bulk moved server-side; only a careful search found every caller).
//
// Two review items are held by TESTS, not by this file: the inline etalon and the offline compare reaching
// one decision on one fixture (rlm-run `compare-policy.test.ts`, "context parity"), and artifact writes going
// through their stores (`artifact-store.contract.test.mjs`). One is NOT held, said here rather than implied:
// that a UI step asserts what its API twin asserts — the steps share their checks by several routes (the
// twin's `verify`, a shared `verify*` function), and a static rule over that would pass for the wrong reason.
//
// Same discipline as the other contract tests: a hit outside the allowlist fails, a stale allowlist entry
// fails, every form is PROVEN on a planted sample (assembled at run time, so this file holds none of the
// forms it hunts), and comment lines are skipped — the prose here names all of these constantly.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const IS_SOURCE = /\.(ts|mjs|cjs|js)$/;
const IS_TEST = /\.test\.(ts|mjs)$/;
const isCommentLine = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

function tracked(roots) {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...roots], {
    cwd: ROOT,
    encoding: "utf-8",
  })
    .split("\n")
    .filter((f) => f && IS_SOURCE.test(f))
    .sort();
}
const read = (file) => readFileSync(join(ROOT, file), "utf-8");
const codeLines = (file) =>
  read(file)
    .split("\n")
    .map((text, i) => ({ text, line: i + 1 }))
    .filter((l) => !isCommentLine(l.text));

/** Both directions of an allowlist: every hit is allowed, and every allowance still has a hit. */
function judge(hits, allowed, what) {
  const violations = hits.filter((h) => !allowed.some((a) => a.file === h.file));
  const stale = allowed.filter((a) => !hits.some((h) => h.file === a.file)).map((a) => a.file);
  assert.deepEqual(violations.map((v) => `${v.file}:${v.line}  ${v.text.trim().slice(0, 100)}`), [], `\n\n${what}\n`);
  assert.deepEqual(stale, [], "\n\nThese allowlist entries no longer match anything — remove them.\n");
}

// ══ 1. Public surface ══

/** A module reached past its index: `@rlm/<module>/<anything>`. */
export const DEEP_IMPORT = /(?:from\s+|import\s*\(\s*)["']@rlm\/[a-z-]+\/[^"']+["']/;

const DEEP_ALLOWED = [
  {
    file: "scripts/measure-login-as-aura.ts",
    reason: "a one-off measurement (the 401 a Login As gives the browsers beside it): it builds the operator's cookie the way the session builder does",
  },
  {
    file: "scripts/measure-login-as-parallel.ts",
    reason:
      "a one-off measurement of what a Login As does to the sessions beside it: it builds the operator's cookie " +
      "the way the session builder does, as measure-ui-sessions.ts",
  },
  {
    file: "scripts/measure-ui-sessions.ts",
    reason:
      "a one-off measurement of the org's session eviction: it drives the session builder's internals on " +
      "purpose, and exporting them would make a measurement's needs part of rlm-ui-test's surface",
  },
];

test("public surface — every module is reached through its index, tests included", () => {
  const files = tracked(["base", "scripts", "custom"]);
  assert.ok(files.length > 100, `expected the whole tree, saw ${files.length}`);
  const hits = files.flatMap((file) => codeLines(file).filter((l) => DEEP_IMPORT.test(l.text)).map((l) => ({ file, ...l })));
  judge(
    hits,
    DEEP_ALLOWED,
    "These import a module's internal file instead of its index. Export what is needed from the module's " +
      "index.ts (it is then part of its surface, on purpose), or add the file to DEEP_ALLOWED with the reason.",
  );
});

// ══ 2. Mutations live in WriteSession ══

/** A request that changes something, written as a literal method. */
export const MUTATING = /method:\s*["'](?:POST|PATCH|PUT|DELETE)["']/;

const MUTATION_ALLOWED = [
  { file: "base/rlm-runtime/src/write.ts", reason: "HOME — WriteSession: the write gate, the ledger and the delete guard" },
  {
    file: "base/rlm-infra/src/connect/eca.ts",
    reason: "the OAuth token request — authentication, which creates no record a ledger could own",
  },
  {
    file: "scripts/measure-ui-sessions.ts",
    reason: "`--expire` revokes the run's own access token (oauth2/revoke) to measure a session dying mid-run — creates no record",
  },
  {
    file: "base/rlm-runtime/src/test-support.ts",
    reason: "a fake org's handler table for tests — it ANSWERS a method, it sends none",
  },
];

test("mutations — a request that changes an org is written only in WriteSession", () => {
  const files = tracked(["base", "scripts", "custom"]).filter((f) => !IS_TEST.test(f) && !f.includes("/public/"));
  assert.ok(files.includes("base/rlm-runtime/src/write.ts"), "the home must be in the scanned set");
  const hits = files.flatMap((file) => codeLines(file).filter((l) => MUTATING.test(l.text)).map((l) => ({ file, ...l })));
  judge(
    hits,
    MUTATION_ALLOWED,
    "These send a mutating request outside WriteSession, so the write gate, the ledger and the delete guard " +
      "never see it. Go through WriteSession (create / update / delete / post), or add the file to " +
      "MUTATION_ALLOWED with the reason it creates nothing a ledger must own.",
  );
});

// ══ 3. A door that starts a run reads its request through the normalizer ══

export const STARTS_RUN = /\b(?:executeRun|runBulkSweep|runQuoteFlow)\(/;
export const NORMALIZES = /\b(?:normalizeRunCommand|normalizeBulkCommand|runCommandFromFlags|bulkCommandFromFlags)\(/;

test("one reading of a request — every door that starts a run normalizes it first", () => {
  const doors = tracked(["base", "scripts"]).filter(
    (f) => !IS_TEST.test(f) && !f.startsWith("base/rlm-run/") && codeLines(f).some((l) => STARTS_RUN.test(l.text)),
  );
  // The six doors there are today — a seventh must be seen to be judged, and a door that vanished must be noticed.
  assert.deepEqual(doors, [
    "base/rlm-app/src/routes/api-run.ts",
    "base/rlm-app/src/routes/bulk.ts",
    "base/rlm-app/src/routes/ui-run.ts",
    "scripts/bulk-quote.ts",
    "scripts/e2e-quote.ts",
    "scripts/e2e-ui.ts",
  ]);
  const unnormalized = doors.filter((f) => !codeLines(f).some((l) => NORMALIZES.test(l.text)));
  assert.deepEqual(
    unnormalized,
    [],
    "\n\nThese start a run without reading the request through `commands.ts` — they interpret it their own way.\n",
  );
});

// ══ 4. The browser calls what the server serves ══

const SERVER = "base/rlm-app/src/server.ts";

/** What the server answers: exact paths, the named 501 table, and its regex routes. */
function served() {
  const src = read(SERVER);
  const exact = new Set([...src.matchAll(/path\s*===\s*"(\/api\/[^"]+)"/g)].map((m) => m[1]));
  // `NOT_BUILT` answers 501 BY NAME — a call to one is a call to a route that says why it is absent.
  const notBuilt = [...src.matchAll(/^\s*"(\/api\/[^"]+)":\s*"/gm)].map((m) => m[1]);
  for (const p of notBuilt) exact.add(p);
  const patterns = [...src.matchAll(/\/(\^\\\/api[^\n]*?\$)\//g)].map((m) => new RegExp(m[1]));
  return { exact, patterns };
}

/** The endpoint a line of browser code calls, with `${…}` parts as a placeholder segment. */
export function calledEndpoints(line) {
  if (isCommentLine(line)) return [];
  return [...line.matchAll(/["'`](\/api\/[^"'`?\s]*)/g)].map((m) => m[1].replace(/\$\{[^}]*\}/g, "X").replace(/\/$/, ""));
}

const answers = (s, endpoint) => s.exact.has(endpoint) || s.patterns.some((re) => re.test(endpoint));

test("browser ↔ server — every endpoint a dashboard script calls is one the server answers", () => {
  const scripts = tracked(["base/rlm-app/src/public"]).filter((f) => f.endsWith(".js"));
  assert.ok(scripts.length >= 5, `expected the dashboard scripts, saw ${scripts.length}`);
  const s = served();
  assert.ok(s.exact.size > 20 && s.patterns.length > 0, "the server's routes must be readable — the extractor is broken if not");
  const missing = [];
  for (const file of scripts) {
    for (const { text, line } of codeLines(file)) {
      for (const e of calledEndpoints(text)) {
        if (!answers(s, e)) missing.push(`${file}:${line}  ${e}`);
      }
    }
  }
  assert.deepEqual(missing, [], "\n\nThe page calls these and the server answers none of them — a removed or renamed route.\n");
});

// ══ 5. A dashboard script never re-points a declared function at itself ══
//
// The dashboard's scripts are classic scripts: a top-level `function f` already IS `window.f`. Assigning
// `window.f = () => f()` replaces that binding, so `f` inside the arrow names the arrow, and every call
// recurses until the stack runs out. Measured: the persona status line threw "Maximum call stack size
// exceeded" on every page load, and the header never said whose token the tool held.

/** `window.f = (…) => f(` — the self-alias form, with the name captured for the declaration check. */
export const SELF_ALIAS = /^\s*window\.([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*(?:await\s+)?\1\(/;

export function selfAliases(source) {
  const declared = new Set([...source.matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1]));
  return source
    .split("\n")
    .map((text, i) => ({ text, line: i + 1, m: SELF_ALIAS.exec(text) }))
    .filter((l) => l.m && declared.has(l.m[1]))
    .map((l) => ({ line: l.line, name: l.m[1] }));
}

test("dashboard scripts — no declared function is re-pointed at a call of itself", () => {
  const scripts = tracked(["base/rlm-app/src/public"]).filter((f) => f.endsWith(".js"));
  assert.ok(scripts.length >= 5, `expected the dashboard scripts, saw ${scripts.length}`);
  const hits = scripts.flatMap((file) => selfAliases(read(file)).map((h) => `${file}:${h.line}  window.${h.name} → ${h.name}()`));
  assert.deepEqual(
    hits,
    [],
    "\n\nIn a classic script a top-level function is already on window; this assignment makes it call itself forever.\n",
  );
});

// ══ Negative controls ══

test("architecture gates — each form is PROVEN on a planted sample, and a plain line is clean", () => {
  const q = '"';
  assert.ok(DEEP_IMPORT.test(`import { x } from ${q}@rlm/${"runtime"}/create-form${q};`), "a deep import is flagged");
  assert.ok(!DEEP_IMPORT.test(`import { x } from ${q}@rlm/${"runtime"}${q};`), "the index is not");
  assert.ok(MUTATING.test(`await conn.request(path, { method: ${q}${"PATCH"}${q}, body });`), "a mutation is flagged");
  assert.ok(!MUTATING.test(`await conn.request(path, { method: ${q}${"GET"}${q} });`), "a read is not");
  assert.ok(STARTS_RUN.test(`const r = await ${"runQuote"}Flow({ … });`));
  assert.ok(NORMALIZES.test(`const n = ${"normalizeRun"}Command(body, "UI");`));
  assert.deepEqual(calledEndpoints("await fetch(`/api/sandboxes/${encodeURIComponent(a)}/status`)"), ["/api/sandboxes/X/status"]);
  assert.deepEqual(calledEndpoints(`  // the old ${q}/api/ui/bulk/finish${q} route`), [], "prose is not a call");
  // The removed route, called from a page, is exactly what the gate exists to catch.
  const s = served();
  assert.equal(answers(s, "/api/ui/bulk/" + "finish"), false, "a removed route is not served");
  assert.equal(answers(s, "/api/ui/bulk"), true, "its replacement is");
  const fn = "refresh" + "Status";
  assert.deepEqual(selfAliases(`async function ${fn}() {}\nwindow.${fn} = () => ${fn}();`), [{ line: 2, name: fn }], "a self-alias is flagged");
  assert.deepEqual(selfAliases(`async function ${fn}() {}\nwindow.${fn} = ${fn};`), [], "exposing the function itself is not");
  assert.deepEqual(selfAliases(`window.${fn} = () => ${fn}();`), [], "nor is an alias of a function declared elsewhere");
});
