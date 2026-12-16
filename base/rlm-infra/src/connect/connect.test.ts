import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { OrgConnection, TransportTimeoutError } from "./connection";
import { ConnectionFactory } from "./factory";
import {
  assertSafeAlias,
  execFileWithTreeKill,
  isRedactedToken,
  parseAccessToken,
  parseOrgDisplay,
  LOGIN_TIMEOUT_MS,
  runSf,
  SfCliAuth,
  sfCliState,
  sfLoginWeb,
  sfLogout,
  sfUndo,
  SfSpawnUnavailableError,
  viaComSpec,
  type ExecFileFn,
} from "./sf-cli";
import { DEFAULT_PERSONA_ID, type AuthStrategy, type OrgCredentials } from "./types";

// ── the redacted-token fallback ───────────────────────────
//
// The defect this guards is that a redacted token is a VALID-LOOKING string: non-empty, so every
// check passes, and only the org rejects it — as `INVALID_AUTH_HEADER`, which reads as an expired
// login. Each test below asserts the positive half too, so a predicate that answered `true` to
// everything (and would route every org through the slow path) could not pass.

test("isRedactedToken — flags the CLI's placeholder AND passes a real token", () => {
  assert.equal(isRedactedToken("[REDACTED - use sf org auth show-access-token]"), true);
  assert.equal(isRedactedToken("00D5f000008xYzAEAU!AQEAQK7pR.x_9"), false);
});

test("parseAccessToken — returns the token from show-access-token", () => {
  const raw = JSON.stringify({ status: 0, result: { accessToken: "00D5f0!REAL" } });
  assert.equal(parseAccessToken(raw, "lab"), "00D5f0!REAL");
});

test("parseAccessToken — REFUSES a redacted token rather than passing it on", () => {
  // There is no third source, so returning it would send a string the org will reject onward and
  // move the failure to somewhere that cannot name its cause.
  const raw = JSON.stringify({ status: 0, result: { accessToken: "[REDACTED]" } });
  assert.throws(() => parseAccessToken(raw, "lab"), /redacted .* no third source|sf org login web/s);
});

test("parseAccessToken — a CLI error names the fix", () => {
  const raw = JSON.stringify({ status: 1, message: "No authorization information found" });
  assert.throws(() => parseAccessToken(raw, "lab"), /No authorization information found/);
});

// ── parseOrgDisplay — the pure seam of SfCliAuth ──────────

test("parseOrgDisplay — happy path", () => {
  const raw = JSON.stringify({
    status: 0,
    result: { accessToken: "tok", instanceUrl: "https://x.sandbox.my.salesforce.com", username: "u@x" },
  });
  assert.deepEqual(parseOrgDisplay(raw, "demo"), {
    accessToken: "tok",
    instanceUrl: "https://x.sandbox.my.salesforce.com",
    username: "u@x",
  });
});

test("parseOrgDisplay — tolerates a CLI banner and ANSI codes before the JSON", () => {
  const raw = `\x1b[33mWarning: sf update available\x1b[0m\n` +
    JSON.stringify({ status: 0, result: { accessToken: "t", instanceUrl: "https://i" } });
  assert.equal(parseOrgDisplay(raw, "demo").accessToken, "t");
});

test("parseOrgDisplay — CLI's own error message surfaces, not a wrapper", () => {
  const raw = JSON.stringify({ status: 1, message: "No authorization information found for demo." });
  assert.throws(() => parseOrgDisplay(raw, "demo"), /No authorization information found/);
});

test("parseOrgDisplay — missing token names the fix", () => {
  const raw = JSON.stringify({ status: 0, result: { username: "u@x" } });
  assert.throws(() => parseOrgDisplay(raw, "demo"), /sf org login web --alias demo/);
});

// ── assertSafeAlias — the one caller value that reaches a command line ──

test("assertSafeAlias — accepts the shapes a real alias takes", () => {
  for (const ok of ["demo", "qa2", "my-org", "my_org", "org.one", "user@example.com", "a+b", "A1"]) {
    assert.doesNotThrow(() => assertSafeAlias(ok), `${ok} is a legitimate alias`);
  }
});

test("assertSafeAlias — rejects everything a shell could act on", () => {
  // Not a style check. On Windows these values reach a `cmd.exe` command line, so each one is the
  // injection this guard exists to make impossible.
  for (const bad of ["a && whoami", "a|b", 'a"b', "a b", "a;b", "a`b`", "a$(id)", "a>out", "a\nb", ""]) {
    assert.throws(() => assertSafeAlias(bad), /may contain only/, `${JSON.stringify(bad)} must be refused`);
  }
  assert.throws(() => assertSafeAlias("x".repeat(81)), /may contain only/, "81 chars is over the cap");
});

test("SfCliAuth — refuses a hostile alias at CONSTRUCTION, before any spawn", () => {
  // At construction rather than at resolve(): an object that cannot be used safely should not exist.
  assert.throws(() => new SfCliAuth("demo && whoami"), /may contain only/);
});

// ── The floor under runSf: no shell metacharacter reaches an argv entry ──

test("runSf — refuses a shell metacharacter in ANY argument, before spawning", async () => {
  // The layer that catches a caller who never constructed an SfCliAuth. `runSf` is generic, so a
  // script taking an alias from argv could otherwise pass it straight to a cmd.exe command line —
  // the exact vector assertSafeAlias closes where the value's meaning IS known.
  for (const hostile of ["a&&b", "a|b", 'a"b', "a>out", "a<in", "a^b", "%PATH%", "a\nb", "a\rb"]) {
    const { exec, calls } = fakeExec([{ stdout: "never reached" }]);
    await assert.rejects(
      runSf(["org", "display", "--target-org", hostile], { platform: "win32", exec }),
      /shell metacharacter/,
      `${JSON.stringify(hostile)} must be refused`,
    );
    assert.equal(calls.length, 0, "refused BEFORE any spawn");
  }
});

test("runSf — does NOT refuse $ or backtick: no POSIX shell is ever involved", async () => {
  // Rung 1 uses no shell and rung 2 is cmd.exe. Refusing POSIX metacharacters would reject
  // legitimate values and buy nothing — and a guard that rejects valid input gets removed.
  const { exec } = fakeExec([{ stdout: "{}" }]);
  await assert.doesNotReject(runSf(["org", "display", "--target-org", "a$b`c"], { platform: "darwin", exec }));
});

// ── runSf — the two-rung ladder, both rungs testable on one OS ──

/** Records what was spawned, and fails the calls the test tells it to. */
function fakeExec(script: Array<{ stdout?: string; error?: NodeJS.ErrnoException & { stdout?: string; stderr?: string } }>) {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const exec: ExecFileFn = async (file, args) => {
    calls.push({ file, args });
    const next = script.shift();
    if (!next) throw new Error(`unexpected extra spawn: ${file} ${args.join(" ")}`);
    if (next.error) throw next.error;
    return { stdout: next.stdout ?? "", stderr: "" };
  };
  return { exec, calls };
}

const enoent = (extra: Record<string, unknown> = {}) =>
  Object.assign(new Error("spawn sf ENOENT") as NodeJS.ErrnoException, { code: "ENOENT" }, extra);

test("runSf — rung 1 answers, so nothing else is spawned (the Unix path, unchanged)", async () => {
  const { exec, calls } = fakeExec([{ stdout: '{"status":0}' }]);
  assert.equal(await runSf(["org", "display"], { platform: "darwin", exec }), '{"status":0}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, "sf", "spawned directly, no shell");
});

test("runSf — on Windows an ENOENT retries through ComSpec with the SAME argv", async () => {
  const { exec, calls } = fakeExec([{ error: enoent() }, { stdout: '{"status":0}' }]);
  const out = await runSf(["org", "display", "--target-org", "demo", "--json"], {
    platform: "win32",
    exec,
  });
  assert.equal(out, '{"status":0}');
  assert.equal(calls.length, 2, "rung 1 then rung 2");
  const expected = viaComSpec("sf", ["org", "display", "--target-org", "demo", "--json"]);
  assert.equal(calls[1]!.file, expected.file);
  assert.deepEqual(calls[1]!.args, expected.argv, "argv array, never a joined string");
});

test("runSf — off Windows an ENOENT does NOT spawn a second time", async () => {
  // The platform guard. Without it a missing `sf` on macOS would go ENOENT → cmd.exe → a second
  // ENOENT: a spawn for nothing, and two failures to attribute one cause to.
  //
  // `spawnRetries: 1` — this test is about the PLATFORM guard (one rung, not two), a different
  // question from whether a failed attempt is retried. See the dedicated retry tests below for that.
  const { exec, calls } = fakeExec([{ error: enoent() }]);
  await assert.rejects(
    runSf(["org", "display"], { platform: "darwin", exec, spawnRetries: 1 }),
    /npm install --global @salesforce\/cli/,
  );
  assert.equal(calls.length, 1);
});

test("runSf — a non-zero exit carrying stdout is NOT a failure: the CLI's JSON is the answer", async () => {
  // How the CLI reports "no authorization information found": exit 1, JSON on stdout. Throwing here
  // would lose the only message worth showing.
  const failure = Object.assign(new Error("Command failed") as NodeJS.ErrnoException, {
    code: 1,
    stdout: '{"status":1,"message":"No authorization information found for demo."}',
  });
  const { exec } = fakeExec([{ error: failure }]);
  const out = await runSf(["org", "display"], { platform: "darwin", exec });
  assert.throws(() => parseOrgDisplay(out, "demo"), /No authorization information found/);
});

test("runSf — both rungs failing names the install command and QUOTES the CLI, never parses it", async () => {
  // The message must not depend on matching English: a localised Windows says "not recognized as an
  // internal or external command" in the system language, so a pattern would silently stop matching —
  // and a detector that stops matching reports success.
  //
  // `spawnRetries: 1` — this test is about the MESSAGE the two rungs produce together, a different
  // question from whether a failed attempt is retried. See the dedicated retry tests below for that.
  const { exec } = fakeExec([
    { error: enoent({ stderr: "" }) },
    { error: enoent({ stderr: '"sf" is not recognized as an internal or external command' }) },
  ]);
  await assert.rejects(
    runSf(["org", "display"], { platform: "win32", exec, spawnRetries: 1 }),
    (e: Error) => {
      assert.match(e.message, /npm install --global @salesforce\/cli/);
      assert.match(e.message, /sf org login web/);
      assert.match(e.message, /is not recognized/, "the CLI's own words are included verbatim");
      return true;
    },
  );
});

// ── The retry, added after the transient spawn flake was measured TWICE in one live session ──
//
// Both rungs answering ENOENT once is ambiguous: it could be a genuinely missing CLI, or it could be
// the OS briefly failing to spawn ANYTHING (antivirus scanning, a filesystem-cache/PATH race). Only
// retrying tells the two apart — a fake CLI truly absent stays absent on the second attempt too.

test("runSf — retries a fully-failed spawn and succeeds on a later attempt", async () => {
  const noSleep = async () => {};
  // Attempt 1: both rungs ENOENT. Attempt 2: rung 1 answers. Never reaches a third attempt.
  const { exec, calls } = fakeExec([
    { error: enoent() },
    { error: enoent() },
    { stdout: '{"status":0}' },
  ]);
  const out = await runSf(["org", "display"], {
    platform: "win32",
    exec,
    sleeper: noSleep,
    spawnRetryDelayMs: 1,
  });
  assert.equal(out, '{"status":0}');
  assert.equal(calls.length, 3, "2 spawns for the failed attempt, 1 for the attempt that answered");
});

test("runSf — exhausts its retries and THEN reports the install message, not before", async () => {
  const noSleep = async () => {};
  // Three attempts × two rungs each = 6 ENOENT spawns before giving up, with spawnRetries: 3.
  const { exec, calls } = fakeExec(Array.from({ length: 6 }, () => ({ error: enoent() })));
  await assert.rejects(
    runSf(["org", "display"], {
      platform: "win32",
      exec,
      sleeper: noSleep,
      spawnRetryDelayMs: 1,
      spawnRetries: 3,
    }),
    (e: Error) => {
      assert.ok(e instanceof SfSpawnUnavailableError);
      assert.match(e.message, /npm install --global @salesforce\/cli/);
      return true;
    },
  );
  assert.equal(calls.length, 6, "3 attempts, 2 rungs each, none skipped");
});

test("runSf — never retries a non-ENOENT failure, even once", async () => {
  // A timeout or a real CLI crash is a fact about that attempt; retrying it wastes time on something
  // a second try cannot fix and could mask a genuine problem behind a delay.
  const noSleep = async () => {};
  const timeout = Object.assign(new Error("timed out") as NodeJS.ErrnoException, { code: "ETIMEDOUT" });
  const { exec, calls } = fakeExec([{ error: timeout }]);
  await assert.rejects(
    runSf(["org", "display"], { platform: "win32", exec, sleeper: noSleep, spawnRetries: 3 }),
    /timed out/,
  );
  assert.equal(calls.length, 1, "no retry for a failure that is not the spawn-unavailable case");
});

test("runSf — a non-ENOENT spawn error surfaces as itself (a timeout is not a missing CLI)", async () => {
  const timeout = Object.assign(new Error("timed out") as NodeJS.ErrnoException, { code: "ETIMEDOUT" });
  const { exec, calls } = fakeExec([{ error: timeout }]);
  await assert.rejects(runSf(["org", "display"], { platform: "win32", exec }), /timed out/);
  assert.equal(calls.length, 1, "no ComSpec retry for a failure that is not ENOENT");
});

// ── execFileWithTreeKill — the orphan fix ──────────────────
//
// The defect: `execFile`'s own `timeout` kills only the ONE process it spawned. On Windows that is
// `cmd.exe` (rung 2's wrapper), and the real `sf` work runs in a grandchild `cmd.exe` never tracks —
// killing the wrapper does not cascade, so the grandchild is orphaned and runs forever. Measured live:
// five such orphans, each idle 90-150 minutes, every one's own parent PID already gone.
//
// These tests spawn a REAL child (`node -e …`) rather than faking `execFile`, because the defect is in
// how `execFile`'s callback/timeout interacts with a real process tree — a fake would test nothing. The
// win32 branch is exercised via the `platform` override (see `execFileWithTreeKill`'s own doc comment),
// so this runs the same on every OS the test suite itself runs on, and `killTreeFn` is a spy rather than
// the real `taskkill`, so no OS-specific process-killing tool is invoked from a test.

const EXEC_OPTS = { encoding: "utf-8" as const, timeout: 5000, env: process.env };

test("execFileWithTreeKill — resolves stdout, same shape as the old promisified execFile", async () => {
  const out = await execFileWithTreeKill(
    process.execPath,
    ["-e", "process.stdout.write('hi')"],
    EXEC_OPTS,
  );
  assert.equal(out.stdout, "hi");
});

test("execFileWithTreeKill — a failing command rejects with stdout/stderr attached, same as promisify(execFile)", async () => {
  await assert.rejects(
    execFileWithTreeKill(
      process.execPath,
      ["-e", "process.stdout.write('partial'); process.exit(1)"],
      EXEC_OPTS,
    ),
    (e: NodeJS.ErrnoException & { stdout?: string }) => {
      assert.equal(e.stdout, "partial", "the CLI's own output must still be readable off a rejected error");
      return true;
    },
  );
});

test("execFileWithTreeKill — on win32, kills the TREE (not just waits) once a child outlives the timeout", async () => {
  const killed: number[] = [];
  const start = Date.now();
  await assert.rejects(
    execFileWithTreeKill(
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"], // outlives the 150ms timeout below
      { ...EXEC_OPTS, timeout: 150 },
      { platform: "win32", killTreeFn: (pid) => killed.push(pid) },
    ),
  );
  assert.equal(killed.length, 1, "killTreeFn fires exactly once for the process execFile itself spawned");
  assert.ok(Number.isInteger(killed[0]) && killed[0]! > 0, "a real pid, not a placeholder");
  assert.ok(Date.now() - start < 4000, "the tree-kill timer fired at the timeout, not after the full sleep");
});

test("execFileWithTreeKill — off Windows, the extra timer is never armed even if the child outlives the timeout", async () => {
  const killed: number[] = [];
  await assert.rejects(
    execFileWithTreeKill(
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"],
      { ...EXEC_OPTS, timeout: 150 },
      { platform: "darwin", killTreeFn: (pid) => killed.push(pid) },
    ),
  );
  assert.equal(killed.length, 0, "rung 1 spawns the real binary with no wrapper, so there is no tree to lose");
});

test("execFileWithTreeKill — a child that finishes before the timeout never triggers killTreeFn", async () => {
  const killed: number[] = [];
  await execFileWithTreeKill(
    process.execPath,
    ["-e", "process.stdout.write('fast')"],
    { ...EXEC_OPTS, timeout: 5000 },
    { platform: "win32", killTreeFn: (pid) => killed.push(pid) },
  );
  assert.equal(killed.length, 0, "the timer must be cleared on a normal exit, not left to fire later");
});

// ── OrgConnection — transport behaviour with a fake fetch ──

const PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: true,
  authMethod: "sf-cli",
};

function fakeAuth(): AuthStrategy & { invalidated: number } {
  const creds: OrgCredentials = { accessToken: "tok", instanceUrl: "https://i" };
  return {
    kind: "sf-cli",
    invalidated: 0,
    resolve: async () => creds,
    invalidate() {
      this.invalidated++;
    },
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("query — follows nextRecordsUrl to completion", async () => {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/query?q="))
      return json({ records: [{ Id: "1" }], totalSize: 2, done: false, nextRecordsUrl: "/services/data/v62.0/query/next-1" });
    return json({ records: [{ Id: "2" }], totalSize: 2, done: true });
  };
  const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn);
  const r = await conn.query("SELECT Id FROM Product2");
  assert.equal(r.records.length, 2);
  assert.equal(r.truncated, false);
  assert.equal(calls.length, 2);
});

test("query — caller's maxRows produces an EXPLICIT partial, never a silent one", async () => {
  const fetchFn: typeof fetch = async () =>
    json({ records: [{ Id: "1" }, { Id: "2" }, { Id: "3" }], totalSize: 3, done: true });
  const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn);
  const r = await conn.query("SELECT Id FROM Product2", { maxRows: 2 });
  assert.equal(r.records.length, 2);
  assert.equal(r.truncated, true);
});

test("request — 401 invalidates the strategy and retries exactly once", async () => {
  const auth = fakeAuth();
  let attempt = 0;
  const fetchFn: typeof fetch = async () =>
    ++attempt === 1 ? json([{ errorCode: "INVALID_SESSION_ID", message: "expired" }], 401) : json({ ok: 1 });
  const conn = new OrgConnection(PROFILE, auth, undefined, fetchFn);
  assert.deepEqual(await conn.request("/limits"), { ok: 1 });
  assert.equal(auth.invalidated, 1);
});

test("request — a second 401 surfaces instead of looping", async () => {
  const fetchFn: typeof fetch = async () => json([{ errorCode: "INVALID_SESSION_ID", message: "expired" }], 401);
  const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn);
  await assert.rejects(conn.request("/limits"), /expired/);
});

// ── A network failure — undici's `TypeError: fetch failed`, the system code on its `cause` ──

const fetchFailed = (code?: string) => Object.assign(new TypeError("fetch failed"), code ? { cause: Object.assign(new Error(code), { code }) } : {});

function flaky(failures: Array<TypeError>, then: () => Response = () => json({ ok: 1 })) {
  const sent: string[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    sent.push(init?.method ?? "GET");
    const next = failures.shift();
    if (next) throw next;
    return then();
  };
  const waited: number[] = [];
  const opts = { retryDelaysMs: [10_000, 15_000], sleep: async (ms: number) => void waited.push(ms) };
  return { sent, waited, conn: new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn, opts) };
}

test("request — a READ that hits a network failure is retried with back-off, and succeeds", async () => {
  const { conn, sent, waited } = flaky([fetchFailed("ECONNRESET"), fetchFailed("UND_ERR_SOCKET")]);
  assert.deepEqual(await conn.request("/query?q=x"), { ok: 1 });
  assert.equal(sent.length, 3);
  assert.deepEqual(waited, [10_000, 15_000], "10 s, then 15 s — the throttle rule after an error");
});

test("request — a read still failing after every wait surfaces WITH its cause code and the attempt count", async () => {
  const { conn, sent } = flaky([fetchFailed("ECONNRESET"), fetchFailed("ECONNRESET"), fetchFailed("ECONNRESET")]);
  await assert.rejects(conn.request("/query?q=SELECT+secret"), (e: Error) => {
    assert.match(e.message, /fetch failed \(ECONNRESET\) — GET \/query, 3 attempt\(s\)/);
    assert.doesNotMatch(e.message, /secret/, "the query string never reaches the message");
    return true;
  });
  assert.equal(sent.length, 3, "and it stops — an unreachable org is not hammered");
});

// Rewritten: a write whose connection never opened used to be sent again. A transport failure carries no HTTP
// answer, so no mutating call is re-sent after one, whatever the failure code says.
test("request — a WRITE whose connection never opened is NOT sent again either: no mutating call is re-sent after a transport failure", async () => {
  const { conn, sent, waited } = flaky([fetchFailed("ECONNREFUSED")], () => json({ id: "001X", success: true }, 201));
  await assert.rejects(
    conn.request("/sobjects/Account", { method: "POST", body: { Name: "x" } }),
    /outcome is unknown.*not retried/,
  );
  assert.deepEqual(sent, ["POST"]);
  assert.deepEqual(waited, []);
});

test("request — NEGATIVE: a WRITE that failed on an open connection is NOT sent again — it may have created a record", async () => {
  const { conn, sent, waited } = flaky([fetchFailed("ECONNRESET")], () => json({ id: "001DUP", success: true }, 201));
  await assert.rejects(
    conn.request("/sobjects/Account", { method: "POST", body: { Name: "x" } }),
    /fetch failed \(ECONNRESET\) — POST \/sobjects\/Account: the outcome is unknown.*not retried/,
  );
  assert.deepEqual(sent, ["POST"], "one POST — a second could be a duplicate record");
  assert.deepEqual(waited, []);
});

// Rewritten: a DELETE used to be exempt and sent again. It is a mutating call like any other — one fetch, no retry.
test("request — a DELETE on a dropped connection is NOT sent again: the outcome is unknown and it says so", async () => {
  const { conn, sent, waited } = flaky([fetchFailed("ECONNRESET")], () => json(null, 204));
  await assert.rejects(conn.request("/sobjects/Account/001X", { method: "DELETE" }), /outcome is unknown.*not retried/);
  assert.deepEqual(sent, ["DELETE"]);
  assert.deepEqual(waited, []);
});

test("request — PATCH and PUT are never re-sent after a transport failure", async () => {
  for (const method of ["PATCH", "PUT"]) {
    const { conn, sent } = flaky([fetchFailed("ECONNRESET")]);
    await assert.rejects(conn.request("/sobjects/Account/001X", { method, body: {} }), /not retried/);
    assert.deepEqual(sent, [method]);
  }
});

// A GET is a read only when it does not mutate: the mark, or the executeAnonymous path, takes away the deadline
// and the re-send.
test("request — a GET marked as mutating, or one to executeAnonymous with NO mark, has no timer and is fetched once after a network failure", async () => {
  const cases: Array<[string, { mutates?: boolean }]> = [
    ["/some/endpoint", { mutates: true }],
    ["/tooling/executeAnonymous?anonymousBody=x", {}],
    ["/services/data/v62.0/tooling/executeAnonymous?anonymousBody=x", {}],
  ];
  for (const [path, init] of cases) {
    const signals: Array<AbortSignal | undefined> = [];
    let fetches = 0;
    const fetchFn = (async (_u: string, i?: RequestInit) => {
      fetches++;
      signals.push(i?.signal ?? undefined);
      throw fetchFailed("ECONNRESET");
    }) as unknown as typeof fetch;
    const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn, { sleep: async () => assert.fail("must not wait") });
    await assert.rejects(conn.request(path, init), /outcome is unknown.*not retried/, path);
    assert.equal(fetches, 1, `${path}: exactly one fetch`);
    assert.equal(signals[0], undefined, `${path}: no abort signal`);
  }
});

test("request — a hung mutating GET is not cut off by a timer: it waits for the org's answer", async () => {
  let release!: (r: Response) => void;
  let seenSignal: AbortSignal | undefined | null = null;
  const fetchFn = ((_u: string, i?: RequestInit) => {
    seenSignal = i?.signal;
    return new Promise<Response>((r) => (release = r));
  }) as unknown as typeof fetch;
  const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn);
  const pending = conn.request("/tooling/executeAnonymous?anonymousBody=x", { mutates: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seenSignal, undefined, "nothing of this tool can abort it");
  release(json({ compiled: true, success: true }));
  assert.deepEqual(await pending, { compiled: true, success: true });
});

test("request — a plain GET read carries the deadline signal and keeps the source's retry: THREE attempts (two waits) after network failures", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  let fetches = 0;
  const fetchFn = (async (_u: string, i?: RequestInit) => {
    fetches++;
    signals.push(i?.signal ?? undefined);
    throw fetchFailed("ECONNRESET");
  }) as unknown as typeof fetch;
  const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn, { sleep: async () => {} });
  await assert.rejects(conn.request("/limits"), /3 attempt\(s\)/);
  assert.equal(fetches, 3);
  assert.ok(signals.every((s) => s instanceof AbortSignal), "every attempt carries the deadline");
});

test("request — a mutating call IS re-sent once after a 401 (the org executed nothing): the behaviour main already had", async () => {
  const auth = fakeAuth();
  let n = 0;
  const fetchFn = (async () => (++n === 1 ? json([{ errorCode: "INVALID_SESSION_ID", message: "expired" }], 401) : json({ id: "1" }, 201))) as unknown as typeof fetch;
  const conn = new OrgConnection(PROFILE, auth, undefined, fetchFn);
  await conn.request("/sobjects/Account", { method: "POST", body: {} });
  assert.equal(n, 2);
  assert.equal(auth.invalidated, 1);
});

test("request — an HTTP error is not a network failure: no retry", async () => {
  let n = 0;
  const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, async () => (n++, json([{ errorCode: "INVALID_TYPE", message: "no" }], 400)), {
    sleep: async () => assert.fail("must not wait"),
  });
  await assert.rejects(conn.request("/query?q=x"), /INVALID_TYPE/);
  assert.equal(n, 1);
});

test("request — REST error keeps the org's errorCode", async () => {
  const fetchFn: typeof fetch = async () => json([{ errorCode: "INVALID_TYPE", message: "sObject type 'Nope' is not supported." }], 400);
  const conn = new OrgConnection(PROFILE, fakeAuth(), undefined, fetchFn);
  await assert.rejects(conn.request("/query?q=x"), (e: Error & { errorCode?: string }) => {
    assert.equal(e.errorCode, "INVALID_TYPE");
    return true;
  });
});

// ── ConnectionFactory — cached per org AND identity, never process-wide ──

test("factory — same org+identity reuses; another identity or org does not; two factories never share", () => {
  const f1 = new ConnectionFactory();
  const a = f1.get(PROFILE);
  assert.equal(f1.get({ ...PROFILE }), a); // same key → the same access object
  assert.equal(f1.get(PROFILE, DEFAULT_PERSONA_ID), a); // naming the default is the same partition
  // Another identity must be BOUND — an unbound persona is refused, not cached (identity.test.ts owns that).
  const bound = { ...PROFILE, personas: { other: { alias: "other", username: "other@example.invalid" } } };
  assert.notEqual(f1.get(bound, "other"), a); // same org, another identity → another
  assert.notEqual(f1.get({ ...PROFILE, org: "other", alias: "other" }), a); // another org → another
  assert.notEqual(new ConnectionFactory().get(PROFILE), a); // no process-wide state
});

test("factory — conn and strategy in one result are BOUND: invalidate() on the strategy reaches the conn's next request", async () => {
  // A fake that caches like the real one, so the test can show a request that does NOT see a new
  // token (the cache is real) before showing one that does (invalidate cleared it). Without the
  // first half, a factory that built a second strategy behind the conn's back would still pass.
  let token = "tok1";
  let cached: OrgCredentials | null = null;
  const strategy: AuthStrategy = {
    kind: "sf-cli",
    resolve: async () => (cached ??= { accessToken: token, instanceUrl: "https://i" }),
    invalidate() {
      cached = null;
    },
  };
  const seen: string[] = [];
  const fetchFn: typeof fetch = async (_url, init) => {
    seen.push(String(new Headers(init?.headers).get("Authorization")));
    return json({ totalSize: 0, done: true, records: [] });
  };

  const access = new ConnectionFactory(undefined, { build: () => strategy, fetchFn }).get(PROFILE);
  assert.equal(access.strategy, strategy, "get() returns the very strategy the conn was built on");

  await access.conn.request("/query?q=x");
  token = "tok2";
  await access.conn.request("/query?q=x"); // negative control: cached, so still the OLD token
  access.strategy.invalidate(); // the caller holds the strategy — the UI door's retry does exactly this
  await access.conn.request("/query?q=x"); // and the conn's next request sees the NEW one

  assert.deepEqual(seen, ["Bearer tok1", "Bearer tok1", "Bearer tok2"]);
});

// ── sfLoginWeb / sfLogout — a fixed argv, a person's timeout, and the CLI's own verdict ──

test("sfLoginWeb — fixed argv with the browser, a timeout sized for a person, the stored username back", async () => {
  const seen: Array<{ args: readonly string[]; timeout: number }> = [];
  const exec: ExecFileFn = async (_f, args, o) => {
    seen.push({ args, timeout: o.timeout });
    return {
      stdout: JSON.stringify({ status: 0, result: { username: "seller@example.com", instanceUrl: "https://lab.my.salesforce.com" } }),
      stderr: "",
    };
  };
  const user = await sfLoginWeb(
    { alias: "lab-seller", instanceUrl: "https://example.my.salesforce.com", browser: "chrome" },
    { platform: "darwin", exec },
  );
  // The instance the CLI STORED, not the one typed: a login through a generic URL lands on My Domain.
  assert.deepEqual(user, { username: "seller@example.com", instanceUrl: "https://lab.my.salesforce.com" });
  assert.deepEqual(seen[0]!.args, [
    "org", "login", "web", "--alias", "lab-seller", "--instance-url", "https://example.my.salesforce.com",
    "--browser", "chrome", "--json",
  ]);
  assert.equal(seen[0]!.timeout, LOGIN_TIMEOUT_MS, "15 s is a read's budget, not a person signing in");
});

test("sfLoginWeb — no browser named → no --browser flag (the system default decides)", async () => {
  const { exec, calls } = fakeExec([{ stdout: JSON.stringify({ status: 0, result: { username: "u@example.com" } }) }]);
  await sfLoginWeb({ alias: "lab", instanceUrl: "https://example.my.salesforce.com" }, { platform: "darwin", exec });
  assert.equal(calls[0]!.args.includes("--browser"), false);
});

test("sfLoginWeb — the CLI's refusal is the error, and a non-https instance URL never reaches a spawn", async () => {
  const { exec, calls } = fakeExec([{ stdout: JSON.stringify({ status: 1, message: "AuthTimeoutError" }) }]);
  await assert.rejects(
    sfLoginWeb({ alias: "lab", instanceUrl: "https://example.my.salesforce.com" }, { platform: "darwin", exec }),
    /did not complete: AuthTimeoutError/,
  );
  await assert.rejects(
    sfLoginWeb({ alias: "lab", instanceUrl: "http://example.com/x?y" }, { platform: "darwin", exec }),
    /refusing to log in/,
  );
  assert.equal(calls.length, 1, "the bad URL was refused before spawning");
});

test("sfLogout — logs out exactly the alias named, without a prompt", async () => {
  const { exec, calls } = fakeExec([{ stdout: '{"status":0}' }]);
  await sfLogout("lab-seller", { platform: "darwin", exec });
  assert.deepEqual(calls[0]!.args, ["org", "logout", "--target-org", "lab-seller", "--no-prompt", "--json"]);
});

// ── The CLI's state before a sign-in, and the undo after one — see sign-in.ts ──

test("sfCliState — aliases and the usernames holding a sign-in; NO token survives the read", async () => {
  const { exec, calls } = fakeExec([
    { stdout: JSON.stringify({ status: 0, result: [{ alias: "lab", value: "me@example.com" }, { alias: "lab-seller", value: "s@example.com" }] }) },
    { stdout: JSON.stringify({ status: 0, result: [{ username: "me@example.com", accessToken: "00Dxx!SECRET", alias: "lab" }, { username: "s@example.com", accessToken: "00Dxx!SECRET2" }] }) },
  ]);
  const state = await sfCliState({ platform: "darwin", exec });
  assert.deepEqual([...state.aliases], [["lab", "me@example.com"], ["lab-seller", "s@example.com"]]);
  assert.deepEqual([...state.usernames].sort(), ["me@example.com", "s@example.com"]);
  assert.equal(JSON.stringify({ a: [...state.aliases], u: [...state.usernames] }).includes("SECRET"), false);
  assert.deepEqual(calls.map((c) => c.args.slice(0, 3)), [["alias", "list", "--json"], ["org", "list", "auth"]]);
});

test("sfUndo — each step is one fixed argv, in order; a username is logged out BY USERNAME, never via an alias", async () => {
  const { exec, calls } = fakeExec([{ stdout: '{"status":0}' }, { stdout: '{"status":0}' }, { stdout: '{"status":0}' }]);
  await sfUndo(
    [
      { op: "logout", username: "stranger@example.com" },
      { op: "alias-set", alias: "lab", username: "me@example.com" },
      { op: "alias-unset", alias: "lab-new" },
    ],
    { platform: "darwin", exec },
  );
  assert.deepEqual(calls.map((c) => c.args), [
    ["org", "logout", "--target-org", "stranger@example.com", "--no-prompt", "--json"],
    ["alias", "set", "lab=me@example.com", "--json"],
    ["alias", "unset", "lab-new", "--no-prompt", "--json"],
  ]);
});

// Only READS have a deadline. A write cut off by a timer is a write whose outcome nobody knows, and the tool has
// no policy for that yet — so a write is sent with no timer at all and waits for the org.
test("request — a READ carries a deadline and a timed-out one is TransportTimeoutError; a WRITE carries no timer at all", async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    signals.push(init?.signal ?? undefined);
    if (init?.method === "POST") return { status: 201, ok: true, json: async () => ({ id: "001" }) };
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as unknown as typeof fetch;
  const conn = new OrgConnection({ ...PROFILE, apiVersion: "62.0" }, fakeAuth(), undefined, fetchFn);
  await conn.request("/sobjects/Account", { method: "POST", body: {} });
  assert.equal(signals.at(-1), undefined, "a write is sent with no abort signal — no timer of this tool can cut it off");
  await assert.rejects(() => conn.request("/limits"), (e: unknown) => e instanceof TransportTimeoutError && !/applied/.test(e.message));
  assert.ok(signals.at(-1) instanceof AbortSignal, "a read carries the deadline");
});

test("request — an abort the tool did not cause on a WRITE is not relabelled as a deadline", async () => {
  const fetchFn = (async () => {
    throw new DOMException("aborted elsewhere", "AbortError");
  }) as unknown as typeof fetch;
  const conn = new OrgConnection({ ...PROFILE, apiVersion: "62.0" }, fakeAuth(), undefined, fetchFn);
  await assert.rejects(
    () => conn.request("/sobjects/Account", { method: "POST", body: {} }),
    (e: unknown) => !(e instanceof TransportTimeoutError),
  );
});

test("request — a read's deadline that fires while the BODY is read is TransportTimeoutError, never a null answer", async () => {
  const fetchFn = (async () => ({
    status: 200,
    ok: true,
    json: async () => {
      throw new DOMException("body deadline expired", "AbortError");
    },
  })) as unknown as typeof fetch;
  const conn = new OrgConnection({ ...PROFILE, apiVersion: "62.0" }, fakeAuth(), undefined, fetchFn);
  await assert.rejects(() => conn.request("/limits"), (e: unknown) => e instanceof TransportTimeoutError);
  // A body that is merely not JSON keeps its old answer.
  const plain = new OrgConnection({ ...PROFILE, apiVersion: "62.0" }, fakeAuth(), undefined, (async () => ({
    status: 200,
    ok: true,
    json: async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    },
  })) as unknown as typeof fetch);
  assert.equal(await plain.request("/limits"), null);
});
