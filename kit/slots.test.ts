// Unit tests of the slot keeper: who may start on an org, without an org. Every file is written under a folder of
// this run's own in the system's temporary folder (`QA_KIT_SLOTS_DIR`, inherited by the child processes), never
// beside the slots of real runs; each case also works in an org name of its own. The "other session" is this
// test's parent process, which is alive for as long as the test runs.
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { REPO_ROOT } from "./manifest";
import { claimEntry, newEntry, PLAIN_TAKER, processStart, readQueue, selfProcess, ticketOf, writeEntry, type ProcessId, type QueueEntry } from "./queue";
import { lockForTests, type LockSelf, plainTakerForTests, queueChild, queueEntry, queueJoin, queueList, queueRemove, queueTurn, slotHolders, takeSlot } from "./slots";

const SLOTS = mkdtempSync(join(tmpdir(), "slots-unit-"));
process.env["QA_KIT_SLOTS_DIR"] = SLOTS;
after(() => rmSync(SLOTS, { recursive: true, force: true }));

const orgOf = (name: string): string => `unit-test-${name}-${process.pid}`;
const dirOf = (org: string): string => join(SLOTS, org);
function other(org: string, holder: { test: string; kind: "run" | "explore" | "proof"; alone?: boolean; uncounted?: boolean }, pid = process.ppid): void {
  mkdirSync(dirOf(org), { recursive: true });
  writeFileSync(join(dirOf(org), `${pid}.json`), JSON.stringify({ pid, since: new Date().toISOString(), ...holder }));
}
function held<T>(fn: () => T): T {
  process.env["QA_KIT_SLOT_HELD"] = "1";
  try {
    return fn();
  } finally {
    delete process.env["QA_KIT_SLOT_HELD"];
  }
}
/** The pid of a process that has ended: a child run to its end. */
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid!;

test("slots — an org with no cap of its own takes one session; the second is refused and leaves nothing behind", () => {
  const org = orgOf("cap");
  try {
    other(org, { test: "a", kind: "run" });
    assert.throws(() => takeSlot(org, { test: "b", kind: "run" }), /its cap is 1/);
    assert.deepEqual(slotHolders(org).map((h) => h.test), ["a"]);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — a replay of a proof that needs the org to itself is refused beside another session, though it is outside the count", () => {
  const org = orgOf("held-alone");
  try {
    other(org, { test: "a", kind: "run" });
    assert.throws(() => held(() => takeSlot(org, { test: "b", kind: "run", alone: true })), /to itself to start/);
    assert.deepEqual(slotHolders(org).map((h) => h.test), ["a"]);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — the same replay starts beside its own proof, is alone until it shares, and blocks a newcomer meanwhile", () => {
  const org = orgOf("held-own");
  try {
    other(org, { test: "b", kind: "proof" });
    const slot = held(() => takeSlot(org, { test: "b", kind: "run", alone: true }));
    assert.equal(slotHolders(org).find((h) => h.pid === process.pid)?.alone, true);
    assert.equal(slotHolders(org).find((h) => h.pid === process.pid)?.uncounted, true);
    slot.share();
    assert.equal(slotHolders(org).find((h) => h.pid === process.pid)?.alone, undefined);
    slot.release();
    assert.deepEqual(slotHolders(org).map((h) => h.kind), ["proof"]);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — a session that is alone, counted or not, stops every newcomer", () => {
  const org = orgOf("alone-uncounted");
  try {
    other(org, { test: "a", kind: "run", alone: true, uncounted: true });
    assert.throws(() => takeSlot(org, { test: "b", kind: "run" }), /to itself/);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

// ── Several processes at once (2026-12-03: two holders were admitted at a cap of one) ──
//
// Real child processes take a slot on one org at the same instant. Made reliable, not lucky: each child loads the
// code first and says "ready"; only then the parent names a moment 40 ms ahead, and every child spins on the clock
// until it, so all of them call takeSlot within the same millisecond or so. The assertion does not depend on how
// close they come: whatever the interleaving, exactly one may be admitted, and every other must be refused by the
// cap (not by a lock that timed out). The admitted child keeps its slot until all have answered, so a refusal is
// never a slot already given back. The org is unknown to the engagement, so its cap is the default of one: a cap
// of three would need an org config, which is read from the engagement's folder and is not written by a test.

const CHILD = `
import { createInterface } from "node:readline";
import { takeSlot } from ${JSON.stringify(join(REPO_ROOT, "kit", "slots.ts"))};
const [org, name] = process.argv.slice(2);
let slot = null;
const out = (s) => process.stdout.write(s + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const [cmd, round, at] = line.split(" ");
  if (cmd === "go") {
    while (Date.now() < Number(at)) {}
    try { slot = takeSlot(org, { test: name, kind: "run" }); out(round + " admitted"); }
    catch (e) { out(round + " refused " + JSON.stringify(String(e.message).slice(0, 200))); }
  } else if (cmd === "end") {
    slot?.release(); slot = null; out(round + " done");
  }
}).on("close", () => process.exit(0));
out("ready");
`;

interface Child {
  send(line: string): void;
  next(): Promise<string>;
  /** Close its input: the child exits, giving back any slot it holds. */
  close(): void;
  done: Promise<number | null>;
}

function startChild(script: string, org: string, name: string): Child {
  const env = { ...process.env };
  delete env["QA_KIT_SLOT_HELD"];
  const p = spawn(process.execPath, ["--import", "tsx", script, org, name], { cwd: REPO_ROOT, env, stdio: ["pipe", "pipe", "inherit"] });
  const lines: string[] = [];
  const waiting: ((l: string) => void)[] = [];
  const take = (l: string): unknown => (waiting.length ? waiting.shift()!(l) : lines.push(l));
  createInterface({ input: p.stdout! }).on("line", take);
  // A child that dies answers "exit": the test fails on it instead of waiting for a line that never comes.
  p.on("exit", (code) => {
    for (let i = waiting.length; i > 0; i--) take(`exit ${code}`);
  });
  return {
    send: (line) => p.stdin!.write(line + "\n"),
    close: () => p.stdin!.end(),
    next: () => (lines.length ? Promise.resolve(lines.shift()!) : new Promise((r) => waiting.push(r))),
    done: new Promise((r) => p.on("exit", r)),
  };
}

test("slots — eight processes start on one org at the same instant, forty times: exactly one is admitted each time", { timeout: 60_000 }, async () => {
  const org = orgOf("race");
  const tmp = mkdtempSync(join(tmpdir(), "slots-race-"));
  const script = join(tmp, "child.mts");
  writeFileSync(script, CHILD);
  const children = Array.from({ length: 8 }, (_, i) => startChild(script, org, `c${i}`));
  try {
    for (const c of children) assert.equal(await c.next(), "ready");
    for (let round = 1; round <= 40; round++) {
      const at = Date.now() + 40;
      for (const c of children) c.send(`go ${round} ${at}`);
      const answers = await Promise.all(children.map((c) => c.next()));
      const admitted = answers.filter((a) => a === `${round} admitted`);
      assert.equal(admitted.length, 1, `round ${round}: ${answers.join(" | ")}`);
      for (const a of answers.filter((x) => x !== `${round} admitted`)) assert.match(a, /^\d+ refused .*its cap is 1/, `round ${round}: ${a}`);
      assert.equal(slotHolders(org).length, 1);
      for (const c of children) c.send(`end ${round}`);
      for (const c of children) assert.equal(await c.next(), `${round} done`);
      assert.deepEqual(readdirSync(dirOf(org)), [], `round ${round}: the folder holds no slot, lock or work file once all have let go`);
    }
  } finally {
    for (const c of children) c.close();
    await Promise.all(children.map((c) => c.done));
    rmSync(tmp, { recursive: true, force: true });
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — a lock left by a process that died holding it is taken over at once", () => {
  const org = orgOf("dead-lock");
  try {
    mkdirSync(dirOf(org), { recursive: true });
    const dead = deadPid();
    writeFileSync(join(dirOf(org), ".lock"), `${dead} 0123abcd`);
    writeFileSync(join(dirOf(org), `.${dead}.0123abcd.tmp`), `${dead} 0123abcd`); // its work file, left too
    const started = Date.now();
    const slot = takeSlot(org, { test: "a", kind: "run" });
    assert.ok(Date.now() - started < 1_000, "taken over, not waited out");
    assert.deepEqual(readdirSync(dirOf(org)), [`${process.pid}.json`]);
    slot.release();
    assert.deepEqual(readdirSync(dirOf(org)), []);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — a holder file that does not parse is not deleted while its process lives, is counted, and crashes nobody", () => {
  const org = orgOf("half-written");
  try {
    mkdirSync(dirOf(org), { recursive: true });
    const half = join(dirOf(org), `${process.ppid}.json`);
    writeFileSync(half, `{"pid":${process.ppid},"test":"a","ki`);
    assert.deepEqual(slotHolders(org).map((h) => h.pid), [process.ppid]);
    assert.throws(() => takeSlot(org, { test: "b", kind: "run" }), /its cap is 1/);
    assert.deepEqual(readdirSync(dirOf(org)), [`${process.ppid}.json`], "the live process's file is still there");
    // The same file of a process that has ended is cleared.
    const dead = deadPid();
    writeFileSync(join(dirOf(org), `${dead}.json`), `{"pid":${dead},"te`);
    rmSync(half);
    assert.deepEqual(slotHolders(org), []);
    assert.deepEqual(readdirSync(dirOf(org)), []);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — a replay whose proof has died takes a counted slot, and is refused when the cap is full", () => {
  const org = orgOf("held-orphan");
  try {
    other(org, { test: "b", kind: "proof" }, deadPid());
    const slot = held(() => takeSlot(org, { test: "b", kind: "run" }));
    assert.deepEqual(slotHolders(org).map((h) => [h.pid, h.uncounted]), [[process.pid, undefined]], "counted, and the dead proof's file is gone");
    slot.release();
    other(org, { test: "a", kind: "run" });
    assert.throws(() => held(() => takeSlot(org, { test: "b", kind: "run" })), /its cap is 1/);
    // A live proof of another test does not carry this replay either.
    rmSync(dirOf(org), { recursive: true, force: true });
    other(org, { test: "a", kind: "proof" });
    assert.throws(() => held(() => takeSlot(org, { test: "b", kind: "run" })), /its cap is 1/);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

// ── Taking over a dead owner's lock (2026-12-03: a review drove two owners into the lock) ──
//
// The older takeover moved the lock aside to look at it. Two takers saw a dead owner's lock; A broke it and took the
// lock; B, still breaking the dead one, moved A's NEW lock aside; C took the lock in that instant; B's restore met C's
// lock and deleted A's: A and C both owned it. The test below plays takers inside one process with pids of their own
// and stops the first at every step of its way, there starting a second taker, and at every later step (in whichever
// taker is then running) a third: every order of those steps is driven, none by timing. A taker that would have to
// wait gives up instead. Run against the older code it found two owners in 4 orders of the first 780.

class GiveUp extends Error {}
const FAKE = 4_000_000; // pids no system gives out: never a real process
const claimOf = (target: string, content: string): string => `${target}~${createHash("sha256").update(content).digest("hex").slice(0, 16)}`;
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

function interleavings(o: { start: (dir: string) => void; takers: number; steps: number }): { scenarios: number; bad: string[] } {
  const bad: string[] = [];
  let scenarios = 0;
  const plans: number[][] = [];
  const pick = (from: number, left: number, got: number[]): void => {
    if (!left) return void plans.push(got);
    for (let s = from; s < o.steps; s++) pick(s + 1, left - 1, [...got, s]);
  };
  pick(0, o.takers - 1, []);
  for (const at of plans) {
    const dir = mkdtempSync(join(SLOTS, "lock-"));
    try {
      o.start(dir);
      const owners: { pid: number; token: string }[] = [];
      const plan = new Map(at.map((s, i) => [s, FAKE + 2 + i]));
      let n = 0;
      const self = (pid: number): LockSelf => ({
        pid,
        alive: (p) => p > FAKE && p <= FAKE + 1 + o.takers,
        pause: () => {
          throw new GiveUp();
        },
        step: () => {
          const who = plan.get(n++);
          if (who) run(who);
        },
      });
      const run = (pid: number): void => {
        try {
          owners.push({ pid, token: lockForTests.acquire("o", dir, self(pid)) });
        } catch (e) {
          if (!(e instanceof GiveUp)) throw e;
        }
      };
      run(FAKE + 1);
      scenarios++;
      let lock: string | null = null;
      try {
        lock = readFileSync(join(dir, ".lock"), "utf8");
      } catch {
        /* no lock left: nobody may believe it owns one */
      }
      if (owners.length > 1) bad.push(`steps ${at.join(",")}: owners ${owners.map((w) => w.pid).join(" ")}`);
      else if (owners.length === 1 && lock !== owners[0]!.token) bad.push(`steps ${at.join(",")}: the owner's lock is gone (${lock})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { scenarios, bad };
}

test("slots — a dead owner's lock taken over by takers in every order of their steps: never two owners, never an owner's lock removed", () => {
  const dead = `${FAKE} 0123456789ab`;
  const runs = [
    // the owner died holding the lock
    { start: (dir: string) => writeFileSync(join(dir, ".lock"), dead), takers: 3, steps: 40 },
    { start: (dir: string) => writeFileSync(join(dir, ".lock"), dead), takers: 4, steps: 18 },
    // ... and a breaker died after claiming it, before removing it
    {
      start: (dir: string) => {
        writeFileSync(join(dir, ".lock"), dead);
        writeFileSync(join(dir, claimOf(".lock", dead)), `${FAKE + 100} 0a0a0a0a0a0a`);
      },
      takers: 3,
      steps: 40,
    },
  ];
  for (const r of runs) {
    const { scenarios, bad } = interleavings(r);
    assert.ok(scenarios > 400, `${scenarios} orders driven`);
    assert.deepEqual(bad, [], `${bad.length} of ${scenarios} orders went wrong`);
  }
});

test("slots — a live owner's lock is never broken, however old; a live breaker's claim is waited for, not broken", () => {
  const dir = mkdtempSync(join(SLOTS, "lock-"));
  try {
    const lock = join(dir, ".lock");
    const owner = `${process.ppid} 0123456789ab`;
    writeFileSync(lock, owner);
    const dayAgo = new Date(Date.now() - 86_400_000);
    utimesSync(lock, dayAgo, dayAgo);
    let waits = 0;
    const self: LockSelf = {
      pid: process.pid,
      alive: isAlive,
      pause: () => {
        if (++waits > 20) throw new GiveUp();
      },
    };
    assert.throws(() => lockForTests.acquire("o", dir, self), GiveUp);
    assert.equal(readFileSync(lock, "utf8"), owner, "the old lock of a live process is still its own");
    assert.deepEqual(readdirSync(dir), [".lock"]);
    // A dead owner's lock with a live breaker's claim on it: the breaker is at work; nobody else removes the lock.
    const dead = `${deadPid()} 0123456789ab`;
    writeFileSync(lock, dead);
    const claim = claimOf(".lock", dead);
    writeFileSync(join(dir, claim), `${process.ppid} 0a0a0a0a0a0a`);
    waits = 0;
    assert.throws(() => lockForTests.acquire("o", dir, self), GiveUp);
    assert.equal(readFileSync(lock, "utf8"), dead);
    assert.deepEqual(readdirSync(dir).sort(), [".lock", claim].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slots — a breaker that died after claiming a dead lock does not block anyone, and leftover claims are cleared", () => {
  const org = orgOf("dead-breaker");
  try {
    mkdirSync(dirOf(org), { recursive: true });
    const dead = `${deadPid()} 0123456789ab`;
    writeFileSync(join(dirOf(org), ".lock"), dead);
    writeFileSync(join(dirOf(org), claimOf(".lock", dead)), `${deadPid()} 0a0a0a0a0a0a`);
    const started = Date.now();
    const slot = takeSlot(org, { test: "a", kind: "run" });
    assert.ok(Date.now() - started < 1_000, "taken over, not waited out");
    assert.deepEqual(readdirSync(dirOf(org)), [`${process.pid}.json`]);
    slot.release();
    // A claim whose lock is gone, or holds another content, is a leftover: whoever lists removes it.
    writeFileSync(join(dirOf(org), claimOf(".lock", "1 ffffffffffff")), `${process.ppid} 0a0a0a0a0a0a`);
    writeFileSync(join(dirOf(org), ".lock"), `${process.ppid} 0123456789ab`);
    writeFileSync(join(dirOf(org), claimOf(".lock", "2 eeeeeeeeeeee")), `${process.ppid} 0a0a0a0a0a0a`);
    assert.deepEqual(slotHolders(org), []);
    assert.deepEqual(readdirSync(dirOf(org)), [".lock"]);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — six processes race for a lock left by a dead owner, thirty times: exactly one is admitted each time, nothing is left", { timeout: 120_000 }, async () => {
  const org = orgOf("race-dead");
  const tmp = mkdtempSync(join(tmpdir(), "slots-race-"));
  const script = join(tmp, "child.mts");
  writeFileSync(script, CHILD);
  const children = Array.from({ length: 6 }, (_, i) => startChild(script, org, `c${i}`));
  try {
    for (const c of children) assert.equal(await c.next(), "ready");
    for (let round = 1; round <= 30; round++) {
      mkdirSync(dirOf(org), { recursive: true });
      const dead = `${deadPid()} ${round.toString(16).padStart(12, "0")}`;
      writeFileSync(join(dirOf(org), ".lock"), dead);
      // Every third round a breaker also died after claiming it.
      if (round % 3 === 0) writeFileSync(join(dirOf(org), claimOf(".lock", dead)), `${deadPid()} 0a0a0a0a0a0a`);
      const at = Date.now() + 40;
      for (const c of children) c.send(`go ${round} ${at}`);
      const answers = await Promise.all(children.map((c) => c.next()));
      const admitted = answers.filter((a) => a === `${round} admitted`);
      assert.equal(admitted.length, 1, `round ${round}: ${answers.join(" | ")}`);
      for (const a of answers.filter((x) => x !== `${round} admitted`)) assert.match(a, /^\d+ refused .*its cap is 1/, `round ${round}: ${a}`);
      assert.equal(slotHolders(org).length, 1);
      for (const c of children) c.send(`end ${round}`);
      for (const c of children) assert.equal(await c.next(), `${round} done`);
      assert.deepEqual(readdirSync(dirOf(org)), [], `round ${round}: the folder holds no slot, lock, claim or work file once all have let go`);
    }
  } finally {
    for (const c of children) c.close();
    await Promise.all(children.map((c) => c.done));
    rmSync(tmp, { recursive: true, force: true });
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — a replay outside the count whose proof has died is counted by the next admission and listed as counted", async () => {
  const org = orgOf("held-proof-died");
  const proof = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const gone = new Promise((r) => proof.on("exit", r));
  try {
    other(org, { test: "b", kind: "proof" }, proof.pid!);
    other(org, { test: "b", kind: "run", uncounted: true }); // the replay: this test's parent, alive
    assert.equal(slotHolders(org).length, 2);
    assert.equal(slotHolders(org).find((h) => h.kind === "run")?.uncounted, true, "outside the count while its proof lives");
    proof.kill("SIGKILL");
    await gone;
    const listed = slotHolders(org);
    assert.deepEqual(listed.map((h) => [h.pid, h.kind, h.uncounted]), [[process.ppid, "run", undefined]], "the proof is gone and the replay is listed as counted");
    assert.throws(() => takeSlot(org, { test: "a", kind: "run" }), /already has 1 session\(s\) at work and its cap is 1/);
    assert.throws(() => takeSlot(org, { test: "b", kind: "run" }), /test b is already being worked on/);
    assert.equal(JSON.parse(readFileSync(join(dirOf(org), `${process.ppid}.json`), "utf8")).uncounted, true, "its file is not rewritten");
  } finally {
    proof.kill("SIGKILL");
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — one process takes and gives back a slot many times: no file, lock or exit listener is left, and share after release does not bring it back", () => {
  const org = orgOf("repeat");
  const listeners = process.listenerCount("exit");
  try {
    const started = Date.now();
    for (let i = 0; i < 200; i++) {
      const slot = takeSlot(org, { test: "a", kind: "run", alone: true });
      slot.share();
      assert.equal(slotHolders(org)[0]?.alone, undefined);
      slot.release();
      slot.share();
      slot.release();
    }
    const perRound = (Date.now() - started) / 200;
    assert.ok(perRound < 20, `one take, share and release took ${perRound} ms`);
    assert.deepEqual(readdirSync(dirOf(org)), []);
    assert.equal(process.listenerCount("exit"), listeners);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

// ── Several slots of one process (2026-12-04, docs/REDESIGN.md §11.3, step B2.2) ──
//
// The dashboard's one process will hold one slot per run of the old routes, `<pid>.<tag>.json`. Until then a taker set
// aside every holder of its own pid; now it sets aside only its own file.

test("slots — tagged slots of one process count against each other: at a cap of one the second is refused", () => {
  const org = orgOf("tag-count");
  try {
    const a = takeSlot(org, { test: "engine:run:1", kind: "run", tag: "one" });
    assert.throws(() => takeSlot(org, { test: "engine:run:2", kind: "run", tag: "two" }), /its cap is 1/);
    assert.deepEqual(slotHolders(org).map((h) => [h.pid, h.tag, h.test]), [[process.pid, "one", "engine:run:1"]]);
    a.release();
    assert.deepEqual(readdirSync(dirOf(org)), []);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — an alone slot keeps out its siblings of the same process, as anyone", () => {
  const org = orgOf("tag-alone");
  try {
    const a = takeSlot(org, { test: "engine:run:1", kind: "run", tag: "one", alone: true });
    assert.throws(() => takeSlot(org, { test: "engine:run:2", kind: "run", tag: "two" }), /to itself/);
    a.release();
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("slots — releasing or sharing one tag leaves the others; the untagged <pid>.json of the same process stays visible and counted", () => {
  const org = orgOf("tag-release");
  try {
    // Two tagged slots beside a proof (outside the count), so that both fit at a cap of one.
    other(org, { test: "p", kind: "proof" });
    const one = held(() => takeSlot(org, { test: "p", kind: "run", tag: "one", alone: true }));
    const two = held(() => takeSlot(org, { test: "p", kind: "run", tag: "two" }));
    assert.deepEqual(slotHolders(org).filter((h) => h.pid === process.pid).map((h) => h.tag).sort(), ["one", "two"]);
    one.share();
    assert.equal(slotHolders(org).find((h) => h.tag === "one")?.alone, undefined);
    assert.ok(slotHolders(org).some((h) => h.tag === "two"), "sharing one leaves the other");
    one.release();
    assert.deepEqual(slotHolders(org).filter((h) => h.pid === process.pid).map((h) => h.tag), ["two"], "releasing one leaves the other");
    two.release();
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
  const org2 = orgOf("tag-untagged");
  try {
    // A plain `<pid>.json` of this very process (a run) is someone at work for a tagged taker of the same process.
    other(org2, { test: "a", kind: "run" }, process.pid);
    assert.throws(() => takeSlot(org2, { test: "engine:b", kind: "run", tag: "x" }), /its cap is 1/);
    assert.deepEqual(slotHolders(org2).map((h) => [h.pid, h.tag ?? null]), [[process.pid, null]]);
    // The untagged taker of that process still sets aside its own file, as before.
    const again = takeSlot(org2, { test: "a", kind: "run" });
    again.release();
  } finally {
    rmSync(dirOf(org2), { recursive: true, force: true });
  }
});

test("slots — the same live tag is not taken twice (not even past its own alone); an old handle never removes or shares a later slot of its name", () => {
  const org = orgOf("tag-twice");
  try {
    other(org, { test: "p", kind: "proof" });
    const first = held(() => takeSlot(org, { test: "p", kind: "run", tag: "one", alone: true }));
    assert.throws(() => held(() => takeSlot(org, { test: "p", kind: "run", tag: "one" })), /slot tag one of this process is already held/);
    assert.equal(slotHolders(org).find((h) => h.tag === "one")?.alone, true, "the first is untouched");
    first.release();
    const second = held(() => takeSlot(org, { test: "p", kind: "run", tag: "one", alone: true }));
    first.release();
    first.share();
    assert.equal(slotHolders(org).find((h) => h.tag === "one")?.alone, true, "the old handle neither removed nor shared it");
    second.release();
    assert.equal(slotHolders(org).some((h) => h.tag === "one"), false);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
  // The untagged slot of a process, taken again over a live one (as before): the first handle no longer removes it.
  const org2 = orgOf("untagged-twice");
  try {
    const a = takeSlot(org2, { test: "a", kind: "run" });
    const b = takeSlot(org2, { test: "a", kind: "run" });
    a.release();
    assert.equal(slotHolders(org2).length, 1, "the later acquisition stands");
    b.release();
    assert.deepEqual(readdirSync(dirOf(org2)), []);
  } finally {
    rmSync(dirOf(org2), { recursive: true, force: true });
  }
});

test("slots — a tag must be fit for a file name; a slot says what it takes of the org (browser)", () => {
  const org = orgOf("tag-name");
  try {
    assert.throws(() => takeSlot(org, { test: "a", kind: "run", tag: "../x" }), /slot tag/);
    assert.throws(() => takeSlot(org, { test: "a", kind: "run", tag: "a.b" }), /slot tag/);
    const s = takeSlot(org, { test: "a", kind: "run" });
    assert.equal(JSON.parse(readFileSync(join(dirOf(org), `${process.pid}.json`), "utf8")).resource, "browser");
    s.release();
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

// ── The queue in admission (2026-12-04, §11.3, step B2.2) ──
//
// The queue's files go to a folder of this run's own (`QA_KIT_QUEUE_DIR`). The owner of an entry is a live process
// (this test, or its parent) or a dead one, named by pid and start time as the queue names them.

const QUEUE = mkdtempSync(join(tmpdir(), "queue-unit-"));
process.env["QA_KIT_QUEUE_DIR"] = QUEUE;
after(() => rmSync(QUEUE, { recursive: true, force: true }));
const qdirOf = (org: string): string => join(QUEUE, org);
const parent = (): ProcessId => ({ pid: process.ppid, start: processStart(process.ppid) ?? "" });
const cliEntry = (test: string, owner: ProcessId, at = new Date()): QueueEntry => newEntry({ test, kind: "run", command: ["test:run", test], alone: false, resource: "browser", by: "cli", owner: { ...owner, by: "cli" } }, at);

test("queue — with an empty queue a run is admitted and refused exactly as before; nothing is written to the queue", () => {
  const org = orgOf("q-empty");
  try {
    other(org, { test: "a", kind: "run" });
    assert.throws(() => takeSlot(org, { test: "b", kind: "run" }), /^Error: org .* already has 1 session\(s\) at work and its cap is 1/);
    assert.equal(existsSync(qdirOf(org)), false);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
  }
});

test("queue — by default a run that did not join (no --wait) is admitted as before while another's entry waits; its refusals are the ones of before", () => {
  const org = orgOf("q-plain-admit");
  try {
    queueJoin(org, cliEntry("waiting-one", parent()));
    const s = takeSlot(org, { test: "b", kind: "run" });
    assert.equal(slotHolders(org)[0]?.test, "b");
    s.release();
    other(org, { test: "a", kind: "run" });
    assert.throws(() => takeSlot(org, { test: "b", kind: "run" }), /^Error: org .* already has 1 session\(s\) at work and its cap is 1/);
    assert.equal(queueList(org).live.length, 1, "the entry still waits");
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
    rmSync(qdirOf(org), { recursive: true, force: true });
  }
});

test("queue — under PLAIN_TAKER \"refuse\" a plain taker is refused while a live entry waits (join with --wait); a walk is never queued and never refused by it", () => {
  const org = orgOf("q-plain");
  plainTakerForTests("refuse");
  try {
    queueJoin(org, cliEntry("waiting-one", parent()));
    assert.throws(() => takeSlot(org, { test: "b", kind: "run" }), /1 run\(s\) are waiting on unit-test-q-plain-\d+; join with --wait/);
    assert.equal(existsSync(join(dirOf(org), `${process.pid}.json`)), false, "a refusal leaves no slot");
    const walk = takeSlot(org, { test: "c", kind: "explore" });
    assert.equal(slotHolders(org)[0]?.kind, "explore");
    walk.release();
    assert.equal(queueList(org).live.length, 1, "the entry still waits");
  } finally {
    plainTakerForTests(PLAIN_TAKER);
    rmSync(dirOf(org), { recursive: true, force: true });
    rmSync(qdirOf(org), { recursive: true, force: true });
  }
});

test("queue — a replay of a live proof is admitted beside it before the queue is consulted", () => {
  const org = orgOf("q-replay");
  try {
    other(org, { test: "p", kind: "proof" });
    queueJoin(org, cliEntry("waiting-one", parent()));
    const replay = held(() => takeSlot(org, { test: "p", kind: "run" }));
    assert.equal(slotHolders(org).find((h) => h.pid === process.pid)?.uncounted, true);
    replay.release();
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
    rmSync(qdirOf(org), { recursive: true, force: true });
  }
});

test("queue — an entry whose command-line owner is gone is removed by the next reader, and blocks no taker", () => {
  const org = orgOf("q-dead");
  plainTakerForTests("refuse");
  try {
    const e = cliEntry("orphan", { pid: deadPid(), start: "Thu Jan  1 00:00:00 1970" });
    queueJoin(org, e);
    const s = takeSlot(org, { test: "b", kind: "run" });
    assert.equal(queueEntry(org, e.id), null);
    s.release();
  } finally {
    plainTakerForTests(PLAIN_TAKER);
    rmSync(dirOf(org), { recursive: true, force: true });
    rmSync(qdirOf(org), { recursive: true, force: true });
  }
});

test("queue — the handshake: the owner's turn claims the head, its ticket admits the child, the slot carries the ticket, the entry is gone", () => {
  const org = orgOf("q-ticket");
  try {
    const me = selfProcess();
    const e = cliEntry("t", me);
    queueJoin(org, e);
    const turn = queueTurn(org, me, e.id);
    assert.ok("claimed" in turn, JSON.stringify(turn));
    const claimed = (turn as { claimed: QueueEntry }).claimed;
    assert.equal(claimed.state, "claimed");
    queueChild(org, e.id, claimed.claim!.attempt, me);
    assert.deepEqual(queueEntry(org, e.id)?.claim?.child, { pid: me.pid, start: me.start });
    const ticket = ticketOf(claimed, claimed.claim!.attempt);
    const s = takeSlot(org, { test: "t", kind: "run", ticket });
    const file = JSON.parse(readFileSync(join(dirOf(org), `${process.pid}.json`), "utf8")) as { ticket?: string };
    assert.equal(file.ticket, ticket);
    assert.equal(queueEntry(org, e.id), null, "consumed");
    s.release();
    // The same ticket again: it no longer holds.
    assert.throws(() => takeSlot(org, { test: "t", kind: "run", ticket }), /no longer holds/);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
    rmSync(qdirOf(org), { recursive: true, force: true });
  }
});

test("queue — a child refused at admission gives its entry back, queued at its place; the owner then waits for a turn", () => {
  const org = orgOf("q-return");
  try {
    const me = selfProcess();
    const first = cliEntry("t", me, new Date(Date.now() - 60_000));
    const second = cliEntry("u", parent());
    queueJoin(org, first);
    queueJoin(org, second);
    const claimed = claimEntry(first, me, new Date());
    // Written as the owner would have, under the lock, before the org filled up.
    writeEntry(qdirOf(org), claimed);
    other(org, { test: "someone", kind: "run" });
    assert.throws(() => takeSlot(org, { test: "t", kind: "run", ticket: ticketOf(claimed, claimed.claim!.attempt) }), /its queue entry is back at its place/);
    const back = queueEntry(org, first.id)!;
    assert.equal(back.state, "queued");
    assert.equal(back.enqueuedAt, first.enqueuedAt, "at its place");
    assert.deepEqual(queueList(org).live.map((x) => x.id), [first.id, second.id]);
    const turn = queueTurn(org, me, first.id);
    assert.ok("waiting" in turn && turn.waiting.position === 1, JSON.stringify(turn));
    // The other owner's entry is not its to claim: it waits behind.
    const behind = queueTurn(org, parent(), second.id);
    assert.ok("waiting" in behind && behind.waiting.position === 2 && behind.waiting.ahead === 1, JSON.stringify(behind));
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
    rmSync(qdirOf(org), { recursive: true, force: true });
  }
});

test("queue — removing an entry: gone first, then the started child is named to be stopped; an unknown entry is said", () => {
  const org = orgOf("q-remove");
  try {
    const me = selfProcess();
    const e = claimEntry(cliEntry("t", me), me, new Date());
    queueJoin(org, { ...e, claim: { ...e.claim!, child: parent() } });
    assert.deepEqual(queueRemove(org, e.id), { removed: true, signal: parent() });
    assert.equal(queueEntry(org, e.id), null);
    assert.deepEqual(queueRemove(org, e.id), { removed: false, signal: null });
    assert.deepEqual(readQueue(qdirOf(org)).entries, []);
  } finally {
    rmSync(dirOf(org), { recursive: true, force: true });
    rmSync(qdirOf(org), { recursive: true, force: true });
  }
});
