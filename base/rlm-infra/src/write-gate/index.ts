// ══════════════════════════════════════════════════════════
// ── The write gate — two checks, both must agree ───────────
// ══════════════════════════════════════════════════════════
//
// Hard rule #6: read-only by default; anything that writes runs behind an explicit gate.
// This is that gate, and it is deliberately two independent checks:
//
//   1. THE HUMAN half — `OrgProfile.writesAllowed === true`, with a stated reason.
//   2. THE ORG half   — the org's own facts say SANDBOX: `IsSandbox` true. A trial or demo org is a
//      separate class: `nonSandboxTrial` in the config, plus a `TrialExpirationDate` in the future.
//
// Either alone is a single point of failure. A config can be copy-pasted onto the wrong
// org; an org-fact heuristic can misjudge a shape nobody has met yet — a production org
// grown out of a trial may keep its trial expiry, which is exactly why the heuristic is
// not trusted alone. Requiring both means a mistake needs TWO independent errors.
//
// Why the naive check is not enough, measured: the engagement org answers `IsSandbox false`
// while being a demo org with a trial expiry. A "sandbox only" gate would refuse it forever
// and make E2E testing impossible — you cannot test order creation while creating nothing.
//
// Refusals NAME the check that failed. "Writes are not allowed" sends someone reading code;
// "writesAllowed is not set in custom/x/org/y.json" sends them to the fix.

import type { OrgProfile } from "@rlm/contracts";
import type { OrgConnection } from "../connect";
import { classOf, trialRefusal, trialStillRuns as ruleTrialStillRuns } from "../rules/org-use.mjs";

/** The org's own answer about what it is. Read, never assumed. */
export interface OrgClassification {
  /** The Organization Id — what `org:add` records so every later token can be held to this org. Absent if unread. */
  orgId?: string;
  name: string;
  isSandbox: boolean;
  organizationType: string;
  /** ISO date, or null for an org with no trial expiry (typically real production). */
  trialExpirationDate: string | null;
}

/** Read the org facts the gate judges. One SOQL row. */
export async function readOrgClassification(conn: OrgConnection): Promise<OrgClassification> {
  const { records } = await conn.query<{
    Id?: string;
    Name?: string;
    IsSandbox?: boolean;
    OrganizationType?: string;
    TrialExpirationDate?: string | null;
  }>("SELECT Id, Name, IsSandbox, OrganizationType, TrialExpirationDate FROM Organization LIMIT 1");

  const row = records[0];
  if (!row) {
    // Refusing to guess beats defaulting either way: defaulting permissive risks writing to
    // production, defaulting restrictive hides a broken query behind a plausible refusal.
    throw new Error("Organization returned no rows — cannot classify this org, so writes stay refused");
  }
  return {
    ...(row.Id ? { orgId: String(row.Id) } : {}),
    name: String(row.Name ?? ""),
    isSandbox: row.IsSandbox === true,
    organizationType: String(row.OrganizationType ?? ""),
    trialExpirationDate: row.TrialExpirationDate ?? null,
  };
}

/** Why an org is (or is not) writable — the sentence a report shows. */
export interface WriteGateVerdict {
  allowed: boolean;
  /** Present when refused: which check failed, and what to change. */
  refusal?: string;
  /** Present when allowed: both halves, for the run header and the audit trail. */
  because?: string;
  /** What the org's own facts say it is, whenever the org half was reached. A trial is never reported as a sandbox. */
  orgClass?: OrgClass;
}

/** Non-throwing form — for a status strip, a preflight display, or a report header. */
export function evaluateWriteGate(profile: OrgProfile, org: OrgClassification, now: Date = new Date()): WriteGateVerdict {
  if (profile.writesAllowed !== true) {
    return {
      allowed: false,
      refusal:
        `writesAllowed is not true for org "${profile.org}" — set it in the engagement's ` +
        `org/${profile.org}.json together with writesAllowedReason. The tool is read-only here.`,
    };
  }
  if (!profile.writesAllowedReason?.trim()) {
    return {
      allowed: false,
      refusal:
        `org "${profile.org}" sets writesAllowed without writesAllowedReason — a permission ` +
        "with no stated reason cannot be reviewed later, so it is not accepted.",
    };
  }

  // THE ORG half. Sandbox-only by default: `IsSandbox` true is the one fact that passes on its own.
  const orgClass = classifyOrg(org, now);
  if (orgClass === "sandbox") {
    return { allowed: true, orgClass, because: `config: ${profile.writesAllowedReason.trim()} · org: sandbox (IsSandbox true)` };
  }

  // Not a sandbox. A trial or demo org is a SEPARATE class, never read as a sandbox: it needs its own
  // permission in the config, an expiry that is present AND in the future, and an organization type the
  // org states. An empty or past expiry never passes: a production org that grew out of a trial keeps one.
  // The rule itself is not written here: `trialRefusal` (../rules/org-use.mjs) is the one trial rule, shared
  // with discovery, adoption and every read, so a trial this gate refuses is never adopted or read either.
  const type = org.organizationType.trim();
  const trial = profile.nonSandboxTrial;
  const trialNo = trialRefusal(org, profile, now);
  if (trialNo || !trial) {
    return { allowed: false, orgClass, refusal: `${trialNo ?? "nonSandboxTrial is not set"} — this tool writes to sandboxes only.` };
  }
  return {
    allowed: true,
    orgClass,
    because:
      `config: ${profile.writesAllowedReason.trim()} · org: NOT a sandbox — trial class (${type}, ` +
      `TrialExpirationDate ${org.trialExpirationDate}, in the future) allowed by nonSandboxTrial: ${trial.reason.trim()}`,
  };
}

/** What kind of org the org's own facts describe. "other" is everything that is neither: read as production. */
export type OrgClass = "sandbox" | "trial" | "other";

/**
 * True when `expiry` is a real calendar date or date-time, in ISO form, strictly after `now`. An absent, empty,
 * unreadable or impossible value (2027-02-31, which a lenient parser reads as 3 March) is false, like a past one.
 * A date with no time runs to the end of that day, in UTC. The rule is ../rules/org-use.mjs; this is its name here.
 */
export function trialStillRuns(expiry: string | null | undefined, now: Date = new Date()): boolean {
  return ruleTrialStillRuns(expiry, now);
}

/** The class of an org by its own facts alone. A trial is never called a sandbox. */
export function classifyOrg(org: Pick<OrgClassification, "isSandbox" | "trialExpirationDate">, now: Date = new Date()): OrgClass {
  return classOf(org, now);
}

export class WritesRefusedError extends Error {
  constructor(refusal: string) {
    super(`write gate refused: ${refusal}`);
    this.name = "WritesRefusedError";
  }
}

/**
 * Throwing form — call before the FIRST create of a run, never per record. Passing this is
 * a fact about the run, and re-checking it per record would only add API calls.
 */
export function assertWritesAllowed(profile: OrgProfile, org: OrgClassification): string {
  const verdict = evaluateWriteGate(profile, org);
  if (!verdict.allowed) throw new WritesRefusedError(verdict.refusal!);
  return verdict.because!;
}

/**
 * Is a name- or prefix-scoped sweep permitted here? On a client-facing org it never is:
 * a prefix sweep deletes by INFERENCE and can reach records this tool did not create.
 * Ledger-scoped deletion by recorded Id stays available and is always the primary path.
 */
export function prefixSweepAllowed(profile: OrgProfile): boolean {
  return profile.clientFacing !== true;
}
export * from "./delete-readiness";
