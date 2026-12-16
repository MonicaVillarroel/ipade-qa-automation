// ══════════════════════════════════════════════════════════════════════
// ── ALLOWED — the dependency law, as data ─────────────────────────────
// ══════════════════════════════════════════════════════════════════════
//
// The machine-readable half of the table in `docs/MODULE-MAP.md`. Two things read it:
// `.dependency-cruiser.cjs` generates one forbidden rule per module from it, and
// `scripts/test-dependency-law.mjs` compares it against the DOC, cell by cell.
//
// ── Why it lives here rather than inside the cruiser config ──
//
// It was a `const` in that file, so the test had to reach into the config to see it — and exporting it
// beside the config's own keys is not possible: dependency-cruiser validates its configuration against
// a schema with `additionalProperties: false`, so one extra key makes every `dep:check` run fail with
// *"the supplied configuration is not valid"*. Measured, while wiring the doc comparison. A module of
// its own is what lets both readers have it without either one bending.
//
// ── The claim this file has to keep honest ──
//
// The config's header says the rules are generated from the table so the doc and the gate cannot drift.
// Generated from THIS, which is hand-written — the comparison in `dep:law` is what actually closes that
// loop, and it opens `docs/MODULE-MAP.md` to do it. Change the doc, change this map, in that order; the
// gate will tell you if you did only one.
//
// `.cjs`, because the cruiser config is CommonJS and must `require` it. The ESM test imports it through
// `createRequire`, the same way it already loads the config.

/** module → the Zone A modules it may import. '*' = anything in base/. */
const ALLOWED = {
  // tier 0 — leaf modules, zero upward imports
  "rlm-contracts": [],
  "rlm-infra": ["rlm-contracts"],
  "rlm-report": ["rlm-contracts"],
  // tier 1
  "rlm-platform": ["rlm-contracts"],
  // tier 2
  "rlm-discovery": ["rlm-contracts", "rlm-infra", "rlm-platform"],
  "rlm-runtime": ["rlm-contracts", "rlm-infra", "rlm-platform"],
  "rlm-baseline": ["rlm-contracts"], // pure logic over Row[] — never touches an org
  "rlm-check": ["rlm-contracts", "rlm-infra"], // read-only checks — never handed a WriteSession
  // tier 3
  "rlm-run": [
    "rlm-contracts",
    "rlm-infra",
    "rlm-platform",
    "rlm-discovery",
    "rlm-runtime",
    "rlm-baseline",
    "rlm-check",
  ],
  "rlm-ui-test": ["rlm-contracts", "rlm-infra"],
  // tier 4 — delivery, the only module allowed to know everything
  "rlm-app": ["*"],
};

module.exports = { ALLOWED };
