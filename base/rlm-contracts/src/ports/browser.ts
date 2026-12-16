// ══════════════════════════════════════════════════════════
// ── BrowserDriver — the port a UI test drives Lightning through ──
// ══════════════════════════════════════════════════════════
//
// ── Why this is a PORT and not a module anyone imports ──
//
// `rlm-ui-test` and `rlm-run` are BOTH tier 3 (docs/MODULE-MAP.md) and sideways imports between
// same-tier modules are forbidden. So the runner cannot import the driver. Contracts declares this
// interface, `rlm-ui-test` implements it over Playwright, `rlm-app` composes the two — and `runFlow`
// never learns that Playwright exists. The same shape that lets a UI step be an ordinary `FlowStep`
// also means the browser library can be replaced without touching the runner.
//
// ── What this port deliberately does NOT expose ──
//
// No `Page`, no `Locator`, no selector strings, no `evaluate`. A leaked `Page` would put Playwright's
// vocabulary in every step and make the port decorative. What it exposes instead is the small set of
// ACTS a person performs in Lightning, which is the level the rule is written at: imitate a person's
// actions through the browser.
//
// ── Org-specific strings are ARGUMENTS, never constants in here ──
//
// CLAUDE.md hard rule #2. The mechanics are portable — piercing shadow roots, opening a
// modal by URL, waiting for a control to appear. The STRINGS are not: an app name, a tab label, a
// button caption and a notification's wording are facts about one org until proven standard. They
// arrive from the step or the scenario (Zone B). The leak gate catches a client NAME; it cannot catch
// a neutral-looking custom string, which makes this file the easiest place in Phase C to leak — so
// there is not one caption anywhere below, including in the examples.
//
// ── Every string this port hands back is already REDACTED ──
//
// Hard rule #9, and it is not theoretical here. The frontdoor entry URL carries a live session id,
// and **Playwright embeds the current URL in its own error text** — a timeout reads
// `…navigated to …/secur/frontdoor.jsp?sid=…`. That lands in a step's error, and a step's error lands
// in a shareable HTML report. Redaction is therefore part of this contract rather than a courtesy an
// implementation might add: an implementation MUST pass every returned string — errors above all —
// through `redactText` before it leaves.
//
// **`redactText` is in `rlm-infra/log/redact.ts`, not in `rlm-infra/secrets`** — the secrets directory
// is `.env` loading and says so itself. The function already carries a NAMED `frontdoor` rule that
// keeps the URL readable and eats only the id, plus a rule for a bare `sid=`. Checked rather than
// assumed, because a comment pointing at the wrong module is how the right guard gets skipped.
//
// Note the guard people reach for first is the wrong one: a video and a screenshot record the page
// VIEWPORT, so there is no address bar in a frame. The leak paths are error text, a narrated
// `page.url()`, and a trace or HAR — which is why trace stays off.
//
// **"Trace" there means PLAYWRIGHT's tracing** — the .zip of DOM snapshots, sibling to `recordHar`.
// That decision stands, and an implementation must never enable `tracing` or `recordHar`: both are
// written at CONTEXT CLOSE, so a run killed mid-way leaves nothing, and neither can be redacted in
// flight. `/*.har` is gitignored for that reason, after a probe was committed carrying a live
// `aura.token`.
//
// `BrowserSessionOptions.trace` below is a DIFFERENT mechanism that shares the word: our own
// capture (`contracts/src/trace.ts`), redacted at the moment of capture and appended immediately.
// Two things, one noun — read which one before acting on either.

import type { TraceSink } from "../trace";

/**
 * A Playwright `storageState`, narrowed to what this platform sets: the `sid` cookie on the org's hosts,
 * and no origins. Built by `rlm-ui-test/session`, consumed by the driver at context creation, held in memory.
 */
export interface BrowserStorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: "Strict" | "Lax" | "None";
  }>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

/** Where the driver writes its evidence, and whether it records at all. */
export interface BrowserSessionOptions {
  /**
   * The org's instance URL — public information, and the origin every relative path resolves against.
   *
   * A path, not a full URL, is what `goto` takes, so the host stays the session's business and cannot be
   * typed into a step.
   */
  instanceUrl: string;
  /**
   * The Playwright `storageState` the context starts with: the org's `sid` cookie on both of its hosts.
   *
   * **The object, held in memory — never a path, and never an entry URL.** Two earlier shapes, both
   * retired for a measured reason. An authenticated entry URL was a live session id travelling as a string
   * through every frame that touched it: a log line, an error message, a process argument list, and
   * Playwright's own error text, which embeds the current URL. A FILE then replaced it (DATA-LAYOUT
   * §3.6), and was itself retired on 2026-09-22: the cookie IS the token the CLI already keeps on disk, so
   * the file duplicated a credential and added nothing — it was rewritten on every run, so it never gave
   * the reuse a file exists for. Playwright accepts the same object directly.
   *
   * The token therefore passes through this option once. `rlm-infra/log/redact` carries a rule for the
   * Salesforce session-id shape, so an implementation that dumps its options still leaks nothing — and an
   * implementation MUST NOT put the cookie's value into any string it returns or logs.
   *
   * One session per (org, user) per process, shared by every context. Do not mint a login per worker —
   * Salesforce caps concurrent *logins* per user, and `rlm-ui-test/session` records both readings of the
   * prior-art eviction measurement and how the question is settled.
   */
  storageState: BrowserStorageState;
  /** Directory for screenshots and the video. Under the run's own report directory — DATA-LAYOUT §3. */
  artifactsDir: string;
  /** Record a video of the run. The frozen report has a slot for exactly one. */
  video?: boolean;
  /**
   * Run without a visible window. Default is headless; a human watching is a debugging affordance,
   * not the normal mode, and it must not change what the test asserts.
   */
  headed?: boolean;
  /**
   * Delay every browser action by this many milliseconds, so a person can follow along.
   *
   * **A display concern only, and it belongs to a WATCHED run.** It changes pace, never behaviour: no
   * assertion reads it and no wait is derived from it. Left unset for a headless run so the normal mode
   * keeps its speed — a test that is slow by default is a test people stop running.
   *
   * Set it too high and generous timeouts start to bite, because it delays each Playwright call rather than
   * each step. That is the trade-off a watcher accepts knowingly.
   */
  slowMoMs?: number;
  /** Viewport, so a screenshot in the report is the same size every run. */
  viewport?: { width: number; height: number };
  /**
   * Where this session's request/response pairs go — absent means the UI door is not traced.
   *
   * A SINK, never a directory: `traceDir(runId)` is the only place the layout is known, and an
   * implementation that received a path would put that relationship in a second place. It is also
   * why this can be handed to a driver at all without the driver learning what a run is.
   *
   * An implementation records from Playwright's `response`/`request` EVENTS, never from `route()`
   * interception: interception changes timings and can break the very flow under test, and a trace
   * that produces its own failures is worse than no trace. Capture is an INCLUSION list — the org's
   * own XHR/fetch endpoints — because an exclusion list rots silently on the next asset type.
   *
   * NOT Playwright tracing. See the note at the top of this file: two mechanisms share the word.
   */
  trace?: TraceSink;
}

/**
 * The outcome of waiting for something to appear.
 *
 * A discriminated result rather than a thrown error, and the reason is a measured one: for the
 * fulfilment step the control does not RENDER until a precondition is met, and the page states the
 * reason in a banner. The caller wants to read that banner and report it — which it cannot do if the
 * wait threw. So "it never appeared" is a value, and only a broken session is an exception.
 */
export type AppearResult =
  | { appeared: true; waitedMs: number }
  | { appeared: false; waitedMs: number; timedOutAfterMs: number };

/**
 * Driving Lightning, at the level of what a person does.
 *
 * Implemented by `rlm-ui-test`. Every method is async, every failure that is a fact about the ORG is
 * a return value, and every failure that is a fact about the SESSION throws.
 */
export interface BrowserDriver {
  /**
   * Switch THIS browser, signed in as the operator, into another user with Salesforce's own Login As, and prove it:
   * resolves only when the page's own current user is `userId`; throws naming the reason otherwise (no Login-As
   * right, a passkey or verification page, a login page) — never with a URL in the message.
   *
   * `path` is the Login-As path (`/servlet/servlet.su?oid=…&suorgadminid=…`): ids only, no session in it. That is
   * why the switch happens HERE, in the browser that runs the test, and not by handing this browser another
   * session: a Login-As session injected into a second browser as a cookie was measured to END that session.
   * Optional because a driver that cannot do it (a test fake) must say so by its absence, not pretend.
   */
  switchUser?(to: { instanceUrl: string; path: string; userId: string; username: string }): Promise<void>;

  /**
   * Navigate to a path relative to the org's Lightning host — never a full URL, so the host stays the
   * session's business and cannot be typed into a step.
   *
   * Two things a Lightning implementation must get right, both scars from prior art:
   * **never wait for the network to go idle** (its heartbeat means it never does — HARVEST #81), and
   * a record page is "ready" when a specific element exists, not when a load event fired.
   */
  goto(path: string): Promise<void>;

  /**
   * Click the first visible button or link whose accessible text equals `name`, **walking shadow
   * roots** — Lightning renders header actions inside components with their own shadow roots, so a
   * plain text query misses them (HARVEST #80).
   *
   * Returns whether it was found and clicked. **The boolean is the contract, not a convenience:** the
   * caller owns the retry policy, because "not there yet" and "not there at all" are the same DOM and
   * only the step knows which one it is waiting for.
   */
  clickButton(name: string): Promise<boolean>;

  /**
   * Is that button rendered and visible — WITHOUT clicking it.
   *
   * The non-clicking twin exists for one specific reason, and it is the whole waiting model: **a
   * server-side job that finishes silently announces itself by a button APPEARING.** Measured on this
   * engagement's org — the fulfilment control is absent while its precondition is unmet and present
   * once it is met, with no event in between. That makes this method an assertion, not a helper.
   */
  isButtonVisible(name: string): Promise<boolean>;

  /**
   * Poll until that button appears, or give up and say so.
   *
   * `timeoutMs` is the deadline the build author named for async work: past it, the test fails rather
   * than waits. There is no default here on purpose — a step that does not state its own patience is
   * a step whose timeout was chosen by whoever wrote this file.
   */
  waitForButton(name: string, timeoutMs: number): Promise<AppearResult>;

  /**
   * Type `value` into the field labelled `label`, returning whether the field was found.
   *
   * Label-based because that is what a person reads, and because an OmniScript's inputs carry no
   * stable id. Returns false rather than throwing for the same reason `clickButton` does.
   */
  fillField(label: string, value: string): Promise<boolean>;

  /**
   * Click the button named `button` **inside the card whose text contains `section`**.
   *
   * ── Why an unscoped click cannot do this ──
   *
   * Measured on a record page: **four** buttons are named exactly `New` — one per related list. So
   * `clickButton("New")` is a coin toss, and the record it creates is whichever list happened to come
   * first in the DOM. A related list's own caption is the only thing that distinguishes them, and it is
   * not on the button.
   *
   * This is what makes "create the child FROM its parent" testable at all: the owner's route is Account →
   * its Opportunities list → `New`, and the scoping is the difference between that and creating something
   * else entirely.
   *
   * Returns false when no section matches, or when a matching section holds no such button.
   */
  clickInSection(section: string, button: string): Promise<boolean>;

  /**
   * After `clickInSection` returns false: is that because a button by this name genuinely is not there,
   * or because it IS there and the org itself disabled it?
   *
   * Measured live: a catalog row's "Configure" read `⚠ no "Configure" button in its row` — which sends a
   * reader hunting for a selector bug — when the button was found by name, `title="Configure"` and all,
   * and carried `disabled=""` straight from the platform. No console error, no failed request, ticking the
   * row's own checkbox first did not change it — the org had simply decided this product cannot be
   * configured, before the step ever touched the page. That is a fact about the ORG's data/rules, not
   * about the automation, and the two must not read as the same failure.
   *
   * Same section-matching rule as `clickInSection` (`article, li, tr`, exactly one matching button, never
   * `.first()` of several ambiguous cards) so the two agree about which row they are even asking about.
   */
  disabledInSection(section: string, button: string): Promise<boolean>;

  /**
   * Choose `value` in the picklist labelled `label`. Returns whether both the control and the option
   * were found.
   *
   * A distinct method from `fillField` because a picklist is not a text box: it opens, renders its options
   * lazily, and only then can one be clicked. Typing into it does nothing.
   */
  selectOption(label: string, value: string): Promise<boolean>;

  /**
   * Choose the radio option whose visible label CONTAINS `label`, on whatever screen is currently open.
   *
   * A distinct method from both `clickButton` and `selectOption`: a radio carries `role="radio"`, not the
   * button/link roles `clickButton`'s walker searches, and it is not a picklist that opens and renders
   * options lazily — every option is already in the DOM. `label` matches a SUBSTRING rather than the whole
   * accessible name on purpose: a Flow screen's radio is commonly labelled with its own explanatory
   * sentence ("None: Create contract without any prices or discounts"), and a caller naming the choice by
   * its short lead-in word should not have to quote the sentence that happens to follow it on one org.
   *
   * `leading: true` narrows that to a name that BEGINS with `label` as a whole phrase, and requires exactly
   * ONE such radio. Measured on a record-type chooser: each radio's name is the type followed by its
   * description (`Enterprise Enterprise record type maps to …`), and another type's name ENDED with the wanted
   * one (`Regional Enterprise`) — so a substring matched two radios and `.first()` was the wrong one. A caller choosing among
   * NAMES it read from the org passes `leading`; one naming a Flow choice by its lead-in word does not.
   *
   * Returns whether a matching radio was found and clicked — a fact about the screen, not a throw.
   */
  selectRadio(label: string, opts?: { leading?: boolean }): Promise<boolean>;

  /**
   * The options that picklist actually offers, in the order it offers them.
   *
   * Exists so a step can READ rather than KNOW — hard rule #2, applied to a control. A required picklist
   * whose values are one org's configuration (a forecast category, a stage) cannot be hardcoded in Zone A,
   * and a value typed into a config is a fact about one org too. Reading the options and choosing by RULE
   * ("the first real one", "the one matching what the API path resolved") stays correct on the next org.
   *
   * Includes the placeholder the platform renders (`--None--` and friends) — filtering it out is the
   * caller's judgement, because on some picklists it is a legitimate value.
   */
  optionsOf(label: string): Promise<string[]>;

  /**
   * Fill the LOOKUP labelled `label` by searching for `query` and choosing the first match.
   *
   * Separate from `fillField` for two measured reasons. A lookup searches as you type, so it needs the
   * typing path and a wait for its own dropdown; and prior art records that the dropdown, once open,
   * **intercepts the next click on the page** — so this method is responsible for leaving it closed, which
   * a caller composing "type" and "click" could not guarantee.
   *
   * Returns false when the control is absent or no option matched — a fact about the org's data, not an
   * error.
   */
  selectLookup(label: string, query: string): Promise<boolean>;

  /**
   * Click a CARD by its heading — a control that is neither a button nor a link.
   *
   * ── Why the port needs this, measured three times ──
   *
   * `clickButton` searches `button, a` and the button/link/tab roles, which is the right default and cannot
   * reach everything a person clicks. Three controls have now fallen outside it: a grid's editable cell, a
   * catalog product row (solved by scoping a real button inside it), and a chooser CARD — a heading with a
   * description and an icon, clickable as a whole, with no button anywhere in it.
   *
   * Matched on the heading EXACTLY, never on a contained substring: a chooser's cards are deliberately similar
   * (*"Create Single Order"* beside *"Create Orders by Recipients"*), and a partial match would pick whichever
   * came first — the same defect that once added the wrong product.
   *
   * Use it for a card or a cell. Prefer `clickButton` and `clickInSection` wherever a real button exists,
   * because a text match is weaker than a role match and should be the exception it is here.
   *
   * A selectable GRID ROW counts too: the one row with a cell reading exactly `caption` has its own radio or
   * checkbox ticked — that control is typically named by position (`Select Item 3`), not by the row's text.
   * True only when the control is then CHECKED; two matching rows, or a row that will not tick, answer false.
   */
  clickCard(caption: string): Promise<boolean>;

  /**
   * Type into a search box and SUBMIT it.
   *
   * Distinct from `fillField`, and the distinction is measured rather than tidy. `fillField` commits a value
   * the way a form needs — type, then blur — and a search box does not act on a blur: measured on a catalog
   * browser, the box held the full product name, with its clear button showing, while the list still offered
   * unrelated products. A search is typed and then SUBMITTED, which is a different act a person performs.
   *
   * Returns whether the control was found. Whether the results are the right ones is the caller's question,
   * and it must be answered by looking at the results — not by this returning true.
   */
  search(label: string, query: string): Promise<boolean>;

  /**
   * Tick a data grid's select-all and return HOW MANY ROWS ended up selected.
   *
   * ── Why the port had a hole here at all ──
   *
   * Every other click goes through `clickButton`, and `clickButton` — both its shadow-walker and its role
   * fallback — searches `button, a` and the button/link/tab roles. A checkbox is none of those, so it was
   * unreachable, and `isButtonVisible` answered `false` for one **by construction**.
   *
   * ── Why it returns a COUNT and not a boolean, which is the whole design ──
   *
   * Measured on this org's Locations grid: clicking the select-all selects every row, and the select-all's own
   * `isChecked()` stays **false** — its state is derived, so a boolean read off the control being clicked is a
   * lie in both directions. The rows are the fact. Returning their number lets a caller say *"3 of 3 locations
   * selected"* instead of *"the click worked"*, which is the difference between an assertion and a hope.
   *
   * `0` means nothing got selected — either the control is named differently or the grid refused. A caller
   * that expected rows must treat that as a failure and say so by name.
   */
  selectAllRows(selectAllName: string): Promise<number>;

  /**
   * Wait for a toast notification and return its text, or `null` if none arrived in time.
   *
   * ── Why this is a method and not "read the page afterwards" ──
   *
   * A Lightning toast is EPHEMERAL — it renders for a few seconds and removes itself. So the obvious
   * approach, act and then call `visibleText()`, misses it whenever the act took a moment, and misses
   * it *intermittently*, which is worse than missing it always.
   *
   * It has to be caught because on this kind of flow the toast is sometimes the only place a fact is
   * stated. Measured example: submitting for approval names the approval TIER in the toast and nowhere
   * else on the page — so a check that the computed margin routed to the expected tier can only be made
   * here. Arm this before the click that causes it.
   *
   * `null` rather than a throw, like every other "was it there" question in this port.
   */
  waitForToast(timeoutMs: number): Promise<string | null>;

  /**
   * All visible text currently on the page, redacted.
   *
   * Coarse on purpose. It is what a banner, a toast and a validation message assertion need, and each
   * of those is *"does the page say this"* — a question the page answers as a whole. A finer reader
   * would need selectors, and selectors are the thing this port refuses to accept from a step.
   */
  visibleText(): Promise<string>;

  /**
   * Is `status` the CURRENTLY SELECTED stage of a path/progress-indicator component on this page?
   *
   * ── Why this exists beside `visibleText`, for exactly this one fact ──
   *
   * Measured live: a Quote's own status path clearly showed "Draft" on screen — a screenshot proves
   * it, `title="Draft"` sits on the very element — and `visibleText()`'s page-wide text search still
   * missed it, inconsistently: the same unchanged page answered differently a few seconds apart. A
   * path component appears to re-render shortly after the record page loads, and `visibleText()` is
   * layout/render-state aware, so it can sample a brief in-between moment `getByText` and a raw
   * attribute read do not.
   *
   * So the CURRENT stage is read the stable way a path component itself declares it —
   * `aria-current="true"` on the selected stage, its `title` naming which one — rather than by
   * hunting for the string anywhere on the page. Polled for the same reason every other screen-read
   * here is: a render in progress is not an absence.
   *
   * The page-wide text read `visibleText()` does is tried on EVERY poll as well, not only when no
   * `aria-current` element exists — an org whose path component is marked up differently (`aria-current`
   * on another component, `"step"` instead of `"true"`, the `title` on a child) or that shows status some
   * other way entirely must not be told nothing is shown. The precise read is the fast path, never a
   * gate; the method is no stricter than the text search it replaced (PORTABILITY — an org-shape
   * assumption counts as verified after two orgs, and this one has been measured on one).
   */
  pathShows(status: string, timeoutMs: number): Promise<boolean>;

  /**
   * Attach a file through the next file chooser opened by clicking `trigger`.
   *
   * One method rather than "click" then "attach" because the chooser must be awaited BEFORE the click
   * that opens it; splitting them across two calls makes a race the caller cannot see.
   */
  uploadFile(trigger: string, filePath: string): Promise<boolean>;

  /**
   * Capture a screenshot and return its path, or `null` if it could not be taken.
   *
   * **Best-effort by contract, and it must be taken AFTER the page has rendered** (HARVEST #82). Both
   * halves are scars: a screenshot fired the instant a navigation resolves captures an empty grey
   * body, and an empty frame in a client deliverable is worse than no frame — while a step that FAILS
   * because its evidence failed reports the wrong defect. Hence `null`, and hence never throwing.
   */
  screenshot(label: string): Promise<string | null>;

  /**
   * Close the session and return the video's path if one was recorded.
   *
   * The video is finalised on close, so this is the only point at which its path exists. Idempotent —
   * a `finally` may call it after an error path already did.
   */
  close(): Promise<{ video: string | null; serverCalls?: ServerCallSummary }>;
}

/**
 * How a driver is obtained — the seam `rlm-app` composes at.
 *
 * A factory rather than a constructor because the runner receives an already-configured opener and
 * cannot reach the implementation's module. It is the same shape the write gate uses for the same
 * reason: the only way to get a live thing is to go through the one function that sets it up.
 */
export type BrowserDriverFactory = (
  options: BrowserSessionOptions,
) => Promise<BrowserDriver>;

/**
 * The page's server calls, summarised on close: where the full list was written (names, statuses and
 * timings only — never a body), how many there were, and one line per call that failed.
 */
export interface ServerCallSummary {
  path: string | null;
  total: number;
  failed: string[];
}

/**
 * The org did not honour the session: the browser landed on a login page.
 *
 * Declared HERE, in the port, because two tiers need to recognise it and may not import each other:
 * `rlm-ui-test` throws it (at open, and after every navigation), and `rlm-run` — same tier, sideways
 * import forbidden — must tell it apart from a step failure to classify the run as INTERRUPTED rather
 * than FAILED. A session that dies mid-run is a fact about infrastructure, not about the product, and
 * a report that paints it red trains people to ignore red.
 *
 * Carries the (redacted) landing URL and nothing else: no cookie, no token. Matched by `kind`, not by
 * `instanceof`, so two module instances of this class still agree.
 */
export class SessionRefusedError extends Error {
  readonly kind = "session-refused" as const;
  constructor(
    readonly landedUrl: string,
    /**
     * Set when the page was the platform's SCHEDULED MAINTENANCE interstitial rather than a login page.
     * Still a refusal of the session — nothing about the product was measured, so the run is INTERRUPTED —
     * but the cause and the remedy differ: no token is wrong, re-issuing one is pointless, and the run can
     * be retried after the window. ISO timestamps, when the page stated them.
     */
    readonly maintenance?: { start?: string; end?: string },
  ) {
    super(
      maintenance
        ? `the org is in scheduled maintenance — the browser landed on its maintenance page (${landedUrl})` +
            (maintenance.start || maintenance.end
              ? `; window ${maintenance.start ?? "?"} → ${maintenance.end ?? "?"} (UTC)` +
                (maintenance.end ? `. Retry after ${maintenance.end}.` : ".")
              : ". Retry once the org is back.")
        : `the org refused the session: the browser landed on a login page (${landedUrl}). ` +
            "The token the CLI holds may have been revoked or expired — `sf org display` would say.",
    );
    this.name = "SessionRefusedError";
  }
}

/** Duck-typed on purpose — see the class. */
export function isSessionRefused(e: unknown): e is SessionRefusedError {
  return typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "session-refused";
}
