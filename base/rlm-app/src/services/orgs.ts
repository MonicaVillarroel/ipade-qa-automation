// ══════════════════════════════════════════════════════════
// ── The orgs an engagement declares — the files, and what each org says about itself ──
// ══════════════════════════════════════════════════════════
//
// The UI treats an org as runtime state it can list, switch and probe; this base treats an org as an
// engagement input, hand-authored and in git (`custom/{client}/org/{org}.json`, DATA-LAYOUT §4). The
// READ half of that gap is what lives here: the registry on disk, the rows the header renders from it,
// and the two live probes — "is this org usable right now" and "what kind of org is it" — each of which
// is honest about the distinction it draws, because the UI offers a different fix for each answer.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isOrgConfigFile, type OrgProfile } from "@rlm/contracts";
import {
  type ConnectionFactory,
  loadOrgProfile,
  type OrgClassification,
  readOrgClassification,
  redactText,
} from "@rlm/infra";

/** One org file. Exactly one of `profile` / `error` is present. */
export interface OrgEntry {
  profile?: OrgProfile;
  file: string;
  error?: string;
}

/**
 * Every org this engagement declares. A file that fails to load is REPORTED as a broken entry rather
 * than dropped — an org silently missing from the list looks like an org that was never configured,
 * and someone then adds it a second time.
 */
export function listOrgs(orgDir: string): OrgEntry[] {
  if (!existsSync(orgDir)) return [];
  const entries: OrgEntry[] = readdirSync(orgDir)
    .filter(isOrgConfigFile)
    .filter((f) => !notAnOrgConfig(join(orgDir, f)))
    .sort()
    .map((f) => {
      try {
        return { profile: loadOrgProfile(join(orgDir, f)), file: f };
      } catch (e) {
        return { file: f, error: (e as Error).message };
      }
    });
  return withoutAmbiguity(entries);
}

/**
 * A JSON file in the org folder that is not an org config at all — a record of shares, a note — is skipped
 * silently: it is not an org, so it is not a sandbox, broken or otherwise. An org config always names its CLI
 * alias. A file that does not even parse stays in the list as unreadable: it may be a damaged org config.
 */
function notAnOrgConfig(path: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return false;
  }
  return !parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as { alias?: unknown }).alias !== "string";
}

/**
 * Two configs that claim one org id, or one CLI alias, are BOTH refused — not the first one taken. The switch
 * looks an org up by alias and every directory is keyed by org id, so either duplicate makes "which org am I
 * on" a matter of file order. Each entry keeps its file name and says which other file it collides with; a
 * broken entry carries no profile, so it can be shown but never activated.
 */
function withoutAmbiguity(entries: OrgEntry[]): OrgEntry[] {
  const claims = (key: "org" | "alias") => {
    const by = new Map<string, string[]>();
    for (const e of entries) {
      const v = e.profile?.[key];
      if (typeof v === "string") by.set(v, [...(by.get(v) ?? []), e.file]);
    }
    return by;
  };
  const orgs = claims("org");
  const aliases = claims("alias");
  return entries.map((e) => {
    if (!e.profile) return e;
    const problems = [
      (orgs.get(e.profile.org) ?? []).length > 1 ? `org id "${e.profile.org}" is also declared by ${others(orgs.get(e.profile.org)!, e.file)}` : "",
      (aliases.get(e.profile.alias) ?? []).length > 1 ? `alias "${e.profile.alias}" is also used by ${others(aliases.get(e.profile.alias)!, e.file)}` : "",
    ].filter(Boolean);
    return problems.length ? { file: e.file, error: `ambiguous — ${problems.join("; ")}; neither can be activated until one changes` } : e;
  });
}

function others(files: readonly string[], self: string): string {
  return files.filter((f) => f !== self).join(", ");
}

/** The loaded org with this alias, or undefined — the switch and the status probe both look up by alias. */
export function orgByAlias(orgs: readonly OrgEntry[], alias: string | undefined): OrgProfile | undefined {
  return orgEntryByAlias(orgs, alias)?.profile;
}

/** The registry ROW with this alias — its profile and its file together, which is what a switch activates. */
export function orgEntryByAlias(orgs: readonly OrgEntry[], alias: string | undefined): OrgEntry | undefined {
  return orgs.find((o) => o.profile?.alias === alias);
}

/**
 * How this org authenticates, in the vocabulary the UI renders.
 *
 * Reports what ACTUALLY RUNS, not what the config declares, and the gap between those was a live
 * defect: this read `"eca"` off `authMethod` while every connection in this server was built with
 * `SfCliAuth` directly. An org configured for an External Client App was therefore badged `eca` in
 * the UI while its calls went through the CLI — a false statement about which credential is in use,
 * and the same class of defect as a test record naming the wrong executor.
 *
 * Connections now come from `ConnectionFactory`, which does pick the strategy from `authMethod`. The
 * badge nevertheless stays pinned to `"cli"`, because the UI door is proven only for a CLI token: an
 * ECA token as a session cookie is unmeasured, and the ECA frontdoor path was measured to fail —
 * `403 Invalid_Scope`. On an org declaring ECA this badge would be wrong in the other direction, and
 * the honest fix is to measure that path, not to read the field.
 */
export function methodOf(_p: OrgProfile): "cli" | "eca" {
  return "cli";
}

/**
 * Onboarding, answered rather than refused: are any orgs declared, and is one loaded. In this base the
 * answer is yes as soon as `org/{org}.json` exists — an org is a file in git, not a wizard.
 */
export function onboardStatus(orgs: readonly OrgEntry[]): Record<string, unknown> {
  return {
    hasSandboxes: orgs.some((o) => o.profile),
    activeConfigured: true,
    count: orgs.filter((o) => o.profile).length,
    ...(orgs.some((o) => o.error)
      ? { unreadable: orgs.filter((o) => o.error).map((o) => `${o.file}: ${o.error}`) }
      : {}),
  };
}

/** The org list the header renders — a broken file is a row that says so, with its filename as the alias. */
export function sandboxRows(orgs: readonly OrgEntry[], activeOrg: string): Array<Record<string, unknown>> {
  return orgs.map((o) =>
    o.profile
      ? {
          alias: o.profile.alias,
          label: o.profile.label ?? o.profile.org,
          method: methodOf(o.profile),
          active: o.profile.org === activeOrg,
        }
      : // `broken`: shown so nobody adds it again, never offered as a switch (it has no profile to activate).
        { alias: o.file, label: `${o.file} — unreadable`, method: "cli", active: false, broken: true },
  );
}

/**
 * Is this org actually usable right now? An HONEST probe, and the distinction it draws is the point:
 * a CLI with no stored token never touches the network, which needs a re-auth; an unreachable host
 * needs a retry. The UI offers different recovery for each, so collapsing them into "not connected"
 * sends people to the wrong fix.
 */
export async function authStatus(factory: ConnectionFactory, p: OrgProfile): Promise<Record<string, unknown>> {
  try {
    await factory.get(p).conn.limits();
    return { authed: true, reachable: true };
  } catch (e) {
    const reason = redactText((e as Error).message);
    const networkish = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed/i.test(reason);
    return { authed: false, reachable: !networkish, reason };
  }
}

/**
 * `kind` is READ from the org, not assumed from the word "sandbox". The header used to print a
 * hardcoded "Sandbox" next to the org name; on one engagement's org that is false — it answers
 * IsSandbox false and is a trial-limited demo. A UI that misstates what kind of org is connected is
 * the last place a misstatement belongs, because the write gate turns on exactly this fact.
 */
export function orgKindLabel(c: OrgClassification): string {
  return c.isSandbox ? "Sandbox" : c.trialExpirationDate ? "Demo / trial" : `Production (${c.organizationType})`;
}

/**
 * The active org, as the header shows it. The username costs a CLI spawn and is memoised; if the
 * token is dead it is simply omitted rather than failing the whole header — the `/status` probe is
 * what reports that. The kind is omitted the same way when the org cannot be asked.
 */
export async function describeActiveOrg(factory: ConnectionFactory, profile: OrgProfile): Promise<Record<string, unknown>> {
  let username: string | undefined;
  try {
    username = (await factory.get(profile).strategy.resolve()).username;
  } catch {
    /* unauthenticated — /status says so, and says what to do about it */
  }
  let kind: string | undefined;
  try {
    kind = orgKindLabel(await readOrgClassification(factory.get(profile).conn));
  } catch {
    /* unreachable or unauthenticated — the label stays absent rather than guessing */
  }
  // The connected user's profile, as the org names it ("System Administrator"): what the pages show for "who a
  // test runs as" when no persona is chosen. Asked of the org, never assumed; absent when it cannot be read.
  let userProfile: string | undefined;
  if (username) {
    try {
      const r = (await factory.get(profile).conn.query(`SELECT Profile.Name FROM User WHERE Username = '${username.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' LIMIT 1`)) as {
        records?: Array<{ Profile?: { Name?: unknown } | null }>;
      };
      const name = r.records?.[0]?.Profile?.Name;
      if (typeof name === "string" && name) userProfile = name;
    } catch {
      /* unreadable: the pages fall back to the neutral "Org user" */
    }
  }
  return {
    alias: profile.alias,
    label: profile.label ?? profile.org,
    instanceUrl: profile.instanceUrl,
    method: methodOf(profile),
    ...(username ? { username } : {}),
    ...(userProfile ? { userProfile } : {}),
    ...(kind ? { kind } : {}),
  };
}

/**
 * The status strip's contract. `dailyUsed` is derived, never counted here: the daily counter is per
 * ORG and other jobs move it, so "calls this run" is a different number and presenting one as the
 * other is how a strip once printed a negative.
 */
export function limitsSummary(
  raw: Record<string, { Max: number; Remaining: number }>,
  org: string,
): Record<string, unknown> {
  const daily = raw["DailyApiRequests"];
  if (!daily) return { error: "org /limits returned no DailyApiRequests" };
  const storage = raw["DataStorageMB"];
  return {
    org,
    dailyMax: daily.Max,
    dailyUsed: daily.Max - daily.Remaining,
    remaining: daily.Remaining,
    remainingPct: Math.round((daily.Remaining / daily.Max) * 100),
    ...(storage ? { storageUsed: storage.Max - storage.Remaining, storageMax: storage.Max } : {}),
  };
}
