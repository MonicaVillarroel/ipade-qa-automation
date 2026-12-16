// ══════════════════════════════════════════════════════════════════════
// ── The org-use rule, asked of a live connection ──────────────────────
// ══════════════════════════════════════════════════════════════════════
//
// `org-use.mjs` is the rule; this is the one way the engine asks it: read the org's own facts NOW (one row of
// Organization) and refuse unless the rule lets the org be used. It is called where a connection is opened for
// work, before the first read: a discovery run, the start of a test run through any door (`read` included),
// the entry points that connect. A measurement that fails is a refusal: the error is never swallowed into a pass.

import type { OrgProfile } from "@rlm/contracts";
import type { OrgConnection } from "../connect";
import { readOrgClassification, type OrgClassification } from "../write-gate";
import { IdentityMismatchError, OrgMismatchError } from "../connect/identity";
import { requestFailureSentence } from "./failures.mjs";
import { OrgUseRefusedError, assertOrgMayBeUsed } from "./org-use.mjs";

export { FAILURES, UNSAID, failureOf, failureSentence, requestFailureSentence } from "./failures.mjs";

// (`classOf` and `trialStillRuns` are not re-exported: the write gate has exports of those names, and both come from here.)
export { OrgUseRefusedError, assertOrgMayBeUsed, orgUseRefusal, sameId, trialRefusal } from "./org-use.mjs";
export { engagementDirRefusal, engagementNameRefusal, referencePath, referencePathRefusal } from "./reference.mjs";

/**
 * Refuse unless this org may be used at all. Returns the facts it measured, for a caller that goes on to the
 * write gate with them. Throws `OrgUseRefusedError` on production, on a trial nobody allowed, on another org
 * than the config names, and when the org could not be asked.
 */
export async function assertOrgUsable(conn: OrgConnection, profile: OrgProfile): Promise<OrgClassification> {
  let facts: OrgClassification;
  try {
    facts = await readOrgClassification(conn);
  } catch (e) {
    // A refusal the tool itself wrote passes as it is: the gate inside the connection, and "this token is another
    // org's" (their words are ours and hold no credential). Anything else is the org's, the driver's or the CLI's
    // text, which can hold one: it is never repeated, and one fixed sentence says which kind of failure it was.
    if (e instanceof OrgUseRefusedError || e instanceof IdentityMismatchError || e instanceof OrgMismatchError) throw e;
    throw new OrgUseRefusedError(`its class could not be measured (${requestFailureSentence(e)}), and an org whose class is unknown is not used`);
  }
  assertOrgMayBeUsed(facts, profile);
  return facts;
}
