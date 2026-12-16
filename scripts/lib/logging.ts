// ══════════════════════════════════════════════════════════
// ── One line per entry point, and one decision in one place
// ══════════════════════════════════════════════════════════
//
// Every CLI here starts the same way: turn on the process log, then get a tagged logger. Written
// out at each entry point that is `toolLogsDir(process.cwd())` repeated thirteen times — thirteen
// places that would each know the tool logs relative to the working directory, and thirteen places
// to edit the day that stops being true. Hard rule #3: two variants of one pattern is a defect,
// and thirteen is not better.
//
// **Why `cwd()` lives HERE and not in `toolLogsDir`.** An entry point may read ambient state; a
// Zone A module may not (hard rule #1, and `paths.ts` does no I/O at all). This file is the seam
// between the two — the last place that is still "the CLI" rather than "the engine".
//
// The npm scripts all run from the repository root, which is what makes `cwd()` correct rather
// than convenient: `npm run <x>` sets the working directory to the package root regardless of
// where the person typing it happens to be standing.

import { toolLogsDir } from "@rlm/contracts";
import { initProcessLogging, logger } from "@rlm/infra";
import type { Log } from "@rlm/contracts";

/**
 * Start file logging + crash handlers for this process, and return its tagged logger.
 *
 * `proc` becomes the filename prefix, so `ls .rlm/logs` says which command produced each file
 * before anything is opened. Use the npm script's own name — `discover`, `bulk`, `serve` — because
 * that is what the person will be looking for when they come back to ask what happened.
 */
export function startLogging(proc: string): Log {
  initProcessLogging({ dir: toolLogsDir(process.cwd()), proc });
  return logger(proc);
}
