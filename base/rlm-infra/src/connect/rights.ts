// ══════════════════════════════════════════════════════════
// ── What a persona's user may do — read from the org, held to the role's stated rights ──
// ══════════════════════════════════════════════════════════
//
// The identity check (`identity.ts`) proves WHO a token belongs to. This checks that user's ASSIGNMENTS against
// the role's spec — by name — the step that matters once every colleague binds their own users. It is the
// first of two checks and not the proof: matching names do not say what a set grants (`capabilities.ts` asks
// the platform that, as the user). Permissions in
// Salesforce add up, so a user holding an administrator's sets runs every "seller" test with the
// administrator's rights; a test of what the seller may NOT do then passes for the wrong reason. The role's
// rights are stated once, by the engagement (`PersonaRights`), and every binding is held to them.
//
// Everything is compared by API name — profile name, permission set `Name`, group and license
// `DeveloperName` — never by Id: Ids differ between sandboxes, names are what an engagement can state.
//
// A rights read needs to see other users' assignments, which not every user may. So it is asked of a list of
// readers in order — the org's own user first, then the identity itself — and when none can answer the result
// is NOT CHECKED with every reason, never a pass: an unreadable answer is not a fit user.

import type { PersonaRights } from "@rlm/contracts";
import { soqlEscape } from "../soql/escape";

/** The part of a connection this needs — so a test can answer the three queries without an org. */
export interface RightsReader {
  query<T = Record<string, unknown>>(soql: string): Promise<{ records: T[] }>;
}

/** What one user holds, by API name. */
export interface HeldRights {
  username: string;
  profile: string | null;
  /** Assigned directly — not the profile's own set, not a group's aggregate set. */
  permissionSets: string[];
  permissionSetGroups: string[];
  permissionSetLicenses: string[];
  /** Each assigned group's recalculation status — `Updated` when its aggregate is final. */
  groupStatus: Record<string, string>;
}

export async function readHeldRights(conn: RightsReader, username: string): Promise<HeldRights> {
  const u = soqlEscape(username);
  const user = await conn.query<{ Profile?: { Name?: string } | null }>(`SELECT Profile.Name FROM User WHERE Username = '${u}'`);
  if (user.records.length !== 1) {
    throw new Error(`${username} is not visible to the reading user (${user.records.length} rows) — its rights cannot be read`);
  }
  const assigned = await conn.query<{
    PermissionSet?: { Name?: string; IsOwnedByProfile?: boolean } | null;
    PermissionSetGroup?: { DeveloperName?: string; Status?: string } | null;
  }>(
    `SELECT PermissionSet.Name, PermissionSet.IsOwnedByProfile, PermissionSetGroup.DeveloperName, PermissionSetGroup.Status ` +
      `FROM PermissionSetAssignment WHERE Assignee.Username = '${u}'`,
  );
  const licenses = await conn.query<{ PermissionSetLicense?: { DeveloperName?: string } | null }>(
    `SELECT PermissionSetLicense.DeveloperName FROM PermissionSetLicenseAssign WHERE Assignee.Username = '${u}'`,
  );
  const sets: string[] = [];
  const groups: string[] = [];
  const groupStatus: Record<string, string> = {};
  for (const r of assigned.records) {
    // A group assignment is a row whose permission set is the group's aggregate — counted as the group,
    // never as a set. The profile's own set is the profile, already read above.
    if (r.PermissionSetGroup?.DeveloperName) {
      groups.push(r.PermissionSetGroup.DeveloperName);
      groupStatus[r.PermissionSetGroup.DeveloperName] = r.PermissionSetGroup.Status ?? "unknown";
    }
    else if (r.PermissionSet?.Name && !r.PermissionSet.IsOwnedByProfile) sets.push(r.PermissionSet.Name);
  }
  return {
    username,
    profile: user.records[0]?.Profile?.Name ?? null,
    permissionSets: sets.sort(),
    permissionSetGroups: groups.sort(),
    permissionSetLicenses: licenses.records.map((r) => r.PermissionSetLicense?.DeveloperName).filter((d): d is string => Boolean(d)).sort(),
    groupStatus,
  };
}

const KINDS = [
  ["permissionSets", "permission set"],
  ["permissionSetGroups", "permission set group"],
  ["permissionSetLicenses", "permission set license"],
] as const;

/**
 * Every way `held`'s ASSIGNMENTS depart from `spec`, as sentences — empty when they match. An `exclusive` spec
 * also names each permission set and group beyond its lists; licenses are never "extra": a license only enables
 * a set, it grants nothing alone. A group still recalculating is named too. Matching names say the user was set
 * up like the role, not what that set-up allows — `capabilities.ts` asks the platform that.
 */
export function judgeRights(spec: PersonaRights, held: HeldRights): string[] {
  const norm = (s: string) => s.trim().toLowerCase();
  const problems: string[] = [];
  if (spec.profile && norm(held.profile ?? "") !== norm(spec.profile)) {
    problems.push(`profile is "${held.profile ?? "(none)"}", the role needs "${spec.profile}"`);
  }
  for (const [key, noun] of KINDS) {
    const has = new Set(held[key].map(norm));
    const missing = (spec[key] ?? []).filter((n) => !has.has(norm(n)));
    if (missing.length) problems.push(`missing ${noun}: ${missing.join(", ")}`);
  }
  // A group whose aggregate is being recalculated grants rights that are not final — not a fit user YET.
  for (const [group, status] of Object.entries(held.groupStatus ?? {})) {
    if (status !== "Updated") problems.push(`permission set group ${group} is not recalculated (Status ${status}) — its effective rights are not final`);
  }
  if (spec.exclusive) {
    for (const [key, noun] of KINDS.slice(0, 2)) {
      const allowed = new Set((spec[key] ?? []).map(norm));
      const extra = held[key].filter((n) => !allowed.has(norm(n)));
      if (extra.length) problems.push(`holds ${noun} beyond the role: ${extra.join(", ")}`);
    }
  }
  return problems;
}

export type RightsAssessment = { checked: true; problems: string[] } | { checked: false; reason: string };

/** Read `username`'s rights through the first reader able to, and judge them against `spec`. */
export async function assessRights(readers: readonly RightsReader[], username: string, spec: PersonaRights): Promise<RightsAssessment> {
  const reasons: string[] = [];
  for (const r of readers) {
    try {
      return { checked: true, problems: judgeRights(spec, await readHeldRights(r, username)) };
    } catch (e) {
      reasons.push((e as Error).message.split("\n")[0]!);
    }
  }
  return { checked: false, reason: reasons.join("; ") || "no reader was available" };
}
