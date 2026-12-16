// ── The file channel between a paused run and whoever helps it ──
//
// Files, because the two sides are different processes that share nothing but a directory: the run is
// a terminal command holding a browser, the helper is a person or a chat issuing one short command at
// a time. A directory needs no port, no server and no second lock, and what was said stays on disk as
// the record of the trip.
//
//   nav/state.json            where the run is                           (tool writes)
//   nav/pause.json            why it is waiting — absent when it is not  (tool writes)
//   nav/walk.jsonl            every call that reached the browser        (tool appends)
//   nav/pauses.jsonl          each pause with what answered it           (tool appends)
//   nav/commands/0001.json    the helper's commands, numbered            (helper writes)
//   nav/replies/0001.json     the answer to each, same number            (tool writes)
//
// ── Three properties, each one a way this could go wrong ──
//
// ORDER AND ONCE. Commands are numbered, consumed in order, each exactly once. A number is claimed by
// `link`, which fails when the name exists — two senders cannot take one number and neither can
// overwrite the other. The file is complete before it has its name, so the tool never reads half of one.
//
// ADDRESSED. A command names the run and the pause it answers; the tool refuses any other as stale
// (`navigator.ts`). Without that, a command that arrived a moment after its pause ended would be
// carried out against the next step.
//
// NOTHING REPLAYED. A channel opened on a directory that already holds commands treats every one of
// them as not its own: after a crash, an act whose outcome nobody knows is never made a second time.
//
// And everything the tool writes here is scrubbed first (`scrub.ts`): secrets replaced, authentication
// and redirect paths removed whole. A step's error text can carry the address the browser was on, and
// this directory sits beside a report people share.

import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { NavCommand, NavPause, NavReply, NavState, WalkEntry } from "@rlm/contracts";
import { writeJsonAtomic } from "@rlm/infra";
import { mustNotBeStored, scrub } from "./scrub";

const pad = (seq: number): string => String(seq).padStart(4, "0");

/**
 * Whole-file write, atomic, SCRUBBED. The atomic write is the artifact store's own (`rlm-infra/artifacts`)
 * — a unique temp name, removed on failure — and this adds the one thing every file here needs before it.
 */
function writeJson(file: string, value: unknown): void {
  writeJsonAtomic(file, scrub(value));
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** The highest command number present, 0 when there is none. */
function lastCommandSeq(dir: string): number {
  const commands = join(dir, "commands");
  if (!existsSync(commands)) return 0;
  let last = 0;
  for (const name of readdirSync(commands)) {
    // Four digits AT LEAST: `pad` widens past 9999, and a reader that stopped at four would hand the
    // next sender the same number for ever and take a five-digit file for a command nobody has read.
    const m = /^(\d{4,})\.json$/.exec(name);
    if (m) last = Math.max(last, Number(m[1]));
  }
  return last;
}

/** A command as the tool received it. `unreadable` and `secret` are refused without being carried out. */
export type Received =
  | { seq: number; command: NavCommand }
  | { seq: number; unreadable: true }
  | { seq: number; secret: true };

/** The tool's side. One per run. */
export class NavChannel {
  private consumed: number;

  constructor(readonly dir: string) {
    mkdirSync(join(dir, "commands"), { recursive: true });
    mkdirSync(join(dir, "replies"), { recursive: true });
    this.consumed = lastCommandSeq(dir);
  }

  state(state: NavState): void {
    writeJson(join(this.dir, "state.json"), state);
  }

  pause(pause: NavPause | null): void {
    const file = join(this.dir, "pause.json");
    if (pause) writeJson(file, pause);
    else rmSync(file, { force: true });
  }

  walk(entry: WalkEntry): void {
    appendFileSync(join(this.dir, "walk.jsonl"), `${JSON.stringify(scrub(entry))}\n`);
  }

  pauseLog(record: unknown): void {
    appendFileSync(join(this.dir, "pauses.jsonl"), `${JSON.stringify(scrub(record))}\n`);
  }

  /**
   * The next command, in order, or `null` when it has not been written yet.
   *
   * A file that is there and is not a command is still CONSUMED, and comes back marked — so it is
   * answered with a refusal the sender can read instead of holding the queue or stopping the run.
   *
   * `nav send` refuses to write a command carrying a credential or an authentication path, but another
   * writer could have — so what is on disk is made safe first (below), whatever shape it has.
   */
  next(): Received | null {
    const seq = this.consumed + 1;
    const file = join(this.dir, "commands", `${pad(seq)}.json`);
    if (!existsSync(file)) return null;
    this.consumed = seq;
    // ── Cleaned BEFORE it is judged ──
    //
    // Whatever is in the file was written by somebody else and sits beside a report. So the first thing
    // done with it is to make what is on disk safe — and only then to ask whether it is a command:
    //   · not JSON at all → the file is replaced by a note that it was unreadable. None of its text is
    //     kept: there is no telling what a half-written or hand-made file holds.
    //   · JSON that carries a credential or an authentication path, in ANY field, well-formed or not →
    //     the file is rewritten scrubbed.
    const parsed = readJson<Partial<NavCommand>>(file);
    if (parsed === null || typeof parsed !== "object") {
      writeJson(file, { unreadable: true, note: "this file was not a command; its content was not kept" });
      return { seq, unreadable: true };
    }
    const secret = mustNotBeStored(parsed);
    if (secret) writeJson(file, parsed);
    if (
      typeof parsed.command !== "string" ||
      typeof parsed.org !== "string" ||
      typeof parsed.runId !== "string" ||
      typeof parsed.pause !== "number" ||
      (parsed.args !== undefined && !Array.isArray(parsed.args))
    ) {
      return { seq, unreadable: true };
    }
    if (secret) return { seq, secret: true };
    return {
      seq,
      command: {
        org: parsed.org,
        runId: parsed.runId,
        pause: parsed.pause,
        command: parsed.command,
        ...(parsed.args ? { args: parsed.args } : {}),
        ...(parsed.waitFor !== undefined ? { waitFor: parsed.waitFor } : {}),
        ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      },
    };
  }

  reply(reply: NavReply): void {
    writeJson(join(this.dir, "replies", `${pad(reply.seq)}.json`), reply);
  }
}

// ── The helper's side — pure file operations: no org, no browser ──

export class CommandRefusedError extends Error {
  constructor(message: string) {
    // Scrubbed where it is made, so no door that prints a refusal has to remember to.
    super(scrub(message));
    this.name = "CommandRefusedError";
  }
}

/**
 * Publish the next command and return its number.
 *
 * Refuses — writing nothing — when the command carries a credential or an authentication path: a
 * command file is stored, and the moment to keep a secret off the disk is before it gets there.
 */
export function sendCommand(dir: string, command: NavCommand): number {
  if (mustNotBeStored(command)) {
    throw new CommandRefusedError(
      "the command carries something that looks like a credential or an authentication path — nothing was written",
    );
  }
  const commands = join(dir, "commands");
  mkdirSync(commands, { recursive: true });
  const tmp = join(commands, `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(command, null, 2)}\n`);
  try {
    for (;;) {
      const seq = lastCommandSeq(dir) + 1;
      try {
        // `link` gives the complete file its name in one step and fails if the name is taken.
        linkSync(tmp, join(commands, `${pad(seq)}.json`));
        return seq;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function readReply(dir: string, seq: number): NavReply | null {
  return readJson<NavReply>(join(dir, "replies", `${pad(seq)}.json`));
}

export function readState(dir: string): NavState | null {
  return readJson<NavState>(join(dir, "state.json"));
}

export function readPause(dir: string): NavPause | null {
  return readJson<NavPause>(join(dir, "pause.json"));
}
