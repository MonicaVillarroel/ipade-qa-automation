// ══════════════════════════════════════════════════════════
// ── A sign-in touches state every org and project on this machine shares — check before, undo exactly ──
// ══════════════════════════════════════════════════════════
//
// `sf org login web --alias X` re-points alias X at whoever signs in, and stores that user's token. The alias
// table and the token store belong to the MACHINE, not to an org or to this tool: the org's own alias is the
// one cleanup deletes through, another sandbox's persona holds another alias, and other projects keep aliases
// of their own. Two consequences, both measured as defects in review:
//
//   - BEFORE a sign-in, the alias must be free or this identity's own (and then only on an explicit Rebind).
//     Binding a role to the org user's alias would re-point the cleanup identity at the role's user.
//   - AFTER a refused sign-in, the undo must restore what was there, not remove what is there. `sf org logout`
//     removes a USERNAME's authorization — if the browser was signed in as the person's main account, a logout
//     "of the alias" deletes the main account's sign-in. So the undo is planned from a snapshot taken before:
//     a user that was authorized before is never logged out, and an alias that existed is pointed back.

import type { OrgProfile } from "@rlm/contracts";
import { DEFAULT_PERSONA_ID } from "./types";

/** The CLI's alias table (alias → username) and the usernames it holds a sign-in for — no tokens. */
export interface CliState {
  aliases: ReadonlyMap<string, string>;
  usernames: ReadonlySet<string>;
}

/** Whose an alias is in this tool: an org and the identity there (`default` is the org's own user). */
export interface AliasOwner {
  org: string;
  identity: string;
}

/** Every alias the tool's org configs use — each org's own user and every persona binding, every sandbox. */
export function aliasOwnersFrom(profiles: readonly OrgProfile[]): Map<string, AliasOwner> {
  const owners = new Map<string, AliasOwner>();
  for (const p of profiles) {
    owners.set(p.alias, { org: p.org, identity: DEFAULT_PERSONA_ID });
    for (const [identity, b] of Object.entries(p.personas ?? {})) owners.set(b.alias, { org: p.org, identity });
  }
  return owners;
}

/** `{org}-{identity}`, then `-2`, `-3`… — the first that no identity and no CLI alias already holds. */
export function freeAlias(org: string, identity: string, owners: ReadonlyMap<string, AliasOwner>, cli: CliState): string {
  const base = `${org}-${identity.toLowerCase()}`;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    if (!owners.has(candidate) && !cli.aliases.has(candidate)) return candidate;
  }
}

/**
 * Why `alias` may not be used to sign `identity` in on `org`, or `null` when it may. Asked BEFORE any browser
 * opens, so a refusal changes nothing — no sign-in, no logout, no file.
 */
export function aliasConflict(o: {
  org: string;
  identity: string;
  alias: string;
  /** An explicit Rebind of this identity's own existing alias. */
  rebind: boolean;
  owners: ReadonlyMap<string, AliasOwner>;
  cli: CliState;
}): string | null {
  const suggest = () => `choose a separate alias, e.g. "${freeAlias(o.org, o.identity, o.owners, o.cli)}"`;
  const owner = o.owners.get(o.alias);
  if (owner) {
    if (owner.org === o.org && owner.identity === o.identity) {
      return o.rebind ? null : `"${o.alias}" is already ${o.identity}'s alias — use Rebind to replace its sign-in, or ${suggest()}`;
    }
    const whose = owner.identity === DEFAULT_PERSONA_ID ? `${owner.org}'s own user (default)` : `${owner.org}'s ${owner.identity}`;
    return `alias "${o.alias}" is ${whose} — signing in under it would re-point that identity at another user; ${suggest()}`;
  }
  if (o.cli.aliases.has(o.alias)) {
    return `alias "${o.alias}" already holds a sign-in on this machine that this tool does not use (another project may) — it is not overwritten; ${suggest()}`;
  }
  return null;
}

export type UndoStep =
  | { op: "logout"; username: string }
  | { op: "alias-set"; alias: string; username: string }
  | { op: "alias-unset"; alias: string };

/**
 * What undoes a sign-in of `stored` under `alias`, given the CLI's state `before` it: log out only a user this
 * sign-in newly authorized, and put the alias back where it pointed — or remove it if it is new and its user
 * stays authorized for another reason.
 */
export function undoPlan(before: CliState, alias: string, stored: string): UndoStep[] {
  const steps: UndoStep[] = [];
  const newUser = !before.usernames.has(stored);
  if (newUser) steps.push({ op: "logout", username: stored });
  const previous = before.aliases.get(alias);
  if (previous !== undefined) {
    if (previous !== stored || newUser) steps.push({ op: "alias-set", alias, username: previous });
  } else if (!newUser) {
    steps.push({ op: "alias-unset", alias });
  }
  return steps;
}

/** One sentence for what an undo did, for the operator. */
export function describeUndo(steps: readonly UndoStep[]): string {
  if (!steps.length) return "nothing needed undoing";
  return steps
    .map((s) =>
      s.op === "logout" ? `removed the new sign-in of ${s.username}` : s.op === "alias-set" ? `pointed "${s.alias}" back at ${s.username}` : `removed the new alias "${s.alias}"`,
    )
    .join("; ");
}
