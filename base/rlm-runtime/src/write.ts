// ══════════════════════════════════════════════════════════
// ── WriteSession — the only way this tool changes an org ───
// ══════════════════════════════════════════════════════════
//
// Hard rule #6: read-only by default, writes behind an explicit gate. `rlm-infra` already
// holds the gate itself; this is the thing that cannot be used without passing it.
//
// ── Why a session object rather than a `create()` function ──
//
// The gate is a call you can forget. `assertWritesAllowed(profile, org)` sitting at the top
// of one orchestrator protects that orchestrator and nothing else — the next caller writes
// its own path and the check is simply absent, silently, with nothing failing. So the
// constructor here is PRIVATE and `open()` is the only way to obtain the object: you cannot
// hold something able to create a record without having passed both halves of the gate,
// because there is no other way to get one. A convention became a type.
//
// It also gives the run one honest place for `because` — the sentence naming both halves —
// so a report header can state WHY writing was permitted rather than that it happened.
//
// ── The transport is generic; the POWER lives here ──
//
// `OrgConnection.request()` takes a method, so POST/DELETE need nothing new in `rlm-infra`
// and no typed `create()` is added there: a create helper on the connection would hand
// write power to every consumer that only ever needed to read, and discovery is most of
// them. The connection carries bytes; this module decides that bytes may change something.
//
// For the same reason the session hands out no generic transport of its own. A raw
// `request(path, { method })` here was once the way around every rule below — a POST to
// `/sobjects/X` created a record with no ledger line, a PATCH skipped `update`'s ownership
// check, a DELETE skipped the guard. What replaced it is two narrow doors: `read` (GET only)
// and `post` (an allowlist of resources that create nothing cleanup must own, with a stated
// purpose). Neither takes a method, so PATCH, PUT and DELETE leave only through `update`
// and `delete`.
//
// ── Two orderings that are load-bearing ──
//
// 1. The ledger append happens BEFORE the response is judged. If the org returned an id at
//    all, a record may exist, so it is recorded before anything that can throw. Judging
//    `success` first and appending second leaves a window — small, but it is exactly the
//    window append-on-create exists to close (ARCHITECTURE — Reliability).
// 2. The pace happens AFTER the DML, inside the primitive rather than at the call site.
//    Hard rule #8 is not a thing to remember per caller; a forgotten sleep is invisible
//    until a shared org starts throwing row locks.
//
// ── Two identities: the one that acts, and the one that cleans up ──
//
// A run may act as a persona that is not allowed to delete what it creates — measured on a real
// seller profile: Account and Opportunity creatable, not deletable. So `open` takes an optional
// `cleanupConn`, and `session.cleanup` is a second session over it: same ledger, same notion of
// which records are ours, a different user. Teardown, adoption and `cleanupRun` take that one.
//
// Three things follow, and each is enforced here rather than left to callers:
//   · the WRITE GATE reads the org's facts through the cleanup identity — a seller may not be able
//     to read `Organization` at all, and the gate must not depend on who is being tested;
//   · both tokens must belong to the SAME org, asked of the org itself (`userinfo.organization_id`)
//     — a cleanup alias pointed at another sandbox would pass the gate on one org and create on the
//     other;
//   · `mine` is shared, so the cleanup session may revert an Order the acting session created.
//
// ── Every delete passes the guard ──
//
// `delete` is the only primitive that removes a record, and `delete-guard.ts` runs inside it: a record goes
// only if its Id is in the run's ledger FILE. The guard does not ask who created the record or what would
// cascade with it — `delete-guard.ts` states both gaps. The users a run acts and cleans up as are still read
// from the org and RECORDED in the ledger when the session opens (`runUserIds`): a fact about the run that a
// later policy for ownership will need, and that nothing decides by today.

import { statSync } from "node:fs";
import type { Log, OrgProfile } from "@rlm/contracts";
import { ApexFailedError, toApexResult, type ApexResult } from "./apex";
import { DeleteGuard, DeleteRefusedError } from "./delete-guard";
import {
  assertWritesAllowed,
  pace,
  identitiesOf,
  LedgerWriteError,
  readAllRuns,
  readOrgClassification,
  RecoveryLedger,
  SalesforceRestError,
  soqlEscape,
  type FieldDescribe,
  type LedgerRecord,
  type OrgClassification,
  type OrgConnection,
  type PaceKind,
  type PaceOptions,
} from "@rlm/infra";

/** Error codes that mean "this record is not there" — an outcome, not a failure. */
const ALREADY_GONE = /ENTITY_IS_DELETED|NOT_FOUND|INVALID_CROSS_REFERENCE_KEY/i;

// ── What `WriteSession.post` may reach — see the method for why this is an allowlist ──

/** Version-relative resources a POST may target, matched EXACTLY (an optional trailing slash aside). */
const POST_ALLOWED: ReadonlyArray<{ resource: string; because: string }> = [
  { resource: "/process/approvals", because: "advances an approval on a record the ledger already tracks" },
  { resource: "/connect/cpq/products", because: "a catalog read the platform exposes as POST" },
];

/** The absolute form of a version-relative path, which `OrgConnection` accepts too. */
const VERSION_PREFIX = /^\/services\/data\/v\d+\.\d+(?=\/)/;

/** The GET that runs code — `executeApex`'s transport, never a read. */
const EXECUTES_CODE = /\/tooling\/executeAnonymous\b/i;

const stripQuery = (path: string): string => path.split(/[?#]/, 1)[0] ?? "";

/**
 * The proper door for a refused POST, where one exists — the denylist kept as advice, never as the rule.
 * First match wins, so `/composite` precedes `/sobjects`: `/composite/sobjects` is a composite write.
 */
const BETTER_DOOR: ReadonlyArray<[RegExp, string]> = [
  [/\/composite(\/|$)/i, "use create one record at a time — a composite write bypasses the ledger"],
  [/\/sobjects(\/|$)/i, "use create / update / delete — they keep the ledger and the delete guard"],
  [EXECUTES_CODE, "use executeApex(purpose, code)"],
  [/\/actions\/standard\//i, "use invokeAction(name, inputs)"],
  [/\/query(All)?(\/|\?|$)/i, "use queryRows(soql) or read(path)"],
];

/** Why `path` may not be POSTed through the session, or null when it may. */
function postRefusal(path: string): string | null {
  if (!/[?#]/.test(path)) {
    const relative = path.replace(VERSION_PREFIX, "").replace(/\/$/, "");
    if (POST_ALLOWED.some((a) => a.resource === relative)) return null;
  }
  const door = BETTER_DOOR.find(([re]) => re.test(path))?.[1];
  return (
    `post refuses ${path}: ${door ?? "not a resource known to create nothing"}. ` +
    `Allowed: ${POST_ALLOWED.map((a) => a.resource).join(", ")}` +
    (door ? "" : " — add one to POST_ALLOWED in write.ts only with a reason it creates no record cleanup must own")
  );
}

/**
 * What the acting and the cleanup session hold in common. One object, so neither can drift from the
 * other: the same records are ours, the same users are us, the same describes need reading only once.
 */
interface SharedState {
  /** Ids this run CREATED — the guard for `update`. */
  mine: Set<string>;
  /** Every connection this run acts through; their users are "us" to the delete guard. */
  conns: OrgConnection[];
  /** The 15-character keys of those users, as the org stated them when the session opened. */
  users: Set<string>;
  /** The org those tokens belong to — the key a recovery's recorded identities must match. */
  orgId: string;
  /** One guard per run id: the ledger trail it reads is that run's. */
  guards: Map<string, DeleteGuard>;
  /** The parsed ledger and the file stamp it was read at — see `ledgerRuns`. */
  ledgerSnapshot?: { stamp: string; runs: Map<string, LedgerRecord[]> };
  /**
   * Records the org created for this run whose ledger line could not be written — held here so the
   * run's OWN cleanup still deletes them (`cleanupRun` reads these beside the file). Non-empty means the
   * session is poisoned: no further create is attempted, because each one would be another record only
   * this process's memory knows about.
   */
  unrecorded: UnrecordedRecord[];
  ledgerLost?: LedgerWriteError;
}

/** A record the org created for this run that the ledger file does not hold. */
export interface UnrecordedRecord {
  sobject: string;
  id: string;
  fields: Record<string, string>;
}

/**
 * The ledger could not be written, so this run stops creating. The record named here EXISTS in the org
 * and is held in memory for the run's own cleanup; if the process dies before cleanup, it is the one
 * record to remove by hand — which is why the message names it.
 */
export class LedgerLostError extends Error {
  constructor(
    readonly sobject: string,
    readonly id: string,
    override readonly cause: LedgerWriteError,
  ) {
    super(
      `${sobject} ${id} was created but the recovery ledger could not record it (${cause.message}). ` +
        "The run stops creating; its cleanup deletes this record from memory. If the process dies first, delete it by hand.",
    );
    this.name = "LedgerLostError";
  }
}

/** The user and org behind a token, as the org states it. Throws when the org will not say. */
async function whoIs(conn: OrgConnection): Promise<{ userId: string; orgId: string }> {
  // Through the connection's own identity door, never `request("/services/oauth2/userinfo")`: that followed the
  // redirect a Login-As session gets from userinfo — to the logout page (`OrgConnection.whoIs` says why).
  const r = await conn.whoIs();
  if (!r.userId) {
    throw new Error(`the org would not say which user this token belongs to (org "${conn.profile.org}")`);
  }
  if (!r.organizationId) {
    throw new Error(`the org would not say which org this token belongs to (org "${conn.profile.org}")`);
  }
  return { userId: r.userId, orgId: r.organizationId };
}

export interface WriteSessionInput {
  /** The identity the run ACTS as — every create, update and read of the flow goes through it. */
  conn: OrgConnection;
  /**
   * The identity that CLEANS UP and answers the write gate. Absent → the acting identity does both,
   * exactly as before personas existed.
   */
  cleanupConn?: OrgConnection;
  /** Append-on-create trail. Its runId is what a later cleanup or sweep acts on. */
  ledger: RecoveryLedger;
  log?: Log;
  /** Pace kind applied after each DML — `e2e`/`cpq` for heavier flows. Default `unit`. */
  paceKind?: PaceKind;
  /** Injectable sleeper/random, so tests do not actually wait. */
  paceOptions?: PaceOptions;
}

/** Two identities that answer for different orgs — refused before the gate is even read. */
export class CleanupOrgMismatchError extends Error {
  constructor(
    readonly actingOrgId: string,
    readonly cleanupOrgId: string,
  ) {
    super(
      `the run's identity belongs to org ${actingOrgId} but its cleanup identity belongs to org ${cleanupOrgId} — ` +
        "cleanup would act on a different org than the run writes to. Refusing before anything is created.",
    );
    this.name = "CleanupOrgMismatchError";
  }
}

/** Outcome of a delete. `already-gone` is a success: cleanup has to be re-runnable. */
export type DeleteOutcome = "deleted" | "already-gone";

/**
 * Where a record stands after a delete, MEASURED rather than assumed.
 *
 * A REST DELETE is a SOFT delete: the row leaves every normal query and sits in the Recycle
 * Bin with `IsDeleted = true`, recoverable, and visible to anyone who opens the Recycle Bin
 * in the UI. Measured on this engagement's org 2026-07-28, immediately after this module's
 * first real delete.
 *
 * The distinction is worth a type because the two honest claims are different sizes: "no test
 * data is visible in this org" is true after a delete; "no trace of the tool's test data
 * exists in this org" is not. On a CLIENT-FACING org someone may well open that bin, and a
 * cleanup summary that says "gone" while meaning "in the bin" is the kind of overstatement
 * that gets discovered by the client rather than by us.
 */
export type RecordPresence = "present" | "recycle-bin" | "absent";

export class WriteSession {
  private constructor(
    private readonly conn: OrgConnection,
    readonly ledger: RecoveryLedger,
    /** Both halves of the gate, in one sentence — for the run header and the audit trail. */
    readonly because: string,
    /** The org's own answer about what it is, as the gate read it. */
    readonly classification: OrgClassification,
    private readonly log: Log | undefined,
    private readonly paceKind: PaceKind,
    private readonly paceOptions: PaceOptions,
    /**
     * State both sessions hold in common — `mine` (the guard for `update`: see there for why an update
     * needs one when a create does not), the run's identities and the caches the delete guard reads.
     */
    private readonly shared: SharedState,
  ) {}

  private get mine(): Set<string> {
    return this.shared.mine;
  }

  private cleanupSession: WriteSession = this;

  /**
   * The session teardown, adoption and cleanup go through: over `cleanupConn` when one was given,
   * otherwise this same session. Same ledger, same `because`, same records-that-are-ours.
   */
  get cleanup(): WriteSession {
    return this.cleanupSession;
  }

  get profile(): OrgProfile {
    return this.conn.profile;
  }

  /**
   * Read the org's own facts, check BOTH halves of the write gate, and only then hand back
   * something able to write. Throws `WritesRefusedError` naming the check that failed and
   * the file to edit.
   */
  static async open(input: WriteSessionInput): Promise<WriteSession> {
    const split = input.cleanupConn !== undefined && input.cleanupConn !== input.conn;
    const conns = split ? [input.conn, input.cleanupConn!] : [input.conn];
    // WHO, asked of the org for every token before anything else: the delete guard's "one of this run's
    // users" and the cleanup identity's "same org" check both read this one answer.
    const who = await Promise.all(conns.map(whoIs));
    if (split && who[0]!.orgId !== who[1]!.orgId) throw new CleanupOrgMismatchError(who[0]!.orgId, who[1]!.orgId);
    const gateConn = input.cleanupConn ?? input.conn;
    const classification = await readOrgClassification(gateConn);
    const because = assertWritesAllowed(input.conn.profile, classification);
    input.log?.info("write gate passed — this session may create records", {
      org: input.conn.profile.org,
      because,
      runId: input.ledger.runId,
      ...(split ? { cleanup: "separate identity" } : {}),
    });
    const users = new Set(who.map((w) => w.userId.slice(0, 15)));
    // Durable, before the first create: a recovery that runs days later as another user reads it to know
    // whose records these are (ledger — `IdentityLine`). A ledger that refuses this line refuses the run
    // here, while nothing exists yet.
    input.ledger.recordIdentity(who[0]!.orgId, [...users]);
    const shared: SharedState = {
      mine: new Set<string>(),
      conns,
      users,
      orgId: who[0]!.orgId,
      guards: new Map(),
      unrecorded: [],
    };
    const make = (conn: OrgConnection) =>
      new WriteSession(conn, input.ledger, because, classification, input.log, input.paceKind ?? "unit", input.paceOptions ?? {}, shared);
    const session = make(input.conn);
    if (split) session.cleanupSession = make(input.cleanupConn!);
    return session;
  }

  /**
   * Create one record and record its id in the ledger before doing anything else.
   *
   * `report` is enrichment — what a cleanup summary SHOWS (a name), as opposed to the id,
   * which is what it deletes. A summary listing 18-character ids tells nobody what was
   * removed (`rlm-infra/ledger`).
   */
  async create(
    sobject: string,
    fields: Record<string, unknown>,
    report?: Record<string, string>,
  ): Promise<string> {
    this.refuseIfLedgerLost(sobject);
    const res = (await this.conn.request(`/sobjects/${sobject}`, {
      method: "POST",
      body: fields,
      // ── Duplicate rules, bypassed NARROWLY and with the reason stated ──
      //
      // `Standard_Account_Duplicate_Rule` is active on this engagement's org, and a parallel sweep
      // creates Accounts whose names differ only in a short run suffix — similar enough for a fuzzy
      // match, so the second and third concurrent creates were refused with `DUPLICATES_DETECTED`.
      // Measured on the first isolated 3-product sweep.
      //
      // This is Salesforce's own documented mechanism for "I know, save anyway", not a workaround —
      // and the prior art reached the same answer (`REV residential/order-creator.ts`). What makes it
      // defensible on a CLIENT-FACING org is the scope: every record this session creates is test
      // data, it is prefixed, it is in the ledger, and it is deleted by recorded Id when the run ends.
      // The rule keeps protecting every record a human creates; it stops blocking records the tool is
      // about to remove.
      //
      // Deliberately on CREATE only. `update` does not carry it: an update touches a record that
      // already exists, and suppressing a control there would reach data this session did not make.
      headers: { "Sforce-Duplicate-Rule-Header": "allowSave=true" },
    })) as { id?: string; success?: boolean; errors?: unknown[] } | null;

    // Ordering 1 (see header): if an id came back, something may exist. Record it first.
    const id = typeof res?.id === "string" ? res.id : "";
    if (id) this.own(sobject, id, report);

    if (!id || res?.success === false) {
      const errors = Array.isArray(res?.errors) && res.errors.length ? JSON.stringify(res.errors) : "";
      throw new Error(
        `create ${sobject} did not return a usable id${errors ? `: ${errors}` : ""} — ` +
          "refusing to continue against a record that may not exist",
      );
    }

    this.log?.info("created", { sobject, id, ...(report ?? {}) });
    await pace(this.paceKind, this.paceOptions);
    return id;
  }

  /**
   * Record a platform-created record as OURS, by an id the platform handed back.
   *
   * `createOrderFromQuote` and `submitSalesTransaction` create records and return their ids. Those are
   * ours by the same standard cleanup holds everything to — recorded, not inferred — so they belong in
   * the ledger, and they belong in `mine` so `update` will act on them.
   *
   * It exists because two call sites were reaching for `session.ledger.append` directly, which put a
   * record in the cleanup trail while leaving the session's own notion of ownership out of step: the
   * ledger would delete the record at the end, but `update` refused to touch it in between.
   *
   * NOT for records found by querying — that is adoption inside `cleanupRun`, which is a different claim: an
   * id we were TOLD versus an id we INFERRED.
   */
  recordPlatformCreated(sobject: string, id: string, report?: Record<string, string>): void {
    this.own(sobject, id, report);
  }

  /**
   * Record one record as ours — the ledger line first, then `mine`. When the line cannot be written the
   * record is NOT deletable by this tool — its Id is in no ledger file: it goes to `unrecorded`, which the
   * run's cleanup reports by Id as a record that remains; the session is poisoned, and `LedgerLostError`
   * stops the step.
   */
  own(sobject: string, id: string, report?: Record<string, string>): void {
    this.mine.add(id);
    try {
      this.ledger.append(sobject, id, report);
    } catch (e) {
      if (!(e instanceof LedgerWriteError)) throw e;
      this.shared.unrecorded.push({ sobject, id, fields: { ...(report ?? {}) } });
      this.shared.ledgerLost = e;
      this.log?.error("ledger write failed — the record will be REPORTED by this run's cleanup, not deleted", { sobject, id, error: e.message });
      throw new LedgerLostError(sobject, id, e);
    }
  }

  /** Records the org holds for this run that the ledger file does not, oldest first. */
  get unrecorded(): readonly UnrecordedRecord[] {
    return this.shared.unrecorded;
  }

  private refuseIfLedgerLost(sobject: string): void {
    if (this.shared.ledgerLost) {
      throw new Error(
        `refusing to create ${sobject}: the recovery ledger stopped accepting writes earlier in this run ` +
          `(${this.shared.ledgerLost.message}) — another record would be one only this process remembers`,
      );
    }
  }

  /**
   * Update fields on ONE record, by id.
   *
   * ── Why this is guarded when `create` is not ──
   *
   * A create adds a record the ledger then knows how to remove; the worst case is debris we can
   * delete. An update CHANGES A RECORD THAT WAS ALREADY THERE, and on a `clientFacing` org that
   * record may be something a client is shown — there is no undo, and the ledger has nothing to
   * roll back to. So by default this refuses any id this session did not create.
   *
   * The escape hatch requires a STATED REASON rather than a boolean, the same shape as
   * `OrgProfile.writesAllowed`: the reason lands in the log, so an audit shows not just that a
   * foreign record was touched but why someone thought it was acceptable.
   *
   * No ledger append: an update creates nothing, so there is nothing new to clean up. What it does
   * mean is that a field's PREVIOUS value is gone — which is exactly why the guard is the default.
   */
  async update(
    sobject: string,
    id: string,
    fields: Record<string, unknown>,
    opts: { unrecordedBecause?: string } = {},
  ): Promise<void> {
    if (!this.mine.has(id) && !opts.unrecordedBecause) {
      throw new Error(
        `refusing to update ${sobject} ${id}: this session did not create it. An update has no ` +
          "undo and the ledger cannot roll one back. If touching a pre-existing record is " +
          "genuinely intended, pass { unrecordedBecause: '<why>' } — the reason is logged.",
      );
    }
    // PATCH answers 204 with no body; a failure throws through `request`.
    await this.conn.request(`/sobjects/${sobject}/${id}`, { method: "PATCH", body: fields });
    this.log?.info("updated", {
      sobject,
      id,
      fields: Object.keys(fields).join(","),
      ...(opts.unrecordedBecause ? { unrecordedBecause: opts.unrecordedBecause } : {}),
    });
    await pace(this.paceKind, this.paceOptions);
  }

  /**
   * The 15-character keys of every user a run acted or cleans up as: this session's tokens, plus the users
   * that run RECORDED as itself when it opened (`identitiesOf`) — but only those recorded for THIS org, so
   * a ledger copied from another sandbox cannot lend its users to a delete here.
   */
  runUserIds(runId: string = this.ledger.runId): Set<string> {
    const recorded = identitiesOf(this.ledger.file, runId).get(this.shared.orgId) ?? new Set<string>();
    return new Set([...this.shared.users, ...recorded]);
  }

  /**
   * The ledger's runs, re-parsed only when the FILE changed. The guard reads a run's trail on every check, and a
   * cleanup of many runs makes thousands of checks against one file; parsing the whole ledger each time was the
   * cost that grew with the sweep. Keyed on size and mtime — every append (an adoption, a finalize) changes the
   * size — so a read is never staler than the file.
   */
  private ledgerRuns(): Map<string, LedgerRecord[]> {
    let stamp = "absent";
    try {
      const st = statSync(this.ledger.file);
      stamp = `${st.size}|${st.mtimeMs}`;
    } catch {
      /* no file yet — nothing recorded */
    }
    if (this.shared.ledgerSnapshot?.stamp !== stamp) {
      this.shared.ledgerSnapshot = { stamp, runs: readAllRuns(this.ledger.file) };
    }
    return this.shared.ledgerSnapshot.runs;
  }

  /** This run's records as the ledger FILE holds them — the only records a delete may be about. */
  private runRecords(runId: string): LedgerRecord[] {
    return this.ledgerRuns().get(runId) ?? [];
  }

  /** The guard for one run's records: it reads that run's trail from the ledger file. */
  private guardFor(runId: string): DeleteGuard {
    let guard = this.shared.guards.get(runId);
    if (!guard) {
      guard = new DeleteGuard({
        ledger: () => this.runRecords(runId),
        ...(this.log ? { log: this.log } : {}),
      });
      this.shared.guards.set(runId, guard);
    }
    return guard;
  }

  /**
   * Delete one record BY ID — after the guard (`delete-guard.ts`) has established that this run made it.
   * A refusal throws `DeleteRefusedError` with the
   * reason; it is never a silent skip, so `cleanupRun` reports it as a record that remains.
   *
   * `runId` names the ledger whose records count as ours for the guard — the session's own run unless a
   * cleanup is acting on another run's trail.
   *
   * A record that is already gone is reported, not thrown: cleanup must be safely re-runnable, and a
   * retry that fails because the previous attempt already succeeded is how a run ends up refusing to
   * finish cleaning.
   */
  async delete(sobject: string, id: string, opts: { runId?: string } = {}): Promise<DeleteOutcome> {
    const verdict = await this.guardFor(opts.runId ?? this.ledger.runId).check(sobject, id);
    if (!verdict.allowed) {
      this.log?.warn("delete refused by the guard", { sobject, id, reason: verdict.reason });
      throw new DeleteRefusedError(sobject, id, verdict.reason);
    }
    this.log?.debug("delete guard passed", { sobject, id, because: verdict.because });
    return this.sendTypedDelete(sobject, id);
  }

  /**
   * ONE record, by the resource that names its OBJECT: `DELETE /sobjects/<object>/<id>`. The org refuses an Id
   * that is not a record of that object, which is the one check a delete by bare Id (sObject Collections) does
   * not make. Called only after the guard allowed the record.
   */
  private async sendTypedDelete(sobject: string, id: string): Promise<DeleteOutcome> {
    try {
      await this.conn.request(`/sobjects/${sobject}/${id}`, { method: "DELETE" });
      this.log?.info("deleted", { sobject, id });
      await pace(this.paceKind, this.paceOptions);
      return "deleted";
    } catch (e) {
      if (e instanceof SalesforceRestError && (e.status === 404 || ALREADY_GONE.test(e.message))) {
        this.log?.info("already gone — nothing to delete", { sobject, id });
        return "already-gone";
      }
      throw e;
    }
  }

  /**
   * Read one record back by id — the proof that a create landed, and the only honest way to
   * assert a delete removed it. Returns null when the record is not there.
   *
   * Read-only, so it is NOT paced at write speed (throttle: reads never interfere).
   */
  async readBack<T = Record<string, unknown>>(
    sobject: string,
    id: string,
    fields: readonly string[],
  ): Promise<T | null> {
    try {
      const r = (await this.conn.request(
        `/sobjects/${sobject}/${id}?fields=${fields.join(",")}`,
      )) as T | null;
      return r ?? null;
    } catch (e) {
      if (e instanceof SalesforceRestError && (e.status === 404 || ALREADY_GONE.test(e.message))) {
        return null;
      }
      throw e;
    }
  }

  /**
   * Run anonymous Apex — the widest write available, and the only one the ledger cannot see. Read
   * `apex.ts` before using it: it is for INVOKING logic over records the ledger already tracks,
   * never for creating records.
   *
   * `purpose` is required and appears in the error and the log. Arbitrary code with no stated
   * reason is not reviewable after the fact, which is the same argument the write gate makes about
   * `writesAllowedReason`.
   *
   * Throws `ApexFailedError` on a compile error or an exception — a silent failure here would
   * report a step as passing while the service it invoked never ran.
   */
  async executeApex(purpose: string, code: string): Promise<ApexResult> {
    if (!purpose.trim()) throw new Error("executeApex needs a stated purpose");
    this.log?.info("executing anonymous apex", { purpose, org: this.profile.org });
    const raw = await this.conn.request(
      `/tooling/executeAnonymous?anonymousBody=${encodeURIComponent(code)}`,
      { mutates: true }, // a GET that runs code: no deadline, never re-sent after a transport failure
    );
    const result = toApexResult(raw);
    if (!result.compiled || !result.success) throw new ApexFailedError(purpose, result, code);
    await pace(this.paceKind, this.paceOptions);
    return result;
  }

  /**
   * Invoke a STANDARD invocable action — the supported way to reach platform behaviour that has no
   * sObject of its own: pricing, order creation, submission.
   *
   * Preferred over anonymous Apex wherever it exists, and for the reason `apex.ts` states: an action
   * is a contract with a published input schema, checkable and stable, while anonymous Apex is a
   * string compiled at run time. Discover what an org offers with `GET /actions/standard`.
   *
   * Behind the write gate because these actions change records. They create nothing the ledger needs
   * to own — pricing fills fields on lines already recorded — but an action that DOES create should
   * be treated like the IP case and declared through `FlowStep.adopts`.
   */
  async invokeAction(name: string, inputs: Record<string, unknown>): Promise<unknown> {
    const res = await this.conn.request(`/actions/standard/${name}`, {
      method: "POST",
      body: { inputs: [inputs] },
    });
    const first = (Array.isArray(res) ? res[0] : res) as Record<string, unknown> | undefined;
    if (first && first["isSuccess"] === false) {
      const errors = Array.isArray(first["errors"]) ? JSON.stringify(first["errors"]) : "";
      throw new Error(`action ${name} failed: ${errors || "no reason given"}`);
    }
    this.log?.info("action invoked", { name, org: this.profile.org });
    await pace(this.paceKind, this.paceOptions);
    return res;
  }

  /**
   * The org's field metadata, for validating input BEFORE writing it. Narrow on purpose: a
   * generic transport here would turn the session into a way to reach anything, and its one
   * job is that changing an org goes through a checked door (`read` / `post` below).
   */
  async describe(sobject: string): Promise<FieldDescribe[]> {
    return this.conn.describe(sobject);
  }

  /**
   * Children of one parent — the verification counterpart to `create`. Asking the ORG which rows
   * point at the parent is a different claim from counting the creates that succeeded: the
   * failure worth catching is a child attached to the wrong parent, and a count of our own
   * successful writes reports that as fine.
   */
  async queryChildren<T = Record<string, unknown>>(
    sobject: string,
    fields: readonly string[],
    foreignKey: string,
    parentId: string,
  ): Promise<T[]> {
    const soql =
      `SELECT ${fields.join(", ")} FROM ${sobject} ` +
      `WHERE ${foreignKey} = '${soqlEscape(parentId)}' ORDER BY CreatedDate`;
    return (await this.conn.query<T>(soql)).records;
  }

  /**
   * A GET of a platform resource that has no dedicated reader here — UI API form metadata, a layout.
   * Read-only, so NOT paced at write speed (throttle: reads never interfere).
   *
   * There is no method parameter, so nothing but GET can leave through it. The one GET the platform
   * documents as executing something — `/tooling/executeAnonymous` — is refused by name: it is exactly
   * how `executeApex` reaches the org, and a read that compiles and runs code would be that door without
   * its stated purpose.
   *
   * Refused rather than allowlisted, unlike `post`, because GET is SAFE by the platform's own contract and
   * the callers here read a widening set of `ui-api` and `describe` shapes; an allowlist would be churn
   * guarding nothing. The one known exception is named instead.
   */
  async read(path: string): Promise<unknown> {
    if (EXECUTES_CODE.test(stripQuery(path))) {
      throw new Error(`read refuses ${path}: that GET runs anonymous Apex — use executeApex(purpose, code)`);
    }
    return this.conn.request(path);
  }

  /**
   * A POST to one of a FIXED SET of platform resources that act on records without creating any the ledger
   * would need to own: `/process/approvals` (advance an approval on a record the run already tracks) and
   * `/connect/cpq/products` (a catalog READ the platform happens to expose as POST).
   *
   * ── An allowlist, not a denylist, and why ──
   *
   * This replaced a `request(path, { method })` that accepted anything: a POST to `/sobjects/X` was a create
   * with no ledger line — an orphan cleanup cannot find — and a PATCH or DELETE skipped `update`'s
   * ownership check and `delete`'s guard. Only a comment forbade it.
   *
   * A denylist (`/sobjects/`, `/composite`, `executeAnonymous`) would close the doors known TODAY and leave
   * open every one nobody listed: `/services/apexrest/...` runs whatever Apex the org deploys, `/ui-api/records`
   * creates, a future `/connect/...` resource may. It fails OPEN on exactly the path nobody thought of. The
   * allowlist fails CLOSED: an unlisted resource is refused, and adding one is a visible edit to
   * `POST_ALLOWED` with the reason beside it. The match is EXACT after stripping the version prefix, so
   * `/process/approvals/../sobjects/Account` and a query string are refused too, with no parsing to get wrong.
   *
   * The denylist survives only as the error message: a refused path that has a proper door names it.
   *
   * `purpose` is required and logged, for `executeApex`'s reason — a POST with no stated reason is not
   * reviewable afterwards. Paced: everything allowed here either changes platform state or costs the org
   * a heavy call.
   */
  async post(path: string, body: unknown, opts: { purpose: string }): Promise<unknown> {
    const purpose = typeof opts?.purpose === "string" ? opts.purpose.trim() : "";
    if (!purpose) throw new Error(`post ${path} needs a stated purpose — it is logged so the call is reviewable`);
    const refusal = postRefusal(path);
    if (refusal) throw new Error(refusal);
    this.log?.info("post", { path, purpose, org: this.profile.org });
    const res = await this.conn.request(path, { method: "POST", body });
    await pace(this.paceKind, this.paceOptions);
    return res;
  }

  /**
   * A read-only SOQL read for things that are not a parent's children.
   *
   * `queryChildren` covers the common verification shape. This exists for the other one a step
   * legitimately needs: reading the ORG'S OWN CONFIGURATION in order to assert against it — custom
   * metadata thresholds, an approval work item, a picklist's active values. Hard rule #2 says the tool
   * reads rather than knows, and a step that hardcoded a client's margin threshold would be asserting
   * its own assumption instead of the org's rule.
   *
   * Read-only and NOT paced at write speed (throttle: reads never interfere). Callers escape their own
   * values — there is no interpolation helper here on purpose, so the escaping is visible at the call
   * site rather than implied.
   */
  async queryRows<T = Record<string, unknown>>(soql: string): Promise<T[]> {
    return (await this.conn.query<T>(soql)).records;
  }

  /**
   * Where a record actually stands — the only way to tell "removed" from "in the Recycle Bin",
   * because `readBack` cannot: a soft-deleted row answers 404 exactly like one that never
   * existed. Uses `/queryAll`, which is the one endpoint that still sees deleted rows.
   *
   * Read-only, so not paced at write speed.
   */
  async presence(sobject: string, id: string): Promise<RecordPresence> {
    const soql = `SELECT Id, IsDeleted FROM ${sobject} WHERE Id = '${soqlEscape(id)}'`;
    const r = (await this.conn.request(`/queryAll?q=${encodeURIComponent(soql)}`)) as {
      records?: Array<{ IsDeleted?: boolean }>;
    } | null;
    const row = r?.records?.[0];
    if (!row) return "absent";
    return row.IsDeleted === true ? "recycle-bin" : "present";
  }
}
