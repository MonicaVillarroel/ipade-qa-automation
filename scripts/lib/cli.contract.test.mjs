// ══════════════════════════════════════════════════════════
// ── Contract: the two ComSpec ladders must not drift ───────
// ══════════════════════════════════════════════════════════
//
// The Windows spawn fix exists THREE times, and each copy is forced:
//
//   base/rlm-infra/src/connect/sf-cli.ts   for `sf`, inside the engine
//   scripts/lib/cli.mjs — spawnCli             for `npm`, in scripts that run BEFORE npm install
//   scripts/lib/cli.mjs — spawnCliAsync        for a caller that must stay responsive while it runs
//
// The first two cannot import each other. `base/` may not import `scripts/` (dependency law,
// enforced by `npm run dep:check`), and `doctor`/`launch` cannot import a TypeScript package because
// they run before `node_modules` exists — doctor's job is to report whether it does. The third is a
// different execution model rather than a different home: `spawnSync` blocks the event loop, so a
// caller that has to answer the process it spawned cannot use it.
//
// So the duplication is bounded by tests rather than by memory, in both directions: `viaComSpec` argv
// across the engine/scripts boundary, and status/stdout/stderr/notFound attribution across the
// sync/async pair. If someone changes one ladder, this file fails and names the others.
//
// Written as `.mjs`, not `.ts`, and that is forced: under tsx an ESM file imports a `.ts` module
// natively, while a `.ts` file importing `./cli.mjs` does not resolve under this repo's
// `moduleResolution: node`. Only this direction can see both sides.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { viaComSpec as scriptsViaComSpec, resolveExecutable, spawnCli, spawnCliAsync } from "./cli.mjs";
import { viaComSpec as engineViaComSpec } from "../../base/rlm-infra/src/connect/sf-cli.ts";

// The cases that matter: a plain call, an empty argv, and arguments carrying characters a shell would
// act on. The last one is the point — both sides must pass them as ARGV entries, never assemble a
// string, so the argv arrays have to be equal element for element.
// `custom/_fixture/…` rather than the real example engagement's path, and the leak gate taught
// this the hard way — it flagged this very line. Zone A must name NO engagement, not even the shipped
// example: Tier-2 derives its client names from the directory names under `custom/`, so a Zone A
// file mentioning one is indistinguishable from a real leak. A synthetic path can never collide.
const CASES = [
  ["sf", ["org", "display", "--target-org", "demo", "--json"]],
  ["npm", ["run", "--silent", "serve", "--", "custom/_fixture/org/x.json"]],
  ["npm", []],
  ["sf", ["org", "display", "--target-org", "a b && whoami", "--json"]],
  ["sf", ['--json', '"quoted"', "semi;colon", "pipe|d", "dollar$sign"]],
];

test("viaComSpec — the engine and the scripts produce identical argv", () => {
  for (const [cmd, args] of CASES) {
    assert.deepEqual(
      scriptsViaComSpec(cmd, args),
      engineViaComSpec(cmd, args),
      `viaComSpec drifted for ${cmd} ${JSON.stringify(args)} — ` +
        "base/rlm-infra/src/connect/sf-cli.ts and scripts/lib/cli.mjs must agree",
    );
  }
});

test("viaComSpec — the shape is cmd.exe /d /s /c <cmd> <args…>, argv never a string", () => {
  const { file, argv } = engineViaComSpec("sf", ["org", "display"]);
  assert.ok(/cmd\.exe$/i.test(file) || file === process.env["ComSpec"], "runs through the command shell");
  assert.deepEqual(argv, ["/d", "/s", "/c", "sf", "org", "display"]);
  // Every entry is its own argv slot. A single joined string here would mean the shell re-parses
  // arguments, which is the injection surface the argv array exists to remove.
  for (const entry of argv) assert.equal(typeof entry, "string");
  assert.equal(argv.filter((a) => a.includes(" ")).length, 0, "nothing was joined with a space");
});

// ── resolveExecutable — pure, so both platforms are testable on one ──

test("resolveExecutable — finds nothing in an empty PATH rather than throwing", () => {
  assert.equal(resolveExecutable("sf", { PATH: "" }, "linux"), null);
  assert.equal(resolveExecutable("sf", {}, "win32"), null);
});

test("resolveExecutable — a PATH entry that does not exist is skipped, not fatal", () => {
  const env = { PATH: ["/nope/does/not/exist", "/also/missing"].join(":") };
  assert.equal(resolveExecutable("sf", env, "linux"), null);
});

test("resolveExecutable — node itself resolves on this machine", () => {
  // Uses the real environment on purpose: a scan that cannot find the running Node is broken in a way
  // no synthetic PATH would reveal.
  const found = resolveExecutable("node");
  assert.ok(found, "node should be on PATH while these tests are running");
});

// ══════════════════════════════════════════════════════════
// ── The two ladders in THIS file must not drift either ─────
// ══════════════════════════════════════════════════════════
//
// `spawnCli` and `spawnCliAsync` implement the same two rungs — direct spawn, then `cmd.exe` on a
// Windows ENOENT — and the reason to pin them together is the same reason the engine/scripts pair is
// pinned: the mitigation for a duplicated platform branch is a test, not memory.
//
// The failure this guards against is asymmetric and quiet. The sync rung is exercised by every
// `doctor` run on every platform; the async one has a single caller. So a drift in the async
// attribution would surface on a Windows machine, inside a launch, as "npm is not installed" when npm
// is installed — and nothing on a Mac would have said so.

test("spawnCli / spawnCliAsync — a real command gives the same status and output", async () => {
  const args = ["-e", "process.stdout.write('ok'); process.exit(3)"];
  const sync = spawnCli("node", args);
  const async_ = await spawnCliAsync("node", args);

  assert.equal(async_.status, sync.status, "exit code must be reported identically");
  assert.equal(async_.status, 3, "and it must be the child's real code, not a normalised 1");
  assert.equal(String(async_.stdout), String(sync.stdout), "stdout must be captured identically");
  assert.equal(async_.notFound, false);
  assert.equal(sync.notFound, false);
});

test("spawnCli / spawnCliAsync — a missing binary is notFound in BOTH, never a throw", async () => {
  const missing = "definitely-not-a-real-binary-rlm";
  const sync = spawnCli(missing, ["--version"]);
  // Must not reject: the caller needs "not installed" and "ran and failed" to be different RESULTS,
  // and a rejection collapses them into one catch block.
  const async_ = await spawnCliAsync(missing, ["--version"]);

  assert.equal(sync.notFound, true, "the sync ladder attributes a missing binary");
  assert.equal(async_.notFound, true, "and the async ladder must attribute it the same way");
  assert.equal(async_.status, sync.status, "a failure to start reports the same status in both");
});

test("spawnCli / spawnCliAsync — stderr is captured by both, not swallowed", async () => {
  const args = ["-e", "process.stderr.write('boom')"];
  const sync = spawnCli("node", args);
  const async_ = await spawnCliAsync("node", args);

  assert.match(String(sync.stderr), /boom/);
  assert.match(String(async_.stderr), /boom/, "a launcher branches on stderr; losing it hides the reason");
});
