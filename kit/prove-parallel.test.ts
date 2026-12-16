// `test:prove --parallel` (kit/prove-parallel.ts): its refusals and its judgement, on fakes; and the runner's own
// refusals as a person starts it. No org: every case here ends before a script is started.
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnScript, type StopSignal, type TestDone } from "./library";
import { findTests, REPO_ROOT } from "./manifest";
import { parallelRefusal, proveInParallel, replayRefusal, SECOND_SLOT_TAG, secondSlotTest, type ParallelDeps, type ReplayEnd } from "./prove-parallel";
import { slotCap, slotHolders, takeSlot } from "./slots";

const SHA = "sha-script";
const done = (over: Partial<TestDone> = {}): TestDone => ({
  runId: "r1",
  verdict: "PASS",
  counts: { passed: 5, failed: 0, skipped: 0 },
  report: "/x/r1/report.html",
  cleanup: "deleted 4 record(s) by ledger Id",
  scriptSha: SHA,
  checksSig: "sig-1",
  resultSig: "rsig-1",
  stopped: null,
  stoppedBy: null,
  undeclaredWrites: [],
  org: "qa",
  orgId: "00D1",
  persona: "operator",
  params: {},
  ...over,
});
const clean = (runId: string, over: Partial<TestDone> = {}): ReplayEnd => ({ code: 0, done: done({ runId, ...over }) });

/** A proof on fakes: each replay says its lines one by one, the two taking turns, and ends with `ends[n]`. */
function fake(ends: Record<1 | 2, ReplayEnd | Error>, o: { stop?: () => StopSignal | undefined; moved?: () => string | null; order?: (1 | 2)[] } = {}) {
  const printed: string[] = [];
  const finished: number[] = [];
  const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
  const deps: ParallelDeps = {
    start: async (n, say) => {
      // Replay 2 ends first unless told otherwise: the blocks come in the order the replays end, the record does not.
      const turns = (o.order ?? [2, 1]).indexOf(n) + 2;
      for (let i = 1; i <= turns; i++) {
        say(`   line ${i} of replay ${n}`);
        await tick();
      }
      finished.push(n);
      const end = ends[n];
      if (end instanceof Error) throw end;
      return end;
    },
    stopped: o.stop ?? (() => undefined),
    moved: o.moved ?? (() => null),
    print: (block) => printed.push(block),
  };
  return { deps, printed, finished };
}

// ── the flag's refusals ──

test("parallelRefusal — a Login As persona, --wait, and fewer than two free slots are refused; two free slots are not", () => {
  const base = { test: "T-1", org: "qa", persona: false, wait: false, cap: 5, counted: 3 };
  assert.equal(parallelRefusal(base), null);
  assert.equal(parallelRefusal({ ...base, cap: 2, counted: 0 }), null);
  const persona = parallelRefusal({ ...base, persona: true });
  assert.match(persona ?? "", /signs in as a QA user with Login As.*not measured on org qa.*Run it without --parallel: npm run test:prove -- T-1/);
  // The persona comes first: such a test is not offered a parallel proof "when two slots are free".
  assert.match(parallelRefusal({ ...base, persona: true, wait: true, counted: 5 }) ?? "", /Login As/);
  assert.match(parallelRefusal({ ...base, wait: true }) ?? "", /refused together with --wait.*npm run test:prove -- T-1 --wait/);
  const one = parallelRefusal({ ...base, counted: 4 });
  assert.match(one ?? "", /needs two free slots on org qa and only one is free \(4 session\(s\) at work, cap 5\)/);
  assert.match(one ?? "", /without --parallel.*--wait.*npm run test:slots/);
  assert.match(parallelRefusal({ ...base, counted: 5 }) ?? "", /none is free/);
  assert.match(parallelRefusal({ ...base, counted: 7 }) ?? "", /none is free/);
  // An org whose cap was never measured (1) has no room for two.
  assert.match(parallelRefusal({ ...base, cap: 1, counted: 0 }) ?? "", /only one is free/);
});

// ── one replay's judgement: the checks of a sequential proof, word for word ──

test("replayRefusal — every check of a proof's replay: undeclared writes, unclean, judged differently, nothing checked, the sample, the context", () => {
  assert.equal(replayRefusal(1, clean("a"), SHA, null), null);
  assert.equal(replayRefusal(2, clean("b"), SHA, done({ runId: "a" })), null);
  // A real defect shown every time is a proof: FAIL with exit 1 is clean.
  assert.equal(replayRefusal(1, { code: 1, done: done({ verdict: "FAIL", counts: { passed: 4, failed: 1, skipped: 0 } }) }, SHA, null), null);
  assert.match(replayRefusal(1, { code: 0, done: done({ undeclaredWrites: ["Order"] }) }, SHA, null) ?? "", /^the test creates Order and test\.json does not list it under "writes"\. Add it and prove again\.$/);
  assert.match(replayRefusal(1, { code: 2, done: null }, SHA, null) ?? "", /^replay 1 was not clean — the script did not get to its end/);
  assert.match(replayRefusal(2, { code: 4, done: done() }, SHA, null) ?? "", /^replay 2 was not clean — it exited with code 4/);
  assert.match(replayRefusal(1, { code: 0, done: done({ stopped: "a step failed" }) }, SHA, null) ?? "", /a step failed and the script stopped there/);
  assert.match(replayRefusal(1, { code: 0, done: done({ cleanup: "INCOMPLETE: 2 left" }) }, SHA, null) ?? "", /its cleanup did not finish/);
  assert.match(replayRefusal(1, { code: 0, done: done({ scriptSha: "other" }) }, SHA, null) ?? "", /the script or a file beside it changed while it ran/);
  assert.match(replayRefusal(2, clean("b", { resultSig: "rsig-2" }), SHA, done()) ?? "", /^replay 2 was not clean — it judged differently from replay 1 \(PASS then PASS\)\.$/);
  assert.match(replayRefusal(1, { code: 3, done: done({ verdict: "INFO", counts: { passed: 0, failed: 0, skipped: 2 } }) }, SHA, null) ?? "", /^replay 1 checked nothing/);
  assert.match(replayRefusal(1, clean("a"), SHA, null, "s1") ?? "", /^replay 1 did not run sample s1 \(its done line says no inputs\)\.$/);
  assert.match(replayRefusal(2, clean("b", { org: "dev" }), SHA, done()) ?? "", /^the two replays did not run in the same context \(org qa then dev\)\.$/);
});

// ── the two replays at once ──

test("proveInParallel — both clean and the same judgement: proven, the run ids in the order of the replays' numbers whichever ended first", async () => {
  for (const order of [[2, 1], [1, 2]] as (1 | 2)[][]) {
    const f = fake({ 1: clean("run-1"), 2: clean("run-2") }, { order });
    const out = await proveInParallel(f.deps, SHA);
    assert.ok("proven" in out, JSON.stringify(out));
    assert.deepEqual(out.proven.map((d) => d.runId), ["run-1", "run-2"]);
    assert.deepEqual(f.finished, order);
    assert.match(f.printed.at(-1)!, /replay 1: clean \(verdict PASS, run run-1\)\n   replay 2: clean \(verdict PASS, run run-2\)/);
  }
});

test("proveInParallel — the two replays' output does not interleave: each block is printed whole when its replay ends", async () => {
  const f = fake({ 1: clean("run-1"), 2: clean("run-2") });
  await proveInParallel(f.deps, SHA, "s1").catch(() => undefined);
  assert.match(f.printed[0]!, /replays 1 and 2 of 2 of sample s1, at the same time/);
  // Replay 2 ended first: its block, whole, then replay 1's, whole; the lines were said in turns.
  assert.equal(f.printed[1], "\n══ replay 2 of 2 of sample s1 ══\n   line 1 of replay 2\n   line 2 of replay 2");
  assert.equal(f.printed[2], "\n══ replay 1 of 2 of sample s1 ══\n   line 1 of replay 1\n   line 2 of replay 1\n   line 3 of replay 1");
  for (const block of f.printed.slice(1, 3)) assert.equal(new Set([...block.matchAll(/of replay (\d)$/gm)].map((m) => m[1])).size, 1, block);
  assert.equal(f.printed.length, 4);
});

test("proveInParallel — one replay unclean: refused, the other one still ran to its end, and both outcomes are said", async () => {
  // Replay 1 breaks at once; replay 2 is not stopped for it: it finishes (and cleans up) before anything is judged.
  const broke = fake({ 1: { code: 2, done: null }, 2: clean("run-2") }, { order: [1, 2] });
  const out = await proveInParallel(broke.deps, SHA);
  assert.deepEqual(broke.finished, [1, 2]);
  assert.ok("refused" in out, JSON.stringify(out));
  assert.match(out.refused, /^replay 1 was not clean — the script did not get to its end/);
  assert.match(broke.printed.at(-1)!, /replay 1: refused — replay 1 was not clean/);
  assert.match(broke.printed.at(-1)!, /replay 2: clean \(verdict PASS, run run-2\)/);
  // The other way round, with a cleanup that did not finish.
  const left = fake({ 1: clean("run-1"), 2: clean("run-2", { cleanup: "INCOMPLETE: 1 record left" }) });
  const out2 = await proveInParallel(left.deps, SHA);
  assert.deepEqual(left.finished.slice().sort(), [1, 2]);
  assert.ok("refused" in out2 && /^replay 2 was not clean — its cleanup did not finish/.test(out2.refused), JSON.stringify(out2));
  assert.match(left.printed.at(-1)!, /replay 1: clean/);
  // A script that could not be started at all is a replay that did not get to its end; the other one goes on.
  const none = fake({ 1: new Error("spawn failed"), 2: clean("run-2") });
  const out3 = await proveInParallel(none.deps, SHA);
  assert.deepEqual(none.finished.slice().sort(), [1, 2]);
  assert.ok("refused" in out3 && /^replay 1 was not clean/.test(out3.refused), JSON.stringify(out3));
  assert.ok(none.printed.some((b) => /replay 1 of 2 ══\n[\s\S]*spawn failed/.test(b)));
});

test("proveInParallel — a different judgement, nothing checked, another context: refused as in a sequential proof", async () => {
  const differs = await proveInParallel(fake({ 1: clean("run-1"), 2: { code: 1, done: done({ runId: "run-2", verdict: "FAIL", counts: { passed: 4, failed: 1, skipped: 0 }, resultSig: "rsig-2" }) } }).deps, SHA);
  assert.deepEqual(differs, { refused: "replay 2 was not clean — it judged differently from replay 1 (PASS then FAIL)." });
  const sig = await proveInParallel(fake({ 1: clean("run-1"), 2: clean("run-2", { resultSig: "rsig-2" }) }).deps, SHA);
  assert.ok("refused" in sig && /judged differently from replay 1/.test(sig.refused));
  const info: ReplayEnd = { code: 3, done: done({ verdict: "INFO", counts: { passed: 0, failed: 0, skipped: 1 } }) };
  const nothing = await proveInParallel(fake({ 1: info, 2: info }).deps, SHA);
  assert.ok("refused" in nothing && /^replay 1 checked nothing/.test(nothing.refused));
  const context = await proveInParallel(fake({ 1: clean("run-1"), 2: clean("run-2", { persona: "salesRep" }) }).deps, SHA);
  assert.ok("refused" in context && /did not run in the same context \(persona/.test(context.refused), JSON.stringify(context));
  const sample = await proveInParallel(fake({ 1: clean("run-1"), 2: clean("run-2") }).deps, SHA, "s1");
  assert.ok("refused" in sample && /^replay 1 did not run sample s1/.test(sample.refused));
});

test("proveInParallel — a fingerprint that changed while the replays ran: refused, whatever the replays gave", async () => {
  let asked = 0;
  const f = fake(
    { 1: clean("run-1"), 2: clean("run-2") },
    {
      moved: () => {
        asked++;
        return "what its test.json makes a run do changed (edited here or by another session)";
      },
    },
  );
  const out = await proveInParallel(f.deps, SHA);
  assert.deepEqual(out, { refused: "while the replays ran, what its test.json makes a run do changed (edited here or by another session). Run the proof again." });
  // Read once, when both have ended; neither replay's own judgement is said over a changed test.
  assert.equal(asked, 1);
  assert.deepEqual(f.finished.slice().sort(), [1, 2]);
  assert.ok(!f.printed.some((b) => /replay 1: clean/.test(b)));
});

test("proveInParallel — a stop: both replays are waited for (each ends and cleans up), and the proof is stopped, not judged", async () => {
  let sig: StopSignal | undefined;
  const f = fake({ 1: { code: 143, done: done({ runId: "run-1", stoppedBy: "SIGTERM" }) }, 2: { code: 143, done: null } }, { stop: () => sig, moved: () => assert.fail("a stopped proof reads nothing again") });
  const running = proveInParallel(f.deps, SHA);
  sig = "SIGTERM";
  const out = await running;
  assert.deepEqual(out, { stopped: "SIGTERM" });
  assert.deepEqual(f.finished.slice().sort(), [1, 2]);
  // Each replay's block was still printed: what it did before the stop is on the terminal.
  assert.equal(f.printed.filter((b) => /══ replay \d of 2 ══/.test(b)).length, 2);
});

// ── the slots of a parallel proof ──

test("a parallel proof holds two counted slots of its own process: the proof's and a tagged one under a name of its own", () => {
  const org = findTests()[0]?.manifest.orgs[0];
  if (!org || slotCap(org) < 2) return void assert.ok(true, "no org with room for two here");
  const saved = process.env["QA_KIT_SLOTS_DIR"];
  const slots = mkdtempSync(join(tmpdir(), "prove-parallel-slots-"));
  process.env["QA_KIT_SLOTS_DIR"] = slots;
  try {
    const first = takeSlot(org, { test: "T-par", kind: "proof" });
    // By the test's plain name a second counted slot is refused ("one session per test"): hence the name of its own.
    assert.throws(() => takeSlot(org, { test: "T-par", kind: "proof", tag: SECOND_SLOT_TAG }), /already being worked on/);
    const second = takeSlot(org, { test: secondSlotTest("T-par"), kind: "proof", tag: SECOND_SLOT_TAG });
    const held = slotHolders(org).filter((h) => !h.uncounted);
    assert.deepEqual(held.map((h) => [h.test, h.kind, h.tag ?? ""]).sort(), [["T-par", "proof", ""], [secondSlotTest("T-par"), "proof", SECOND_SLOT_TAG]].sort());
    second.release();
    first.release();
    assert.deepEqual(slotHolders(org), []);
  } finally {
    if (saved === undefined) delete process.env["QA_KIT_SLOTS_DIR"];
    else process.env["QA_KIT_SLOTS_DIR"] = saved;
    rmSync(slots, { recursive: true, force: true });
  }
});

// ── the runner, as a person starts it: every case is refused before a script starts ──

async function cli(args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const child = spawnScript(join(REPO_ROOT, "kit", "cli.ts"), args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr!.on("data", (b: Buffer) => (out += b.toString()));
    const code = await new Promise<number | null>((r) => child.on("close", r));
    return { code, out };
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test("prove --parallel NEGATIVE — refused for a persona, with --wait, with --keep, and when the org has no two free slots; nothing runs, no slot is left", { timeout: 120_000 }, async () => {
  const t = findTests().find((x) => !x.manifest.inputs && !x.manifest.persona);
  assert.ok(t, "no test without inputs and without a persona to try it on");
  const id = t.manifest.id;
  const org = t.manifest.orgs[0]!;
  const cap = slotCap(org);
  const slots = mkdtempSync(join(tmpdir(), "cli-parallel-slots-"));
  const queue = mkdtempSync(join(tmpdir(), "cli-parallel-q-"));
  const env = { QA_KIT_SLOTS_DIR: slots, QA_KIT_QUEUE_DIR: queue };
  // The org as full as its cap, with sessions of this (live) process: whatever the runner decided, no slot is free.
  mkdirSync(join(slots, org), { recursive: true });
  const fill = (n: number): void => {
    for (const f of readdirSync(join(slots, org))) rmSync(join(slots, org, f), { force: true });
    for (let i = 0; i < n; i++) writeFileSync(join(slots, org, `${process.pid}.other${i}.json`), JSON.stringify({ pid: process.pid, test: `T-other-${i}`, kind: "run", since: new Date().toISOString() }));
  };
  const untouched = (n: number): void => assert.equal(readdirSync(join(slots, org)).filter((f) => !f.startsWith(".")).length, n, readdirSync(join(slots, org)).join(", "));
  try {
    fill(cap);
    const full = await cli(["prove", id, "--parallel"], env);
    assert.equal(full.code, 2, full.out);
    assert.match(full.out, /not proven, nothing was run: --parallel is refused: it needs two free slots on org .* and none is free/);
    assert.match(full.out, /without --parallel.*--wait/);
    assert.doesNotMatch(full.out, /══ replay/);
    untouched(cap);
    if (cap >= 2) {
      fill(cap - 1);
      const one = await cli(["prove", id, "--parallel"], env);
      assert.equal(one.code, 2, one.out);
      assert.match(one.out, /it needs two free slots on org .* and only one is free/);
      assert.doesNotMatch(one.out, /══ replay/);
      untouched(cap - 1);
    }
    fill(cap);
    const persona = await cli(["prove", id, "--parallel", "--persona", "salesRep"], env);
    assert.equal(persona.code, 2, persona.out);
    assert.match(persona.out, /--parallel is refused: .* signs in as a QA user with Login As/);
    const wait = await cli(["prove", id, "--parallel", "--wait"], env);
    assert.equal(wait.code, 2, wait.out);
    assert.match(wait.out, /nothing was run or queued: --parallel is refused together with --wait/);
    assert.doesNotMatch(wait.out, /queued on/);
    // Prove's other refused flags are refused as before, in their own words.
    const keep = await cli(["prove", id, "--parallel", "--keep"], env);
    assert.equal(keep.code, 2, keep.out);
    assert.match(keep.out, /a proof cleans up after itself/);
    const inputs = await cli(["prove", id, "--parallel", "--inputs", "x.json"], env);
    assert.equal(inputs.code, 2, inputs.out);
    assert.match(inputs.out, /--inputs is refused/);
    untouched(cap);
    for (const o of existsSync(queue) ? readdirSync(queue) : []) assert.deepEqual(readdirSync(join(queue, o)).filter((f) => !f.startsWith(".")), [], `${queue}/${o}`);
  } finally {
    rmSync(slots, { recursive: true, force: true });
    rmSync(queue, { recursive: true, force: true });
  }
});
