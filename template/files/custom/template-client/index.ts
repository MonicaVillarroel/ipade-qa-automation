// ══════════════════════════════════════════════════════════
// ── Composition root — where base ports meet adapters ─────
// ══════════════════════════════════════════════════════════
//
// The client's side: runtime code and client facts are allowed here, and only here. The base never imports
// this file: `rlm-app` and every script receive `ports` from whoever invokes them (`loadEngagementPorts` in
// `scripts/lib/engagement.ts` finds this file from the org config's path).
//
// Every policy port except `naming` is left at its base default here, and that is the intended starting
// state: adapters OVERRIDE defaults, they do not fill blanks. Write a `policy/` file only once a capture
// from a real org justifies it, and record the reason in ENGAGEMENT.md. The ports an engagement may set
// (`base/rlm-contracts/src/ports/policies.ts`):
//
//   naming     the prefix of test records                       policy/naming.ts (set below)
//   scope      which part of the catalog discovery captures     default: all of it
//   personas   who a run acts as: roles and the rights of each  default: the connected user only
//   axes       the client's own settings objects discovery reads beside the platform's
//   severity, field, waivers                                    defaults of the catalog comparison
//
// Org configs are NOT loaded here. `org/*.json` is read where an org is chosen (`loadOrgProfile(path)`).
// Scenarios are not a port either: `scenarios/index.ts` is loaded by path.

import type { EngagementPorts } from "@rlm/contracts";
import { naming } from "./policy/naming";

export const ports: EngagementPorts = {
  naming,
};
