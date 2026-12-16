// ══════════════════════════════════════════════════════════
// ── persona-login — sign a persona's alias in, then PROVE who it is ──
// ══════════════════════════════════════════════════════════
//
// `POST /api/core/personas/login`. The server does not run an OAuth flow: `sf org login web` does — it
// opens the browser, catches the callback and stores the token. What the server adds is the step a
// person cannot see: asking the ORG whose token the CLI just stored.
//
// ── Why that step, and why a mismatch is UNDONE rather than reported ──
//
// A browser already signed in to the org as someone else authorizes as THEM — measured on this project
// while binding the first persona: the admin's session would have been stored under the seller's alias.
// Every later run would then refuse (the identity check catches it), but the wrong user's token would
// sit under the persona's name until someone found it. So a mismatch logs the alias straight back out
// and says who the browser was signed in as — the operator's fix is to sign out there and try again.
//
// Replaces the 501 the harvested `/connect` answered with. Its reason — "the server cannot complete an
// interactive OAuth flow it does not own" — is true and beside the point: the CLI owns the flow; the
// server starts it with a fixed argv and checks the outcome against the org.

import type { OrgProfile, PersonaPolicy } from "@rlm/contracts";
import {
  aliasConflict,
  assertOneUserPerRole,
  assertSafeAlias,
  DEFAULT_PERSONA_ID,
  describeUndo,
  IdentityMismatchError,
  resolvePersona,
  undoPlan,
  type AccessIdentity,
  type AliasOwner,
  type CliState,
  type LocalIdentityChange,
  type LoginBrowser,
  type LoginWebInput,
  type UndoStep,
} from "@rlm/infra";
import type { IdentityFitness } from "../services/personas";

/**
 * The CLI state around an interactive sign-in — shared by Log in and Connect. A sign-in writes into the alias
 * table and token store the whole machine shares, so a refused one is undone from a snapshot taken BEFORE it:
 * a user that was signed in before is never logged out, an alias that existed is pointed back (`sign-in.ts`).
 */
export interface SignInDeps {
  /** `sfCliState` in production — aliases and signed-in usernames, no tokens. */
  cliState: () => Promise<CliState>;
  /** `sfUndo` in production. */
  undo: (steps: readonly UndoStep[]) => Promise<void>;
}

/** Undo a refused sign-in exactly, and say what happened — including when the undo itself failed. */
async function undoSignIn(deps: SignInDeps, before: CliState, alias: string, stored: string): Promise<string> {
  const steps = undoPlan(before, alias, stored);
  try {
    await deps.undo(steps);
    return `the sign-in was undone (${describeUndo(steps)})`;
  } catch (e) {
    return `AND the undo failed (${(e as Error).message}) — planned: ${describeUndo(steps)}; check \`sf alias list\` and \`sf org list auth\``;
  }
}

export interface PersonaLoginDeps extends SignInDeps {
  profile: OrgProfile;
  policy?: PersonaPolicy;
  /** `sfLoginWeb` in production. Resolves with the username the CLI stored. */
  login: (input: LoginWebInput) => Promise<string>;
  /** Drop the persona's cached credentials, so the next ask resolves the NEW token. */
  invalidate: (personaId: string) => void;
  /** Ask the org who the persona's token belongs to — `factory.open` in production. */
  verify: (personaId: string) => Promise<AccessIdentity>;
  browser?: LoginBrowser;
  send: (event: object) => void;
}

/**
 * Log one persona in and prove it. Never throws: every outcome is a frame, because the caller has
 * already sent SSE headers and a thrown error could no longer become an HTTP status.
 */
export async function loginPersona(deps: PersonaLoginDeps, personaId: string): Promise<void> {
  const { profile, send } = deps;
  if (personaId !== DEFAULT_PERSONA_ID && profile.personaAccess) {
    send({ type: "error", message: loginAsNothingToSign(personaId, profile.org) });
    return;
  }
  let alias: string;
  let expected: string | undefined;
  try {
    // The same resolution a run uses — an undeclared or unbound role is refused by name, before any
    // browser opens.
    const who = resolvePersona(profile, deps.policy, personaId);
    alias = who.alias;
    expected = "inert" in who ? undefined : who.username;
  } catch (e) {
    send({ type: "error", message: (e as Error).message });
    return;
  }

  let before: CliState;
  try {
    before = await deps.cliState();
  } catch (e) {
    send({ type: "error", message: `could not read the CLI's sign-ins before signing in, so a wrong sign-in could not be undone safely — nothing was started: ${(e as Error).message}` });
    return;
  }

  send({
    type: "log",
    message:
      `opening ${deps.browser ?? "the default browser"} for "${alias}"` +
      (expected ? ` — sign in as ${expected}` : "") +
      `. If that browser is already signed in to this org as someone else, the token will be theirs: ` +
      `sign out there first. A first login may ask for a new password.`,
  });

  let stored: string;
  try {
    stored = await deps.login({
      alias,
      instanceUrl: profile.instanceUrl,
      ...(deps.browser ? { browser: deps.browser } : {}),
    });
  } catch (e) {
    send({ type: "error", message: (e as Error).message });
    return;
  }

  deps.invalidate(personaId);
  try {
    const identity = await deps.verify(personaId);
    send({
      type: "done",
      ok: true,
      id: personaId,
      ...(identity.verified
        ? { username: identity.username, message: `✓ ${identity.username} — verified by the org` }
        : { message: `logged in as ${stored}; identity not verifiable — ${identity.inert}` }),
    });
  } catch (e) {
    if (!(e instanceof IdentityMismatchError)) {
      send({ type: "error", message: `logged in, but the org could not confirm who: ${(e as Error).message}` });
      return;
    }
    const undone = await undoSignIn(deps, before, alias, stored);
    deps.invalidate(personaId);
    send({
      type: "error",
      message: `the browser was signed in as ${e.actual}, not ${e.expected} — ${undone}. Sign out of ${e.actual} in the browser and try again.`,
    });
  }
}

// ══════════════════════════════════════════════════════════
// ── Connect — a person binds THEIR OWN user to a role, on this machine ──
// ══════════════════════════════════════════════════════════
//
// `POST /api/core/personas/connect`. `loginPersona` above signs in a binding that already exists; this makes
// one. The person names only the alias: the username is whoever the CLI stored after the sign-in — what the
// browser was signed in as is the fact, not what someone typed — and the ORG is asked whose token that is
// before anything is written. Then the binding goes to the person's local identity file
// (`org-config/local-identity.ts`), never to the shared config: a colleague's users are theirs.
//
// The alias is checked BEFORE any browser opens (`aliasConflict`): one held by another identity — the org's own
// user, which cleans up; another role; any identity of another sandbox — or by the CLI for something this tool
// does not use, is refused with a free one suggested. An identity's own alias is accepted only on an explicit
// Rebind. A refusal there changes nothing: no sign-in, no undo, no file.
//
// A sign-in refused afterwards — another org's token, a user already behind another role — is undone from the
// snapshot (`undoSignIn`), never by logging out whatever the alias now points at.
// An UNFIT user is saved anyway and reported NOT ready: it is who the person signed in as, the rights may be
// granted later without a new sign-in, and every run refuses it until they are — `openAs` checks each time.

export interface ConnectIdentityDeps extends SignInDeps {
  profile: OrgProfile;
  policy?: PersonaPolicy;
  /** Every alias the tool's org configs use, this org's and every other sandbox's, with whose it is. */
  aliasOwners: () => ReadonlyMap<string, AliasOwner>;
  /** `sfLoginWeb` in production. Resolves with the username the CLI stored. */
  login: (input: LoginWebInput) => Promise<string>;
  /** Prove `candidate` — the profile with the new binding — through the same `open` a run uses: org, then user. */
  prove: (candidate: OrgProfile, personaId: string) => Promise<AccessIdentity>;
  /** Record the change in the person's local identity file; returns its path. */
  save: (change: LocalIdentityChange) => string;
  /** Re-read the active org so the new binding is live; returns the profile now in force. */
  reload: () => OrgProfile;
  /** Judge the identity on the reloaded profile — its role's spec and, if it cleans up, cleanup's. */
  fitness: (profile: OrgProfile, personaId: string) => Promise<IdentityFitness | undefined>;
  browser?: LoginBrowser;
  send: (event: object) => void;
}

/**
 * Bind one identity — `default` (the person's own user) or a declared role. `rebind` says the person means to
 * replace this identity's own sign-in under its existing alias. Never throws: every outcome is a frame.
 */
export async function connectIdentity(deps: ConnectIdentityDeps, personaId: string, alias: string, rebind = false): Promise<void> {
  const { profile, policy, send } = deps;
  const isDefault = personaId === DEFAULT_PERSONA_ID;
  if (!isDefault && profile.personaAccess) {
    send({ type: "error", message: loginAsNothingToSign(personaId, profile.org) });
    return;
  }
  const role = policy?.roles.find((r) => r.id === personaId);
  if (!isDefault && !role) {
    const known = policy?.roles.map((r) => r.id).join(", ") || "(none)";
    send({ type: "error", message: `persona "${personaId}" is not declared by this engagement's persona policy (declared: ${known})` });
    return;
  }
  // The CLI's own guard, reused: the alias reaches a command line, and one rule for it is enough.
  try {
    assertSafeAlias(alias);
  } catch (e) {
    send({ type: "error", message: (e as Error).message });
    return;
  }

  let before: CliState;
  try {
    before = await deps.cliState();
  } catch (e) {
    send({ type: "error", message: `could not read the CLI's sign-ins, so the alias could not be checked — nothing was started: ${(e as Error).message}` });
    return;
  }
  const conflict = aliasConflict({ org: profile.org, identity: personaId, alias, rebind, owners: deps.aliasOwners(), cli: before });
  if (conflict) {
    send({ type: "error", message: conflict, aliasTaken: true });
    return;
  }

  const label = isDefault ? "your own user on this org" : `${role!.label}`;
  send({
    type: "log",
    message:
      `opening ${deps.browser ?? "the default browser"} for "${alias}" — sign in as YOUR user for ${label}. ` +
      `If that browser is already signed in to this org as someone else, the token will be theirs: sign out there first.`,
  });

  let stored: string;
  try {
    stored = await deps.login({ alias, instanceUrl: profile.instanceUrl, ...(deps.browser ? { browser: deps.browser } : {}) });
  } catch (e) {
    send({ type: "error", message: (e as Error).message });
    return;
  }

  const binding = { alias, username: stored };
  const candidate: OrgProfile = isDefault
    ? { ...profile, alias, username: stored }
    : { ...profile, personas: { ...(profile.personas ?? {}), [personaId]: binding } };
  try {
    if (!isDefault) assertOneUserPerRole(candidate.personas, `binding "${personaId}"`);
    await deps.prove(candidate, personaId);
  } catch (e) {
    send({ type: "error", message: `${(e as Error).message} — ${await undoSignIn(deps, before, alias, stored)}; nothing was saved.` });
    return;
  }

  let file: string;
  let live: OrgProfile;
  try {
    file = deps.save(isDefault ? { alias, username: stored } : { persona: { id: personaId, binding } });
    live = deps.reload();
  } catch (e) {
    send({ type: "error", message: `signed in as ${stored}, but the binding could not be saved: ${(e as Error).message}` });
    return;
  }

  const fit = await deps.fitness(live, personaId).catch((e: Error): IdentityFitness => ({ ready: false, notReady: e.message }));
  const ready = fit ? fit.ready : true;
  send({
    type: "done",
    ok: true,
    id: personaId,
    username: stored,
    file,
    ready,
    message:
      `✓ ${stored} — verified by the org, bound as ${isDefault ? "your own user" : role!.label} in ${file}` +
      (!fit ? " · nothing stated about its rights" : ready ? ` · ${fit.checks ?? "ready"}` : `. NOT ready: ${fit.notReady}`),
  });
}

/** `RLM_LOGIN_BROWSER` from the environment, validated — or the reason it cannot be used. */
/**
 * Why a role on a Login-As org has nothing to sign in: it is the team's QA user, reached through the person's own
 * sign-in. Refused BEFORE any browser or CLI call — a binding written here would also make the org config refuse to
 * load, since one org reaches its personas one way.
 */
export function loginAsNothingToSign(personaId: string, org: string): string {
  return (
    `persona "${personaId}" on "${org}" is the team's shared QA user, reached with Salesforce's Login As from YOUR own ` +
    "sign-in — there is nothing to sign in or connect for it. Sign in as yourself (the Org user row); if the role is " +
    "then refused, the reason names what the org would not allow."
  );
}

export function loginBrowserFromEnv(
  value: string | undefined,
  allowed: readonly string[],
): { browser?: LoginBrowser } | { refused: string } {
  if (!value) return {};
  return allowed.includes(value)
    ? { browser: value as LoginBrowser }
    : { refused: `RLM_LOGIN_BROWSER="${value}" is not one the CLI accepts (${allowed.join(", ")})` };
}
