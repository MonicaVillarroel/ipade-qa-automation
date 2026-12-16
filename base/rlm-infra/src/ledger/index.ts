// ══════════════════════════════════════════════════════════
// ── Recovery ledger — append-on-create (HARVEST #32, #49) ──
// ══════════════════════════════════════════════════════════
//
// Every created record id is written to disk THE INSTANT the create returns — JSONL,
// one line per record — so a crash at ANY point leaves a durable trail. A batched
// write at a phase boundary only narrows the crash window; this closes it.
//
// The sweep that reads this back deletes ONLY what the ledger recorded creating —
// never by inference. That rule is what makes an autonomous delete against a shared
// sandbox safe at all.
//
// ── Why the ledger stores an Id and not a canonical key ──
//
// Rows are COMPARED by business-natural keys, because Ids are org-local and re-minted by a
// data re-seed (ARCHITECTURE — Canonical keys). Cleanup is the opposite case, and it is the
// purest example of an Id doing the job an Id is for: deleting by natural key means
// "delete whatever currently matches this name", which is deletion by INFERENCE — exactly
// what this ledger exists to prevent. Test-data names collide (second-resolution stamps,
// concurrent runs — the reason NamingPolicy.testDataName takes runShort), so a name-based
// delete can reach a record this run never created. An Id deletes the one row we recorded.
//
// Same split one layer down: the Id is what to delete, the enrichment `fields` (a name) is
// what to REPORT as deleted. A cleanup summary listing 18-character Ids tells nobody what
// was removed.
//
// Two-line enrich (#49): the creator appends {sobject, id} immediately; details that
// need a follow-up query (a parent account id, a name) arrive LATER as a second line
// for the same (sobject, id), merged at read time. Enrichment must never widen the
// crash window, and a missing second line only degrades the sweep — never orphans.
//
// Generic on purpose: sobject names are DATA supplied by the runtime layer at write
// time, never constants here (hard rule #2).
//
// ── Append-only, and that is what makes it safe across processes ──
//
// `finalize()` used to REWRITE the file without the run's lines (read → tmp → rename). A CLI run and the
// app server share one ledger per org, so a line another process appended between that read and that
// rename was silently dropped — a created record whose Id no cleanup could find again. Every write is now
// an O_APPEND of one line, which the OS does not interleave or lose, and a finished run is a MARKER line
// rather than an absence. The file grows by a few lines per run; nothing rewrites it.
//
// ── A failed append THROWS ──
//
// It used to be logged and swallowed "so the create loop keeps going". Measured consequence: the create
// succeeded, the ledger was empty, cleanup read the file and sent zero DELETEs, and the run went green
// over a record in the org. A record this tool cannot delete by recorded Id must stop the run — the
// caller (`WriteSession.create`) removes the record it just made and refuses to create another.

import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { Log } from "@rlm/contracts";

export * from "./targets";

interface LineBase {
  runId: string;
  org: string;
  ts: string;
}

/** A record this run created. */
export interface CreatedLine extends LineBase {
  /** Absent on lines written before the marker existed — old files stay readable. */
  kind?: "created";
  sobject: string;
  id: string;
  /** Enrichment payload — merged onto the first line for the same (sobject, id). */
  fields?: Record<string, string>;
}

/**
 * This run finished successfully and its data was KEPT ON PURPOSE (`--no-cleanup`).
 * The trail must survive so the records stay precisely deletable later, and the startup
 * sweep must not mistake them for a crash and remove what was deliberately left.
 */
export interface RetainedLine extends LineBase {
  kind: "retained";
  reason: string;
}

/**
 * This run is finished and its records are gone — the terminal state that used to be "its lines were
 * deleted from the file". A marker, so nothing ever rewrites the file (see the header).
 */
export interface FinalizedLine extends LineBase {
  kind: "finalized";
}

/**
 * Records the PLATFORM creates under one of ours, to be found by query at cleanup: `sobject` rows whose
 * `foreignKey` holds `parentId`. Written to the ledger rather than held in the run's memory because the
 * recovery path (`npm run cleanup --run`, after a crash) has no run to ask — measured: a
 * DocumentGenerationProcess points at its Quote through a STRING field, so nothing cascades it, and a
 * recovery that does not know to look for it deletes the Quote and orphans it.
 */
export interface AdoptLine extends LineBase {
  kind: "adopt";
  sobject: string;
  foreignKey: string;
  parentId: string;
}

/**
 * WHO this run acted and cleaned up as, as the org stated it (`/services/oauth2/userinfo`) when the write
 * session opened. Durable because the delete guard's first question — "did one of this run's users create
 * this record" — must be answerable by a recovery that runs days later as a DIFFERENT user: measured, a
 * crashed seller run could not be cleaned by the admin, because the admin's session knew only itself and
 * refused every seller-created record as foreign.
 */
export interface IdentityLine extends LineBase {
  kind: "identity";
  /** The org the tokens belonged to — a recovery against another org must not borrow these users. */
  orgId: string;
  /** 15-character user Id keys. */
  users: string[];
}

/** One line of the ledger. */
export type LedgerLine = CreatedLine | RetainedLine | FinalizedLine | AdoptLine | IdentityLine;

/** One rule to adopt by, as the ledger holds it. */
export interface LedgerAdoption {
  sobject: string;
  foreignKey: string;
  parentId: string;
}

function isRetained(line: LedgerLine): line is RetainedLine {
  return line.kind === "retained";
}

function isCreated(line: LedgerLine): line is CreatedLine {
  return line.kind === undefined || line.kind === "created";
}

/** The ledger file could not be appended to — every record created after this is untracked. */
export class LedgerWriteError extends Error {
  constructor(
    readonly file: string,
    override readonly cause: unknown,
  ) {
    super(`the recovery ledger ${file} could not be written: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "LedgerWriteError";
  }
}

/** A created record after read-time merge of its enrichment lines. */
export interface LedgerRecord {
  runId: string;
  org: string;
  createdAt: string;
  sobject: string;
  id: string;
  fields: Record<string, string>;
}

export class RecoveryLedger {
  constructor(
    readonly file: string,
    readonly runId: string,
    readonly org: string,
    private readonly log?: Log,
  ) {}

  /**
   * Append ONE line synchronously, immediately after the create returns. THROWS `LedgerWriteError` when
   * the line could not be written — see the header for why swallowing it was the defect.
   */
  append(sobject: string, id: string, fields?: Record<string, string>): void {
    this.write({
      runId: this.runId,
      org: this.org,
      ts: new Date().toISOString(),
      kind: "created",
      sobject,
      id,
      ...(fields ? { fields } : {}),
    });
  }

  /**
   * Record that the platform may create `sobject` rows under `parentId`, so every cleanup of this run —
   * the run's own, or a later recovery — looks for them before deleting the parent. Idempotent at read
   * time: the same rule twice is one rule. Throws `LedgerWriteError` like `append`.
   */
  adoptLater(rule: LedgerAdoption): void {
    this.write({ runId: this.runId, org: this.org, ts: new Date().toISOString(), kind: "adopt", ...rule });
  }

  /** Record the run's verified identities (see `IdentityLine`). Throws `LedgerWriteError` like `append`. */
  recordIdentity(orgId: string, users: readonly string[]): void {
    this.write({ runId: this.runId, org: this.org, ts: new Date().toISOString(), kind: "identity", orgId, users: [...users] });
  }

  /**
   * Mark this run's data as KEPT ON PURPOSE — a test run executed without cleanup, so the
   * records stay in the org for inspection.
   *
   * This is the third terminal state, and it exists because the other two cannot express it:
   *   • `finalize()` means "finished AND cleaned" — it DROPS the run's lines, which would
   *     erase the record of what was created and leave the data undeletable-by-Id.
   *   • writing nothing means "crashed" — the startup sweep would then delete exactly the
   *     data that was deliberately left.
   *
   * So a retained run keeps its full trail and is skipped by the sweep. Removing it later is
   * an explicit act: `cleanupOrder(file, runId)` still returns every record, in delete order.
   */
  retain(reason: string): void {
    this.write({ runId: this.runId, org: this.org, ts: new Date().toISOString(), kind: "retained", reason });
  }

  /** One synchronous O_APPEND of one line. Throws `LedgerWriteError`; the caller decides what a lost line costs. */
  private write(line: LedgerLine): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, JSON.stringify(line) + "\n");
    } catch (e) {
      throw new LedgerWriteError(this.file, e);
    }
  }

  /**
   * On a clean finish WITH cleanup done, mark THIS run finished so no later cleanup chases records
   * that are gone. A marker line, never a rewrite (see the header).
   *
   * Never throws: it runs after the records are deleted, and a marker that failed to land only leaves a
   * trail a later cleanup reports as "already gone" — the safe direction. Logged, so it is not silent.
   *
   * Refuses on a RETAINED run rather than throwing: this is called from a `finally`, where a
   * throw would mask the run's real outcome. Erasing the trail of data still sitting in the
   * org is the one thing worse than a confusing log line, so it declines and says why.
   *
   * `evenIfRetained` is for ONE caller: an explicit cleanup command that has just deleted the
   * retained records itself. Without it the marker outlives the data — measured, and it is not
   * cosmetic: `cleanup` kept listing two runs as "kept on purpose" after their records were
   * gone, so the operator's list of outstanding data was permanently wrong. A `finally` must
   * never pass this; it does not know whether the records survived.
   */
  finalize(opts: { evenIfRetained?: boolean } = {}): void {
    if (!existsSync(this.file)) return;
    if (
      !opts.evenIfRetained &&
      readLines(this.file).some((l) => l.runId === this.runId && isRetained(l))
    ) {
      this.log?.warn("ledger finalize declined — this run retained its data on purpose", {
        runId: this.runId,
        hint: "the trail must survive so the records stay deletable by recorded Id",
      });
      return;
    }
    try {
      this.write({ runId: this.runId, org: this.org, ts: new Date().toISOString(), kind: "finalized" });
    } catch (e) {
      this.log?.warn("ledger finalize marker not written — a later cleanup will find these records already gone", {
        runId: this.runId,
        error: (e as Error).message,
      });
    }
  }
}

/** Runs that are finished and cleaned — every one of their other lines is history, not work. */
function finalizedRuns(lines: readonly LedgerLine[]): Set<string> {
  return new Set(lines.filter((l) => l.kind === "finalized").map((l) => l.runId));
}

/** The users one run recorded as itself, per org Id — what a recovery adds to its own identity for the guard. */
export function identitiesOf(file: string, runId: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const l of readLines(file)) {
    if (l.runId !== runId || l.kind !== "identity") continue;
    let users = out.get(l.orgId);
    if (!users) out.set(l.orgId, (users = new Set()));
    for (const u of l.users) users.add(u.slice(0, 15));
  }
  return out;
}

/**
 * The adoption rules recorded for one run, de-duplicated. Empty for a finalized run.
 */
export function adoptionsOf(file: string, runId: string): LedgerAdoption[] {
  const lines = readLines(file);
  if (finalizedRuns(lines).has(runId)) return [];
  const seen = new Map<string, LedgerAdoption>();
  for (const l of lines) {
    if (l.runId !== runId || l.kind !== "adopt") continue;
    seen.set(`${l.sobject}|${l.foreignKey}|${l.parentId}`, { sobject: l.sobject, foreignKey: l.foreignKey, parentId: l.parentId });
  }
  return [...seen.values()];
}

/**
 * Parse the JSONL, tolerating exactly ONE torn line and only at the tail — the crash
 * signature append-on-create can produce. A malformed line anywhere else is real
 * corruption and throws: sweeping from a corrupt ledger silently is worse than stopping.
 */
export function readLines(file: string): LedgerLine[] {
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, "utf-8").split("\n");
  const lines: LedgerLine[] = [];
  for (let i = 0; i < raw.length; i++) {
    const text = raw[i]!.trim();
    if (!text) continue;
    try {
      lines.push(JSON.parse(text) as LedgerLine);
    } catch {
      const isTail = raw.slice(i + 1).every((rest) => !rest.trim());
      if (isTail) break; // torn trailing line — the tolerated crash artifact
      throw new Error(`ledger corrupt at line ${i + 1} of ${file} — refusing to sweep from it`);
    }
  }
  return lines;
}

/**
 * Read back un-finalised runs whose data may be swept — enrichment merged, retained runs
 * EXCLUDED. This is the startup sweep's entire input, and the exclusion is the point: a run
 * that kept its data on purpose must not be cleaned up by the next run that starts.
 */
export function readOpenRuns(file: string): Map<string, LedgerRecord[]> {
  const all = readAllRuns(file);
  for (const runId of retainedRuns(file).keys()) all.delete(runId);
  return all;
}

/**
 * Runs that finished successfully and deliberately kept their data → `runId → reason`.
 * What the UI lists as "left in the org on purpose", and what an explicit cleanup acts on.
 */
export function retainedRuns(file: string): Map<string, string> {
  const lines = readLines(file);
  const done = finalizedRuns(lines);
  const out = new Map<string, string>();
  for (const line of lines) {
    if (isRetained(line) && !done.has(line.runId)) out.set(line.runId, line.reason);
  }
  return out;
}

/**
 * EVERY unfinished run in CREATION order — retained ones included, finalized ones not. Separate from
 * `readOpenRuns` because the two callers want opposite things: the sweep must skip retained
 * runs, while an explicit cleanup must be able to reach exactly them.
 */
export function readAllRuns(file: string): Map<string, LedgerRecord[]> {
  const lines = readLines(file);
  const done = finalizedRuns(lines);
  const runs = new Map<string, Map<string, LedgerRecord>>();
  for (const line of lines) {
    if (!isCreated(line) || done.has(line.runId)) continue; // a marker, not a record
    let records = runs.get(line.runId);
    if (!records) runs.set(line.runId, (records = new Map()));
    const key = `${line.sobject}|${line.id}`;
    const existing = records.get(key);
    if (existing) {
      Object.assign(existing.fields, line.fields ?? {});
    } else {
      records.set(key, {
        runId: line.runId,
        org: line.org,
        createdAt: line.ts,
        sobject: line.sobject,
        id: line.id,
        fields: { ...(line.fields ?? {}) },
      });
    }
  }
  return new Map([...runs.entries()].map(([runId, recs]) => [runId, [...recs.values()]]));
}

/**
 * The records of one run in the order they must be DELETED: children before parents
 * (hard rule #7 — never delete an Account still carrying an Order).
 *
 * That order is simply creation order reversed, and it comes for free: a child cannot be
 * created before the parent it points at, so appending on create already records a valid
 * topological order. Reversing it is therefore a correct cleanup sequence without the sweep
 * needing to know a single object relationship — which is what keeps the ledger generic
 * (hard rule #2: sobject names are data here, never constants).
 *
 * This is a real guarantee with one stated limit: it holds for parents established AT create
 * time. A relationship attached later by an update is not represented in the append order, so
 * a runtime that re-parents after the fact owes the sweep an explicit ordering instead.
 *
 * Reads through `readAllRuns`, so a RETAINED run is reachable here — deleting data that was
 * kept on purpose has to be possible; it just has to be asked for.
 */
export function cleanupOrder(file: string, runId: string): LedgerRecord[] {
  return [...(readAllRuns(file).get(runId) ?? [])].reverse();
}

// ── Run leases — "this run is still executing", across processes ──
//
// An open ledger entry means one of two things: a run that crashed, or a run still executing in ANOTHER
// process (a CLI run beside the app server, two terminals). `npm run cleanup --run <id>` could not tell
// them apart, so an explicit cleanup could delete the records of a run that was about to use them.
//
// A lease is one small file per running run, beside the ledger: `active/<runId>.json` holding the pid and
// host. The process that writes it removes it when the run ends; a lease whose pid is dead is a crash and
// is reported as such, never trusted. Liveness is asked of the OS (`process.kill(pid, 0)`), not inferred
// from age — a six-hour UI run is legitimate, a two-second-old lease of a killed process is not.

export interface RunLeaseInfo {
  runId: string;
  pid: number;
  host: string;
  startedAt: string;
  /**
   * Which HOLDING this file is. A pid says which process, not which acquire: a release that removed the
   * file by pid alone would end a lease some later holder had taken over. Absent on leases written
   * before it existed — those are judged by pid, as they always were.
   */
  token?: string;
}

const leaseDir = (ledgerFile: string): string => join(dirname(ledgerFile), "active");

/**
 * The tokens THIS process holds right now. A lease file naming our own pid with a token not in here was
 * written by an earlier process that had our pid — recycled, so dead — not by us.
 */
const heldTokens = new Set<string>();

/**
 * Whether a process is alive on THIS host. EPERM means it exists under another user — alive. Shared with
 * the run queue's cross-process slots (`lock/`), which answer the same question about a different file.
 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const stillExecuting = (runId: string, holder: RunLeaseInfo): Error =>
  holder.pid === process.pid && holder.host === hostname()
    ? // Refused in-process too: two holders of one lease share one file, so the first release would
      // silently end the second's protection while it still ran.
      new Error(`run ${runId} is already leased by this process — a second holder would be unprotected after the first releases`)
    : new Error(`run ${runId} is still executing in process ${holder.pid} on ${holder.host} — refusing to act on its records`);

export class RunLease {
  private constructor(
    readonly file: string,
    readonly info: RunLeaseInfo,
  ) {}

  /** Take the lease for `runId`. Throws when any LIVE holder already has it — this process included. */
  static acquire(ledgerFile: string, runId: string): RunLease {
    const holder = liveLeases(ledgerFile).get(runId);
    if (holder) throw stillExecuting(runId, holder);
    const dir = leaseDir(ledgerFile);
    mkdirSync(dir, { recursive: true });
    const info: RunLeaseInfo = {
      runId,
      pid: process.pid,
      host: hostname(),
      startedAt: new Date().toISOString(),
      token: randomUUID(),
    };
    const file = join(dir, `${runId}.json`);
    // Written whole, then LINKED into place: `link` fails when the lease exists, so two processes cannot
    // both pass the check above and both hold it. A lease already there with no live holder is a dead
    // process's — replaced.
    const tmp = `${file}.${process.pid}.${info.token}.tmp`;
    writeFileSync(tmp, JSON.stringify(info) + "\n");
    try {
      try {
        linkSync(tmp, file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const now = liveLeases(ledgerFile).get(runId);
        if (now) throw stillExecuting(runId, now);
        unlinkSync(file);
        linkSync(tmp, file);
      }
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
    }
    heldTokens.add(info.token!);
    return new RunLease(file, info);
  }

  /**
   * Idempotent, and CONDITIONAL: the file is removed only while it still carries this holding's token. A
   * lease that was declared dead and taken over by another holder is theirs now; removing it would let
   * `npm run cleanup` delete the records of a run still using them. Read-then-unlink leaves a window
   * between the two calls; the takeover it would have to race needs this process to be judged dead,
   * which it is not while it is executing this line.
   */
  release(): void {
    if (!heldTokens.delete(this.info.token!)) return;
    try {
      const now = JSON.parse(readFileSync(this.file, "utf-8")) as RunLeaseInfo;
      if (now.token === this.info.token) unlinkSync(this.file);
    } catch {
      /* already gone, or torn — a file we linked whole is never torn, so not ours */
    }
  }
}

/**
 * Leases whose process is still running → `runId → lease`. A lease from another HOST is counted as live:
 * this machine cannot ask about that pid, and treating it as dead is the direction that deletes.
 */
export function liveLeases(ledgerFile: string): Map<string, RunLeaseInfo> {
  const out = new Map<string, RunLeaseInfo>();
  const dir = leaseDir(ledgerFile);
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const info = JSON.parse(readFileSync(join(dir, name), "utf-8")) as RunLeaseInfo;
      if (info.host !== hostname()) out.set(info.runId, info);
      else if (info.pid === process.pid) {
        // Our own pid: live only if WE hold that token. Otherwise an earlier process had this pid.
        if (info.token !== undefined && heldTokens.has(info.token)) out.set(info.runId, info);
      } else if (pidAlive(info.pid)) out.set(info.runId, info);
    } catch {
      /* a torn lease file is a crash artifact — not a live run */
    }
  }
  return out;
}
