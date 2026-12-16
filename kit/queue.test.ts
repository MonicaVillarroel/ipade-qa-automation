// Unit tests of kit/queue.ts (B1.5): the queue's decision and its entry files, with an injected world (clock,
// processes by pid and start time, dashboards). No org, no real slot; the files go to a temporary folder.
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  adoptEntry,
  admissible,
  applyReconciled,
  cancelEntry,
  claimEntry,
  dispatchable,
  newEntry,
  parseTicket,
  PLAIN_TAKER,
  processStart,
  readQueue,
  reconcile,
  recordChild,
  returnEntry,
  selfProcess,
  ticketOf,
  WALK_RESERVE,
  writeEntry,
  type ProcessId,
  type QueueEntry,
  type QueueHolder,
  type QueueOwner,
  type World,
} from "./queue";

const T0 = new Date("2026-12-04T10:00:00.000Z");
const later = (ms: number): Date => new Date(T0.getTime() + ms);

/** A world where the listed processes live (pid with that start) and the listed checkouts have a dashboard. */
function world(live: ProcessId[], o: { now?: Date; dashboards?: string[] } = {}): World {
  return { now: o.now ?? T0, alive: (p) => live.some((x) => x.pid === p.pid && x.start === p.start), dashboardLive: (c) => (o.dashboards ?? []).includes(c) };
}
const P = (pid: number, start = `start-${pid}`): ProcessId => ({ pid, start });
const cli = (p: ProcessId): QueueOwner => ({ ...p, by: "cli" });
const page = (p: ProcessId, checkout = "/repo"): QueueOwner => ({ ...p, by: "page", checkout, nonce: "n" });
let seq = 0;
const entry = (test: string, owner: QueueOwner, o: Partial<Pick<QueueEntry, "alone" | "kind">> & { at?: Date } = {}): QueueEntry =>
  newEntry({ test, kind: o.kind ?? "run", command: ["npm", "run", "test:run", "--", test], alone: o.alone ?? false, by: owner.by, owner }, o.at ?? later(seq++), `n${seq}`);
const holder = (pid: number, test: string, o: Partial<QueueHolder> = {}): QueueHolder => ({ pid, test, kind: "run", since: T0.toISOString(), ...o });
const req = (test: string, o: Partial<Parameters<typeof admissible>[4]> = {}) => ({ test, kind: "run" as const, ...o });

const A = P(101);
const B = P(102);
const DASH = P(200);

test("queue — an empty queue: a plain run is decided as today (cap, same test, alone)", () => {
  const w = world([]);
  assert.deepEqual(admissible([], [], 5, WALK_RESERVE, req("t1"), w), { admit: true, counted: true, why: "the queue is empty: as today" });
  assert.equal(admissible([holder(1, "t1")], [], 5, 1, req("t1"), w).admit, false);
  assert.equal((admissible([holder(1, "a"), holder(2, "b")], [], 2, 1, req("t1"), w) as { reason: string }).reason, "cap");
  assert.equal((admissible([holder(1, "a")], [], 5, 1, req("t1", { alone: true }), w) as { reason: string }).reason, "alone");
  assert.equal((admissible([holder(1, "p", { kind: "proof", alone: true })], [], 5, 1, req("t1"), w) as { reason: string }).reason, "proof-alone");
});

test("queue — FIFO: only the head is admitted, by its ticket; the second waits with its position", () => {
  const w = world([A, B]);
  const e1 = claimEntry(entry("t1", cli(A)), A, T0, "a1");
  const e2 = claimEntry(entry("t2", cli(B)), B, T0, "b1");
  const q = [e2, e1]; // order on disk does not count: enqueuedAt does
  assert.deepEqual(admissible([], q, 5, 1, req("t2", { ticket: ticketOf(e2, "b1") }), w), { admit: false, reason: "queued", position: 2, why: "1 entry is ahead of it" });
  const d = admissible([], q, 5, 1, req("t1", { ticket: ticketOf(e1, "a1") }), w);
  assert.deepEqual(d, { admit: true, counted: true, consumes: e1.id, why: "the head of the queue, by its ticket" });
  // Under "refuse", a plain taker with no ticket does not jump the queue (§11.7 item 2, the other value).
  assert.deepEqual(admissible([], q, 5, 1, req("t9"), w, "refuse"), { admit: false, reason: "queued", position: 3, why: "2 run(s) are waiting on this org; join with --wait" });
});

test("queue — the default for a run that did not join (PLAIN_TAKER \"admit\"): the slot rules of before, the queue and the walk reserve not consulted", () => {
  assert.equal(PLAIN_TAKER, "admit");
  const w = world([A, B]);
  const q = [entry("t1", cli(A)), entry("t2", cli(B))];
  assert.deepEqual(admissible([], q, 5, 1, req("t9"), w), { admit: true, counted: true, why: "a run that did not join the queue: the slot rules of before" });
  // At cap 2 with one at work, no slot is kept for a walk against it: as before, it takes the free one.
  assert.equal(admissible([holder(1, "x")], q, 2, 1, req("t9"), w).admit, true);
  // And the rules of before still hold: cap, same test, someone alone.
  assert.equal((admissible([holder(1, "x")], q, 1, 1, req("t9"), w) as { reason: string }).reason, "cap");
  assert.equal((admissible([holder(1, "t9")], q, 5, 1, req("t9"), w) as { reason: string }).reason, "same-test");
  assert.equal((admissible([holder(1, "p", { alone: true })], q, 5, 1, req("t9"), w) as { reason: string }).reason, "proof-alone");
  // Runs that wait keep their order among themselves: the second is not admitted by its ticket before the first.
  const e1 = claimEntry(entry("t1", cli(A)), A, T0, "a1");
  const e2 = claimEntry(entry("t2", cli(B)), B, T0, "b1");
  assert.equal((admissible([], [e1, e2], 5, 1, req("t2", { ticket: ticketOf(e2, "b1") }), w) as { reason: string }).reason, "queued");
});

test("queue — states: queued → claimed (attempt, then child) → admitted (the slot carries the ticket, the entry goes, counted once)", () => {
  const w = world([A, P(300)]);
  let e = entry("t1", cli(A));
  assert.equal(e.state, "queued");
  assert.equal(dispatchable([], [e], 5, 1, A, w)?.id, e.id, "the owner may start its head");
  assert.equal(dispatchable([], [e], 5, 1, B, w), null, "another owner may not");
  e = claimEntry(e, A, T0, "att1");
  assert.throws(() => claimEntry(e, A, T0), /is claimed, not queued/);
  e = recordChild(e, "att1", P(300));
  assert.throws(() => recordChild(e, "other", P(301)), /no longer holds/);
  const d = admissible([], [e], 5, 1, req("t1", { ticket: ticketOf(e, "att1") }), w);
  assert.equal(d.admit, true);
  // The child published its slot with the ticket; the entry is still on disk until it removes it. Nothing is counted twice.
  const slot = holder(300, "t1", { ticket: ticketOf(e, "att1") });
  const r = reconcile([e], [slot], w);
  assert.deepEqual(r.remove, [{ id: e.id, why: "admitted: a slot carries its ticket" }]);
  assert.deepEqual(r.live, []);
  // Another run sees one session at work (the slot) and an empty queue: at cap 2 it is admitted, with no reserve.
  assert.equal(admissible([slot], [e], 2, 1, req("t2"), w).admit, true);
});

test("queue — a refused child returns its entry, queued again at its place; a stale attempt cannot return it", () => {
  const e1 = claimEntry(entry("t1", cli(A)), A, T0, "x1");
  const e2 = entry("t2", cli(B));
  const back = returnEntry(e1, "x1");
  assert.equal(back.state, "queued");
  assert.equal(back.claim, undefined);
  assert.equal(back.enqueuedAt, e1.enqueuedAt);
  assert.equal(reconcile([e2, back], [], world([A, B])).live[0]!.id, e1.id, "still the head");
  assert.deepEqual(returnEntry(e1, "other"), e1);
});

test("queue — cancelling a claimed entry removes it first, then names the child to signal; its ticket then admits nothing", () => {
  const w = world([A, P(300)]);
  const e = recordChild(claimEntry(entry("t1", cli(A)), A, T0, "c1"), "c1", P(300));
  assert.deepEqual(cancelEntry(e), { remove: e.id, signal: P(300) });
  assert.deepEqual(cancelEntry(entry("t2", cli(A))).signal, null);
  assert.equal((admissible([], [], 5, 1, req("t1", { ticket: ticketOf(e, "c1") }), w) as { reason: string }).reason, "ticket");
});

test("queue — an alone entry at the head waits for an empty org, and nothing queued behind it starts meanwhile; walks still may", () => {
  const w = world([A, B]);
  const lone = claimEntry(entry("persona", cli(A), { alone: true, kind: "proof" }), A, T0, "l1");
  const behind = claimEntry(entry("t2", cli(B)), B, T0, "b1");
  const busy = [holder(9, "someone")];
  assert.equal((admissible(busy, [lone, behind], 5, 1, req("persona", { alone: true, ticket: ticketOf(lone, "l1") }), w) as { reason: string }).reason, "alone");
  assert.equal((admissible(busy, [lone, behind], 5, 1, req("t2", { ticket: ticketOf(behind, "b1") }), w) as { reason: string }).reason, "queued");
  assert.equal(admissible(busy, [lone, behind], 5, 1, { test: "walk", kind: "explore" }, w).admit, true, "a walk is never refused by the queue");
  assert.equal(admissible([], [lone, behind], 5, 1, req("persona", { alone: true, ticket: ticketOf(lone, "l1") }), w).admit, true, "the org empty: it starts");
});

test("queue — a reused pid is not the owner: a command-line entry of a dead owner is removed, a claim of a dead owner cleared", () => {
  const reused = P(101, "a later start"); // the same pid, another process
  const w = world([reused, B]);
  const e1 = entry("t1", cli(A));
  const e2 = claimEntry(entry("t2", cli(B)), A, T0, "z1"); // claimed by A, whose pid now belongs to someone else
  const r = reconcile([e1, e2], [], w);
  assert.deepEqual(r.remove, [{ id: e1.id, why: "its owner (pid 101) is gone; nobody else would start it" }]);
  assert.equal(r.update[0]!.state, "queued");
  assert.deepEqual(r.live.map((e) => [e.id, e.state]), [[e2.id, "queued"]]);
  assert.equal(dispatchable([], [e1], 5, 1, reused, w), null, "the new process with that pid does not own the entry");
});

test("queue — a claim with no child after the grace, or a dead child, is cleared unless a slot holds its ticket", () => {
  const e = claimEntry(entry("t1", cli(A)), A, T0, "g1");
  assert.equal(reconcile([e], [], world([A], { now: later(10_000) })).update.length, 0, "within the grace: kept");
  assert.equal(reconcile([e], [], world([A], { now: later(31_000) })).update[0]!.state, "queued");
  const withChild = recordChild(e, "g1", P(400));
  assert.equal(reconcile([withChild], [], world([A])).update[0]!.state, "queued", "the child is gone");
  assert.deepEqual(reconcile([withChild], [holder(400, "t1", { ticket: ticketOf(e, "g1") })], world([A])).remove.map((x) => x.why), ["admitted: a slot carries its ticket"]);
});

test("queue — a page entry with no live dashboard is kept and skipped (not the head, not ahead), adopted when one starts, dropped after a day", () => {
  const orphan = entry("page-run", page(DASH), { at: later(0) });
  const mine = claimEntry(entry("t1", cli(A), { at: later(1) }), A, T0, "m1");
  const none = world([A]);
  const r = reconcile([orphan, mine], [], none);
  assert.deepEqual(r.skipped.map((e) => e.id), [orphan.id]);
  assert.deepEqual(r.live.map((e) => e.id), [mine.id]);
  assert.equal(admissible([], [orphan, mine], 5, 1, req("t1", { ticket: ticketOf(mine, "m1") }), none).admit, true, "the orphan blocks nobody");
  assert.equal(admissible([], [orphan], 5, 1, req("t9"), none).admit, true, "a plain run is not refused for it either");
  // A dashboard of that checkout starts: the entry is live again, and it adopts it.
  const NEWDASH = P(201);
  const back = world([A, NEWDASH], { dashboards: ["/repo"] });
  assert.equal(reconcile([orphan, mine], [], back).live[0]!.id, orphan.id);
  const adopted = adoptEntry(orphan, page(NEWDASH));
  assert.equal(dispatchable([], [adopted], 5, 1, NEWDASH, back)?.id, orphan.id);
  assert.throws(() => adoptEntry(orphan, page(NEWDASH, "/other")), /not a page entry of checkout/);
  assert.deepEqual(reconcile([orphan], [], world([], { now: later(25 * 3600_000) })).remove.map((x) => x.why), ["a page entry whose dashboard has been gone for over a day: dropped"]);
});

test("queue — a proof's replays are admitted before the queue, outside the count; a replay that signs in waits for the org to itself", () => {
  const w = world([A]);
  const waiting = entry("t2", cli(A));
  const proof = holder(50, "t1", { kind: "proof", alone: true });
  assert.deepEqual(admissible([proof], [waiting], 1, 1, req("t1", { replay: true }), w), { admit: true, counted: false, why: "a replay of a live proof: listed beside it, outside the count, before the queue" });
  assert.equal((admissible([proof, holder(51, "x")], [waiting], 5, 1, req("t1", { replay: true, alone: true }), w) as { reason: string }).reason, "alone");
  // With no live proof of its own, a "replay" is an ordinary taker, and the queue applies (under "refuse").
  assert.equal((admissible([], [waiting], 5, 1, req("t1", { replay: true }), w, "refuse") as { reason: string }).reason, "queued");
});

test("queue — the walk reserve: at cap 2 one slot is kept for a walk while runs wait; at cap 1 none (it would start nothing)", () => {
  const w = world([A]);
  const e = claimEntry(entry("t1", cli(A)), A, T0, "r1");
  const t = req("t1", { ticket: ticketOf(e, "r1") });
  const one = [holder(9, "x")];
  assert.equal((admissible(one, [e], 2, 1, t, w) as { reason: string }).reason, "cap", "cap 2, one at work: the other slot is the walk's");
  assert.match((admissible(one, [e], 2, 1, t, w) as { why: string }).why, /1 kept for a walk while runs wait/);
  assert.equal(admissible(one, [e], 2, 1, { test: "walk", kind: "explore" }, w).admit, true, "the walk takes it");
  assert.equal(admissible([], [e], 1, 1, t, w).admit, true, "cap 1: no reserve");
  assert.equal(admissible(one, [e], 3, 1, t, w).admit, true, "cap 3, one at work: one for the run, one for a walk");
  assert.equal(admissible(one, [e], 2, 0, t, w).admit, true, "the reserve is one parameter (0 turns it off)");
  // Never held against an alone entry: it needs the org empty, and gets the whole org.
  const lone = claimEntry(entry("p", cli(A), { alone: true }), A, T0, "l");
  assert.equal(admissible([], [lone], 2, 1, req("p", { alone: true, ticket: ticketOf(lone, "l") }), w).admit, true);
});

test("queue — two owners, step by step on the files: each claims only its own head, the second starts after the first is admitted", () => {
  const dir = tmp();
  const w = world([A, B, P(300), P(301)]);
  writeEntry(dir, entry("t1", cli(A)));
  writeEntry(dir, entry("t2", cli(B)));
  const read = () => readQueue(dir).entries;
  // B looks first: not its turn. A looks: its turn.
  assert.equal(dispatchable([], read(), 2, 0, B, w), null);
  const head = dispatchable([], read(), 2, 0, A, w)!;
  writeEntry(dir, recordChild(claimEntry(head, A, w.now, "a1"), "a1", P(300)));
  // A's child is admitted, publishes its slot with the ticket, removes the entry.
  const slots = [holder(300, "t1", { ticket: ticketOf(head, "a1") })];
  const d = admissible([], read(), 2, 0, req("t1", { ticket: ticketOf(head, "a1") }), w);
  assert.equal(d.admit && d.consumes, head.id);
  applyReconciled(dir, reconcile(read(), slots, w));
  assert.deepEqual(read().map((e) => e.test), ["t2"]);
  // Now B's entry is the head; one slot left at cap 2.
  const next = dispatchable(slots, read(), 2, 0, B, w)!;
  assert.equal(next.test, "t2");
  writeEntry(dir, claimEntry(next, B, w.now, "b1"));
  assert.equal(admissible(slots, read(), 2, 0, req("t2", { ticket: ticketOf(next, "b1") }), w).admit, true);
});

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kit-queue-"));
  dirs.push(d);
  return d;
};

test("queue — entry files: written whole, read oldest first, a torn file listed apart and never removed for it", () => {
  const dir = tmp();
  const e1 = entry("t1", cli(A), { at: later(5) });
  const e2 = entry("t2", cli(A), { at: later(1) });
  writeEntry(dir, e1);
  writeEntry(dir, e2);
  writeFileSync(join(dir, "torn.json"), "{");
  const r = readQueue(dir);
  assert.deepEqual(r.entries.map((e) => e.test), ["t2", "t1"]);
  assert.deepEqual(r.unreadable, ["torn.json"]);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".tmp")));
  assert.deepEqual(readQueue(join(dir, "none")), { entries: [], unreadable: [] });
});

test("queue — tickets and the machine's process identity", () => {
  assert.deepEqual(parseTicket("20261204T100000000Z-abc:att:1"), { entry: "20261204T100000000Z-abc:att", attempt: "1" });
  assert.equal(parseTicket("nocolon"), null);
  assert.equal(parseTicket(undefined), null);
  const me = selfProcess();
  assert.equal(me.pid, process.pid);
  assert.ok(me.start, "ps gives this process's start time");
  assert.equal(processStart(me.pid), me.start);
  assert.equal(processStart(-1), null);
});
