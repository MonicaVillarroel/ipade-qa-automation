// ══════════════════════════════════════════════════════════
// ── Spawning a CLI from a script, on any OS ────────────────
// ══════════════════════════════════════════════════════════
//
// Zero dependencies, plain ESM, and that is a requirement rather than a preference: the two consumers
// — `scripts/doctor.mjs` and `scripts/launch.mjs` — must run BEFORE `npm install`. Doctor's job is to
// report whether dependencies are installed, and launch runs the install itself. Neither can go
// through `tsx`, so neither can import a TypeScript package.
//
// ── Why this duplicates `base/rlm-infra/src/connect/sf-cli.ts` ──
//
// It duplicates exactly one thing: the two-rung ComSpec ladder, because `npm` on Windows is the same
// `.cmd` shim `sf` is, and `execFile` can run neither. The engine needs the ladder for `sf` and
// cannot import this file (`base/` may not import `scripts/` under the dependency law); these
// scripts need it for `npm` and cannot import the engine (see above). The boundary is real, so the
// mitigation is explicit instead of pretended: `viaComSpec` is exported from both and
// `cli.contract.test.ts` fails if the two ever produce different argv.
//
// What is NOT duplicated: `resolveExecutable` lives only here. Doctor needs to *report a path*, which
// is a different question from spawning, and nothing in the engine asks it.

import { spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";

/**
 * `cmd.exe /d /s /c <cmd> <args…>` — the Windows rung, as an argv array.
 *
 * MUST stay byte-identical to `viaComSpec` in `base/rlm-infra/src/connect/sf-cli.ts`.
 * `cli.contract.test.ts` enforces that.
 *
 * `/d` skips AutoRun registry commands, which would otherwise run before ours. `/s` fixes how
 * `cmd.exe` strips quotes when the command is quoted. `/c` runs and exits.
 *
 * `shell: true` is deliberately never used: Node does not reliably quote argv for a shell and says so
 * in its own docs. Here `cmd.exe` gets separate argv entries and performs only the PATHEXT lookup.
 */
export function viaComSpec(cmd, args) {
  return {
    file: process.env["ComSpec"] || "cmd.exe",
    argv: ["/d", "/s", "/c", cmd, ...args],
  };
}

/**
 * Where an executable actually is, or `null` — a pure PATH × PATHEXT scan with no spawn.
 *
 * For REPORTING, which is doctor's job. `command -v` was the bash equivalent and it does not exist on
 * Windows; spawning `where`/`which` to answer the question would mean spawning to find out whether we
 * can spawn. A filesystem scan is also locale-independent, unlike reading a shell's error text.
 *
 * On Windows the empty extension is tried FIRST so an explicit `sf.cmd` resolves as given.
 */
export function resolveExecutable(name, env = process.env, platform = process.platform) {
  const isWin = platform === "win32";
  const pathVar = env.PATH ?? env.Path ?? "";
  const dirs = pathVar.split(isWin ? ";" : ":").filter(Boolean);
  const exts = isWin
    ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Not there, or not readable — try the next candidate. A PATH entry that does not exist is
        // normal, not an error.
      }
    }
  }
  return null;
}

/**
 * Spawn a CLI synchronously with an argv array, retrying through `cmd.exe` on Windows.
 *
 * Synchronous on purpose. Both callers want to wait: doctor asks a version and prints it, and launch's
 * supervisor loop runs the server in the FOREGROUND so the terminal window is the log. `stdio:
 * "inherit"` then does exactly what the bash version did.
 *
 * Returns Node's own `spawnSync` result, plus `notFound: true` when neither rung could start the
 * process — which the caller must distinguish from "it ran and failed", because those need different
 * messages. `status` is normalised to a number so `=== 75` works without a null check.
 */
export function spawnCli(cmd, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnOpts = { encoding: "utf-8", ...options };
  delete spawnOpts.platform;

  const direct = spawnSync(cmd, args, spawnOpts);
  if (!(direct.error && direct.error.code === "ENOENT")) {
    return { ...direct, status: direct.status ?? 1, notFound: false };
  }
  // The platform guard matters: on macOS a genuinely missing binary would otherwise be retried
  // through a `cmd.exe` that does not exist, turning one clear ENOENT into two.
  if (platform !== "win32") return { ...direct, status: direct.status ?? 1, notFound: true };

  const { file, argv } = viaComSpec(cmd, args);
  const viaShell = spawnSync(file, argv, spawnOpts);
  return { ...viaShell, status: viaShell.status ?? 1, notFound: notFoundAfterShell(cmd, viaShell) };
}

/**
 * Did the Windows rung fail because `cmd` does not exist?
 *
 * `cmd.exe` DOES exist, so it starts, prints "is not recognized…" and exits with a code. Its own ENOENT
 * never appears — which meant `notFound` was ALWAYS false on Windows while the sync ladder claimed to
 * distinguish "not installed" from "ran and failed". Measured in CI: `false !== true`, on the test that
 * asserts exactly that contract. `doctor` branches on it to say "npm is not installed", so on Windows it
 * never could.
 *
 * Answered by asking the FILESYSTEM, not by reading the shell's message. `resolveExecutable` is a pure
 * PATH × PATHEXT scan that already lives here, and it is locale-independent — the reason this file
 * refuses to parse shell error text in the first place is that "is not recognized" is translated.
 */
function notFoundAfterShell(cmd, result) {
  if (result.error && result.error.code === "ENOENT") return true;
  return resolveExecutable(cmd) === null;
}

/**
 * The same ladder, asynchronously — same rungs, same platform guard, same `notFound` attribution.
 *
 * It lives HERE rather than in the caller that first needed it, and that is the whole point: the ENOENT
 * retry existed in two places already (this file for `npm`, `rlm-infra/connect/sf-cli.ts` for `sf`),
 * bounded by `cli.contract.test.mjs`. Writing a third copy inline in a test would have made the
 * mitigation partial — the sync rung pinned, the async one free to drift, and drift on Windows is
 * exactly the failure this ladder was written for.
 *
 * Async is not a preference. A caller that must stay RESPONSIVE while the child runs cannot use
 * `spawnSync`, because a synchronous spawn blocks the event loop: a test serving a stub HTTP endpoint to
 * the very process it spawned will never answer it, and the symptom is a timeout rather than an error.
 *
 * Resolves rather than rejects, matching `spawnCli` — a missing binary is a RESULT (`notFound: true`),
 * because the caller has to tell "not installed" from "ran and failed" and a throw collapses the two.
 */
export function spawnCliAsync(cmd, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnOpts = { ...options };
  delete spawnOpts.platform;

  return new Promise((resolve) => {
    const attempt = (file, argv, isRetry) => {
      const child = spawn(file, argv, spawnOpts);
      let stdout = "";
      let stderr = "";
      // ── Measured on Windows: a spawn failure fires BOTH `error` and `close`, not just `error` ──
      //
      // `error` reports it correctly (`code: "ENOENT"`), exactly as the comment below always assumed.
      // But `close` ALSO fires on this attempt, carrying the raw negative libuv errno as its `code`
      // (`-4058` for ENOENT) — a value that looks like a real, if unusual, process exit code, and
      // nothing here was checking for it. Both listeners are registered before either fires, so the
      // `close` handler ran too and resolved the promise with that stale pre-retry result — `status:
      // -4058, notFound: false` — a beat before the `cmd.exe` retry the `error` handler had already
      // started could finish. The retry still ran; its result was just thrown away, because a Promise
      // resolves once. This flag is what the sync ladder gets for free from `spawnSync` returning a
      // single result object instead of two independent events: `close` on an attempt `error` already
      // decided must not resolve anything.
      let errored = false;
      child.stdout?.on("data", (d) => (stdout += d));
      child.stderr?.on("data", (d) => (stderr += d));
      child.once("error", (error) => {
        errored = true;
        // Rung 2, Windows only — and only once, for the reason the sync version states: retrying a
        // genuinely missing binary through a `cmd.exe` that does not exist turns one clear ENOENT
        // into two and blurs which attempt failed.
        if (error.code === "ENOENT" && platform === "win32" && !isRetry) {
          const { file: shell, argv: shellArgv } = viaComSpec(cmd, args);
          attempt(shell, shellArgv, true);
          return;
        }
        resolve({ stdout, stderr, status: 1, notFound: error.code === "ENOENT" });
      });
      // `notFound` on a normal CLOSE is only ever true on the Windows rung, and for the reason
      // `notFoundAfterShell` documents: cmd.exe runs and exits with a code, so a missing `cmd` produces a
      // clean close rather than an error. Off the retry path a close means the binary really ran.
      child.once("close", (code) => {
        if (errored) return; // `error` already resolved this attempt, or started the retry — see above
        resolve({
          stdout,
          stderr,
          status: code ?? 1,
          notFound: isRetry ? resolveExecutable(cmd) === null : false,
        });
      });
    };
    attempt(cmd, args, false);
  });
}
