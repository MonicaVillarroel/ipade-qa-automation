// ══════════════════════════════════════════════════════════
// ── A CLI process's one lock registry, and its guarded Login-As switch ──
// ══════════════════════════════════════════════════════════
//
// The server builds these in its composition root; every CLI that can run, open or verify a persona builds them
// HERE, so the two cannot drift. Both halves matter together:
//
//   - ONE registry per process, sharing the ui plane with every other process through slot files — a second
//     registry in the same process would share its pid, and only the slot files make another process wait;
//   - every Login-As switch through `exclusiveMinter` on THAT registry — so a terminal's switch waits while a
//     persona run elsewhere holds the org's browser plane, exactly as the server's does.

import type { OrgProfile } from "@rlm/contracts";
import { crossProcessSlots, DEFAULT_CAPS, exclusiveMinter, OperationLocks, type LoginAsMinter, type PlaneCaps } from "@rlm/infra";
import { loginAsMinter } from "@rlm/ui-test";

/** The registry for a CLI acting on ONE org: its ui plane shared across processes, its ui cap the org's own. */
export function processLocks(profile: OrgProfile, caps: PlaneCaps = DEFAULT_CAPS): OperationLocks {
  return new OperationLocks(caps, {
    crossProcess: crossProcessSlots((org) => (org === profile.org ? profile.instanceUrl : undefined)),
    capOf: (org, plane) => (plane === "ui" && org === profile.org ? profile.caps?.ui : undefined),
  });
}

/** The Login-As switch for this process — exclusive on the org's ui plane, through `locks`. */
export function guardedLoginAs(locks: OperationLocks, profile: OrgProfile): LoginAsMinter {
  return exclusiveMinter(loginAsMinter(), locks, () => profile.org);
}
