// ══════════════════════════════════════════════════════════
// ── Open an authenticated browser session, and PROVE it ────
// ══════════════════════════════════════════════════════════
//
// The one place both UI doors — the CLI script and the server route — obtain a browser, so the session
// rule is written once and cannot drift between them:
//
//   1. resolve the token from the auth strategy the API path already uses (no login — the CLI holds it);
//   2. hand it to the driver as an in-memory `storageState` (session.ts says why not a file);
//   3. the driver lands on Lightning and applies `looksUnauthenticated` before handing itself out;
//   4. a refusal is answered ONCE: `invalidate()` the strategy so the CLI is asked again — it refreshes
//      when its token expired — and open again. A second refusal is the answer, and it propagates.
//
// ── Why exactly one retry, and why here ──
//
// The only session failure this layer can fix is a token that went stale between the API path's last
// use and this open, and one re-resolve fixes it. A second refusal means the CLI's own auth is gone
// (`sf org login web` is the fix, and the error says so), and retrying further would only add a login
// row per attempt against a client org. The retry lives here rather than in the driver because the
// driver has no auth strategy — it receives a cookie and must stay that way (ports/browser.ts).
//
// Mid-run eviction — a session that dies AFTER this returned — is a different layer (ARCHITECTURE —
// Reliability, items 2 and 3) and is not handled here.

import type { BrowserDriver, BrowserDriverFactory, BrowserSessionOptions } from "@rlm/contracts";
import {
  assertIdentity,
  IdentityMismatchError,
  IdentityUnavailableError,
  LoginAsAuth,
  LoginAsUnavailableError,
  loginAsPath,
  sameUsername,
  type AuthStrategy,
  type OrgCredentials,
} from "@rlm/infra";
import { buildStorageState, SessionRefusedError } from "./session";

/** Everything the driver needs except what this module supplies: the instance URL and the cookie. */
export type OpenAuthenticatedOptions = Omit<BrowserSessionOptions, "instanceUrl" | "storageState"> & {
  /** The strategy the API path uses for this org — the token comes from here, once per open. */
  auth: AuthStrategy;
  /** The driver factory: `openLightningSession` in production, a fake in tests. */
  open: BrowserDriverFactory;
  /**
   * WHO this session must be. When given, the org is asked (`userinfo`) BEFORE the browser opens and
   * again on a re-issued token, and a disagreement refuses the run — the cookie never reaches a page.
   * Absent → INERT, said in the provenance note; never implied.
   */
  identity?: { personaId: string; username: string };
  /** Test seam for the identity call. Production leaves it unset. */
  fetchFn?: typeof fetch;
};

/** How the session came to be — stated in the run's `0. session` line so a report can explain itself. */
export interface SessionProvenance {
  /** 1 when the first token was honoured, 2 when it was refused and a re-issued one was. */
  attempts: 1 | 2;
  reissued: boolean;
  /** One human line, redaction-safe by construction: it names no token and no URL. */
  note: string;
  /** Present only when the org confirmed who this session is — the ORG's spelling, not the config's. */
  identity?: { personaId: string; username: string };
}

export interface AuthenticatedSession {
  browser: BrowserDriver;
  /** Resolved credentials — for `author` and the instance URL. The token inside them is never logged. */
  creds: OrgCredentials;
  session: SessionProvenance;
}

export async function openAuthenticatedSession(o: OpenAuthenticatedOptions): Promise<AuthenticatedSession> {
  if (o.auth instanceof LoginAsAuth) return openSwitchedSession(o, o.auth);
  const { auth, open, identity, fetchFn, ...driverOptions } = o;
  const attempt = async (creds: OrgCredentials): Promise<BrowserDriver> =>
    open({ ...driverOptions, instanceUrl: creds.instanceUrl, storageState: buildStorageState(creds) });

  // ── Identity first, browser second ──
  //
  // The org is asked whose token this is BEFORE a page is opened with it: a refusal then costs one HTTP
  // call and leaves no browser to close, and — the point — the cookie of the wrong user never reaches
  // Lightning. A mismatch is not a session failure and is never retried; it propagates as itself. A 401
  // from `userinfo` IS a refused token, and joins the one re-issue below, so the two doors treat a dead
  // token identically.
  const prove = async (creds: OrgCredentials): Promise<string | undefined> =>
    identity ? assertIdentity(creds, identity, fetchFn) : undefined;
  const provenance = (attempts: 1 | 2, who: string | undefined, base: string): SessionProvenance => ({
    attempts,
    reissued: attempts === 2,
    note: `${base} · ${who ? `identity verified: ${who}` : "identity not verified: no expected username"}`,
    ...(who && identity ? { identity: { personaId: identity.personaId, username: who } } : {}),
  });
  // A maintenance page is a refusal no token can fix, so it is NOT answered with a re-issue.
  const refused = (e: unknown): boolean =>
    (e instanceof SessionRefusedError && !e.maintenance) || (e instanceof IdentityUnavailableError && e.status === 401);

  let creds = await auth.resolve();
  try {
    const who = await prove(creds);
    const browser = await attempt(creds);
    return { browser, creds, session: provenance(1, who, "CLI token as a session cookie · verified on open") };
  } catch (e) {
    if (!refused(e)) throw e;
    // The org said no to THIS token. Ask the strategy for a fresh one — the CLI refreshes when its token
    // expired and hands back the same one when it did not, in which case the second attempt fails the
    // same way and that failure is the honest answer. The re-issued token is PROVEN again: a token that
    // changed is a token whose owner could have changed.
    auth.invalidate();
    creds = await auth.resolve();
    const who = await prove(creds);
    const browser = await attempt(creds);
    return {
      browser,
      creds,
      session: provenance(2, who, "first token refused by the org · re-issued through the CLI and verified on open"),
    };
  }
}

/**
 * A persona reached with Login As (`rlm-infra/connect/login-as.ts`). The browser starts as the OPERATOR — the CLI
 * token as the cookie, the same measured shape as above — and switches itself; it is never handed the persona's
 * session, which a second browser was measured to end. The persona is proven IN the browser: the switch resolves
 * only when the page's own current user is the persona's Id, which was asked of the org as the operator.
 *
 * The returned `creds` carry no token: this session's only token lives inside the browser, and nothing outside it
 * may use one. They name the instance and the persona, which is all a caller reads from them.
 */
async function openSwitchedSession(o: OpenAuthenticatedOptions, auth: LoginAsAuth): Promise<AuthenticatedSession> {
  const { open, identity, ...rest } = o;
  const { auth: _auth, fetchFn: _fetch, ...driverOptions } = rest;
  if (identity && !sameUsername(identity.username, auth.personaUsername)) {
    throw new IdentityMismatchError(identity.personaId, identity.username, auth.personaUsername);
  }
  const target = await auth.target();
  const once = async (): Promise<BrowserDriver> => {
    const operator = await auth.operatorCredentials();
    const browser = await open({ ...driverOptions, instanceUrl: operator.instanceUrl, storageState: buildStorageState(operator) });
    try {
      if (!browser.switchUser) throw new LoginAsUnavailableError("this browser driver cannot switch users (Login As)");
      await browser.switchUser({
        instanceUrl: target.instanceUrl,
        path: loginAsPath(target.orgId, target.userId),
        userId: target.userId,
        username: target.username,
      });
      return browser;
    } catch (e) {
      await browser.close().catch(() => {});
      throw e;
    }
  };

  let attempts: 1 | 2 = 1;
  let browser: BrowserDriver;
  try {
    browser = await once();
  } catch (e) {
    // The operator's own cookie refused is the one failure a re-issue can fix — the same rule as above. A Login-As
    // refusal (no right, a passkey page, an inactive user) is the platform's answer and propagates as itself.
    if (!(e instanceof SessionRefusedError) || e.maintenance) throw e;
    auth.invalidateOperator();
    attempts = 2;
    browser = await once();
  }
  const note =
    `Login As ${target.username} from the operator's own session · switched in this browser and verified: ` +
    `the page's current user is ${target.userId}${attempts === 2 ? " · the operator's first token was refused and re-issued" : ""}`;
  return {
    browser,
    creds: { accessToken: "", instanceUrl: target.instanceUrl, username: target.username, session: "ui" },
    session: {
      attempts,
      reissued: attempts === 2,
      note,
      ...(identity ? { identity: { personaId: identity.personaId, username: target.username } } : {}),
    },
  };
}
