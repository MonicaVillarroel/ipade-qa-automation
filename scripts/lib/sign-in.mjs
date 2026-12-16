// ══════════════════════════════════════════════════════════════════════
// ── Is this machine signed in to the org, and may the org be used? ────
// ══════════════════════════════════════════════════════════════════════
//
// One answer for every command that asks: `setup:state`, `doctor`, `client:org`. They used to ask in their
// own ways (one read the shared config's alias and the CLI's exit code, another the person's own identity and
// the word "Connected"), and a colleague could pass one and fail the other on the same machine.
//
//   · the identity is the one the ENGINE uses: a person's own `local/identity/<org>.json` when there is one,
//     the shared config's alias otherwise;
//   · signed in means the CLI answered AND says "Connected";
//   · the org's class is measured NOW. A measurement that fails is a failure (`measure.ok` false, `refusal`
//     set): an earlier answer is never put in its place.
//
// No credential passes through here: `display` and `measureClass` return allowlisted values only.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { FAILURES, againstConfig, display, measureClass } from "../org-whoami.mjs";
import { orgUseRefusal } from "./org-class.mjs";

/** The alias the engine signs in with for this org, and where it comes from. `engagementDir` is custom/<client>. */
export function effectiveIdentity(engagementDir, org, config) {
  let local;
  try {
    const file = join(engagementDir, "local", "identity", `${org}.json`);
    local = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  } catch {
    local = undefined;
  }
  const own = typeof local?.alias === "string" && local.alias ? local.alias : null;
  return { alias: own ?? config?.alias, aliasFrom: own ? "your local identity file" : "the org config" };
}

/** The same, from the path of an org's config file (custom/<client>/org/<org>.json). */
export function identityOfConfig(configPath, config) {
  return effectiveIdentity(dirname(dirname(configPath)), config?.org ?? basename(configPath, ".json"), config);
}

/**
 * Ask the CLI. Returns `{ asked: true, ok, failure?, username?, sameOrg?, measure?, refusal? }`:
 *   ok       signed in and Connected
 *   sameOrg  true / false when the config names an Id, undefined when it names none
 *   measure  `{ ok: true, facts, class }` or `{ ok: false, failure }`; absent when not signed in or another org
 *   refusal  why nothing may be done with this org, or null: set whenever `ok` is true
 */
export function checkSignIn(alias, config, tools = { display, measureClass }) {
  const d = tools.display(alias);
  if (!d.ok) return { asked: true, ok: false, failure: FAILURES[d.failure] };
  const out = { asked: true, ok: true, username: d.facts.username, sameOrg: config?.orgId ? againstConfig(d.facts, config).verdict === "same" : undefined };
  if (out.sameOrg === false) return { ...out, refusal: "the alias is signed in to ANOTHER org than the config names" };
  const m = tools.measureClass(alias);
  if (!m.ok) return { ...out, measure: { ok: false, failure: FAILURES[m.failure] }, refusal: `the org's class could not be measured (${FAILURES[m.failure]}), and an org whose class is unknown is not used` };
  return { ...out, measure: m, refusal: orgUseRefusal(m.facts, config) };
}
