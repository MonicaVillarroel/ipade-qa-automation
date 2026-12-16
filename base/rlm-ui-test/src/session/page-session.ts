// ══════════════════════════════════════════════════════════
// ── A plain Playwright page, signed in the ONE way ─────────
// ══════════════════════════════════════════════════════════
//
// For a test written as a script: it wants Playwright's own `page`, not the label-based driver. This gives it
// one, with the session every other browser here gets and no other:
//
//   1. the API token the strategy already holds becomes the `sid` cookie on both hosts (session.ts);
//   2. who that token is gets asked of the org before a page sees the cookie, when an identity is expected: the
//      user and the org, on every attempt, the re-issued one included (`proveBrowserIdentity`);
//   3. the page lands on Lightning and the landing is checked for a login or maintenance page;
//   4. a refused token is answered once, by asking the strategy again (the CLI refreshes an expired one);
//   5. a persona is reached by Login As from the operator's page and proven in the page (login-as.ts).
//
// There is no login form, no frontdoor link and no state file anywhere on this path, and
// `scripts/lib/browser-session.contract.test.mjs` keeps it that way for the whole repository.
//
// Mid-run death is the script's to handle, and it is detectable: `assertStillSignedIn` after a navigation.
// Measured on a sandbox, 2026-12-02: a page left open after its token died either stayed as it was or was
// sent to the login page by Lightning's own background calls within seconds, and any navigation landed on
// the login page. The token cannot be renewed inside a live page, so the answer to a refusal is a new
// session and a rerun of the step, never a silent continue.

import { askWho, IdentityUnavailableError, LoginAsAuth, loginAsPath, sameUsername, type AuthStrategy, type LoginAsTarget, type OrgCredentials } from "@rlm/infra";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { originOf, refuseUnusableLanding } from "../drivers/lightning";
import { switchIntoUser } from "./login-as";
import { buildStorageState, pageLooksUnauthenticated, SessionRefusedError } from "./session";

const DEFAULT_VIEWPORT = { width: 1600, height: 1000 } as const;

export interface PageSessionOptions {
  /** The strategy the API path uses for this org and persona. The token comes from here and nowhere else. */
  auth: AuthStrategy;
  /**
   * WHO the session must be: the user, and the org by its Organization Id. Checked before the browser opens, on every
   * attempt (a re-issued token is a token whose owner could have changed); a disagreement refuses the session and is
   * never retried (`BrowserIdentityError`). A part left out is not compared. Absent → no check.
   */
  identity?: ExpectedBrowserIdentity;
  /** Test seam for the identity questions. Production leaves it unset. */
  fetchFn?: typeof fetch;
  /** Test seam for starting the browser. Production leaves it unset and gets Chromium. */
  launch?: (o: { headless: boolean }) => Promise<Browser>;
  /** Test seam for the Login-As switch. Production leaves it unset and gets `switchIntoUser`. */
  switchUser?: typeof switchIntoUser;
  /** Where to land first, as a path. Default `/lightning`. A record page works as a first landing. */
  landing?: string;
  /** A folder for the recording. Absent → no video. */
  videoDir?: string;
  viewport?: { width: number; height: number };
  headed?: boolean;
  /** Called with the new context before its first navigation, so that a caller can watch the landing's own calls. */
  onContext?: (context: BrowserContext) => void;
}

export interface PageSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  /** The org's origin (`https://…my.salesforce.com`), for building paths. */
  origin: string;
  /** The user the pages run as: the operator, or the persona after Login As. */
  username: string | undefined;
  /** True when the first token was refused and a re-issued one was honoured. */
  reissued: boolean;
  /** Throws `SessionRefusedError` when the page shows the org's login or maintenance page. */
  assertStillSignedIn(): Promise<void>;
  /** Closes the context and the browser; returns the recording's path when one was made. */
  close(): Promise<string | undefined>;
}

/** Who a page session must be. `username` and `orgId` are each compared when given. */
export interface ExpectedBrowserIdentity {
  personaId: string;
  username?: string;
  /** The org's Organization Id (15 or 18 characters). */
  orgId?: string;
}

type Who = { username?: string; orgId?: string };

/**
 * The browser would be someone else, or in another org: refused before a page sees the cookie, never retried. The
 * message names who was expected and who the browser would be, by username and Organization Id: no token, no URL.
 */
export class BrowserIdentityError extends Error {
  constructor(
    readonly expected: Who,
    readonly actual: Who,
  ) {
    const who = (x: Who) => `${x.username ?? "(user not named)"} ${x.orgId ? `in Organization ${x.orgId}` : "(org not named)"}`;
    super(`the browser would sign in as ${who(actual)}, but this run expects ${who(expected)}: refused, no page was opened`);
    this.name = "BrowserIdentityError";
  }
}

/** Salesforce ids compare on their first 15 characters. */
const sameId = (a: string, b: string): boolean => a.slice(0, 15) === b.slice(0, 15);

const expectedOf = (e: ExpectedBrowserIdentity): Who => ({ ...(e.username ? { username: e.username } : {}), ...(e.orgId ? { orgId: e.orgId } : {}) });

/**
 * Is the browser about to be who the run expects? Asked of the org BEFORE the browser opens, on every attempt
 * (2026-12-03: the kit's runs named nobody, so neither the first sign-in nor the retry after a refused token was
 * checked, and a re-pointed CLI alias would have opened another user, or another org, and the run gone on).
 *
 *   - the cookie is the session's own token (the operator, or a persona bound to its own CLI alias): the org is asked
 *     whose that token is (`askWho`), and its user and Organization Id are compared;
 *   - a persona reached with Login As: the cookie is the OPERATOR's, so the operator's token is asked for its org (a
 *     Login As never leaves the org of the session it starts from), and the switch's target, looked up as that
 *     operator, must be the expected user in the expected org. The page then proves the switch by its own current user
 *     Id (`switchIntoUser`), which is that target's.
 *
 * Returns the username the org answered with, when it was asked.
 */
export async function proveBrowserIdentity(
  creds: OrgCredentials,
  expected: ExpectedBrowserIdentity,
  target: LoginAsTarget | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<string | undefined> {
  if (target) {
    if (expected.orgId) {
      const op = await askWho(creds, fetchFn);
      if (!op.organizationId || !sameId(op.organizationId, expected.orgId)) {
        throw new BrowserIdentityError(expectedOf(expected), { username: target.username, ...(op.organizationId ? { orgId: op.organizationId } : {}) });
      }
    }
    const userOk = !expected.username || sameUsername(target.username, expected.username);
    const orgOk = !expected.orgId || sameId(target.orgId, expected.orgId);
    if (!userOk || !orgOk) throw new BrowserIdentityError(expectedOf(expected), { username: target.username, orgId: target.orgId });
    return undefined;
  }
  if (!expected.username && !expected.orgId) return undefined;
  const who = await askWho(creds, fetchFn);
  const userOk = !expected.username || sameUsername(who.username, expected.username);
  const orgOk = !expected.orgId || (!!who.organizationId && sameId(who.organizationId, expected.orgId));
  if (!userOk || !orgOk) throw new BrowserIdentityError(expectedOf(expected), { username: who.username, ...(who.organizationId ? { orgId: who.organizationId } : {}) });
  return who.username;
}

export async function openPageSession(o: PageSessionOptions): Promise<PageSession> {
  const persona = o.auth instanceof LoginAsAuth ? o.auth : undefined;
  const operatorCreds = (): Promise<OrgCredentials> => (persona ? persona.operatorCredentials() : o.auth.resolve());
  const forget = (): void => (persona ? persona.invalidateOperator() : o.auth.invalidate());
  const viewport = o.viewport ?? DEFAULT_VIEWPORT;
  const launch = o.launch ?? ((l: { headless: boolean }) => chromium.launch(l));
  const switchUser = o.switchUser ?? switchIntoUser;

  const once = async (): Promise<Omit<PageSession, "reissued">> => {
    // The switch's target is looked up before the browser opens, so that it is checked before any page exists; and
    // before the operator's token is taken, because the look-up renews a token the org refused.
    const target = persona ? await persona.target() : undefined;
    const creds = await operatorCreds();
    // Identity first, browser second, on this attempt and on the retry alike. A mismatch is thrown as itself: it is
    // not a refused token, so it is never retried.
    if (o.identity) await proveBrowserIdentity(creds, o.identity, target, o.fetchFn);
    const parsed = originOf(creds.instanceUrl);
    if ("refused" in parsed) throw new Error(parsed.refused);
    const origin = parsed.origin;

    const browser = await launch({ headless: o.headed !== true });
    try {
      const context = await browser.newContext({
        viewport,
        storageState: buildStorageState(creds),
        ...(o.videoDir ? { recordVideo: { dir: o.videoDir, size: viewport } } : {}),
      });
      o.onContext?.(context);
      const page = await context.newPage();
      const landing = `${origin}${o.landing ?? "/lightning"}`;
      await page.goto(landing, { waitUntil: "domcontentloaded" });
      await refuseUnusableLanding(page, landing);

      let username = creds.username;
      if (target) {
        await switchUser(page, {
          instanceUrl: target.instanceUrl,
          path: loginAsPath(target.orgId, target.userId),
          userId: target.userId,
          username: target.username,
        });
        username = target.username;
        if (o.landing) await page.goto(landing, { waitUntil: "domcontentloaded" });
      }

      return {
        browser,
        context,
        page,
        origin,
        username,
        async assertStillSignedIn() {
          if (await pageLooksUnauthenticated(page)) throw new SessionRefusedError("the org's login page");
        },
        async close() {
          const video = page.video();
          await context.close();
          const file = video ? await video.path().catch(() => undefined) : undefined;
          await browser.close();
          return file;
        },
      };
    } catch (e) {
      await browser.close().catch(() => {});
      throw e;
    }
  };

  try {
    return { ...(await once()), reissued: false };
  } catch (e) {
    // One re-issue, for the one failure it can fix: the org refused this token, on the landing or when it was asked who
    // the token is (a 401 there, now that the identity is asked first). Maintenance is not that, nor a mismatch.
    const refusedToken = (e instanceof SessionRefusedError && !e.maintenance) || (e instanceof IdentityUnavailableError && e.status === 401);
    if (!refusedToken) throw e;
    forget();
    return { ...(await once()), reissued: true };
  }
}
