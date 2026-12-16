// ══════════════════════════════════════════════════════════
// ── Login As in a browser — the test's browser, and the API's session ──
// ══════════════════════════════════════════════════════════
//
// `rlm-infra/connect/login-as.ts` says what was measured and why the switch is a browser flow. This module is the
// browser half, two ways, one navigation (`loginAsPath`):
//
//   - `switchIntoUser(page, …)` — the browser a UI run drives switches ITSELF (`LightningDriver.switchUser`) and
//     proves it on the page: its current user must become the persona. It never receives a persona session: one
//     injected into a second browser was measured to END that session;
//   - `loginAsMinter()` — a headless browser makes the same navigation and takes the persona's session id off the
//     my-domain host as soon as the Login-As response sets it (well under a second, no Lightning load), for the API steps. Closed
//     without a logout: the session was measured to outlive it. `LoginAsAuth` proves it over REST before use.
//
// Both start from the OPERATOR's own session as the `sid` cookie — the UI door's existing, measured shape — and then
// navigate a path that carries ids only. No url in this module ever holds a session, and no message it raises holds
// a url beyond a host and a first path segment: Playwright's own errors embed the current url, so every one of them
// is caught and replaced by a reason written here.

import { chromium, type Browser, type Page } from "playwright";
import { LoginAsRefusedError, LoginAsUnavailableError, loginAsPath, type LoginAsMinter } from "@rlm/infra";
import { buildStorageState, looksUnauthenticated } from "./session";

const SWITCH_TIMEOUT_MS = 90_000;
/** How long the API's switch waits for the persona's session cookie — measured to arrive in well under a second, so this is a generous bound. */
const COOKIE_TIMEOUT_MS = 30_000;
const POLL_MS = 500;

export interface SwitchTarget {
  instanceUrl: string;
  /** The Login-As path — ids only (`loginAsPath`). */
  path: string;
  userId: string;
  username: string;
}

/** Salesforce ids compare on their first 15 characters. */
const sameId = (a: string, b: string): boolean => a.slice(0, 15) === b.slice(0, 15);

/** Where a page stands, safe to print: the host's first label and the first path segment — never a query or a deeper path. */
function whereSafe(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}/${u.pathname.split("/")[1] ?? ""}`;
  } catch {
    return "(unreadable page)";
  }
}

/** The page's own current user, or null while Lightning is not (yet) there. Never throws. */
async function currentUser(page: Page): Promise<string | null> {
  try {
    return await page.evaluate(() => {
      const a = (globalThis as unknown as { $A?: { get?: (k: string) => unknown } }).$A;
      const id = a?.get?.("$SObjectType.CurrentUser.Id");
      return typeof id === "string" && id ? id : null;
    });
  } catch {
    return null; // a navigation in flight destroys the context the evaluate ran in
  }
}

async function waitForUser(page: Page, accept: (id: string) => boolean, timeoutMs: number): Promise<string | null> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const id = await currentUser(page);
    if (id && accept(id)) return id;
    await page.waitForTimeout(POLL_MS).catch(() => {});
  }
  return null;
}

/** Why the switch did not complete — the platform's own signal, in words a person can act on. */
async function reasonFor(page: Page, timeoutMs: number): Promise<string> {
  const url = page.url();
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return "";
    }
  })();
  const text = await page.locator("body").innerText({ timeout: 5_000 }).catch(() => "");
  if (/insufficient privileges|you can'?t log in as|do(?:es)? not have (?:the )?(?:permission|access)/i.test(text)) {
    return (
      "the operator may not log in as this user. Login As needs the org's 'Administrators Can Log in as Any User' " +
      "(Setup → Login Access Policies) and Manage Users with Modify All Data on the operator — the tool does not grant either"
    );
  }
  if (/webauthn|passkey/.test(path)) return "Salesforce asked for a passkey";
  if (/\/_ui\/identity\/verification|totp|\/verify/.test(path)) return "Salesforce asked for identity verification";
  const hasLoginForm = (await page.locator("input#username, input[name='username']").count().catch(() => 0)) > 0;
  if (looksUnauthenticated(url, hasLoginForm)) return "Salesforce sent the browser to its login page";
  return `the switch did not complete within ${timeoutMs / 1000}s (stopped at ${whereSafe(url)})`;
}

const OWN_SESSION_TIMEOUT_MS = 45_000;

/**
 * Give this browser a session of its OWN before it switches users.
 *
 * Measured on 2026-12-12 (scripts/measure-login-as-aura.ts, three operator browsers working inside Lightning): a
 * Login As made from the operator's SHARED session (the CLI token as the cookie, which every run's browser carries)
 * answered 401 to one Aura call of every other operator browser about 450 ms after the switch began, and Lightning
 * then loaded itself anew: a wizard half-way was lost (seen live the same day, three runs at their New Customer
 * step). A Login As made from a session of the browser's own answered 401 to nobody. The session is minted by the
 * platform's own door, a POST to `/secur/frontdoor.jsp` with the operator's token in the BODY: no url ever holds it.
 *
 * Returns the new session's id on the my-domain host (callers that watch for the persona's session need to tell it
 * apart). Throws `LoginAsRefusedError` when the platform gives none: a switch from the shared session is never the
 * fallback, because it would break the runs beside this one without a word.
 */
async function takeOwnSession(page: Page, instanceUrl: string, operatorToken: string, username: string): Promise<string> {
  const origin = new URL(instanceUrl).origin;
  const host = new URL(instanceUrl).host;
  const context = page.context();
  const sidNow = async (): Promise<string | undefined> => (await context.cookies()).find((c) => c.name === "sid" && c.domain.replace(/^\./, "") === host)?.value;
  await context.clearCookies();
  // A page of the org's own origin first, so the form is posted from it and not from about:blank.
  await page.goto(`${origin}/robots.txt`, { waitUntil: "domcontentloaded", timeout: OWN_SESSION_TIMEOUT_MS }).catch(() => {});
  const attr = (v: string): string => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  await page.setContent(
    `<form id="f" method="post" action="${attr(origin)}/secur/frontdoor.jsp">` +
      `<input type="hidden" name="sid" value="${attr(operatorToken)}"><input type="hidden" name="retURL" value="/lightning/page/home"></form>`,
  );
  await page.evaluate("document.getElementById('f').submit()").catch(() => {});
  const until = Date.now() + OWN_SESSION_TIMEOUT_MS;
  while (Date.now() < until) {
    const sid = await sidNow().catch(() => undefined);
    if (sid && sid !== operatorToken) return sid;
    await page.waitForTimeout(POLL_MS / 5).catch(() => {});
  }
  throw new LoginAsRefusedError(username, `the browser got no session of its own to switch from within ${OWN_SESSION_TIMEOUT_MS / 1000}s (stopped at ${whereSafe(page.url())}); the switch is not made from the shared session, which would sign the other runs' pages out`);
}

/**
 * Switch a browser signed in as the operator into `to`, and prove it: resolves only when the page's own current user
 * is `to.userId`. Every failure is a `LoginAsRefusedError` with a reason; no url leaves this function.
 */
export async function switchIntoUser(page: Page, to: SwitchTarget, timeoutMs = SWITCH_TIMEOUT_MS): Promise<void> {
  // No landing on the operator's Home first. The UI driver has just opened Lightning as the operator and proved it,
  // so a second full load bought nothing — and it was the step that timed out when several switches ran at once
  // (measured: the switch alone, from the operator's cookie, completes in a second or two).
  // From a session of the browser's own (2026-12-12, `takeOwnSession`): the operator's token is the cookie this
  // browser was opened with, read here and never written anywhere.
  const host = new URL(to.instanceUrl).host;
  const token = (await page.context().cookies()).find((c) => c.name === "sid" && c.domain.replace(/^\./, "") === host)?.value;
  if (!token) throw new LoginAsRefusedError(to.username, "the browser holds no operator session to switch from");
  await takeOwnSession(page, to.instanceUrl, token, to.username);
  await page.goto(`${to.instanceUrl}${to.path}`, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => {});
  const switched = await waitForUser(page, (id) => sameId(id, to.userId), timeoutMs);
  if (switched) return;
  const stayed = await currentUser(page);
  throw new LoginAsRefusedError(
    to.username,
    stayed ? `the browser is still user ${stayed}, not ${to.username} (${to.userId}) — ${await reasonFor(page, timeoutMs)}` : await reasonFor(page, timeoutMs),
  );
}

/**
 * The `LoginAsMinter` port for `rlm-infra`: a headless browser makes the switch and hands back the persona's session
 * id on the my-domain host — the one the REST API accepts. The browser is closed WITHOUT a logout.
 */
export function loginAsMinter(): LoginAsMinter {
  return async ({ operator, target }) => {
    let browser: Browser;
    try {
      browser = await chromium.launch({ headless: true });
    } catch (e) {
      throw new LoginAsUnavailableError(
        `a headless browser is needed to switch into ${target.username} (Login As), and none could start: ` +
          `${(e as Error).message.split("\n")[0]}. Install it with: npm run ui:install`,
      );
    }
    try {
      const context = await browser.newContext({ storageState: buildStorageState(operator) });
      const page = await context.newPage();
      // ── No Lightning at all for the API's session ──
      //
      // Measured on more than one sandbox, for every role: the persona's my-domain `sid` is set by the Login-As
      // response itself, in well under a second, and answers REST as the persona — while loading Lightning twice (as
      // the operator, then as the persona) took several seconds per role and timed out under parallel switches. The persona is still
      // PROVEN, over REST, by `LoginAsAuth` before anything uses this session.
      const apiHost = new URL(target.instanceUrl).host;
      // The switch is made from a session of this browser's own, as the UI's (2026-12-12, `takeOwnSession`).
      const ownSid = await takeOwnSession(page, target.instanceUrl, operator.accessToken, target.username);
      await page
        .goto(`${target.instanceUrl}${loginAsPath(target.orgId, target.userId)}`, { waitUntil: "commit", timeout: SWITCH_TIMEOUT_MS })
        .catch(() => {});
      const until = Date.now() + COOKIE_TIMEOUT_MS;
      while (Date.now() < until) {
        const sid = (await context.cookies()).find((c) => c.name === "sid" && c.domain.replace(/^\./, "") === apiHost)?.value;
        if (sid && sid !== operator.accessToken && sid !== ownSid) return sid;
        await page.waitForTimeout(POLL_MS / 5).catch(() => {});
      }
      // No new session: the platform said why on the page it served (no Login-As right, a login page, …).
      await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
      throw new LoginAsRefusedError(target.username, await reasonFor(page, COOKIE_TIMEOUT_MS));
    } finally {
      await browser.close().catch(() => {});
    }
  };
}
