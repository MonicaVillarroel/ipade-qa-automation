#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── Test the dependency law itself ────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════
//
// `npm run dep:check` verifies the code against the rules. This verifies the RULES —
// against the table in docs/MODULE-MAP.md. A generated rule set that silently permits an
// upward edge is worse than no gate at all: it produces confidence instead of safety.
//
// The specific hazard being tested: module names are generated into a regex alternation,
// and `rlm-run` is a prefix of `rlm-runtime`. Naive alternation would let
// `rlm-runtime -> rlm-run` through (upward, must fail) while blocking
// `rlm-run -> rlm-runtime` (allowed). Both directions are asserted below.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const config = require("../.dependency-cruiser.cjs");
const { ALLOWED } = require("./lib/module-law.cjs");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ══════════════════════════════════════════════════════════════════════
// ── Rung 0: the DOC and the config must say the same thing ────────────
// ══════════════════════════════════════════════════════════════════════
//
// The config's own header says "ALLOWED below IS the table in docs/MODULE-MAP.md. Rules are generated
// from it, so the doc and the gate cannot drift." Nothing generated anything: `ALLOWED` is hand-written,
// the CASES below are hand-written, and until now neither this file nor the config ever OPENED the doc.
// So the claim held only by habit, and it could fail in two directions with nothing going red — edit the
// config and the CASES together while fixing a failing test, and the doc silently disagrees; edit only
// the doc, and nothing notices at all.
//
// This rung opens the table and compares it. It does not generate from it, deliberately: generating
// would make a prose document load-bearing at run time, and a typo in a cell would then rewrite the
// gate. Comparing keeps the doc authoritative for a HUMAN and the config authoritative for the tool,
// and makes a disagreement loud.
//
// The names differ by design — the doc writes the short form (`infra`) in a table whose rows are
// already `rlm-*`, the config writes the full one — so the short form is expanded here.

/** Split a markdown table row on UNESCAPED pipes: the doc's prose cells contain `ui\|all`. */
function cells(row) {
  return row
    .replace(/\\\|/g, "\u0000")
    .split("|")
    .map((c) => c.replace(/\u0000/g, "|").trim());
}

function allowedFromDoc() {
  const md = readFileSync(join(ROOT, "docs", "MODULE-MAP.md"), "utf-8");
  const out = {};
  for (const line of md.split("\n")) {
    if (!line.startsWith("|")) continue;
    const c = cells(line);
    // | Tier | Module | Responsibility | May import | provenConsumers |  → leading/trailing empties
    if (c.length < 7) continue;
    const mod = (c[2].match(/^`(rlm-[a-z-]+)`$/) || [])[1];
    if (!mod) continue;
    const may = c[4];
    if (/^any `base\/\*`$/.test(may)) {
      out[mod] = ["*"];
      continue;
    }
    if (may === "—" || may === "-") {
      out[mod] = [];
      continue;
    }
    out[mod] = [...may.matchAll(/`([a-z-]+)`/g)].map((m) => `rlm-${m[1]}`);
  }
  return out;
}

const doc = allowedFromDoc();
const cfg = ALLOWED;
let failed = 0;

console.log("\ndocs/MODULE-MAP.md vs .dependency-cruiser.cjs");
if (!cfg) {
  console.log("  FAIL  scripts/lib/module-law.cjs exports no ALLOWED — this rung cannot compare anything");
  failed++;
} else if (!Object.keys(doc).length) {
  // INERT, said out loud: a parser that silently matches zero rows would agree with any config.
  console.log("  FAIL  parsed ZERO modules out of the doc table — the format moved, so this rung checked nothing");
  failed++;
} else {
  const names = [...new Set([...Object.keys(doc), ...Object.keys(cfg)])].sort();
  for (const m of names) {
    const a = (doc[m] ?? ["<missing from the doc>"]).slice().sort();
    const b = (cfg[m] ?? ["<missing from the config>"]).slice().sort();
    const same = JSON.stringify(a) === JSON.stringify(b);
    if (!same) failed++;
    console.log(
      `  ${same ? "ok  " : "FAIL"}  ${m.padEnd(16)} doc: ${a.join(",") || "—"}` + (same ? "" : `   config: ${b.join(",") || "—"}`),
    );
  }
  console.log(`  (${Object.keys(doc).length} module rows read from the table)`);
}

const layerRules = Object.fromEntries(
  config.forbidden
    .filter((r) => r.name.startsWith("layer:"))
    .map((r) => [r.name.slice("layer:".length), r]),
);

/** [from, to, expectForbidden] — must mirror the table in docs/MODULE-MAP.md */
const CASES = [
  // tier 0 leaves — the seams that must never acquire an upward import
  ["rlm-contracts", "rlm-infra", true],
  ["rlm-infra", "rlm-contracts", false],
  ["rlm-infra", "rlm-report", true], // sideways within tier 0
  ["rlm-report", "rlm-contracts", false],
  ["rlm-report", "rlm-discovery", true], // would kill the 3-consumer seam
  ["rlm-report", "rlm-app", true],
  // tier 1-2
  ["rlm-platform", "rlm-infra", true],
  ["rlm-baseline", "rlm-contracts", false],
  ["rlm-baseline", "rlm-infra", true], // pure logic must not reach an org
  ["rlm-baseline", "rlm-discovery", true],
  ["rlm-discovery", "rlm-platform", false],
  ["rlm-discovery", "rlm-runtime", true], // sideways within tier 2
  ["rlm-runtime", "rlm-discovery", true],
  // read-only checks: never beside the module that writes, never upward
  ["rlm-check", "rlm-infra", false],
  ["rlm-check", "rlm-runtime", true], // sideways — a check must not reach a WriteSession
  ["rlm-check", "rlm-run", true], // upward
  ["rlm-runtime", "rlm-check", true], // sideways, the other direction
  ["rlm-run", "rlm-check", false],
  // prefix trap — rlm-run vs rlm-runtime, both directions
  ["rlm-run", "rlm-runtime", false],
  ["rlm-runtime", "rlm-run", true],
  ["rlm-run", "rlm-baseline", false],
  ["rlm-run", "rlm-ui-test", true],
  // tier 3
  ["rlm-ui-test", "rlm-infra", false],
  ["rlm-ui-test", "rlm-baseline", true],
  ["rlm-ui-test", "rlm-run", true],
];

for (const [from, to, expectForbidden] of CASES) {
  const rule = layerRules[from];
  if (!rule) {
    console.log(`  FAIL  no layer rule for ${from} — is it missing from ALLOWED?`);
    failed++;
    continue;
  }
  const hit = new RegExp(rule.to.path).test(`base/${to}/src/x.ts`);
  const ok = hit === expectForbidden;
  if (!ok) failed++;
  console.log(
    `  ${ok ? "ok  " : "FAIL"}  ${from.padEnd(14)} -> ${to.padEnd(14)} ` +
      `${expectForbidden ? "forbidden" : "allowed"}`,
  );
}

// Zone rule — the one edge that would make the base unshippable
const zone = config.forbidden.find((r) => r.name === "zone:no-base-to-engagement");
const zoneOk =
  new RegExp(zone.from.path).test("base/rlm-discovery/src/a.ts") &&
  new RegExp(zone.to.path).test("custom/example-client/policy/scope.ts");
if (!zoneOk) failed++;
console.log(`  ${zoneOk ? "ok  " : "FAIL"}  base/      -> custom/   forbidden`);

// rlm-app is intentionally unrestricted (tier 4, knows everything) — assert that is deliberate
const appHasRule = "rlm-app" in layerRules;
if (appHasRule) {
  console.log("  FAIL  rlm-app has a layer rule — MODULE-MAP says it may import anything");
  failed++;
} else {
  console.log("  ok    rlm-app                       unrestricted (tier 4, by design)");
}

console.log(
  failed ? `\n${failed} FAILED — the gate does not match docs/MODULE-MAP.md` : `\nall ${CASES.length + 2} checks pass`,
);
process.exit(failed ? 1 : 0);
