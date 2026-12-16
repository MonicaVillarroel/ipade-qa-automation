// ══════════════════════════════════════════════════════════════════════
// ── entry-guard — the reference examples are never a command's target ─
// ══════════════════════════════════════════════════════════════════════
//
// `custom/_examples/` holds a worked example of a client, and every engagement's `org/example.json` is the
// annotated template of an org config. The directory scans never take them. But a command can be POINTED at
// them: `QA_ENGAGEMENT=_examples/…`, or an org config path as an argument. The rule itself is
// base/rlm-infra/src/rules/reference.mjs, and the loaders apply it too (a script started directly, without npm,
// does not pass through here). This file is the same rule in front of every npm command (`local-tools.mjs`
// loads it first), so that a refusal comes before anything else of the command runs.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { engagementNameRefusal, referencePathRefusal } from "../../base/rlm-infra/src/rules/reference.mjs";

/**
 * Why this command line or environment names a reference example, or null. A path is judged as written (so a
 * Windows spelling is caught on any system) AND as the file system resolves it from `cwd` (so `custom/./_examples`,
 * a walk through `..` and a link are caught); an argument that is the name of a folder under custom/ is judged
 * as that folder (`org:add -- _examples/filled-client`).
 */
export function exampleRefusal(argv, env, cwd = process.cwd()) {
  const engagement = env.QA_ENGAGEMENT;
  if (engagement !== undefined && engagement !== "") {
    const no = engagementNameRefusal(engagement);
    if (no) return `QA_ENGAGEMENT: ${no}${engagement.startsWith("_") ? " (it names a reference folder, not a client)" : ""}`;
  }
  for (const a of argv) {
    if (typeof a !== "string" || a.startsWith("-") || a === "") continue;
    const p = a.replace(/\\/g, "/");
    if (/(^|\/)custom\/_[^/]*\//.test(p)) return `"${a}" is under a reference folder of custom/ (the worked examples): it is there to be read and copied from, never to be run against`;
    if (/(^|\/)custom\/[^/]+\/org\/example\.json$/.test(p)) return `"${a}" is the annotated template of an org config, not an org: copy it, or let  npm run org:add  write the real one`;
    const byPath = referencePathRefusal(p, cwd);
    if (byPath) return byPath;
    // The name of a folder under custom/, given without `custom/` in front.
    const under = join(cwd, "custom", p);
    if (!/^([A-Za-z]:)?\//.test(p) && existsSync(under)) {
      const asFolder = referencePathRefusal(under, cwd);
      if (asFolder) return asFolder;
    }
  }
  return null;
}

/** Refuse and end the process when the command names a reference example. Called once, before the command itself. */
export function guardEntry(argv = process.argv.slice(2), env = process.env) {
  const no = exampleRefusal(argv, env);
  if (!no) return;
  process.stderr.write(`\n  REFUSED: ${no}\n\n`);
  process.exit(2);
}
