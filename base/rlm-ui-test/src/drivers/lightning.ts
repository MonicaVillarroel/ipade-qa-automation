// ══════════════════════════════════════════════════════════
// ── The Lightning driver — Playwright behind the BrowserDriver port ──
// ══════════════════════════════════════════════════════════
//
// The only file in this repository that knows Playwright exists. `runFlow` drives the browser through
// the port (`rlm-contracts/ports/browser`), so replacing the library means replacing this file and
// nothing else.
//
// ── The constraint that shapes half of this file ──
//
// `page.evaluate(fn)` serialises `fn` with `toString()` and parses it in the BROWSER. References to
// module-scope identifiers inside `fn` resolve to nothing — the page has no access to this module's
// bindings. So the shadow-DOM walker is defined INLINE inside each `evaluate`, and **two copies is the
// price of crossing the Node/browser boundary.** Do not "fix" the duplication by building the function
// from a template string: that is the origin's own recorded conclusion, and it defeats type checking
// on the only code here that runs untyped.
//
// ── Scars honoured, each one paid for already in a prior implementation ──
//
//   never `networkidle`   Lightning's heartbeat means the network never goes idle, so that wait never
//                         returns. **Two prior-art sources DISAGREE here** — one project's Lightning
//                         guidance recommends `networkidle` in as many words, while the other's
//                         production spec records it as a scar. Ranked in favour of the scar: it comes
//                         from code that had to keep working, and the guidance reads as derived from
//                         documentation. Recorded rather than silently chosen, and cheap to settle on
//                         the first real run
//   shadow roots          header actions render inside components with their own shadow roots, so a
//                         plain text query misses them. Measured in the origin project
//   screenshot AFTER      a shot fired the instant navigation resolves captures an empty grey body;
//     render, best-effort a step must never fail because its evidence failed
//
// ── Redaction is not optional here ──
//
// Every string leaving this file goes through `redactText`, and Playwright embeds the current URL in its
// own error text — so an unredacted error is a URL in a shareable report.
//
// **The session no longer travels as a URL at all.** It arrives as a `storageState` OBJECT that Playwright
// consumes at context creation; this module never reads the cookies back, and no session-bearing string is
// built here. That makes the redaction below defence in depth rather than the last line of defence — kept
// because an org's own error text can still quote values, and because `redact` carries a rule for the
// session-id shape should the object ever be dumped.

import type {
  AppearResult,
  BrowserDriver,
  BrowserDriverFactory,
  BrowserSessionOptions,
  ServerCallSummary,
} from "@rlm/contracts";
import { redactText, ServerCallLog } from "@rlm/infra";
import { maintenanceWindow, pageLooksUnauthenticated, SessionRefusedError } from "../session/session";
import { switchIntoUser } from "../session/login-as";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";

// ── Browser types, declared here instead of switching on the DOM lib ──
//
// `lib` is `["ES2022"]` — no DOM — and it stays that way. Adding `"DOM"` for this one file would make
// `document`, `window` and every DOM global visible in EVERY Zone A module, so a Node module touching
// `document` would compile and fail only at run time. Today it cannot compile, and that guard is worth
// more than the convenience.
//
// So: the members this driver actually touches, declared as its own minimal contract, plus a
// MODULE-SCOPED `document`. Both are erased at compile time, which is what lets them live out here
// while the functions that use them stay inline inside `evaluate`.
//
// It also documents the dependency honestly — this is the entire browser surface the driver needs, and
// anything beyond it has to be added deliberately.

interface DomContainer {
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  readonly children: ArrayLike<DomElement>;
}

interface DomElement extends DomContainer {
  readonly shadowRoot: DomContainer | null;
  getAttribute(name: string): string | null;
  readonly textContent: string | null;
  /** `null` when the element is not rendered — the visibility test, and cheaper than a box measure. */
  readonly offsetParent: unknown;
  scrollIntoView(options?: { block?: string }): void;
  click(): void;
}

declare const document: DomContainer & {
  readonly body: { readonly innerText: string } | null;
  /** Font Loading API — optional, because a browser without it must not cost us the screenshot. */
  readonly fonts?: { readonly ready: Promise<unknown> };
};

/**
 * How long to let the page settle before a screenshot.
 *
 * The origin measured ~500 ms as enough for Lightning to paint. It is deliberately a constant and not
 * a parameter: a caller tuning it per step would be tuning the EVIDENCE, and a step that needs a
 * different settle time actually needs to wait for an element instead.
 */
const SCREENSHOT_SETTLE_MS = 500;

/**
 * Settle after a navigation, once the framework's loading overlay is gone.
 *
 * **Deliberately generous, and the standing rule is why: leave the timings long enough that everything
 * finishes loading — tightening them later is always possible.** A record-page container appears BEFORE its child
 * components mount, and this project has now spent four runs on controls that were simply not there yet —
 * each time producing an error that blamed the wrong control.
 *
 * Speeding this up later is a MEASURED optimisation: lower it, run the flow repeatedly, and keep the lowest
 * value that never flakes. Lowering it by guess is how the four runs were spent.
 */
const RENDER_SETTLE_MS = 2_500;

/**
 * How long to allow the SLDS spinner to clear.
 *
 * Not a step's patience — a step states its own (`waitForButton`). This is only the ceiling on how long
 * this driver will stare at a loading overlay before handing control back so the step can fail with a
 * useful name.
 */
const SPINNER_TIMEOUT_MS = 15_000;

/** How often to re-check while waiting for a control to appear. */
const POLL_INTERVAL_MS = 500;

/**
 * How long to wait for a named card and its button to exist on a record page.
 *
 * Related lists render AFTER the record page that holds them, so this is not politeness: a single check
 * passed repeatedly and then failed on a freshly created record, reporting a missing button that was moments
 * away. Same basis as the modal waits — comfortably over the ~9 s observed here, well under the two-minute
 * deadline a test is allowed before giving up.
 */
const SECTION_READY_MS = 25_000;

/**
 * Per-character delay when typing has to replace `fill()`.
 *
 * ONE value for every field, deliberately. The origin's conclusion after tuning several: a reactive
 * component responds to keyboard events regardless of pace, so what matters is the settle AFTER typing,
 * not the pace during it — and a single number removes the *"why is this field 50 and that one 100?"*
 * question from every future debugging session.
 */
const TYPING_DELAY_MS = 50;

/**
 * Settle after typing and blurring a field, before anything reads or submits it.
 *
 * The origin's conclusion after tuning the pace of typing: the pace does not matter, **the settle after it
 * does**. This is that settle, and it is what stands between a committed value and a form that validates
 * while the last keystroke is still in flight. Raised on the owner's instruction to let everything load —
 * reliability first, and speed later as a measurement.
 */
const FIELD_COMMIT_MS = 800;

/** Escape a literal for use inside a `RegExp`. */
function escapeForRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match a Salesforce field label exactly, tolerating the required-marker asterisk.
 *
 * ONE definition, used by every control type. Measured: a required field's accessible name is
 * `* Account Name`, so `{exact: true}` finds nothing — while a bare substring match would also match any
 * LONGER label containing this one, and `.first()` would then act on the wrong control. Anchored with the
 * asterisk and its whitespace optional is exact in effect.
 *
 * It lives here rather than inline in each method because three copies of a regex is three chances for one
 * of them to drift — and the one that drifts silently operates on a different field.
 */
function labelPattern(label: string): RegExp {
  return new RegExp(`^\\s*\\*?\\s*${escapeForRegExp(label)}\\s*$`);
}

/**
 * How long to keep retrying a lookup search.
 *
 * Salesforce's lookup goes through a SEARCH INDEX that updates asynchronously, so a record created seconds
 * ago is often not findable yet. This is the window in which that is treated as "not yet" rather than "not
 * there" — well inside the two-minute deadline the build author set for a test giving up.
 */
const LOOKUP_INDEX_MS = 45_000;

/** Pause between lookup retries. The index is not going to change in 200 ms. */
const LOOKUP_RETRY_MS = 3_000;

/**
 * How long a file chooser may take to open after the click that opens it.
 *
 * It was 10 s, and 10 s was measured too short: the upload control sits inside a dialog, so reaching it goes
 * through the role fallback, and the whole click outlasted the window. See `uploadFile` — the cost of that
 * was a killed process, not a failed check.
 */
const FILE_CHOOSER_MS = 45_000;

/**
 * Is this dropdown row an actual RECORD, or one of the platform's action rows?
 *
 * Measured on a live modal: a search with no indexed match still returns two rows —
 * `Search\nShow more results for "<query>"` and `Add\nNew Account`. Both are actions, and the first one
 * **contains the query**, so any "contains" match clicks it. Its click navigates away, and the failure then
 * appears two fields later as a timeout on an unrelated control.
 *
 * A record row is recognised by a LINE equal to the query — Lightning renders the record's name on its own
 * line, sometimes above a secondary line — and the known action rows are excluded by name as well. Anything
 * unrecognised is NOT clicked: in a client-facing org, guessing at an unknown row is not worth saving a
 * retry.
 */
function isRecordRow(text: string, query: string): boolean {
  if (/^(search|add)\b/i.test(text)) return false;
  if (/show more results|^new\s/i.test(text)) return false;
  return text.split("\n").some((line) => line.trim() === query);
}

/**
 * After a navigation: refuse a page the run cannot use, naming WHY — a login page (the session was refused)
 * or the platform's maintenance page (the org is unavailable). An ADVANCE maintenance notice is not a
 * refusal: the org works, so the intended page is requested once more, and only a second interstitial
 * counts. Shared by the open check and every `goto`, so the two cannot disagree.
 *
 * The second request is a navigation like the first and is treated like it: a failure of it is REPORTED
 * (redacted), never swallowed — a page whose address already changed and whose load then failed is neither
 * maintenance nor a login form, and would otherwise pass every check below as a usable page — and the page
 * is given the same `settle` the first navigation gets. Exported for its tests, which hand in a fake page
 * and, in place of the real wait, a stand-in that records it was asked.
 */
export async function refuseUnusableLanding(
  page: Page,
  intended: string,
  settlePage: (page: Page) => Promise<void> = settle,
): Promise<void> {
  let m = maintenanceWindow(page.url());
  if (m.state === "advance") {
    try {
      await page.goto(intended, { waitUntil: "domcontentloaded" });
    } catch (e) {
      throw new Error(`navigation after a maintenance notice: ${redactText((e as Error).message)}`);
    }
    await settlePage(page);
    m = maintenanceWindow(page.url());
    if (m.state === "advance") m = { state: "active", start: m.start, ...(m.end ? { end: m.end } : {}) };
  }
  if (m.state === "active") {
    throw new SessionRefusedError(redactText(page.url().split("?")[0]!), {
      ...(m.start ? { start: m.start } : {}),
      ...(m.end ? { end: m.end } : {}),
    });
  }
  if (await pageLooksUnauthenticated(page)) throw new SessionRefusedError(redactText(page.url()));
}

// ══════════════════════════════════════════════════════════
// ── While a modal is open: where a control is looked for ──
// ══════════════════════════════════════════════════════════
//
// Functions of the page, not methods of the driver, so they can be driven by a stand-in page in a test: the
// decisions here — which dialog, which button, and when NOT to click — are made before any real click.

/** The page, narrowed to what the dialog lookup reads. */
export type DialogHost = Pick<Page, "getByRole">;

/**
 * The visible dialogs, top (last-rendered) one first — where a control is looked for while a modal is open.
 *
 * ── Measured: a modal over a list view, and the label matched the list ──
 *
 * Creating from an object's list view opens the New form as a modal OVER that list, and the list has a
 * column named like the form's first field (`Opportunity Name`). `getByLabel(...).first()` took the column
 * behind the modal; the click was intercepted by the overlay, and the step reported "no field labelled
 * Opportunity Name" with the field focused on screen. While a modal is open a person can reach nothing
 * else, so neither can this driver. The LAST visible dialog is the top one; every visible one is searched,
 * because a catalog browser renders an outer dialog with the controls and an inner one with only its title.
 */
export async function visibleDialogs(page: DialogHost): Promise<Locator[]> {
  // No `.catch` here, on purpose. A count or a visibility that could not be READ is not "no dialog": answering
  // "none" would send the caller to search the page behind a modal that may well be open. The failure is the
  // caller's to answer — `clickInOpenModal` refuses, a field lookup fails with the read's own error.
  const dialogs = page.getByRole("dialog");
  const n = await dialogs.count();
  const out: Locator[] = [];
  for (let i = n - 1; i >= 0; i--) {
    if (await dialogs.nth(i).isVisible()) out.push(dialogs.nth(i));
  }
  return out;
}

/**
 * `find` inside the open modal — every visible dialog, top one first — and on the page when no dialog holds
 * a match. Measured: a catalog browser renders an OUTER dialog holding every control and an INNER one holding
 * only its title, and the inner one is last; looking in the last dialog alone found nothing.
 */
export async function locateInForm(page: DialogHost & Page, find: (root: Page | Locator) => Locator): Promise<Locator> {
  for (const dialog of await visibleDialogs(page)) {
    const inModal = find(dialog);
    if ((await inModal.count()) > 0) return inModal;
  }
  return find(page);
}

/**
 * What an open modal answers about a button by name:
 *   `clicked`  it holds exactly one visible, enabled button by that name, and it was clicked
 *   `absent`   no visible dialog holds a button by that name — the page-wide rules may look further
 *   `refused`  a dialog holds it, and it cannot be pressed: two or more answer to the name, the one that
 *              does is disabled, or the click itself failed — OR the modal could not be read at all (a count,
 *              a visibility or a disabled state that threw). NOTHING is to be clicked then, anywhere.
 */
export type ModalClick = "clicked" | "absent" | "refused";

/**
 * While a modal is open, a button by this exact name INSIDE it.
 *
 * Measured: a catalog browser's footer `Close` was "clicked" by the page-wide search, which found another
 * control by that name elsewhere and reported success; the browser stayed open. A person facing a modal can
 * press only what is in it, so the modal is asked first.
 *
 * "Not there" and "there, but not pressable" are different answers, and the second must not fall through to
 * the page-wide search: that search clicks its first match, which can be one of the two ambiguous buttons, or
 * a control of the same name BEHIND the modal — a click a person could not have made, reported as success.
 * The top-most dialog that holds any visible match decides.
 */
export async function clickInOpenModal(page: DialogHost, name: string, settleMs = RENDER_SETTLE_MS): Promise<ModalClick> {
  // One `try` around every read and the click. A read that FAILS — how many dialogs, is this one visible, how
  // many buttons, is it visible, is it disabled — proves neither that the button is absent nor that it may be
  // pressed, so it is `refused`, exactly like a click that fails: the search does not widen to the page.
  try {
    for (const dialog of await visibleDialogs(page)) {
      const all = dialog.getByRole("button", { name, exact: true });
      const visible: Locator[] = [];
      const n = await all.count();
      for (let i = 0; i < n; i++) {
        if (await all.nth(i).isVisible()) visible.push(all.nth(i));
      }
      if (visible.length === 0) continue;
      if (visible.length > 1) return "refused";
      if (await visible[0]!.isDisabled()) return "refused";
      await visible[0]!.click({ timeout: 10_000 });
      await sleep(settleMs);
      return "clicked";
    }
    return "absent";
  } catch {
    return "refused";
  }
}

/**
 * One click by name: the open modal first, and the page-wide rules — in the order given — only when the modal
 * holds no such button. A modal that REFUSES ends the search with `false` and no rule after it runs.
 */
export async function clickDispatch(
  inModal: () => Promise<ModalClick>,
  pageWide: ReadonlyArray<() => Promise<boolean>>,
): Promise<boolean> {
  const modal = await inModal();
  if (modal === "clicked") return true;
  if (modal === "refused") return false;
  for (const rule of pageWide) {
    if (await rule()) return true;
  }
  return false;
}

const DEFAULT_VIEWPORT = { width: 1600, height: 1000 };

/**
 * Wait for `ms`. The timer is deliberately NOT `unref`'d, and that reversal is the whole point.
 *
 * ── The bug it caused, measured in CI ──
 *
 * This used to call `t.unref()`, with the stated aim that "an aborted wait cannot keep the process
 * alive". `unref` does something stronger than that: it tells the event loop not to stay alive FOR this
 * timer at all. Every caller here `await`s the sleep — so when the timer is the only handle left, the
 * loop drains, the timer never fires, and the awaited promise never settles.
 *
 * Node's test runner says exactly that: `Promise resolution is still pending but the event loop has
 * already resolved`. Three `pollUntil` cases were CANCELLED on Node 22 — `fail 0, cancelled 3`, so no
 * assertion was wrong — while passing on Node 24, where the runner happens to hold the loop with
 * something else. The first honest CI run of this repository is what surfaced it.
 *
 * The production path was masked for the same accidental reason: a UI run holds an open browser, and the
 * browser keeps the loop alive, so the sleep resolves. That is luck, not design — any caller of
 * `pollUntil` reached with no other active handle would hang forever.
 *
 * The original goal is still right, and `clearTimeout` is how it is actually achieved: an abandoned wait
 * costs at most `ms` before its timer fires and resolves a promise nobody is holding. That delays exit by
 * a poll interval, which is a bounded cost. A wait that never returns is not.
 */
/**
 * Wait for Lightning to finish rendering on `page` — the module-level form, so the session check in
 * `LightningDriver.open` and the driver's own `settle()` are ONE implementation. The method's doc says why
 * the spinner is the marker and why a spinner that never clears is not reported from here.
 */
async function settle(page: Page): Promise<void> {
  await page
    .locator(".slds-spinner_container")
    .first()
    .waitFor({ state: "hidden", timeout: SPINNER_TIMEOUT_MS })
    .catch(() => {
      // A spinner that never clears is not this function's failure to report: the step that follows
      // will fail on its own missing control, and it can say which control. Swallowing keeps the
      // diagnosis where the reader can act on it.
    });
  await sleep(RENDER_SETTLE_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// ── The three decisions worth testing without a browser ──
//
// Exported from this FILE but not from the package index: they are the driver's own reasoning, and a
// consumer has no business calling them. Their tests are the reason they are functions at all — each
// one encodes a rule that would otherwise live inside a method no offline test can reach.

/**
 * Origin of the org's host, or a refusal that does not echo the input.
 *
 * ── The non-echo is now defence in depth, and it is worth saying so ──
 *
 * It began as a load-bearing rule: the driver used to take an authenticated ENTRY URL, so a malformed one
 * still held a live session id and a "could not parse X" message would have put a credential in the log
 * that reported the failure. Since the session became a cookie FILE, the value passing through here is an
 * instance URL — public information. The silence stays because the cost is nothing and a future shape
 * change could make it load-bearing again, but it should not be read as protecting a secret today.
 */
export function originOf(instanceUrl: string): { origin: string } | { refused: string } {
  try {
    return { origin: new URL(instanceUrl).origin };
  } catch {
    return { refused: "browser session: the instance URL could not be parsed" };
  }
}

/**
 * A screenshot label reduced to a safe file name.
 *
 * A step names its own evidence, and a step name can contain anything — a slash, `..`, a colon. Left
 * alone, `../../x` would write OUTSIDE the run's artifacts directory, which is a path traversal driven
 * by a test's own label. Everything outside a small allow-list collapses to `-`, and the result is
 * capped so a long step name cannot hit the filesystem's own limit.
 */
export function sanitiseScreenshotLabel(label: string): string {
  const safe = label.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 60);
  // Everything stripped (a label of only dots or slashes) would name a file `.png` — hidden, and
  // colliding with the next such label. A stable fallback is better than a surprising name.
  return safe.length > 0 ? safe : "screenshot";
}

/**
 * Poll a probe until it answers true, or the deadline passes — and report which happened.
 *
 * Extracted so the WAITING RULE can be tested without a browser: that it returns a value in both
 * directions, that it probes at least once even when the deadline is already spent, and that it never
 * sleeps past the deadline. All three are the kind of off-by-one that only shows up as a UI test that
 * hangs or one that gives up instantly.
 */
export async function pollUntil(
  probe: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number = POLL_INTERVAL_MS,
): Promise<AppearResult> {
  const startedAt = Date.now();
  for (;;) {
    // Probed BEFORE the deadline check, so a zero timeout still asks once. A wait that never looks is
    // indistinguishable from a control that is absent, and it would report the wrong reason.
    if (await probe()) return { appeared: true, waitedMs: Date.now() - startedAt };

    const waitedMs = Date.now() - startedAt;
    if (waitedMs >= timeoutMs) return { appeared: false, waitedMs, timedOutAfterMs: timeoutMs };
    await sleep(Math.min(intervalMs, timeoutMs - waitedMs));
  }
}

class LightningDriver implements BrowserDriver {
  /**
   * Private constructor, for the same reason `WriteSession` has one: the only way to obtain a driver is
   * through the factory that authenticated it, so "I forgot to open the session" cannot compile.
   */
  private constructor(
    private readonly browser: Browser,
    private readonly context: BrowserContext,
    private readonly page: Page,
    /** Origin of the org's Lightning host, derived from the entry URL and never handed out. */
    private readonly origin: string,
    private readonly artifactsDir: string,
    /** The page's server calls — names and statuses only (rlm-infra/trace). Written on close. */
    private readonly serverCalls: ServerCallLog,
  ) {}

  static async open(options: BrowserSessionOptions): Promise<LightningDriver> {
    // The origin is resolved BEFORE a browser is launched: an unusable instance URL should cost nothing
    // and leave no process behind.
    const parsed = originOf(options.instanceUrl);
    if ("refused" in parsed) throw new Error(parsed.refused);
    const origin = parsed.origin;

    const browser = await chromium.launch({
      headless: options.headed !== true,
      // Pace, for a human watching. Never derived from and never read by anything that asserts.
      ...(options.slowMoMs && options.slowMoMs > 0 ? { slowMo: options.slowMoMs } : {}),
    });
    const viewport = options.viewport ?? DEFAULT_VIEWPORT;
    const context = await browser.newContext({
      viewport,
      // The session arrives as an OBJECT built by `rlm-ui-test/session` and is handed straight to
      // Playwright. Nothing here reads the cookies back, and the object is never logged — the port says so.
      storageState: options.storageState,
      // ── `size` is NOT optional, and leaving it out is a measured defect ──
      //
      // Playwright's video shorthand downscales to 800×600, so the recording ends up at aspect 1.33
      // against a 1.6 viewport: the frames look pixelated AND the panes appear stretched or cropped
      // depending on the step. Recorded in prior art after it shipped that way. Pinning `size` to the
      // viewport keeps playback 1:1 with what the run actually saw — which is the entire value of
      // attaching a video to a client-facing report.
      ...(options.video ? { recordVideo: { dir: options.artifactsDir, size: viewport } } : {}),
    });
    // ── Every server call the page makes, by NAME — on the context, so every page and popup is covered ──
    //
    // When a step fails on what the screen shows, the server call that failed behind it is usually the
    // finding. Names, statuses and timings only: no body, no query string (see rlm-infra/trace/network.ts).
    const serverCalls = new ServerCallLog();
    context.on("request", (r) => serverCalls.started(r, r.url(), r.method(), r.postData()));
    context.on("requestfinished", (r) => {
      void r
        .response()
        .then((res) => serverCalls.finished(r, res?.status()))
        .catch(() => serverCalls.finished(r, undefined));
    });
    context.on("requestfailed", (r) => serverCalls.failedTransport(r, r.failure()?.errorText ?? "failed"));
    const page = await context.newPage();

    // ── Prove the session before handing the driver out ──
    //
    // This used to navigate nowhere, on the measured grounds that Home carries a Canvas app modal reading
    // "your browsing session has ended or is invalid" over a fully authenticated page. That modal decides
    // nothing here: the check reads the LANDING URL and looks for a LOGIN FORM (`looksUnauthenticated`),
    // never the words on the page — and the first step's own `goto` leaves this page anyway, so nothing
    // rendered here can intercept a click. What the navigation buys is the one fact a cookie cannot prove
    // about itself: that the org still honours it. Found here it costs a second and one re-issue
    // (`session/open.ts`); found a minute into a run it costs the run and reads as a step failure.
    //
    // "Verified by whoever warmed it" was the previous rule, and nobody did: the check existed as a
    // function with no caller, and the line the run printed said `fresh` unconditionally.
    try {
      await page.goto(`${origin}/lightning`, { waitUntil: "domcontentloaded" });
      await settle(page);
    } catch (e) {
      await browser.close();
      throw new Error(`session check: ${redactText((e as Error).message)}`);
    }
    try {
      await refuseUnusableLanding(page, `${origin}/lightning`);
    } catch (e) {
      await browser.close();
      throw e;
    }
    return new LightningDriver(browser, context, page, origin, options.artifactsDir, serverCalls);
  }

  /** Login As, in THIS browser — the one switch both halves share (`session/login-as.ts`). */
  async switchUser(to: { instanceUrl: string; path: string; userId: string; username: string }): Promise<void> {
    await switchIntoUser(this.page, to);
  }

  async goto(path: string): Promise<void> {
    const url = `${this.origin}${path.startsWith("/") ? path : `/${path}`}`;
    try {
      await this.page.goto(url, { waitUntil: "domcontentloaded" });
    } catch (e) {
      throw new Error(`goto ${path}: ${redactText((e as Error).message)}`);
    }
    await this.settle();
    // The session was proven at open; the org can still end it a minute later. Checked after every
    // navigation because a landing on the login page is the ONE failure that is not about the step: left
    // to the step, it surfaces as `no "Save" button` and paints a product FAIL over an infrastructure
    // event. `SessionRefusedError` is what lets the runner classify it as INTERRUPTED instead.
    await refuseUnusableLanding(this.page, url);
  }

  /**
   * Wait for Lightning to finish rendering — the step this driver was missing.
   *
   * `domcontentloaded` fires while Lightning is still mounting components, so on its own it hands back
   * a page whose controls do not exist yet. Two consequences, and both were already recorded as
   * symptoms elsewhere without this cause attached: a screenshot comes out an empty grey body, and a
   * click lands on a DOM that has not rendered the button yet — which then reads as a missing control.
   *
   * The markers are **generic Lightning**, not org facts, so they are legal in Zone A: the SLDS spinner
   * container is the framework's own loading overlay. Waiting for `hidden` also passes when the spinner
   * was never there, which is why it is tolerant rather than required — a page with no spinner is ready,
   * not broken.
   *
   * Deliberately NOT waiting for a record-page marker: that only exists on record pages, and this same
   * method has to serve a modal, a list view and an OmniScript. A page-SPECIFIC readiness check is the
   * step's business, which is what `waitForButton` is for.
   */
  private settle(): Promise<void> {
    return settle(this.page);
  }

  /**
   * Click the first visible button or link whose ACCESSIBLE NAME equals `name`, walking shadow roots.
   *
   * ── One deliberate improvement over the origin, and why ──
   *
   * The origin compared `textContent` only. That cannot match an ICON control — an upload or `+` button
   * renders no text and carries its name in `aria-label` or `title` — and the locations step needs
   * exactly such a control. So the accessible name here is `aria-label` → `title` → `textContent`, in
   * that order of authority, which is the order a screen reader uses. Recorded in HARVEST against
   * entry #80 rather than left as a silent divergence. **Independently corroborated:** another
   * project's Lightning notes locate icon controls by `title` for the same reason.
   *
   * ── The walker is NOT a superset, and believing that it was is the error to avoid ──
   *
   * Corrected against the prior art rather than reasoned about: **`querySelectorAll` cannot pierce a
   * CLOSED shadow root, and Playwright's own locators can.** The origin proved it in the other
   * direction too — it reads one cart marker through `getByText` for exactly that reason, with the note
   * that its LWC's shadow root is closed. So the two techniques cover different ground:
   *
   *   this walker           reaches OPEN roots, needs no accessibility tree, answers with no timeout —
   *                         which is what appear-polling requires
   *   Playwright locators   reach CLOSED roots as well, and auto-wait
   *
   * The walker stays because polling is its job and a timeout-free boolean is the shape that serves it.
   * But a control this method cannot find is not proof the control is absent: it may be behind a closed
   * root. The first step that hits that case should read it through a locator instead — and record which
   * one it needed, because that is a fact about the org's components, not a preference.
   */
  async clickButton(name: string): Promise<boolean> {
    // ── A TAB is tried FIRST, by CONTAINED text ──
    //
    // This project's own `ui-path.md` recorded the recipe on 2026-07-29 — `a:has-text("MRR & Margin")` — and
    // it went unread through five probes of the same page. A tab in Lightning is an ANCHOR whose text
    // CONTAINS the caption, so an equality match misses it.
    //
    // Order is the whole fix. The walker and the exact role match were finding SOMETHING else named
    // "Details" and returning success, so the tab never opened and every control behind it was reported
    // missing — four consecutive failures naming the wrong thing. Asking the tablist first removes the
    // ambiguity, and it is safe: a caption that names a tab does not also name a button on the same page.
    // ── …but an OPEN MODAL is asked before anything else, and its answer can end the search ──
    //
    // See `clickInOpenModal`: a button by this name inside the modal is the one a person could press. When the
    // modal holds it but it cannot be pressed (two answer to the name, or it is disabled), nothing is clicked —
    // not there, and not behind the modal either. Only a modal that holds no such button lets the page-wide
    // rules below run.
    return clickDispatch(
      () => clickInOpenModal(this.page, name),
      [() => this.clickTab(name), () => this.clickByWalker(name), () => this.clickByRoleFallback(name)],
    );
  }

  /** The last of the page-wide rules — kept as its own method so the dispatch above lists all three. */
  private async clickByRoleFallback(name: string): Promise<boolean> {
    // ── The fallback is MEASURED necessary, not defensive ──
    //
    // The record-type chooser's `Next` and `Cancel` are invisible to the walker and visible to Playwright:
    // measured side by side on a live page, `getByRole("button")` returned `Cancel and close · Cancel ·
    // Next` while the walker returned only `Cancel and close`. That dialog renders inside a CLOSED shadow
    // root, which `querySelectorAll` cannot pierce and Playwright's engines can.
    //
    // So the two are complementary, exactly as HARVEST #95 concluded — and this is the step that proved it.
    // The walker stays FIRST because it answers with no timeout, which is what the appear-poll needs; the
    // locator is asked only when the walker comes back empty, so the fast path stays fast.
    return this.clickByRole(name);
  }

  /**
   * Click a tab whose text CONTAINS this caption, if the page has one.
   *
   * `getByRole("tab", { name })` without `exact` is a contains match, which is what this org's tabs need.
   * Requires exactly ONE match — two tabs answering to one caption is ambiguity, and clicking an arbitrary
   * one is how a run ends up reading a different section than it reports.
   */
  private async clickTab(name: string): Promise<boolean> {
    const tabs = this.page.getByRole("tab", { name });
    if ((await tabs.count().catch(() => 0)) !== 1) return false;
    try {
      await tabs.first().click({ timeout: 10_000 });
      await sleep(RENDER_SETTLE_MS);
      return true;
    } catch {
      return false;
    }
  }

  /** The shadow-walking click — open roots, no timeout. */
  private async clickByWalker(name: string): Promise<boolean> {
    // Every sibling helper in this file (`clickTab`, `clickByRole`, `selectOption`) catches its own
    // failure and answers `false` — a page that has navigated, closed, or is mid-crash must read as
    // "did not find it" here too, not as an uncaught rejection that takes the whole run down with a
    // raw Playwright message ("Target page, context or browser has been closed") in place of whatever
    // the step itself would have reported.
    try {
      return await this.page.evaluate((target: string) => {
        // ── No NAMED functions in here, and that is a hard constraint, not a style ──
        //
        // Measured against the real org: esbuild (via tsx) applies `keepNames`, which wraps every named
        // function — including `const walk = () => …` — in a `__name(fn, "walk")` helper. The body is then
        // serialised with `toString()` and evaluated in the BROWSER, where `__name` does not exist, so the
        // whole call dies with `ReferenceError: __name is not defined`. It is invisible to a unit test
        // because it only appears once a real page evaluates the string.
        //
        // So the walk is an explicit STACK rather than a recursive helper. It also removes any recursion
        // depth concern on a deep Lightning tree, and the types still come from module scope because types
        // are erased.
        const stack: DomContainer[] = [document];
        const found: DomElement[] = [];
        while (stack.length > 0) {
          const node = stack.pop() as DomContainer;
          found.push(...Array.from(node.querySelectorAll("button, a")));
          // Pushed in REVERSE so `pop()` yields them in DOCUMENT order. A LIFO stack fed forwards walks the
          // tree backwards, which makes "the first match" arbitrary — and with two controls sharing a caption
          // that means clicking an unpredictable one. Measured consequence elsewhere: a Quote created from the
          // wrong button, saved without its parent link.
          const kids = Array.from(node.children);
          for (let i = kids.length - 1; i >= 0; i--) {
            stack.push(kids[i]!);
            if (kids[i]!.shadowRoot) stack.push(kids[i]!.shadowRoot as DomContainer);
          }
        }
        for (const el of found) {
          // aria-label → title → text: the order a screen reader resolves a name in, and the reason an
          // ICON control is reachable at all.
          const label = (
            el.getAttribute("aria-label") ??
            el.getAttribute("title") ??
            el.textContent ??
            ""
          ).trim();
          if (label !== target || el.offsetParent === null) continue;
          el.scrollIntoView({ block: "center" });
          el.click();
          return true;
        }
        return false;
      }, name);
    } catch {
      return false;
    }
  }

  /**
   * Is that control rendered and visible — without clicking.
   *
   * This is an ASSERTION, not a helper. A server-side job that finishes silently announces itself by a
   * control APPEARING: measured on a real org, the fulfilment button is absent while its precondition
   * is unmet and present once it is met, with no event in between.
   */
  /**
   * The locator-based click — reaches CLOSED shadow roots, which the walker cannot.
   *
   * `button`, `link` AND `tab`: Lightning renders header actions as anchors, dialog actions as buttons, and a
   * record page's sections as tabs — measured, a tab is `role="tab"` and reachable by neither of the first
   * two. A step naming a caption should not have to know which of the three it is.
   */
  private async clickByRole(name: string): Promise<boolean> {
    for (const target of await this.roleCandidates(name)) {
      try {
        await target.click({ timeout: 10_000 });
        return true;
      } catch {
        // ── Present but not "visible": a HOVER-REVEALED control ──
        //
        // Measured on an inline-edit pencil (`Edit Price Book`): it is in the DOM, named by its inner text,
        // and hidden until the field is hovered. Playwright's click waits for visibility and times out, so a
        // control that a person can reach was reported missing three runs in a row.
        //
        // `force` skips the actionability wait and dispatches the click. It is the LAST resort, tried only
        // after the ordinary click failed, because skipping actionability is exactly how a test clicks
        // something a user could not — and a click that lands on a disabled or covered control is worse than
        // one that fails. Scrolled into view first so the dispatch has a real target.
        //
        // ── DISABLED is checked first, and this guard was paid for twice ──
        //
        // The one actionability condition that must never be skipped is *enabled*. Forcing a click onto a
        // disabled button dispatches nothing and returns SUCCESS, so the caller believes it acted: measured on
        // `Save Quote` while a product was still uploading (zero lines written, every step reporting fine) and
        // again on the locations dialog's `Add`. A control that is disabled is not hidden-but-reachable — it is
        // the platform refusing, which is information, and a step that waits for the enabling condition is the
        // correct fix rather than a harder click.
        //
        // `isDisabled()` covers `disabled` and `aria-disabled`, which is what Lightning uses for both.
        try {
          if (await target.isDisabled({ timeout: 2_000 }).catch(() => false)) continue;
          await target.scrollIntoViewIfNeeded({ timeout: 5_000 });
          await target.click({ timeout: 5_000, force: true });
          return true;
        } catch {
          // Genuinely unreachable. Try the next candidate, then leave it to the caller's retry.
        }
      }
    }
    return false;
  }

  /**
   * Every control that answers to this caption, exact matches first.
   *
   * ── Why a partial match is tried at all, and why only when UNIQUE ──
   *
   * Measured: `Edit Price Book` on a record page is not found by `{exact: true}` — an inline-edit pencil's
   * accessible name carries more than the caption a person reads, the same way a required field's label
   * carries an asterisk. A probe found it with a regex; the driver, demanding exactness, reported the control
   * missing and the step blamed the org.
   *
   * A bare partial match is the wrong fix — it would also match a longer caption containing this one, and
   * acting on the wrong control is worse than failing. So the partial pass is used ONLY when it identifies
   * exactly one element. Two candidates is ambiguity, and ambiguity is refused.
   */
  private async roleCandidates(name: string) {
    const out = [];
    for (const role of ["button", "link", "tab"] as const) {
      const exact = this.page.getByRole(role, { name, exact: true });
      if ((await exact.count().catch(() => 0)) > 0) out.push(exact.first());
    }
    if (out.length > 0) return out;
    for (const role of ["button", "link", "tab"] as const) {
      const loose = this.page.getByRole(role, { name });
      if ((await loose.count().catch(() => 0)) === 1) out.push(loose.first());
    }
    return out;
  }

  /** Is it visible to either technique? Same two-step reason as `clickButton`. */
  private async visibleByRole(name: string): Promise<boolean> {
    for (const target of await this.roleCandidates(name)) {
      if (await target.isVisible().catch(() => false)) return true;
    }
    return false;
  }

  async isButtonVisible(name: string): Promise<boolean> {
    if (await this.visibleByWalker(name)) return true;
    return this.visibleByRole(name);
  }

  /** The shadow-walking visibility test — open roots, no timeout. */
  private async visibleByWalker(name: string): Promise<boolean> {
    return this.page.evaluate((target: string) => {
      // Second copy of the stack walk, and no named function — see `clickButton` for why both halves of
      // that sentence are load-bearing (`__name` is not defined in the page).
      const stack: DomContainer[] = [document];
      while (stack.length > 0) {
        const node = stack.pop() as DomContainer;
        for (const el of Array.from(node.querySelectorAll("button, a"))) {
          const label = (
            el.getAttribute("aria-label") ??
            el.getAttribute("title") ??
            el.textContent ??
            ""
          ).trim();
          if (label === target && el.offsetParent !== null) return true;
        }
        const kids = Array.from(node.children);
        for (let i = kids.length - 1; i >= 0; i--) {
          stack.push(kids[i]!);
          if (kids[i]!.shadowRoot) stack.push(kids[i]!.shadowRoot as DomContainer);
        }
      }
      return false;
    }, name);
  }

  /**
   * Poll until it appears, then report how long it took — or report that it never did.
   *
   * Returns a VALUE in both cases. A thrown timeout would discard the reason, and on this org the
   * reason is on the page: an unmet precondition renders a banner explaining itself, which the caller
   * reads with `visibleText()` and puts in the report. That is only possible if the wait returned.
   */
  async waitForButton(name: string, timeoutMs: number): Promise<AppearResult> {
    return pollUntil(() => this.isButtonVisible(name), timeoutMs);
  }

  /**
   * Type into the field with that visible label.
   *
   * **Through Playwright's own locator, not `evaluate`** — and the reason is not style. Setting
   * `input.value` in the page assigns the property without firing the events a component listens to,
   * so the field LOOKS filled, the framework never learns, and the value is absent on submit. That is
   * a false-PASS generator of the worst kind: the screenshot shows the value.
   *
   * `getByLabel` pierces shadow roots — including closed ones — so it reaches an OmniScript input.
   *
   * ── `fill()` is not always enough, and the fallback is measured, not defensive ──
   *
   * Prior art records `.fill()` being **silently ignored** by a reactive component's search input: the
   * value lands on the element, the framework never reacts, and the field reads as filled. So a `fill`
   * that leaves the value absent falls back to typing it character by character, which produces the
   * keyboard events such a component listens for. The delay is uniform on purpose — the origin settled
   * on one value everywhere specifically to avoid *"why does this field use 50ms but that one 100ms?"*
   * when debugging later.
   *
   * Still **unproven against a real form on this org.** The first step that needs it must check that the
   * value survives a SUBMIT, not merely that it appeared — appearing is exactly what the silent-ignore
   * failure also does.
   */
  async fillField(label: string, value: string): Promise<boolean> {
    // ── The label of a REQUIRED field carries the asterisk, so an exact match finds nothing ──
    //
    // Measured on a live New Account modal: `getByLabel("Account Name", {exact: true})` → **0 matches**,
    // while a substring match → 1, and filling it then works perfectly. Salesforce renders the required
    // marker inside the label element, so the accessible name is `* Account Name`.
    //
    // A plain substring match would fix it and introduce a worse bug: it also matches a longer label that
    // merely CONTAINS this one, and `.first()` would then silently fill the wrong field — a value in the
    // wrong column is far harder to notice than a step that failed. `labelPattern` is that anchored match,
    // and it is shared by every control type here so the three cannot drift apart.
    const field = await this.inForm((root) => root.getByLabel(labelPattern(label)).first());
    try {
      // ── TYPED, not filled — and a read-back cannot substitute for this ──
      //
      // Prior art records `.fill()` being silently ignored by a reactive input, and this project reproduced
      // it exactly: the New Account modal showed the value in the box and Salesforce still refused the save
      // with *"Required fields are missing: [Name]"*. The DOM value was set; the framework never learned.
      //
      // An earlier version here filled and then read `inputValue()` back as a guard. **That guard cannot
      // work** — it reads the same DOM property `fill` just wrote, so it returns exactly what was set while
      // the component's own state stays empty. The failure is invisible to the only thing that was checking
      // for it, which is why it survived a type-check, 22 tests and a screenshot showing the value present.
      //
      // Typing produces the keyboard events the component listens for. The delay is uniform everywhere on
      // purpose — the origin's conclusion was that a reactive component responds regardless of pace, so what
      // matters is the settle AFTER typing, not the pace during it.
      await field.click({ timeout: 10_000 });
      await field.press("ControlOrMeta+a");
      await field.pressSequentially(value, { delay: TYPING_DELAY_MS, timeout: 30_000 });
      // Blur, so the component commits before anything clicks Save. Without it the last keystroke can still
      // be in flight when the form validates.
      await field.press("Tab");
      await sleep(FIELD_COMMIT_MS);
      return true;
    } catch {
      // Not found or not editable — a fact about the page, so it is a return value like every other
      // "was it there" question in this driver. The caller decides whether that is a failure.
      return false;
    }
  }

  /**
   * Catch a toast and return its text.
   *
   * `.slds-toast` is the framework's own container — generic Lightning, not an org fact. Playwright's
   * `waitFor({state:"visible"})` starts observing from the moment it is called, so this survives a toast
   * that appears a second later; what it cannot survive is being called after the toast has gone, which
   * is why the port's contract says to arm it before the click.
   *
   * Redacted like every other string leaving here — a toast is a place the platform quotes back values.
   */
  async waitForToast(timeoutMs: number): Promise<string | null> {
    const toast = this.page.locator(".slds-toast").first();
    try {
      await toast.waitFor({ state: "visible", timeout: timeoutMs });
      // `innerText` and not `textContent`: a toast carries assistive-text spans that are present in the
      // DOM but not shown, and including them makes the returned string disagree with the screenshot
      // beside it in the report.
      const text = await toast.innerText();
      return redactText(text.trim());
    } catch {
      return null;
    }
  }

  /**
   * Click a button inside a named card.
   *
   * ── The container is `article`, measured against the alternatives ──
   *
   * SLDS renders each card — a related list among them — as an `article`. Measured on a live record page:
   * `article` filtered by the list's caption gave **exactly one** match containing **exactly one** `New`
   * button, while `role=region`, `li` and `div.slds-card` matched nothing and the Lightning-specific
   * `lst-related-list-*` elements matched eight containers holding four `New` buttons between them — the
   * wrong granularity.
   *
   * ── Ambiguity is resolved by counting, not by `.first()` ──
   *
   * `filter({hasText})` matches any article CONTAINING the text, so a nested card or another list that
   * merely mentions the word can match too. Taking `.first()` would then click a button in the wrong card
   * and create the wrong record — silently, because a create always succeeds at something. So each match
   * is checked, and the one holding exactly ONE such button wins.
   */
  async clickInSection(section: string, button: string): Promise<boolean> {
    // ── It WAITS, and the first version's not waiting was a flake ──
    //
    // Related lists render after the record page they sit on, so a single check passes or fails depending on
    // how quickly the page came up. It passed several times and then failed on a freshly created Account,
    // reporting *"no New button inside an Opportunities card"* while the card was moments away — the exact
    // shape of an intermittent failure that gets blamed on the org.
    //
    // So the search is a poll, bounded, on the same principle as `waitForButton`: absence at this instant is
    // not absence.
    const deadline = Date.now() + SECTION_READY_MS;
    for (;;) {
      const sections = await this.sectionCards(section);
      const count = sections.length;
      for (let i = 0; i < count; i++) {
        // ── SCROLLED to, and without this the poll above waits on a stub forever ──
        //
        // A Lightning related list renders its BODY only once it is scrolled into view; until then the card is
        // a bare header. Measured on a live Account page: the `Opportunities` article's entire text was
        // `"Opportunities"` with zero buttons inside it, and six seconds after `scrollIntoView` the same
        // article read `"Opportunities (1) New …"`. So the list was never late — it had not been ASKED to
        // render, and no amount of waiting asks it.
        //
        // That is why this belongs here rather than in a step: polling harder is the fix a caller would reach
        // for, and it cannot work. Scrolling is also simply what a person does to reach a list below the fold.
        // Best-effort — a card already on screen needs no scroll and must not fail because of one.
        await sections[i]!
          .scrollIntoViewIfNeeded({ timeout: 5_000 })
          .catch(() => {});
        const scoped = sections[i]!.getByRole("button", { name: button, exact: true });
        // Exactly ONE, never `.first()` of several: `filter({hasText})` also matches an outer card that
        // merely contains this text, and acting on the wrong card creates the wrong record — silently,
        // because a create always succeeds at something.
        if ((await scoped.count().catch(() => 0)) !== 1) continue;
        try {
          await scoped.first().click({ timeout: 10_000 });
          await sleep(FIELD_COMMIT_MS);
          return true;
        } catch {
          // Present but not clickable yet — fall through and try again while there is time.
          break;
        }
      }
      if (Date.now() >= deadline) return false;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  /**
   * See the port doc — distinguishes "not there" from "there, and the org disabled it" for whatever
   * `clickInSection` just gave up on. One pass, not a poll: called only after `clickInSection` already
   * exhausted its own deadline, so the render-timing question is already answered by the time this runs.
   */
  /**
   * Close an open dropdown WITHOUT Escape.
   *
   * Measured: a New form opened from a list view is a modal whose Escape handler closes the whole form. The
   * dropdown's own close did not stop the key, so reading a picklist's options with an Escape afterwards threw
   * away the form, and the next control reported "could not choose" on a page that no longer had it. Tab
   * closes the listbox by moving focus on — what a person's keyboard does — and no modal treats it as dismiss.
   */
  private async closeListbox(): Promise<void> {
    if ((await this.page.getByRole("option").count().catch(() => 0)) === 0) return;
    await this.page.keyboard.press("Tab").catch(() => {});
    await sleep(FIELD_COMMIT_MS);
  }

  /**
   * `find` inside the open modal, and on the page when the modal holds no match.
   *
   * Modal-first is the rule `openDialogs` exists for — a list-view column behind a New form shares the form's
   * first label. But "the last visible dialog" is not always the surface a control lives on. Measured on a
   * second org: the catalog browser's own chooser was not inside the last dialog, so a
   * combobox found there on every earlier run was "not found" — and the fallback then clicked the open
   * list's entry as if it were a row. A match in the modal still wins; only an EMPTY modal scope falls back.
   */
  private async inForm(find: (root: Page | Locator) => Locator): Promise<Locator> {
    return locateInForm(this.page, find);
  }

  /**
   * The containers that ARE the section named `section` — shared by `clickInSection` and `disabledInSection`
   * so the two agree about which card they are asking about.
   *
   * ── A card NAMED exactly so wins, and then text containment is not consulted at all ──
   *
   * Measured on a real Account page: `filter({ hasText: "Opportunities" })` matched three related lists —
   * `Opportunities` and two lists named `Opportunities (<a custom lookup's label>)`. The plain one carried
   * no `New` on that layout, so the "exactly one button" rule skipped it and clicked `New` in the PARTNER
   * list: the form opened with that custom lookup filled and `Account Name` empty, and the save failed
   * as "Review the following fields: Account Name". The run reported a missing field; the defect was the card.
   *
   * Every related list there is an `article` whose `aria-label` is its label exactly, so an exact accessible
   * name identifies it. When one exists it is the only candidate — even with no such button in it, because
   * "the list has no New" is the true answer, and the list next to it is not a substitute.
   *
   * ── Otherwise the text rule, minus articles NAMED as something else ──
   *
   * A catalog product row is a `li` and a grid row a `tr`; they carry no such name and are found by the text
   * they contain, as before (the reason `li, tr` are here at all is recorded below). An `article` whose own
   * label names a different section is excluded, so the substring cannot walk into a sibling list when the
   * named one is absent from the layout.
   */
  private async sectionCards(section: string): Promise<Locator[]> {
    const named = this.page.getByRole("article", { name: section, exact: true });
    const namedCount = await named.count().catch(() => 0);
    if (namedCount > 0) return Array.from({ length: namedCount }, (_, i) => named.nth(i));

    // ── `article` alone was too narrow, and the miss cost a wrong record ──
    //
    // A "card" in Lightning is whatever the component chose to render. A related list is an `article`; a
    // catalog product row is a **`li`**, and a grid row is a `tr`. Measured: the catalog browser lists each
    // product as a `listitem` carrying its own name, quantity spinner and `Add` — so scoping to `article`
    // found nothing, the step fell back to an unscoped `Add`, and it clicked the FIRST product on the page.
    // Three lines were created for a product the scenario never chose, and every check that compared by
    // count still passed. `.first()` is never taken (by the callers), so widening the container set cannot
    // make the ambiguity worse — it can only find a card that was previously invisible.
    const byText = this.page.locator("article, li, tr").filter({ hasText: section });
    const count = await byText.count().catch(() => 0);
    const out: Locator[] = [];
    for (let i = 0; i < count; i++) {
      const c = byText.nth(i);
      const label = await c
        .evaluate((el) => (el.tagName === "ARTICLE" ? el.getAttribute("aria-label") : null))
        .catch(() => null);
      if (label && label.trim() !== section) continue;
      out.push(c);
    }
    return out;
  }

  async disabledInSection(section: string, button: string): Promise<boolean> {
    for (const card of await this.sectionCards(section)) {
      // Same "exactly one, never `.first()` of several" rule as `clickInSection` — an ambiguous card
      // answering this question is not this row's own answer.
      const scoped = card.getByRole("button", { name: button, exact: true });
      if ((await scoped.count().catch(() => 0)) !== 1) continue;
      if (await scoped.first().isDisabled().catch(() => false)) return true;
    }
    return false;
  }

  /**
   * The combobox with that label, matched the same anchored way as a field — a required picklist carries
   * the asterisk too.
   */
  private async combobox(label: string) {
    return this.inForm((root) => root.getByRole("combobox", { name: labelPattern(label) }).first());
  }

  async selectOption(label: string, value: string): Promise<boolean> {
    const box = await this.combobox(label);
    // ── Already showing the value is success, and clicking it is how this used to fail ──
    //
    // Measured on a catalog chooser that opens with the wanted catalog pre-selected: the open list marks it
    // with a check, its option's accessible name is no longer the bare value, the exact-name match below
    // found nothing for 10 s, and the call answered "could not choose" about a control already showing it.
    // Asked only when the control exists: a locator's evaluate WAITS for one, and on an org whose chooser is a
    // datatable that wait would be spent on every attempt of the caller's retry.
    const shown =
      (await box.count().catch(() => 0)) > 0
        ? await box
            .evaluate((el) => (((el as unknown as { value?: string }).value || el.textContent) ?? "").trim(), undefined, {
              timeout: 2_000,
            })
            .catch(() => "")
        : "";
    if (shown === value.trim()) return true;
    try {
      await box.click({ timeout: 10_000 });
      // Options render LAZILY — they do not exist until the control opens, which is why this cannot be one
      // locator chain. Scoped to a listbox so a matching word elsewhere on the form cannot be clicked.
      const option = this.page
        .getByRole("option", { name: new RegExp(`^\\s*${escapeForRegExp(value)}\\s*$`) })
        .first();
      await option.click({ timeout: 10_000 });
      await sleep(FIELD_COMMIT_MS);
      return true;
    } catch {
      // Close what was opened. A list left open is still on the page, and a caller's fallback that looks for
      // the value by TEXT (a card, a row) then clicks the list's own option — measured: the catalog step
      // "ticked a row" that was the open dropdown's entry and went looking for a `Next` this org has none of.
      await this.closeListbox();
      return false;
    }
  }

  async optionsOf(label: string): Promise<string[]> {
    try {
      await (await this.combobox(label)).click({ timeout: 10_000 });
      const texts = await this.page.getByRole("option").allInnerTexts();
      // Close it again. An open listbox intercepts the next click on the page — prior art traced three of
      // twelve parallel failures to exactly that, and a READER of the options has no business leaving the
      // page in a different state than it found it.
      await this.closeListbox();
      return texts.map((t) => t.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  async selectRadio(label: string, opts: { leading?: boolean } = {}): Promise<boolean> {
    // Substring, not anchored — unlike `selectOption`'s exact match against a picklist VALUE, a radio's
    // accessible name here is commonly its own explanatory sentence, and the caller names the choice by
    // its short lead word. `leading` anchors it at the start and demands ONE match (see the port).
    const name = opts.leading
      ? new RegExp(`^\\s*${escapeForRegExp(label)}(\\s|$)`)
      : new RegExp(escapeForRegExp(label));
    const matches = this.page.getByRole("radio", { name });
    const found = await matches.count().catch(() => 0);
    if (found === 0 || (opts.leading && found !== 1)) return false;
    const radio = matches.first();
    if (await radio.isChecked().catch(() => false)) return true;

    // ── Same 1×1 SLDS shape as `clickCard`'s radio and `selectAllRows`'s checkbox ──
    //
    // Measured live on the Contract screen: the input matches by role and name, but a direct click timed
    // out — the native `<input type="radio">` is covered by its `slds-radio_faux` label, the identical
    // shape already measured on the Order chooser's radios. So the label is clicked first, through the
    // input's own `id`, and the result is CONFIRMED with `isChecked()` rather than trusting the click
    // resolved — a click is a request, not a fact.
    const id = await radio.getAttribute("id").catch(() => null);
    if (id) {
      await this.page
        .locator(`label[for="${id}"]`)
        .first()
        .click({ timeout: 10_000 })
        .catch(() => {});
      await sleep(FIELD_COMMIT_MS);
      if (await radio.isChecked().catch(() => false)) return true;
    }
    await radio.click({ force: true, timeout: 10_000 }).catch(() => {});
    await sleep(FIELD_COMMIT_MS);
    return radio.isChecked().catch(() => false);
  }

  /**
   * Tick or untick a checkbox, by its accessible name.
   *
   * `check()`/`uncheck()` rather than `click()`, deliberately: they are no-ops when the box is already in the
   * requested state, so asking for "ticked" twice cannot untick it. They also wait for actionability, which
   * matters here — a grid's select-all is disabled while the grid is still loading, and a `force` click on a
   * disabled control is the port's known blind spot (it reports success without acting).
   *
   * Role-scoped, never text-matched: the name measured on this org's grids is `All`, which as free text would
   * match a great deal of the page.
   */
  /**
   * Click a card by its exact heading text.
   *
   * `getByText(..., {exact: true})` matches the element whose OWN text is this string — the heading inside the
   * card — and Playwright's click then lands on it, which bubbles to whatever handler the card carries. Exact,
   * because a chooser's cards are near-identical by design.
   */
  async clickCard(caption: string): Promise<boolean> {
    // ── A RADIO first, and the measurement that put it first ──
    //
    // The order chooser's cards look like cards and ARE radios: `ariaSnapshot` shows a `radiogroup` whose options
    // carry the heading AND the description as one accessible name, with unavailable ones marked `[disabled]`.
    // The first version clicked the heading TEXT, which reported success — and the flow then advanced with
    // NOTHING SELECTED and created no Order at all. Measured from the org, not the page: zero Orders that day.
    //
    // So the radio is tried first, clicked through its LABEL (the input is the same 1×1 SLDS shape as a grid
    // checkbox), and the result is CONFIRMED with `isChecked()` — a click is a request, not a fact. A disabled
    // option cannot be selected and will honestly fail here, which is what the chooser's printed reasons are for.
    const radio = this.page.getByRole("radio", { name: caption }).first();
    if ((await radio.count().catch(() => 0)) > 0) {
      if (await radio.isChecked().catch(() => false)) return true;
      const id = await radio.getAttribute("id").catch(() => null);
      if (id) {
        await this.page
          .locator(`label[for="${id}"]`)
          .first()
          .click({ timeout: 10_000 })
          .catch(() => {});
        await sleep(FIELD_COMMIT_MS);
        if (await radio.isChecked().catch(() => false)) return true;
      }
      await radio.click({ force: true, timeout: 10_000 }).catch(() => {});
      await sleep(FIELD_COMMIT_MS);
      if (await radio.isChecked().catch(() => false)) return true;
      return false;
    }

    // ── A grid ROW, whose selection control is named by POSITION, not by what the row says ──
    //
    // Measured on a catalog chooser (`All Catalogs`, one radio per row, then `Next`): the row's radio is named
    // `Select Item 3`, the catalog's name sits in another cell, so the radio branch above finds nothing — and the
    // card branch below then clicked the NAME CELL, focused it, reported success, and `Next` answered "Select 1 or
    // more rows" with 0 items selected. The same false success the radio branch exists to prevent, one control
    // over. So: the one row with a cell reading exactly the caption, its own radio or checkbox, CONFIRMED with
    // `isChecked()`. Two such rows are a guess and answer false; a row that will not tick answers false — never a
    // fall-through to clicking text.
    const rows = this.page.getByRole("row").filter({ has: this.page.getByText(caption, { exact: true }) });
    const rowCount = await rows.count().catch(() => 0);
    if (rowCount > 0) {
      if (rowCount > 1) return false;
      const select = rows.first().getByRole("radio").or(rows.first().getByRole("checkbox")).first();
      if ((await select.count().catch(() => 0)) > 0) {
        if (await select.isChecked().catch(() => false)) return true;
        const id = await select.getAttribute("id").catch(() => null);
        if (id) {
          await this.page.locator(`label[for="${id}"]`).first().click({ timeout: 10_000 }).catch(() => {});
          await sleep(FIELD_COMMIT_MS);
          if (await select.isChecked().catch(() => false)) return true;
        }
        await select.click({ force: true, timeout: 10_000 }).catch(() => {});
        await sleep(FIELD_COMMIT_MS);
        return await select.isChecked().catch(() => false);
      }
    }

    // Otherwise a genuine card: an element whose own text is the caption, clickable as a whole.
    const card = this.page.getByText(caption, { exact: true }).first();
    if ((await card.count().catch(() => 0)) === 0) return false;
    try {
      await card.scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => {});
      await card.click({ timeout: 10_000 });
      await sleep(RENDER_SETTLE_MS);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Type a query into a search box and submit it with Enter.
   *
   * Typed rather than filled for the reason every other input here is (HARVEST #96), and submitted with Enter
   * because blurring does not search: measured on this org's catalog browser, a Tab-committed query left the
   * list completely unfiltered.
   */
  async search(label: string, query: string): Promise<boolean> {
    const box = await this.inForm((root) => root.getByLabel(labelPattern(label)).first());
    try {
      await box.click({ timeout: 10_000 });
      await box.press("ControlOrMeta+a");
      await box.pressSequentially(query, { delay: TYPING_DELAY_MS, timeout: 30_000 });
      await box.press("Enter");
      // The results arrive from the server, so this is a round trip rather than a repaint.
      await sleep(RENDER_SETTLE_MS);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Tick a grid's select-all and report how many ROWS ended up selected.
   *
   * ── Four click strategies were measured; only one works, and the obvious reading of the result is wrong ──
   *
   * On this org's Locations grid the `<input type="checkbox">` has a bounding box of **1 x 1 pixels** and is
   * covered by the SLDS `slds-checkbox__label` span. So `check()` times out as not-actionable, and a forced
   * click on the input lands on the cover. Clicking the LABEL is what works — and it is also what a person
   * does, since the label is the only thing with a clickable size.
   *
   * ── Why the answer is a row count and not the select-all's own state ──
   *
   * Measured, and it cost four probe runs: after the label click the select-all's `isChecked()` stays **false**
   * while every row becomes checked. Its state is derived, so reading the control that was clicked reports
   * failure on a success. The rows are the fact, so the rows are what gets counted — and the count lets the
   * caller assert *"3 of 3 selected"* rather than *"the click returned true"*.
   *
   * The select-all is excluded from the count by its own id, so an org whose select-all DOES tick cannot
   * inflate the total by one.
   */
  async selectAllRows(selectAllName: string): Promise<number> {
    const all = this.page.getByRole("checkbox", { name: selectAllName, exact: true }).first();
    if ((await all.count().catch(() => 0)) === 0) return 0;
    const allId = await all.getAttribute("id").catch(() => null);

    // The label first, because it is the only target with a real size. The forced click on the input stays as
    // a fallback for a grid that renders without one — it is measured NOT to work here, so it never runs alone.
    const viaLabel = allId
      ? await this.page
          .locator(`label[for="${allId}"]`)
          .first()
          .click({ timeout: 10_000 })
          .then(() => true)
          .catch(() => false)
      : false;
    if (!viaLabel) await all.click({ force: true, timeout: 10_000 }).catch(() => {});
    await sleep(FIELD_COMMIT_MS);

    const boxes = this.page.getByRole("checkbox");
    const total = await boxes.count().catch(() => 0);
    let selected = 0;
    for (let i = 0; i < total; i++) {
      const box = boxes.nth(i);
      if (allId && (await box.getAttribute("id").catch(() => null)) === allId) continue;
      if (await box.isChecked().catch(() => false)) selected++;
    }
    return selected;
  }

  async selectLookup(label: string, query: string): Promise<boolean> {
    const field = await this.inForm((root) => root.getByLabel(labelPattern(label)).first());
    try {
      await field.click({ timeout: 10_000 });
      // Typed, never filled: a lookup searches on the keystrokes. Same reason `fillField` types.
      await field.pressSequentially(query, { delay: TYPING_DELAY_MS, timeout: 30_000 });
    } catch {
      return false;
    }

    // ── The dropdown offers ACTIONS as well as records, and one of them contains the query ──
    //
    // Measured on a live New Opportunity modal: searching for a name that is not indexed yet produced
    // exactly two rows — `Search / Show more results for "<query>"` and `Add / New Account`. A match on
    // "contains the query" therefore hits **"Show more results"**, whose click navigates away — and the
    // next control on the form is then unreachable, which is how this surfaced: as a timeout two fields
    // later, blaming the wrong control.
    //
    // So a real record is recognised by a LINE equal to the query, not by containing it, and the two known
    // action rows are excluded by name as well. Anything else is treated as "no match" rather than guessed
    // at — clicking an unknown row in a client org is not a risk worth taking to save a retry.
    //
    // ── And the search INDEX is asynchronous ──
    //
    // A record created seconds ago is frequently not findable yet. That is not a defect to work around
    // silently: it is retried, with the reason visible in the returned boolean, so a step can say "the
    // record exists but the lookup cannot see it" instead of "the lookup is broken".
    const deadline = Date.now() + LOOKUP_INDEX_MS;
    for (;;) {
      const chosen = await this.clickLookupOption(query);
      if (chosen) {
        await sleep(FIELD_COMMIT_MS);
        // Leaving the dropdown open would make the NEXT click land on it instead of its target — measured in
        // prior art as "subtree intercepts pointer events". Gone already in the happy path; forced closed
        // here so the guarantee does not depend on it.
        if ((await this.page.getByRole("option").count().catch(() => 0)) > 0) {
          await this.closeListbox();
        }
        return true;
      }
      if (Date.now() >= deadline) {
        await this.closeListbox();
        return false;
      }
      // Re-trigger the search: clear and retype, because a lookup that already answered "no results" does
      // not re-query on its own.
      await sleep(LOOKUP_RETRY_MS);
      try {
        await field.click({ timeout: 5_000 });
        await field.press("ControlOrMeta+a");
        await field.pressSequentially(query, { delay: TYPING_DELAY_MS, timeout: 30_000 });
      } catch {
        return false;
      }
    }
  }

  /** Click the dropdown row that IS the record — never an action row. Separated so its rule is testable. */
  private async clickLookupOption(query: string): Promise<boolean> {
    const rows = this.page.getByRole("option");
    const count = await rows.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const text = (await row.innerText().catch(() => "")).trim();
      if (!isRecordRow(text, query)) continue;
      try {
        await row.click({ timeout: 10_000 });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * All visible text, INCLUDING what is inside shadow roots.
   *
   * ── Through Playwright's locator, never `evaluate` — and this was a real defect ──
   *
   * The first version read `document.body.innerText` inside `page.evaluate`. Measured on a live modal:
   * that returns the app shell and NOTHING inside a component's shadow root, while
   * `locator("body").innerText()` returns both. So the method claimed "all visible text" and delivered
   * only the light DOM — which would have silently missed every string this port exists to read: a
   * validation banner, a toast, an OmniScript's body, a modal's title.
   *
   * It is the same lesson as the walker, from the other side: `querySelectorAll` and `innerText` stop at a
   * shadow boundary, Playwright's engines do not.
   */
  async visibleText(): Promise<string> {
    const text = await this.page.locator("body").innerText().catch(() => "");
    return redactText(text);
  }

  /**
   * See the port doc — reads a path/progress-indicator's CURRENT stage by its own `aria-current`
   * element, by `title` OR by the stage's rendered text, polled; and on EVERY poll also accepts the
   * page-wide text the previous implementation read.
   *
   * ── Why the fallback is not gated on "no `aria-current` element exists" ──
   *
   * The first version fell back to page text only when the page had no `aria-current="true"` at all.
   * That gate is an assumption about ONE org's markup, and PORTABILITY names this exact class: any
   * other component on the page carrying `aria-current="true"` (a nav item, a breadcrumb), a path that
   * marks its stage `aria-current="step"`, or a `title` that sits on a child of the marked element
   * would have suppressed the fallback — and the method would have spun to its deadline and reported
   * "status not shown" over a screenshot proving it was. So the precise read goes first (it is faster
   * and it is what a path component itself declares), and the page-wide read is tried on the same poll
   * rather than only in its absence. Nothing here is stricter than what ran before this method existed.
   */
  async pathShows(status: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const current = this.page.locator('[aria-current="true"]');
      const count = await current.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const el = current.nth(i);
        const title = await el.getAttribute("title").catch(() => null);
        if (title === status) return true;
        const text = await el.innerText().catch(() => "");
        if (text.trim() === status) return true;
      }
      // The page-wide read every poll — an org whose path component is marked up differently, or shows
      // status some other way entirely, must not be told nothing is shown for a component it never had.
      const body = await this.page.locator("body").innerText().catch(() => "");
      if (body.includes(status)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  /**
   * Attach a file to the chooser that `trigger` opens.
   *
   * The wait is armed BEFORE the click, in one method, because the chooser event fires during the
   * click. Two separate calls would race, and the race is invisible from the caller's side — it looks
   * like an upload control that works most of the time.
   *
   * ── The rejection is neutralised at CREATION, and the reason is a killed run ──
   *
   * The first version attached `.catch()` only on the not-clicked path, which looks sufficient and is not:
   * the promise's clock starts before the click, so a click that takes longer than the window leaves the
   * rejection unobserved *while the click is still awaited*. Measured on this org — the upload button sits
   * inside a dialog and the role fallback needed more than 10 s — and Node turned it into an
   * `unhandledRejection` that **killed the process mid-run**: the flow's `finally` never ran, so cleanup
   * never ran, and three records stayed in a client-facing org until the ledger was replayed by hand.
   *
   * So the catch goes on at creation and the promise resolves to `null` instead of throwing, which makes the
   * ordering irrelevant. And the window is generous for the same reason every other window here is: a slow
   * control must not read as an absent one.
   */
  async uploadFile(trigger: string, filePath: string): Promise<boolean> {
    const chooser = this.page
      .waitForEvent("filechooser", { timeout: FILE_CHOOSER_MS })
      .catch(() => null);
    const clicked = await this.clickButton(trigger);
    // Awaited on BOTH paths, so nothing is left dangling. It can only be `null` here, and awaiting a settled
    // promise costs nothing.
    if (!clicked) {
      await chooser;
      return false;
    }
    const opened = await chooser;
    if (!opened) return false;
    try {
      await opened.setFiles(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Best-effort screenshot. Returns its path, or `null` when it could not be taken.
   *
   * Never throws, by contract: a step that fails because its EVIDENCE failed reports the wrong defect.
   * And the settle wait is not politeness — without it the frame is an empty grey body, which in a
   * client deliverable is worse than no frame at all.
   */
  async screenshot(label: string): Promise<string | null> {
    const file = join(this.artifactsDir, `${sanitiseScreenshotLabel(label)}.png`);
    try {
      // Fonts BEFORE the settle timer. Prior art settles `document.fonts.ready` explicitly and only
      // then waits — without it a frame can catch text mid-swap, which in a client deliverable reads as
      // a broken page rather than a timing artefact. Both halves together cost ≤1 s and remove a whole
      // class of "empty screenshot" report. Swallowed: a browser without the Font Loading API is not a
      // reason to lose the evidence.
      await this.page.evaluate(() => document.fonts?.ready).catch(() => {});
      await sleep(SCREENSHOT_SETTLE_MS);
      await this.page.screenshot({ path: file, fullPage: false });
      return file;
    } catch {
      return null;
    }
  }

  /**
   * Close, and hand back the video's path if one was recorded.
   *
   * The video is only finalised when the CONTEXT closes, so the path cannot be read before this point.
   * Idempotent: a `finally` may call this after an error path already has.
   */
  async close(): Promise<{ video: string | null; serverCalls?: ServerCallSummary }> {
    let video: string | null = null;
    try {
      const recording = this.page.video();
      await this.context.close();
      video = recording ? await recording.path() : null;
    } catch {
      video = null;
    }
    try {
      await this.browser.close();
    } catch {
      // Already gone. Closing twice is not an error worth surfacing from a teardown path.
    }
    return { video, ...this.writeServerCalls() };
  }

  /**
   * Write the server-call log beside the run's other evidence and summarise its failures. Best-effort and
   * written ONCE: a second `close()` finds it already written and returns nothing new, and a diagnostic that
   * cannot be written must not fail a run that may well have passed.
   */
  private serverCallsWritten = false;
  private writeServerCalls(): { serverCalls?: ServerCallSummary } {
    if (this.serverCallsWritten) return {};
    this.serverCallsWritten = true;
    const failed = this.serverCalls.failureLines();
    let path: string | null = join(this.artifactsDir, "server-calls.json");
    try {
      writeFileSync(path, JSON.stringify(this.serverCalls.calls, null, 2));
    } catch {
      path = null;
    }
    return { serverCalls: { path, total: this.serverCalls.calls.length, failed } };
  }
}

/**
 * The factory `rlm-app` composes — the only way to obtain a driver.
 *
 * Typed as the port's own `BrowserDriverFactory` so a signature drift is a compile error here rather
 * than a cast at the composition root.
 */
export const openLightningSession: BrowserDriverFactory = (options) => LightningDriver.open(options);
