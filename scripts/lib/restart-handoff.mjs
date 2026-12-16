// ══════════════════════════════════════════════════════════
// ── Restart comes back on the org the server was ON, not the one it was started with ──
// ══════════════════════════════════════════════════════════
//
// The launcher re-runs `npm run serve -- <config>` when the server exits with the restart code. It re-ran the
// STARTUP config, so a server switched from A to B in its header came back on A after ↻ Restart — the button
// that exists to pick up code changes silently moved the operator to another sandbox.
//
// So the server, just before it exits to be restarted, writes the config it is on to a HANDOFF file, and the
// launcher starts the next process on it. Three rules make that safe rather than a new way to be wrong:
//
//   · one handoff file PER LAUNCHER PROCESS (its port and pid in the name), never a shared "last org" — two
//     launchers on two ports must not move each other's choice;
//   · the launcher accepts the handoff only if it names a config in the SAME org directory as the one it was
//     started with, whose file name is its `org` (the loader's rule) — a handoff cannot point it anywhere else;
//   · anything else is refused out loud and the previous config is kept.
//
// Plain ESM with no dependencies, like `cli.mjs`: the launcher runs before anything is compiled.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** The handoff file of ONE launcher process — its port and pid, so no other launcher reads or writes it. */
export function handoffFileFor(port, pid = process.pid, dir = tmpdir()) {
  return join(dir, `rlm-restart-handoff-${port}-${pid}.json`);
}

/**
 * The config the next server process should start on.
 *
 * `current` is the config the launcher last started (relative to `root` or absolute). Returns
 * `{ config, note? }` — `config` is the handoff's when it passes every rule, else `current` with a `note`
 * saying why the handoff was not taken. The handoff file is consumed either way.
 */
export function nextConfigAfterRestart(handoffFile, current, root) {
  if (!existsSync(handoffFile)) return { config: current };
  let raw;
  try {
    raw = JSON.parse(readFileSync(handoffFile, "utf-8"));
  } catch (e) {
    return { config: current, note: `restart handoff unreadable (${e.message}) — staying on ${current}` };
  } finally {
    rmSync(handoffFile, { force: true });
  }
  const proposed = typeof raw?.configPath === "string" ? raw.configPath : "";
  if (!proposed) return { config: current, note: "restart handoff names no config — staying on " + current };
  const abs = (p) => resolve(root, p);
  if (dirname(abs(proposed)) !== dirname(abs(current))) {
    return { config: current, note: `restart handoff names ${proposed}, outside this launch's org directory — refused, staying on ${current}` };
  }
  if (!existsSync(abs(proposed))) {
    return { config: current, note: `restart handoff names ${proposed}, which does not exist — staying on ${current}` };
  }
  let org;
  try {
    org = JSON.parse(readFileSync(abs(proposed), "utf-8"))?.org;
  } catch (e) {
    return { config: current, note: `${proposed} is not valid JSON (${e.message}) — staying on ${current}` };
  }
  if (basename(proposed) === "example.json" || basename(proposed, ".json") !== org || (raw.org !== undefined && raw.org !== org)) {
    return { config: current, note: `restart handoff ${proposed} does not name its own org — refused, staying on ${current}` };
  }
  return { config: proposed };
}
