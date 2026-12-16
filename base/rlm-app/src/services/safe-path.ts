// ══════════════════════════════════════════════════════════
// ── Path safety — a string from the wire resolved INSIDE a root, or not at all ──
// ══════════════════════════════════════════════════════════
//
// Two guards, both pure, and the second exists because the first is the wrong one for a route about
// to rename or remove a directory. Every route that turns a caller-supplied string into a filesystem
// path goes through one of these — static assets, a report's file, a run's own directory in History
// and in the Recycle Bin — so the security property is stated once and tested once, rather than
// re-derived by whichever route is written next.

import { join, normalize, resolve, sep } from "node:path";
import { RUN_ID_SHAPE } from "@rlm/contracts";

/**
 * Resolve a URL path inside a directory. The GUARANTEE is the security property: the result is
 * always inside `root`, or `null`. A server that happily serves `../../.env` because a path
 * contained `..` is a whole class of incident, and "it only listens on localhost" is not the
 * argument that closes it.
 *
 * Two layers, and it is worth knowing which does the work: `normalize` collapses a leading `..`
 * on an absolute path, so `/../secret` becomes `/secret` and lands INSIDE root (as a 404) rather
 * than escaping. The prefix check is the backstop for anything normalize does not neutralise —
 * kept precisely because relying on one layer here is how the class of incident happens.
 */
export function safeJoin(root: string, urlPath: string): string | null {
  const decoded = decodeURIComponent(urlPath.split("?")[0] ?? "");
  const candidate = resolve(join(root, normalize(decoded)));
  const base = resolve(root);
  return candidate === base || candidate.startsWith(base + sep) ? candidate : null;
}

// The shape is contracted in `rlm-contracts` (`RUN_ID_SHAPE`), where the report path builders refuse it too —
// one definition of "a run id", whichever guard is asking.

/**
 * A caller-supplied runId resolved to ITS OWN directory under `root`, or null.
 *
 * `safeJoin` alone is the wrong guard for a route about to rename or remove "this run's directory":
 * it keeps a `..` inside the root, but it also admits `""`, `"."`, `"./"`, `"/"` and `"a/../"` — every
 * one of which resolves to the ROOT ITSELF, and `existsSync(root)` is always true. Measured: the first
 * delete route reached `rmSync` on the whole `reports/` tree from `{"runIds":[""]}`, and answered
 * `200 {"deleted":[""]}`. The rename that replaced it only failed closed because `rename(2)` refuses a
 * destination inside its own source — a kernel error code standing in for a check the code never made.
 *
 * So the SHAPE is checked first: a runId starts with an alphanumeric and holds nothing a path could be
 * built from — which also rules out `.trash` itself, `%`-sequences (`decodeURIComponent` can throw on
 * those) and a bare separator. `safeJoin` then stays as the second layer it was always meant to be.
 */
export function runDirOf(root: string, runId: unknown): string | null {
  if (typeof runId !== "string" || !RUN_ID_SHAPE.test(runId)) return null;
  return safeJoin(root, runId);
}
