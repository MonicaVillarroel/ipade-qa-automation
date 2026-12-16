// ══════════════════════════════════════════════════════════
// ── openAs — how an entry point obtains the identities a run acts as ──
// ══════════════════════════════════════════════════════════
//
// Every entry point that starts a run calls this — the CLI doors with `--persona <id>`, the server's run
// routes with the persona the browser's selector sent — so the choice of WHO a run acts as, and the proof
// of it, is written once. It moved here from `scripts/lib/` when the server became its second consumer. It resolves the persona against the engagement's policy and
// the org config, asks the org whose token it holds (`ConnectionFactory.open`), and returns the connection
// together with the one line a run prints about its identity: PROVEN with the org's own answer, or INERT
// with the reason no check ran.
//
// ── Two identities: the persona under test, and the one that cleans up ──
//
// The policy names a cleanup persona because the role under test is usually not allowed to delete what
// it creates. When the acting persona is not that role, this opens the cleanup persona too — proven the
// same way — and the door hands it to the run as `cleanupConn`. `WriteSession` then reads the write gate
// through it, checks both tokens belong to one org, and does teardown, adoption and deletion as it.
// A policy that declares no cleanup persona cleans up as the org's own alias — the rule the port states
// (`PersonaPolicy.cleanup`) and `npm run cleanup` follows — and the cleanup line names it either way.
//
// No `--persona` means the policy's default role, then the org default — the same order `resolvePersona`
// applies everywhere. `--persona default` names the org's own alias explicitly.
//
// ── Then each identity is held to what its job needs — two checks, reported apart ──
//
// A verified username says WHO; with each colleague binding their own users it no longer says what that user
// may do. Two checks answer that, and neither stands in for the other:
//   - ASSIGNMENTS (`rights.ts`): the profile, sets, groups and licenses match the role's spec by name, and no
//     group is mid-recalculation — the user was set up like the role;
//   - CAPABILITIES (`capabilities.ts`): the platform, asked AS the user, says it can do what the role needs and
//     cannot do what the role forbids — what that set-up actually amounts to.
// Each runs when the role (or, for cleanup, the policy) states it. Unfit, unreadable or unverified is a refusal
// by name before the run is handed its connections — never a run under another user — and the line says
// exactly which checks ran, so "assignments match" is never read as "rights proven".

import type { EngagementPorts, OrgProfile, PersonaCapabilities, PersonaPolicy, PersonaRights, RunPersona } from "@rlm/contracts";
import { judgeCapabilities, readCapabilities } from "./capabilities";
import { ConnectionFactory, type AccessIdentity, type VerifiedAccess } from "./factory";
import { IdentityMismatchError, PersonaRefusedError, resolvePersona } from "./identity";
import { isLoginAsAlias, type LoginAsMinter } from "./login-as";
import { assessRights, type RightsAssessment } from "./rights";
import { DEFAULT_PERSONA_ID } from "./types";

export interface OpenAsOptions {
  /** `--persona` as typed; absent → the policy's default, then the org default. */
  requested?: string;
  /**
   * The caller's factory, so its per-identity cache is reused — the server passes its one long-lived
   * factory. Absent → a fresh one, which is right for a CLI process that runs once.
   */
  factory?: ConnectionFactory;
  /**
   * How to perform a Login As, for the fresh factory built when `factory` is absent — on an org whose personas are
   * reached that way (`personaAccess`). A caller passing its own factory gives it there instead.
   */
  loginAs?: LoginAsMinter;
}

export interface OpenedAccess extends VerifiedAccess {
  /** A line body, e.g. `salesRep · qa.seller@example.com · verified by the org`. */
  line: string;
}

export interface OpenedAs extends OpenedAccess {
  /** The cleanup identity when it differs from the acting one; absent → the acting identity cleans up. */
  cleanup?: OpenedAccess;
  /** The `0. cleanup` line body — always present, so the report never leaves WHO deletes to inference. */
  cleanupLine: string;
}

export async function openAs(
  profile: OrgProfile,
  ports: EngagementPorts | undefined,
  o: OpenAsOptions = {},
): Promise<OpenedAs> {
  const policy = ports?.personas;
  const factory = o.factory ?? new ConnectionFactory(undefined, o.loginAs ? { loginAs: o.loginAs } : {});

  // Resolved first, and synchronously: a typo or an unbound role — acting or cleanup — is refused by its
  // own name before any token is asked for.
  const who = resolvePersona(profile, policy, o.requested);
  const cleanupId = policy?.cleanup ?? DEFAULT_PERSONA_ID;
  const separate = cleanupId !== who.personaId;
  if (separate) resolvePersona(profile, policy, cleanupId);

  // ── Whoever DELETES is an identity a person signed in — never one reached with Login As ──
  //
  // A Login-As session is another user's session, minted by an operator for the length of a run. Deleting
  // records through it is a cleanup circumstance this tool has not taken on: the identity that removes a
  // run's records stays the org's own alias, or a persona bound to a CLI alias. Refused by name, before any
  // token is asked for and before anything is created.
  const cleanupAliasDeclared =
    cleanupId === DEFAULT_PERSONA_ID ? profile.alias : (profile.personas?.[cleanupId]?.alias ?? cleanupId);
  if (isLoginAsAlias(cleanupAliasDeclared)) {
    throw new PersonaRefusedError(
      cleanupId,
      `the cleanup identity "${cleanupId}" is reached with Login As on this org, and cleanup does not run through a ` +
        `Login-As session. Leave the policy's \`cleanup\` unset (the org's own user then deletes what a run created), ` +
        `or bind that role to a CLI alias a person signed in. Nothing was created.`,
    );
  }

  const acting = await openOne(factory, profile, ports, who.personaId, who.alias);
  const actingFit = await proveFit(factory, profile, acting, fitSpecFor(policy, who.personaId, "role"), "role");
  const actingLine = actingFit ? `${acting.line} · ${actingFit}` : acting.line;
  if (!separate) {
    const cleanupFit = await proveFit(factory, profile, acting, fitSpecFor(policy, who.personaId, "cleanup"), "cleanup");
    const same = policy?.cleanup
      ? `same identity — ${who.personaId} is the policy's cleanup persona`
      : `same identity — this engagement declares no cleanup persona, so the org's own alias cleans up`;
    return { ...acting, line: actingLine, cleanupLine: cleanupFit ? `${same} · ${cleanupFit}` : same };
  }
  const cleanupAlias = cleanupId === DEFAULT_PERSONA_ID ? profile.alias : (profile.personas?.[cleanupId]?.alias ?? cleanupId);
  const cleanup = await openOne(factory, profile, ports, cleanupId, cleanupAlias);
  const cleanupFit = await proveFit(factory, profile, cleanup, fitSpecFor(policy, cleanupId, "cleanup"), "cleanup");
  const cleanupLine = cleanupFit ? `${cleanup.line} · ${cleanupFit}` : cleanup.line;
  return { ...acting, line: actingLine, cleanup: { ...cleanup, line: cleanupLine }, cleanupLine };
}

/** What one job — a role, or cleanup — states its identity must hold and be able to do. */
export interface FitSpec {
  rights?: PersonaRights;
  capabilities?: PersonaCapabilities;
}

/** The two checks' results, each present only when its spec was stated. */
export interface FitAssessment {
  assignments?: RightsAssessment;
  capabilities?: RightsAssessment;
}

/** The spec a job states: the role's own, or — for the identity that cleans up — the policy's cleanup spec. */
export function fitSpecFor(policy: PersonaPolicy | undefined, personaId: string, job: "role" | "cleanup"): FitSpec {
  if (job === "cleanup") {
    return {
      ...(policy?.cleanupRights ? { rights: policy.cleanupRights } : {}),
      ...(policy?.cleanupCapabilities ? { capabilities: policy.cleanupCapabilities } : {}),
    };
  }
  const role = policy?.roles.find((r) => r.id === personaId);
  return { ...(role?.rights ? { rights: role.rights } : {}), ...(role?.capabilities ? { capabilities: role.capabilities } : {}) };
}

/**
 * One reading of a `FitAssessment`: ready or not, the reasons, and what was actually established — so every
 * caller words "assignments match" and "capabilities verified" the same way and never conflates them.
 */
export function fitVerdict(
  f: FitAssessment | undefined,
): { ready: boolean; reasons: string[]; established: Array<"assignments" | "capabilities"> } {
  const parts = [
    ["assignments", f?.assignments],
    ["capabilities", f?.capabilities],
  ] as const;
  const reasons: string[] = [];
  const established: Array<"assignments" | "capabilities"> = [];
  for (const [kind, v] of parts) {
    if (!v) continue;
    if (!v.checked) reasons.push(v.reason);
    else if (v.problems.length) reasons.push(...v.problems);
    else established.push(kind);
  }
  return { ready: reasons.length === 0, reasons: [...new Set(reasons)], established };
}

/**
 * Hold an opened identity to what its job needs and return the words its line gains, or `undefined` when nothing
 * is stated (then nothing is claimed). Every other outcome is a refusal BEFORE the run creates anything: a user
 * unfit for the job, rights nobody could read, or an identity whose username is unknown. Never a quiet fall back
 * to another user: the point is which user acted.
 */
async function proveFit(
  factory: ConnectionFactory,
  profile: OrgProfile,
  access: OpenedAccess,
  spec: FitSpec,
  job: "role" | "cleanup",
): Promise<string | undefined> {
  const f = await assessFit(factory, profile, access, spec, job);
  if (!f) return undefined;
  const v = fitVerdict(f);
  if (!v.ready) {
    const unread = [f.assignments, f.capabilities].find((x) => x && !x.checked);
    throw new PersonaRefusedError(
      access.identity.personaId,
      unread && !unread.checked && v.reasons.length === 1 ? unread.reason : fitRefusal(access, job, v.reasons),
    );
  }
  return fitWords(f, job);
}

/** What a line says about an identity whose checks passed — exactly the checks that ran, and the one that did not. */
export function fitWords(f: FitAssessment, job: "role" | "cleanup"): string {
  const words: string[] = [];
  if (f.assignments) words.push(job === "role" ? "assignments match the role" : "assignments fit cleanup");
  if (f.capabilities) words.push(job === "role" ? "capabilities verified for the role" : "cleanup capabilities verified");
  else words.push("effective rights NOT checked (no capabilities stated)");
  return words.join(" · ");
}

/** The refusal sentence for an identity found unfit — one wording for a run and for the Run as list. */
export function fitRefusal(access: { identity: AccessIdentity }, job: "role" | "cleanup", problems: readonly string[]): string {
  const who = access.identity.verified ? access.identity.username : access.identity.alias;
  return `${who} is not fit ${job === "role" ? `for the role "${access.identity.personaId}"` : "to clean up"}: ${problems.join("; ")}`;
}

/**
 * `proveFit` without the throw — what the Run as list shows beside each identity, so an unfit binding reads as
 * such before anyone presses Run. `undefined` when the job states nothing.
 *
 * Assignments are read first through the org's own user (usually able to see other users' assignments), then
 * through the identity itself. Capabilities are read ONLY through the identity itself: the point is what the
 * platform answers for that user.
 */
export async function assessFit(
  factory: ConnectionFactory,
  profile: OrgProfile,
  access: VerifiedAccess,
  spec: FitSpec,
  job: "role" | "cleanup",
): Promise<FitAssessment | undefined> {
  if (!spec.rights && !spec.capabilities) return undefined;
  const id = access.identity.personaId;
  const what = job === "role" ? `the role "${id}"` : "cleanup";
  if (!access.identity.verified) {
    const unverified: RightsAssessment = {
      checked: false,
      reason:
        `${job === "role" ? "persona" : "cleanup identity"} "${id}" is not verified (${access.identity.inert}) — ` +
        `its rights cannot be checked against what ${what} needs, so it is not used. Connect it in Run as, which records the username the org answers with.`,
    };
    return { ...(spec.rights ? { assignments: unverified } : {}), ...(spec.capabilities ? { capabilities: unverified } : {}) };
  }
  const username = access.identity.username;
  const out: FitAssessment = {};
  if (spec.rights) {
    const v = await assessRights([factory.get(profile).conn, access.conn], username, spec.rights);
    out.assignments = v.checked ? v : { checked: false, reason: `${username}: assignments could not be read, so its fitness for ${what} is unknown — ${v.reason}` };
  }
  if (spec.capabilities) {
    try {
      out.capabilities = { checked: true, problems: judgeCapabilities(spec.capabilities, await readCapabilities(access.conn, spec.capabilities)) };
    } catch (e) {
      out.capabilities = {
        checked: false,
        reason: `${username}: capabilities could not be read as this user, so its fitness for ${what} is unknown — ${(e as Error).message.split("\n")[0]}`,
      };
    }
  }
  return out;
}

async function openOne(
  factory: ConnectionFactory,
  profile: OrgProfile,
  ports: EngagementPorts | undefined,
  personaId: string,
  alias: string,
): Promise<OpenedAccess> {
  const policy = ports?.personas;
  let access: VerifiedAccess;
  try {
    access = await factory.open(profile, { personaId, ...(policy ? { policy } : {}) });
  } catch (e) {
    if (e instanceof PersonaRefusedError || e instanceof IdentityMismatchError) throw e;
    if (isLoginAsAlias(alias)) {
      // Reached with Login As: there is no alias to sign in, so the CLI hint below would be wrong advice. The platform's
      // own reason — no Login-As right, an inactive user, no browser — is the message, and it is never widened around.
      throw new PersonaRefusedError(personaId, `could not switch into persona "${personaId}" with Login As: ${errorCause(e)}`);
    }
    // Usually a persona nobody has logged in yet, but not always — so the message states the cause as the
    // CLI gave it and offers the login as the likely fix, not as the diagnosis. Raised before the flow
    // starts, so it is a refusal: reported as a failure, the door would add that records may remain.
    throw new PersonaRefusedError(
      personaId,
      `could not open persona "${personaId}" (alias "${alias}"): ${errorCause(e)}. If nobody has logged ` +
        `this alias in yet: \`sf org login web --alias ${alias} --instance-url ${profile.instanceUrl}\``,
    );
  }
  return { ...access, line: identityLine(access.identity) };
}

/**
 * An error as ONE line with its reason kept. The CLI puts the reason on the line AFTER its own prefix,
 * then a help pointer — keeping only the first line loses exactly the part worth reading.
 */
export function errorCause(e: unknown): string {
  return (e as Error).message
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^See more help/i.test(l))
    .join(" ")
    .replace(/\.+$/, "");
}

/**
 * What the run's artifacts record about WHO — built from what `openAs` proved, so a report can never
 * carry a username the org did not answer with under `verified: true`.
 */
export function runPersona(opened: OpenedAs, policy: PersonaPolicy | undefined): RunPersona {
  const one = (id: AccessIdentity) => {
    const label = policy?.roles.find((r) => r.id === id.personaId)?.label;
    return {
      id: id.personaId,
      ...(label ? { label } : {}),
      verified: id.verified,
      ...(id.verified ? { username: id.username } : {}),
    };
  };
  return {
    ...one(opened.identity),
    ...(opened.cleanup ? { cleanup: one(opened.cleanup.identity) } : {}),
  };
}

/** One line, redaction-safe: a role, a username and how it is known — never a token or a URL. */
export function identityLine(id: AccessIdentity): string {
  return id.verified
    ? `${id.personaId} · ${id.username} · verified by the org`
    : `${id.personaId} · alias ${id.alias} · NOT verified — ${id.inert}`;
}
