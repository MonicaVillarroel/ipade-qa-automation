import { strict as assert } from "node:assert";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { resolveExecutable } from "./lib/cli.mjs";

// `setup` is the one command a colleague runs on a fresh clone. These tests run it — and the launcher it
// starts — against a THROWAWAY project: a copy of the scripts, a stub server that answers `/api/health` the
// way the real one does, a stub `sf`, and a `preinstall` that leaves a marker if anything ever installs.
// HOME, the npm prefix and cache, PATH and the browser cache all point into the temp directory, so nothing
// here can read or change the machine's own installs (an earlier version of these checks did: it upgraded a
// real global CLI).

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SCRIPTS = ["setup.mjs", "launch.mjs", "doctor.mjs", "lib/cli.mjs", "lib/machine.mjs", "lib/health.mjs", "lib/org-configs.mjs", "lib/restart-handoff.mjs", "lib/sign-in.mjs", "lib/org-class.mjs", "org-whoami.mjs"];
// The one rule about which org may be used: plain JavaScript under base/, which doctor reaches through the files above.
const RULES = ["base/rlm-infra/src/rules/org-use.mjs", "base/rlm-infra/src/rules/failures.mjs"];
const ORG = "fixture-org";
const CONFIG = `custom/fixture/org/${ORG}.json`;

// Answers /api/health exactly as base/rlm-app's server does, then exits 0 after STUB_LIFETIME_MS.
const SERVE_STUB = `
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { projectIdOf } from "./scripts/lib/health.mjs";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const org = JSON.parse(readFileSync(args.find((a) => a.endsWith(".json")), "utf-8")).org;
const s = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ projectId: projectIdOf(process.cwd()), org, pid: process.pid, supervised: process.env.RLM_SUPERVISED === "1", inFlight: 0 }));
});
s.listen(port, "127.0.0.1", () => console.log("stub-serve: listening"));
setTimeout(() => s.close(() => process.exit(0)), Number(process.env.STUB_LIFETIME_MS ?? 4000));
`;

/** A throwaway project. `deps`: "stale" | "fresh" | "missing". */
function project({ deps }) {
  const dir = mkdtempSync(join(tmpdir(), "rlm-setup-proj-"));
  for (const f of SCRIPTS) {
    mkdirSync(dirname(join(dir, "scripts", f)), { recursive: true });
    copyFileSync(join(REPO, "scripts", f), join(dir, "scripts", f));
  }
  for (const f of RULES) {
    mkdirSync(join(dir, dirname(f)), { recursive: true });
    copyFileSync(join(REPO, f), join(dir, f));
  }
  writeFileSync(join(dir, "serve-stub.mjs"), SERVE_STUB);
  const pkg = {
    name: "fixture",
    version: "0.0.0",
    private: true,
    scripts: { serve: "node serve-stub.mjs", preinstall: "node -e \"require('fs').writeFileSync('INSTALL-RAN','')\"" },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "fixture", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture" } } }));
  mkdirSync(join(dir, "custom", "fixture", "org"), { recursive: true });
  writeFileSync(join(dir, CONFIG), JSON.stringify({ org: ORG }));
  if (deps !== "missing") {
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", ".package-lock.json"), "{}");
    const t = new Date(Date.now() + (deps === "stale" ? -60_000 : 60_000));
    utimesSync(join(dir, "node_modules", ".package-lock.json"), t, t);
  }
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The stub answers `--version`, and `org list --json` with one org — so the doctor reaches its closing line.
  const orgList = '{"status":0,"result":{"nonScratchOrgs":[{"alias":"stub-org"}]}}';
  if (process.platform === "win32") {
    writeFileSync(join(bin, "sf.cmd"), `@if "%1"=="org" (echo ${orgList}) else (echo @salesforce/cli/0.0.1-stub win32)\r\n`);
  } else {
    writeFileSync(join(bin, "sf"), `#!/bin/sh\nif [ "$1" = org ]; then echo '${orgList}'; else echo '@salesforce/cli/0.0.1-stub'; fi\n`, { mode: 0o755 });
  }
  for (const d of ["home", "prefix", "npm-cache", "pw"]) mkdirSync(join(dir, d));
  // System directories stay on PATH: npm runs package scripts through `sh` (or cmd.exe). They hold no sf
  // and no project Node, so nothing the checks look for can come from the machine.
  const system = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : `/usr/bin${delimiter}/bin`;
  const env = {
    PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}${system}`,
    HOME: join(dir, "home"),
    USERPROFILE: join(dir, "home"),
    npm_config_prefix: join(dir, "prefix"),
    npm_config_cache: join(dir, "npm-cache"),
    npm_config_update_notifier: "false",
    PLAYWRIGHT_BROWSERS_PATH: join(dir, "pw"),
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT } : {}),
  };
  return { dir, env, installRan: () => existsSync(join(dir, "INSTALL-RAN")) };
}

const freePort = () =>
  new Promise((resolve) => {
    const s = createNetServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** Spawn asynchronously — a test that serves HTTP itself must keep its event loop free while the child runs. */
function run(cwd, args, env, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.stdin.end(input ?? "");
    const kill = setTimeout(() => child.kill(), 60_000);
    child.on("close", (status) => {
      clearTimeout(kill);
      resolve({ status, out });
    });
  });
}

test("setup → launch — answering NO to stale dependencies installs nothing in the WHOLE chain, and still starts", async () => {
  const p = project({ deps: "stale" });
  const port = await freePort();
  const r = await run(p.dir, ["scripts/setup.mjs", "--ask", "--no-open", CONFIG, "--port", String(port)], p.env, "n\n");
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Missing on this machine/);
  assert.match(r.out, /Nothing installed/);
  assert.match(r.out, /starting on what is installed \(nothing was installed\)/, "the launcher was told, and said so");
  assert.match(r.out, /stub-serve: listening/, "and it really started");
  assert.equal(p.installRan(), false, "no npm install ran anywhere — the preinstall marker would exist");
  assert.match(r.out, /the tool is running/, "the started server was recognised");
  assert.match(r.out, /not ready for persona roles yet/, "no browser → the persona roles are not called ready");
  assert.match(r.out, /sign in as YOURSELF only/);
  assert.doesNotMatch(r.out, /then each role/, "the retired instruction is gone");
});

test("launch --no-install — missing dependencies are a refusal, never an install", async () => {
  const p = project({ deps: "missing" });
  const port = await freePort();
  const r = await run(p.dir, ["scripts/launch.mjs", CONFIG, "--port", String(port), "--no-install"], p.env);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /told not to install anything/);
  assert.equal(p.installRan(), false);
});

test("setup — a FOREIGN server answering 200 on the port is never announced as the tool", async () => {
  const p = project({ deps: "fresh" });
  const port = await freePort();
  // Another checkout's dashboard: the same shape of answer, a different project, even the same org name.
  const foreign = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ projectId: "another-checkout", org: ORG, pid: 4242, supervised: true, inFlight: 0 }));
  });
  await new Promise((r) => foreign.listen(port, "127.0.0.1", r));
  try {
    // "n": decline the browser (the only missing item) — the start goes ahead without it.
    const r = await run(p.dir, ["scripts/setup.mjs", "--ask", "--no-open", CONFIG, "--port", String(port)], p.env, "n\n");
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /it is NOT this project/, "the launcher identified it");
    assert.doesNotMatch(r.out, /the tool is running/, "and setup did not announce somebody else's dashboard");
    assert.equal(p.installRan(), false);
  } finally {
    foreign.close();
  }
});

test("setup — no terminal and no --yes: the missing items are LISTED and nothing is installed", async () => {
  const p = project({ deps: "stale" });
  const r = await run(p.dir, ["scripts/setup.mjs", "--no-open", CONFIG], p.env);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /the dependencies package.json now asks for/);
  assert.match(r.out, /nothing was installed/);
  assert.equal(p.installRan(), false);
});

test("setup — --check is the doctor: it reports what is missing and installs nothing", async () => {
  const p = project({ deps: "stale" });
  const r = await run(p.dir, ["scripts/setup.mjs", "--check"], p.env);
  assert.match(r.out, /Can this machine run a test\?/, "the doctor's own heading — not setup's");
  assert.match(r.out, /package.json moved since the last install/);
  assert.match(r.out, /NOT ready for UI tests or persona roles/, "the doctor does not call the roles ready without a browser");
  assert.equal(p.installRan(), false);
});

test("setup — a port that is not a number is refused before anything else", () => {
  const r = spawnSync(process.execPath, [join(REPO, "scripts", "setup.mjs"), "--port", "abc"], { cwd: REPO, encoding: "utf-8", input: "" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--port must be a port number, got: abc/);
});

test("setup — both bootstraps install Node into the project only, read the floor from engines.node, and hand over", (t) => {
  for (const name of ["setup.sh", "setup.ps1"]) {
    const src = readFileSync(join(REPO, "scripts", name), "utf-8");
    // Code lines only: the header explains in prose that neither tool is used.
    const code = src.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
    assert.match(src, /engines/, `${name} reads the floor from package.json`);
    assert.match(src, /scripts[/\\]setup\.mjs/, `${name} hands over to setup.mjs`);
    assert.match(code, /\.node-runtime/, `${name} installs into the project`);
    assert.doesNotMatch(code, /\bbrew\b|\bwinget\b/, `${name} installs nothing system-wide`);
  }
  if (!resolveExecutable("bash")) {
    t.skip("INERT: no bash on this machine, so setup.sh's syntax was not checked");
    return;
  }
  const parse = spawnSync("bash", ["-n", join(REPO, "scripts", "setup.sh")], { encoding: "utf-8" });
  assert.equal(parse.status, 0, parse.stderr);
});

test("setup — setup.ps1 is pure ASCII (Windows PowerShell 5.1 reads a BOM-less file as ANSI)", () => {
  // Under ANSI decoding the UTF-8 bytes of an em dash end in 0x94, which cp1252 maps to a closing curly
  // quote — and PowerShell treats curly quotes as string delimiters. One dash in a string breaks the file.
  const bytes = readFileSync(join(REPO, "scripts", "setup.ps1"));
  const at = bytes.findIndex((b) => b > 0x7f);
  assert.equal(at, -1, `non-ASCII byte at offset ${at}`);
});

test("setup — setup.cmd is checked out with CRLF (cmd.exe misreads LF batch files)", () => {
  const r = spawnSync("git", ["check-attr", "eol", "--", "scripts/setup.cmd"], { cwd: REPO, encoding: "utf-8" });
  assert.match(r.stdout, /eol: crlf/);
});
