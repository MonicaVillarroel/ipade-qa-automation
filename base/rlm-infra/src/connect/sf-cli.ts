// ══════════════════════════════════════════════════════════
// ── SfCliAuth — credentials from the `sf` CLI ─────────────
// ══════════════════════════════════════════════════════════
//
// The zero-setup strategy: `sf org login web --alias X` and nothing else. The CLI owns the token
// lifecycle — `sf org display` returns a fresh token, refreshing if needed — so this strategy never
// stores or refreshes anything itself.
//
// Harvested from two prior implementations (HARVEST #10/#23) collapsed into one:
//   - argv-ARRAY spawning, never a shell string — an alias with a space or quote
//     cannot break the command or inject into it
//   - banner-tolerant JSON parse — CLI update notices can precede the JSON
//   - the CLI's OWN error message re-thrown, not a useless "Command failed: sf …"
//   - ~870ms per `sf org display` spawn → memoized with a short TTL
//
// The CLI is spawned for CREDENTIALS ONLY. All org traffic goes over REST in
// connection.ts — one transport for both auth strategies.
//
// ── Windows: the same argv-array guarantee, reached differently ──
//
// On Windows the `sf` on PATH is an npm shim — `sf.cmd` — and `execFile` can run neither a `.cmd` nor
// a `PATHEXT` lookup. It answers ENOENT, which read as "the CLI is not installed" and sent the first
// Windows user to reinstall a CLI that was already there.
//
// The fix is NOT a shell string. `exec("sf org display --target-org " + alias)` would make an alias
// carrying `&&` a command, which is the property the argv array exists to prevent. Instead there is a
// two-rung ladder — see `runSf` — that keeps the array and lets `cmd.exe` do only the PATHEXT lookup.
//
// A sibling implementation of the same two rungs lives in `scripts/lib/cli.mjs`, for `npm`. The
// duplication is deliberate and bounded: `doctor` and `launch` must run BEFORE `npm install`, so they
// cannot go through `tsx` or import this package, and `base/` may not import `scripts/` under the
// dependency law. `viaComSpec` is exported from both and `scripts/lib/cli.contract.test.ts` pins that
// the two produce byte-identical argv.

import { execFile } from "node:child_process";
import type { CliState, UndoStep } from "./sign-in";
import type { AuthStrategy, OrgCredentials } from "./types";
import { FAILURES, failureCategory, type FailureCategory } from "../rules/failures.mjs";

const CLI_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60_000;

/** What the CLI is invoked as. Not configurable: a different name is a different tool. */
const SF = "sf";

/**
 * An alias is the only caller-supplied value that reaches a command line, so it is validated rather
 * than escaped. Escaping is a claim about a shell's grammar; a whitelist is a claim about our own
 * inputs, and only one of those is checkable here.
 *
 * The set is what Salesforce aliases actually contain — `sf` allows usernames as targets, hence `@`
 * and `.`. Everything a shell could act on (space, quote, `&`, `|`, `;`, `<`, `>`, backtick, `$`,
 * newline) is absent by construction.
 */
const SAFE_ALIAS = /^[A-Za-z0-9._@+-]{1,80}$/;

export function assertSafeAlias(alias: string): void {
  if (!SAFE_ALIAS.test(alias)) {
    throw new Error(
      `refusing to run the Salesforce CLI for alias "${alias}": an alias may contain only ` +
        "letters, digits, dot, underscore, at, plus and hyphen (max 80). This is a guard, not a " +
        "limitation of the CLI — the alias reaches a command line on Windows.",
    );
  }
}

/**
 * The FLOOR under every `runSf` call: shell metacharacters have no place in an argv entry.
 *
 * `assertSafeAlias` is the precise guard, but it only fires where a caller remembers to construct an
 * `SfCliAuth` — and `runSf`/`runSfJson` are deliberately generic, so a caller that takes an alias from
 * `argv` and passes it straight through would reach a `cmd.exe` command line unvalidated. That is the
 * exact vector the argv array exists to close, so it is closed twice: a whitelist where the value's
 * meaning is known, and this backstop where it is not.
 *
 * A generic function cannot know which element is an alias. It can know that none of them should
 * contain a character `cmd.exe` acts on:
 *
 *   & |     chain commands          < >     redirect
 *   ^       escape                  %       expands %VAR%
 *   "       breaks the quoting      CR LF   terminate a command
 *
 * `$` and backtick are deliberately ABSENT. Rung 1 uses no shell at all and rung 2 is `cmd.exe`, never
 * a POSIX shell, so refusing them would reject legitimate values and buy nothing.
 *
 * The cost of `%` is worth stating: it makes this unusable for a SOQL `LIKE '%x%'`. That is not a
 * limitation in practice — this CLI is spawned for CREDENTIALS ONLY (see the file header) and every
 * data query goes over REST in `connection.ts`. A future caller that needs `%` should be reading the
 * REST transport instead.
 */
const SHELL_META = /["&|<>^%\r\n]/;

function assertNoShellMeta(args: readonly string[]): void {
  for (const arg of args) {
    if (SHELL_META.test(arg)) {
      throw new Error(
        `refusing to spawn the Salesforce CLI: argument ${JSON.stringify(arg)} contains a shell ` +
          "metacharacter. On Windows this argument reaches a cmd.exe command line, where those " +
          "characters are commands. Validate the value at its source (see assertSafeAlias).",
      );
    }
  }
}

/**
 * `cmd.exe /d /s /c <cmd> <args…>` — the Windows rung, as an argv array.
 *
 * Exported so `scripts/lib/cli.mjs` can be pinned against it by a contract test rather than by
 * someone remembering that two files must agree.
 *
 * `/d` skips AutoRun registry commands, which would otherwise run before ours. `/s` fixes how
 * `cmd.exe` strips quotes when the command is quoted. `/c` runs and exits.
 *
 * `shell: true` is deliberately NOT used anywhere: Node does not reliably quote argv for a shell, and
 * its own documentation says so. Here `cmd.exe` receives the arguments as separate argv entries and
 * performs only the PATHEXT resolution that `execFile` cannot.
 */
export function viaComSpec(cmd: string, args: readonly string[]): { file: string; argv: string[] } {
  return {
    file: process.env["ComSpec"] || "cmd.exe",
    argv: ["/d", "/s", "/c", cmd, ...args],
  };
}

/** Strip ANSI colour codes, then take the JSON — banners before it are tolerated. */
function parseCliJson(raw: string): unknown {
  const cleaned = String(raw).replace(/\x1b\[[0-9;]*m/g, "");
  const start = cleaned.search(/[[{]/);
  if (start < 0) throw new Error(`no JSON in CLI output: ${cleaned.slice(0, 200)}`);
  return JSON.parse(cleaned.slice(start));
}

/**
 * Parse `sf org display --json` output into credentials. Pure — exported for tests.
 * Every failure names the fix, because "auth broke" at a client is always urgent.
 */
export function parseOrgDisplay(raw: string, alias: string): OrgCredentials {
  let data: { status?: number; message?: string; result?: Record<string, unknown> };
  try {
    data = parseCliJson(raw) as typeof data;
  } catch {
    throw new Error(`sf CLI returned invalid JSON for "${alias}": ${String(raw).slice(0, 200)}`);
  }
  if (data.status !== 0) {
    throw new Error(`sf CLI error for "${alias}": ${data.message || "unknown"}`);
  }
  const r = data.result ?? {};
  const accessToken = r["accessToken"];
  const instanceUrl = r["instanceUrl"];
  if (typeof accessToken !== "string" || !accessToken || typeof instanceUrl !== "string" || !instanceUrl) {
    throw new Error(
      `sf CLI returned no accessToken/instanceUrl for "${alias}". ` +
        `Run: sf org login web --alias ${alias}`,
    );
  }
  const username = r["username"];
  return {
    accessToken,
    instanceUrl,
    ...(typeof username === "string" ? { username } : {}),
  };
}

/**
 * `sf org display --json` REDACTS the token on recent CLI versions, and the failure it produces is
 * the misleading kind: `result.accessToken` comes back as the literal string `[REDACTED...]`, which
 * is a non-empty string, so `parseOrgDisplay` accepts it as a valid credential. The org then answers
 * `INVALID_AUTH_HEADER`, which reads as an expired login rather than as a CLI behaviour change —
 * and the fix a person reaches for first, re-authenticating, changes nothing.
 *
 * Found on a Windows Windows pass; the CLI behaviour is not platform-specific.
 */
const REDACTED_TOKEN_PREFIX = "[REDACTED";

export function isRedactedToken(token: string): boolean {
  return token.startsWith(REDACTED_TOKEN_PREFIX);
}

/**
 * Parse `sf org auth show-access-token --json` — the durable source of the real token when
 * `org display` redacts it, and the command the CLI's own message names as the replacement.
 *
 * `SF_TEMP_SHOW_SECRETS=true` would also unredact `org display`, and is NOT used: the CLI documents
 * that flag as temporary, so relying on it would mean exporting it for the lifetime of every process
 * that holds a connection — including the long-running server — against a switch whose removal is
 * announced in its own name.
 */
export function parseAccessToken(raw: string, alias: string): string {
  let data: { status?: number; message?: string; result?: Record<string, unknown> };
  try {
    data = parseCliJson(raw) as typeof data;
  } catch {
    throw new Error(`sf CLI returned invalid JSON for "${alias}": ${String(raw).slice(0, 200)}`);
  }
  if (data.status !== 0) {
    throw new Error(`sf CLI error for "${alias}": ${data.message || "unknown"}`);
  }
  const token = data.result?.["accessToken"];
  if (typeof token !== "string" || !token) {
    throw new Error(
      `sf CLI returned no accessToken for "${alias}" from show-access-token. ` +
        `Run: sf org login web --alias ${alias}`,
    );
  }
  if (isRedactedToken(token)) {
    throw new Error(
      `sf CLI redacted the token for "${alias}" even from show-access-token — there is no third ` +
        `source. Run: sf org login web --alias ${alias}`,
    );
  }
  return token;
}

/** A spawn failure as Node reports it: a code, plus whatever the child managed to write. */
type SpawnError = NodeJS.ErrnoException & { stdout?: string; stderr?: string };

/** Injected in tests. The real one is `execFileWithTreeKill` below. */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { encoding: "utf-8"; timeout: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Windows-only: kill the WHOLE process tree rooted at `pid`, not just that one process.
 *
 * `taskkill /T` finds it via each process's own recorded parent PID — a field Windows stamps at
 * creation and never updates, so this still finds the tree even after `pid` itself has already
 * exited (exactly the case below: by the time this runs, `execFile`'s own timeout has usually
 * already killed the immediate child). Best-effort: a process already gone makes `taskkill` fail
 * harmlessly, so the callback result is not checked.
 */
function killTree(pid: number): void {
  execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => {
    /* best-effort — nothing to do differently on success or failure */
  });
}

/**
 * `execFile` with a `timeout` kills only the ONE process it directly spawned. On Windows that process
 * is `cmd.exe` (rung 2's wrapper, see `viaComSpec`) — a shim that hands off to a GRANDCHILD, the real
 * `sf` CLI's own `node.exe`. Killing `cmd.exe` does not cascade to that grandchild: Windows has no
 * POSIX process-group signal, so `child.kill()` is a `TerminateProcess` on that one PID and nothing
 * else. The grandchild survives its own parent's death and runs forever, orphaned.
 *
 * Measured live: five such orphans, each idle 90-150 minutes with under 0.2 CPU-seconds between them —
 * not doing work, just parked — and every one's OWN parent PID already gone by the time it was found.
 * They appeared right when two wide (49-product, high-parallelism) bulk sweeps ran, which is the
 * expected trigger: many concurrent `sf org display` calls against the same alias contend on the CLI's
 * own local config/cache, and the losers sit past `CLI_TIMEOUT_MS` and get timeout-killed at the
 * wrapper level while their real worker keeps running underneath.
 *
 * The fix is not a longer timeout or a retry — a process stuck on lock contention was never going to
 * finish on its own. It is killing the TREE, not just the wrapper: a timer of our own, set alongside
 * `execFile`'s, calls `killTreeFn` on the process `execFile` itself spawned (rung 1's `sf`, or rung 2's
 * `cmd.exe`) at the same deadline. Off Windows this timer is never armed — rung 1 spawns the real
 * binary directly with no wrapper in between, so there is no grandchild to lose track of.
 *
 * `platform` and `killTreeFn` are overridable so a test can arm the Windows branch and observe it
 * without actually shelling out to `taskkill` — production calls it with neither, defaulting to the
 * real platform and the real tree-kill above.
 */
export function execFileWithTreeKill(
  file: string,
  args: readonly string[],
  options: { encoding: "utf-8"; timeout: number; env: NodeJS.ProcessEnv },
  overrides: { platform?: string; killTreeFn?: (pid: number) => void } = {},
): Promise<{ stdout: string; stderr: string }> {
  const platform = overrides.platform ?? process.platform;
  const killTreeFn = overrides.killTreeFn ?? killTree;
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const child = execFile(file, args, options, (err, stdout, stderr) => {
      if (timer) clearTimeout(timer);
      if (err) {
        const e = err as SpawnError;
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
      } else {
        resolve({ stdout, stderr });
      }
    });
    if (platform === "win32" && child.pid) {
      const pid = child.pid;
      timer = setTimeout(() => {
        // Only while the child is STILL RUNNING. This timer fires at the same deadline as `execFile`'s
        // own, and the two race: when `execFile` wins, the wrapper has already exited and its pid is
        // free for Windows to hand to an unrelated process — `taskkill /T /F` on a reused pid would
        // then kill somebody else's tree. An exited child has an `exitCode` or a `signalCode`.
        if (child.exitCode === null && child.signalCode === null) killTreeFn(pid);
      }, options.timeout);
    }
  });
}

export interface RunSfOptions {
  /** Overridden in tests so both rungs are exercisable on one OS. */
  platform?: string;
  exec?: ExecFileFn;
  /**
   * How many times to attempt the WHOLE two-rung spawn before giving up when both rungs fail with
   * ENOENT — never for any other failure (see `SfSpawnUnavailableError`, the only thing retried).
   *
   * Measured live, twice in one session: `sf` genuinely installed and genuinely working failed to
   * SPAWN at all — not a bad exit, not a CLI error, `execFile` itself answering ENOENT on both rungs —
   * once at the very start of a run and once mid-run during a token refresh. A transient Windows
   * spawn hiccup (antivirus scanning, a filesystem-cache/PATH race) costing an entire test run is a
   * worse trade than three quick attempts a few hundred ms apart.
   *
   * Defaults to 3 attempts total (the first plus two retries) — small, because a GENUINE "not
   * installed" should still fail promptly rather than making someone wait through a false hope.
   */
  spawnRetries?: number;
  /** Base delay between retries, doubled each time. Overridden in tests to skip the wait entirely. */
  spawnRetryDelayMs?: number;
  /** Injected in tests so a retry test runs instantly instead of sleeping for real. */
  sleeper?: (ms: number) => Promise<void>;
  /**
   * How long the CLI may take. Default 15 s — every read. An interactive `org login web` waits for a
   * PERSON to sign in (and, on a first login, to change a password), so it passes minutes instead.
   */
  timeoutMs?: number;
}

const CLI_ENV = { FORCE_COLOR: "0", NO_COLOR: "1" } as const;
const DEFAULT_SPAWN_RETRIES = 3;
const DEFAULT_SPAWN_RETRY_DELAY_MS = 400;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Both rungs failed to spawn the CLI at all — not a bad exit, not a CLI-reported error, the OS itself
 * answering ENOENT. Its own class, rather than a plain `Error`, is what lets `runSf` retry EXACTLY this
 * case and nothing else: a real "not installed" and a transient spawn hiccup look identical from a
 * single attempt, and only retrying tells them apart.
 */
export class SfSpawnUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SfSpawnUnavailableError";
  }
}

function notInstalled(direct: SpawnError, viaShell?: SpawnError): SfSpawnUnavailableError {
  // The CLI's own words, not a pattern match on them. A localised Windows says "not recognized as an
  // internal or external command" IN THE SYSTEM LANGUAGE, so any English phrase we searched for would
  // silently stop matching — and a detector that stops matching reports success.
  const said = [direct.stderr, viaShell?.stderr].filter(Boolean).join(" | ").trim();
  return new SfSpawnUnavailableError(
    "the Salesforce CLI (`sf`) could not be run. Install it with:\n" +
      "    npm install --global @salesforce/cli\n" +
      "then authenticate: sf org login web --alias <alias>" +
      (said ? `\n  the CLI said: ${said.slice(0, 400)}` : ""),
  );
}

/**
 * Run `sf` with an argv array and return its stdout.
 *
 * **Rung 1** — `execFile("sf", argv)`. This is the whole story on macOS and Linux.
 *
 * **Rung 2, Windows only** — on ENOENT, retry through `cmd.exe`, which resolves `sf.cmd` via PATHEXT.
 * The platform guard is load-bearing rather than tidy: without it a genuinely missing `sf` on macOS
 * would go ENOENT → `cmd.exe` → a second ENOENT, spawning for nothing and blurring which attempt
 * failed.
 *
 * A NON-ZERO EXIT IS NOT A FAILURE HERE. The CLI reports its own errors as JSON on stdout with a
 * non-zero status, and that JSON carries the message worth showing (`parseOrgDisplay` surfaces it).
 * So stdout is returned whenever there is any, and only a spawn that produced nothing throws.
 */
async function attemptSf(
  args: readonly string[],
  platform: string,
  exec: ExecFileFn,
  options: { encoding: "utf-8"; timeout: number; env: NodeJS.ProcessEnv },
): Promise<string> {
  try {
    const { stdout } = await exec(SF, args, options);
    return stdout;
  } catch (err) {
    const direct = err as SpawnError;
    if (direct.stdout) return direct.stdout;
    if (direct.code !== "ENOENT") throw direct;
    if (platform !== "win32") throw notInstalled(direct);

    const { file, argv } = viaComSpec(SF, args);
    try {
      const { stdout } = await exec(file, argv, options);
      return stdout;
    } catch (err2) {
      const viaShell = err2 as SpawnError;
      if (viaShell.stdout) return viaShell.stdout;
      throw notInstalled(direct, viaShell);
    }
  }
}

export async function runSf(args: readonly string[], opts: RunSfOptions = {}): Promise<string> {
  assertNoShellMeta(args);
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? execFileWithTreeKill;
  const sleeper = opts.sleeper ?? defaultSleep;
  const attempts = Math.max(1, opts.spawnRetries ?? DEFAULT_SPAWN_RETRIES);
  const baseDelay = opts.spawnRetryDelayMs ?? DEFAULT_SPAWN_RETRY_DELAY_MS;
  const options = {
    encoding: "utf-8" as const,
    timeout: opts.timeoutMs ?? CLI_TIMEOUT_MS,
    env: { ...process.env, ...CLI_ENV },
  };

  for (let attempt = 1; ; attempt++) {
    try {
      return await attemptSf(args, platform, exec, options);
    } catch (err) {
      // ONLY a spawn that could not be started at all is worth retrying — a real CLI error (an exit
      // code with stdout) or a non-ENOENT spawn failure (a timeout, say) is a fact about THIS attempt,
      // and retrying it would either waste time on something retrying cannot fix or silently mask a
      // genuine problem behind a delay.
      if (!(err instanceof SfSpawnUnavailableError) || attempt >= attempts) throw err;
      await sleeper(baseDelay * attempt);
    }
  }
}

/**
 * Run `sf … --json` and return the parsed body, banners and ANSI codes tolerated.
 *
 * The generic entry point, so a second caller does not grow a second spawn implementation:
 * `scripts/org-add.ts` reads `sf org display` through this, and `SfCliAuth` below is one of its
 * callers rather than its owner.
 */
export async function runSfJson(args: readonly string[], opts: RunSfOptions = {}): Promise<unknown> {
  return parseCliJson(await runSf(args, opts));
}

// ── Logging an alias in, and out ──
//
// The CLI owns the OAuth flow: it opens the browser, listens for the callback and stores the token.
// A caller only starts it and then — the part that matters — asks the ORG whose token it got
// (`assertIdentity`), because a browser already signed in to that org as someone else authorizes as
// THEM. `sfLogout` is what undoes such a login, so the wrong user's token does not stay stored under
// the persona's name.

/** Browsers the CLI accepts for `--browser`. Anything else is refused rather than passed through. */
export const LOGIN_BROWSERS = ["chrome", "edge", "firefox"] as const;
export type LoginBrowser = (typeof LOGIN_BROWSERS)[number];

/** A person has this long to sign in — including a forced first-login password change. */
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

export interface LoginWebInput {
  alias: string;
  instanceUrl: string;
  /** Absent → the system default browser. Which browser a person works in is a fact about a machine. */
  browser?: LoginBrowser;
}

/** What the CLI stored. `instanceUrl` is the org's OWN — a login through `test.salesforce.com` lands on My Domain. */
export interface LoginWebResult {
  username: string;
  instanceUrl: string;
}

/** `sf org login web` for one alias; resolves with what the CLI stored, or throws its reason. */
export async function sfLoginWeb(input: LoginWebInput, opts: RunSfOptions = {}): Promise<LoginWebResult> {
  assertSafeAlias(input.alias);
  if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(input.instanceUrl)) {
    throw new Error(`refusing to log in to "${input.instanceUrl}" — an instance URL is https://<host> and nothing else`);
  }
  const body = (await runSfJson(
    [
      "org", "login", "web",
      "--alias", input.alias,
      "--instance-url", input.instanceUrl,
      ...(input.browser ? ["--browser", input.browser] : []),
      "--json",
    ],
    { timeoutMs: LOGIN_TIMEOUT_MS, spawnRetries: 1, ...opts },
  )) as { status?: number; result?: { username?: string; instanceUrl?: string }; message?: string };
  const username = body?.result?.username;
  if (body?.status !== 0 || !username) {
    throw new Error(`sf org login web for "${input.alias}" did not complete: ${body?.message ?? "no username returned"}`);
  }
  return { username, instanceUrl: body.result?.instanceUrl || input.instanceUrl };
}

/** Remove one alias's stored token. Used to undo a login that turned out to be the wrong user. */
export async function sfLogout(alias: string, opts: RunSfOptions = {}): Promise<void> {
  assertSafeAlias(alias);
  await runSf(["org", "logout", "--target-org", alias, "--no-prompt", "--json"], opts);
}

/**
 * The CLI's alias table and the usernames it holds a sign-in for — read before an interactive sign-in so a
 * refused one can be undone exactly (`sign-in.ts`). `sf org list auth` returns tokens alongside usernames:
 * only the usernames are kept, the rest of its answer is dropped here and never leaves this function.
 */
export async function sfCliState(opts: RunSfOptions = {}): Promise<CliState> {
  const aliasBody = (await runSfJson(["alias", "list", "--json"], opts)) as { result?: Array<{ alias?: string; value?: string }> };
  const authBody = (await runSfJson(["org", "list", "auth", "--json"], opts)) as { result?: Array<{ username?: string }> };
  const aliases = new Map<string, string>();
  for (const a of aliasBody?.result ?? []) if (a.alias && a.value) aliases.set(a.alias, a.value);
  const usernames = new Set<string>();
  for (const a of authBody?.result ?? []) if (a.username) usernames.add(a.username);
  return { aliases, usernames };
}

/** Apply an undo plan, in order. A username is logged out by USERNAME — never through an alias. */
export async function sfUndo(steps: readonly UndoStep[], opts: RunSfOptions = {}): Promise<void> {
  for (const step of steps) {
    if (step.op === "logout") {
      assertSafeAlias(step.username);
      await runSf(["org", "logout", "--target-org", step.username, "--no-prompt", "--json"], opts);
    } else if (step.op === "alias-set") {
      assertSafeAlias(step.alias);
      assertSafeAlias(step.username);
      await runSf(["alias", "set", `${step.alias}=${step.username}`, "--json"], opts);
    } else {
      assertSafeAlias(step.alias);
      await runSf(["alias", "unset", step.alias, "--no-prompt", "--json"], opts);
    }
  }
}

/** A sign-in through the CLI that failed, said in one of the fixed sentences (../rules/failures.mjs). */
export class SignInFailedError extends Error {
  constructor(
    readonly failure: FailureCategory,
    alias: string,
  ) {
    super(`the sign-in under the alias "${alias}" did not work: ${FAILURES[failure]}`);
    this.name = "SignInFailedError";
  }
}

export class SfCliAuth implements AuthStrategy {
  readonly kind = "sf-cli" as const;
  private cached: { creds: OrgCredentials; expires: number } | null = null;

  constructor(
    private readonly alias: string,
    /** Injected in tests; production passes nothing. */
    private readonly runOpts: RunSfOptions = {},
  ) {
    assertSafeAlias(alias);
  }

  /**
   * The credentials, or a failure in ONE of the fixed sentences. What the CLI printed when it failed can hold a
   * credential (it dumps requests and answers), so it is read here, where it is caught, to decide which kind of
   * failure this is, and goes no further: no caller of the auth layer ever holds the CLI's own error text.
   */
  async resolve(): Promise<OrgCredentials> {
    try {
      return await this.resolveFromCli();
    } catch (e) {
      const failure = failureCategory(e);
      if (e instanceof SfSpawnUnavailableError) throw new SfSpawnUnavailableError(FAILURES["cli-missing"]);
      throw new SignInFailedError(failure, this.alias);
    }
  }

  private async resolveFromCli(): Promise<OrgCredentials> {
    if (this.cached && this.cached.expires > Date.now()) return this.cached.creds;
    const stdout = await runSf(
      ["org", "display", "--target-org", this.alias, "--json"],
      this.runOpts,
    );
    const creds = parseOrgDisplay(stdout, this.alias);
    if (!isRedactedToken(creds.accessToken)) return this.cacheAndReturn(creds);

    // Only reached when the CLI redacted it — one extra spawn on those versions, none on the others.
    const tokenStdout = await runSf(
      ["org", "auth", "show-access-token", "--target-org", this.alias, "--json"],
      this.runOpts,
    );
    return this.cacheAndReturn({ ...creds, accessToken: parseAccessToken(tokenStdout, this.alias) });
  }

  private cacheAndReturn(creds: OrgCredentials): OrgCredentials {
    this.cached = { creds, expires: Date.now() + CACHE_TTL_MS };
    return creds;
  }

  invalidate(): void {
    this.cached = null;
  }
}
