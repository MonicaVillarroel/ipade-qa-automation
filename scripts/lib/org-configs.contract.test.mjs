// ══════════════════════════════════════════════════════════
// ── Contract: the two org-config rules must not drift ──────
// ══════════════════════════════════════════════════════════
//
// One rule — "`example.json` is a template, not an org" — lives in two files, and it has to:
//
//   base/rlm-contracts/src/paths.ts   the canonical one, used by every TypeScript caller
//   scripts/lib/org-configs.mjs           the twin `doctor` can reach
//
// `doctor` runs BEFORE `npm install` (reporting whether dependencies exist is one of its rungs), so it
// can never import a TypeScript module. Same boundary as the ComSpec ladder in `cli.mjs`, same
// mitigation: bound the duplication with a test rather than with memory.
//
// ── Why this is worth a test and not just a comment ──
//
// The rule fails in a direction that LOOKS like success. A copy that forgets the skip treats
// `example.json` as a real org, so `doctor` counts one and reports a fresh clone as ready to run
// against an org that does not exist — precisely the false "Ready" its org rung was added to remove. A
// drift here is not a crash; it is a confident wrong answer.
//
// Written as `.mjs`, not `.ts`, and that is forced: under tsx an ESM file imports a `.ts` module
// natively, while a `.ts` file importing `./org-configs.mjs` does not resolve under this repo's
// `moduleResolution: node`. Only this direction can see both sides.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  EXAMPLE_ENGAGEMENT,
  isOrgConfigFile as scriptsRule,
  preferredEngagement,
} from "./org-configs.mjs";
import { isOrgConfigFile as engineRule } from "../../base/rlm-contracts/src/paths.ts";

// The template itself, ordinary configs, and the near-misses that a naive rule gets wrong. The last
// three are the interesting ones: a file that merely CONTAINS "example", one that ends in the template's
// name without being it, and a non-JSON file that happens to be named after it.
const CASES = [
  "example.json",
  "qa2.json",
  "my-org.json",
  "example-demo.json",
  "sandbox-example.json",
  "example.json.bak",
  "example.jsonc",
  "EXAMPLE.JSON",
  "README.md",
  "org.json",
  ".json",
  "",
];

test("org-config rule — the engine and the scripts answer identically", () => {
  for (const name of CASES) {
    assert.equal(
      scriptsRule(name),
      engineRule(name),
      `the two rules disagree on "${name}" — one of them has drifted`,
    );
  }
});

// Pinned separately from the equality check above, because "both agree" is satisfied by both being
// wrong. These assert WHAT the shared answer must be.
test("org-config rule — the template is skipped and a real config is not", () => {
  assert.equal(engineRule("example.json"), false, "the annotated template is never an org");
  assert.equal(engineRule("qa2.json"), true, "an ordinary config is");
  assert.equal(engineRule("README.md"), false, "a non-JSON file is not");
  // Case matters, and in a direction worth recording: the suffix check is case-SENSITIVE, so a config
  // named `MYORG.JSON` is not seen as a config at all and is silently ignored rather than loaded. That
  // is pinned here as a known behaviour, not endorsed — if an org config ever goes missing on a
  // case-insensitive filesystem, this is the line that explains it.
  assert.equal(engineRule("MYORG.JSON"), false, "an upper-case .JSON suffix is not recognised");
});

// `doctor` printed `engagements[0]`, which was the example whenever it existed — it sorts first — so the
// printed command wrote a real org into the worked example. Order must not decide this.
test("preferredEngagement — a real engagement wins over the example, whatever the directory order", () => {
  assert.equal(EXAMPLE_ENGAGEMENT, "template-client", "the example engagement is named for what it is, and is never a client");
  assert.equal(preferredEngagement([EXAMPLE_ENGAGEMENT, "zzco"]), "zzco");
  assert.equal(preferredEngagement(["zzco", EXAMPLE_ENGAGEMENT]), "zzco");
  assert.equal(
    preferredEngagement([EXAMPLE_ENGAGEMENT]),
    EXAMPLE_ENGAGEMENT,
    "the example is returned only when it is all there is — and the caller must say so",
  );
  assert.equal(preferredEngagement([]), null, "nothing to suggest is null, never a made-up name");
});
