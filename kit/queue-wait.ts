// Waiting in an org's queue for one command (`--wait` on test:run, test:prove, test:confirm; docs/REDESIGN.md §11.3,
// step B2.2). Moved out of kit/cli.ts on 2026-12-04 after the independent review, so that it can be driven in a unit
// test: what it asks of the machine (the queue's files under the slot lock, signals, the clock) is handed in.
//
// The command owns one queue entry: it joins, asks at each turn whether its entry is the head and the org has room
// (the turn claims it then), and starts its work with the ticket. The work's own admission checks every rule again and
// consumes the entry; a refused attempt gives the entry back at its place, and the command waits again.
//
// One cancellation state for the whole life of the entry (review, 2026-12-04: a Ctrl-C during an attempt that was then
// refused at admission was forgotten, and the retry launched again): a stop signal at any moment, while waiting or
// during an attempt, means no further attempt is launched; the entry is removed and the command ends stopped.

import type { StopSignal } from "./library";
import { newEntry, ticketOf, type QueueEntry, type QueueKind, type QueueOwner } from "./queue";
import type { Turn } from "./slots";

/** What a claimed entry gives the work it starts. */
export interface Launch {
  ticket: string;
  /** Record the child started for the claim (its pid). */
  child(pid: number | undefined): void;
  /** The attempt was refused at admission and the entry is queued again. */
  requeued(): boolean;
}

/** What the wait asks of the machine. kit/cli.ts gives the real ones (kit/slots.ts, process signals, timers). */
export interface WaitDeps {
  owner: QueueOwner;
  join(e: QueueEntry): void;
  turn(id: string): Turn;
  child(id: string, attempt: string, pid: number): void;
  entry(id: string): QueueEntry | null;
  remove(id: string): void;
  /** Install a handler of stop signals for the whole wait; returns its removal. */
  onStop(handle: (sig: StopSignal) => void): () => void;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  pollMs?: number;
}

/** How often a waiting owner asks for its turn. */
export const QUEUE_POLL_MS = 2_000;

const stoppedCode = (sig: StopSignal): number => (sig === "SIGINT" ? 130 : 143);

/**
 * Wait in the org's queue, then run `attempt` with the claim's ticket; again after a refusal at admission, unless a
 * stop came meanwhile. A stop while waiting, or during an attempt that was then refused, starts nothing more and ends
 * with 130 / 143. The entry is removed when this returns, whatever happened.
 */
export async function waitInQueue<T>(org: string, o: { test: string; kind: QueueKind; alone: boolean; command: string[] }, attempt: (l: Launch) => Promise<T>, d: WaitDeps): Promise<{ ok: T } | { stopped: number }> {
  const entry = newEntry({ test: o.test, kind: o.kind, command: o.command, alone: o.alone, resource: "browser", by: "cli", owner: d.owner }, new Date());
  d.join(entry);
  let sig: StopSignal | undefined;
  const dispose = d.onStop((s) => void (sig ??= s));
  d.log(`queued on ${org}: entry ${entry.id} (npm run test:queue -- --org ${org})`);
  const stopped = (when: string): { stopped: number } => {
    d.log(`✗ ${sig}: left the queue of ${org} ${when}; nothing more was started.`);
    return { stopped: stoppedCode(sig!) };
  };
  try {
    for (;;) {
      let claimed: QueueEntry | undefined;
      let said = "";
      for (;;) {
        if (sig) return stopped("while waiting");
        const turn = d.turn(entry.id);
        if ("gone" in turn) throw new Error(`queue entry ${entry.id} of ${org} is gone (taken out with npm run test:queue -- remove?): nothing was started`);
        if ("claimed" in turn) {
          claimed = turn.claimed;
          break;
        }
        const line = `waiting on ${org}: ${turn.waiting.position ? `position ${turn.waiting.position}` : "not counted"}, ${turn.waiting.why}`;
        if (line !== said) d.log(line);
        said = line;
        await d.sleep(d.pollMs ?? QUEUE_POLL_MS);
      }
      const token = claimed.claim!.attempt;
      const launch: Launch = {
        ticket: ticketOf(claimed, token),
        child: (pid) => {
          if (pid) d.child(entry.id, token, pid);
        },
        requeued: () => d.entry(entry.id)?.state === "queued",
      };
      // A stop between the claim and the launch: nothing is started.
      if (sig) return stopped("before its turn was used");
      d.log(`its turn on ${org}: starting`);
      const r = await attempt(launch);
      if (!launch.requeued()) return { ok: r };
      // Refused at admission: back in the queue at its place, unless the command was stopped meanwhile.
      if (sig) return stopped("after an attempt refused at admission");
      d.log(`refused at admission (the room was taken meanwhile): back in the queue at its place`);
    }
  } finally {
    dispose();
    d.remove(entry.id);
  }
}
