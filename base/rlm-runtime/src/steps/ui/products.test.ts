// The UI products step, run WHOLE over a stand-in browser — no org, no real page, no real time.
//
// The stand-in models a catalog browser as a small state machine: which buttons are visible, what the page's
// text says, and what a click changes. Three shapes:
//
//   cart            `Add` fills a cart, `Save Quote` writes it — the shape this step always handled
//   cart-after-book the same, after a `Choose Price Book` dialog
//   commits-on-add  no `Save Quote` at all: each `Add` writes its line at once, `Close` ends, and the browser
//                   may ask to confirm leaving
//
// Every action the step takes is recorded in order, so a test asserts what was pressed — and what was NOT.
// Time is virtual (the step polls with real timeouts of up to minutes), advanced by a pump while the step runs.

import { strict as assert } from "node:assert";
import { mock, test } from "node:test";
import type { BrowserDriver } from "@rlm/contracts";
import type { FlowContext } from "../step";
import { chooseCatalog, uiStep5Products } from "./products";

type Shape = "cart" | "cart-after-book" | "commits-on-add";

interface Faults {
  /** `Add` beside the product cannot be clicked. */
  addNotClickable?: boolean;
  /** The control that ends the browser cannot be clicked. */
  closeNotClickable?: boolean;
  /** The browser stays open whatever is clicked. */
  staysOpen?: boolean;
  /** The "leave?" confirmation appears and its button cannot be clicked. */
  leaveNotClickable?: boolean;
}

interface CatalogOptions {
  asksToLeave?: boolean;
  faults?: Faults;
  /** `Save Quote` renders this long AFTER the browser's readiness button — a cart that looks, at first, like no cart. */
  saveQuoteAfterMs?: number;
  /** The "leave?" confirmation renders this long after `Close` was clicked. */
  leaveAfterMs?: number;
  /** The counter the open browser shows; the default is the shape's own. `null` shows none. */
  counter?: string | null;
  /** The confirmation COVERS the browser: from the click on `Close`, none of the browser's controls is visible. */
  leaveCoversCatalog?: boolean;
  /** After a click on `Continue` that succeeds, the confirmation stays on screen this long — or `"forever"`. */
  leaveLingers?: number | "forever";
  /** The browser closes this long after the click that ends it, instead of at once. */
  closesAfterMs?: number;
  /** After `Save` on the price book dialog, the dialog stays painted this long; only then does the browser come up. */
  bookLingersMs?: number;
}

function catalog(shape: Shape, opts: CatalogOptions = {}) {
  const faults = opts.faults ?? {};
  const did: string[] = [];
  /** When `Close` was clicked and when the step next left the page — in the run's (virtual) time. */
  const times = { closeClickedAt: 0, leftAt: 0 };
  const state = { bookDialog: false, bookGoneAt: Infinity, open: false, openedAt: 0, leaveDialog: false, leaveAt: 0, leaveGoneAt: Infinity, closeAt: Infinity, cart: 0, lines: 0 };
  /** Time passes for the stand-in too: a lingering confirmation goes away, a slow browser closes. */
  const settle = (): void => {
    if (state.bookDialog && Date.now() >= state.bookGoneAt) {
      state.bookDialog = false;
      open();
    }
    if (state.leaveDialog && Date.now() >= state.leaveGoneAt) {
      state.leaveDialog = false;
      state.open = false;
    }
    if (state.open && Date.now() >= state.closeAt) state.open = false;
  };
  const hasSave = shape !== "commits-on-add";
  const open = (): void => {
    state.open = true;
    state.openedAt = Date.now();
  };
  /** The browser's own controls can be seen: it is open and nothing covers it. */
  const controlsShown = (): boolean => state.open && !(opts.leaveCoversCatalog && state.leaveDialog);
  const saveShown = (): boolean => hasSave && controlsShown() && Date.now() >= state.openedAt + (opts.saveQuoteAfterMs ?? 0);
  const leaveShown = (): boolean => state.leaveDialog && Date.now() >= state.leaveAt;
  const counterLabel = opts.counter === undefined ? (hasSave ? "New Quote Line Items" : "View Quote Lines") : opts.counter;
  const close = (): void => {
    if (faults.staysOpen) return;
    if (opts.closesAfterMs) state.closeAt = Date.now() + opts.closesAfterMs;
    else state.open = false;
  };

  const browser = {
    goto: async (path: string) => {
      did.push(`goto ${path}`);
      if (times.closeClickedAt && !times.leftAt) times.leftAt = Date.now();
    },
    screenshot: async () => null,
    waitForButton: async (name: string) => {
      return { appeared: name === "Browse Catalogs" || name === "Reprice All", waitedMs: 0 };
    },
    isButtonVisible: async (name: string) => {
      settle();
      if (name === "Continue") return leaveShown();
      if (name === "Save Quote") return saveShown();
      return controlsShown() && name === "Add Selection to Quote";
    },
    visibleText: async () =>
      [
        state.bookDialog ? "Choose Price Book" : "",
        controlsShown() && counterLabel ? `${counterLabel} (${hasSave ? state.cart : state.lines})` : "",
      ].join(" "),
    clickButton: async (name: string) => {
      did.push(`click ${name}`);
      switch (name) {
        case "Browse Catalogs":
          if (shape === "cart") open();
          else state.bookDialog = true;
          return true;
        case "Save": // the price book dialog
          if (!state.bookDialog) return false;
          if (opts.bookLingersMs) {
            state.bookGoneAt = Date.now() + opts.bookLingersMs;
            return true;
          }
          state.bookDialog = false;
          open();
          return true;
        case "Save Quote":
          if (!saveShown()) return false;
          state.lines += state.cart;
          state.cart = 0;
          close();
          return true;
        case "Cancel and close":
          if (!hasSave) return false;
          close();
          return true;
        case "Close":
          if (hasSave || faults.closeNotClickable) return false;
          times.closeClickedAt = Date.now();
          if (opts.asksToLeave) {
            state.leaveDialog = true;
            state.leaveAt = Date.now() + (opts.leaveAfterMs ?? 0);
          } else close();
          return true;
        case "Continue":
          if (!leaveShown() || faults.leaveNotClickable) return false;
          // The click is MADE. Whether the dialog goes away is another matter.
          if (opts.leaveLingers === "forever") return true;
          if (opts.leaveLingers) {
            state.leaveGoneAt = Date.now() + opts.leaveLingers;
            return true;
          }
          state.leaveDialog = false;
          close();
          return true;
        case "Reprice All":
        case "Category One":
          return true;
        default:
          return false;
      }
    },
    selectOption: async (label: string) => label === "Catalog",
    clickCard: async () => false,
    optionsOf: async () => [],
    search: async () => true,
    fillField: async () => true,
    clickInSection: async (section: string, caption: string) => {
      did.push(`in "${section}" click ${caption}`);
      if (caption !== "Add" || faults.addNotClickable) return false;
      if (hasSave) state.cart += 1;
      else state.lines += 1; // written to the quote at once
      return true;
    },
    disabledInSection: async () => false,
  };

  const session = {
    queryRows: async (soql: string) => {
      if (/FROM QuoteLineItem/.test(soql)) return Array.from({ length: state.lines }, (_, i) => ({ Id: `0QL${i}` }));
      if (/FROM ProductCategoryProduct WHERE ProductId/.test(soql)) {
        return [{ ProductCategory: { Name: "Category One", Catalog: { Name: "Main Catalog" } } }];
      }
      if (/SELECT Name FROM Product2/.test(soql)) return [{ Name: "Product Alpha" }];
      if (/FROM Product2 WHERE Name/.test(soql)) return [{ Id: "01tA", ProductCode: "ALPHA" }];
      if (/FROM ProductCatalog WHERE Name/.test(soql)) return [{ Id: "0ZSA" }];
      throw new Error(`an unexpected read: ${soql}`);
    },
    queryChildren: async () => Array.from({ length: state.lines }, (_, i) => ({ Id: `0QL${i}` })),
    // The step records the lines it added (the delete guard needs them in the ledger).
    recordPlatformCreated: () => {},
  };

  const logs: string[] = [];
  const f = {
    browser: browser as unknown as BrowserDriver,
    session: session as unknown as FlowContext["session"],
    method: "UI",
    scenario: { products: [{ productId: "01tA", pricebookEntryId: "01uA", code: "ALPHA" }] },
    produced: { quoteId: "0Q0" } as Record<string, unknown>,
    log: (line: string) => void logs.push(line),
  } as unknown as FlowContext;
  return { f, did, state, logs, times };
}

/** Run the step with virtual time: the pump advances the clock while the step waits. */
async function run(f: FlowContext): Promise<{ error?: Error }> {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    let settled = false;
    const outcome = uiStep5Products.run!(f).then(
      () => ({}),
      (e: Error) => ({ error: e }),
    );
    void outcome.then(() => (settled = true));
    for (let i = 0; !settled && i < 5_000; i++) {
      mock.timers.tick(500);
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(settled, "the step ended");
    return await outcome;
  } finally {
    mock.timers.reset();
  }
}

/** The clicks alone, without navigation — what a person would have pressed. */
const pressed = (did: string[]): string[] => did.filter((d) => !d.startsWith("goto "));

// ══ The shapes this step always handled — the controls for the change ══

test("products (UI) — a cart: Add fills it, Save Quote writes it; nothing of the third shape is pressed", async () => {
  const c = catalog("cart");
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(pressed(c.did), [
    "click Browse Catalogs",
    "click Category One",
    'in "Product Alpha" click Add',
    "click Save Quote",
    "click Reprice All",
  ]);
  assert.deepEqual(c.f.produced["lineIds"], ["0QL0"]);
  assert.ok(c.logs.some((l) => /fills a cart that "Save Quote" writes · counter "New Quote Line Items"/.test(l)));
});

test("products (UI) — a cart behind a price book dialog: the dialog is answered, then the same", async () => {
  const c = catalog("cart-after-book");
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(pressed(c.did), [
    "click Browse Catalogs",
    "click Save",
    "click Category One",
    'in "Product Alpha" click Add',
    "click Save Quote",
    "click Reprice All",
  ]);
  assert.deepEqual(c.f.produced["lineIds"], ["0QL0"]);
});

test("products (UI) — the price book dialog stays painted for a few polls after Save: the step waits for what comes after it", async () => {
  const c = catalog("cart-after-book", { bookLingersMs: 2_000 });
  assert.equal((await run(c.f)).error, undefined, "a dialog still closing is not 'the catalog browser did not open'");
  assert.deepEqual(pressed(c.did), [
    "click Browse Catalogs",
    "click Save",
    "click Category One",
    'in "Product Alpha" click Add',
    "click Save Quote",
    "click Reprice All",
  ]);
});

// ══ The third shape: no Save Quote — each Add writes its line, Close ends ══

test("products (UI) — commits-on-add: recognised with NO Save Quote; Close ends it, and Save Quote is never pressed", async () => {
  const c = catalog("commits-on-add");
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(pressed(c.did), [
    "click Browse Catalogs",
    "click Save",
    "click Category One",
    'in "Product Alpha" click Add',
    "click Close",
    "click Reprice All",
  ]);
  assert.deepEqual(c.f.produced["lineIds"], ["0QL0"], "the line the Add wrote is the line the step reports");
  assert.ok(c.logs.some((l) => /no "Save Quote": each "Add" writes its line to the quote at once · counter "View Quote Lines"/.test(l)));
});

test("products (UI) — commits-on-add that asks to confirm leaving: the confirmation is answered", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true });
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(pressed(c.did).slice(-3), ["click Close", "click Continue", "click Reprice All"]);
  assert.equal(c.state.open, false);
  assert.ok(c.logs.some((l) => /asked to confirm leaving the transaction; answering "Continue"/.test(l)));
});

test("products (UI) — commits-on-add that does NOT ask: no confirmation is pressed", async () => {
  const c = catalog("commits-on-add");
  await run(c.f);
  assert.ok(!c.did.includes("click Continue"));
});

// ══ What goes wrong, by name ══

test("products (UI) — commits-on-add: an Add that cannot be clicked ends the step, and nothing is closed", async () => {
  const c = catalog("commits-on-add", { faults: { addNotClickable: true } });
  assert.match((await run(c.f)).error?.message ?? "", /no "Add" button inside a row for "Product Alpha"/);
  assert.ok(!c.did.includes("click Close"));
  assert.equal(c.state.lines, 0);
});

test("products (UI) — commits-on-add: a Close that cannot be clicked is reported as that, without 'nothing was written'", async () => {
  const c = catalog("commits-on-add", { faults: { closeNotClickable: true } });
  const message = (await run(c.f)).error?.message ?? "";
  assert.match(message, /"Close" could not be clicked$/);
  assert.doesNotMatch(message, /nothing was written/, "the line WAS written — each Add commits");
});

test("products (UI) — commits-on-add: the confirmation appears and cannot be answered", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, faults: { leaveNotClickable: true } });
  assert.match((await run(c.f)).error?.message ?? "", /asked to confirm leaving and "Continue" could not be clicked/);
});

test("products (UI) — commits-on-add: a browser still open after Close is an error, not a finished step", async () => {
  const c = catalog("commits-on-add", { faults: { staysOpen: true } });
  const message = (await run(c.f)).error?.message ?? "";
  assert.match(message, /"Close" was clicked but the catalog browser is still open/);
  assert.doesNotMatch(message, /the save was refused/);
  assert.equal(c.f.produced["lineIds"], undefined);
});

test("products (UI) — a cart: a browser still open after Save Quote says the save was refused (the control)", async () => {
  const c = catalog("cart", { faults: { staysOpen: true } });
  assert.match((await run(c.f)).error?.message ?? "", /"Save Quote" was clicked but the catalog browser is still open.*the save was refused/);
});

// ══ Which shape it is, is decided on evidence — never on one glance ══

test("products (UI) — a cart whose Save Quote renders AFTER the readiness button is still a cart: it is saved, not closed", async () => {
  // The readiness button is common to every shape. One look at "is there a Save Quote" right after it would take
  // this cart for a browser that commits on Add, press Close, and lose the cart.
  const c = catalog("cart", { saveQuoteAfterMs: 4_000 });
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(pressed(c.did).slice(-3), ['in "Product Alpha" click Add', "click Save Quote", "click Reprice All"]);
  assert.ok(!c.did.includes("click Close"));
  assert.deepEqual(c.f.produced["lineIds"], ["0QL0"], "the line that was added is on the quote");
});

test("products (UI) — no Save Quote and no counter of a browser that commits on Add: REFUSED by name, nothing added", async () => {
  const c = catalog("commits-on-add", { counter: null });
  const message = (await run(c.f)).error?.message ?? "";
  assert.match(message, /which kind it is cannot be told — no "Save Quote" appeared within 15000 ms.*no "View Quote Lines \(N\)" counter.*Nothing was added/);
  assert.ok(!c.did.some((d) => d.includes("click Add") || d === "click Close"));
});

test("products (UI) — commits-on-add under a caption the scenario declares for THAT counter is recognised", async () => {
  const c = catalog("commits-on-add", { counter: "Lines On Quote" });
  (c.f.scenario as Record<string, unknown>)["catalogLinesCounterLabel"] = "Lines On Quote";
  assert.equal((await run(c.f)).error, undefined);
  assert.ok(c.did.includes("click Close"));
});

test("products (UI) — a cart that DECLARES its pending counter and renders Save Quote after the window is refused before any Add — never closed", async () => {
  // `catalogPendingLabel` names the counter of lines waiting to be SAVED. Declaring it says how this org words a
  // cart's counter; it is not evidence of a browser that has no cart.
  const c = catalog("cart", { saveQuoteAfterMs: 16_000 });
  (c.f.scenario as Record<string, unknown>)["catalogPendingLabel"] = "New Quote Line Items";
  const message = (await run(c.f)).error?.message ?? "";
  assert.match(message, /which kind it is cannot be told/);
  assert.ok(!c.did.some((d) => d.includes("click Add") || d === "click Close"), "nothing was added and nothing closed");
});

// ══ The confirmation is watched for as long as the browser is open — not for a few seconds of it ══

test("products (UI) — the confirmation appears LATE, well inside the time the browser may take to close: it is answered", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveAfterMs: 7_000 });
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(pressed(c.did).slice(-3), ["click Close", "click Continue", "click Reprice All"]);
  assert.equal(c.state.open, false);
});

test("products (UI) — the late confirmation cannot be answered: reported as that, not as 'still open'", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveAfterMs: 7_000, faults: { leaveNotClickable: true } });
  assert.match((await run(c.f)).error?.message ?? "", /asked to confirm leaving and "Continue" could not be clicked/);
});

test("products (UI) — a browser that closes at once, with no confirmation, is not made to wait for one", async () => {
  const c = catalog("commits-on-add");
  await run(c.f);
  const closeAt = c.did.indexOf("click Close");
  assert.deepEqual(c.did.slice(closeAt, closeAt + 2).map((d) => d.replace(/^goto .*/, "goto")), ["click Close", "goto"]);
  assert.ok(!c.did.includes("click Continue"));
});

// ══ A confirmation that COVERS the browser — its controls gone is not the browser closed ══

test("products (UI) — the confirmation covers the browser at once: it is answered BEFORE the step goes on", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveCoversCatalog: true });
  assert.equal((await run(c.f)).error, undefined);
  const after = c.did.slice(c.did.indexOf("click Close")).map((d) => d.replace(/^goto .*/, "goto"));
  assert.deepEqual(after.slice(0, 3), ["click Close", "click Continue", "goto"], "Continue comes before the page is left");
  assert.equal(c.state.leaveDialog, false);
});

test("products (UI) — the covering confirmation cannot be answered: the step ends in that error, it does not go on", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveCoversCatalog: true, faults: { leaveNotClickable: true } });
  assert.match((await run(c.f)).error?.message ?? "", /asked to confirm leaving and "Continue" could not be clicked/);
  assert.equal(c.f.produced["lineIds"], undefined);
});

test("products (UI) — the controls disappear and the confirmation paints a moment LATER: still answered", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveCoversCatalog: true, leaveAfterMs: 1_500 });
  assert.equal((await run(c.f)).error, undefined);
  assert.ok(c.did.includes("click Continue"));
  assert.equal(c.state.leaveDialog, false);
});

// ══ A click on Continue is a click SENT — the browser is closed only when that is seen ══

/** What the step did from its click on Close on, navigation reduced to the word. */
const fromClose = (did: string[]): string[] => did.slice(did.indexOf("click Close")).map((d) => d.replace(/^goto .*/, "goto"));

test("products (UI) — Continue is clicked and the covering confirmation never goes away: an error — the step does NOT go on", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveCoversCatalog: true, leaveLingers: "forever" });
  assert.match((await run(c.f)).error?.message ?? "", /"Continue" was clicked, but the catalog is still asking to confirm leaving after 25000 ms/);
  assert.deepEqual(fromClose(c.did), ["click Close", "click Continue"], "clicked once, and no navigation after it");
  assert.equal(c.f.produced["lineIds"], undefined);
});

test("products (UI) — Continue is clicked and the confirmation goes away LATER: the step waits for that, then goes on", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveCoversCatalog: true, leaveLingers: 8_000 });
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(fromClose(c.did).slice(0, 3), ["click Close", "click Continue", "goto"]);
  assert.equal(c.state.leaveDialog, false, "it had gone before the step left the page");
});

test("products (UI) — the same without covering: Continue clicked, dialog lingers over a visible browser, then both go", async () => {
  const c = catalog("commits-on-add", { asksToLeave: true, leaveLingers: 8_000 });
  assert.equal((await run(c.f)).error, undefined);
  assert.equal(c.did.filter((d) => d === "click Continue").length, 1, "answered once, not once per turn");
});

test("products (UI) — the controls vanish just before the deadline: the grace still runs to its end, then closed", async () => {
  // 24.5 s of a 25 s budget. The deadline must not cut the grace short and call "no controls" a closed browser
  // before the time a confirmation could still paint has passed — nor call a browser that did close an error.
  const c = catalog("commits-on-add", { closesAfterMs: 24_500 });
  assert.equal((await run(c.f)).error, undefined);
  assert.deepEqual(fromClose(c.did).slice(0, 2), ["click Close", "goto"]);
  assert.ok(c.times.leftAt - c.times.closeClickedAt >= 24_500 + 3_000, "the page is left only after the full grace");
});

test("products (UI) — a browser that closes at once still waits out the grace before the page is left", async () => {
  const c = catalog("commits-on-add");
  assert.equal((await run(c.f)).error, undefined);
  assert.ok(c.times.leftAt - c.times.closeClickedAt >= 3_000);
});

test("products (UI) — LIMIT, pinned: a covering confirmation that paints after the grace is not seen", async () => {
  // Nothing on the page distinguishes "closed" from "covered, dialog not painted yet" during those seconds. The
  // grace is how long the step looks; a dialog later than that is beyond it. Pinned so the limit is a known one.
  const c = catalog("commits-on-add", { asksToLeave: true, leaveCoversCatalog: true, leaveAfterMs: 5_000 });
  assert.equal((await run(c.f)).error, undefined);
  assert.ok(!c.did.includes("click Continue"));
});

// ══════════════════════════════════════════════════════════
// ── What "Browse Catalogs" opened — four answers, four diagnoses ──
// ══════════════════════════════════════════════════════════
//
// Two live runs were reported as "the catalog browser did not open" while something HAD opened: a catalog
// chooser (`All Catalogs`, a radio row per catalog, `Next`) and the org's own `Unable to browse catalogs` dialog.
// A scripted browser plays each screen; the step must name the one it saw.

type Screen = "quote" | "chooser" | "refused" | "nothing" | "browser" | "stuck-after-next";

function scriptedBrowser(opens: Exclude<Screen, "quote" | "browser"> | "browser", catalogs = ["Hardware", "Software", "Services"]) {
  let screen: Screen = "quote";
  let picked: string | undefined;
  const did: string[] = [];
  const browser = {
    screenshot: async (label: string) => (did.push(`shot:${label}`), null),
    goto: async () => true,
    waitForButton: async () => ({ appeared: true }),
    clickButton: async (caption: string) => {
      did.push(`click:${caption}`);
      if (caption === "Browse Catalogs" && screen === "quote") return (screen = opens === "browser" ? "browser" : opens), true;
      if (caption === "Next" && screen === "chooser" && picked) return (screen = catalogs.includes("STUCK") ? "stuck-after-next" : "browser"), true;
      return false;
    },
    isButtonVisible: async (caption: string) =>
      // A cart: once the browser is up its `Save Quote` is there too, so the shape is read at once.
      (screen === "browser" && (caption === "Add Selection to Quote" || caption === "Save Quote")) || (screen === "chooser" && caption === "Next"),
    visibleText: async () =>
      screen === "refused"
        ? "Sales Home Quotes Unable to browse catalogs It looks like you don't have any catalogs to display. Please check if you have access to existing catalogs. Close"
        : screen === "chooser"
          ? `All Catalogs ${catalogs.length} of ${catalogs.length} items ${catalogs.join(" ")} Next`
          : "Quote Q-1 Lines Details Related",
    selectOption: async () => false,
    optionsOf: async () => [],
    clickCard: async (name: string) => {
      did.push(`card:${name}`);
      if (screen !== "chooser" || !catalogs.includes(name)) return false;
      picked = name;
      return true;
    },
    // The sentinel: reaching the product search means the opening and the catalog choice were both passed.
    search: async () => (did.push("search"), false),
  };
  return { browser, did };
}

function stepContext(browser: unknown, catalogRows: Array<[catalog: string, category: string]>, scenario: Record<string, unknown> = {}) {
  return {
    method: "UI",
    produced: { quoteId: "0Q0OURS" },
    scenario: { catalogOpenMs: 50, products: [{ productId: "01tP", code: "P-1" }], ...scenario },
    browser,
    session: {
      queryChildren: async () => [],
      recordPlatformCreated: () => {},
      queryRows: async (soql: string) => {
        if (soql.startsWith("SELECT Name FROM Product2")) return [{ Name: "Widget" }];
        if (soql.includes("FROM ProductCategoryProduct WHERE ProductId")) {
          return catalogRows.map(([c, cat]) => ({ ProductCategory: { Name: cat, Catalog: { Name: c } } }));
        }
        if (soql.startsWith("SELECT Id, ProductCode FROM Product2")) return [{ Id: "01tP", ProductCode: "P-1" }];
        if (soql.startsWith("SELECT Id FROM ProductCatalog")) return [{ Id: "0ZSONE" }];
        throw new Error(`unexpected SOQL ${soql}`);
      },
    },
  } as unknown as FlowContext;
}

test("Browse Catalogs → the org's REFUSAL dialog is an access finding, quoting the org — not 'did not open'", async () => {
  const { browser, did } = scriptedBrowser("refused");
  await assert.rejects(
    () => uiStep5Products.run(stepContext(browser, [["Hardware", "Phones"]])),
    (e: Error) => {
      assert.match(e.message, /the org refused to browse catalogs — its own dialog says: "Unable to browse catalogs It looks like you don't have any catalogs/);
      assert.match(e.message, /the user's catalog access on this org/);
      assert.doesNotMatch(e.message, /did not open/);
      return true;
    },
  );
  assert.ok(did.includes("shot:products-catalog-access-refused"));
});

test("Browse Catalogs → NOTHING opened is still reported as such, naming all three things it looked for", async () => {
  const { browser, did } = scriptedBrowser("nothing");
  await assert.rejects(
    () => uiStep5Products.run(stepContext(browser, [["Hardware", "Phones"]])),
    /nothing it can open appeared — not the catalog browser .* not a catalog chooser \("Next"\), not the org's "Unable to browse catalogs" dialog\. The catalog browser did not open/,
  );
  assert.ok(did.includes("shot:products-catalog-never-opened"));
});

test("Browse Catalogs → a CHOOSER: the catalog read from the org is ticked, Next pressed, and the browser reached", async () => {
  const { browser, did } = scriptedBrowser("chooser");
  // Reaching the search box is past the opening AND the catalog choice; the scripted search then refuses.
  await assert.rejects(() => uiStep5Products.run(stepContext(browser, [["Hardware", "Phones"]])), /no field labelled "Search for products"/);
  assert.deepEqual(did.filter((d) => d.startsWith("card:") || d === "click:Next" || d === "search"), ["card:Hardware", "click:Next", "search"]);
});

test("Browse Catalogs → chooser answered but the browser never came: its own failure, not a missing search box", async () => {
  const { browser } = scriptedBrowser("chooser", ["Hardware", "STUCK"]);
  await assert.rejects(
    () => uiStep5Products.run(stepContext(browser, [["Hardware", "Phones"]])),
    /chose catalog "Hardware" in the chooser and pressed "Next", but the catalog browser .* did not appear/,
  );
});

test("Browse Catalogs → a product offered through TWO catalogs is refused before anything is ticked", async () => {
  const { browser, did } = scriptedBrowser("chooser");
  await assert.rejects(
    () => uiStep5Products.run(stepContext(browser, [["Software", "Lines"], ["Hardware", "Phones"]])),
    /offered through 2 catalogs \(Hardware, Software\) — which one to browse is a choice, not a fact the org settles/,
  );
  assert.equal(did.some((d) => d.startsWith("card:")), false, "no catalog is guessed");
});

test("chooseCatalog — one catalog wins outright; several need the scenario to name one; categories sorted", () => {
  assert.deepEqual(chooseCatalog([{ catalog: "Hardware", category: "Z" }, { catalog: "Hardware", category: "A" }]), { catalog: "Hardware", category: "A" });
  assert.deepEqual(chooseCatalog([{ catalog: "Hardware", category: "A" }, { catalog: "Software", category: "B" }], "Software"), { catalog: "Software", category: "B" });
  assert.match((chooseCatalog([{ catalog: "Hardware", category: "A" }, { catalog: "Software", category: "B" }], "NEXT") as { refusal: string }).refusal, /scenario.catalog "NEXT" is not one of them/);
  assert.equal(chooseCatalog([]), null);
});
