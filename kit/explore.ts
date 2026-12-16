// ══════════════════════════════════════════════════════════
// ── Explore: walk a scenario by hand, one act at a time ───
// ══════════════════════════════════════════════════════════
//
// The first pass of a test is not a script. The model opens a live session — the same sign-in, video, screenshots
// and ledger a script gets — does ONE thing, looks at the page, decides the next thing. Every act is written
// to the run folder's `walk.jsonl` with its code, its result and the screenshot taken after it. The script is
// written afterwards, from that walk.
//
//   npm run test:explore -- start <test id> [--persona <id>] [--org <name>] [--keep]
//   npm run test:explore -- do "<what I am doing>" '<js using run, page, kit>' | --file <path> [--session <test id>]
//   npm run test:explore -- look ['<css or role selector>'] [--max 6000] [--session <test id>]
//   npm run test:explore -- status                                            every open session
//   npm run test:explore -- stop [--session <test id>]                        report, cleanup by ledger, exit
//
// One session per test, several tests at once (up to the org's cap, kit/slots.ts). `--session` names the test;
// it may be left out while only one session is open.
//
// `do` runs the code as the body of `async (run, page, kit) => { … }` inside the session and returns what it
// returned. `kit` holds the engagement's actions (custom/<client>/actions). Each session listens on 127.0.0.1 only, behind a token kept
// in its own git-ignored state file (state/explore/<test id>.json).
//
// The exit code tells the shell what the printed reply says, so a failed act never reads as a success:
// 0 done · 1 the act's code threw (`do`) · 2 usage, no session, or the session could not start · 3 the session
// answered with an error (busy with another act, stopping, or a fault of its own) · 4 `stop`: the session ended but
// the records of its run were not all deleted (the reply says how to delete them; the runner's 4 means the same).

import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { ACTIONS_ROOT, ENGAGEMENT_ROOT, findTest, REPO_ROOT, type TestManifest } from "./manifest";
import { dropForeignStopHandlers, onStopSignals, spawnScript, type StopSignal } from "./library";
import { cleanupIncomplete, FINISH_LIMIT_MS, forDisk, Run, STOPPED_EXIT, type Verdict } from "./run";
import { switchTurn, takeSlot } from "./slots";

const STATE_DIR = join(ENGAGEMENT_ROOT, "state", "explore");
const safeName = (test: string): string => test.replace(/[^\w.-]+/g, "_");
const stateFile = (test: string): string => join(STATE_DIR, `${safeName(test)}.json`);
/** Where a session's output goes (`start` opens it for the child): the state file's `log` names this file. */
export const startLogFile = (test: string): string => join(STATE_DIR, `${safeName(test)}.start.log`);
export const USAGE = `usage:
  npm run test:explore -- start <test id> [--persona <id>] [--org <name>] [--keep]
  npm run test:explore -- do "<what I am doing>" '<js using run, page, kit>' | --file <path> [--session <test id>]
  npm run test:explore -- look ['<selector>'] [--max 6000] [--session <test id>]
  npm run test:explore -- status
  npm run test:explore -- stop [--session <test id>]
exit code: 0 done · 1 the act's code threw (do) · 2 usage, no session, or the session could not start
           3 the session answered with an error (busy with another act, stopping, or a fault of its own)
           4 stop: the session ended, but records of its run may be left in the org (the reply says how to delete them)`;

interface State {
  port: number;
  token: string;
  pid: number;
  runId: string;
  test: string;
  dir: string;
  log: string;
}

// ── arguments ──
//
// An unknown flag stops the command with the usage, as the runner does (kit/cli.ts, kit/run.ts): a typo such as
// `--persona` spelt `--persnoa` must not start a session as the admin, nor a `--sesion` act on the wrong session.

/** A mistake in the command line: printed with the usage. */
export class UsageError extends Error {}

const COMMANDS: Record<string, { positionals: [number, number]; strings: string[]; booleans: string[] }> = {
  start: { positionals: [1, 1], strings: ["persona", "org"], booleans: ["keep"] },
  serve: { positionals: [1, 1], strings: ["persona", "org"], booleans: ["keep"] }, // the child `start` spawns
  do: { positionals: [1, 2], strings: ["session", "file"], booleans: [] },
  look: { positionals: [0, 1], strings: ["max", "session"], booleans: [] },
  status: { positionals: [0, 0], strings: [], booleans: [] },
  stop: { positionals: [0, 0], strings: ["session"], booleans: [] },
};

export interface Args {
  command: string;
  positionals: string[];
  flags: Record<string, string>;
  keep: boolean;
}

/**
 * The command line, checked. Only `--name` (or `--name=value`) is a flag: the code of a `do` may well begin with
 * a single dash, and it stays a positional.
 */
/** The code of an act: the second argument, or the file named by `--file` (a longer act is easier to write there than to quote in a shell). One of the two. */
export function codeOf(a: Args): string {
  const inline = a.positionals[1];
  const file = a.flags["file"];
  if (inline !== undefined && file !== undefined) throw new UsageError("do takes the code as its second argument or --file <path>, not both");
  if (inline !== undefined) return inline;
  if (file === undefined) throw new UsageError("do needs the code of the act: a second argument, or --file <path>");
  if (!existsSync(file)) throw new UsageError(`--file ${file}: no such file`);
  return readFileSync(file, "utf8");
}

export function readArgs(argv: string[]): Args {
  const [command, ...rest] = argv;
  if (!command) throw new UsageError("no command");
  const spec = COMMANDS[command];
  if (!spec) throw new UsageError(`unknown command: ${command}`);
  const out: Args = { command, positionals: [], flags: {}, keep: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) {
      out.positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = a.slice(2, eq > 0 ? eq : undefined);
    if (spec.booleans.includes(name)) {
      if (eq > 0) throw new UsageError(`--${name} takes no value`);
      out.keep = true;
      continue;
    }
    if (!spec.strings.includes(name)) throw new UsageError(`unknown flag for ${command}: ${a.slice(0, eq > 0 ? eq : undefined)}`);
    const value = eq > 0 ? a.slice(eq + 1) : rest[++i];
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    out.flags[name] = value;
  }
  const [min, max] = spec.positionals;
  if (out.positionals.length < min || out.positionals.length > max)
    throw new UsageError(`${command} takes ${min === max ? min : `${min} to ${max}`} argument(s), got ${out.positionals.length}${out.positionals.length > max ? ` (a quote missing around the code?)` : ""}`);
  if ((command === "start" || command === "serve") && out.positionals[0]!.startsWith("-")) throw new UsageError(`${command} needs a test id`);
  if (out.flags["max"] !== undefined && !(Number.isInteger(Number(out.flags["max"])) && Number(out.flags["max"]) > 0)) throw new UsageError("--max must be a positive whole number");
  return out;
}

/** The org a session works on: the one asked, else the manifest's first; refused when the manifest does not list it (as kit/run.ts `test()` does). */
export function orgFor(manifest: Pick<TestManifest, "id" | "orgs">, asked: string | undefined): string {
  const org = asked ?? manifest.orgs[0]!;
  if (!manifest.orgs.includes(org)) throw new Error(`test ${manifest.id} is not declared for org ${org} (its manifest lists: ${manifest.orgs.join(", ")})`);
  return org;
}

/** The exit code a reply means: the reply is printed whole either way, the code is for the shell. */
export function exitCodeFor(command: string, status: number, body: Record<string, unknown>): number {
  // Records left in the org outrank everything else a stop can say, as in the runner (`exitCodeOf` in kit/run.ts).
  if (command === "stop" && body["recordsMayBeLeft"] === true) return 4;
  if (status < 200 || status >= 300) return 3;
  if (command === "do" && body["ok"] === false) return 1;
  return 0;
}

// ── who may be served while an act runs ──
//
// One act at a time: two acts on one page would interleave their clicks. But a question that does not touch the
// page (`status`) is always answered, and `stop` is always taken: a hung act must not lock the only way out.

export interface Busy {
  n?: number;
  what: string;
  since: number;
}

export const busyNow = (b: Busy, now = Date.now()): Record<string, unknown> => ({ ...(b.n !== undefined ? { act: b.n } : {}), what: b.what, since: new Date(b.since).toISOString(), seconds: Math.round((now - b.since) / 1000) });

/** Null when the request may go on; else the refusal to send. */
export function admit(path: string, o: { busy: Busy | undefined; stopping: boolean }, now = Date.now()): { status: number; error: string } | null {
  if (path === "/status") return null;
  if (path === "/stop") return o.stopping ? { status: 409, error: "the session is already stopping" } : null;
  if (path === "/do" || path === "/look") {
    if (o.stopping) return { status: 409, error: "the session is stopping" };
    if (o.busy) {
      const b = busyNow(o.busy, now);
      return { status: 409, error: `the session is still doing ${b["act"] !== undefined ? `act ${b["act"]} ` : ""}"${o.busy.what}" (for ${b["seconds"]} s) — wait, ask status, or stop it` };
    }
  }
  return null;
}

/** A request's body: a JSON object, or the reason it is not one. Until 2026-12-03 a malformed body threw outside any try and took the session down. */
export function parseBody(text: string): { ok: true; body: { what?: string; code?: string; selector?: string; max?: number } } | { ok: false; error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text || "{}");
  } catch (e) {
    return { ok: false, error: `the request body is not JSON: ${(e as Error).message.slice(0, 200)}` };
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "the request body must be a JSON object" };
  return { ok: true, body: v as { what?: string; code?: string; selector?: string; max?: number } };
}

// ── the one way a session ends (2026-12-03) ──
//
// `stop`, a SIGTERM (a start that timed out, a dashboard) and a Ctrl-C end a session through the same function. When
// nothing is under way, that is the ordinary end of a walk: report, cleanup by ledger, slot released, the walk's own
// verdict. When an act (or the sign-in) is under way, the run is interrupted first, as `drive` in kit/run.ts does for
// a script: nothing new starts (`assertRunning`), `run.interrupted` rejects so a `run.saving` body takes its recovery
// path, nested runs get the stop, and `finish` waits for that tracked work before it deletes. Until 2026-12-03 the
// HTTP `stop` only abandoned the act's reply and finished beside it: the act could resume and write during cleanup.

/** What ends a session: the `stop` command, or a signal. */
export type StopCause = StopSignal | "stop";

/** What a session's end needs of its run: `Run` is one; a unit test hands in a fake. */
export interface SessionRun {
  readonly cleanupLine: string;
  readonly cleanupCommand: string;
  interrupt(sig: StopSignal, o?: { why?: string; by?: string }): void;
  fail(e: unknown): void;
  finish(): Promise<Verdict>;
  log(message: string): void;
  abandon(): void;
}

/** What is under way when the end comes: an act, a look, or the sign-in. */
export interface UnderWay {
  what: string;
  act?: number;
  since: number;
  /** True for work that may still act on the org (an act, the sign-in); a look only reads the page. */
  interrupts: boolean;
  /** The caller of the act, told that the session stopped under it. */
  reply?: (status: number, body: unknown) => void;
}

export interface Ended {
  verdict: Verdict;
  cleanup: string;
  recordsMayBeLeft: boolean;
}

/** The reason a stopped run carries in its log, its `stopped` field and its report. */
export function stopReason(cause: StopCause, w: Pick<UnderWay, "what" | "act" | "since">, now = Date.now()): string {
  const by = cause === "stop" ? "stopped by the session's stop command" : `stopped by a signal (${cause})`;
  return `${by} while ${w.act !== undefined ? `act ${w.act} ` : ""}"${w.what}" was running (${Math.round((now - w.since) / 1000)} s)`;
}

/**
 * The end of a session, once whoever asks first: interrupt what is under way (if it may act), then `finish` (which
 * waits for tracked work, writes the report and cleans up by ledger), then `teardown` (state file, slot, server).
 *
 * `Run.interrupt` takes a signal only (kit/run.ts): a `stop` that interrupts an act is recorded there as SIGTERM, the
 * signal a stop is otherwise sent as; the run's log and its `stopped` reason say what really stopped it.
 */
export function sessionEnd(run: SessionRun, o: { underWay: () => UnderWay | undefined; teardown: () => void; now?: () => number }): (cause: StopCause) => Promise<Ended> {
  let ending: Promise<Ended> | undefined;
  return (cause) =>
    (ending ??= (async () => {
      const w = o.underWay();
      if (w) {
        const why = stopReason(cause, w, (o.now ?? Date.now)());
        if (w.interrupts) {
          run.log(`${why}: the act is stopped where it stands; the report is written and the records are deleted by ledger Id`);
          // The run takes a stop as a signal; a stop command says in the report what it really was.
          if (cause === "stop") run.interrupt("SIGTERM", { why, by: "by the session's stop command" });
          else run.interrupt(cause);
          run.fail(new Error(why));
        } else run.log(`${why}: it was abandoned`);
        w.reply?.(409, { error: "the session was stopped while this act was running", ...busyNow({ ...(w.act !== undefined ? { n: w.act } : {}), what: w.what, since: w.since }) });
      }
      try {
        const verdict = await run.finish();
        const cleanup = run.cleanupLine;
        return { verdict, cleanup, recordsMayBeLeft: cleanupIncomplete(cleanup) };
      } finally {
        o.teardown();
      }
    })());
}

/** The exit code of the session's own process: 4 when records may be left, else 0 for a `stop`, 130 / 143 for a signal. */
export function sessionExitCode(cause: StopCause, ended: Pick<Ended, "recordsMayBeLeft">): number {
  if (ended.recordsMayBeLeft) return 4;
  return cause === "stop" ? 0 : STOPPED_EXIT[cause];
}

/**
 * The session's signal handler, registered through the kit's shared registration (`onStopSignals`) so that
 * `dropForeignStopHandlers`, called once the browser is open, keeps it. Until 2026-12-03 it was a plain `process.on`
 * and that call removed it: a SIGTERM after the browser opened went past the report and the cleanup.
 * The first signal ends the session; an echo of it is the same signal; a second is ignored while the session ends; a
 * third leaves at once (records may be left), as `drive` does.
 */
export function onSessionSignals(h: { stop: (sig: StopSignal) => void; leave: (why: string) => void; say?: (line: string) => void }): () => void {
  const say = h.say ?? ((line: string) => console.error(line));
  return onStopSignals((sig, action) => {
    if (action === "echo") return;
    if (action === "stop") return h.stop(sig);
    if (action === "ignore") return say(`${sig}: ignored, the session is still ending (report and cleanup). A third signal ends it at once and may leave records.`);
    h.leave(`${sig}: ended at once on a third signal`);
  });
}

const safe = (v: unknown): unknown => {
  try {
    const text = JSON.stringify(v === undefined ? null : v);
    return text.length > 6000 ? `${text.slice(0, 6000)}… (${text.length} chars)` : JSON.parse(text);
  } catch {
    return String(v).slice(0, 2000);
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Every open session. A state file whose process is gone is a session that died; it is cleared here. */
function sessions(): State[] {
  if (!existsSync(STATE_DIR)) return [];
  const out: State[] = [];
  for (const f of readdirSync(STATE_DIR).filter((x) => x.endsWith(".json"))) {
    const file = join(STATE_DIR, f);
    try {
      const s = JSON.parse(readFileSync(file, "utf8")) as State;
      if (alive(s.pid)) out.push(s);
      else rmSync(file, { force: true });
    } catch {
      rmSync(file, { force: true });
    }
  }
  return out;
}

/** The session a command means: the one named by `--session`, or the only one open. */
function sessionFor(named: string | undefined): State {
  const all = sessions();
  if (named) {
    const s = all.find((x) => x.test === named);
    if (!s) throw new Error(`no explore session is open for ${named}${all.length ? ` (open: ${all.map((x) => x.test).join(", ")})` : ""} — start one: npm run test:explore -- start ${named}`);
    return s;
  }
  if (!all.length) throw new Error("no explore session is running — start one: npm run test:explore -- start <test id>");
  if (all.length > 1) throw new Error(`${all.length} explore sessions are open (${all.map((x) => x.test).join(", ")}) — say which: --session <test id>`);
  return all[0]!;
}

async function call(s: State, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-token": s.token }, body: JSON.stringify(body) });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: r.status, body: { error: text.slice(0, 2000) } };
  }
}

/** The session itself: holds the run and the browser until `stop` (or a SIGTERM / SIGINT, which end it the same way). */
async function serve(id: string, o: { org?: string; persona?: string; keep: boolean }): Promise<void> {
  const t = findTest(id);
  const org = orgFor(t.manifest, o.org);
  const STATE = stateFile(id);
  // A walk is not a result of the test: its report says so on its first line, and the library does not take it as
  // the test's last run (kit/run.ts `finish`, kit/library.ts `lastRuns`). Whoever started it may have named another purpose.
  if (!process.env["QA_KIT_PURPOSE"]?.trim()) process.env["QA_KIT_PURPOSE"] = "exploration";
  // Room on the org, and nobody else on this test — before a run folder exists (kit/slots.ts).
  const asPersona = (o.persona ?? t.manifest.persona ?? "operator") !== "operator";
  // A walk as a QA user takes a slot like any other; its Login As waits its turn among switches (kit/slots.ts, 2026-12-12).
  const slot = takeSlot(org, { test: id, kind: "explore" });
  const turn = asPersona ? await switchTurn(org, { say: (line) => console.error(line) }) : null;
  // A slip in one act (a promise nobody awaited) must not take the browser and the session down with it.
  process.on("unhandledRejection", (e) => console.error(`unhandled in an act: ${(e as Error)?.message ?? e}`));
  const run = new Run(t.manifest, t.dir, { org, ...(o.persona ? { persona: o.persona } : {}), keep: o.keep, headed: false, params: {} });
  const walk = join(run.dir, "walk.jsonl");
  let server: Server | undefined;
  type Reply = (status: number, body: unknown) => void;
  let busy: (Busy & { reply: Reply }) | undefined;
  /** Since when the session is signing in; undefined once it is signed in. A stop meanwhile interrupts the sign-in. */
  let signingInSince: number | undefined = Date.now();
  let closing = false;
  let left = false;
  /** The caller of `stop` while the session ends, answered even if the end has to be cut short. */
  let stopReply: Reply | undefined;

  let tornDown = false;
  const teardown = (): void => {
    if (tornDown) return;
    tornDown = true;
    rmSync(STATE, { force: true });
    slot.release();
    server?.close();
  };
  const end = sessionEnd(run, {
    underWay: () =>
      busy
        ? { what: busy.what, ...(busy.n !== undefined ? { act: busy.n } : {}), since: busy.since, interrupts: busy.n !== undefined, reply: busy.reply }
        : signingInSince !== undefined
          ? { what: "signing in", since: signingInSince, interrupts: true }
          : undefined,
    teardown,
  });
  // The reply has a moment to leave before the process does.
  const exitSoon = (code: number): void => void setTimeout(() => process.exit(code), 200);
  /** Leave without the end (it hangs, or a third signal): say records may be left and how to delete them, exit 4. */
  const leave = (why: string): void => {
    if (left) return;
    left = true;
    const error = `${why}: records of this run may be left in the org. Delete them with: ${run.cleanupCommand}`;
    console.error(`✗ ${error}`);
    stopReply?.(500, { error, recordsMayBeLeft: true, deleteWith: run.cleanupCommand, runId: run.id, dir: run.dir, walk });
    run.abandon();
    teardown();
    exitSoon(4);
  };
  /** `stop` and a signal both come here: one end, bounded, its outcome in the reply and the exit code. */
  const close = (cause: StopCause, reply?: Reply): void => {
    if (closing) {
      // `admit` refuses a second `stop`; a signal during the end is said and left alone.
      reply?.(409, { error: "the session is already stopping" });
      if (cause !== "stop") console.error(`${cause}: ignored, the session is already ending (report and cleanup)`);
      return;
    }
    closing = true;
    stopReply = reply;
    if (cause !== "stop") console.error(`${cause}: ending the session — report, cleanup by ledger, slot released. A second signal is ignored; a third ends it at once.`);
    // A cleanup that hangs must not keep the slot forever; the ledger keeps the Ids for `npm run cleanup`.
    const limit = setTimeout(() => leave(`the session did not end within ${FINISH_LIMIT_MS / 1000} s of the ${cause === "stop" ? "stop" : cause}`), FINISH_LIMIT_MS);
    end(cause)
      .then(
        (ended) => {
          const records = ended.recordsMayBeLeft ? { recordsMayBeLeft: true, deleteWith: run.cleanupCommand } : {};
          reply?.(200, { verdict: ended.verdict, cleanup: ended.cleanup, ...records, runId: run.id, dir: run.dir, walk });
          if (ended.recordsMayBeLeft) console.error(`✗ cleanup did not finish: ${ended.cleanup}. Delete with: ${run.cleanupCommand}`);
          if (cause !== "stop") console.error(`session ended: ${ended.verdict} · ${ended.cleanup}`);
          return sessionExitCode(cause, ended);
        },
        (e) => {
          // `finish` deletes before it writes the report, so its cleanup line is true even when it threw after.
          const cleanup = run.cleanupLine;
          const recordsMayBeLeft = cleanupIncomplete(cleanup);
          const error = `the session ended, but not cleanly: ${(e as Error).message}`;
          reply?.(500, { error, cleanup, ...(recordsMayBeLeft ? { recordsMayBeLeft: true, deleteWith: run.cleanupCommand } : {}), runId: run.id, dir: run.dir, walk });
          console.error(error);
          return recordsMayBeLeft ? 4 : cause === "stop" ? 3 : STOPPED_EXIT[cause];
        },
      )
      .then((code) => {
        clearTimeout(limit);
        if (!left) exitSoon(code);
      });
  };
  onSessionSignals({ stop: (sig) => close(sig), leave });

  let page: Awaited<ReturnType<Run["browser"]>>;
  try {
    await run.open();
    page = await run.browser();
    // The browser library installs signal handlers of its own that exit the process at once; ours must finish
    // first. The session's own handler came through `onStopSignals` and stays.
    dropForeignStopHandlers();
  } catch (e) {
    if (closing) return; // torn down by a signal mid-way: the end path has the rest, and its exit code
    throw e;
  }
  if (closing) return; // a signal came while signing in: the end path has the rest
  signingInSince = undefined;
  turn?.(); // signed in: the next Login As may start
  slot.share();
  // The engagement's actions (custom/<client>/actions/index.ts). The kit holds none of its own: what a page of
  // this org needs is the client's knowledge. A repository with no actions yet walks with `run` and `page` alone.
  const actionsIndex = join(ACTIONS_ROOT, "index.ts");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const kit: Record<string, unknown> = existsSync(actionsIndex) ? { ...(require(actionsIndex) as Record<string, unknown>) } : {};
  const token = randomBytes(18).toString("hex");
  let n = 0;

  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      // Once per request: a stop may already have answered an act that later comes back.
      const reply = (status: number, body: unknown) => {
        if (res.headersSent) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.headers["x-token"] !== token) return reply(403, { error: "wrong token" });
      const path = req.url ?? "";
      const refused = admit(path, { busy, stopping: closing });
      if (refused) return reply(refused.status, { error: refused.error, ...(busy ? { busy: busyNow(busy) } : {}) });
      const parsed = parseBody(Buffer.concat(chunks).toString());
      if (!parsed.ok) return reply(400, { error: parsed.error });
      const body = parsed.body;

      if (path === "/status") return reply(200, { test: id, runId: run.id, acts: n, dir: run.dir, busy: busy ? busyNow(busy) : null, stopping: closing });
      if (path === "/stop") return close("stop", reply);
      if (path !== "/do" && path !== "/look") return reply(404, { error: "unknown" });

      const mine = { ...(path === "/do" ? { n: (n += 1) } : {}), what: path === "/do" ? body.what || `act ${n}` : "look", since: Date.now(), reply };
      busy = mine;
      void (async () => {
        try {
          if (path === "/do") {
            const what = mine.what;
            const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<unknown>;
            let result: unknown;
            let error: string | undefined;
            const started = Date.now();
            // A slip of the explorer (a wrong selector, a query typo) is part of the walk, not a failed step of a
            // test: it is caught inside the step, logged, and written to walk.jsonl. The session's verdict comes
            // from its checks only.
            result = await run.step(what, async () => {
              try {
                return await new AsyncFunction("run", "page", "kit", body.code ?? "")(run, page, kit);
              } catch (e) {
                error = (e as Error).message.split("\n").slice(0, 3).join(" | ").slice(0, 600);
                run.log(`the act did not work: ${error}`);
                return undefined;
              }
            });
            await run.settled(8_000).catch(() => {});
            const shot = closing ? null : await run.shot(`${what}${error ? " — FAILED" : ""}`).catch(() => null);
            const out = { n: mine.n, what, ok: !error, ...(error ? { error } : {}), result: safe(result), ms: Date.now() - started, screenshot: shot ? join(run.dir, shot) : null, at: new URL(page.url()).pathname.split("/").slice(0, 6).join("/") };
            appendFileSync(walk, JSON.stringify(forDisk({ ...out, code: body.code })) + "\n");
            reply(200, out);
          } else {
            const target = body.selector ? page.locator(body.selector).first() : page.locator("body");
            const tree = await target.ariaSnapshot().catch((e: Error) => `could not read: ${e.message.split("\n")[0]}`);
            const max = body.max ?? 6000;
            reply(200, { at: new URL(page.url()).pathname.split("/").slice(0, 6).join("/"), chars: tree.length, tree: tree.length > max ? `${tree.slice(0, max)}\n… (${tree.length - max} more chars — narrow with a selector)` : tree });
          }
        } catch (e) {
          // Stopped under it: its caller has been answered; the walk keeps the act and how it ended.
          if (path === "/do" && closing) appendFileSync(walk, JSON.stringify(forDisk({ n: mine.n, what: mine.what, ok: false, error: "the session was stopped while this act was running", code: body.code })) + "\n");
          reply(500, { error: (e as Error).message });
        } finally {
          if (busy === mine) busy = undefined;
        }
      })();
    });
  });
  server.listen(0, "127.0.0.1", () => {
    if (closing) return; // stopped before it was ever announced: no state file to leave behind
    const port = (server!.address() as { port: number }).port;
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE, JSON.stringify({ port, token, pid: process.pid, runId: run.id, test: id, dir: run.dir, log: startLogFile(id) } satisfies State, null, 2), { mode: 0o600 });
  });
}

/** Print a reply whole, and give the exit code it means. */
function answer(command: string, r: { status: number; body: Record<string, unknown> }): number {
  console.log(JSON.stringify(r.body, null, 2));
  return exitCodeFor(command, r.status, r.body);
}

async function main(): Promise<number> {
  const a = readArgs(process.argv.slice(2));
  const optional = (name: string) => (a.flags[name] !== undefined ? { [name]: a.flags[name]! } : {});
  switch (a.command) {
    case "serve": {
      await serve(a.positionals[0]!, { ...optional("org"), ...optional("persona"), keep: a.keep });
      return -1; // stays alive
    }
    case "start": {
      const id = a.positionals[0]!;
      if (sessions().some((x) => x.test === id)) throw new Error(`an explore session for ${id} is already open — stop it first: npm run test:explore -- stop --session ${id}`);
      orgFor(findTest(id).manifest, a.flags["org"]); // refused here, before a child or a slot exists
      mkdirSync(STATE_DIR, { recursive: true });
      const logFile = startLogFile(id);
      const out = openSync(logFile, "w");
      // Started as one process (`spawnScript`), not under the `tsx` command: that process relays a signal and sends
      // SIGKILL when the session does not acknowledge it within 30 ms, which would cut the end below short (2026-12-03).
      const child = spawnScript(join(REPO_ROOT, "kit/explore.ts"), ["serve", ...process.argv.slice(3)], { detached: true, stdio: ["ignore", out, out] });
      child.unref();
      closeSync(out);
      const mine = (): State | undefined => sessions().find((x) => x.test === id);
      // The child says why it could not start (no slot, no org) on its last lines; do not wait three minutes for that.
      let died = false;
      child.once("exit", () => (died = true));
      for (let i = 0; i < 180 && !mine() && !died; i++) await new Promise((r) => setTimeout(r, 1000));
      const s = mine();
      if (!s && died) throw new Error(`the session could not start: ${readFileSync(logFile, "utf8").split("\n").filter((l) => l.trim()).slice(-2).join(" ").slice(0, 500)} — log: ${logFile}`);
      if (!s) {
        // Left alone, the child would hold a slot on the org with nobody to stop it. It is told to end: SIGTERM to the
        // session alone (its handler interrupts the sign-in, writes the report, cleans up by ledger and gives the slot
        // back; the browser is its to close). It bounds its own end (`FINISH_LIMIT_MS`); only past that is its whole
        // group killed, the browser with it (`detached` made them a group).
        const signal = (sig: NodeJS.Signals, group: boolean): void => {
          try {
            process.kill(group ? -child.pid! : child.pid!, sig);
          } catch {
            try {
              child.kill(sig);
            } catch {
              /* already gone */
            }
          }
        };
        signal("SIGTERM", false);
        console.error(`the session did not start within 3 minutes: it is told to end (report, cleanup by ledger, slot) — waiting for it, at most ${FINISH_LIMIT_MS / 1000 + 15} s`);
        for (let i = 0; i < FINISH_LIMIT_MS / 1000 + 15 && !died; i++) await new Promise((r) => setTimeout(r, 1000));
        if (!died) signal("SIGKILL", true);
        rmSync(stateFile(id), { force: true });
        throw new Error(`the session did not start within 3 minutes and was ${died ? "ended" : "killed"} — its log: ${logFile}`);
      }
      console.log(JSON.stringify({ started: true, test: s.test, runId: s.runId, dir: s.dir }, null, 2));
      return 0;
    }
    case "do":
      return answer("do", await call(sessionFor(a.flags["session"]), "/do", { what: a.positionals[0], code: codeOf(a) }));
    case "look": {
      const r = await call(sessionFor(a.flags["session"]), "/look", { ...(a.positionals[0] ? { selector: a.positionals[0] } : {}), ...(a.flags["max"] ? { max: Number(a.flags["max"]) } : {}) });
      const code = exitCodeFor("look", r.status, r.body);
      if (code) return answer("look", r);
      console.log(`at ${r.body["at"]} · ${r.body["chars"]} chars\n${r.body["tree"]}`);
      return 0;
    }
    case "status": {
      // Every session is asked, and one that does not answer is said so, not allowed to hide the others.
      const replies = await Promise.all(sessions().map((s) => call(s, "/status", {}).catch((e: Error) => ({ status: 0, body: { test: s.test, error: `did not answer: ${e.message}` } }))));
      console.log(JSON.stringify(replies.map((r) => r.body), null, 2));
      return Math.max(0, ...replies.map((r) => exitCodeFor("status", r.status, r.body)));
    }
    case "stop":
      return answer("stop", await call(sessionFor(a.flags["session"]), "/stop", {}));
  }
  throw new UsageError(`unknown command: ${a.command}`);
}

// Run only as the command: the unit tests import the pure parts above.
if (require.main === module)
  main().then(
    (code) => {
      if (code >= 0) process.exit(code);
    },
    (e) => {
      console.error(e instanceof UsageError ? `✗ ${e.message}\n\n${USAGE}` : `✗ ${(e as Error).message}`);
      process.exit(2);
    },
  );
