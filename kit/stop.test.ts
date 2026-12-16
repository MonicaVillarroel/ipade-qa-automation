// Unit tests of stopping a run, without an org (2026-12-03): the count of signals, and a fake test script started as a
// child process the way the runner and the dashboard start one (`spawnScript`), stopped the way they stop it
// (`stopChild`). The fake goes through the kit's own `drive` with a run that only says what is called on it.
import { strict as assert } from "node:assert";
import type { ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { dropForeignStopHandlers, onStopSignals, SIGNAL_ECHO_MS, SignalCount, spawnScript, stopChild } from "./library";

test("signals — the first stops, an echo is the same signal, a second is ignored, a third ends it", () => {
  const c = new SignalCount();
  assert.equal(c.next(10_000), "stop");
  assert.equal(c.next(10_000 + SIGNAL_ECHO_MS - 1), "echo", "the same Ctrl-C relayed by npm, tsx or the runner");
  assert.equal(c.next(10_000 + SIGNAL_ECHO_MS + 500), "ignore", "a second signal while the run ends");
  assert.equal(c.next(10_000 + SIGNAL_ECHO_MS + 600), "echo");
  assert.equal(c.next(10_000 + 3 * SIGNAL_ECHO_MS), "kill", "a third ends the process");
});

test("signals — a browser library's own handlers are removed, the kit's stay", () => {
  const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  const foreign = (): void => {};
  process.on("SIGINT", foreign);
  process.on("SIGTERM", foreign);
  const dispose = onStopSignals(() => {});
  try {
    dropForeignStopHandlers();
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      assert.ok(!process.listeners(sig).includes(foreign), `${sig}: the foreign handler is gone`);
      assert.equal(process.listeners(sig).length, 1, `${sig}: the kit's handler stays`);
    }
  } finally {
    dispose();
    // Whatever the test runner had installed goes back.
    for (const sig of ["SIGINT", "SIGTERM"] as const) for (const l of before[sig]) if (!process.listeners(sig).includes(l)) process.on(sig, l as () => void);
  }
});

// ── a fake script as a child process ──

const dir = mkdtempSync(join(tmpdir(), "kit-stop-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const RUN_TS = resolve(__dirname, "run.ts");
const FAKE = join(dir, "fake-test.ts");
writeFileSync(
  FAKE,
  `import { drive, type Stoppable } from ${JSON.stringify(RUN_TS)};
const say = (ev: string, data: Record<string, unknown> = {}) => process.stdout.write(JSON.stringify({ ev, ...data }) + "\\n");
const finishMs = Number(process.argv[2] ?? "0");
let stoppedBy: "SIGINT" | "SIGTERM" | undefined;
let reject: (e: Error) => void = () => {};
const interrupted = new Promise<never>((_, r) => (reject = r));
interrupted.catch(() => {});
const run: Stoppable = {
  interrupted,
  get stoppedBy() { return stoppedBy; },
  cleanupLine: "deleted 2 record(s) by ledger Id",
  cleanupCommand: "npm run cleanup -- <org config> --run fake",
  interrupt(sig) { stoppedBy = sig; say("interrupt", { sig }); reject(new Error("stopped by a signal (" + sig + ") from outside the run")); },
  fail(e) { say("fail", { reason: (e as Error).message }); },
  async finish() { say("finish"); await new Promise((r) => setTimeout(r, finishMs)); say("done"); return "INFO"; },
  abandon() { say("abandon"); },
};
// The script awaits something that does not end by itself: a query in flight keeps the process alive meanwhile.
setInterval(() => {}, 1_000);
drive(run, async () => { say("ready"); await new Promise(() => {}); }, { limitMs: 30_000 }).then((code) => process.exit(code));
`,
);

interface Child {
  child: ChildProcess;
  events: Record<string, unknown>[];
  stderr: () => string;
  exited: Promise<number | null>;
  until: (ev: string) => Promise<void>;
}

function start(finishMs: number): Child {
  const child = spawnScript(FAKE, [String(finishMs)]);
  const events: Record<string, unknown>[] = [];
  const waiters: { ev: string; resolve: () => void }[] = [];
  let err = "";
  let buffer = "";
  child.stdout!.on("data", (b: Buffer) => {
    buffer += b.toString();
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const e = JSON.parse(line) as Record<string, unknown>;
        events.push(e);
        for (const w of waiters.filter((x) => x.ev === e["ev"])) w.resolve();
      } catch {
        /* not an event */
      }
    }
  });
  child.stderr!.on("data", (b: Buffer) => (err += b.toString()));
  const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  const until = (ev: string) => (events.some((e) => e["ev"] === ev) ? Promise.resolve() : new Promise<void>((r) => waiters.push({ ev, resolve: r })));
  return { child, events, stderr: () => err, exited, until };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const evs = (c: Child) => c.events.map((e) => e["ev"]);

test("stop — SIGTERM leads a script that is awaiting something through fail and finish, and the stopper waits for it", { timeout: 60_000 }, async () => {
  const c = start(300);
  await c.until("ready");
  const how = await stopChild(c.child, c.exited);
  assert.equal(how, "ended");
  assert.equal(await c.exited, 143);
  assert.deepEqual(evs(c), ["ready", "interrupt", "fail", "finish", "done"]);
  assert.match(String(c.events.find((e) => e["ev"] === "fail")!["reason"]), /stopped by a signal \(SIGTERM\)/);
});

test("stop — a second signal while the run ends is ignored; the end goes on", { timeout: 60_000 }, async () => {
  const c = start(SIGNAL_ECHO_MS * 3);
  await c.until("ready");
  c.child.kill("SIGINT");
  await c.until("finish");
  await sleep(SIGNAL_ECHO_MS + 300);
  c.child.kill("SIGTERM");
  assert.equal(await c.exited, 130, "stopped by the first signal, a Ctrl-C");
  assert.deepEqual(evs(c), ["ready", "interrupt", "fail", "finish", "done"]);
  assert.match(c.stderr(), /SIGTERM: ignored, the run is still ending/);
});

test("stop — a third signal ends the process at once, says how to delete the records, exit code 4", { timeout: 60_000 }, async () => {
  const c = start(30_000);
  await c.until("ready");
  c.child.kill("SIGTERM");
  await c.until("finish");
  await sleep(SIGNAL_ECHO_MS + 300);
  c.child.kill("SIGTERM");
  await sleep(SIGNAL_ECHO_MS + 300);
  c.child.kill("SIGTERM");
  assert.equal(await c.exited, 4);
  assert.ok(!evs(c).includes("done"));
  assert.ok(evs(c).includes("abandon"));
  assert.match(c.stderr(), /records of this run may be left in the org\. Delete them with: npm run cleanup/);
});

test("stop — asked twice, the stopper sends one signal and waits on the same stop", { timeout: 60_000 }, async () => {
  const c = start(SIGNAL_ECHO_MS * 2);
  await c.until("ready");
  const first = stopChild(c.child, c.exited);
  await c.until("finish");
  await sleep(SIGNAL_ECHO_MS + 300);
  const second = stopChild(c.child, c.exited);
  assert.equal(await first, "ended");
  assert.equal(await second, "ended");
  assert.equal(await c.exited, 143);
  assert.ok(!/SIG(TERM|INT): ignored/.test(c.stderr()), "no second signal reached the script");
});

test("spawnScript — a detached script with its output in a file, as a live session is started; the pid signalled is its own", { timeout: 60_000 }, async () => {
  const script = join(dir, "detached.ts");
  writeFileSync(script, `process.on("SIGTERM", () => { console.log("ended by SIGTERM"); process.exit(143); });\nconsole.log("ready");\nsetInterval(() => {}, 1_000);\n`);
  const logFile = join(dir, "detached.log");
  const out = openSync(logFile, "w");
  const child = spawnScript(script, [], { detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  for (let i = 0; i < 100 && !readFileSync(logFile, "utf8").includes("ready"); i++) await sleep(100);
  child.kill("SIGTERM");
  assert.equal(await exited, 143);
  assert.match(readFileSync(logFile, "utf8"), /ready\nended by SIGTERM/);
});

test("stop — a script that does not end within the bound is killed", { timeout: 60_000 }, async () => {
  const c = start(30_000);
  await c.until("ready");
  const how = await stopChild(c.child, c.exited, { killAfterMs: 500 });
  assert.equal(how, "killed");
  assert.equal(await c.exited, null);
});
