// ══════════════════════════════════════════════════════════
// ── run-as — the three run routes' shared handling of WHO ──
// ══════════════════════════════════════════════════════════
//
// `/api/core/run`, `/api/ui/run` and `/api/core/bulk` each open the persona the browser's selector sent
// (`openAs`, rlm-infra) and must say the same two things the CLI doors print — who acts, who cleans up —
// and treat the same failures as refusals. Written once here so the three cannot drift, which is the
// defect this server has already paid for with the product picker and the `cleanup` flag.
//
// ── Why a refusal is worded apart from a failure ──
//
// Every one of these is raised BEFORE the flow starts: an unbound or mistyped role, a token the org
// assigns to someone else, a cleanup identity on another org, an alias nobody logged in. Nothing exists
// to recover, and a message that reads like a failed run sends the operator to the recovery ledger for
// records that were never created.

import { IdentityMismatchError, PersonaRefusedError, type OpenedAs } from "@rlm/infra";
import { CleanupOrgMismatchError } from "@rlm/runtime";

/** Opens the persona a request named (absent → the policy's default). The server's `openAs`, bound. */
/**
 * Open a run's identity — for the org the RUN is bound to. `forProfile` is the route's own snapshot: the
 * callback used to read the server's mutable active profile at call time, so a run that waited in the queue
 * while the operator switched sandboxes opened the OTHER org's credentials.
 */
import type { OrgProfile } from "@rlm/contracts";
export type OpenRunAs = (persona: string | undefined, forProfile: OrgProfile) => Promise<OpenedAs>;

/** The two lines every run starts with — the same words the CLI doors print. */
export function announceRunAs(send: (event: object) => void, opened: OpenedAs): void {
  send({ type: "log", message: `0. identity   ${opened.line}` });
  send({ type: "log", message: `0. cleanup    ${opened.cleanupLine}` });
}

/** True for every WHO failure — each is raised before anything is created. */
export function isRunAsRefusal(e: unknown): boolean {
  return e instanceof PersonaRefusedError || e instanceof IdentityMismatchError || e instanceof CleanupOrgMismatchError;
}

/** The message a route sends for a thrown error: a refusal says nothing was created; anything else is itself. */
export function runErrorMessage(e: unknown): string {
  const message = (e as Error).message;
  return isRunAsRefusal(e) ? `refused — nothing was created. ${message}` : message;
}
