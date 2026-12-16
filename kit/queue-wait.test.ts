// Unit tests of waiting in the queue (kit/queue-wait.ts), with a fake machine: the queue is a map, signals are called
// by the test, sleeping is immediate. The review's case first: a Ctrl-C during an attempt that is then refused at
// admission must not be forgotten; no second attempt is launched.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { StopSignal } from "./library";
import { claimEntry, type QueueEntry } from "./queue";
import { waitInQueue, type WaitDeps } from "./queue-wait";
import type { Turn } from "./slots";

const OWNER = { pid: 4242, start: "Fri Dec  4 10:00:00 2026", by: "cli" as const };

/** A fake machine. `turns`: what each turn answers in order ("wait" or "claim"); the last one repeats. */
function machine(turns: ("wait" | "claim")[]) {
  const q = new Map<string, QueueEntry>();
  let stop: ((s: StopSignal) => void) | undefined;
  let n = 0;
  const log: string[] = [];
  const d: WaitDeps = {
    owner: OWNER,
    join: (e) => void q.set(e.id, e),
    turn: (id): Turn => {
      const e = q.get(id);
      if (!e) return { gone: true };
      const what = turns[Math.min(n++, turns.length - 1)];
      if (what === "wait") return { waiting: { position: 1, ahead: 0, why: "the org has no room for it yet" } };
      const c = claimEntry(e, OWNER, new Date(), `a${n}`);
      q.set(id, c);
      return { claimed: c };
    },
    child: () => {},
    entry: (id) => q.get(id) ?? null,
    remove: (id) => void q.delete(id),
    onStop: (h) => {
      stop = h;
      return () => void (stop = undefined);
    },
    sleep: async () => {},
    log: (l) => void log.push(l),
    pollMs: 0,
  };
  /** The work's admission refused it: the entry goes back to queued (what takeSlot does). */
  const requeue = (): void => {
    for (const [id, e] of q) {
      const { claim: _c, ...rest } = e;
      q.set(id, { ...rest, state: "queued" });
    }
  };
  return { d, q, signal: (s: StopSignal) => stop?.(s), requeue, log, installed: () => !!stop };
}

const O = { test: "t", kind: "run" as const, alone: false, command: ["test:run", "t"] };

test("queue wait — a stop during an attempt that is then refused at admission: no second launch, stopped, the entry removed", async () => {
  const m = machine(["claim"]);
  let attempts = 0;
  const r = await waitInQueue("org", O, async () => {
    attempts++;
    m.signal("SIGTERM");
    m.requeue();
    return 2;
  }, m.d);
  assert.equal(attempts, 1);
  assert.deepEqual(r, { stopped: 143 });
  assert.equal(m.q.size, 0);
  assert.equal(m.installed(), false, "the signal handler is removed");
  assert.ok(m.log.some((l) => /after an attempt refused at admission/.test(l)));
});

test("queue wait — refused at admission with no stop: it waits again and the next attempt runs", async () => {
  const m = machine(["claim", "wait", "claim"]);
  let attempts = 0;
  const r = await waitInQueue("org", O, async () => {
    attempts++;
    if (attempts === 1) m.requeue();
    return attempts;
  }, m.d);
  assert.equal(attempts, 2);
  assert.deepEqual(r, { ok: 2 });
  assert.equal(m.q.size, 0);
});

test("queue wait — a stop while waiting starts nothing (Ctrl-C: 130); the entry is removed", async () => {
  const m = machine(["wait"]);
  let attempts = 0;
  m.d.sleep = async () => m.signal("SIGINT");
  const r = await waitInQueue("org", O, async () => ++attempts, m.d);
  assert.equal(attempts, 0);
  assert.deepEqual(r, { stopped: 130 });
  assert.equal(m.q.size, 0);
});

test("queue wait — an attempt that is not requeued is the result, whatever it returned; the ticket names the entry and the claim", async () => {
  const m = machine(["claim"]);
  let ticket = "";
  const r = await waitInQueue("org", O, async (l) => {
    ticket = l.ticket;
    return "done";
  }, m.d);
  assert.deepEqual(r, { ok: "done" });
  assert.match(ticket, /^\d{8}T\d+Z-[0-9a-f]+:a1$/);
});
