// ══════════════════════════════════════════════════════════
// ── Surgical cleanup — by recorded Id, children before parents ──
// ══════════════════════════════════════════════════════════
//
// HARVEST #33's rule, and it is the only reason an autonomous delete against someone
// else's org is defensible at all:
//
//     Delete ONLY what the ledger recorded creating — never by inference.
//
// So there is no name matching here and no prefix here. `cleanupOrder(file, runId)` hands
// back exactly the records this run appended, in reverse creation order, which IS a valid
// children-before-parents sequence for free: a child cannot be created before the parent it
// points at (hard rule #7, and `rlm-infra/ledger` states the one limit — a runtime that
// re-parents after create owes the sweep an explicit order).
//
// On this engagement's org `clientFacing: true` bans prefix sweeps outright
// (`prefixSweepAllowed` → false), so ledger-scoped deletion is not merely the primary path,
// it is the only one available. That is a good position to be in and nothing here should
// widen it.
//
// ── Two behaviours that look like details and are not ──
//
// 1. A failure on one record does NOT stop the rest. Aborting on the first error leaves the
//    remaining records in the org AND reports the run as failed cleanup, so the operator
//    cannot tell "one refused" from "nothing was cleaned". Every record gets its attempt;
//    the failures are collected.
// 2. If anything failed, this THROWS at the end. `runWithCleanup` treats a thrown cleanup as
//    "records may still be there, KEEP the trail" — which is exactly right. Returning a
//    summary with failures inside it would read as success to the caller and `finalize()`
//    would drop the trail of records still sitting in the org.
//
// ── Deliberately NOT here, and never to be added: a hard delete ──
//
// A REST DELETE is a SOFT delete — the row leaves every query and sits in the Recycle Bin
// (see `RecordPresence` in write.ts). So "cleanup is not finished until the bin is empty" is
// the obvious-looking next step, and the owner decided against it 2026-07-28:
//
//   · the platform purges the bin on its own, so a purge buys the same end state permanently
//     instead of later and reversibly;
//   · deleting by recorded Id is defensible BECAUSE a mistake is recoverable — a purge turns
//     the one recoverable step in this chain into the one irreversible one;
//   · and it would be an irreversible operation performed on someone else's org to make our
//     own summary read tidier.
//
// Cleanup is complete when nothing is VISIBLE. `WriteSession.presence()` is what lets a
// summary say that without overstating it. This one is settled; do not quietly widen it.
//
// ── The Order tripwire: an Account carrying an Order is never deleted ──
//
// Hard rule #7, and the prior art's (HARVEST #15). The danger is concrete rather than procedural:
// deleting an Account CASCADES its Draft Orders, so an Order this run did not create — a colleague's, a
// client's — would leave the org silently, as collateral of deleting our own Account. An Activated one
// the platform refuses on its own; a Draft one it removes without asking.
//
// So before an Account is deleted the org is ASKED what still hangs off it: `Order`, and
// `FulfillmentOrder` where the object exists. Anything attached — ours or not — blocks the delete for
// this pass. Our own Order is normally gone already (reverse creation order deletes it first) or goes on
// the next pass, after which the Account is retried; a foreign one keeps the Account in the org with the
// reason in the summary, and the ledger trail survives for a person to decide. If the question cannot
// be asked, the answer is no: a check that fails OPEN is the one thing this gate may not do.
//
// It was deferred until the module that can create an Order existed, because a gate nothing has tripped
// is a sketch. `orders.ts` creates them now, and a run that keeps one (`--keep`, a crash) is exactly the
// case this catches.
//
// ── And the general guard, inside every delete ──
//
// The tripwire is one object's rule, written before the general one existed and kept because it is
// cheaper and names the thing a person recognises. The general rule lives in `delete-guard.ts` and runs
// inside `WriteSession.delete`, so this loop cannot bypass it: before any DELETE the org is asked who
// created the record (one of this run's identities, or a platform row anchored in one — else refused).
// It does NOT ask what would cascade with the record: outside the tripwire above, nothing here checks a
// record's dependents (`delete-guard.ts` states that gap). A refusal reaches `summary.failed` with its
// reason, exactly like a refusal from the org, and the trail survives for a person.

import { adoptionsOf, cleanupOrder, RecoveryLedger, type LedgerAdoption, type LedgerRecord } from "@rlm/infra";
import type { WriteSession } from "./write";

/**
 * The objects whose rows, hanging off an Account, forbid deleting it. `Order` is standard on every
 * Revenue Cloud org; `FulfillmentOrder` belongs to a fulfillment model an org may not have, so its
 * absence is a fact rather than a failed check.
 */
const ACCOUNT_GUARDS = [
  { sobject: "Order", foreignKey: "AccountId", optional: false },
  { sobject: "FulfillmentOrder", foreignKey: "AccountId", optional: true },
] as const;

/** An object the org does not have — the one error that may skip a guard instead of tripping it. */
const OBJECT_ABSENT = /NOT_FOUND|INVALID_TYPE|does not exist|not supported/i;

/**
 * Why this Account may NOT be deleted right now, or `null` when nothing is attached.
 *
 * Fails CLOSED: a query that errors is a reason, never a pass.
 */
export async function accountDeleteBlocker(session: WriteSession, accountId: string): Promise<string | null> {
  for (const guard of ACCOUNT_GUARDS) {
    if (guard.optional) {
      try {
        await session.describe(guard.sobject);
      } catch (e) {
        if (OBJECT_ABSENT.test((e as Error).message)) continue;
        return `could not check for ${guard.sobject} rows: ${(e as Error).message} — not deleted rather than risk a cascade`;
      }
    }
    let rows: Array<{ Id: string }>;
    try {
      rows = await session.queryChildren<{ Id: string }>(guard.sobject, ["Id"], guard.foreignKey, accountId);
    } catch (e) {
      return `could not check for ${guard.sobject} rows: ${(e as Error).message} — not deleted rather than risk a cascade`;
    }
    if (rows.length) return attachedReason(guard.sobject, rows.map((r) => r.Id));
  }
  return null;
}

const attachedReason = (sobject: string, ids: readonly string[]): string =>
  `carries ${ids.length} ${sobject} record(s) (${ids.join(", ")}) — an Account is ` +
  "never deleted while one is attached: deleting it would cascade a Draft one (hard rule #7)";

/** Ids per batched tripwire query, and the row ceiling that makes its answer provably complete. */
/**
 * Every object the STANDARD steps put into the ledger — created, recorded as platform-created, or
 * adopted — and therefore every object `cleanupRun` may have to delete after a standard run.
 *
 * Platform object names, not facts about an org. It exists for `write:verify`'s delete-readiness check,
 * which must ask about all of them BEFORE the first create, because a record its user cannot delete is
 * a record left in a client's org. An engagement's custom steps may write more; this list covers the
 * standard chain, and `write-verify.ts` says so when it prints the check. Pinned against the steps'
 * `adopts` declarations by test.
 */
export const STANDARD_CLEANUP_OBJECTS = [
  "Account",
  "Opportunity",
  "Quote",
  "QuoteLineItem",
  "QuoteLineItemRecipient",
  "Order",
  "OrderItem",
  "FulfillmentPlan",
  "FulfillmentStep",
  "Asset",
] as const;

export interface CleanupSummary {
  runId: string;
  /** Removed by this call — with the readable name, not just the id. */
  deleted: Array<{ sobject: string; id: string; name?: string }>;
  /** Already absent: an earlier attempt, or someone else, got there first. Not a failure. */
  alreadyGone: Array<{ sobject: string; id: string }>;
  /** Still in the org. Their ledger lines MUST survive. */
  failed: Array<{ sobject: string; id: string; error: string }>;
  /** Platform-created records brought into the trail before deleting. */
  adopted: Adopted[];
  /** Adoption lookups that failed: records may remain that nobody found. Makes the cleanup incomplete. */
  notAdopted: NotAdopted[];
}

/** Cleanup ran and some records remain. Carries the summary so the caller can report it. */
export class CleanupIncompleteError extends Error {
  constructor(readonly summary: CleanupSummary) {
    super(
      `cleanup incomplete for run ${summary.runId}: ` +
        [
          summary.failed.length
            ? `${summary.failed.length} record(s) remain — ` + summary.failed.map((f) => `${f.sobject} ${f.id} (${f.error})`).join("; ")
            : "",
          summary.notAdopted.length
            ? `could not look for ${summary.notAdopted.map((n) => `${n.sobject} under ${n.parentId} (${n.error})`).join("; ")}`
            : "",
        ]
          .filter(Boolean)
          .join(" · "),
    );
    this.name = "CleanupIncompleteError";
  }
}

/** The readable label for a record, from whatever the creator chose to record. */
function nameOf(record: LedgerRecord): string | undefined {
  return record.fields["Name"] ?? record.fields["name"];
}

/** What a step declares the platform made on its behalf. */
export interface AdoptionRule {
  sobject: string;
  /** Field on the child pointing at our record. May be a plain STRING field, not only a lookup. */
  foreignKey: string;
  /** Which produced id it points at, e.g. "quoteId". */
  parentKey: string;
}

export interface Adopted {
  sobject: string;
  ids: string[];
}

/** An adoption rule whose lookup failed — the platform may hold records under that parent nobody found. */
export interface NotAdopted extends LedgerAdoption {
  error: string;
}

/**
 * Resolve a step's adoption rules against what the run has produced so far, and WRITE them to the ledger.
 *
 * Called by the flow runner after every step that ran — passed or threw — because a rule held only in the
 * run's memory is lost to the recovery path: `npm run cleanup --run` after a crash has no steps to ask.
 * Returns the resolved rules so the caller can also hand them to `cleanupRun` directly; a rule whose
 * ledger line could not be written then still reaches the run's own cleanup.
 *
 * A rule whose parent was never produced is dropped: that step never got far enough to cause anything.
 */
export function recordAdoptions(
  session: WriteSession,
  rules: readonly AdoptionRule[],
  produced: Record<string, unknown>,
): LedgerAdoption[] {
  const resolved = resolveAdoptions(rules, produced);
  for (const r of resolved) session.ledger.adoptLater(r);
  return resolved;
}

/** The rules whose parent the run has produced, with the parent's Id in place of its key. Pure. */
export function resolveAdoptions(rules: readonly AdoptionRule[], produced: Record<string, unknown>): LedgerAdoption[] {
  const resolved: LedgerAdoption[] = [];
  for (const rule of rules) {
    const parentId = produced[rule.parentKey];
    if (typeof parentId !== "string" || !parentId) continue;
    resolved.push({ sobject: rule.sobject, foreignKey: rule.foreignKey, parentId });
  }
  return resolved;
}

/**
 * Bring platform-created records into the trail BEFORE their parent is deleted — the first phase of
 * `cleanupRun`, never a separate call a caller can forget or whose failure it can ignore.
 *
 * Measured need, not a precaution: `DocumentGenerationProcess` points at its Quote through
 * `ReferenceObject` — a STRING, so `describe` reports no relationship and no cascade is possible. A
 * run's document process survived the deletion of every record the run made.
 *
 * Why this does not break "never delete by inference": the inference happens at ADOPTION, by a rule a
 * step declared and the ledger recorded, against a parent Id the run produced; the result is written
 * down, and deletion then happens by recorded Id like everything else.
 *
 * A failed lookup is RETURNED, and `cleanupRun` turns it into an incomplete cleanup: the rule stays in the
 * ledger so a later `npm run cleanup --run` looks again. Logging it and finalizing — the previous shape —
 * erased the only trail that could find the record. An object the org does not HAVE is not a failed
 * lookup: it holds nothing, and is skipped (`OBJECT_ABSENT`, the same test the Account tripwire uses).
 */
async function adoptByRules(
  session: WriteSession,
  ledger: RecoveryLedger,
  rules: readonly LedgerAdoption[],
): Promise<{ adopted: Adopted[]; held: LedgerRecord[]; failed: NotAdopted[] }> {
  const adopted: Adopted[] = [];
  const held: LedgerRecord[] = [];
  const failed: NotAdopted[] = [];
  for (const rule of rules) {
    try {
      // `Name` is enrichment, not identity — a cleanup summary listing bare 18-character ids tells
      // nobody what was removed. But NOT EVERY OBJECT HAS ONE: measured, `OrderItem` has no `Name`
      // field, and asking for it failed the whole adoption with `INVALID_FIELD`. So the label is asked
      // for only when `describe` says it exists.
      let described;
      try {
        described = await session.describe(rule.sobject);
      } catch (e) {
        // An object this org does not have holds no rows to adopt — a fact, not a failed lookup. A step
        // list may name something an org lacks, and that must not make every cleanup on it incomplete.
        if (OBJECT_ABSENT.test((e as Error).message)) continue;
        throw e;
      }
      const hasName = described.some((fd) => fd.name === "Name");
      const rows = await session.queryChildren<{ Id: string; Name?: string | null }>(
        rule.sobject,
        hasName ? ["Id", "Name"] : ["Id"],
        rule.foreignKey,
        rule.parentId,
      );
      for (const row of rows) {
        const fields = { ...(row.Name ? { Name: row.Name } : {}), adoptedFrom: `${rule.foreignKey} = ${rule.parentId}` };
        try {
          ledger.append(rule.sobject, row.Id, fields);
        } catch {
          // Not recordable — so not deletable: it is reported by `cleanupRun` as a record that remains.
          held.push({ runId: ledger.runId, org: ledger.org, createdAt: new Date().toISOString(), sobject: rule.sobject, id: row.Id, fields });
        }
      }
      if (rows.length) adopted.push({ sobject: rule.sobject, ids: rows.map((r) => r.Id) });
    } catch (e) {
      failed.push({ ...rule, error: (e as Error).message });
    }
  }
  return { adopted, held, failed };
}

/**
 * The one known lock this tool puts on a record it recorded: an Activated Order refuses deletion of itself and its
 * chain. One unlock attempt — back to Draft — on exactly that refusal; anything else is left to the person.
 */
async function unlockRecorded(session: WriteSession, sobject: string, id: string, error: string, tried: Set<string>): Promise<boolean> {
  if (sobject !== "Order" || !/activated or superseded order/i.test(error)) return false;
  // ONE attempt per record, ever: automation that re-activates the Order would otherwise turn every unlock into
  // "progress" and the pass loop into an endless PATCH / refused-DELETE cycle. A second refusal stays a failure.
  const key = `${sobject}|${id}`;
  if (tried.has(key)) return false;
  tried.add(key);
  try {
    await session.update("Order", id, { Status: "Draft" }, {
      unrecordedBecause: "cleanup unlock: an activated Order refuses deletion of itself and its chain",
    });
    return true;
  } catch {
    return false;
  }
}

export interface CleanupRunOptions {
  /**
   * Adoption rules the caller holds in memory, merged with the ones the ledger recorded — so a rule whose
   * ledger line failed to land still reaches the run's own cleanup. De-duplicated with the ledger's.
   *
   * PASSING it (an empty list included) is what says "this is the run cleaning up after itself": adoption
   * runs only then. Absent → no lookup at all; the cleanup deletes the Ids the trail already holds.
   */
  adoptions?: readonly LedgerAdoption[];
}

/**
 * THE cleanup of one run — the only one. The run's own `finally` and `npm run cleanup` both call this,
 * so "adopt, then delete children before parents, by recorded Id" happens the same way on every path:
 *
 *   1. adopt — every rule the ledger recorded for the run (plus `opts.adoptions`) is looked up while the
 *      parents still exist, and the rows found are appended to the trail;
 *   2. delete — the trail in reverse creation order, and nothing else: a record this session knows of whose
 *      line is in no ledger file is reported as remaining, never deleted;
 *   3. judge — any record left, or any adoption that could not be looked up, throws
 *      `CleanupIncompleteError`, so the caller keeps the trail instead of finalizing it.
 *
 * `runId` defaults to the session's own run. Passing another one is how a run that was kept on purpose
 * (`retain`) gets removed later — that has to be possible, it just has to be asked for.
 *
 * Never throws for a record that was already gone.
 */
export async function cleanupRun(
  session: WriteSession,
  runId: string = session.ledger.runId,
  opts: CleanupRunOptions = {},
): Promise<CleanupSummary> {
  const summary: CleanupSummary = { runId, deleted: [], alreadyGone: [], failed: [], adopted: [], notAdopted: [] };
  const own = runId === session.ledger.runId;
  const ledger = own ? session.ledger : new RecoveryLedger(session.ledger.file, runId, session.ledger.org);

  // 1. Adopt — ONLY for the run that is cleaning up after itself (the caller passes `adoptions`, even empty).
  //
  // A later cleanup of a kept or crashed run does NOT look anything up: it deletes the Ids the trail holds,
  // and nothing else. Looking up at that point would adopt whatever hangs off the run's records by then —
  // rows people attached in the days since — and the rule "an Id enters the ledger while the run that caused
  // it is still running" would be gone. The rules stay in the ledger file, so a person can see what the run
  // declared; the platform-created rows of such a run are theirs to look for.
  const rules = new Map<string, LedgerAdoption>();
  if (opts.adoptions !== undefined) {
    for (const r of [...adoptionsOf(ledger.file, runId), ...opts.adoptions]) {
      rules.set(`${r.sobject}|${r.foreignKey}|${r.parentId}`, r);
    }
  }
  const adoption = await adoptByRules(session, ledger, [...rules.values()]);
  summary.adopted = adoption.adopted;
  summary.notAdopted = adoption.failed;

  // ── Repeat while a pass makes progress ──
  //
  // Reverse creation order is right for everything the schema knows about, and WRONG for a dependency
  // the platform enforces without a lookup. Measured: `FulfillmentPlan` points at its Order through a
  // STRING field, so it is created later and therefore deleted earlier — and the delete is refused
  // ("associated with the following orders") until the Order is gone. One pass leaves it behind; a
  // second pass removes it, because the first pass deleted the thing that was blocking it.
  //
  // Iterating while progress is made handles that class generally instead of hardcoding an order the
  // ledger cannot know. It cannot loop forever: every pass either deletes something or stops.
  // ── Unlocking, and why it is not "deletion by inference" ──
  //
  // A step can leave a record in a state that refuses deletion. `FlowStep.teardown` undoes that on the
  // normal path — but the RECOVERY path (`npm run cleanup` after `--keep`, or after a crash) works from
  // the ledger FILE and has no steps to ask. Measured: a retained fulfillment run leaves an Activated
  // Order, and then the Order, its items, the plan and the ACCOUNT all refuse forever.
  //
  // So a known refusal on a record the ledger recorded gets one unlock attempt. This does not widen what
  // may be deleted by a single record: the id still came from the trail. It only removes a lock this tool
  // put there itself.
  const unlocked = new Set<string>();
  const unlock = (sobject: string, id: string, error: string): Promise<boolean> => unlockRecorded(session, sobject, id, error, unlocked);

  // 2. Delete — the trail, and ONLY the trail: an Id leaves the org when the ledger FILE holds its line.
  //
  // Two kinds of record are known to this session and are in no file: one whose ledger line was refused when
  // it was created (`session.unrecorded`), and an adopted row whose line could not be appended. Neither is
  // deleted. They are reported below, by Id, as records that remain — a person removes them with the record
  // in front of them — and the cleanup is incomplete, so the trail is kept.
  const notInTheFile: LedgerRecord[] = [
    ...adoption.held,
    ...(own
      ? session.unrecorded.map((u) => ({ runId, org: ledger.org, createdAt: "", sobject: u.sobject, id: u.id, fields: u.fields }))
      : []),
  ];
  const seen = new Set<string>();
  let pending = cleanupOrder(ledger.file, runId).filter((r) => {
    const key = `${r.sobject}|${r.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (let pass = 1; pending.length; pass++) {
    const blocked: typeof pending = [];
    let progress = false;
    summary.failed = [];

    for (const record of pending) {
      // The tripwire. Not progress, not an attempt at deletion — the Account waits, with the reason.
      if (record.sobject === "Account") {
        const blocker = await accountDeleteBlocker(session, record.id);
        if (blocker) {
          blocked.push(record);
          summary.failed.push({ sobject: record.sobject, id: record.id, error: blocker });
          continue;
        }
      }
      try {
        // The delete guard runs inside `delete` and reads THIS run's ledger: a refusal (not recorded by
        // this run, a foreign creator, a check that could not be made) lands in `failed` below with its
        // reason, like any other record that remains. Never a silent skip.
        const outcome = await session.delete(record.sobject, record.id, { runId });
        progress = true;
        if (outcome === "deleted") {
          const name = nameOf(record);
          summary.deleted.push({ sobject: record.sobject, id: record.id, ...(name ? { name } : {}) });
        } else {
          summary.alreadyGone.push({ sobject: record.sobject, id: record.id });
        }
      } catch (e) {
        // Behaviour 1: collect and continue. The remaining records still get their attempt.
        const message = (e as Error).message;
        if (await unlock(record.sobject, record.id, message)) progress = true;
        blocked.push(record);
        summary.failed.push({ sobject: record.sobject, id: record.id, error: message });
      }
    }

    // Nothing moved this pass, so nothing will next pass either — the refusals are real.
    if (!progress || !blocked.length) {
      pending = blocked;
      break;
    }
    pending = blocked;
    void pass;
  }

  // 3. Behaviour 2: a partial cleanup — or one that could not look for platform records — must reach the
  // caller as a failure, so the trail survives.
  for (const r of notInTheFile) {
    summary.failed.push({
      sobject: r.sobject,
      id: r.id,
      error: "its ledger line could not be written, so its Id is in no ledger file — NOT deleted by this tool; remove it by hand",
    });
  }
  if (summary.failed.length || summary.notAdopted.length) throw new CleanupIncompleteError(summary);
  return summary;
}
