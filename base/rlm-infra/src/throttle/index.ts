// ══════════════════════════════════════════════════════════
// ── Throttle — a shared sandbox is a shared resource ──────
// ══════════════════════════════════════════════════════════
//
// Delays between operations (hard rule #8): jittered inside a stated range so
// concurrent runs do not fall into lockstep. Injectable sleeper/random keep it
// testable without waiting.

export type PaceKind = "read" | "unit" | "e2e" | "cpq" | "afterError";

/**
 * [min, max] ms per operation kind — the ranges from the sandbox-safety rules.
 *
 * `read` is deliberately an order of magnitude below `unit`, and the reason is stated rather
 * than assumed: the write ranges exist because concurrent DML on related records causes row
 * locking and because CPQ calls are expensive server-side. Read-only SOQL does neither — it
 * is the one thing ARCHITECTURE (Run isolation) lists as never interfering. Pacing reads at
 * write speed would make a capture of 49 axes take an hour, and the honest guard for reads is
 * `assertApiHeadroom`, not a sleep. `afterError` still applies when a read fails.
 */
export const PACE_RANGES: Record<PaceKind, readonly [number, number]> = {
  read: [150, 400],
  unit: [1_000, 2_000],
  e2e: [3_000, 5_000],
  cpq: [5_000, 10_000],
  afterError: [10_000, 15_000],
};

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface PaceOptions {
  sleeper?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Wait a jittered interval for this kind of operation. Returns the delay used. */
export async function pace(kind: PaceKind, opts: PaceOptions = {}): Promise<number> {
  const [min, max] = PACE_RANGES[kind];
  const ms = Math.round(min + (opts.random ?? Math.random)() * (max - min));
  await (opts.sleeper ?? sleep)(ms);
  return ms;
}
