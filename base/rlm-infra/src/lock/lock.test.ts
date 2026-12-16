import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";
import {
  crossProcessSlots,
  DEFAULT_CAPS,
  MAX_QUEUED,
  OperationBlockedError,
  OperationCancelledError,
  OperationLocks,
  QueueFullError,
  readSlotClaim,
  reclaimSlotClaim,
  STALE_LEASE_MS,
} from "./operation-locks";

// ══════════════════════════════════════════════════════════
// ── The default caps are a MEASUREMENT, and this is its floor ──
// ══════════════════════════════════════════════════════════
//
// Asserted as a floor rather than as an equality, and the history is the argument. The data-plane cap sat
// at 5 for a long time as a copied number nobody re-measured; at that width the browser's collect took
// over 17 minutes for a sweep the CLI finishes in about 90 seconds, and it looked like safety the whole
// time. Once it was measured — hundreds of products at 100 concurrent, repeated, with zero refusals — the
// number stopped being a guess.
//
// A floor lets the value rise on new evidence and refuses a silent return to a narrow default. If an org
// genuinely cannot take this width, the fix is a per-org cap in its profile: concurrency tolerance is a
// fact about an org, not about the platform.

test("DEFAULT_CAPS — one UI driver, and a data plane wide enough to have been measured", () => {
  assert.equal(DEFAULT_CAPS.ui, 1, "the Salesforce UI session pool evicts workers beyond one");
  assert.ok(
    DEFAULT_CAPS.data >= 100,
    `the data plane cap is ${DEFAULT_CAPS.data}; lowering it below 100 needs a measurement, not a guess`,
  );
});

test("two orgs never block each other — even on the ui plane", () => {
  const locks = new OperationLocks();
  locks.acquire({ org: "org-a", plane: "ui", type: "ui test" });
  const b = locks.acquire({ org: "org-b", plane: "ui", type: "ui test" });
  assert.ok(b.id);
  assert.equal(locks.status().length, 2);
});

test("planes are independent — ui test + api test on the SAME org run together", () => {
  const locks = new OperationLocks();
  locks.acquire({ org: "org-a", plane: "ui", type: "ui test" });
  const api = locks.acquire({ org: "org-a", plane: "data", type: "bulk pricing" });
  assert.ok(api.id);
});

test("ui plane is serial per org — the second acquire names WHAT blocks it", () => {
  const locks = new OperationLocks();
  locks.acquire({ org: "org-a", plane: "ui", type: "quote-to-cart", startedAt: "2026-07-28T09:00:00Z" });
  try {
    locks.acquire({ org: "org-a", plane: "ui", type: "second ui test" });
    assert.fail("expected OperationBlockedError");
  } catch (e) {
    assert.ok(e instanceof OperationBlockedError);
    assert.match(e.message, /quote-to-cart/);
    assert.match(e.message, /2026-07-28T09:00:00Z/);
    assert.equal(e.blockedBy[0]!.type, "quote-to-cart");
  }
});

test("data plane caps, release frees the slot, release is idempotent", () => {
  const locks = new OperationLocks({ ui: 1, data: 2 });
  const a = locks.acquire({ org: "org-a", plane: "data", type: "t1" });
  locks.acquire({ org: "org-a", plane: "data", type: "t2" });
  assert.equal(locks.canAcquire("org-a", "data"), false);
  a.release();
  a.release(); // idempotent — a double release must not free someone else's slot
  assert.equal(locks.canAcquire("org-a", "data"), true);
  locks.acquire({ org: "org-a", plane: "data", type: "t3" });
  assert.throws(() => locks.acquire({ org: "org-a", plane: "data", type: "t4" }), OperationBlockedError);
});

test("status — the strip's data source: ordered, with org/plane/type/detail/startedAt", () => {
  const locks = new OperationLocks();
  locks.acquire({ org: "org-a", plane: "data", type: "discovery", detail: "18 axes", startedAt: "2026-07-28T09:00:00Z" });
  locks.acquire({ org: "org-b", plane: "ui", type: "ui test", startedAt: "2026-07-28T09:01:00Z" });
  const s = locks.status();
  assert.deepEqual(
    s.map((o) => `${o.org}/${o.plane}/${o.type}`),
    ["org-a/data/discovery", "org-b/ui/ui test"],
  );
  assert.equal(s[0]!.detail, "18 axes");
});

test("two registries never share state — no process-wide singleton", () => {
  const a = new OperationLocks();
  const b = new OperationLocks();
  a.acquire({ org: "org-a", plane: "ui", type: "t" });
  assert.equal(b.status().length, 0);
});

// ══════════════════════════════════════════════════════════
// ── The queue — a second run WAITS, and the registry is still the one lock module ──
// ══════════════════════════════════════════════════════════
//
// Every behaviour below is shown on a known-bad sample: a waiter that would have been granted out of
// order, a cancel that would have granted anyway, a stale handle that would have freed somebody
// else's slot. A queue test that only shows the happy path proves a promise resolved, not an order.

/** Let every settled promise run its continuation — no timers, no org. */
const tick = () => new Promise<void>((r) => setImmediate(r));

test("acquireOrWait — fits → granted at once, with the same lease shape acquire returns", async () => {
  const locks = new OperationLocks();
  const lease = await locks.acquireOrWait({ org: "org-a", plane: "data", type: "quote flow" });
  assert.ok(lease.id);
  assert.equal(typeof lease.release, "function");
  assert.equal(locks.status().length, 1);
  assert.deepEqual(locks.queued(), []);
});

test("acquireOrWait — at cap it waits FIFO, and each release starts exactly the next waiter", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const order: string[] = [];
  const first = locks.acquire({ org: "org-a", plane: "data", type: "first" });
  const second = locks.acquireOrWait({ org: "org-a", plane: "data", type: "second" }).then((l) => {
    order.push("second");
    return l;
  });
  const third = locks.acquireOrWait({ org: "org-a", plane: "data", type: "third" }).then((l) => {
    order.push("third");
    return l;
  });
  await tick();
  assert.deepEqual(order, [], "nothing starts while the slot is held");
  assert.deepEqual(
    locks.queued().map((q) => `${q.type}#${q.position}`),
    ["second#1", "third#2"],
  );

  first.release();
  const l2 = await second;
  await tick();
  assert.deepEqual(order, ["second"], "ONE release starts ONE waiter — the third still waits");
  assert.deepEqual(locks.queued().map((q) => `${q.type}#${q.position}`), ["third#1"]);

  l2.release();
  const l3 = await third;
  assert.deepEqual(order, ["second", "third"]);
  assert.deepEqual(locks.queued(), []);
  l3.release();
  assert.deepEqual(locks.status(), []);
});

test("onQueued — called with the position on enqueue, and again as the line moves", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const held = locks.acquire({ org: "org-a", plane: "data", type: "holder" });
  const seen: number[] = [];
  const a = locks.acquireOrWait({ org: "org-a", plane: "data", type: "a" });
  const b = locks.acquireOrWait({ org: "org-a", plane: "data", type: "b" }, { onQueued: (p) => seen.push(p) });
  assert.deepEqual(seen, [2]);
  held.release();
  (await a).release();
  assert.deepEqual(seen, [2, 1], "b moved up when a was granted");
  (await b).release();
});

test("cancel — removes the ticket, rejects it by name, and the ones behind move up", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const held = locks.acquire({ org: "org-a", plane: "data", type: "holder" });
  let ticketOfA = 0;
  const a = locks.acquireOrWait({ org: "org-a", plane: "data", type: "a" }, { onQueued: (_p, t) => (ticketOfA = t) });
  const positionsOfB: number[] = [];
  const b = locks.acquireOrWait({ org: "org-a", plane: "data", type: "b" }, { onQueued: (p) => positionsOfB.push(p) });
  assert.ok(ticketOfA > 0);

  assert.equal(locks.cancel(ticketOfA, "stopped from the UI"), true);
  await assert.rejects(a, (e: Error) => {
    assert.ok(e instanceof OperationCancelledError);
    assert.match(e.message, /cancelled while queued/);
    assert.match(e.message, /stopped from the UI/);
    return true;
  });
  assert.deepEqual(positionsOfB, [2, 1]);
  assert.equal(locks.cancel(ticketOfA), false, "a cancelled ticket is gone — cancelling it again does nothing");

  // The negative half: the cancelled run must NOT be granted when the slot frees — b is.
  held.release();
  const lb = await b;
  assert.equal(locks.status().map((o) => o.type).join(","), "b");
  lb.release();
});

test("signal — aborting it cancels the ticket; an already-aborted signal never enqueues", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const held = locks.acquire({ org: "org-a", plane: "data", type: "holder" });
  const ctl = new AbortController();
  const p = locks.acquireOrWait({ org: "org-a", plane: "data", type: "run" }, { signal: ctl.signal });
  assert.equal(locks.queued().length, 1);
  ctl.abort("stopped from the UI");
  await assert.rejects(p, OperationCancelledError);
  assert.deepEqual(locks.queued(), []);

  const dead = new AbortController();
  dead.abort();
  await assert.rejects(
    locks.acquireOrWait({ org: "org-a", plane: "data", type: "run" }, { signal: dead.signal }),
    OperationCancelledError,
  );
  assert.deepEqual(locks.queued(), [], "an aborted signal is a run that was stopped before it asked");
  held.release();
});

test("queue full — the one past MAX_QUEUED is refused by name and never enqueued", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 }, { maxQueued: 2 });
  const held = locks.acquire({ org: "org-a", plane: "data", type: "holder" });
  const a = locks.acquireOrWait({ org: "org-a", plane: "data", type: "a" });
  const b = locks.acquireOrWait({ org: "org-a", plane: "data", type: "b" });
  await assert.rejects(locks.acquireOrWait({ org: "org-a", plane: "data", type: "c" }), (e: Error) => {
    assert.ok(e instanceof QueueFullError);
    assert.match(e.message, /queue full/);
    assert.match(e.message, /2 operation\(s\)/);
    return true;
  });
  assert.equal(locks.queued().length, 2, "the refused one left no ticket behind");
  // Per (org, plane): the same registry still queues for another org.
  const other = locks.acquireOrWait({ org: "org-b", plane: "data", type: "elsewhere" });
  (await other).release();
  held.release();
  (await a).release();
  (await b).release();
});

test("fairness — sync acquire never jumps a queue waiting for the same (org, plane)", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const held = locks.acquire({ org: "org-a", plane: "data", type: "holder", startedAt: "2026-07-28T09:00:00Z" });
  const waiter = locks.acquireOrWait({ org: "org-a", plane: "data", type: "queued one" });
  assert.throws(
    () => locks.acquire({ org: "org-a", plane: "data", type: "impatient" }),
    (e: Error) => e instanceof OperationBlockedError && /1 already queued/.test(e.message),
  );
  held.release();
  // The slot went to the waiter, not to a sync caller arriving at the same moment.
  const granted = await waiter;
  assert.equal(locks.status().map((o) => o.type).join(","), "queued one");
  assert.throws(() => locks.acquire({ org: "org-a", plane: "data", type: "impatient" }), OperationBlockedError);
  granted.release();
  // With the line empty the sync door works as it always did.
  locks.acquire({ org: "org-a", plane: "data", type: "finally" }).release();
  assert.equal(locks.canAcquire("org-a", "data"), true);
});

test("two orgs never block each other — through the queue as well as the sync door", async () => {
  const locks = new OperationLocks();
  locks.acquire({ org: "org-a", plane: "ui", type: "ui test" });
  const b = await locks.acquireOrWait({ org: "org-b", plane: "ui", type: "ui test" });
  assert.ok(b.id, "granted at once — org-a's ui slot is not org-b's");
  assert.deepEqual(locks.queued(), []);
});

test("ui plane cap 1 — a second UI run on one org WAITS while an API run on the same org proceeds", async () => {
  const locks = new OperationLocks();
  const firstUi = await locks.acquireOrWait({ org: "org-a", plane: "ui", type: "quote flow", detail: "UI" });
  let position = 0;
  const secondUi = locks.acquireOrWait(
    { org: "org-a", plane: "ui", type: "quote flow", detail: "UI" },
    { onQueued: (p) => (position = p) },
  );
  const api = await locks.acquireOrWait({ org: "org-a", plane: "data", type: "quote flow", detail: "API" });
  assert.ok(api.id, "the data plane is independent — the API run did not wait behind the UI queue");
  assert.equal(position, 1);
  assert.deepEqual(
    locks.queued().map((q) => `${q.plane}:${q.position}`),
    ["ui:1"],
  );
  firstUi.release();
  (await secondUi).release();
  api.release();
});

test("stale — a lease held past the bound is force-released out loud, and the next waiter starts", async () => {
  let clock = 1_000_000;
  const warned: string[] = [];
  const locks = new OperationLocks(
    { ui: 1, data: 1 },
    { now: () => clock, staleMs: 60_000, warn: (l) => warned.push(l) },
  );
  const stale = locks.acquire({ org: "org-a", plane: "ui", type: "hung ui run" });
  const next = locks.acquireOrWait({ org: "org-a", plane: "ui", type: "next ui run" });
  clock += 30_000;
  assert.equal(locks.status().length, 1, "half the bound: still held, still honest");
  assert.deepEqual(warned, []);
  clock += 31_000;
  assert.deepEqual(locks.status().map((o) => o.type), ["next ui run"], "past the bound: dropped, waiter granted");
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /force-releasing stale lease "hung ui run"/);
  assert.match(warned[0]!, /ui plane on "org-a"/);

  // The stale handle's LATE release must not free the new holder's slot.
  stale.release();
  assert.deepEqual(locks.status().map((o) => o.type), ["next ui run"]);
  assert.equal(locks.canAcquire("org-a", "ui"), false);
  (await next).release();
  assert.equal(locks.canAcquire("org-a", "ui"), true);
});

test("STALE_LEASE_MS and MAX_QUEUED — generous by an order of magnitude over what the doors produce", () => {
  assert.ok(STALE_LEASE_MS >= 2 * 60 * 60 * 1000, "a UI flow with video or a capture is minutes; the bound must dwarf it");
  assert.ok(MAX_QUEUED >= 10, "the UI Bulk loop holds one ticket; a person holds a few");
});

test("queued() — position is per (org, plane), status() keeps its frozen shape", async () => {
  const locks = new OperationLocks({ ui: 1, data: 1 });
  const a = locks.acquire({ org: "org-a", plane: "data", type: "a", startedAt: "2026-07-28T09:00:00Z" });
  const b = locks.acquire({ org: "org-b", plane: "data", type: "b" });
  const wa = locks.acquireOrWait({ org: "org-a", plane: "data", type: "wait-a", detail: "x" });
  const wb = locks.acquireOrWait({ org: "org-b", plane: "data", type: "wait-b" });
  const wa2 = locks.acquireOrWait({ org: "org-a", plane: "data", type: "wait-a2" });
  assert.deepEqual(
    locks.queued().map((q) => [q.org, q.type, q.position, q.detail ?? null]),
    [
      ["org-a", "wait-a", 1, "x"],
      ["org-b", "wait-b", 1, null],
      ["org-a", "wait-a2", 2, null],
    ],
  );
  for (const q of locks.queued()) {
    assert.ok(q.ticket > 0);
    assert.ok(q.enqueuedAt);
    assert.equal("startedAt" in q, false, "a queued operation has not started");
  }
  const s = locks.status();
  assert.deepEqual(Object.keys(s[0]!).sort(), ["id", "org", "plane", "startedAt", "type"]);
  a.release();
  b.release();
  (await wa).release();
  (await wb).release();
  (await wa2).release();
});

// ══════════════════════════════════════════════════════════
// ── Across processes — the ui plane's slot file ──
// ══════════════════════════════════════════════════════════
//
// Two terminals, or a CLI run beside the app server, each had their own registry and drove one org's
// browser session pool together. The slot file is what the other process sees. "Another process" is
// planted as a file naming pid 1 — always alive (EPERM counts as alive) and never this process.

const slotDir = () => mkdtempSync(join(tmpdir(), "rlm-slots-"));
const plantHolder = (dir: string, pid: number, type = "e2e:ui run") =>
  writeFileSync(join(dir, "o1.ui.slot"), JSON.stringify({ pid, host: hostname(), type, startedAt: "2026-10-13T10:00:00.000Z" }));

test("cross-process — a live holder in another process blocks the ui plane and is NAMED", () => {
  const dir = slotDir();
  plantHolder(dir, 1);
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir } });
  assert.throws(
    () => locks.acquire({ org: "o1", plane: "ui", type: "ui run" }),
    (e: unknown) => e instanceof OperationBlockedError && /another process, pid 1/.test(e.message),
  );
  assert.match(locks.status()[0]?.type ?? "", /e2e:ui run \(another process, pid 1\)/, "the strip says who holds it");
  // The data plane is not cross-process: nothing there is blocked by the ui slot.
  locks.acquire({ org: "o1", plane: "data", type: "api run" }).release();
});

test("cross-process — a queued run starts when the other process lets go (the file disappears)", async () => {
  const dir = slotDir();
  plantHolder(dir, 1);
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, pollMs: 10 } });
  const positions: number[] = [];
  const waiting = locks.acquireOrWait({ org: "o1", plane: "ui", type: "ui run" }, { onQueued: (p) => positions.push(p) });
  assert.deepEqual(positions, [1], "queued behind the other process, not refused");
  unlinkSync(join(dir, "o1.ui.slot")); // the other process released
  const lease = await waiting;
  const slot = JSON.parse(readFileSync(join(dir, "o1.ui.slot"), "utf-8")) as { pid: number };
  assert.equal(slot.pid, process.pid, "the slot is ours now");
  lease.release();
  assert.equal(existsSync(join(dir, "o1.ui.slot")), false, "release removes our own claim");
});

test("cross-process — a slot file whose process is dead is a crash, removed, and the plane is free", () => {
  const dir = slotDir();
  plantHolder(dir, 2 ** 22 + 12345);
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir } });
  const lease = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  lease.release();
});

test("cross-process — without the option nothing is written: in-process only, as before", () => {
  const dir = slotDir();
  const locks = new OperationLocks(DEFAULT_CAPS);
  locks.acquire({ org: "o1", plane: "ui", type: "ui run" }).release();
  assert.equal(existsSync(join(dir, "o1.ui.slot")), false);
});

test("cross-process — an unreadable slot file is HELD while young (a claim may be in flight), a crash once old", () => {
  const dir = slotDir();
  const file = join(dir, "o1.ui.slot");
  writeFileSync(file, "");
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir } });
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "ui run" }), OperationBlockedError);
  const old = new Date(Date.now() - 5 * 60 * 1000);
  utimesSync(file, old, old);
  locks.acquire({ org: "o1", plane: "ui", type: "ui run" }).release();
});

test("cross-process — the slot is named by the org's INSTANCE, so two checkouts on one sandbox share it", () => {
  const dir = slotDir();
  const slots = { ...crossProcessSlots(() => "https://instance-one.example.com"), dirFor: () => dir };
  const a = new OperationLocks(DEFAULT_CAPS, { crossProcess: slots });
  const lease = a.acquire({ org: "engagement-a-key", plane: "ui", type: "ui run" });
  assert.ok(existsSync(join(dir, "instance-one.example.com.ui.slot")));
  lease.release();
});

// ══════════════════════════════════════════════════════════
// ── A per-ORG ui cap, and N slot files ──
// ══════════════════════════════════════════════════════════
//
// "Another process" is a slot file holding a pid that is alive and is not ours — the parent of this test
// process qualifies on every platform. Each case plants files and reads them back; nothing is mocked.

const otherPid = process.ppid;
const plantSlot = (dir: string, name: string, body: Record<string, unknown>) =>
  writeFileSync(join(dir, name), JSON.stringify({ host: hostname(), type: "e2e:ui run", startedAt: "2026-10-27T10:00:00.000Z", ...body }));
const capThree = (org: string, plane: "ui" | "data") => (plane === "ui" && org === "o1" ? 3 : undefined);

test("per-org ui cap — absent stays 1; declared N admits N on THAT org only, and capFor says which", () => {
  const plain = new OperationLocks(DEFAULT_CAPS, { capOf: () => undefined });
  assert.equal(plain.capFor("ui", "o1"), 1, "no declaration → the platform default");
  const locks = new OperationLocks(DEFAULT_CAPS, { capOf: capThree });
  assert.equal(locks.capFor("ui", "o1"), 3);
  assert.equal(locks.capFor("ui", "o2"), 1, "another org keeps the default");
  assert.equal(locks.capFor("ui"), 1, "without an org the registry's own cap");
  const leases = [1, 2, 3].map((i) => locks.acquire({ org: "o1", plane: "ui", type: `ui run ${i}` }));
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "ui run 4" }), OperationBlockedError, "the fourth waits");
  const o2 = locks.acquire({ org: "o2", plane: "ui", type: "ui run" });
  assert.throws(() => locks.acquire({ org: "o2", plane: "ui", type: "ui run 2" }), OperationBlockedError, "o2 is still 1");
  for (const l of [...leases, o2]) l.release();
});

test("N slots — each lease is its own file; slot 0 keeps the old name, the rest are .slot.N", () => {
  const dir = slotDir();
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir }, capOf: capThree });
  const a = locks.acquire({ org: "o1", plane: "ui", type: "ui run a" });
  const b = locks.acquire({ org: "o1", plane: "ui", type: "ui run b" });
  const c = locks.acquire({ org: "o1", plane: "ui", type: "ui run c" });
  for (const f of ["o1.ui.slot", "o1.ui.slot.1", "o1.ui.slot.2"]) {
    const slot = JSON.parse(readFileSync(join(dir, f), "utf-8")) as { pid: number; cap: number };
    assert.equal(slot.pid, process.pid, f);
    assert.equal(slot.cap, 3, `${f} records its claimant's cap`);
  }
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "ui run d" }), OperationBlockedError);
  b.release();
  assert.equal(existsSync(join(dir, "o1.ui.slot.1")), false, "release removes exactly its own file");
  assert.ok(existsSync(join(dir, "o1.ui.slot")) && existsSync(join(dir, "o1.ui.slot.2")), "the others' files stay");
  const d = locks.acquire({ org: "o1", plane: "ui", type: "ui run d" });
  assert.ok(existsSync(join(dir, "o1.ui.slot.1")), "the freed index is reused");
  for (const l of [a, c, d]) l.release();
});

test("N slots across processes — another process's files count against N, and a queued run starts when one goes", async () => {
  const dir = slotDir();
  plantSlot(dir, "o1.ui.slot", { pid: otherPid, cap: 3 });
  plantSlot(dir, "o1.ui.slot.1", { pid: otherPid, cap: 3 });
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, pollMs: 10 }, capOf: capThree });
  const mine = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  assert.ok(existsSync(join(dir, "o1.ui.slot.2")), "two held elsewhere → this process takes the third");
  assert.equal(locks.status().filter((s) => /another process/.test(s.type)).length, 2, "the strip names both external holders");
  const waiting = locks.acquireOrWait({ org: "o1", plane: "ui", type: "ui run 2" });
  unlinkSync(join(dir, "o1.ui.slot.1")); // the other process let one go
  const second = await waiting;
  assert.ok(existsSync(join(dir, "o1.ui.slot.1")), "and the queued run took that index");
  mine.release();
  second.release();
});

test("N slots — a dead pid frees its slot; the run takes it", () => {
  const dir = slotDir();
  plantSlot(dir, "o1.ui.slot", { pid: otherPid, cap: 3 });
  plantSlot(dir, "o1.ui.slot.1", { pid: 2 ** 22 + 12345, cap: 3 });
  plantSlot(dir, "o1.ui.slot.2", { pid: otherPid, cap: 3 });
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir }, capOf: capThree });
  const lease = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  const slot = JSON.parse(readFileSync(join(dir, "o1.ui.slot.1"), "utf-8")) as { pid: number };
  assert.equal(slot.pid, process.pid, "the crash's slot was removed and claimed");
  lease.release();
});

test("N slots — the SMALLEST cap among the holders wins: a cap-1 holder (or a pre-N file with no cap) keeps the org at 1", () => {
  for (const body of [{ pid: otherPid, cap: 1 }, { pid: otherPid }]) {
    const dir = slotDir();
    plantSlot(dir, "o1.ui.slot", body);
    const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir }, capOf: capThree });
    assert.throws(
      () => locks.acquire({ org: "o1", plane: "ui", type: "ui run" }),
      OperationBlockedError,
      `holder ${JSON.stringify(body)} declares 1 — a cap-3 process may not start beside it`,
    );
  }
});

test("N slots — a cap-1 process sees a wider process's slot N, not only slot 0", () => {
  const dir = slotDir();
  plantSlot(dir, "o1.ui.slot.2", { pid: otherPid, cap: 3 });
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir } });
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "ui run" }), OperationBlockedError);
});

// ══════════════════════════════════════════════════════════
// ── Review 2026-10-27: admission is ONE step; one pool, one key; exclusive work ──
// ══════════════════════════════════════════════════════════

const admitMarker = (dir: string, who = "theirs") => join(dir, `o1.ui.slot.admit.${who}`);

test("admission — a cap-1 holder that appears while another process is admitting is respected, not overtaken", async () => {
  // The reproduced race: a cap-3 process reads an empty pool, a cap-1 process claims slot 0, the first claims slot 1.
  // Here the other process is MID-admission (its marker is held), so ours cannot read-then-claim past it; when the
  // other finishes, its cap-1 claim is on disk and ours re-reads the pool under its own admission.
  const dir = slotDir();
  writeFileSync(admitMarker(dir), JSON.stringify({ pid: otherPid, host: hostname(), at: new Date().toISOString() }));
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, pollMs: 10, admitWaitMs: 50 }, capOf: capThree });
  let granted = false;
  const waiting = locks.acquireOrWait({ org: "o1", plane: "ui", type: "cap-3 run" }).then((l) => {
    granted = true;
    return l;
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(granted, false, "nothing is claimed while another process admits");
  plantSlot(dir, "o1.ui.slot", { pid: otherPid, cap: 1 }); // the other process's admission result
  unlinkSync(admitMarker(dir)); // … and it finishes
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(granted, false, "the cap-1 holder now on disk keeps the pool at 1");
  assert.equal(existsSync(join(dir, "o1.ui.slot.1")), false, "no second slot was claimed beside it");
  unlinkSync(join(dir, "o1.ui.slot"));
  (await waiting).release();
});

test("admission — a sync acquire refuses (never claims) while another process's admission does not finish", () => {
  const dir = slotDir();
  writeFileSync(admitMarker(dir), JSON.stringify({ pid: otherPid, host: hostname(), at: new Date().toISOString() }));
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, admitWaitMs: 30 }, capOf: capThree });
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "ui run" }), OperationBlockedError);
  assert.equal(existsSync(join(dir, "o1.ui.slot")), false);
});

test("admission — a crashed process's marker (dead pid, or too old) is removed and admission goes on", () => {
  const dir = slotDir();
  writeFileSync(admitMarker(dir), JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), at: "2026-10-27T10:00:00.000Z" }));
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir }, capOf: capThree });
  locks.acquire({ org: "o1", plane: "ui", type: "ui run" }).release();
  assert.equal(existsSync(admitMarker(dir)), false, "and the marker is never left behind");
});

test("one pool, one key — two org NAMES of one instance share the count AND the smallest cap, in one registry", () => {
  const dir = slotDir();
  const slots = { ...crossProcessSlots(() => "https://same.example.com"), dirFor: () => dir };
  const capOf = (org: string, plane: "ui" | "data") => (plane !== "ui" ? undefined : org === "name-a" ? 1 : 3);
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: slots, capOf });
  const a = locks.acquire({ org: "name-a", plane: "ui", type: "cap-1 run" });
  assert.throws(() => locks.acquire({ org: "name-b", plane: "ui", type: "cap-3 run" }), OperationBlockedError, "A's cap 1 binds B");
  a.release();
  const b1 = locks.acquire({ org: "name-b", plane: "ui", type: "cap-3 run 1" });
  assert.throws(() => locks.acquire({ org: "name-a", plane: "ui", type: "cap-1 run" }), OperationBlockedError, "and the other way round");
  const b2 = locks.acquire({ org: "name-c", plane: "ui", type: "cap-3 run 2" });
  const b3 = locks.acquire({ org: "name-b", plane: "ui", type: "cap-3 run 3" });
  assert.throws(() => locks.acquire({ org: "name-c", plane: "ui", type: "cap-3 run 4" }), OperationBlockedError, "three in the pool across names");
  for (const l of [b1, b2, b3]) l.release();
});

test("exclusive — admitted only alone, and nothing starts beside it, in this process or another", () => {
  const dir = slotDir();
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir }, capOf: capThree });
  const plain = locks.acquire({ org: "o1", plane: "ui", type: "own-user run" });
  assert.throws(
    () => locks.acquire({ org: "o1", plane: "ui", type: "persona run", exclusive: "Login As" }),
    OperationBlockedError,
    "an exclusive run does not start beside another",
  );
  plain.release();
  const solo = locks.acquire({ org: "o1", plane: "ui", type: "persona run", exclusive: "Login As" });
  const slot = JSON.parse(readFileSync(join(dir, "o1.ui.slot"), "utf-8")) as { cap: number };
  assert.equal(slot.cap, 1, "its claim says 1, so another process keeps the pool at 1 too");
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "own-user run" }), OperationBlockedError, "nothing beside it");
  solo.release();
});

// ══════════════════════════════════════════════════════════
// ── Review 2026-10-27 #2: ownership of the admission marker; registries; the exclusive hold ──
// ══════════════════════════════════════════════════════════

test("admission — a LIVE owner's marker is never taken over by age: a paused owner keeps it, and resumes", async () => {
  // A paused process (debugger, SIGSTOP, a slow disk) holds an old marker. Age alone must not hand admission over.
  const dir = slotDir();
  writeFileSync(admitMarker(dir), JSON.stringify({ pid: otherPid, host: hostname(), reg: "theirs", nonce: "theirs-1" }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(admitMarker(dir), old, old);
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, pollMs: 10, admitWaitMs: 30 }, capOf: capThree });
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "ui run" }), OperationBlockedError, "no takeover of a live owner");
  assert.ok(existsSync(admitMarker(dir)), "its marker is untouched");
  let granted = false;
  const waiting = locks.acquireOrWait({ org: "o1", plane: "ui", type: "ui run" }).then((l) => ((granted = true), l));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(granted, false, "still waiting while the owner is paused");
  // The owner resumes: its critical section completes — a cap-1 claim — and it removes its own marker.
  plantSlot(dir, "o1.ui.slot", { pid: otherPid, cap: 1 });
  unlinkSync(admitMarker(dir));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(granted, false, "and its claim, made inside the admission it kept, is respected");
  unlinkSync(join(dir, "o1.ui.slot"));
  (await waiting).release();
});

test("admission — a racer's marker that appears while we admit is never removed; ours goes with our release", () => {
  const dir = slotDir();
  let planted = false;
  // `dirFor` is read INSIDE the critical section. There, plant another live process's marker — a racer that wrote
  // after we looked. It must survive our release (it is not ours), and ours must not.
  const dirFor = () => {
    if (!planted && readdirSync(dir).some((n) => n.startsWith("o1.ui.slot.admit.") && !n.endsWith(".tmp"))) {
      writeFileSync(admitMarker(dir, "racer"), JSON.stringify({ pid: otherPid, host: hostname(), reg: "theirs", nonce: "racer" }));
      planted = true;
    }
    return dir;
  };
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor }, capOf: capThree });
  const lease = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  assert.ok(planted, "the hook ran inside admission");
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.startsWith("o1.ui.slot.admit.")),
    ["o1.ui.slot.admit.racer"],
    "the racer's marker survived; ours was removed by our own release",
  );
  lease.release();
});

test("admission — two recoverers of one crashed marker: the second never removes the first's live admission", () => {
  // The reproduced race: both judge the crashed marker dead; the faster removes it and admits; the slower, still
  // acting on its old judgement, removed "the marker" by its shared path — the faster one's. Here the second
  // recoverer arrives while the first is INSIDE its admission.
  const dir = slotDir();
  writeFileSync(admitMarker(dir, "crashed"), JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), reg: "x", nonce: "crashed" }));
  const second = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, admitWaitMs: 30 }, capOf: capThree });
  let secondTried = false;
  let secondGot = false;
  let firstMarkerDuring: string[] = [];
  const dirFor = () => {
    const mine = readdirSync(dir).filter((n) => n.startsWith("o1.ui.slot.admit.") && !n.endsWith(".tmp") && n !== "o1.ui.slot.admit.crashed");
    if (!secondTried && mine.length) {
      secondTried = true;
      try {
        second.acquire({ org: "o1", plane: "ui", type: "second recoverer" }).release();
        secondGot = true;
      } catch {
        /* refused — the first is admitting */
      }
      firstMarkerDuring = readdirSync(dir).filter((n) => n.startsWith("o1.ui.slot.admit.") && !n.endsWith(".tmp"));
    }
    return dir;
  };
  const first = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor }, capOf: capThree });
  const lease = first.acquire({ org: "o1", plane: "ui", type: "first recoverer" });
  assert.ok(secondTried, "the second recoverer arrived during the first's admission");
  assert.equal(secondGot, false, "and was not admitted beside it");
  assert.equal(firstMarkerDuring.length, 1, "the first's own marker was still there after the second's attempt");
  assert.equal(existsSync(admitMarker(dir, "crashed")), false, "the crash's marker was recovered");
  lease.release();
  second.acquire({ org: "o1", plane: "ui", type: "second recoverer" }).release();
});

test("admission — two REAL processes recover crashed markers under contention and both keep going (cap 3 beside cap 1)", async () => {
  // What this PROVES: crash recovery between real processes. Both plant crashed admission markers as they go; if a
  // crash's marker were not recovered, admission would stick and neither would make progress — measured: with the
  // recovery removed, both granted 0 and this fails. It also checks, after every grant, that a cap-1 claim on disk
  // is never joined.
  //
  // What it does NOT prove: that admission is mutually exclusive. The window it would have to catch is microseconds
  // wide, so with admission broken this still passed three runs out of three. That property is proven by the
  // deterministic "two recoverers" and "racer's marker" tests above, which put the second admission inside the
  // first by a hook.
  const dir = slotDir();
  const lockModule = join(__dirname, "operation-locks.ts"); // commonjs: `import.meta` does not exist under this tsconfig
  const child = join(dir, "racer.ts");
  // String.raw: the child's source keeps its own escapes instead of this template consuming them.
  writeFileSync(
    child,
    String.raw`import { readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { OperationLocks, DEFAULT_CAPS, OperationBlockedError } from ${JSON.stringify(lockModule)};
const dir = ${JSON.stringify(dir)};
const cap = Number(process.argv[2]);
const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, admitWaitMs: 200 }, capOf: () => cap });
const check = () => {
  const held = readdirSync(dir).filter((n) => /^o1\.ui\.slot(\.\d+)?$/.test(n)).map((n) => {
    try { return JSON.parse(readFileSync(join(dir, n), "utf-8")).cap ?? 1; } catch { return 1; }
  });
  if (held.includes(1) && held.length > 1) appendFileSync(join(dir, "VIOLATION"), "cap " + cap + " saw caps " + held.join(",") + "\n");
};
let got = 0;
for (let i = 0; i < 150; i++) {
  if (i % 15 === 0) writeFileSync(join(dir, "o1.ui.slot.admit.crashed-" + process.pid + "-" + i), JSON.stringify({ pid: 4194303, host: hostname(), reg: "x", nonce: "c" + i }));
  const leases = [];
  for (let k = 0; k < (cap > 1 ? 2 : 1); k++) {
    try {
      leases.push(locks.acquire({ org: "o1", plane: "ui", type: "race" }));
      got++;
      check();
    } catch (e) {
      if (!(e instanceof OperationBlockedError)) throw e;
    }
  }
  for (const l of leases) l.release();
  // A breath between runs, as real runs have minutes between them: without it the wide process re-takes the pool
  // in microseconds and the narrow one may never find it empty — a starvation of this loop, not of the rule.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
}
console.log("granted", got);
`,
  );
  const run = (cap: number) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx", child, String(cap)], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code, out }));
    });
  const [wide, narrow] = await Promise.all([run(3), run(1)]);
  assert.equal(wide.code, 0, wide.out);
  assert.equal(narrow.code, 0, narrow.out);
  assert.equal(existsSync(join(dir, "VIOLATION")) ? readFileSync(join(dir, "VIOLATION"), "utf-8") : "", "", "a cap-1 holder was never joined");
  const granted = (o: string) => Number(/granted (\d+)/.exec(o)?.[1] ?? 0);
  assert.ok(granted(wide.out) > 0 && granted(narrow.out) > 0, `both made progress (${granted(wide.out)} / ${granted(narrow.out)})`);
});

test("registries — two in ONE process never delete each other's live claims as orphans", () => {
  const dir = slotDir();
  const a = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir } });
  const b = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir } });
  const held = a.acquire({ org: "o1", plane: "ui", type: "server run" });
  assert.throws(() => b.acquire({ org: "o1", plane: "ui", type: "helper run" }), OperationBlockedError, "b counts a's claim");
  assert.ok(existsSync(join(dir, "o1.ui.slot")), "and did not remove it as its own orphan");
  held.release();
  b.acquire({ org: "o1", plane: "ui", type: "helper run" }).release();
});

test("withExclusive — held for the whole of fn, re-entrant inside it, and others wait until it settles", async () => {
  const locks = new OperationLocks(DEFAULT_CAPS, { capOf: capThree });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let insideSaw = false;
  let nested = false;
  const first = locks.withExclusive({ org: "o1", plane: "ui", type: "persona run", exclusive: "Login As" }, async () => {
    insideSaw = locks.holdsExclusive("o1", "ui");
    // Re-entrant: nested work for the same pool runs at once instead of waiting for its own holder.
    await locks.withExclusive({ org: "o1", plane: "ui", type: "re-mint", exclusive: "Login As" }, async () => {
      nested = true;
    });
    await gate;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(insideSaw && nested, "inside, the hold is visible and nesting does not wait");
  assert.equal(locks.holdsExclusive("o1", "ui"), false, "outside fn's context it is not held");
  let secondRan = false;
  const second = locks.withExclusive({ org: "o1", plane: "ui", type: "another persona run", exclusive: "Login As" }, async () => {
    secondRan = true;
  });
  assert.throws(() => locks.acquire({ org: "o1", plane: "ui", type: "own-user run" }), OperationBlockedError, "nothing beside it");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(secondRan, false, "a second exclusive waits for the first to settle");
  release();
  await first;
  await second;
  assert.equal(secondRan, true);
  assert.deepEqual(locks.status(), [], "every hold released");
});

// ══════════════════════════════════════════════════════════
// ── Review: a stale claim is reclaimed only under admission, and only the generation that was read ──
// ══════════════════════════════════════════════════════════
//
// The defect: any reader — `status()` and `canAcquire()` included — removed a stale claim by its PATHNAME after
// reading it. Between the read and the unlink another process could reclaim the same claim and take the slot; the
// first then deleted the new, live claim. "Another process" is, as above, a file written exactly as it would
// write it: a dead pid is a crashed holder, `otherPid` a live one. Nothing here uses a timer or a second process.

const deadPid = 2 ** 22 + 12345;
const slot0 = (dir: string) => join(dir, "o1.ui.slot");
const tombs = (dir: string) => readdirSync(dir).filter((n) => n.includes(".reclaim."));
/** Identity of the file at a path: its inode and the instant its links last changed — a moved file shows in the second. */
const identity = (file: string) => {
  const st = statSync(file, { bigint: true });
  return `${st.ino}@${st.ctimeNs}`;
};
const crossAt = (dir: string) => new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir, admitWaitMs: 30 } });

test("stale claim — status(), canAcquire() and queued() only READ: the file stays, byte for byte", () => {
  const old = new Date(Date.now() - 5 * 60 * 1000);
  const cases: Array<[string, (file: string) => void]> = [
    ["a crashed holder's claim", (file) => plantSlot(dirOf(file), "o1.ui.slot", { pid: deadPid, cap: 1, gen: "g1" })],
    [
      "an old unreadable file",
      (file) => {
        writeFileSync(file, "{ torn");
        utimesSync(file, old, old);
      },
    ],
  ];
  for (const [what, plant] of cases) {
    const dir = slotDir();
    const file = slot0(dir);
    plant(file);
    const before = readFileSync(file);
    const was = identity(file);
    const locks = crossAt(dir);
    assert.equal(locks.canAcquire("o1", "ui"), true, `${what}: nobody holds the plane, and the query says so`);
    assert.deepEqual(locks.status(), [], `${what}: a stale claim is not a running operation`);
    assert.deepEqual(locks.queued(), []);
    assert.equal(locks.canAcquire("o1", "ui"), true);
    assert.ok(existsSync(file), `${what}: a query removed the file`);
    assert.deepEqual(readFileSync(file), before, `${what}: a query rewrote the file`);
    assert.equal(identity(file), was, `${what}: a query moved the file`);
    assert.deepEqual(readdirSync(dir), ["o1.ui.slot"], `${what}: a query left nothing else behind`);
  }
});

function dirOf(file: string): string {
  return join(file, "..");
}

test("stale claim — the reviewer's interleaving: stale read → another process's NEW claim → the old reader continues; the live claim survives", () => {
  const dir = slotDir();
  const file = slot0(dir);
  const a = crossAt(dir);
  // A reads the crashed holder's claim, generation G1 …
  plantSlot(dir, "o1.ui.slot", { pid: deadPid, cap: 1, gen: "g1" });
  const g1 = readSlotClaim(file);
  assert.ok(g1, "A read G1");
  // … then process B reclaims G1 and takes the slot: live claim G2, at the same pathname …
  unlinkSync(file);
  plantSlot(dir, "o1.ui.slot", { pid: otherPid, cap: 1, gen: "g2" });
  const g2 = readFileSync(file);
  const was = identity(file);
  // … and A continues its reclamation step with what it read. Its staleness judgement is forced to "still stale",
  // so the only thing between A and B's claim is the generation.
  assert.equal(reclaimSlotClaim(g1, () => true), false, "A removed nothing: what is there is not the claim it read");
  assert.deepEqual(readFileSync(file), g2, "G2 is on disk, unchanged");
  assert.equal(identity(file), was, "G2 was never even moved aside");
  // A's admission, run for real over the same directory: it does not get the slot either.
  assert.throws(() => a.acquire({ org: "o1", plane: "ui", type: "A's run" }), OperationBlockedError, "A is not admitted beside B");
  assert.deepEqual(readFileSync(file), g2, "and G2 is still B's, byte for byte");
  assert.equal(identity(file), was);
  assert.deepEqual(tombs(dir), [], "nothing was left behind");
});

test("stale claim — a new claim that lands AFTER the re-read is taken out and put straight back, never deleted", () => {
  // Only a writer outside admission can do this (see the residue stated at the mechanism). The removal renames the
  // slot to a unique name and reads what it took: not the generation it was handed → the claim goes back.
  const dir = slotDir();
  const file = slot0(dir);
  plantSlot(dir, "o1.ui.slot", { pid: deadPid, cap: 1, gen: "g1" });
  const g1 = readSlotClaim(file);
  assert.ok(g1);
  let g2: Buffer | undefined;
  const removed = reclaimSlotClaim(g1, () => {
    // Runs between the re-read (which saw G1) and the removal: B's claim lands exactly here.
    unlinkSync(file);
    plantSlot(dir, "o1.ui.slot", { pid: otherPid, cap: 1, gen: "g2" });
    g2 = readFileSync(file);
    return true;
  });
  assert.ok(g2, "the hook ran inside the step");
  assert.equal(removed, false, "A did not reclaim anything");
  assert.deepEqual(readFileSync(file), g2, "G2 is back at its slot, unchanged");
  assert.deepEqual(tombs(dir), [], "and no tomb is left");
  assert.throws(() => crossAt(dir).acquire({ org: "o1", plane: "ui", type: "A's run" }), OperationBlockedError, "A is not admitted beside B");
});

test("stale claim — with nobody racing, an ADMISSION reclaims it and then holds the slot", () => {
  const dir = slotDir();
  const file = slot0(dir);
  plantSlot(dir, "o1.ui.slot", { pid: deadPid, cap: 1, gen: "g1" });
  const locks = crossAt(dir);
  const lease = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  const slot = JSON.parse(readFileSync(file, "utf-8")) as { pid: number; gen?: string };
  assert.equal(slot.pid, process.pid, "the slot is ours");
  assert.ok(slot.gen && slot.gen !== "g1", "and it is a new generation, with its own token");
  assert.deepEqual(readdirSync(dir), ["o1.ui.slot"], "the crash's claim is gone — no tomb, no marker");
  assert.throws(() => crossAt(dir).acquire({ org: "o1", plane: "ui", type: "second" }), OperationBlockedError, "and it holds");
  lease.release();
  assert.deepEqual(readdirSync(dir), [], "release removes our own claim");
});

test("stale claim — reclamation refuses to run outside its pool's admission", () => {
  const dir = slotDir();
  plantSlot(dir, "o1.ui.slot", { pid: deadPid, cap: 1, gen: "g1" });
  const before = readFileSync(slot0(dir));
  const locks = crossAt(dir) as unknown as { reclaimStale: (org: string, plane: "ui") => void };
  assert.throws(() => locks.reclaimStale("o1", "ui"), /only inside its pool's admission/);
  assert.deepEqual(readFileSync(slot0(dir)), before, "nothing was touched");
});

test("tomb — a dead reclaimer's leftover never blocks admission, and sweeping it cannot remove a live claim", () => {
  // 1. The reclaimer died after moving a STALE claim aside; meanwhile another process holds slot 0 of a cap-3 org.
  //    An admission sweeps the tomb by its own unique name; the live claim in the slot is not touched.
  const dir = slotDir();
  const file = slot0(dir);
  plantSlot(dir, "o1.ui.slot.reclaim.dead-1", { pid: deadPid, cap: 3, gen: "g1" });
  plantSlot(dir, "o1.ui.slot", { pid: otherPid, cap: 3, gen: "g2" });
  const g2 = readFileSync(file);
  const was = identity(file);
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir }, capOf: capThree });
  assert.equal(locks.canAcquire("o1", "ui"), true);
  assert.equal(locks.status().length, 1);
  assert.deepEqual(readdirSync(dir).sort(), ["o1.ui.slot", "o1.ui.slot.reclaim.dead-1"], "a query sweeps nothing");
  const beside = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  assert.deepEqual(readdirSync(dir).sort(), ["o1.ui.slot", "o1.ui.slot.1"], "the admission swept the tomb and took the next slot");
  assert.deepEqual(readFileSync(file), g2, "the live claim is unchanged");
  assert.equal(identity(file), was, "and was never moved");
  beside.release();

  // 2. Alone, a stale tomb does not hold the plane for a moment.
  const dir2 = slotDir();
  plantSlot(dir2, "o1.ui.slot.reclaim.dead-2", { pid: deadPid, cap: 1, gen: "g1" });
  const lease = crossAt(dir2).acquire({ org: "o1", plane: "ui", type: "ui run" });
  assert.deepEqual(readdirSync(dir2), ["o1.ui.slot"], "admitted, and the tomb is gone");
  lease.release();

  // 3. The reclaimer died holding a LIVE claim it had moved aside by mistake. The sweep does not unlink it: it goes
  //    back to its slot, same bytes, and counts again.
  const dir3 = slotDir();
  plantSlot(dir3, "o1.ui.slot.reclaim.dead-3", { pid: otherPid, cap: 1, gen: "g2" });
  const live = readFileSync(join(dir3, "o1.ui.slot.reclaim.dead-3"));
  assert.throws(() => crossAt(dir3).acquire({ org: "o1", plane: "ui", type: "ui run" }), OperationBlockedError, "the live claim counts again");
  assert.deepEqual(readdirSync(dir3), ["o1.ui.slot"], "it is back at its slot and the tomb is gone");
  assert.deepEqual(readFileSync(slot0(dir3)), live, "byte for byte");

  // 4. … and if its slot has been taken meanwhile, neither claim is destroyed: the slot's holder stays, the tomb waits.
  const dir4 = slotDir();
  plantSlot(dir4, "o1.ui.slot.reclaim.dead-4", { pid: otherPid, cap: 3, gen: "g2" });
  const moved = readFileSync(join(dir4, "o1.ui.slot.reclaim.dead-4"));
  plantSlot(dir4, "o1.ui.slot", { pid: otherPid, cap: 3, gen: "g3" });
  const g3 = readFileSync(slot0(dir4));
  const wide = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir4 }, capOf: capThree });
  const next = wide.acquire({ org: "o1", plane: "ui", type: "ui run" });
  assert.deepEqual(readdirSync(dir4).sort(), ["o1.ui.slot", "o1.ui.slot.1", "o1.ui.slot.reclaim.dead-4"], "an admission ran over it");
  assert.deepEqual(readFileSync(slot0(dir4)), g3, "the slot's holder is unchanged");
  assert.deepEqual(readFileSync(join(dir4, "o1.ui.slot.reclaim.dead-4")), moved, "and the other live claim was not unlinked");
  next.release();
});

test("tomb — one of slot N belongs to slot N, and another pool's is not this pool's to sweep", () => {
  const dir = slotDir();
  plantSlot(dir, "o1.ui.slot.2.reclaim.dead", { pid: otherPid, cap: 3, gen: "g2" });
  plantSlot(dir, "o10.ui.slot.reclaim.dead", { pid: deadPid, cap: 1, gen: "gx" });
  const locks = new OperationLocks(DEFAULT_CAPS, { crossProcess: { dirFor: () => dir }, capOf: capThree });
  const lease = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  assert.deepEqual(readdirSync(dir).sort(), ["o1.ui.slot", "o1.ui.slot.2", "o10.ui.slot.reclaim.dead"]);
  lease.release();
});

test("release — removes the lease's OWN generation only, never a later claim at the same pathname", () => {
  const dir = slotDir();
  const file = slot0(dir);
  const locks = crossAt(dir);
  const lease = locks.acquire({ org: "o1", plane: "ui", type: "ui run" });
  // The same registry's claim, another generation: what a later lease at this index would have written.
  const later = JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf-8")) as object), gen: "a-later-claim" });
  writeFileSync(file, later);
  lease.release();
  assert.equal(readFileSync(file, "utf-8"), later, "the release left the other generation alone");
});
