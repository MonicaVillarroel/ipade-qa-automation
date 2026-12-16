// ══════════════════════════════════════════════════════════
// ── Which files in an engagement's org/ are org configs ────
// ══════════════════════════════════════════════════════════
//
// Zero dependencies, plain ESM, and that is a requirement rather than a preference — the same one that
// forces `scripts/lib/cli.mjs` to exist. `scripts/doctor.mjs` must run BEFORE `npm install`, because
// reporting whether dependencies are installed is one of its rungs, so it can never reach a TypeScript
// module through `tsx`.
//
// ── Why this duplicates `base/rlm-contracts/src/paths.ts` ──
//
// It duplicates exactly one rule: `example.json` is a template, not an org. `rlm-contracts` owns the
// canonical version and every TypeScript caller uses it; this file is the twin doctor can reach.
//
// The boundary is real, so the mitigation is explicit rather than pretended:
// `org-configs.contract.test.mjs` imports BOTH and fails if they ever disagree. That is the same shape
// as the ComSpec ladder in `cli.mjs`, and for the same reason — a duplication bounded by a test instead
// of by memory.
//
// The failure direction is what makes it worth pinning. A copy that forgets the skip counts
// `example.json` as a real org, and then `doctor` reports a fresh clone as ready to run a test against
// an org that does not exist — the exact lie its org rung was added to remove.

/**
 * True when `fileName` names a real org config rather than the annotated template.
 *
 * MUST stay behaviourally identical to `isOrgConfigFile` in
 * `base/rlm-contracts/src/paths.ts`. `org-configs.contract.test.mjs` enforces that.
 */
export function isOrgConfigFile(fileName) {
  return fileName.endsWith(".json") && fileName !== "example.json";
}

/**
 * The name the template's worked example engagement had. It is never a client, so a directory with
 * this name is never offered as the target of a command.
 *
 * Named here so the scripts that must run before `npm install` (`doctor`, `setup`) share one spelling.
 */
export const EXAMPLE_ENGAGEMENT = "template-client";

/**
 * Which engagement a printed command should name.
 *
 * `doctor` used to print `engagements[0]`, and that was the example whenever it was present, because it
 * sorts first. A newcomer following the printed command then wrote a real org's config into the one
 * directory that must never carry one. A real engagement wins when there is one; the example
 * is returned only when it is all there is, and a caller must then SAY so rather than offer it as the
 * target.
 */
export function preferredEngagement(names) {
  return names.find((n) => n !== EXAMPLE_ENGAGEMENT) ?? names[0] ?? null;
}

/** The placeholder org config a template ships so that the offline checks pass. Never an org. */
export const PLACEHOLDER_ORG = "example-sandbox";

/**
 * True when `name` (a file of org/ without `.json`) with this parsed content is a REAL org's config: not the
 * annotated template, not the placeholder, and a document that names itself. The one rule `setup:state` and
 * `client:org` both use, so that "is the default a real org?" has one answer.
 */
export function isRealOrg(name, config) {
  return isOrgConfigFile(`${name}.json`) && name !== PLACEHOLDER_ORG && !!config && typeof config === "object" && config.org === name;
}
