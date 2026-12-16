// ══════════════════════════════════════════════════════════
// ── The Restart contract: npm must forward exit 75 ─────────
// ══════════════════════════════════════════════════════════
//
// `scripts/launch.mjs` restarts the server when it exits with 75, and `rlm-app/src/server.ts` produces
// that code when the UI's Restart button is pressed. Between the two sits `npm run serve`, which means
// the contract depends on npm forwarding a child's exit code verbatim through its own wrapper process.
//
// That was MEASURED before the launcher was written (npm 11.6.2: forwarded, and `--silent` leaves no
// `npm ERR!` block). It is pinned HERE because a measurement on one machine is not a guarantee on
// anyone else's — the first report of it failing came from a Windows machine with a different npm —
// and because a future npm could change it, in which case Restart would break silently, the worst
// outcome for a button whose whole job is to bring the tool back.
//
// This test spawns npm for real. That costs a few hundred milliseconds and is worth it: a mocked npm
// would pin our belief about npm rather than npm's behaviour, which is the thing in doubt.

import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { spawnCli, spawnCliAsync } from "./lib/cli.mjs";

const RESTART_CODE = 75;

// A throwaway package, so nothing here depends on this repo's own scripts. `exit-75` writes to stdout
// first: the real server streams its log before exiting, and a wrapper that swallowed output while
// forwarding the code would still break the launcher's window.
const dir = mkdtempSync(join(tmpdir(), "rlm-exit75-"));
writeFileSync(
  join(dir, "package.json"),
  JSON.stringify({
    name: "exit-code-probe",
    version: "1.0.0",
    private: true,
    scripts: { boom: "node boom.js" },
  }),
);
writeFileSync(join(dir, "boom.js"), `process.stdout.write("log line\\n");\nprocess.exit(${RESTART_CODE});\n`);

after(() => rmSync(dir, { recursive: true, force: true }));

test("npm run --silent forwards exit 75 verbatim — the Restart contract", () => {
  const run = spawnCli("npm", ["run", "--silent", "boom"], { cwd: dir });

  assert.equal(run.notFound, false, "npm must be runnable for this suite to mean anything");
  assert.equal(
    run.status,
    RESTART_CODE,
    "npm did not forward the child's exit code. scripts/launch.mjs cannot see a Restart request " +
      "through `npm run`; spawn tsx directly instead (see the decision note in launch.mjs).",
  );
  assert.match(run.stdout, /log line/, "the child's own output still reaches the terminal");
});

test("npm run --silent prints no npm ERR! block for the restart signal", () => {
  const run = spawnCli("npm", ["run", "--silent", "boom"], { cwd: dir });

  // 75 is an expected signal, not a failure. An `npm ERR!` wall printed on every restart, in the
  // window the user is watching, would read as something having gone wrong.
  assert.doesNotMatch(run.stderr ?? "", /npm ERR!/, "npm reported the restart signal as an error");
});

test("spawnCli reports a missing binary as notFound rather than throwing", () => {
  // The launcher branches on this to tell "npm is not installed" from "npm ran and failed", and those
  // need different messages. A throw here would collapse the two.
  const run = spawnCli("definitely-not-a-real-binary-rlm", ["--version"], { cwd: dir });
  assert.equal(run.notFound, true);
});

// ══════════════════════════════════════════════════════════
// ── The port probe answers WHO, not merely whether ─────────
// ══════════════════════════════════════════════════════════
//
// The launcher used to treat any HTTP reply on its port as "we are already running". A different
// checkout of this platform serving the same port therefore satisfied it: the launcher started nothing
// and reported success, while the page that opened belonged to the other repository. Measured on this
// machine, and it is the ordinary case rather than an edge — a template is cloned once per client and
// every clone defaults to the same port.
//
// Driven through the real `launch.mjs` against a stub server, because the thing under test is the
// launcher's DECISION, and `answering()` cannot be imported: launch.mjs runs on import by design.
// Both cases asserted here exit before anything is started, so no server is left behind.

/**
 * A stub that answers `/api/health` with the given root — and, when given, the org it claims to serve —
 * and 404 for everything else. `org` omitted models a server from before the endpoint reported one.
 */
function stubHealth(projectRoot, org, extra = {}) {
  const server = createServer((req, res) => {
    if (req.url === "/api/health" && projectRoot !== null) {
      res.writeHead(200, { "Content-Type": "application/json" });
      // A DIGEST, not the path — the wire format under test. The real endpoint hashes because an
      // absolute root is a machine path with a username in it, and an HTTP response is not a place for
      // one. The stub has to hash identically or the comparison is not the one that ships.
      // `extra` carries the takeover fields (`pid`, `inFlight`); omitted models a server from before them.
      res.end(JSON.stringify({ projectId: idOf(projectRoot), ...(org ? { org } : {}), ...extra }));
      return;
    }
    res.writeHead(404).end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** `sha256(realpath(root))`, hex — the same construction the server and the launcher both use. */
const idOf = (root) => createHash("sha256").update(realpathSync(root)).digest("hex");

// launch.mjs checks the org config EXISTS before it probes the port, so these cases need a real file —
// with a fixture path they exited on the missing config and never reached the decision under test.
// Never parsed here: all three cases return before a server is started. The host is deliberately
// `example.invalid` rather than a sandbox domain, which the leak gate's structural tier would flag.
const ORG_ARG = join(dir, "probe-org.json");
writeFileSync(
  ORG_ARG,
  JSON.stringify(
    { org: "probe", alias: "probe", instanceUrl: "https://example.invalid", isSandbox: true, authMethod: "sf-cli" },
    null,
    2,
  ),
);

test("launch — a port answering for THIS project is reported as already running, and starts nothing", async () => {
  const { server, port } = await stubHealth(ROOT);
  try {
    const run = await spawnCliAsync("npm", ["run", "--silent", "launch", "--", ORG_ARG, "--port", String(port)], {
      cwd: ROOT,
    });
    assert.equal(run.status, 0, "a second launch of the same project is not a failure");
    assert.match(String(run.stdout), /already running/);
    // This stub reports no org — a server from before health carried one. It is still ours, and the
    // output must SAY the org was not checked rather than imply it matches.
    assert.match(String(run.stdout), /could not be asked WHICH org/, "the unchecked org must be stated");
  } finally {
    server.close();
  }
});

test("launch — THIS project serving THIS org is already running, and says which org", async () => {
  const { server, port } = await stubHealth(ROOT, "probe");
  try {
    const run = await spawnCliAsync("npm", ["run", "--silent", "launch", "--", ORG_ARG, "--port", String(port)], {
      cwd: ROOT,
    });
    assert.equal(run.status, 0);
    assert.match(String(run.stdout), /already running/);
    assert.match(String(run.stdout), /serving org "probe"/, "the org is named, so a reader can check it is the right one");
  } finally {
    server.close();
  }
});

test("launch — THIS project serving a DIFFERENT org is refused by name, never 'already running'", async () => {
  // The measured defect: the UI kept the previous org's profile, /api/limits answered 500 for an alias
  // whose auth had been revoked, and the launcher had said "already running". Same project, wrong org,
  // and the message has to name BOTH orgs and the ways out — never a silent switch, never a kill.
  const { server, port } = await stubHealth(ROOT, "some-other-org");
  try {
    const run = await spawnCliAsync("npm", ["run", "--silent", "launch", "--", ORG_ARG, "--port", String(port)], {
      cwd: ROOT,
    });
    assert.equal(run.status, 1, "a server on the wrong org is a refusal, not a success");
    assert.doesNotMatch(String(run.stdout), /already running/);
    assert.match(String(run.stderr), /serving org "some-other-org", not "probe"/);
    assert.match(String(run.stderr), /--port/, "and it names a way out");
  } finally {
    server.close();
  }
});

test("launch — a port answering for a DIFFERENT project is refused by name, not called ours", async () => {
  const { server, port } = await stubHealth(dir);
  try {
    const run = await spawnCliAsync("npm", ["run", "--silent", "launch", "--", ORG_ARG, "--port", String(port)], {
      cwd: ROOT,
    });
    // Exit 1, because starting would fail on bind and "already running" would point the user at
    // somebody else's tool. The message has to say which of the two it is.
    assert.equal(run.status, 1, "a foreign server on the port is a refusal, not a success");
    assert.match(String(run.stderr), /NOT this project/);
    assert.match(String(run.stderr), /--port/, "and it names the way out");
  } finally {
    server.close();
  }
});

test("launch — a port answering but with no health endpoint is treated as foreign, not as ours", async () => {
  // The fail-safe direction, and it has one known cost worth stating: an OLDER instance of this same
  // repository, from before `/api/health` existed, also reads as foreign. That refuses instead of
  // misreporting, which is the right way for this to be wrong.
  const { server, port } = await stubHealth(null);
  try {
    const run = await spawnCliAsync("npm", ["run", "--silent", "launch", "--", ORG_ARG, "--port", String(port)], {
      cwd: ROOT,
    });
    assert.equal(run.status, 1);
    assert.match(String(run.stderr), /NOT this project/);
  } finally {
    server.close();
  }
});

// ══════════════════════════════════════════════════════════
// ── Takeover: this project's server is stopped by ITS pid, never while a run is in flight ──
// ══════════════════════════════════════════════════════════
//
// The stubs above omit `pid`, so they model a server from before takeover and keep the old contract
// ("already running", start nothing). These give a pid — and the pid is a disposable child of this
// test, because a stub reporting the TEST's own pid would have the launcher SIGTERM the test runner.

// ── No wait here may be forever ──
//
// Measured: one run of this file hung for hours. The takeover case awaited its disposable
// process's exit with no bound; that run's launcher never signalled it, so the await never returned, and the two
// disposable processes — alive, holding the runner's event loop — kept `npm test` (and the `verify` around it)
// waiting until a person killed them. Now every disposable process is registered and killed after the file
// whatever happened, and a wait for a signal that should come is bounded and FAILS with what did not happen.

/** Every disposable process this file started — killed in `after`, so none can hold the runner open. */
const disposables = new Set();
after(() => {
  for (const child of disposables) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/** `promise`, or a failure naming what did not happen within `ms`. */
function within(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** A process that lives until signalled — the thing the launcher is allowed to stop. */
function disposableProcess() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
  disposables.add(child);
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  /** Gone, whatever the test did: killed if still alive, and its exit awaited (bounded). */
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await within(exited, 10_000, "the disposable process's exit after SIGKILL");
  };
  return { child, exited, stop };
}

const launch = (...args) => spawnCliAsync("npm", ["run", "--silent", "launch", "--", ...args], { cwd: ROOT });

test("launch — THIS project with a run in flight is REFUSED, and nothing is signalled", async () => {
  const { child, stop } = disposableProcess();
  const { server, port } = await stubHealth(ROOT, "probe", { pid: child.pid, inFlight: 2 });
  try {
    const run = await launch(ORG_ARG, "--port", String(port));
    assert.equal(run.status, 1, "a takeover mid-run would strand records — refused");
    assert.match(String(run.stderr), /2 run\(s\) are in flight/);
    assert.match(String(run.stderr), /Stop the run in the UI first/);
    assert.equal(child.exitCode, null, "the child is still alive: nothing was signalled");
  } finally {
    await stop();
    server.close();
  }
});

test("launch — THIS project, idle, IS taken over: SIGTERM goes to the pid it reported", async () => {
  const { child, exited, stop } = disposableProcess();
  // The stub keeps the port after the child dies — so this also proves the honest failure when a port
  // does not free up: the launcher says so and exits 1 rather than starting into a bind error.
  const { server, port } = await stubHealth(ROOT, "some-other-org", { pid: child.pid, inFlight: 0 });
  try {
    const run = await launch(ORG_ARG, "--port", String(port));
    // Bounded: if the launcher never signals, this FAILS naming it — it used to wait forever (header above).
    const end = await within(exited, 20_000, "the launcher's SIGTERM to the pid the server reported");
    assert.equal(end.signal, "SIGTERM", "the reported pid was signalled, with SIGTERM");
    assert.match(String(run.stdout), /taking over/i);
    assert.match(String(run.stdout), /This launch serves "probe"/, "the org mismatch is named, not silently switched");
    assert.equal(run.status, 1, "the port was not released (the stub holds it), and that is reported");
    assert.match(String(run.stderr), /still held after 10 s/);
  } finally {
    await stop();
    server.close();
  }
});

test("launch — --status lists what answers on the port range, ours by org and pid, foreign by name", async () => {
  const ours = await stubHealth(ROOT, "probe", { pid: 4242, inFlight: 0, supervised: true });
  try {
    const run = await launch("--status", "--port", String(ours.port));
    assert.equal(run.status, 0, "--status starts nothing and needs no org config");
    const out = String(run.stdout);
    assert.match(out, new RegExp(`${ours.port}\\s+ours\\s+org probe\\s+pid 4242\\s+supervised\\s+in-flight 0`));
  } finally {
    ours.server.close();
  }
});
