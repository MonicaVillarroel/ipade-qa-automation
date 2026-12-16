// ══════════════════════════════════════════════════════════
// ── API-limit guard — the emergency stop (hard rule #8) ───
// ══════════════════════════════════════════════════════════
//
// A QA tool that exhausts a client org's daily API budget takes the whole team down
// with it. Bulk work checks headroom BEFORE fanning out and stops the fan-out rather
// than the org (HARVEST #19).

import type { Log } from "@rlm/contracts";
import type { OrgConnection } from "../connect";

/** Stop everything below this fraction of DailyApiRequests remaining. */
export const EMERGENCY_STOP_RATIO = 0.1;

export interface ApiHeadroom {
  max: number;
  remaining: number;
  /** remaining / max — 1.0 is an untouched org. */
  ratio: number;
}

export class EmergencyStopError extends Error {
  constructor(readonly headroom: ApiHeadroom) {
    super(
      `EMERGENCY STOP: ${headroom.remaining}/${headroom.max} daily API requests remaining ` +
        `(${(headroom.ratio * 100).toFixed(1)}% < ${EMERGENCY_STOP_RATIO * 100}%). ` +
        "No further org calls until the window resets.",
    );
    this.name = "EmergencyStopError";
  }
}

export async function readApiHeadroom(conn: OrgConnection): Promise<ApiHeadroom> {
  const limits = await conn.limits();
  const daily = limits["DailyApiRequests"];
  if (!daily || typeof daily.Max !== "number") {
    throw new Error("org /limits returned no DailyApiRequests — cannot guard, refusing to guess");
  }
  return { max: daily.Max, remaining: daily.Remaining, ratio: daily.Remaining / daily.Max };
}

/** Throws EmergencyStopError below the threshold; returns headroom (for logging) above it. */
export async function assertApiHeadroom(
  conn: OrgConnection,
  opts: { minRatio?: number; log?: Log } = {},
): Promise<ApiHeadroom> {
  const minRatio = opts.minRatio ?? EMERGENCY_STOP_RATIO;
  const headroom = await readApiHeadroom(conn);
  if (headroom.ratio < minRatio) throw new EmergencyStopError(headroom);
  if (headroom.ratio < minRatio * 2) {
    opts.log?.warn("API headroom approaching the emergency stop", { ...headroom });
  }
  return headroom;
}
