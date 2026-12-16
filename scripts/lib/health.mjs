// ══════════════════════════════════════════════════════════
// ── Who answers on a port — this checkout's server, someone else's, or nobody ──
// ══════════════════════════════════════════════════════════
//
// `launch` and `setup` both ask it, and they must ask it the same way: `setup` once opened the browser on ANY
// HTTP 200 from `/api/health` — another checkout's dashboard, or this project's old server a moment before
// the launcher replaced it. Identity is the server's own answer, compared here in one place.
//
// Zero dependencies, plain ESM — both callers run before `npm install`.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

/**
 * This checkout's identity, as a digest — the same value `/api/health` reports.
 *
 * MUST stay byte-identical in construction to `projectId()` in `base/rlm-app/src/services/build.ts`:
 * `sha256(realpath(repo root))`, hex. If the two ever compute it differently, every launch reads its own
 * server as foreign and refuses to start — a loud failure, chosen over a comparison that could pass by
 * accident. The path never travels: it is hashed, because a machine path carries a username.
 */
export function projectIdOf(root) {
  return createHash("sha256").update(realpathSync(root)).digest("hex");
}

/**
 * Ask a port's `/api/health`. `{ who: "none" }` when nothing answers (or answers too slowly — a half-dead
 * process accepts the connection and never replies, hence the timeout), `{ who: "foreign" }` when what
 * answers is not this checkout, and `{ who: "ours", org, pid, inFlight, supervised }` when it is.
 */
export async function askHealth(port, root, timeoutMs = 3000) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { who: "foreign" };
    const body = await res.json();
    if (body?.projectId !== projectIdOf(root)) return { who: "foreign" };
    return {
      who: "ours",
      org: typeof body.org === "string" && body.org ? body.org : null,
      pid: Number.isInteger(body.pid) && body.pid > 0 ? body.pid : null,
      inFlight: Number.isInteger(body.inFlight) ? body.inFlight : 0,
      supervised: body.supervised === true,
    };
  } catch {
    return { who: "none" };
  }
}

/**
 * Is this the server a launch just asked for? This checkout, serving `org`, started under the launcher's
 * supervisor (so Restart works), and NOT the process that held the port before (`previousPid`) — an old
 * server answering in the moment before a takeover stops it is not the tool that was started.
 */
export function isTheStartedServer(health, { org, previousPid = null }) {
  return (
    health.who === "ours" &&
    health.org === org &&
    health.supervised === true &&
    health.pid !== null &&
    health.pid !== previousPid
  );
}
