// The parts of the explore session that need no org and no browser: the command line, the exit code a reply
// means, which requests a busy session still answers, the org a session may use, a request's body, and how a
// session ends (with a fake run: a real one needs an org).
import assert from "node:assert/strict";
import { test } from "node:test";
import { admit, exitCodeFor, onSessionSignals, orgFor, codeOf, parseBody, readArgs, sessionEnd, sessionExitCode, startLogFile, UsageError, type SessionRun, type UnderWay } from "./explore";
import { dropForeignStopHandlers, type StopSignal } from "./library";

test("readArgs — the documented forms are read", () => {
  assert.deepEqual(readArgs(["start", "T-1", "--persona", "rep", "--org", "o1", "--keep"]), { command: "start", positionals: ["T-1"], flags: { persona: "rep", org: "o1" }, keep: true });
  assert.deepEqual(readArgs(["start", "T-1", "--org=o1"]).flags, { org: "o1" });
  assert.deepEqual(readArgs(["do", "open it", "await page.goto('/')", "--session", "T-1"]), { command: "do", positionals: ["open it", "await page.goto('/')"], flags: { session: "T-1" }, keep: false });
  assert.deepEqual(readArgs(["look"]).positionals, []);
  assert.deepEqual(readArgs(["look", '[role="dialog"]', "--max", "9000"]), { command: "look", positionals: ['[role="dialog"]'], flags: { max: "9000" }, keep: false });
  assert.equal(readArgs(["status"]).command, "status");
  assert.deepEqual(readArgs(["stop", "--session", "T-1"]).flags, { session: "T-1" });
});

test("readArgs — code that begins with a single dash stays the code", () => {
  assert.deepEqual(readArgs(["do", "count", "-1 + 2"]).positionals, ["count", "-1 + 2"]);
});

test("readArgs — an unknown flag is refused, for every command", () => {
  for (const argv of [
    ["start", "T-1", "--persnoa", "rep"],
    ["start", "T-1", "--headed"],
    ["do", "a", "b", "--sesion", "T-1"],
    ["do", "a", "b", "--keep"],
    ["look", "--maxx", "10"],
    ["status", "--session", "T-1"],
    ["stop", "--sesion", "T-1"],
    ["stop", "--keep"],
  ])
    assert.throws(() => readArgs(argv), (e: unknown) => e instanceof UsageError && /unknown flag/.test(e.message), argv.join(" "));
});

test("readArgs — a missing command, value or argument is refused", () => {
  assert.throws(() => readArgs([]), UsageError);
  assert.throws(() => readArgs(["go"]), /unknown command/);
  assert.throws(() => readArgs(["start"]), UsageError);
  assert.throws(() => readArgs(["start", "--keep"]), UsageError);
  assert.throws(() => readArgs(["start", "T-1", "--org"]), /--org needs a value/);
  assert.throws(() => readArgs(["start", "T-1", "--org", "--keep"]), /--org needs a value/);
  assert.throws(() => readArgs(["start", "T-1", "--keep=yes"]), /takes no value/);
  // The code of an act comes as the second argument or from --file: one of the two, not neither and not both.
  assert.throws(() => codeOf(readArgs(["do", "only what"])), /needs the code/);
  assert.throws(() => codeOf(readArgs(["do", "what", "code", "--file", "act.js"])), /not both/);
  assert.throws(() => codeOf(readArgs(["do", "what", "--file", "/no/such/act.js"])), /no such file/);
  assert.equal(codeOf(readArgs(["do", "what", "return 1"])), "return 1");
  assert.throws(() => readArgs(["do", "what", "code", "stray"]), /quote missing/);
  assert.throws(() => readArgs(["look", "a", "b"]), UsageError);
  assert.throws(() => readArgs(["look", "--max", "lots"]), /--max/);
  assert.throws(() => readArgs(["stop", "T-1"]), UsageError);
});

test("exitCodeFor — a failed act or a refused request is not a success", () => {
  assert.equal(exitCodeFor("do", 200, { ok: true }), 0);
  assert.equal(exitCodeFor("do", 200, { ok: false, error: "no such button" }), 1);
  assert.equal(exitCodeFor("do", 409, { error: "busy" }), 3);
  assert.equal(exitCodeFor("do", 500, { error: "x" }), 3);
  assert.equal(exitCodeFor("stop", 200, { verdict: "FAIL" }), 0); // the walk's verdict is the report's business
  assert.equal(exitCodeFor("stop", 409, { error: "already stopping" }), 3);
  assert.equal(exitCodeFor("status", 0, { error: "did not answer" }), 3);
  assert.equal(exitCodeFor("look", 403, { error: "wrong token" }), 3);
  assert.equal(exitCodeFor("look", 200, { ok: false }), 0); // only `do` carries `ok`
});

test("admit — while an act runs, status and stop are taken, do and look wait", () => {
  const busy = { n: 4, what: "open the quote", since: 1_000 };
  assert.equal(admit("/status", { busy, stopping: false }, 61_000), null);
  assert.equal(admit("/stop", { busy, stopping: false }, 61_000), null);
  const doRefused = admit("/do", { busy, stopping: false }, 61_000);
  assert.equal(doRefused?.status, 409);
  assert.match(doRefused!.error, /act 4 "open the quote" \(for 60 s\)/);
  assert.equal(admit("/look", { busy, stopping: false }, 61_000)?.status, 409);
  assert.match(admit("/do", { busy: { what: "look", since: 0 }, stopping: false }, 0)!.error, /doing "look"/);
});

test("admit — an idle session takes everything; a stopping one only answers status", () => {
  for (const p of ["/status", "/stop", "/do", "/look", "/elsewhere"]) assert.equal(admit(p, { busy: undefined, stopping: false }), null, p);
  assert.equal(admit("/status", { busy: undefined, stopping: true }), null);
  assert.equal(admit("/stop", { busy: undefined, stopping: true })?.status, 409);
  assert.equal(admit("/do", { busy: undefined, stopping: true })?.status, 409);
  assert.equal(admit("/look", { busy: undefined, stopping: true })?.status, 409);
});

test("orgFor — the manifest's first org by default; one it does not list is refused as the runner refuses it", () => {
  const m = { id: "T-1", orgs: ["a", "b"] };
  assert.equal(orgFor(m, undefined), "a");
  assert.equal(orgFor(m, "b"), "b");
  assert.throws(() => orgFor(m, "c"), { message: "test T-1 is not declared for org c (its manifest lists: a, b)" });
});

test("exitCodeFor — a stop that may have left records is 4, whatever the status", () => {
  assert.equal(exitCodeFor("stop", 200, { verdict: "PASS", recordsMayBeLeft: true }), 4);
  assert.equal(exitCodeFor("stop", 500, { error: "did not end", recordsMayBeLeft: true }), 4);
  assert.equal(exitCodeFor("stop", 200, { verdict: "PASS", cleanup: "deleted 2 record(s) by ledger Id" }), 0);
  assert.equal(exitCodeFor("do", 200, { ok: true, recordsMayBeLeft: true }), 0, "only stop carries it");
});

test("parseBody — a malformed or non-object body is refused, not thrown", () => {
  assert.deepEqual(parseBody(""), { ok: true, body: {} });
  assert.deepEqual(parseBody('{"what":"x"}'), { ok: true, body: { what: "x" } });
  for (const bad of ["{not json", "null", "[1]", "3", '"text"']) assert.equal(parseBody(bad).ok, false, bad);
  assert.match((parseBody("{oops") as { error: string }).error, /not JSON/);
});

test("startLogFile — the state file's log is the file the session's output goes to", () => {
  assert.match(startLogFile("T 1/x"), /state[\\/]explore[\\/]T_1_x\.start\.log$/);
});

// ── the end of a session, with a fake run ──

function fakeRun(o: { cleanup?: string; finishThrows?: boolean } = {}) {
  const calls: string[] = [];
  const run: SessionRun & { reason?: string } = {
    cleanupLine: o.cleanup ?? "deleted 1 record(s) by ledger Id",
    cleanupCommand: "npm run cleanup -- <org> --run r1",
    interrupt: (sig: StopSignal) => void calls.push(`interrupt ${sig}`),
    fail: (e: unknown) => {
      run.reason = (e as Error).message;
      calls.push("fail");
    },
    finish: async () => {
      calls.push("finish");
      if (o.finishThrows) throw new Error("report could not be written");
      return "INFO";
    },
    log: () => void calls.push("log"),
    abandon: () => void calls.push("abandon"),
  };
  return { run, calls };
}

test("sessionEnd — stop with an act running: interrupt before finish, the act's caller told, a truthful reason", async () => {
  const { run, calls } = fakeRun();
  const replies: [number, unknown][] = [];
  const act: UnderWay = { what: "open the quote", act: 3, since: 1_000, interrupts: true, reply: (s, b) => void replies.push([s, b]) };
  const end = sessionEnd(run, { underWay: () => act, teardown: () => void calls.push("teardown"), now: () => 43_000 });
  const ended = await end("stop");
  assert.deepEqual(calls, ["log", "interrupt SIGTERM", "fail", "finish", "teardown"]);
  assert.equal(run.reason, `stopped by the session's stop command while act 3 "open the quote" was running (42 s)`);
  assert.equal(replies[0]![0], 409);
  assert.deepEqual(ended, { verdict: "INFO", cleanup: "deleted 1 record(s) by ledger Id", recordsMayBeLeft: false });
  assert.equal(sessionExitCode("stop", ended), 0);
});

test("sessionEnd — stop with nothing running is the ordinary end: no interrupt, no stop reason", async () => {
  const { run, calls } = fakeRun();
  const end = sessionEnd(run, { underWay: () => undefined, teardown: () => void calls.push("teardown") });
  const ended = await end("stop");
  assert.deepEqual(calls, ["finish", "teardown"]);
  assert.equal(run.reason, undefined);
  assert.equal(ended.verdict, "INFO");
});

test("sessionEnd — a look is abandoned, not interrupted; a signal during the sign-in interrupts it", async () => {
  const look = fakeRun();
  await sessionEnd(look.run, { underWay: () => ({ what: "look", since: 0, interrupts: false }), teardown: () => {} })("stop");
  assert.deepEqual(look.calls, ["log", "finish"]);
  const signingIn = fakeRun();
  await sessionEnd(signingIn.run, { underWay: () => ({ what: "signing in", since: 0, interrupts: true }), teardown: () => {}, now: () => 5_000 })("SIGINT");
  assert.deepEqual(signingIn.calls, ["log", "interrupt SIGINT", "fail", "finish"]);
  assert.equal(signingIn.run.reason, `stopped by a signal (SIGINT) while "signing in" was running (5 s)`);
});

test("sessionEnd — one end, whoever asks first; torn down even when finish throws", async () => {
  const { run, calls } = fakeRun({ finishThrows: true });
  const end = sessionEnd(run, { underWay: () => undefined, teardown: () => void calls.push("teardown") });
  const a = end("stop");
  const b = end("SIGTERM");
  assert.equal(a, b);
  await assert.rejects(a, /report could not be written/);
  assert.deepEqual(calls, ["finish", "teardown"]);
});

test("sessionEnd — a cleanup that did not finish is said, and is exit code 4 for a stop and a signal alike", async () => {
  const { run } = fakeRun({ cleanup: "INCOMPLETE — r1: timeout (the ledger keeps the Ids)" });
  const ended = await sessionEnd(run, { underWay: () => undefined, teardown: () => {} })("stop");
  assert.equal(ended.recordsMayBeLeft, true);
  assert.equal(sessionExitCode("stop", ended), 4);
  assert.equal(sessionExitCode("SIGTERM", ended), 4);
  assert.equal(sessionExitCode("SIGTERM", { recordsMayBeLeft: false }), 143);
  assert.equal(sessionExitCode("SIGINT", { recordsMayBeLeft: false }), 130);
});

test("onSessionSignals — the session's handler survives dropForeignStopHandlers in the order serve uses", () => {
  const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  const stops: StopSignal[] = [];
  const said: string[] = [];
  // serve: the session's handler first, then the browser opens (its library adds handlers), then the foreign ones go.
  const dispose = onSessionSignals({ stop: (sig) => void stops.push(sig), leave: () => assert.fail("no third signal here"), say: (l) => void said.push(l) });
  let foreignCalled = false;
  const foreign = (): void => void (foreignCalled = true);
  process.on("SIGTERM", foreign);
  process.on("SIGINT", foreign);
  try {
    dropForeignStopHandlers();
    assert.equal(process.listeners("SIGTERM").length, 1, "the session's handler is the one left");
    assert.equal(process.listeners("SIGINT").length, 1);
    // A SIGTERM after the browser opened, and its echo (the same signal relayed): one stop.
    for (const l of process.listeners("SIGTERM")) (l as (s: string) => void)("SIGTERM");
    for (const l of process.listeners("SIGTERM")) (l as (s: string) => void)("SIGTERM");
    assert.deepEqual(stops, ["SIGTERM"]);
    assert.equal(foreignCalled, false);
    assert.deepEqual(said, []);
  } finally {
    dispose();
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.off(sig, foreign);
      for (const l of before[sig]) if (!process.listeners(sig).includes(l)) process.on(sig, l as () => void);
    }
  }
});
