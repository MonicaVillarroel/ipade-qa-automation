// ══════════════════════════════════════════════════════════
// ── Operation locks — per (org, plane), never global ──────
// ══════════════════════════════════════════════════════════
//
// The origin (HARVEST #37) used ONE global lock: any long operation blocked every
// other operation, on every org. That conflates two different scarcities. The rule
// that replaces it (HARVEST #42): parallelism is bounded by the scarcest resource on
// that PLANE, and the planes are independent:
//
//   ui    plane — cap 1 per org   (the SF UI session pool is the constraint)
//   data  plane — cap N per org   (REST/DML concurrency; cleanup runs here too)
//   reads       — take no lock at all (REV exempted read-only GETs; so do we)
//
// So: a UI test on org A + an API test on org A run together; two orgs never block
// each other; a second UI test on the SAME org WAITS — or, through the sync door, is
// refused with WHAT blocks it.
//
// ── The queue — one lock module, two doors ──
//
// The requirement, taken from prior art and not invented here: one run started, it runs;
// a second one launched without disturbing it either goes if it can, or stands in the
// queue and starts when the first finishes — and there must be ONE lock module
// everybody asks. So the queue lives HERE, inside the registry, rather than beside it:
// a second module that decides "start now or wait" would be a second answer to "is
// something running?", and several answers to that question is the defect to avoid.
//
//   acquire()        — sync. A slot or `OperationBlockedError`. The CLI's door: a script
//                      owns its own registry, so nothing could ever be ahead of it, and
//                      "wait" would mean waiting for itself.
//   acquireOrWait()  — async. A slot now, or a ticket in a FIFO queue per (org, plane)
//                      that is granted the moment a release frees a slot. The server's
//                      door, where two requests genuinely contend.
//
// Fairness: `acquire()` never jumps a queue waiting for the same (org, plane). The
// invariant that makes this nearly free: every waiter needs exactly one slot, and a
// release grants synchronously before it returns, so a queue is non-empty ONLY while its
// (org, plane) is at cap — the sync door would be refused there anyway. The explicit check
// stays because an invariant that is relied on without being stated is the next regression.
//
// Stale leases: a lease is released by its holder's own `finally`; in one process a crash
// takes the queue with it, so "stale" can only mean a LOST finally — an await that never
// returns. The bound is generous on purpose (`STALE_LEASE_MS`), because the two errors are
// not symmetric: a false release lets a second UI driver onto the session pool, which is
// the exact thing the ui cap exists to prevent; a true stale lease costs one later run a
// wait, and a server restart clears the registry sooner than the bound. The longest
// legitimate single lease measured so far is a UI quote flow with video or a catalog
// capture — minutes, not hours — so the bound sits an order of magnitude above it.
//
// Instance-scoped, owned by the composition root — never a module-level singleton.
//
// ── Across processes: the ui plane only, through one slot file ──
//
// Each process owns its own registry, so for a long time two terminals — or a CLI run beside the app
// server — did not see each other, and two UI runs on one org drove one browser session pool together:
// the exact case the ui cap of 1 was measured for. With `crossProcess`, a plane whose cap is 1 is ALSO
// claimed as a file, `{dir}/{org}.{plane}.slot`, created with `wx` (atomic: exactly one creator wins)
// and holding the claimant's pid and host. Another process sees a live holder there, counts it against
// the cap, names it in `status()`, and its queue polls the file until it is gone. A slot file whose pid
// is dead is a crash: no query counts it, and the next ADMISSION reclaims it (see "Reclaiming a stale claim"
// below — a query never removes anything). One from another HOST is counted as live, because this machine
// cannot ask about it and the safe direction is to wait.
//
// The ui plane only, deliberately: the data plane (cap 100, REST) is not a single scarce resource, and a
// per-process cap there is fine.
//
// ── N slots, when an org declares a ui cap above 1 ──
//
// The ui cap is per ORG (`OrgProfile.caps.ui`, read through `capOf`), default 1. An org at N gets N slot
// files: slot 0 keeps its old name, `{key}.ui.slot`, so a cap-1 org behaves byte-for-byte as before; slot
// i > 0 is `{key}.ui.slot.{i}`. Every file is claimed the same atomic way, one lease = one file, and a
// process counts EVERY live file of the org as a holder. Each claim records its claimant's cap, and a
// process admits a run only while the holders number fewer than the SMALLEST cap among itself and them —
// so a checkout still at cap 1 beside one at cap 3 keeps the org at 1, never at whichever started second. A
// file with no recorded cap was written before N slots existed, by a cap-1 process, and counts as cap 1.
//
// The rule is about the whole pool, so it is applied under ADMISSION: reading the pool and claiming a slot
// happen inside one admission per pool (`withAdmission` — each admission writes its own uniquely named marker,
// then looks for any other live one). Without it a cap-3 process could read an empty pool, another could claim
// slot 0 at cap 1, and the first would still claim slot 1 — reproduced in review.
// Holders, caps and files are all counted by ONE canonical key (the instance), so two org names of one sandbox
// are one pool in this process as well as across processes.
//
// An operation may also be `exclusive` (with a reason): it is admitted only alone and counts as a cap-1 holder,
// so a declared width never reaches work whose concurrency was not measured at it — a run that switches users
// with Login As is the first such case, single run or sweep alike.
//
// One residue is stated rather than hidden: a process built BEFORE N slots reads slot 0 only and takes no
// admission marker. While it runs beside a newer one at N > 1, it can start beside slots 1..N-1. Stop every
// such process before an org is given N > 1.
//
// The claim is a hard LINK of a fully written temp file: `link` fails with EEXIST when the slot exists and
// otherwise makes it appear WITH its content. A plain `wx` create left a window in which the file existed
// empty — a reader then took it for a crash's torn file and removed a live claim. A file that still does
// not parse is treated as held until it is a minute old; only then is it a crash artifact.
//
// The slot is keyed by the org's INSTANCE (`crossProcessSlots` derives it from the profile's instance URL)
// in one per-user directory, not by an engagement's own path: two checkouts — the template and an
// engagement — pointed at the same sandbox drive the same session pool and must see each other.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pidAlive } from "../ledger";

export type Plane = "ui" | "data";

export interface OperationInfo {
  org: string;
  plane: Plane;
  /** Human label for the status strip: "bulk pricing", "catalog discovery", … */
  type: string;
  detail?: string;
  startedAt: string; // ISO
}

export interface ActiveOperation extends OperationInfo {
  id: number;
}

/** A waiting operation, as the status strip shows it: `position` 1 is next to start on its (org, plane). */
export interface QueuedOperation extends Omit<OperationInfo, "startedAt"> {
  ticket: number;
  position: number;
  enqueuedAt: string; // ISO
}

/** What `acquire` and `acquireOrWait` hand back — release is idempotent and frees only this holder's slot. */
export interface OperationLease {
  id: number;
  release: () => void;
}

export class OperationBlockedError extends Error {
  constructor(
    requested: { org: string; plane: Plane; type: string },
    readonly blockedBy: ActiveOperation[],
    readonly queued = 0,
  ) {
    const holder = blockedBy[0];
    super(
      `${requested.plane} plane on "${requested.org}" is at capacity — ` +
        `"${requested.type}" must wait for: ` +
        (holder
          ? `${blockedBy.map((b) => b.type).join(", ")} (running since ${holder.startedAt})`
          : "the queue ahead of it") +
        (queued ? ` · ${queued} already queued` : ""),
    );
    this.name = "OperationBlockedError";
  }
}

/** `acquireOrWait` refused to enqueue: `MAX_QUEUED` tickets already wait for this (org, plane). */
export class QueueFullError extends Error {
  constructor(
    requested: { org: string; plane: Plane; type: string },
    readonly limit: number,
  ) {
    super(
      `queue full — ${limit} operation(s) already wait for the ${requested.plane} plane on ` +
        `"${requested.org}"; "${requested.type}" was not queued. Try again when one has started.`,
    );
    this.name = "QueueFullError";
  }
}

/** A queued ticket was cancelled before it was granted — a Stop on a run that had not started. */
export class OperationCancelledError extends Error {
  constructor(
    requested: { org: string; plane: Plane; type: string },
    readonly ticket: number,
    readonly reason?: string,
  ) {
    super(
      `"${requested.type}" was cancelled while queued for the ${requested.plane} plane on ` +
        `"${requested.org}"${reason ? ` — ${reason}` : ""}`,
    );
    this.name = "OperationCancelledError";
  }
}

export interface PlaneCaps {
  ui: number;
  data: number;
}

/**
 * `ui: 1` — the Salesforce UI session pool tolerates one driver, and that number is not a guess: prior
 * art measured roughly 12.5 % per-worker session eviction at two or more, constant regardless of how
 * many workers were added.
 *
 * `data: 100` — raised from 5, and it is a MEASUREMENT rather than an optimism. The data plane is REST,
 * and a sweep of two hundred products at 100 concurrent completed in **73–90 seconds, three times over,
 * with zero refusals** — the org's ceiling was never reached; the catalog ran out first. The same width
 * is proven in prior art.
 *
 * What 5 cost while it stood: the browser's collect clamped every batch to it, so a sweep the CLI
 * finishes in ~90 s took **over 17 minutes** through the UI — measured by running it. The two doors were
 * the same code at a different speed, which is the shape of defect this project keeps finding: a limit
 * that looks like safety and is actually a copy nobody re-measured.
 *
 * If an org turns out to be narrower than this, the honest fix is a per-ORG cap declared in its profile —
 * concurrency tolerance is a fact about an org, not about the platform — NOT a lower default that slows
 * every org down to the least capable one.
 */
export const DEFAULT_CAPS: PlaneCaps = { ui: 1, data: 100 };

/**
 * How many tickets may wait for ONE (org, plane) — one more is refused with `QueueFullError`, not queued.
 *
 * Per (org, plane) rather than per registry, for the same reason the caps are: two orgs never block each
 * other, and that includes their queues. Twenty is far above what the doors can produce — the browser's
 * UI Bulk loop runs its products one after another, so it holds at most one ticket; a person clicking
 * Run does not have twenty runs in mind — so reaching it means something is looping, and a refusal that
 * says so beats a queue that silently grows.
 */
export const MAX_QUEUED = 20;

/**
 * A lease held longer than this is force-released, with a warning naming it. See the header for why the
 * bound is generous: the longest legitimate single lease is minutes, and a false release is the worse error.
 */
export const STALE_LEASE_MS = 6 * 60 * 60 * 1000;

/** An unreadable slot file younger than this is treated as held — it may be a claim being made. */
const TORN_SLOT_MS = 60 * 1000;

/**
 * An admission marker that cannot be READ is a crash artifact once it is this old — the same bound an unreadable
 * slot gets. A marker that can be read is never judged by age: its owner is asked (see `staleAdmission`).
 */
const TORN_ADMIT_MS = TORN_SLOT_MS;

export interface AcquireOrWaitOptions {
  /**
   * Called when the operation did NOT fit and was queued, with its position (1 = next to start on its
   * (org, plane)) — and again each time it moves up. Never called for an operation granted at once.
   */
  onQueued?: (position: number, ticket: number) => void;
  /**
   * Aborting it cancels the ticket: the promise rejects with `OperationCancelledError`. A signal that is
   * already aborted never enqueues. Ignored once the lease is granted — stopping a RUNNING operation is
   * the holder's own cooperative mechanism, not the lock's.
   */
  signal?: AbortSignal;
}

export interface CrossProcessSlots {
  /** Where an org's slot files live — machine-local, shared by every checkout of this user. */
  dirFor: (org: string) => string;
  /** The slot's name for an org — the org's instance, so two checkouts on one sandbox share it. Default: the org key. */
  keyFor?: (org: string) => string;
  /** How often a queue blocked by ANOTHER process looks again. Default 2 s. */
  pollMs?: number;
  /** How long a sync claim waits for another process's admission step to finish. Default 2 s. */
  admitWaitMs?: number;
}

/** What a slot file holds — enough to name the holder, nothing an operation touched. */
interface SlotFile {
  pid: number;
  host: string;
  type: string;
  detail?: string;
  startedAt: string;
  /** The claimant's cap for this (org, plane). Absent in a file written before N slots → 1. */
  cap?: number;
  /**
   * The claiming REGISTRY — one process may hold several (a server's and a helper's). "Our own orphan" is decided per
   * registry, never per pid: two registries of one process would otherwise each delete the other's live claims as
   * orphans. Absent in a file written before it existed → treated as another registry's, i.e. live.
   */
  reg?: string;
  /**
   * Unique to this ONE claim. Two claims at one pathname — even by one registry, one after the other — never have
   * the same bytes, so "the claim I read" and "the claim that is there now" can be told apart by comparing them.
   * Absent in a file written before it existed; such a file is still compared byte for byte.
   */
  gen?: string;
}

/** What an admission marker holds: whose it is, down to the one admission (`nonce`) — so only its owner removes it. */
interface AdmitMarker {
  pid: number;
  host: string;
  reg: string;
  nonce: string;
}

/** The planes shared across processes through slot files — see the header. */
const SLOT_PLANES: readonly Plane[] = ["ui"];

export interface OperationLocksOptions {
  /**
   * Share the ui plane with other PROCESSES on this machine through slot files — see the header.
   * Absent → in-process only, as before.
   */
  crossProcess?: CrossProcessSlots;
  /**
   * A per-ORG cap for a plane, or undefined to keep the registry's own. The composition root reads it from
   * the org's profile (`caps.ui`); concurrency tolerance is a fact about an org, not about the platform.
   */
  capOf?: (org: string, plane: Plane) => number | undefined;
  /** The clock stale detection reads. Injected so a test can age a lease without waiting. */
  now?: () => number;
  staleMs?: number;
  maxQueued?: number;
  /** Where the stale force-release line goes. Defaults to `console.warn`. */
  warn?: (line: string) => void;
}

/**
 * What is asked for. `exclusive` (a reason) makes the operation run ALONE on its plane for its org, whatever
 * the org's cap: it is admitted only when nothing else holds the plane, and while it holds it, it counts as a
 * cap-1 holder — so nothing starts beside it, in this process or another. For work whose concurrency was never
 * measured at the org's declared width.
 */
export interface OperationRequest {
  org: string;
  plane: Plane;
  type: string;
  detail?: string;
  startedAt?: string;
  exclusive?: string;
}

// ── Reclaiming a stale claim: only under admission, and only the claim that was read ──
//
// A stale claim (its holder is gone) used to be removed by whoever read it — `status()` and `canAcquire()`
// included — with a read followed by an unlink of the PATHNAME. A pathname is reused: between the read and the
// unlink another process could reclaim the same stale claim and take the slot, and the first then deleted the new,
// LIVE claim; the next claimant broke the cap (review finding). Three rules replace it:
//
//  1. A query never removes or rewrites a slot file. A stale claim is simply not counted, and stays on disk.
//  2. A stale claim is reclaimed only INSIDE the pool's admission (`withAdmission`), which is also the only place
//     a claim is created. So between a reclaimer's read and its removal no other participant of this protocol can
//     create a claim at that pathname: it would have to be inside the same pool's admission at the same time.
//  3. The removal is of a GENERATION, not of a pathname, and it does not rest on rule 2 alone. A claim's bytes are
//     its generation (every claim carries a unique `gen`). `reclaimSlotClaim` re-reads the slot and refuses unless
//     the bytes are the ones it was handed AND they are still stale; then it RENAMES the slot to a name unique to
//     this one reclamation (a "tomb") and reads the tomb. Rename is atomic and takes exactly one file, so what is
//     read back IS what was taken out of the pool — the check comes after the act, on the thing acted on, with
//     nothing in between. The expected bytes → the tomb is unlinked (a unique name: never anyone's slot).
//     Anything else → a claim that landed after the re-read was taken by mistake, and it is put back with a hard
//     link, which fails rather than overwrites if the slot has been claimed again.
//
// A tomb left by a reclaimer that died is swept by the next admission (`sweepTombs`) and never blocks one. The
// sweep only ever unlinks the tomb's own unique name, so it cannot remove a claim in a slot; a tomb found
// holding a LIVE claim is linked back to its slot instead.
//
// What remains, stated plainly. Inside this protocol (every claim and every reclamation under admission) there is
// no window. Against a writer OUTSIDE it — a process built before admission existed, a file edited by hand — a
// live claim that lands between the re-read and the rename is moved aside for the few instructions until it is
// linked back. In that interval: (a) a query in another process does not count it — a query admits nothing, and
// the admission that follows a query cannot overlap this one; (b) if its holder releases it right then, the
// release finds no file and the link-back leaves a claim of a live process that no lease holds: the pool is
// NARROWER, never wider, until that registry's next admission removes it as its own orphan or the process exits;
// (c) if the reclaimer dies right then, the claim sits in the tomb, uncounted, until the next admission of that
// pool links it back — a query in between under-reports, and an outside writer could start beside it. All three
// need the outside writer first. None of them deletes a live claim.

/** One read of a slot file. `raw` — its exact bytes — is the generation of the claim that was there. */
export interface SlotClaimRead {
  file: string;
  raw: string;
}

/** Between a slot file's name and the unique suffix of a tomb — see "Reclaiming a stale claim". */
const TOMB_INFIX = ".reclaim.";

/** Read a slot file as it is right now, or null when nothing readable is there. Never changes anything. */
export function readSlotClaim(file: string): SlotClaimRead | null {
  try {
    return { file, raw: readFileSync(file, "utf-8") };
  } catch {
    return null;
  }
}

/**
 * The reclamation step: remove the claim `seen` — that generation and no other. True only when exactly those
 * bytes were taken out of the pool. `stillStale` judges the bytes found at the re-read.
 *
 * Call it ONLY inside the pool's admission; `OperationLocks` does, and refuses otherwise. It is exported so the
 * interleaving it exists for (stale read → another process's new claim → the old reader continues) can be driven
 * step by step in a test, not for any other caller.
 */
export function reclaimSlotClaim(seen: SlotClaimRead, stillStale: (now: SlotClaimRead) => boolean): boolean {
  const now = readSlotClaim(seen.file);
  if (!now || now.raw !== seen.raw) return false; // gone, or another generation: not the claim that was read
  if (!stillStale(now)) return false;
  const tomb = `${seen.file}${TOMB_INFIX}${randomUUID()}`;
  try {
    renameSync(seen.file, tomb);
  } catch {
    return false; // nothing there any more
  }
  const taken = readSlotClaim(tomb);
  if (!taken || taken.raw !== seen.raw) {
    restoreTomb(tomb, seen.file); // not what was read: someone's claim — back where it was
    return false;
  }
  unlinkQuiet(tomb);
  return true;
}

/**
 * Put a claim that was moved aside back at its slot. A hard link: it fails if the slot is taken, never overwrites.
 * The tomb goes only once the claim is back — a live claim's last copy is never unlinked; if the slot is taken the
 * tomb stays for a later sweep, which removes it once its holder is gone.
 */
function restoreTomb(tomb: string, slot: string): boolean {
  try {
    linkSync(tomb, slot);
  } catch {
    return false;
  }
  unlinkQuiet(tomb);
  return true;
}

/** Unlink a file whose name is unique to its writer (a temp file, an admission marker, a tomb) — never a slot. */
function unlinkQuiet(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/** What one read of a slot file means to this registry. */
type Judged = { state: "live"; slot: SlotFile } | { state: "own" } | { state: "stale" };

interface Waiter {
  ticket: number;
  op: OperationRequest;
  enqueuedAt: string;
  resolve: (lease: OperationLease) => void;
  reject: (e: Error) => void;
  onQueued?: (position: number, ticket: number) => void;
  /** Detached on grant or cancel, so a signal reused by its run does not keep a dead listener. */
  detach?: () => void;
}

export class OperationLocks {
  private readonly active = new Map<number, ActiveOperation & { acquiredAtMs: number; key: string; cap: number; slotFile?: string; slotGen?: string }>();
  /** The pools this registry is inside the admission of RIGHT NOW — the only time a stale claim may be reclaimed. */
  private readonly admitting = new Set<string>();
  /** Arrival order across every (org, plane); a waiter is granted only when ITS (org, plane) has room. */
  private readonly waiting: Waiter[] = [];
  private nextId = 1;
  private readonly now: () => number;
  private readonly staleMs: number;
  private readonly maxQueued: number;
  private readonly warn: (line: string) => void;
  private readonly cross: CrossProcessSlots | undefined;
  private readonly capOf: ((org: string, plane: Plane) => number | undefined) | undefined;
  /** This registry's identity in slot files and admission markers — see `SlotFile.reg`. */
  private readonly regId = randomUUID();
  /** The pools THIS async context holds exclusively — see `withExclusive`. */
  private readonly exclusiveScope = new AsyncLocalStorage<ReadonlySet<string>>();
  private poller: ReturnType<typeof setInterval> | undefined;
  /** Every guarded (org, plane) this registry has been asked about — whose slot files `status()` reads. */
  private readonly askedAbout = new Map<string, { org: string; plane: Plane }>();

  constructor(
    private readonly caps: PlaneCaps = DEFAULT_CAPS,
    opts: OperationLocksOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.staleMs = opts.staleMs ?? STALE_LEASE_MS;
    this.maxQueued = opts.maxQueued ?? MAX_QUEUED;
    this.warn = opts.warn ?? ((line) => console.warn(line));
    this.cross = opts.crossProcess;
    this.capOf = opts.capOf;
  }

  // ── the canonical key ──
  //
  // ONE answer to "which pool is this": the slot name when the plane is shared across processes (the org's
  // INSTANCE, so two org names on one sandbox are one pool), the org key otherwise. Occupancy, caps and slot
  // files are all counted by it — counting holders by org name while the files were keyed by instance let
  // two names of one sandbox each admit up to their own cap.

  private guarded(plane: Plane): boolean {
    return this.cross !== undefined && SLOT_PLANES.includes(plane);
  }

  private keyOf(org: string, plane: Plane): string {
    if (!this.guarded(plane)) return `${org}\u0000${plane}`;
    const key = (this.cross!.keyFor?.(org) ?? org).replace(/[^A-Za-z0-9._-]/g, "_");
    return `${key}.${plane}.slot`;
  }

  /** The cap an operation brings: 1 when it must run alone, else its org's. */
  private capOfOp(op: OperationRequest): number {
    return op.exclusive ? 1 : this.capFor(op.plane, op.org);
  }

  // ── slot files ──

  /** Slot `index` of an (org, plane): 0 keeps the pre-N name, so a cap-1 org writes exactly what it always did. */
  private slotPath(org: string, plane: Plane, index: number): string {
    const base = this.keyOf(org, plane);
    return join(this.cross!.dirFor(org), index === 0 ? base : `${base}.${index}`);
  }

  /** Every slot file of an (org, plane) on disk — any index, whoever wrote it. Temp files and the admission marker never match. */
  private slotFiles(org: string, plane: Plane): string[] {
    const dir = this.cross!.dirFor(org);
    const base = this.keyOf(org, plane);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    return names.filter((n) => n === base || (n.startsWith(`${base}.`) && /^\d+$/.test(n.slice(base.length + 1)))).map((n) => join(dir, n));
  }

  /** The slot files this registry's own live leases hold. */
  private ownFiles(): Set<string> {
    return new Set([...this.active.values()].map((a) => a.slotFile).filter((f): f is string => f !== undefined));
  }

  /**
   * What one read of a slot file means — a judgement only, nothing is touched. `slotPath` is the slot the bytes
   * belong to and `ageMs` the age of the file they were read from (for a tomb those are two different files).
   *
   *   live   another registry's claim whose holder may still run: this host and its pid alive, or another HOST
   *          (this machine cannot ask, and the safe direction is to wait); or bytes that do not parse and are
   *          young — claims appear whole (see the header), but only an old unreadable file is surely a crash's.
   *   own    this registry's claim that a live lease holds. Not "another": the in-process map counts it.
   *   stale  the holder is gone — a dead pid on this host, this registry's own file that no live lease holds, or
   *          an unreadable file past `TORN_SLOT_MS`.
   */
  private judge(raw: string, slotPath: string, ageMs: number, own: Set<string>): Judged {
    let slot: SlotFile;
    try {
      slot = JSON.parse(raw) as SlotFile;
      if (slot === null || typeof slot !== "object") throw new Error("not a claim");
    } catch {
      if (ageMs > TORN_SLOT_MS) return { state: "stale" };
      return { state: "live", slot: { pid: 0, host: "unknown", type: "an unreadable claim", startedAt: new Date(this.now()).toISOString() } };
    }
    if (slot.host === hostname() && slot.pid === process.pid && slot.reg === this.regId) {
      return own.has(slotPath) ? { state: "own" } : { state: "stale" };
    }
    if (slot.host !== hostname() || pidAlive(slot.pid)) return { state: "live", slot };
    return { state: "stale" };
  }

  /**
   * Every live holder of this (org, plane)'s pool in another process. READ-ONLY: this is what `status()`,
   * `canAcquire()` and every occupancy count go through, and it removes nothing. A stale claim is not a holder and
   * is left exactly as it is, for the next admission to reclaim.
   */
  private externalHolders(org: string, plane: Plane): SlotFile[] {
    if (!this.guarded(plane)) return [];
    const own = this.ownFiles();
    const out: SlotFile[] = [];
    for (const file of this.slotFiles(org, plane)) {
      const read = readSlotClaim(file);
      if (!read) continue;
      const judged = this.judge(read.raw, file, this.ageMs(file), own);
      if (judged.state === "live") out.push(judged.slot);
    }
    return out;
  }

  /**
   * Reclaim every stale claim of this pool — the ONE place a claim that is not a lease's own is removed, and it
   * refuses to run outside the pool's admission. Each claim is read, judged, and handed to `reclaimSlotClaim` as
   * the generation that was read; see "Reclaiming a stale claim" above the class for why that is safe.
   */
  private reclaimStale(org: string, plane: Plane): void {
    if (!this.admitting.has(this.keyOf(org, plane))) {
      throw new Error("[locks] a stale claim may be reclaimed only inside its pool's admission");
    }
    const own = this.ownFiles();
    this.sweepTombs(org, plane, own);
    for (const file of this.slotFiles(org, plane)) {
      const seen = readSlotClaim(file);
      if (!seen) continue;
      const stale = (r: SlotClaimRead): boolean => this.judge(r.raw, file, this.ageMs(file), own).state === "stale";
      if (stale(seen)) reclaimSlotClaim(seen, stale);
    }
  }

  /**
   * Tombs of this pool left by a reclaimer that died mid-step. Called under admission only, where no reclamation of
   * this pool can be in flight, so every tomb seen is a leftover. A tomb's name is unique to one reclamation, so
   * unlinking it can never remove a claim in a slot. One that holds a claim whose holder may still run (it was
   * moved aside by mistake and the reclaimer died before putting it back) is linked back to its slot instead.
   */
  private sweepTombs(org: string, plane: Plane, own: Set<string>): void {
    const dir = this.cross!.dirFor(org);
    const base = this.keyOf(org, plane);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(base)) continue;
      const m = /^((?:\.\d+)?)\.reclaim\.[^.]+$/.exec(name.slice(base.length));
      if (!m) continue;
      const tomb = join(dir, name);
      const slotPath = join(dir, `${base}${m[1]}`);
      const read = readSlotClaim(tomb);
      if (!read) continue;
      if (this.judge(read.raw, slotPath, this.ageMs(tomb), own).state === "stale") unlinkQuiet(tomb);
      else restoreTomb(tomb, slotPath);
    }
  }

  // ── admission: the check and the claim as ONE step ──
  //
  // The smallest-cap rule is a statement about the whole pool, and the link that makes one slot file atomic says
  // nothing about the others: a cap-3 process could read an empty pool, another process could then claim slot 0
  // at cap 1, and the first would still claim slot 1 — both files on disk, the cap-1 holder's rule broken. So
  // reading the pool and claiming a slot happen inside ONE admission per pool. Within one process nothing
  // interleaves — JavaScript runs the check and the claim without a yield between them — so admission is only
  // ever about other processes.
  //
  // ── Write, then look: every admission has its OWN marker ──
  //
  // A single shared marker file cannot be recovered safely after a crash: two processes that both judge it dead
  // both remove "the marker" by its path, and the slower one removes the marker the faster one has just made —
  // two critical sections at once (reproduced in review). So no marker is ever removed by a shared path. Each
  // admission writes its own, `{key}.admit.{nonce}` (written whole, then renamed into place), and only THEN
  // lists the pool's markers: if any other LIVE one exists it withdraws its own and tries again after a random
  // pause; if none does, it proceeds. Two admissions cannot both proceed — each would have to have looked before
  // the other wrote, while each wrote before it looked. A marker whose owner's pid is dead on this host is
  // removed — its name is unique to that dead admission, so no live marker can ever be hit by it — and a live
  // owner's marker is never touched, however old: a paused owner keeps it, and everyone else waits.

  /** Run `step` inside this pool's admission; null when another process keeps admitting past the wait. */
  private withAdmission<T>(org: string, plane: Plane, step: () => T | null): T | null {
    const dir = this.cross!.dirFor(org);
    mkdirSync(dir, { recursive: true });
    const prefix = `${this.keyOf(org, plane)}.admit.`;
    const deadline = Date.now() + (this.cross!.admitWaitMs ?? 2000);
    for (;;) {
      const mine: AdmitMarker = { pid: process.pid, host: hostname(), reg: this.regId, nonce: randomUUID() };
      const file = join(dir, `${prefix}${mine.nonce}`);
      writeFileSync(`${file}.tmp`, JSON.stringify(mine) + "\n");
      renameSync(`${file}.tmp`, file);
      if (this.otherLiveAdmissions(dir, prefix, file) === 0) {
        const key = this.keyOf(org, plane);
        this.admitting.add(key);
        try {
          return step();
        } finally {
          this.admitting.delete(key);
          unlinkQuiet(file);
        }
      }
      unlinkQuiet(file);
      if (Date.now() >= deadline) return null;
      sleepSync(5 + Math.floor(Math.random() * 20)); // apart, so two admitting at once do not keep colliding
    }
  }

  /**
   * How many OTHER admissions of this pool are live right now. A dead owner's marker (this host, pid gone) is
   * removed on the way — safe, its name belongs to that admission alone. One that cannot be read is held while
   * young (it is written whole, so this is corruption) and removed once old. Any other counts.
   */
  private otherLiveAdmissions(dir: string, prefix: string, mine: string): number {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return 0;
    }
    let live = 0;
    for (const name of names) {
      if (!name.startsWith(prefix) || name.endsWith(".tmp")) continue;
      const file = join(dir, name);
      if (file === mine) continue;
      let m: AdmitMarker;
      try {
        m = JSON.parse(readFileSync(file, "utf-8")) as AdmitMarker;
      } catch {
        if (existsSync(file) && this.ageMs(file) > TORN_ADMIT_MS) unlinkQuiet(file);
        else if (existsSync(file)) live++;
        continue;
      }
      if (m.host === hostname() && !pidAlive(m.pid)) {
        unlinkQuiet(file);
        continue;
      }
      live++;
    }
    return live;
  }

  /**
   * Claim one free slot file, from index 0 up to `range` - 1 — the pool's effective cap, which is larger than the
   * holders counted under admission, so a free index exists among those. The path and the claim's generation, or
   * null. It only ever CREATES: a taken index sends it to the next one. The stale claims of the pool were
   * reclaimed earlier in this same admission (`reclaimStale`); one that could not be is somebody's, and stays.
   */
  private claimSlot(op: OperationRequest, startedAt: string, opCap: number, range: number): { file: string; gen: string } | null {
    const gen = randomUUID();
    const body: SlotFile = {
      pid: process.pid,
      host: hostname(),
      type: op.type,
      ...(op.detail !== undefined ? { detail: op.detail } : {}),
      startedAt,
      cap: opCap,
      reg: this.regId,
      gen,
    };
    for (let index = 0; index < range; index++) {
      const file = this.slotPath(op.org, op.plane, index);
      if (this.linkClaim(file, body)) return { file, gen };
    }
    return null;
  }

  /** Make `file` appear with `body` already in it, or report that it exists. */
  private linkClaim(file: string, body: SlotFile): boolean {
    const tmp = `${file}.${process.pid}.${this.nextId++}.tmp`;
    writeFileSync(tmp, JSON.stringify(body) + "\n");
    try {
      linkSync(tmp, file);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return false;
    } finally {
      unlinkQuiet(tmp);
    }
  }

  private ageMs(file: string): number {
    try {
      return Date.now() - statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  }

  /**
   * Remove the slot file of one of this registry's own leases — and only THAT claim: the file must still name this
   * registry and carry the generation the lease was granted with. A slot another process took after ours was
   * force-released, or a later lease of ours at the same index, is not it. No admission is needed here: while this
   * process runs, its claim reads as live to everyone else, so nobody may reclaim it and the pathname cannot come
   * to hold another claim between this read and the unlink.
   */
  private releaseSlotFile(file: string | undefined, gen: string | undefined): void {
    if (!file) return;
    const read = readSlotClaim(file);
    if (!read) return; // not there
    let slot: SlotFile | null;
    try {
      slot = JSON.parse(read.raw) as SlotFile | null;
    } catch {
      return; // not ours to judge
    }
    if (!slot || typeof slot !== "object") return;
    if (slot.pid !== process.pid || slot.host !== hostname() || slot.reg !== this.regId || slot.gen !== gen) return;
    try {
      unlinkSync(file);
    } catch {
      /* already gone */
    }
  }

  /** An external holder as the status strip shows it — id 0, because no lease in THIS registry has it. */
  private asActive(org: string, plane: Plane, slot: SlotFile): ActiveOperation {
    return {
      id: 0,
      org,
      plane,
      type: `${slot.type} (another process, pid ${slot.pid}${slot.host !== hostname() ? ` on ${slot.host}` : ""})`,
      ...(slot.detail !== undefined ? { detail: slot.detail } : {}),
      startedAt: slot.startedAt,
    };
  }

  /** While anyone waits on a plane another process may be holding, look again on a timer; stop when nobody does. */
  private schedulePoll(): void {
    const waitingGuarded = this.waiting.some((w) => this.guarded(w.op.plane));
    if (waitingGuarded && !this.poller) {
      // NOT unref'd: in a CLI the timer is the only thing keeping the process alive while it waits for
      // another process — unref'd, `e2e:ui` exited silently mid-queue (measured with two real processes).
      // It is cleared the moment nobody waits on a guarded plane, so it never holds a process open idly.
      this.poller = setInterval(() => this.pump(), this.cross?.pollMs ?? 2000);
    } else if (!waitingGuarded && this.poller) {
      clearInterval(this.poller);
      this.poller = undefined;
    }
  }

  /**
   * How many operations this registry will admit on a plane — for `org` when given, which is where a per-org cap
   * (`capOf`) applies; the registry's own cap otherwise.
   *
   * Readable because a batching caller has to be able to size its batch to the cap instead of
   * discovering it by failing: a bulk sweep of 10 with a data cap of 5 lost five products to
   * `OperationBlockedError` and counted them as crashes. Measured 2026-07-30 on the first wide sweep.
   */
  capFor(plane: Plane, org?: string): number {
    const own = org !== undefined ? this.capOf?.(org, plane) : undefined;
    return own ?? this.caps[plane];
  }

  /**
   * Run `fn` holding this pool EXCLUSIVELY for its whole duration — from before the first thing it does to its last.
   * Re-entrant: inside a context that already holds the same pool exclusively, `fn` just runs, so work nested in
   * a held run (a Login-As re-mint after a refused token, a sweep's units) never waits for its own holder. The
   * lease is released when `fn` settles, on every path.
   */
  async withExclusive<T>(
    op: OperationRequest & { exclusive: string },
    fn: () => Promise<T>,
    opts: AcquireOrWaitOptions = {},
  ): Promise<T> {
    const key = this.keyOf(op.org, op.plane);
    const held = this.exclusiveScope.getStore();
    if (held?.has(key)) return fn();
    const lease = await this.acquireOrWait(op, opts);
    try {
      return await this.exclusiveScope.run(new Set([...(held ?? []), key]), fn);
    } finally {
      lease.release();
    }
  }

  /** Does THIS async context already hold the pool exclusively (inside `withExclusive`)? */
  holdsExclusive(org: string, plane: Plane): boolean {
    return this.exclusiveScope.getStore()?.has(this.keyOf(org, plane)) ?? false;
  }

  /** Everything running right now — the status strip's data source for its running half. Shape unchanged. */
  status(): ActiveOperation[] {
    this.dropStale();
    const own = [...this.active.values()].sort((a, b) => a.id - b.id).map((a) => this.publicOf(a));
    // Every holder in another process, for every guarded (org, plane) this registry has been asked about — so
    // the strip says WHY a run waits or was refused instead of showing an empty "running" half. Read-only: a
    // stale claim is not listed, and is not removed either.
    const external: ActiveOperation[] = [];
    for (const { org, plane } of this.askedAbout.values()) {
      for (const slot of this.externalHolders(org, plane)) external.push(this.asActive(org, plane, slot));
    }
    return [...external, ...own];
  }

  private publicOf(a: ActiveOperation & { acquiredAtMs: number; key: string; cap: number; slotFile?: string; slotGen?: string }): ActiveOperation {
    const { acquiredAtMs: _ms, key: _key, cap: _cap, slotFile: _file, slotGen: _gen, ...op } = a;
    return op;
  }

  /** Everything waiting right now, with its position on its own (org, plane) — the strip's queued half. */
  queued(): QueuedOperation[] {
    this.dropStale();
    const seen = new Map<string, number>();
    return this.waiting.map((w) => {
      const key = `${w.op.org}\u0000${w.op.plane}`;
      const position = (seen.get(key) ?? 0) + 1;
      seen.set(key, position);
      return {
        ticket: w.ticket,
        org: w.op.org,
        plane: w.op.plane,
        type: w.op.type,
        ...(w.op.detail !== undefined ? { detail: w.op.detail } : {}),
        enqueuedAt: w.enqueuedAt,
        position,
      };
    });
  }

  /**
   * Who holds this pool and how many it admits for an operation bringing `opCap`: this registry's own leases on
   * the same canonical key plus every live holder in another process, against the SMALLEST cap among the
   * operation's and every holder's — see the header. Reads the map directly — not through `status()`, whose
   * stale sweep pumps the queue, which asks this: the two must not recurse.
   */
  private occupancy(org: string, plane: Plane, opCap: number): { holders: ActiveOperation[]; cap: number } {
    if (this.guarded(plane)) this.askedAbout.set(`${org}\u0000${plane}`, { org, plane });
    const key = this.keyOf(org, plane);
    const ownLeases = [...this.active.values()].filter((o) => o.key === key).sort((a, b) => a.id - b.id);
    const external = this.externalHolders(org, plane);
    const cap = Math.min(opCap, ...ownLeases.map((o) => o.cap), ...external.map((s) => s.cap ?? 1));
    return {
      holders: [...external.map((s) => this.asActive(org, plane, s)), ...ownLeases.map((o) => this.publicOf(o))],
      cap,
    };
  }

  private queueFor(org: string, plane: Plane): Waiter[] {
    return this.waiting.filter((w) => w.op.org === org && w.op.plane === plane);
  }

  /** Room on the plane AND nobody ahead in line — the one definition both doors use. A query: it changes no file. */
  canAcquire(org: string, plane: Plane): boolean {
    const { holders, cap } = this.occupancy(org, plane, this.capFor(plane, org));
    return holders.length < cap && this.queueFor(org, plane).length === 0;
  }

  /**
   * Take a slot or throw OperationBlockedError naming what holds it. `startedAt` is
   * injected by the caller (stampable in tests); defaults to now.
   *
   * Never jumps a queue: an operation already waiting for this (org, plane) is ahead of a sync caller,
   * and the error says how many are.
   */
  acquire(op: OperationRequest): OperationLease {
    this.dropStale();
    const { holders, cap } = this.occupancy(op.org, op.plane, this.capOfOp(op));
    const ahead = this.queueFor(op.org, op.plane).length;
    if (holders.length >= cap || ahead > 0) {
      throw new OperationBlockedError({ org: op.org, plane: op.plane, type: op.type }, holders, ahead);
    }
    const lease = this.tryGrant(op);
    if (!lease) {
      throw new OperationBlockedError({ org: op.org, plane: op.plane, type: op.type }, this.occupancy(op.org, op.plane, this.capOfOp(op)).holders, 0);
    }
    return lease;
  }

  /**
   * Take a slot now, or wait in line for one. Resolves to the same lease `acquire` returns; rejects
   * with `QueueFullError` (never enqueued) or `OperationCancelledError` (enqueued, then cancelled).
   */
  acquireOrWait(op: OperationRequest, opts: AcquireOrWaitOptions = {}): Promise<OperationLease> {
    const requested = { org: op.org, plane: op.plane, type: op.type };
    this.dropStale();
    if (opts.signal?.aborted) {
      return Promise.reject(new OperationCancelledError(requested, 0, abortReason(opts.signal)));
    }
    if (this.queueFor(op.org, op.plane).length === 0) {
      const { holders, cap } = this.occupancy(op.org, op.plane, this.capOfOp(op));
      if (holders.length < cap) {
        const lease = this.tryGrant(op);
        if (lease) return Promise.resolve(lease);
      }
    }
    const ahead = this.queueFor(op.org, op.plane).length;
    if (ahead >= this.maxQueued) return Promise.reject(new QueueFullError(requested, this.maxQueued));

    const ticket = this.nextId++;
    return new Promise<OperationLease>((resolve, reject) => {
      const waiter: Waiter = {
        ticket,
        op,
        enqueuedAt: new Date(this.now()).toISOString(),
        resolve,
        reject,
        ...(opts.onQueued ? { onQueued: opts.onQueued } : {}),
      };
      if (opts.signal) {
        const signal = opts.signal;
        const onAbort = () => this.cancel(ticket, abortReason(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.detach = () => signal.removeEventListener("abort", onAbort);
      }
      this.waiting.push(waiter);
      waiter.onQueued?.(ahead + 1, ticket);
      this.schedulePoll();
    });
  }

  /**
   * Take a queued ticket out of the line; its `acquireOrWait` rejects with `OperationCancelledError`.
   * `false` when nothing by that ticket is waiting — already granted, or never queued.
   */
  cancel(ticket: number, reason?: string): boolean {
    const i = this.waiting.findIndex((w) => w.ticket === ticket);
    if (i < 0) return false;
    const [w] = this.waiting.splice(i, 1);
    w!.detach?.();
    w!.reject(new OperationCancelledError({ org: w!.op.org, plane: w!.op.plane, type: w!.op.type }, ticket, reason));
    this.notifyPositions(w!.op.org, w!.op.plane);
    this.schedulePoll();
    return true;
  }

  /**
   * Grant — on a shared plane only through admission: under the pool's marker the stale claims are reclaimed, the
   * pool is read again, the smallest-cap rule applied to what is on disk NOW, and a slot claimed in the same step.
   * Null when the pool is full by then, or another process's admission did not finish in time.
   */
  private tryGrant(op: OperationRequest): OperationLease | null {
    const startedAt = op.startedAt ?? new Date(this.now()).toISOString();
    const opCap = this.capOfOp(op);
    if (!this.guarded(op.plane)) return this.grant({ ...op, startedAt }, opCap);
    return this.withAdmission(op.org, op.plane, () => {
      this.reclaimStale(op.org, op.plane);
      const { holders, cap } = this.occupancy(op.org, op.plane, opCap);
      if (holders.length >= cap) return null;
      const claim = this.claimSlot(op, startedAt, opCap, cap);
      return claim ? this.grant({ ...op, startedAt }, opCap, claim) : null;
    });
  }

  private grant(op: OperationRequest, cap: number, claim?: { file: string; gen: string }): OperationLease {
    const id = this.nextId++;
    this.active.set(id, {
      id,
      org: op.org,
      plane: op.plane,
      type: op.type,
      ...(op.detail !== undefined ? { detail: op.detail } : {}),
      startedAt: op.startedAt ?? new Date(this.now()).toISOString(),
      acquiredAtMs: this.now(),
      key: this.keyOf(op.org, op.plane),
      cap,
      ...(claim !== undefined ? { slotFile: claim.file, slotGen: claim.gen } : {}),
    });
    let released = false;
    return {
      id,
      // Idempotent — runWithCleanup may release in finally after an explicit release. Frees only THIS
      // id: a handle whose lease was already force-released as stale finds nothing under its id and
      // cannot touch the slot's new holder, who holds a different one.
      release: () => {
        if (released) return;
        released = true;
        // Only if this id still holds it: a lease force-released as stale lost its slot already.
        if (this.active.delete(id)) this.releaseSlotFile(claim?.file, claim?.gen);
        this.pump();
      },
    };
  }

  /** Start every waiter whose pool now has room, in arrival order — then tell the rest where they stand. */
  private pump(): void {
    const moved = new Set<string>();
    for (let i = 0; i < this.waiting.length; ) {
      const w = this.waiting[i]!;
      const key = `${w.op.org}\u0000${w.op.plane}`;
      // `occupancy` rather than `canAcquire`: the waiter IS the queue it would otherwise be told to wait for. A
      // waiter behind an earlier one on the same (org, plane) waits its turn, so the line keeps its order.
      const first = this.queueFor(w.op.org, w.op.plane)[0] === w;
      const { holders, cap } = this.occupancy(w.op.org, w.op.plane, this.capOfOp(w.op));
      if (first && holders.length < cap) {
        const lease = this.tryGrant(w.op);
        if (lease) {
          this.waiting.splice(i, 1);
          w.detach?.();
          moved.add(key);
          w.resolve(lease);
          continue;
        }
      }
      i++;
    }
    this.schedulePoll();
    for (const key of moved) {
      const [org, plane] = key.split("\u0000") as [string, Plane];
      this.notifyPositions(org, plane);
    }
  }

  private notifyPositions(org: string, plane: Plane): void {
    this.queueFor(org, plane).forEach((w, i) => w.onQueued?.(i + 1, w.ticket));
  }

  /**
   * A lease whose holder lost its `finally` would hold its slot forever and the queue behind it with
   * it. Force-released past the bound, out loud — the line names what was dropped and for how long it
   * was held, never anything the operation touched.
   */
  private dropStale(): void {
    let dropped = false;
    for (const [id, op] of this.active) {
      const heldMs = this.now() - op.acquiredAtMs;
      if (heldMs > this.staleMs) {
        this.warn(
          `[locks] force-releasing stale lease "${op.type}" (${op.plane} plane on "${op.org}") ` +
            `held for ${Math.round(heldMs / 60000)} min — its holder never released it`,
        );
        this.active.delete(id);
        this.releaseSlotFile(op.slotFile, op.slotGen);
        dropped = true;
      }
    }
    if (dropped) this.pump();
  }
}

/** A synchronous pause for the sync door's short admission wait — no event loop to yield to there. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function abortReason(signal: AbortSignal): string | undefined {
  const r: unknown = signal.reason;
  if (typeof r === "string") return r;
  if (r instanceof Error) return r.message;
  return undefined;
}

/**
 * The one way a composition root shares the ui plane with other processes: one slot per org INSTANCE (the
 * host of its instance URL), in a per-user directory every checkout on this machine reads. `instanceOf`
 * maps the org key a lock is taken for to that org's instance URL; an unknown org keys by its own name.
 */
export function crossProcessSlots(instanceOf: (org: string) => string | undefined): CrossProcessSlots {
  // The FIRST answer per org sticks: a claim and its release must name the same file even if the caller's
  // view of the org changes in between (the app server can switch its active sandbox mid-run).
  const keys = new Map<string, string>();
  return {
    dirFor: () => join(tmpdir(), "rlm-qa-slots"),
    keyFor: (org) => {
      let key = keys.get(org);
      if (key === undefined) {
        const url = instanceOf(org);
        try {
          key = url ? new URL(url).host : org;
        } catch {
          key = org;
        }
        keys.set(org, key);
      }
      return key;
    },
  };
}
