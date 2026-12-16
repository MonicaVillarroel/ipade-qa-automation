// ══════════════════════════════════════════════════════════
// ── Delete guard — the last check before any record leaves an org ──
// ══════════════════════════════════════════════════════════
//
// ONE rule, asked inside every delete rather than in the callers, so no caller can skip it:
//
//     a record leaves the org only if its Id is in THIS run's ledger file.
//
// That is the whole of what this tool knows about a record being its own: the org handed the Id to the
// operation that created the record, and the ledger wrote it down at that moment (or adoption wrote it down,
// by a rule a step declared, while the run was cleaning up after itself). Nothing else is evidence here.
//
// The guard can only REFUSE. It never makes anything deletable: a caller still has to name a record, and the
// only caller is `cleanupRun`, which reads the same ledger. What the guard adds is that the rule holds at the
// last moment and in one place — a delete of an Id nobody recorded is refused whoever asks for it, and a
// record this session merely REMEMBERS (its ledger line could not be written) is refused too: memory is not
// the ledger.
//
// ── What this guard does NOT decide — stated, not hidden ──
//
// WHO created the record. An earlier form of this guard asked the org for the record's creator and refused a
// row another user had made; it also accepted a platform-created row by a parent link and a time window. Both
// are judgements about ownership made from the creator and the creation time, and this tool has no agreed
// policy for them yet. So neither is here. The consequence, plainly: an Id that reached the ledger by a wrong
// inference — adoption through a parent link, the UI door's lookup of a record by the name it typed — is
// deleted like any other recorded Id, as it was before this guard existed.
//
// WHAT a delete destroys besides the record. A child the platform removes together with a recorded parent
// goes without an Id of its own in the ledger, and nothing here asks what hangs off the record. The one
// dependents rule the tool has is the Order tripwire in `cleanup.ts` (an Account carrying an Order is never
// deleted; fails closed).
//
// Both are owed to a policy of their own.
//
// ── No escape hatch ──
//
// A refusal leaves the record in the org, its trail intact and the reason in the summary. The person then
// deletes it with the record in front of them, or does not. An override flag would be used exactly when the
// guard is right.

import type { Log } from "@rlm/contracts";
import type { LedgerRecord } from "@rlm/infra";

export interface GuardDeps {
  /** This run's records as its ledger FILE holds them — read fresh each time. */
  ledger(): readonly LedgerRecord[];
  log?: Log;
}

export type GuardVerdict = { allowed: true; because: string } | { allowed: false; reason: string };

/** The guard said no. Carries the reason a person acts on; cleanup reports it as a failed record. */
export class DeleteRefusedError extends Error {
  constructor(
    readonly sobject: string,
    readonly id: string,
    readonly reason: string,
  ) {
    super(`delete refused for ${sobject} ${id}: ${reason}`);
    this.name = "DeleteRefusedError";
  }
}

/** The 15-character Id: the case-sensitive unique part, so an 18-character form of the same record matches. */
const key15 = (id: string) => id.slice(0, 15);

export class DeleteGuard {
  constructor(private readonly deps: GuardDeps) {}

  /** May `sobject` `id` be deleted right now? Never throws: an error on the way is a refusal with its text. */
  async check(sobject: string, id: string): Promise<GuardVerdict> {
    let ledger: readonly LedgerRecord[];
    try {
      ledger = this.deps.ledger();
    } catch (e) {
      return { allowed: false, reason: `this run's ledger could not be read (${(e as Error).message}) — nothing is deleted without it` };
    }
    const line = ledger.find((r) => r.sobject === sobject && key15(r.id) === key15(id));
    if (!line) {
      return {
        allowed: false,
        reason: `not recorded by this run: no line for ${sobject} ${id} in its ledger file — never deleted by this tool`,
      };
    }
    this.deps.log?.debug("delete guard: recorded by this run", { sobject, id });
    return { allowed: true, because: "recorded by this run in its ledger file" };
  }
}
