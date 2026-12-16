// ══════════════════════════════════════════════════════════
// ── The browser a UI run drives, built ONE way for every door ──
// ══════════════════════════════════════════════════════════
//
// Both UI doors built it inline — `openAuthenticatedSession` over `openLightningSession`, video on, the
// identity proven again on a re-issued token — and the two copies differed only in what they were for:
// the CLI paces actions for a watcher (`slowMoMs`), the server never does (it holds a shared slot). The
// run lifecycle (`executeRun` in `rlm-run`) takes this as a factory, because `rlm-run` may not import this
// module (same tier); the shape below matches its `BrowserFactory` structurally.

import type { AuthStrategy } from "@rlm/infra";
import type { BrowserDriver } from "@rlm/contracts";
import { openLightningSession } from "../drivers/lightning";
import { openAuthenticatedSession } from "./open";

export function lightningSessionOpener(o: { slowMoMs?: number } = {}) {
  return async (x: {
    auth: AuthStrategy;
    identity: { personaId: string; username: string } | undefined;
    artifactsDir: string;
    headed: boolean;
  }): Promise<{ browser: BrowserDriver; author?: string; note: string }> => {
    const { browser, creds, session } = await openAuthenticatedSession({
      auth: x.auth,
      open: openLightningSession,
      artifactsDir: x.artifactsDir,
      video: true,
      // Proven again on a re-issued token: a token that changed is a token whose owner could have changed.
      ...(x.identity ? { identity: x.identity } : {}),
      ...(x.headed ? { headed: true } : {}),
      ...(o.slowMoMs && o.slowMoMs > 0 ? { slowMoMs: o.slowMoMs } : {}),
    });
    // The org's answer when it was asked; the CLI's claim only when no expected username existed.
    const author = session.identity?.username ?? creds.username;
    return { browser, ...(author ? { author } : {}), note: session.note };
  };
}
