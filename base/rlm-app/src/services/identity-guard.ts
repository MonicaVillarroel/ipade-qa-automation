// ══════════════════════════════════════════════════════════
// ── An identity does not change under a run, and a run does not start under an identity change ──
// ══════════════════════════════════════════════════════════
//
// Log in, Connect and Rebind re-point CLI aliases — the org's own (which every run reads through and cleans up
// as) and each persona's. A run reads its token through those aliases for its whole length, refreshing it as it
// goes; a sign-in in the middle would hand the rest of the run, or its cleanup, another user's token. So:
//
//   - an identity change on an org is refused while any run is in flight there, waiting for its slot, or holding
//     a slot (`OperationLocks.status()` includes another process's UI run through its slot file);
//   - a run on an org is refused while an identity change is in progress there;
//   - and the window between a run passing its check and registering in `inFlight` — an `await` apart — is
//     closed by counting it as STARTING from the synchronous moment it passes. Node runs one request handler
//     at a time between awaits, so check-and-count is atomic.
//
// Conservative on purpose: ANY run on the org blocks a change of ANY of its identities, because every run reads
// and cleans up through the org's own alias, whichever persona it acts as.
//
// What this is NOT: a cross-process lock. Its state lives in this server's memory. Another process — a second
// server, any terminal run — does not see a sign-in in progress here, so it may start an API or a UI run
// meanwhile; and an API run already running there is invisible here (only a UI run shows, through its slot
// file). Until a shared lock exists, signing in while any run of the org runs in another process is the
// operator's to avoid — stated, not hidden (`docs/KNOWN-DEFECTS.md`).

import type { ActiveOperation, QueuedOperation } from "@rlm/infra";

/** Every door that starts a run reading the org through its aliases. */
export const RUN_STARTS: ReadonlySet<string> = new Set([
  "/api/core/run",
  "/api/ui/run",
  "/api/core/bulk",
  "/api/ui/bulk",
  "/api/core/discover",
  "/api/core/catalog/regression",
]);

/** What is on an org right now, as the server's registries see it. */
export interface OrgActivity {
  inFlight: ReadonlyArray<{ runId: string; org: string }>;
  active: readonly Pick<ActiveOperation, "org" | "type">[];
  queued: readonly Pick<QueuedOperation, "org" | "type">[];
}

type Begun = { done: () => void } | { refused: string };

export class IdentityGuard {
  private change: { org: string; identity: string } | null = null;
  private readonly starting = new Map<string, number>();

  /** A run start on `org`: refused while its identities change; otherwise counted as starting until `done`. */
  beginRun(org: string): Begun {
    if (this.change?.org === org) {
      return { refused: `${this.change.identity} is being signed in on ${org} — the run would read an alias mid-change; start it when the sign-in ends` };
    }
    this.starting.set(org, (this.starting.get(org) ?? 0) + 1);
    let ended = false;
    return {
      done: () => {
        if (ended) return;
        ended = true;
        const n = (this.starting.get(org) ?? 1) - 1;
        if (n > 0) this.starting.set(org, n);
        else this.starting.delete(org);
      },
    };
  }

  /** An identity change on `org`: refused while anything there runs, waits or starts, or another change is on. */
  beginChange(org: string, identity: string, activity: OrgActivity): Begun {
    if (this.change) {
      return { refused: `${this.change.identity} is already being signed in on ${this.change.org} — finish or cancel that first` };
    }
    const running = activity.inFlight.find((r) => r.org === org);
    if (running) return { refused: `run ${running.runId} is using ${org}'s identities — sign in again when it has finished` };
    const waiting = activity.queued.find((q) => q.org === org);
    if (waiting) return { refused: `a ${waiting.type} on ${org} is waiting for its slot and will read its identities when it starts — sign in when it has finished` };
    const holding = activity.active.find((a) => a.org === org);
    if (holding) return { refused: `${holding.type} is running on ${org} — sign in when it has finished` };
    if ((this.starting.get(org) ?? 0) > 0) return { refused: `a run is starting on ${org} — sign in when it has finished` };
    this.change = { org, identity };
    let ended = false;
    return {
      done: () => {
        if (ended) return;
        ended = true;
        this.change = null;
      },
    };
  }
}
