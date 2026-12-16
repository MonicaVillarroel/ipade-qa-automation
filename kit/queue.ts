// One queue for everything that waits for an org (docs/REDESIGN.md §11.3, step B1.5, 2026-12-04): a file per waiting
// run, `state/queue/<org>/<id>.json`, which survives a closed page and a restart and is seen by every process.
//
// This file holds the decision and the entry files, as functions. Since B2.2 (2026-12-04) they are in admission:
// `takeSlot` (kit/slots.ts) consults `admissible` under the org's slot lock, after its own-proof branch, and the
// owner's turn, claim and child record (`queueTurn`, `queueChild`), the launch handshake (`QA_KIT_QUEUE_TICKET`),
// `--wait` and `test:queue` (kit/cli.ts) go through kit/slots.ts, which holds that lock. Every function here that
// changes the files expects its caller to hold it.
//
// The rules (§11.3), each with its test in kit/queue.test.ts:
//   - first in, first out among the live entries; only the head is admitted, and only by its ticket;
//   - an entry that needs the org to itself (`alone`) at the head waits until the org is empty, and nothing queued
//     behind it starts meanwhile; a walk (explore) never queues and is never refused by the queue;
//   - a replay of a live proof is admitted before the queue is consulted (the existing branch of `takeSlot`);
//   - a plain taker (no ticket) is admitted by the slot rules of before (`PLAIN_TAKER` "admit", the default), or refused
//     while live entries wait ("refuse"; §11.7 item 2, the owner's decision);
//   - one slot is kept for a walk while entries wait, on an org whose cap is at least two (`WALK_RESERVE`, §11.7
//     item 1); never held against an `alone` entry, which needs the org empty anyway;
//   - owners are a pid and the process's start time, so a reused pid is not taken for the owner; a command-line
//     entry whose owner is gone is removed; a page entry whose checkout has no live dashboard is kept and skipped,
//     and dropped after a day;
//   - queued → claimed (an attempt token, then the child's pid) → admitted (the child's slot carries the ticket and
//     the entry is removed); a refused child returns its entry to `queued` at its place; a claim whose owner or child
//     is gone, or whose child was never recorded within `CLAIM_GRACE_MS`, is cleared unless a slot holds its ticket;
//   - an entry whose ticket a live slot carries is admitted, counted once (as the slot), and removed.

import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGAGEMENT_ROOT } from "./manifest";

/**
 * A slot holder as the queue reads it: the fields of kit/slots.ts `SlotHolder` it needs, declared here so that the two
 * files do not import each other (kit/slots.ts calls this file under its lock).
 */
export interface SlotHolderLike {
  pid: number;
  test: string;
  kind: "run" | "explore" | "proof";
  since?: string;
  alone?: boolean;
  uncounted?: boolean;
  ticket?: string;
}
type SlotHolder = SlotHolderLike;

/** Slots kept free for a walk while entries wait (§11.7 item 1: one). */
export const WALK_RESERVE = 1;
/** The reserve holds only on an org whose cap is at least this: at cap 1 a reserve would start nothing. */
export const WALK_RESERVE_MIN_CAP = 2;
/**
 * A run started with no ticket (it did not join the queue) while entries wait (§11.7 item 2): `admit` takes it by the
 * slot rules of before, the queue not consulted at all; `refuse` refuses it with the hint to join. *Default `admit`*
 * (independent review, 2026-12-04): the owner's first condition is that a run that did not opt in is admitted as
 * before, and it wins until he decides otherwise. First in, first out is then promised only among runs that wait.
 */
export type PlainTaker = "admit" | "refuse";
export const PLAIN_TAKER: PlainTaker = "admit";
/** A claim whose child was not recorded within this is cleared (the owner died between the claim and the spawn). */
export const CLAIM_GRACE_MS = 30_000;
/** A page entry with no live dashboard of its checkout is dropped after this. */
export const PAGE_ENTRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A process as the queue names it: its pid and its start time, so that a reused pid is not taken for it. */
export interface ProcessId {
  pid: number;
  start: string;
}
export interface QueueOwner extends ProcessId {
  by: "page" | "cli";
  /** A dashboard's checkout path and start nonce (one dashboard per checkout holds `state/dashboard.lock`). */
  checkout?: string;
  nonce?: string;
}
export interface QueueClaim {
  attempt: string;
  owner: ProcessId;
  at: string;
  /** The child started for it, recorded right after the spawn. */
  child?: ProcessId;
}
export type QueueKind = "run" | "proof" | "confirm" | "engine";
export interface QueueEntry {
  id: string;
  test: string;
  kind: QueueKind;
  /** The command the owner runs for it (argv). */
  command: string[];
  /** The inputs file under `state/inputs/`, when the run has values of its own. */
  inputs?: string;
  alone: boolean;
  /** What the run takes of the org (§11.3a): `browser`, the one value today; absent means the same. */
  resource?: "browser";
  by: "page" | "cli";
  owner: QueueOwner;
  state: "queued" | "claimed";
  claim?: QueueClaim;
  enqueuedAt: string;
}
/** A slot holder as the queue reads it: its slot file may carry the ticket it was admitted by. */
export type QueueHolder = SlotHolder & { ticket?: string };

/** What the queue asks of the machine: the time, whether a process (pid and start) lives, whether a checkout's dashboard does. */
export interface World {
  now: Date;
  alive(p: ProcessId): boolean;
  dashboardLive(checkout: string): boolean;
}

export const ticketOf = (e: Pick<QueueEntry, "id">, attempt: string): string => `${e.id}:${attempt}`;
export function parseTicket(t: string | undefined): { entry: string; attempt: string } | null {
  const i = t?.lastIndexOf(":") ?? -1;
  return t && i > 0 && i < t.length - 1 ? { entry: t.slice(0, i), attempt: t.slice(i + 1) } : null;
}
const nonce = (): string => randomBytes(6).toString("hex");
const sameProcess = (a: ProcessId | undefined, b: ProcessId | undefined): boolean => !!a && !!b && a.pid === b.pid && a.start === b.start;

// ── the state of one entry ──

export function newEntry(o: Omit<QueueEntry, "id" | "state" | "enqueuedAt" | "claim">, now: Date, n: string = nonce()): QueueEntry {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(".", "");
  return { ...o, id: `${stamp}-${n}`, state: "queued", enqueuedAt: now.toISOString() };
}

/** queued → claimed by its owner, with a fresh attempt token. */
export function claimEntry(e: QueueEntry, owner: ProcessId, now: Date, attempt: string = nonce()): QueueEntry {
  if (e.state !== "queued") throw new Error(`entry ${e.id} is ${e.state}, not queued: it cannot be claimed`);
  return { ...e, state: "claimed", claim: { attempt, owner: { pid: owner.pid, start: owner.start }, at: now.toISOString() } };
}

/** The child started for the claim, recorded by the owner after the spawn. Refused when the attempt no longer holds. */
export function recordChild(e: QueueEntry, attempt: string, child: ProcessId): QueueEntry {
  if (e.state !== "claimed" || e.claim?.attempt !== attempt) throw new Error(`entry ${e.id}: the claim ${attempt} no longer holds`);
  return { ...e, claim: { ...e.claim, child: { pid: child.pid, start: child.start } } };
}

/** A refused child returns its entry: queued again, at its place (its `enqueuedAt` is kept). Only with its own attempt. */
export function returnEntry(e: QueueEntry, attempt: string): QueueEntry {
  if (e.state !== "claimed" || e.claim?.attempt !== attempt) return e;
  const { claim: _claim, ...rest } = e;
  return { ...rest, state: "queued" };
}

/** A dashboard of the entry's checkout adopts a page entry whose dashboard is gone: it becomes the owner. */
export function adoptEntry(e: QueueEntry, dashboard: QueueOwner): QueueEntry {
  if (e.by !== "page" || dashboard.by !== "page" || e.owner.checkout !== dashboard.checkout) throw new Error(`entry ${e.id} is not a page entry of checkout ${dashboard.checkout}`);
  return { ...e, owner: dashboard };
}

/**
 * Cancelling: the entry is removed first (so the claim's attempt no longer matches anything and the child cannot be
 * admitted), then the child, if one was started, is signalled.
 */
export function cancelEntry(e: QueueEntry): { remove: string; signal: ProcessId | null } {
  return { remove: e.id, signal: e.state === "claimed" && e.claim?.child ? e.claim.child : null };
}

// ── reading the queue ──

export interface Reconciled {
  /** Live entries, oldest first: these are "ahead" of anyone, the head first. Claims already cleared where due. */
  live: QueueEntry[];
  /** Page entries whose checkout has no live dashboard: kept, not the head, not counted. */
  skipped: QueueEntry[];
  /** Entries to remove, with why: admitted (a slot carries the ticket), a command-line owner gone, a page entry over a day old. */
  remove: { id: string; why: string }[];
  /** Entries whose claim was cleared: to be written back. */
  update: QueueEntry[];
}

const order = (a: QueueEntry, b: QueueEntry): number => a.enqueuedAt.localeCompare(b.enqueuedAt) || a.id.localeCompare(b.id);

/** What a reader makes of the queue and the slot holders, by the rules for gone owners and claims. Pure. */
export function reconcile(queue: readonly QueueEntry[], holders: readonly QueueHolder[], w: World): Reconciled {
  const out: Reconciled = { live: [], skipped: [], remove: [], update: [] };
  const tickets = new Set(holders.map((h) => h.ticket).filter((t): t is string => !!t));
  for (const e0 of [...queue].sort(order)) {
    let e = e0;
    if (e.state === "claimed" && e.claim && tickets.has(ticketOf(e, e.claim.attempt))) {
      out.remove.push({ id: e.id, why: "admitted: a slot carries its ticket" });
      continue;
    }
    if (e.by === "cli" && !w.alive(e.owner)) {
      out.remove.push({ id: e.id, why: `its owner (pid ${e.owner.pid}) is gone; nobody else would start it` });
      continue;
    }
    if (e.state === "claimed" && e.claim) {
      const c = e.claim;
      const why = !w.alive(c.owner)
        ? `the owner of the claim (pid ${c.owner.pid}) is gone`
        : c.child
          ? !w.alive(c.child)
            ? `its child (pid ${c.child.pid}) is gone without a slot`
            : null
          : w.now.getTime() - Date.parse(c.at) > CLAIM_GRACE_MS
            ? `no child was recorded within ${CLAIM_GRACE_MS / 1000} s of the claim`
            : null;
      if (why) {
        e = returnEntry(e, c.attempt);
        out.update.push(e);
      }
    }
    if (e.by === "page" && !(e.owner.checkout && w.dashboardLive(e.owner.checkout))) {
      if (w.now.getTime() - Date.parse(e.enqueuedAt) > PAGE_ENTRY_MAX_AGE_MS) out.remove.push({ id: e.id, why: "a page entry whose dashboard has been gone for over a day: dropped" });
      else out.skipped.push(e);
      continue;
    }
    out.live.push(e);
  }
  return out;
}

// ── the decision ──

export interface AdmissionRequest {
  test: string;
  kind: SlotHolder["kind"] | "confirm" | "engine";
  alone?: boolean;
  /** `QA_KIT_QUEUE_TICKET`: the entry it may consume. */
  ticket?: string;
  /** `QA_KIT_SLOT_HELD=1`: a replay started by its proof. */
  replay?: boolean;
}

export type Decision =
  | { admit: true; counted: boolean; consumes?: string; why: string }
  | { admit: false; reason: "alone" | "proof-alone" | "same-test" | "cap" | "queued" | "ticket"; why: string; position?: number };

const say = (h: QueueHolder): string => `${h.test} (${h.kind}, pid ${h.pid})`;

/**
 * Whether a request may take a slot now, by the slot rules of today and the queue's. `holders`: the others at work
 * (not the asking process). A replay of a live own proof is decided before the queue; a walk never consults it.
 */
export function admissible(holders: readonly QueueHolder[], queue: readonly QueueEntry[], cap: number, walkReserve: number, req: AdmissionRequest, w: World, plain: PlainTaker = PLAIN_TAKER): Decision {
  const ownProof = (h: QueueHolder): boolean => h.kind === "proof" && h.test === req.test && !h.uncounted;
  if (req.replay && holders.some(ownProof)) {
    const others = holders.filter((h) => !ownProof(h));
    if (req.alone && others.length) return { admit: false, reason: "alone", why: `a replay that signs in as a QA user needs the org to itself to start; ${others.length} at work: ${others.map(say).join("; ")}` };
    return { admit: true, counted: false, why: "a replay of a live proof: listed beside it, outside the count, before the queue" };
  }
  const counted = holders.filter((h) => !h.uncounted);
  const lone = holders.find((h) => h.alone);
  if (lone) return { admit: false, reason: "proof-alone", why: `${say(lone)} has the org to itself` };
  if (req.alone && holders.length) return { admit: false, reason: "alone", why: `this needs the org to itself and ${holders.length} session(s) are at work: ${holders.map(say).join("; ")}` };
  const same = counted.find((h) => h.test === req.test);
  if (same) return { admit: false, reason: "same-test", why: `test ${req.test} is already being worked on: ${say(same)}` };
  const full = (limit: number): Decision | null =>
    counted.length >= limit ? { admit: false, reason: "cap", why: `${counted.length} session(s) at work, ${limit === cap ? `the cap is ${cap}` : `the cap is ${cap} with ${cap - limit} kept for a walk while runs wait`}` } : null;

  if (req.kind === "explore") return full(cap) ?? { admit: true, counted: true, why: "a walk: never queued, refused only by cap, same test or someone alone" };
  // A run that did not join the queue, under "admit": the slot rules of before, the queue and its reserve not consulted.
  if (!req.ticket && plain === "admit") return full(cap) ?? { admit: true, counted: true, why: queue.length ? "a run that did not join the queue: the slot rules of before" : "the queue is empty: as today" };

  const q = reconcile(queue, holders, w);
  const t = parseTicket(req.ticket);
  if (t) {
    const at = q.live.findIndex((e) => e.id === t.entry);
    const e = q.live[at];
    if (!e || e.state !== "claimed" || e.claim?.attempt !== t.attempt) return { admit: false, reason: "ticket", why: `the ticket ${req.ticket} no longer holds (cancelled, cleared or claimed again)` };
    if (at > 0) return { admit: false, reason: "queued", position: at + 1, why: `${at} entr${at === 1 ? "y is" : "ies are"} ahead of it` };
    const reserve = !e.alone && cap >= WALK_RESERVE_MIN_CAP ? walkReserve : 0;
    return full(cap - reserve) ?? { admit: true, counted: true, consumes: e.id, why: "the head of the queue, by its ticket" };
  }
  if (q.live.length && plain === "refuse") return { admit: false, reason: "queued", position: q.live.length + 1, why: `${q.live.length} run(s) are waiting on this org; join with --wait` };
  const reserve = q.live.length && cap >= WALK_RESERVE_MIN_CAP ? walkReserve : 0;
  return full(cap - reserve) ?? { admit: true, counted: true, why: q.live.length ? "a free slot beside the queue" : "the queue is empty: as today" };
}

/**
 * The entry an owner should claim and start now: the head of the live queue, when it is the owner's and would be
 * admitted. Null otherwise (not its turn, the org is full, or someone has it to themselves).
 */
export function dispatchable(holders: readonly QueueHolder[], queue: readonly QueueEntry[], cap: number, walkReserve: number, owner: ProcessId, w: World): QueueEntry | null {
  const head = reconcile(queue, holders, w).live[0];
  if (!head || head.state !== "queued" || !sameProcess(head.owner, owner)) return null;
  const probe = claimEntry(head, owner, w.now, "probe");
  const d = admissible(holders, queue.map((e) => (e.id === head.id ? probe : e)), cap, walkReserve, { test: head.test, kind: head.kind, alone: head.alone, ticket: ticketOf(head, "probe") }, w);
  return d.admit ? head : null;
}

// ── the entry files ──

/** The queue folder of an org: the main checkout's state, as the slots'. `QA_KIT_QUEUE_DIR` replaces it (unit tests). */
export const queueDir = (org: string): string => join(process.env["QA_KIT_QUEUE_DIR"] || join(ENGAGEMENT_ROOT, "state", "queue"), org);
const ENTRY = /^[\w.-]+\.json$/;

/** Write an entry so a reader sees all of it or none: a temporary name in the same folder, then a rename. */
export function writeEntry(dir: string, e: QueueEntry): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${process.pid}.${nonce()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(e, null, 2));
    renameSync(tmp, join(dir, `${e.id}.json`));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The entries of a folder, oldest first; a file that does not parse is listed apart, never removed for it. */
export function readQueue(dir: string): { entries: QueueEntry[]; unreadable: string[] } {
  const out: QueueEntry[] = [];
  const unreadable: string[] = [];
  if (!existsSync(dir)) return { entries: out, unreadable };
  for (const f of readdirSync(dir)) {
    if (!ENTRY.test(f) || f.startsWith(".")) continue;
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as QueueEntry);
    } catch {
      unreadable.push(f);
    }
  }
  return { entries: out.sort(order), unreadable };
}

export function removeEntry(dir: string, id: string): void {
  rmSync(join(dir, `${id}.json`), { force: true });
}

/** Apply what `reconcile` found: remove what is to go, write back cleared claims. Under the org's slot lock. */
export function applyReconciled(dir: string, r: Pick<Reconciled, "remove" | "update">): void {
  for (const x of r.remove) removeEntry(dir, x.id);
  for (const e of r.update) writeEntry(dir, e);
}

// ── the machine ──

/** A process's start time as the system reports it (`ps -o lstart=`), or null when there is no such process. */
export function processStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const s = r.status === 0 ? r.stdout.trim() : "";
  return s || null;
}

/** This process as the queue names it. */
export const selfProcess = (): ProcessId => ({ pid: process.pid, start: processStart(process.pid) ?? "" });

/** The machine's world: the clock, processes by pid and start time, and a dashboard check given by the caller (B3). */
export function systemWorld(dashboardLive: (checkout: string) => boolean = () => false): World {
  return { now: new Date(), alive: (p) => processStart(p.pid) === p.start, dashboardLive };
}
