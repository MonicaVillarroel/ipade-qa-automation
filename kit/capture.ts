// The capture a run plans from (docs/REDESIGN.md §11.4, 2026-12-04): one reader in the kit, so that a script does not
// hand-roll `readCapture(run.enginePaths, run.profile.org)`, and the pin of a proof (rule 6): the prover reads the
// capture id once before replay 1 and gives it to both replays (`QA_KIT_CAPTURE=<id>`), so that a discovery made
// during a proof does not change what replay 2 expects.
//
// It only imports the discovery's reader (`@rlm/discovery`), as kit/plan.ts does; nothing of the discovery is edited.
// Only a test that declares inputs plans from a capture, so only its runs and proofs read or pin one (rule 7).

import type { EngagementPaths } from "@rlm/contracts";
import { readCapture, resolveCaptureId, type LoadedCapture } from "@rlm/discovery";

/** The environment variable that pins the capture of a run: a capture id of the run's org. */
export const CAPTURE_PIN_ENV = "QA_KIT_CAPTURE";

/** The pinned capture id, or undefined when the run is not pinned (an empty value is no pin). */
export function pinnedCapture(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[CAPTURE_PIN_ENV]?.trim();
  return v ? v : undefined;
}

/**
 * The capture a run plans from: the pinned one when a proof pinned it, else the org's `current`. A pinned id that the
 * org's captures do not hold is refused by the reader (a capture is never guessed). Returns the capture and whether
 * it was pinned, so the run can say so.
 */
export function readRunCapture(run: { enginePaths: EngagementPaths; profile: { org: string } }, env: NodeJS.ProcessEnv = process.env): LoadedCapture & { pinned: boolean } {
  const pin = pinnedCapture(env);
  const c = readCapture(run.enginePaths, run.profile.org, pin);
  return { ...c, pinned: pin !== undefined };
}

/**
 * The capture id a proof pins for its replays: the org's `current`, resolved to its real id. Null when the org has no
 * capture (the replays then fail at their plan, as a run would), or when the pin is already set by the caller.
 */
export function captureToPin(paths: EngagementPaths, org: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (pinnedCapture(env)) return null;
  try {
    return resolveCaptureId(paths, org);
  } catch {
    return null;
  }
}
