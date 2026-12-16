// ══════════════════════════════════════════════════════════════════════
// ── May this org be used at all? The one rule ─────────────────────────
// ══════════════════════════════════════════════════════════════════════
//
// The tool works on sandboxes. A trial or demo org is a class of its own that a person allows by name
// (`nonSandboxTrial` in the org's config). Everything else is read as PRODUCTION, and production is never
// used: no test records, and no reading either.
//
// This file is the only place the rule is written. It is plain JavaScript with no import, so that every
// door can call the same function: the plain scripts before `npm ci` (set-up, adoption, the sign-in check),
// the TypeScript entry points and the engine itself (`org-use.d.mts` beside it gives the types). The write
// gate takes its trial half from here (`trialRefusal`), so a trial the gate refuses is never adopted or read.
//
// Three properties, all of them tested:
//   · the facts are MEASURED (asked of the org now), never taken from a config or from an earlier answer;
//   · no facts, no use: an absent or unreadable measurement is a refusal, never a pass;
//   · the org asked is the org the config names: the Ids are compared before anything else.

/**
 * True when `expiry` is a real calendar date or date-time, in ISO form, strictly after `now`.
 * An absent, empty, unreadable or impossible value (2027-02-31) is false, like a past one.
 */
export function trialStillRuns(expiry, now = new Date()) {
  if (typeof expiry !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(expiry.trim());
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // The round trip: a date the calendar does not have comes back as another day.
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return false;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59)) return false;
  // A date with no time runs to the end of that day, in UTC.
  const at = m[4] === undefined ? Date.UTC(y, mo - 1, d, 23, 59, 59, 999) : Date.parse(expiry.trim().replace(/([+-]\d{2})(\d{2})$/, "$1:$2") + (m[7] ? "" : "Z"));
  return Number.isFinite(at) && at > now.getTime();
}

/** "sandbox", "trial" or "other", from the org's own facts. A trial is never called a sandbox. */
export function classOf(facts, now = new Date()) {
  if (facts?.isSandbox === true) return "sandbox";
  return trialStillRuns(facts?.trialExpirationDate, now) ? "trial" : "other";
}

/** Two Salesforce Ids name the same record: compared on their first 15 characters, which is the whole Id. */
export function sameId(a, b) {
  return typeof a === "string" && typeof b === "string" && a.length >= 15 && b.length >= 15 && a.slice(0, 15) === b.slice(0, 15);
}

/**
 * For an org that is NOT a sandbox: why the config's trial permission does not cover it, or null when it does.
 * All of these must hold: `nonSandboxTrial.allowed` is true, with a reason; the org's trial expiry is a real
 * date in the future; the org states its organization type; and when the config names a type, it is that one.
 */
export function trialRefusal(facts, config, now = new Date()) {
  const name = facts?.name ? `org "${facts.name}"` : "this org";
  const type = typeof facts?.organizationType === "string" ? facts.organizationType.trim() : "";
  const expiry = facts?.trialExpirationDate || null;
  const cls = classOf(facts, now);
  const what = `IsSandbox false, OrganizationType ${type || "not stated"}, TrialExpirationDate ${expiry || "none"}`;
  const file = config?.org ? `org/${config.org}.json` : "its config";
  const t = config?.nonSandboxTrial;
  if (cls !== "trial") {
    return `${name} is not a sandbox and its TrialExpirationDate is ${expiry ? `${expiry}, which is not in the future` : "absent"} (${what}): it looks like production and is read as PRODUCTION. Production is never used, not even to read, and no setting of the config changes that. nonSandboxTrial allows a trial org only while its trial runs`;
  }
  if (t?.allowed !== true || typeof t.reason !== "string" || !t.reason.trim()) {
    return `${name} is a trial or demo org, NOT a sandbox (${what}); unless a person says otherwise it looks like production. It is a class of its own: nothing is done with it until a person adds "nonSandboxTrial": { "allowed": true, "reason": "<why, and who agreed>" } to ${file}`;
  }
  if (!type) return `${name} states no OrganizationType: it cannot be classified, so it is not used`;
  if (t.organizationType !== undefined && String(t.organizationType).trim().toLowerCase() !== type.toLowerCase()) {
    return `${name} states OrganizationType "${type}", and nonSandboxTrial in ${file} expects "${t.organizationType}": the config was written for another org`;
  }
  return null;
}

/**
 * Why NOTHING may be done with this org, reading included, or null. `facts` is what the org answered just now
 * (`{ orgId?, name?, isSandbox, organizationType, trialExpirationDate }`); `config` is the org's config document.
 */
export function orgUseRefusal(facts, config, now = new Date()) {
  if (!facts || typeof facts !== "object" || typeof facts.isSandbox !== "boolean") {
    return "the org did not say what it is (its class could not be measured), and an org whose class is unknown is not used";
  }
  // The org asked must be the org the config names, before its class is even looked at.
  if (config?.orgId) {
    if (!facts.orgId) return `the org's Id could not be read, so it cannot be held against the Id in the config (${config.orgId}): it is not used`;
    if (!sameId(facts.orgId, config.orgId)) return `the signed-in org is ANOTHER org than the config names (the org answers ${String(facts.orgId).slice(0, 15)}, the config says ${String(config.orgId).slice(0, 15)}): the alias points somewhere else. Sign in again with the config's own address`;
  }
  if (classOf(facts, now) === "sandbox") return null;
  return trialRefusal(facts, config, now);
}

export class OrgUseRefusedError extends Error {
  constructor(refusal) {
    super(`this org is not used: ${refusal}`);
    this.name = "OrgUseRefusedError";
  }
}

/** Throwing form: call where a connection is opened for work, before the first read. */
export function assertOrgMayBeUsed(facts, config, now = new Date()) {
  const no = orgUseRefusal(facts, config, now);
  if (no) throw new OrgUseRefusedError(no);
}
