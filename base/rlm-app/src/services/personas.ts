// ══════════════════════════════════════════════════════════
// ── WHO a run can act as — the header's `Run as` list, and the org's own word on each identity ──
// ══════════════════════════════════════════════════════════
//
// The engagement's roles, which of them this org binds, the org's own alias, and which role is the
// default and which cleans up. On request the ORG is asked about each bound identity — the same
// `userinfo` proof a run makes — so an alias nobody has logged in shows as such in the list, instead
// of as a refusal after the operator pressed Run. Plain facts, no secrets: usernames are what the
// report already prints. Signing a persona in is `routes/persona-login.ts`; this is the read side.

import type { OrgProfile, PersonaPolicy } from "@rlm/contracts";
import {
  assessFit,
  type ConnectionFactory,
  DEFAULT_PERSONA_ID,
  errorCause,
  type FitAssessment,
  fitRefusal,
  fitSpecFor,
  fitVerdict,
  fitWords,
  redactText,
  type VerifiedAccess,
} from "@rlm/infra";

export interface PersonaOption {
  id: string;
  label: string;
  /** Whether THIS org names an alias for the role — the org user is always bound. */
  bound: boolean;
  username?: string;
  /** The CLI alias a bound role signs in through — what Rebind proposes to replace. Not a secret. */
  alias?: string;
  /** For a role not bound here: the alias `Connect` proposes, `{org}-{role}` — the person may type another. */
  connectAlias?: string;
  /**
   * `"login-as"` → the role is the team's shared QA user, reached through the person's OWN sign-in with Salesforce's
   * Login As (`OrgProfile.personaAccess`). There is nothing to connect, rebind or log in for it, and no alias.
   */
  via?: "login-as";
}

/** How an identity's rights are judged — `assessFit` in production; a test passes its own verdicts. */
export type FitJudge = typeof assessFit;

/** The org's own user first, then every role the policy declares, bound or not. */
export function personaOptions(profile: OrgProfile, policy?: PersonaPolicy): PersonaOption[] {
  return [
    {
      id: DEFAULT_PERSONA_ID,
      label: "Org user",
      bound: true,
      ...(profile.username ? { username: profile.username } : {}),
    },
    ...(policy?.roles ?? []).map((r): PersonaOption => {
      const binding = profile.personas?.[r.id];
      // A Login-As role: bound by the org's shared config, reached through the person's own sign-in. Its alias is an
      // internal marker, not a CLI alias, so it is not shown and nothing offers to sign it in.
      if (binding && profile.personaAccess) return { id: r.id, label: r.label, bound: true, username: binding.username, via: "login-as" };
      return binding
        ? { id: r.id, label: r.label, bound: true, username: binding.username, alias: binding.alias }
        : { id: r.id, label: r.label, bound: false, connectAlias: `${profile.org}-${r.id.toLowerCase()}` };
    }),
  ];
}

/**
 * Each BOUND option, proven against the org — verified with its username, unverified with the reason
 * the proof was inert, or failed with the CLI's reason. The one failure with a known fix is "nobody
 * has logged this alias in on this machine", said as the command to run.
 *
 * Then held to what its job needs, as a run would be (`openAs`): the role's spec, and cleanup's for the identity
 * that cleans up — assignments and capabilities reported apart (`judgeIdentity`). `ready` is the one answer the
 * list needs — would a run accept this identity — and `notReady` says why not, in the run's own words.
 */
export async function verifyPersonas(
  factory: ConnectionFactory,
  profile: OrgProfile,
  policy: PersonaPolicy | undefined,
  options: readonly PersonaOption[],
  judge: FitJudge = assessFit,
): Promise<Array<Record<string, unknown>>> {
  return Promise.all(
    options
      .filter((o) => o.bound)
      .map(async (o) => {
        try {
          const a = await factory.open(profile, { personaId: o.id, ...(policy ? { policy } : {}) });
          const fit = await judgeIdentity(factory, profile, policy, a, judge);
          return {
            id: o.id,
            ok: true,
            ...(a.identity.verified ? { username: a.identity.username } : { unverified: a.identity.inert }),
            ...fit,
          };
        } catch (e) {
          // One line with the CLI's reason kept (`errorCause`), and redacted: an `sf` error carries a
          // help pointer, never a token, but the redaction is not optional on anything this server sends.
          const reason = redactText(errorCause(e));
          const alias = o.id === DEFAULT_PERSONA_ID ? profile.alias : profile.personas?.[o.id]?.alias;
          const loggedOut = /No authorization information/i.test(reason) && alias;
          return {
            id: o.id,
            ok: false,
            ready: false,
            reason,
            ...(loggedOut ? { login: `sf org login web --alias ${alias} --instance-url ${profile.instanceUrl}` } : {}),
          };
        }
      }),
  );
}

/** What one opened identity amounts to for the jobs it does — the shape both the list and Connect report. */
export interface IdentityFitness {
  /** Would a run accept this identity for every job it does here? */
  ready: boolean;
  /** Why not — the run's own refusal words. */
  notReady?: string;
  /** Exactly what was established, e.g. "assignments match the role · capabilities verified for the role". */
  checks?: string;
  role?: FitAssessment;
  cleanup?: FitAssessment;
}

/**
 * Judge one opened identity: against its role's spec, and against cleanup's when it is the identity that cleans
 * up. A problem under cleanup is worded as cleanup's, because one user can fit its role and still be unable to
 * delete what runs create.
 */
export async function judgeIdentity(
  factory: ConnectionFactory,
  profile: OrgProfile,
  policy: PersonaPolicy | undefined,
  access: VerifiedAccess,
  judge: FitJudge = assessFit,
): Promise<IdentityFitness> {
  const id = access.identity.personaId;
  const isCleanup = id === (policy?.cleanup ?? DEFAULT_PERSONA_ID);
  const role = await judge(factory, profile, access, fitSpecFor(policy, id, "role"), "role");
  const cleanup = isCleanup ? await judge(factory, profile, access, fitSpecFor(policy, id, "cleanup"), "cleanup") : undefined;
  const notReady: string[] = [];
  const words: string[] = [];
  for (const [f, job] of [
    [role, "role"],
    [cleanup, "cleanup"],
  ] as const) {
    if (!f) continue;
    const v = fitVerdict(f);
    if (v.ready) words.push(fitWords(f, job));
    else {
      const unread = [f.assignments, f.capabilities].find((x) => x && !x.checked);
      notReady.push(unread && !unread.checked && v.reasons.length === 1 ? unread.reason : fitRefusal(access, job, v.reasons));
    }
  }
  return {
    ready: notReady.length === 0,
    ...(notReady.length ? { notReady: notReady.join(" · ") } : {}),
    ...(words.length ? { checks: words.join(" · ") } : {}),
    ...(role ? { role } : {}),
    ...(cleanup ? { cleanup } : {}),
  };
}

/** The `/api/core/personas` answer — the list, and the org's word on each when `verify` is asked. */
export async function describePersonas(
  factory: ConnectionFactory,
  profile: OrgProfile,
  policy: PersonaPolicy | undefined,
  verify: boolean,
): Promise<Record<string, unknown>> {
  const options = personaOptions(profile, policy);
  const status = verify ? await verifyPersonas(factory, profile, policy, options) : undefined;
  return {
    org: profile.org,
    // Whose users these are: the person's own local file, or the shared config everyone starts from.
    identity: profile.identityFile ? { source: "local", file: profile.identityFile } : { source: "shared" },
    declared: Boolean(policy),
    default: policy?.default ?? DEFAULT_PERSONA_ID,
    cleanup: policy?.cleanup ?? DEFAULT_PERSONA_ID,
    options,
    ...(status ? { status } : {}),
  };
}

/** One verdict for one identity — what `Connect` reports right after a binding is saved. `undefined` → nothing stated. */
export async function fitnessOf(
  factory: ConnectionFactory,
  profile: OrgProfile,
  policy: PersonaPolicy | undefined,
  personaId: string,
  judge: FitJudge = assessFit,
): Promise<IdentityFitness | undefined> {
  const access = await factory.open(profile, { personaId, ...(policy ? { policy } : {}) });
  const fit = await judgeIdentity(factory, profile, policy, access, judge);
  return fit.role || fit.cleanup ? fit : undefined;
}
