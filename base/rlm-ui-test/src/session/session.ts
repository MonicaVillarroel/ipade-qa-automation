// ══════════════════════════════════════════════════════════
// ── The browser session — the API token, as a cookie, in memory ──
// ══════════════════════════════════════════════════════════
//
// ── The whole design in four measured facts ──
//
// 1. **An access token IS the `sid` cookie.** No `frontdoor.jsp`, no OTP, no `web` scope, and no login:
//    set the token the CLI already holds as a cookie and Lightning renders authenticated. Measured on a
//    live org, and measured again in LoginHistory — a UI run adds no row, because nothing logged in.
// 2. **It must be set on BOTH hosts.** `…my.salesforce.com` redirects to `…lightning.force.com`, a
//    different domain, so a cookie scoped to the first is never sent to the second. The first probe of
//    this looked like an auth failure for that reason alone.
// 3. **ONE session serves N concurrent contexts.** Measured in prior art twice: N=20 clean at the auth
//    layer, and N=10 on a real workload where Salesforce's own LoginHistory recorded ONE login event for
//    ten workers. So there is one session per (org, user) per process, and contexts share it.
// 4. **Per-worker logins are the failure, not the fix.** Salesforce caps concurrent *logins* per user, so
//    N logins evict each other — ~12.5 % per worker start in one reading of the prior-art measurement
//    (ARCHITECTURE — Reliability records that the same number was also attributed to the opposite cause,
//    and that the question is settled by measuring, not by either doc). Until it is: never "improve"
//    isolation by giving each worker its own login. Every login is also a row a client's security team
//    reads.
//
// ── Held in memory, never on disk — a reversal, and why ──
//
// Until 2026-09-22 this module WROTE the storageState to `custom/{client}/session/{org}/ui-session.json`
// and handed the driver a path. Three measured facts retired that:
//
//   - the file duplicated a credential the CLI already keeps on disk — the cookie IS the token
//     `sf org display` returns, so the file added a second copy and removed nothing;
//   - it was rewritten on every run, so it never gave the reuse a file exists for. Its one job was the
//     handoff to Playwright, which accepts the same object directly;
//   - its freshness report was a tick that meant nothing: `inspectSession` ran immediately after the write
//     and answered `fresh` every time, and the behavioural check it deferred to had no caller at all.
//
// So `buildStorageState` returns the object, the driver receives it as `BrowserSessionOptions.storageState`,
// and Playwright consumes it. The token passes through one variable on the way; `rlm-infra/log/redact`
// carries a rule for the Salesforce session-id shape, so a stray dump of that variable is redacted, and
// nothing here returns the cookie to a caller.
//
// ── Freshness has no introspection, so the test is BEHAVIOURAL, and it RUNS ──
//
// This platform offers no way to ask whether a token is still alive. The driver therefore lands on
// Lightning before it hands itself out and applies `looksUnauthenticated` to what it finds: the landing URL
// and the presence of a login form. A refusal is `SessionRefusedError`, which `open.ts` answers by
// re-issuing the token through the auth strategy once and trying again.
//
// **Never judge a session by the words on the page.** Measured: a Canvas app can render "Your browsing
// session has ended or is invalid" over a fully authenticated page. The signals that hold are the landing
// URL and the presence of a login form.

import type { BrowserStorageState } from "@rlm/contracts";
import type { OrgCredentials } from "@rlm/infra";
import type { Page } from "playwright";

/**
 * Both hosts a Salesforce session cookie has to cover, derived from the instance URL.
 *
 * Exported for its test: this one line is the difference between a working session and a probe that
 * reports "not authenticated" while the token is perfectly good.
 */
export function sessionHosts(instanceUrl: string): string[] {
  const host = new URL(instanceUrl).hostname;
  // BOTH directions, and the second one is not symmetry for its own sake. An org config may carry
  // either host — `sf org display` returns `…my.salesforce.com`, but a URL copied out of a browser
  // address bar is `…lightning.force.com`, and both are accepted as `instanceUrl`. Mapping only the
  // first direction meant a lightning-shaped config produced a cookie for one host and none for the
  // other, so the session worked until the first navigation that crossed domains — which reads as
  // an authentication failure rather than a config detail.
  if (/\.my\.salesforce\.com$/i.test(host)) {
    return [...new Set([host, host.replace(/\.my\.salesforce\.com$/i, ".lightning.force.com")])];
  }
  if (/\.lightning\.force\.com$/i.test(host)) {
    return [...new Set([host, host.replace(/\.lightning\.force\.com$/i, ".my.salesforce.com")])];
  }
  // Neither shape — a custom domain, or a host this mapping does not know. One host is honest;
  // inventing a second from a pattern that did not match would put a cookie on a domain that may
  // belong to someone else.
  return [host];
}

/**
 * Build the `storageState` for these credentials — in memory, handed to the driver, never written.
 *
 * Pure, so it is testable without a browser or an org — and the assertions worth making are about the
 * COOKIE FLAGS, which are easy to get subtly wrong and fail in a way that looks like bad credentials.
 */
export function buildStorageState(creds: OrgCredentials): BrowserStorageState {
  return {
    cookies: sessionHosts(creds.instanceUrl).map((domain) => ({
      name: "sid",
      value: creds.accessToken,
      domain,
      path: "/",
      // Session cookie: -1 means "expires when the browser closes". A real timestamp would be a guess,
      // and a guess that runs SHORT silently logs the run out halfway through.
      expires: -1,
      httpOnly: true,
      secure: true,
      // `None` because Salesforce navigates across its own hosts during a Lightning load; `Lax` drops
      // the cookie on some of those hops and the symptom is an intermittent bounce to login.
      sameSite: "None" as const,
    })),
    origins: [],
  };
}

/**
 * Is this the page of an org that refused us?
 *
 * Two signals, and deliberately NOT a third one people reach for. Measured on a live org: a Canvas app
 * renders the words *"Your browsing session has ended or is invalid"* over a fully authenticated page, so
 * matching that wording reports a dead session while the session is alive — a false FAIL that would send
 * a reader to re-authenticate a working setup.
 */
export function looksUnauthenticated(landedUrl: string, hasLoginForm: boolean): boolean {
  return hasLoginForm || /\/login\b|login\.salesforce\.com|[?&]ec=302\b/i.test(landedUrl);
}

/** What the platform's scheduled-maintenance page says about a URL. */
/** The platform's maintenance interstitial — a path of the platform, the same on every org. */
const MAINTENANCE_PATH = "/msg/maintenanceandavailable.jsp";

/**
 * One boundary of the window, from the page's query: epoch milliseconds. Anything that is not a date the
 * runtime can hold — absent, not a number, zero, or a finite number beyond the range of `Date` — is treated
 * as "the page states none", so a strange value can never turn a maintenance refusal into a `RangeError`.
 */
function boundary(raw: string | null): Date | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const at = new Date(ms);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

export type MaintenanceState =
  | { state: "none" }
  /** The window has started (or the page states none): the org is unavailable. */
  | { state: "active"; start?: string; end?: string }
  /** The page is an ADVANCE notice — the window is still in the future and the org is usable. */
  | { state: "advance"; start: string; end?: string };

/**
 * Is this URL the platform's scheduled-maintenance interstitial, and is the window open?
 *
 * Measured: during a maintenance window the login chain redirects to
 * `/msg/maintenanceandavailable.jsp?s=<startMs>&e=<endMs>` instead of Lightning, and the run then fails as
 * whatever it was about to do — or, here, as a refused session, which sends a reader to re-authenticate a
 * token that is fine. The same page is also served HOURS AHEAD as a notice while the org works normally, so
 * a window that has not started is reported as `advance`, never as unavailable. The URL path is the
 * platform's, not an org's. Pure, so it is testable without a browser.
 *
 * The page is recognised by its PATH and nothing else: a working page that merely carries that path in its
 * query or fragment (a "return to" parameter), or a path that only starts with it, is not maintenance —
 * calling it so would end a working session and forbid the re-issue that could have saved it. A string that
 * is not a URL at all is not a page the browser can be on, and is `none`.
 */
export function maintenanceWindow(url: string, now: Date = new Date()): MaintenanceState {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { state: "none" };
  }
  if (parsed.pathname.toLowerCase() !== MAINTENANCE_PATH) return { state: "none" };
  const start = boundary(parsed.searchParams.get("s"));
  const end = boundary(parsed.searchParams.get("e"));
  const window = {
    ...(start ? { start: start.toISOString() } : {}),
    ...(end ? { end: end.toISOString() } : {}),
  };
  if (start && now.getTime() < start.getTime()) return { state: "advance", start: start.toISOString(), ...window };
  return { state: "active", ...window };
}

/**
 * The login form's own markup — generic Salesforce, never an org's string: the username field of the
 * standard login page. ONE selector, shared by the driver's open check, its per-navigation check and the
 * concurrency measurement, so three call sites cannot disagree about what "a login form" is.
 */
export const LOGIN_FORM_SELECTOR = 'input[name="username"], input#username';

/** The page the driver sees, narrowed to the two facts the check reads — so a test can hand in a fake. */
export type PageUnderCheck = Pick<Page, "url"> & { locator(selector: string): { count(): Promise<number> } };

/** `looksUnauthenticated` applied to a live page: its URL, and whether the login form is in its DOM. */
export async function pageLooksUnauthenticated(page: PageUnderCheck): Promise<boolean> {
  const hasLoginForm = (await page.locator(LOGIN_FORM_SELECTOR).count()) > 0;
  return looksUnauthenticated(page.url(), hasLoginForm);
}

// The refusal itself is declared in the PORT (`@rlm/contracts`), because `rlm-run` has to recognise it
// to classify a run as INTERRUPTED and may not import this module. Re-exported so everything in this
// module keeps one import path for the session vocabulary.
export { isSessionRefused, SessionRefusedError } from "@rlm/contracts";
