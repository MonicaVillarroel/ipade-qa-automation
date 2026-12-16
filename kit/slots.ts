// How many things may work against one org at once, kept by the tool and not by anyone's memory.
//
// A slot is a small file named after the process that holds it: `state/slots/<org>/<pid>.json`. A run and a
// live explore session each take one when they start and give it back when they end; a holder whose process
// is gone is cleared by whoever looks next. The rules:
//
//   - no more than the org's cap at once (`caps.sessions` in the org's JSON; measured, not guessed);
//   - one holder per test id: two sessions on one test would edit the same folder and prove each other's work;
//   - a proof works alone: it starts only on an org with nobody at work, and nothing starts while it runs;
//   - a run that signs in as a QA user (Login As) takes a slot like any other since 2026-12-12 (`switchTurn` at the
//     end of this file says what was measured). Until then it started alone: a switch made from the operator's
//     shared session makes the org answer 401 to his other open sessions (2026-12-03), and the switch now starts
//     from a session of its own (base/rlm-ui-test/src/session/login-as.ts, `takeOwnSession`). `alone` stays as a
//     mechanism for whoever asks for it; nothing in the kit does.
//
// How a slot is taken (2026-12-03, after a review found two holders admitted at a cap of one):
//
//   1. the taker holds the org's lock, `<org>/.lock`, a file born complete by a hard link of a file already
//      written ("<pid> <nonce>"), so two takers cannot both create it, and nobody ever sees it empty;
//   2. under the lock it lists the holders, decides, and publishes its own file; then it lets the lock go. The
//      lock is held for the milliseconds of that list, never while the test runs;
//   3. a lock whose owner process is dead is removed by one breaker at a time, see `breakStale`; a live owner's
//      lock is never touched by anyone else, however old it is;
//   4. every holder file is written under a temporary name in the same folder and renamed into place, so a
//      reader sees a whole file or none; a reader removes only files whose process, named by the file NAME, is
//      dead, never a file merely because it does not parse.
//
// The state folder is the main checkout's, also when the code runs from a git worktree, so every chat sees
// the same slots. `QA_KIT_SLOTS_DIR` replaces it (the unit tests use a folder of their own under the system's
// temporary folder, so they never write beside the slots of real runs).
//
// Since 2026-12-04 (docs/REDESIGN.md §11.3, step B2.2):
//
//   - a process may hold several slots, `<pid>.<tag>.json` beside `<pid>.json`, each counted and each judged alive by
//     the pid that owns it (the dashboard's runs of the old routes, one slot each). A taker sets aside only its own
//     file: the other slots of its own process count against the cap, and an `alone` one keeps them out, as any other;
//   - the queue (kit/queue.ts, `state/queue/<org>/`) is consulted under the same lock, after the branch that admits a
//     replay of a live proof, and only for a taker that carries a ticket (it joined with `--wait`): a run that did not
//     join is admitted by every rule and message of before (`PLAIN_TAKER` "admit", the default until the owner decides;
//     under "refuse" it is refused while entries wait). A walk (`explore`) never consults it;
//   - a slot and a queue entry say what they take of the org: `resource`, one value today (`browser`, §11.3a), so that
//     `api` and `none` can be added later with no change of the file format. Admission is not per resource yet.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGAGEMENT_PATH, ENGAGEMENT_ROOT } from "./manifest";
import {
  admissible,
  applyReconciled,
  claimEntry,
  dispatchable,
  parseTicket,
  queueDir,
  readQueue,
  reconcile,
  recordChild,
  removeEntry,
  returnEntry,
  systemWorld,
  WALK_RESERVE,
  writeEntry,
  cancelEntry,
  PLAIN_TAKER,
  type PlainTaker,
  type ProcessId,
  type QueueEntry,
  type World,
} from "./queue";

/** What a slot takes of the org (§11.3a): one value today. `api` and `none` come with admission per resource. */
export type SlotResource = "browser";
export const SLOT_RESOURCE: SlotResource = "browser";

export interface SlotHolder {
  pid: number;
  test: string;
  kind: "run" | "explore" | "proof";
  since: string;
  /** This holder works alone: nothing else starts on the org while it holds its slot (a proof, a Login As switch). */
  alone?: boolean;
  /**
   * Present on the org but outside the count: a replay inside a proof. Shown, never refused. Judged again at every
   * read: once no live proof of the same test is listed, the holder is listed (and counted) as an ordinary one.
   */
  uncounted?: boolean;
  /** A slot of a process that may hold several (`<pid>.<tag>.json`): read from the file's name. */
  tag?: string;
  /** The queue ticket it was admitted by (`<entry>:<attempt>`): the entry is then gone from the queue. */
  ticket?: string;
  /** What it takes of the org; absent in a file written before 2026-12-04, which means `browser`. */
  resource?: SlotResource;
  /** The acquisition this file belongs to: its handle releases or shares it only while the file holds this. */
  token?: string;
}

const dirOf = (org: string): string => join(process.env["QA_KIT_SLOTS_DIR"] || join(ENGAGEMENT_ROOT, "state", "slots"), org);

const alive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;
const nonce = (): string => randomBytes(6).toString("hex");
/** A blocking pause: `takeSlot` is synchronous for its callers, and the lock is held for milliseconds only. */
const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A holder's published file: `<pid>.json`, or `<pid>.<tag>.json` for one of several slots of a process. */
const HOLDER = /^(\d+)(?:\.([A-Za-z0-9_-]+))?\.json$/;
/** What a tag may be: it is part of a file name. */
const TAG = /^[A-Za-z0-9_-]{1,64}$/;
/** Work files of one process: a holder or lock being written (`.tmp`); `.grave` was a lock taken over by older code. */
const WORK = /^\.(\d+)\.[0-9a-f]+\.(tmp|grave)$/;
const LOCK = ".lock";
/** A breaker's claim on one exact content of `.lock` (or of another claim): `<target>~<hash of that content>`. */
const CLAIM = /^(\.lock(?:~[0-9a-f]{16})*)~([0-9a-f]{16})$/;
/** How long a taker waits for the lock before it gives up. A live owner holds it for a few milliseconds. */
const LOCK_WAIT_MS = 5_000;
/** Claims on claims: each level needs a breaker that died inside its microseconds. Past this, wait like for a live owner. */
const CLAIM_DEPTH = 8;

const tmpName = (dir: string, pid = process.pid): string => join(dir, `.${pid}.${nonce()}.tmp`);
const claimOf = (target: string, content: string): string => `${target}~${createHash("sha256").update(content).digest("hex").slice(0, 16)}`;

/**
 * What the lock needs from the process it runs in. A test replaces it to play several takers in one process and to
 * stop each of them at every step (`step`), so that every interleaving can be driven in order, not by timing luck.
 */
export interface LockSelf {
  pid: number;
  alive(pid: number): boolean;
  pause(ms: number): void;
  step?(point: string): void;
}
const SELF: LockSelf = { pid: process.pid, alive, pause };

/** Write a file so that a reader sees all of it or none: a temporary name in the same folder, then a rename. */
function publish(file: string, dir: string, body: string): void {
  const tmp = tmpName(dir);
  try {
    writeFileSync(tmp, body);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

interface Seen {
  content: string;
  pid: number;
}

function readToken(file: string): Seen | null {
  try {
    const content = readFileSync(file, "utf8");
    return { content, pid: Number(content.split(" ")[0]) };
  } catch (e) {
    if (code(e) === "ENOENT") return null; // let go between the failed link and this read: try again
    throw e;
  }
}

/**
 * The owner of a lock or a claim is gone: its process is dead, or its pid is this process's with another token (this
 * process holds one lock or claim at a time and removes it before it returns, so that token is a dead process's whose
 * pid came back to this one). Never by age: a suspended or slow process is not a dead one (2026-12-03).
 */
const stale = (seen: Seen, self: LockSelf, token: string): boolean => !self.alive(seen.pid) || (seen.pid === self.pid && seen.content !== token);

/**
 * Remove `name` (the lock, or a dead breaker's claim) if it still holds `seen`, which was judged stale (2026-12-03,
 * after a review drove two owners into the lock: the older code moved the lock aside to look at it, and could move a
 * live taker's new lock, which a third taker then doubled).
 *
 * The file system has no "remove only if it still holds X", so the right to remove X is claimed first: a claim file
 * named after the exact content X, created by a hard link (exclusive, born complete, holding the breaker's token).
 * Invariant: a file holding X is removed only by its owner, or by the one live holder of the claim on X after it has
 * re-read X there. While a claim on X stands, no other breaker can hold one; X is unique (a random nonce) and never
 * comes back once removed, so a claim on X that comes later re-reads something else and removes nothing. A live
 * owner's lock is therefore never removed nor moved by anyone else. A breaker that dies holding its claim leaves a
 * claim of a dead owner, which the next breaker removes by the same rule one level up (a claim on the claim).
 *
 * Returns true when the state moved on (removed, or found already changed): look again at once. False: another
 * live breaker holds the claim, or the claims are too deep; wait as for a live owner.
 */
function breakStale(dir: string, name: string, seen: Seen, self: LockSelf, token: string, tmp: string, depth = 0): boolean {
  if (depth >= CLAIM_DEPTH) return false;
  const claim = claimOf(name, seen.content);
  self.step?.("claim");
  try {
    linkSync(tmp, join(dir, claim));
  } catch (e) {
    if (code(e) !== "EEXIST") throw e;
    self.step?.("claimed by another");
    const other = readToken(join(dir, claim));
    if (!other) return true; // that breaker has finished: look again
    return stale(other, self, token) ? breakStale(dir, claim, other, self, token, tmp, depth + 1) : false;
  }
  try {
    self.step?.("claimed");
    if (readToken(join(dir, name))?.content !== seen.content) return true; // gone or another content: not ours to remove
    self.step?.("remove");
    rmSync(join(dir, name), { force: true });
    return true;
  } finally {
    self.step?.("unclaim");
    rmSync(join(dir, claim), { force: true });
  }
}

/** Take the org's lock and return its token; the caller must `release` it. Not re-entrant. */
function acquire(org: string, dir: string, self: LockSelf = SELF): string {
  const lock = join(dir, LOCK);
  const token = `${self.pid} ${nonce()}`;
  const tmp = tmpName(dir, self.pid);
  writeFileSync(tmp, token);
  try {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      self.step?.("link");
      try {
        linkSync(tmp, lock);
        return token;
      } catch (e) {
        if (code(e) !== "EEXIST") throw e;
      }
      self.step?.("busy");
      const seen = readToken(lock);
      if (!seen) continue;
      self.step?.("seen");
      if (stale(seen, self, token) && breakStale(dir, LOCK, seen, self, token, tmp)) continue;
      if (Date.now() > deadline)
        throw new Error(`the slot lock of org ${org} (${lock}) has been held by pid ${seen.pid} for over ${LOCK_WAIT_MS / 1000} s; a taker holds it for milliseconds. Try again; if it stays, see what pid ${seen.pid} is.`);
      self.pause(1 + Math.floor(Math.random() * 4));
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Let the lock go. Nobody else removes a live owner's lock, so what holds this token is ours; the check is a guard. */
function release(dir: string, token: string): void {
  const lock = join(dir, LOCK);
  if (readToken(lock)?.content === token) rmSync(lock, { force: true });
}

/** The lock's two halves, for the unit tests that drive takers step by step. Not for any other caller. */
export const lockForTests = { acquire, release };

/** Run `fn` while holding the org's lock: one taker at a time lists, decides and publishes. Not re-entrant. */
function withLock<T>(org: string, dir: string, fn: () => T): T {
  const token = acquire(org, dir);
  try {
    return fn();
  } finally {
    release(dir, token);
  }
}

/**
 * The holders in the folder; files of dead processes, their work files, and claims whose target no longer holds the
 * claimed content are removed on the way. A claim's target never holds that content again, so its removal is safe
 * at any moment, under the lock or not. A replay outside the count whose proof is no longer listed is listed as
 * counted: decided here, at every read, without writing its file (2026-12-03: it was judged only when it started).
 */
function list(dir: string): SlotHolder[] {
  if (!existsSync(dir)) return [];
  const out: SlotHolder[] = [];
  for (const f of readdirSync(dir)) {
    const file = join(dir, f);
    const work = WORK.exec(f);
    if (work) {
      if (!alive(Number(work[1]))) rmSync(file, { force: true });
      continue;
    }
    const claim = CLAIM.exec(f);
    if (claim) {
      const target = readToken(join(dir, claim[1]!));
      if (!target || claimOf(claim[1]!, target.content) !== f) rmSync(file, { force: true });
      continue;
    }
    const m = HOLDER.exec(f);
    if (!m) continue;
    const pid = Number(m[1]);
    const tag = m[2];
    if (!alive(pid)) {
      rmSync(file, { force: true });
      continue;
    }
    let body: string;
    try {
      body = readFileSync(file, "utf8");
    } catch (e) {
      if (code(e) === "ENOENT") continue; // released meanwhile
      throw e;
    }
    try {
      // The pid and the tag are the file's name, whatever the body says.
      const { tag: _tag, ...h } = JSON.parse(body) as SlotHolder;
      out.push({ ...h, pid, ...(tag ? { tag } : {}) });
    } catch {
      // A live process's file that does not parse (written by an older version of this code, which wrote in
      // place): it is somebody at work, so it is counted and left alone.
      let since = new Date().toISOString();
      try {
        since = statSync(file).mtime.toISOString();
      } catch {
        /* gone meanwhile: the time of now will do */
      }
      out.push({ pid, test: "(unreadable slot file)", kind: "run", since, ...(tag ? { tag } : {}) });
    }
  }
  const proving = new Set(out.filter((h) => h.kind === "proof" && !h.uncounted).map((h) => h.test));
  for (const h of out) if (h.uncounted && !proving.has(h.test)) delete h.uncounted;
  return out.sort((a, b) => a.since.localeCompare(b.since) || a.pid - b.pid || (a.tag ?? "").localeCompare(b.tag ?? ""));
}

/** The cap for an org: `caps.sessions`, else 1 — parallel work is allowed only where it was measured. */
export function slotCap(org: string): number {
  try {
    const caps = (JSON.parse(readFileSync(join(ENGAGEMENT_ROOT, "org", `${org}.json`), "utf8")) as { caps?: { sessions?: number } }).caps;
    return Number.isInteger(caps?.sessions) && caps!.sessions! > 0 ? caps!.sessions! : 1;
  } catch {
    return 1;
  }
}

/** Who holds a slot on the org now. Files of dead processes are removed on the way. */
export function slotHolders(org: string): SlotHolder[] {
  return list(dirOf(org));
}

const say = (h: SlotHolder): string => `${h.test} (${h.kind}, since ${h.since.slice(11, 16)} UTC, pid ${h.pid})`;

/**
 * Take a slot for this process, or throw with who holds them. `QA_KIT_SLOT_HELD=1` in the environment means the
 * parent process already holds the slot for this work (a replay started by `test:prove`), and nothing is counted:
 * the replay is listed beside its proof, outside the count. The variable is trusted only while a live proof of the
 * same test holds a slot on the org (2026-12-03): a replay whose proof has died takes an ordinary counted slot, and
 * a replay whose proof dies later is counted by every admission and listing after that (see `list`).
 */
export function takeSlot(org: string, o: { test: string; kind: SlotHolder["kind"]; alone?: boolean; tag?: string; ticket?: string }): { release(): void; share(): void } {
  if (o.tag !== undefined && !TAG.test(o.tag)) throw new Error(`slot tag ${JSON.stringify(o.tag)}: letters, digits, "_" and "-" only, at most 64`);
  const dir = dirOf(org);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, o.tag ? `${process.pid}.${o.tag}.json` : `${process.pid}.json`);
  // The ticket a queue's owner gave this process (`QA_KIT_QUEUE_TICKET`), or the one the caller holds itself (a prover).
  // A walk carries none: it is never queued.
  const ticket = o.kind === "explore" ? undefined : o.ticket || process.env["QA_KIT_QUEUE_TICKET"] || undefined;
  const token = nonce();
  const mine = withLock(org, dir, (): SlotHolder => {
    const all = list(dir);
    // A tag is one slot: a second take of a live one would overwrite it, admitted past its own `alone` (review, 2026-12-04).
    if (o.tag && all.some((h) => h.pid === process.pid && h.tag === o.tag)) throw new Error(`slot tag ${o.tag} of this process is already held on org ${org}: release it first`);
    // Only this very slot is set aside: another slot of this process (`<pid>.<tag>.json`) is someone at work (2026-12-04).
    const present = all.filter((h) => !(h.pid === process.pid && (h.tag ?? "") === (o.tag ?? "")));
    const ownProof = (h: SlotHolder): boolean => h.kind === "proof" && h.test === o.test && !h.uncounted;
    const held = process.env["QA_KIT_SLOT_HELD"] === "1";
    const holder = (extra: Partial<SlotHolder> = {}): SlotHolder => ({ pid: process.pid, test: o.test, kind: o.kind, since: new Date().toISOString(), ...extra, ...(o.alone ? { alone: true } : {}), resource: SLOT_RESOURCE, token });
    if (held && present.some(ownProof)) {
      // Being outside the count does not make a Login As harmless: a replay of a proof that signs in as a QA user
      // still needs the org to itself to start. Its own proof (same test) is the one holder that may be there.
      const others = present.filter((h) => !ownProof(h));
      if (o.alone && others.length)
        throw new Error(`this needs org ${org} to itself to start (it signs in as a QA user with Login As) and ${others.length} session(s) are at work: ${others.map(say).join("; ")}. Start it when they have ended (npm run test:slots).`);
      // Outside the count, but on the list: whoever asks "is anything at work on this org?" must see it.
      const h = holder({ uncounted: true });
      publish(file, dir, JSON.stringify(h));
      return h;
    }
    if (held) process.stderr.write(`QA_KIT_SLOT_HELD=1, but no live proof of ${o.test} holds a slot on org ${org}: this run takes a counted slot of its own.\n`);
    // The queue, after the replay's branch and never for a walk; only when it holds entries or a ticket is carried.
    if (o.kind !== "explore") {
      const queued = queueAdmission(org, present, { test: o.test, kind: o.kind, ...(o.alone ? { alone: true } : {}), ...(ticket ? { ticket } : {}) });
      if (queued) {
        const h = holder(queued.consumes && ticket ? { ticket } : {});
        publish(file, dir, JSON.stringify(h));
        // Published first, carrying the ticket, then the entry goes: a reader between the two sees the ticket in a
        // live slot and removes the entry itself (kit/queue.ts `reconcile`).
        if (queued.consumes) removeEntry(queueDir(org), queued.consumes);
        return h;
      }
    }
    const holders = present.filter((h) => !h.uncounted);
    // Whoever is alone is alone for everyone, counted or not.
    const proving = present.find((h) => h.alone);
    if (proving) throw new Error(`a proof has org ${org} to itself: ${say(proving)}. A proof is two replays, about twice the test's length; nothing else starts until it ends.`);
    // "Alone" means alone on the org, counted or not: a Login As disturbs a measuring run as much as any other.
    if (o.alone && present.length)
      throw new Error(`this needs org ${org} to itself to start (a proof, or a run that signs in as a QA user with Login As) and ${present.length} session(s) are at work: ${present.map(say).join("; ")}. Start it when they have ended (npm run test:slots).`);
    const sameTest = holders.find((h) => h.test === o.test);
    if (sameTest) throw new Error(`test ${o.test} is already being worked on: ${say(sameTest)}. One session per test.`);
    const cap = slotCap(org);
    if (holders.length >= cap)
      throw new Error(`org ${org} already has ${holders.length} session(s) at work and its cap is ${cap} (caps.sessions in ${ENGAGEMENT_PATH}/org/${org}.json): ${holders.map(say).join("; ")}. Wait for one to end, or see them with: npm run test:slots`);
    const h = holder();
    publish(file, dir, JSON.stringify(h));
    return h;
  });
  let released = false;
  /** The file still holds this acquisition: a handle never removes or rewrites a later slot of the same name (review, 2026-12-04). */
  const ours = (): boolean => {
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as { token?: string }).token === token;
    } catch {
      return false;
    }
  };
  const release = (): void => {
    if (released) return;
    released = true;
    process.off("exit", release);
    // The file is named by this process's pid: no other living process writes it; this process may have taken it again.
    if (ours()) rmSync(file, { force: true });
  };
  process.once("exit", release);
  /** Stop being alone, keep the slot: called once a Login As switch is over, so that others may start. */
  const share = (): void => {
    if (released || !mine.alone || !ours()) return;
    delete mine.alone;
    publish(file, dir, JSON.stringify(mine));
  };
  return { release, share };
}

// ── the queue, under the org's slot lock (2026-12-04, docs/REDESIGN.md §11.3, step B2.2) ──
//
// kit/queue.ts decides; the files are changed here, because this file owns the lock. Every function below takes the
// lock for the milliseconds of its read and write, as `takeSlot` does.

/** The machine as the queue sees it. No dashboard adopts page entries yet (B3): such entries are kept and skipped. */
const world = (): World => systemWorld();

/** `PLAIN_TAKER` (kit/queue.ts), the owner's decision; a unit test plays the other value with `plainTakerForTests`. */
let plainTaker: PlainTaker = PLAIN_TAKER;
export const plainTakerForTests = (p: PlainTaker): void => void (plainTaker = p);

/**
 * The queue's part of an admission, called by `takeSlot` under the lock with the others at work. Null: the queue is
 * empty and no ticket is carried, so the slot rules of before decide alone (every message as before). Otherwise the
 * queue's decision: admitted (with the entry it consumes), or a refusal thrown. A refused child gives its entry back
 * (queued again, at its place), so its owner may start it again when its turn comes.
 */
function queueAdmission(org: string, present: readonly SlotHolder[], req: { test: string; kind: SlotHolder["kind"]; alone?: boolean; ticket?: string }): { consumes?: string } | null {
  // A run that did not join the queue, under "admit" (the default): the queue is not even read (§11.7 item 2).
  if (!req.ticket && plainTaker === "admit") return null;
  const qdir = queueDir(org);
  const { entries } = readQueue(qdir);
  if (!entries.length && !req.ticket) return null;
  const w = world();
  applyReconciled(qdir, reconcile(entries, present, w));
  const d = admissible(present, entries, slotCap(org), WALK_RESERVE, { test: req.test, kind: req.kind, ...(req.alone ? { alone: true } : {}), ...(req.ticket ? { ticket: req.ticket } : {}) }, w, plainTaker);
  if (d.admit) return d.consumes ? { consumes: d.consumes } : {};
  const t = parseTicket(req.ticket);
  if (t && d.reason !== "ticket") {
    const e = readQueue(qdir).entries.find((x) => x.id === t.entry);
    if (e) writeEntry(qdir, returnEntry(e, t.attempt));
  }
  const hint = d.reason === "queued" && !req.ticket ? ` (npm run test:queue -- --org ${org})` : d.reason === "cap" || d.reason === "proof-alone" || d.reason === "alone" ? " (npm run test:slots)" : "";
  throw new Error(`org ${org}: ${d.why.replace("this org", org)}${t && d.reason !== "ticket" ? "; its queue entry is back at its place" : ""}${hint}`);
}

/** Put an entry in the org's queue. */
export function queueJoin(org: string, e: QueueEntry): void {
  const dir = dirOf(org);
  mkdirSync(dir, { recursive: true });
  withLock(org, dir, () => writeEntry(queueDir(org), e));
}

/** An entry as it is now; null when it is gone (admitted, removed, or never there). Read without the lock: one file. */
export function queueEntry(org: string, id: string): QueueEntry | null {
  return readQueue(queueDir(org)).entries.find((e) => e.id === id) ?? null;
}

/** What `queueTurn` says: claimed now (start it with its ticket), still waiting (and where), or gone. */
export type Turn = { claimed: QueueEntry } | { waiting: { position: number | null; ahead: number; why: string } } | { gone: true };

/**
 * The owner's question for one of its entries: is it its turn? Under the lock: the queue is reconciled, and when the
 * entry is the head, queued, its owner's, and would be admitted now, it is claimed (`queued` → `claimed`, a fresh
 * attempt token). The owner then starts its work with `ticketOf(entry, attempt)` and records the child (`queueChild`).
 */
export function queueTurn(org: string, owner: ProcessId, id: string): Turn {
  const dir = dirOf(org);
  mkdirSync(dir, { recursive: true });
  return withLock(org, dir, (): Turn => {
    const qdir = queueDir(org);
    const w = world();
    const holders = list(dir);
    const { entries } = readQueue(qdir);
    const r = reconcile(entries, holders, w);
    applyReconciled(qdir, r);
    const mine = r.live.find((e) => e.id === id) ?? r.skipped.find((e) => e.id === id);
    if (!mine) return { gone: true };
    const head = dispatchable(holders, entries, slotCap(org), WALK_RESERVE, owner, w);
    if (head && head.id === id) {
      const claimed = claimEntry(head, owner, w.now);
      writeEntry(qdir, claimed);
      return { claimed };
    }
    const at = r.live.findIndex((e) => e.id === id);
    const why = at > 0 ? `${at} entr${at === 1 ? "y is" : "ies are"} ahead of it` : at === 0 ? (mine.state === "claimed" ? "it is being started" : "it is at the head; the org has no room for it yet") : "its owner's dashboard is gone";
    return { waiting: { position: at >= 0 ? at + 1 : null, ahead: Math.max(0, at), why } };
  });
}

/** The child started for a claim, recorded right after the spawn. Nothing when the entry is gone (already admitted). */
export function queueChild(org: string, id: string, attempt: string, child: ProcessId): void {
  const dir = dirOf(org);
  withLock(org, dir, () => {
    const e = readQueue(queueDir(org)).entries.find((x) => x.id === id);
    if (e && e.state === "claimed" && e.claim?.attempt === attempt) writeEntry(queueDir(org), recordChild(e, attempt, child));
  });
}

/** Remove an entry (its owner leaves, or a person cancels it): first the entry, then the child it names is returned to be signalled. */
export function queueRemove(org: string, id: string): { removed: boolean; signal: ProcessId | null } {
  const dir = dirOf(org);
  mkdirSync(dir, { recursive: true });
  return withLock(org, dir, () => {
    const e = readQueue(queueDir(org)).entries.find((x) => x.id === id);
    if (!e) return { removed: false, signal: null };
    const c = cancelEntry(e);
    removeEntry(queueDir(org), c.remove);
    return { removed: true, signal: c.signal };
  });
}

/** The org's queue as a reader sees it, reconciled: live entries (oldest first), page entries skipped, files that do not parse. */
export function queueList(org: string): { live: QueueEntry[]; skipped: QueueEntry[]; unreadable: string[] } {
  const dir = dirOf(org);
  const qdir = queueDir(org);
  if (!existsSync(qdir)) return { live: [], skipped: [], unreadable: [] };
  mkdirSync(dir, { recursive: true });
  return withLock(org, dir, () => {
    const { entries, unreadable } = readQueue(qdir);
    const r = reconcile(entries, list(dir), world());
    applyReconciled(qdir, r);
    return { live: r.live, skipped: r.skipped, unreadable };
  });
}

// ── one Login As at a time (2026-12-12) ──
//
// Until 2026-12-12 a run as a QA user needed the org EMPTY to start, because every failure of the parallel rounds
// of 2026-12-03 sat on a Login As in the audit trail. Five free sessions then stood idle behind one seller run
// (2026-12-11, about forty minutes). Measured on 2026-12-12 (scripts/measure-login-as-aura.ts; SPEC.md §6 has the
// numbers): the 401 comes only when the switch is made from the operator's SHARED session; made from a session of
// the browser's own it reaches nobody, and that is how every switch is made now (`takeOwnSession`,
// base/rlm-ui-test/src/session/login-as.ts). Checked live: a seller run started beside three runs at work, all
// four passed. So a QA user's run takes a slot like any other. What is still not measured is two switches at the
// same moment: they take turns, for the seconds a switch lasts, and wait for nothing else.

const SWITCH_TURN_STALE_MS = 3 * 60_000;

/**
 * Wait for this process's turn to make a Login As on `org`, and take it. Answers the function that gives the turn
 * back (call it once signed in; a process that dies gives it back by dying). Never refuses: after `waitMs` it goes
 * on without the turn and says so, because a run that waited three minutes for a two-second switch is waiting for
 * a file nobody owns.
 */
export async function switchTurn(org: string, o: { waitMs?: number; say?: (line: string) => void } = {}): Promise<() => void> {
  const dir = dirOf(org);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, ".login-as");
  const token = `${process.pid} ${Date.now()}`;
  const until = Date.now() + (o.waitMs ?? SWITCH_TURN_STALE_MS);
  let told = false;
  for (;;) {
    try {
      writeFileSync(file, token, { flag: "wx" });
      break;
    } catch {
      let owner = NaN;
      let age = 0;
      try {
        owner = Number(readFileSync(file, "utf8").split(" ")[0]);
        age = Date.now() - statSync(file).mtimeMs;
      } catch {
        continue; // gone between the two looks: try again
      }
      if (!Number.isInteger(owner) || !alive(owner) || age > SWITCH_TURN_STALE_MS) {
        rmSync(file, { force: true });
        continue;
      }
      if (Date.now() > until) {
        o.say?.(`another sign-in as a QA user (pid ${owner}) has held its turn for over ${Math.round((o.waitMs ?? SWITCH_TURN_STALE_MS) / 1000)} s: going on without waiting`);
        return () => {};
      }
      if (!told) {
        told = true;
        o.say?.(`waiting for another sign-in as a QA user to end (pid ${owner}): one Login As at a time`);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  let given = false;
  const give = (): void => {
    if (given) return;
    given = true;
    try {
      if (readFileSync(file, "utf8") === token) rmSync(file, { force: true });
    } catch {
      /* already gone */
    }
  };
  process.once("exit", give);
  return give;
}
