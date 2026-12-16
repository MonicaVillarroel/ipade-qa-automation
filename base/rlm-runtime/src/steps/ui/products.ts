// ══════════════════════════════════════════════════════════
// ── Step 5 through the UI — the product on the quote ───────
// ══════════════════════════════════════════════════════════
//
// The reference flow's step 5 is "CPQ product configuration". Here it is a person selecting the locations,
// adding a product in the Lines grid, and letting the platform price it.
//
// ── Everything below is reused, and that is the point ──
//
// The scenarios are parts of ONE end-to-end flow, so what already exists is reused rather than reinvented.
// This step therefore invents nothing it can borrow:
//
// | it needs | it reuses |
// |---|---|
// | which product, at which price, on which selling model | the SAME `scenario.products`, chosen by `selectProducts` from a capture |
// | did the lines arrive correctly | `verifyProducts` — the API step's own verification, unchanged |
// | type into a lookup and pick a record | `selectLookup`, which already clicks the control first, types instead of filling, excludes the platform's action rows and retries the asynchronous search index |
// | the quote's own total | `GrandTotal ?? TotalPrice`, the fallback `orders.ts` already uses |
// | tick the locations' checkboxes | `selectAllRows`, the grid select-all the port already drives |
//
// So this step adds no port method of its own. (A line here claimed `setCheckbox` was "the only genuinely
// new instrument"; there is no such method anywhere in `base/` and never was — the select-all above is what
// ticks the boxes. Corrected 2026-09-04 rather than left, because a comment naming an instrument that does
// not exist sends the next reader looking for it.)
//
// ── The locations' checkboxes belong HERE, not in step 3 ──
//
// Found while walking the flow: the locations were uploaded but their CHECKBOXES were never ticked. Once they
// are, every product added afterwards applies to all three of them — which is the behaviour the cart depends
// on, and it is invisible until the boxes are checked.
//
// So ticking them is not part of ADDING locations — it is how a person tells the cart which recipients the
// product applies to, which is exactly what the API door expresses by passing `recipientIds` into
// `placeProducts`. Putting it in step 3 would make that step do half of this one's job, and would leave the
// two executors describing different steps while claiming `method` only swaps labels.
//
// ── The product is added through the CATALOG, not the grid — the owner, 2026-07-31 ──
//
// The Lines grid has an `Add Product` cell editor, and it was the first thing tried. It is a fight: the cell
// is not reachable as a button, the input appears only while the cell has focus, and the `+` on the empty row
// carries no accessible name that names what it does. The header button — Browse Catalogs — is the route
// instead, and it is not merely easier: it is the one a person uses.
//
// Measured on a live quote, and every control below is an ORDINARY one this port already drives:
//
//   [Browse Catalogs]                                   the header button, opens a modal
//     ℹ "Select locations or recipient group for dependent products. Manage"
//     Catalog: <name>                          ✎ New Quote Line Items (0)
//     combobox "Catalog"                       🔍 "Search for products"
//     Categories │ ☐ All Products              [ Add Selection to Quote ]
//               │ ☐ <product>   USD 50   ⊖ spinbutton "Quantity" ⊕   [Configure]  [Add]
//                                                      [ Save Quote ]
//
// So the whole act is: pick the catalog → search → `Add` → `Save Quote`. No new port method was needed for
// any of it, which is the difference between this route and the grid.
//
// ── Which catalog: READ, never assumed ──
//
// The search is scoped to the SELECTED catalog and says so — *"We couldn't find any matches for … in this
// catalog"* — and this org offers sixteen. So the step reads the product's catalog out of the org
// (`ProductCategoryProduct → ProductCategory.Catalog.Name`) and chooses it in the picker. Hard rule #2: a
// catalog name in code or config would be a fact about one org, and the chosen product comes from a capture
// by ROLE, so nothing can know in advance which catalog it lands in.
//
// ── The act has TWO platform shapes, and the drawing above is only one of them ──
//
// Everything above was measured on ONE org, and a second org answers this act differently — which is the
// (c) failure mode `docs/PORTABILITY.md` exists for: not a wrong value, a wrong SHAPE. The normative
// description of the other shape is the RLM foundation's own end-to-end suite
// (`Add Products Via Browse Catalogs`, release 262), which is as close to an out-of-the-box statement of
// this act as exists. It disagrees with the first shape in three places:
//
//   | act | shape A — measured 2026-07-31 | shape B — the foundation's OOTB flow |
//   |---|---|---|
//   | reach the button | a HIGHLIGHTS-PANEL action, so tab-independent | the same action, but it navigates to the quote FIRST, unconditionally |
//   | after the click  | the catalog browser opens | a `Choose Price Book` modal can come first, and must be saved |
//   | choose a catalog | a combobox of the org's catalogs | a RADIO datatable of all catalogs, then `Next` |
//
// A third org (measured 2026-10-13) answers a third way: `Choose Price Book` first (shape B), then a modal
// titled `Catalog: <name>` with a `Catalog` combobox (shape A's picker), a counter reading `View Quote Lines
// (N)`, and NO `Save Quote` at all — `Add` writes the line to the quote at once, and `Close` ends the act.
// Call it shape C; the readiness signal is `Add Selection to Quote`, which all three render.
//
// So neither shape is "the" shape, and a step that knows one is portable only by luck. Each act below
// therefore DETECTS which one it is looking at and says which one answered — read, never assume
// (hard rule #2). What is common to both is the ordering, and that is what the step encodes.
//
// Two facts about the button itself, worth keeping because they are what makes it findable:
// it carries `name="BrowseCatalog"` — SINGULAR, and it is the action's API name, not its caption — while
// the caption a person reads is plural. This port matches the CAPTION (aria-label → title → text), so the
// plural is the default here and the singular belongs in a scenario override if an org ever renders it.
// The action is also visibility-ruled on some pages (`Status = Draft` measured on one), and it can be
// pushed into the ▾ overflow when the page's `numVisibleActions` is smaller than its position — measured
// 5th of 7 with a budget of 5 on one org, 1st of 6 with a budget of 4 on another. Both of those make the
// button ABSENT rather than merely slow, so the refusal below names them: an overflow click is NOT
// implemented, because nothing here has ever seen it fire and this project does not ship branches it
// cannot show working.

import { sleep } from "@rlm/infra";
import { scenarioOf } from "../standard";
import { verifyProducts, type AttributeValue } from "../../products";
import type { ChainCheck } from "../../quote-chain";
import { NAVIGATION_PARAMS, recordPath, requireBrowser } from "./browser";
import { composeParams } from "../contract";
import { caption, FIELD, LOGICAL } from "../declared";
import { action, pendingCountText, shoot, waitForChildCount, waitForTextGone } from "./evidence";
import { openLocationsTab } from "./locations";
import { required, type FlowContext, type FlowStep } from "../step";

/**
 * The grid must render before its select-all, its empty row, or its TOOLBAR can be reached.
 *
 * The toolbar is the same wait and deliberately not a second constant: the line editor is an LWC that fetches
 * the transaction before it paints `Browse Catalogs` and `Reprice All`, so both of those are "the grid is
 * ready" questions wearing different captions.
 */
const GRID_READY_MS = 25_000;
/**
 * How long the catalog may take to acknowledge an add.
 *
 * A round trip, not a repaint: the modal's pending counter moves once the platform has accepted the product.
 */
const ADD_ACK_MS = 30_000;
/**
 * How long "Save & Exit" may take to persist a configured line and close its own panel.
 *
 * A round trip, not a repaint — this file's own header names the mechanism: the click writes the line
 * to the ORG directly, separate from the catalog's pending-cart counter. Measured flaking under a
 * heavier session (several products already configured in the same browser, a watched/headed run
 * several products deep): `GRID_READY_MS` is tuned for the grid's own paint, and reusing it for a
 * persist call was too tight.
 */
const CONFIGURE_SAVE_MS = 40_000;
/**
 * How long the platform may take to write the lines.
 *
 * A line is created by the grid asynchronously, so readiness is read from the ORG — the same division step 3
 * settled: the org answers "are the rows there" exactly, the screen answers "what does a person see".
 */
const LINES_MS = 90_000;
/**
 * How long a `Save Quote` button is waited for before the browser is taken to be one without it. The window
 * exists because that button is not the readiness signal — it may render after the one that is.
 */
const SHAPE_SETTLE_MS = 15_000;
/**
 * How long a catalog browser that commits on Add must stay down, with no confirmation showing, before it is
 * taken for closed — a confirmation can paint a moment after the controls behind it are gone.
 */
const LEAVE_GRACE_MS = 3_000;
/** The counter a catalog browser shows when each `Add` writes its line at once — that shape's own landmark. */
const COMMITS_ON_ADD_COUNTER = "View Quote Lines";

/** `Subtotal  USD 150.00` / `Grand Total  USD 100.00` — the summary strip prints a currency and an amount. */
const MONEY_AFTER = (label: string): RegExp =>
  new RegExp(`${label}\\s*\\n?\\s*([A-Z]{3})?\\s*\\$?\\s*([\\d,]+\\.\\d{2})`);

/**
 * What the CATALOG says, not what the top of the page says.
 *
 * `visibleText()` starts at the document's beginning, and in Lightning that is a hundred words of
 * navigation chrome — an app launcher, every nav item, every list link. A failure inside the catalog
 * browser therefore printed `Skip to Navigation … Home … Opportunities List …` and stopped, while the
 * sentence that explained the failure sat further down the same page.
 *
 * Measured, and the cost was real: the catalog reported *"No products to show. If products and prices are
 * configured, you may need to refresh your Decision Tables"* — the org telling us exactly why, in its own
 * words — and the step's error showed the navigation bar instead. A step that has the answer on screen and
 * reports the chrome has turned a diagnosis into a guessing game.
 *
 * So the window is anchored on a landmark INSIDE the browser and falls back to the head only when no
 * landmark is found, because a fallback that silently reports nothing is worse than one that reports the
 * wrong region and says so by looking wrong.
 */
function catalogSays(shown: string, ...landmarks: string[]): string {
  const flat = shown.replace(/\s+/g, " ");
  for (const mark of landmarks) {
    const at = flat.indexOf(mark);
    if (at >= 0) return flat.slice(at, at + 400);
  }
  return `(no catalog landmark on the page) ${flat.slice(0, 200)}`;
}

/** The UI work of step 5. The lines it adds are not recorded in the ledger — see `uiStep5Products.run`. */
async function addProductsThroughUi(f: FlowContext): Promise<void> {
  const browser = requireBrowser(f, "5");
  const s = scenarioOf(f);
  const products = s.products ?? [];
  const quoteId = required<string>(f, "quoteId");
  const recipientIds = Array.isArray(f.produced["recipientIds"])
    ? (f.produced["recipientIds"] as string[])
    : [];

  const linesTab = (f.scenario["linesTabCaption"] as string | undefined) ?? "Lines";
  const repriceCaption = (f.scenario["repriceCaption"] as string | undefined) ?? "Reprice All";

  // ── Act 1: tick the locations, so the product lands on every one of them ──
  if (recipientIds.length) {
    const locationsTab = (f.scenario["locationsTabCaption"] as string | undefined) ?? "Locations";
    const selectAll = (f.scenario["gridSelectAllCaption"] as string | undefined) ?? "All";
    const uploadCaption =
      (f.scenario["locationsUploadCaption"] as string | undefined) ?? "Add Location(s) from a file";
    // Step 3's own landing, reused: it waits for the tab's toolbar to exist, which is the signal this step
    // was missing entirely. Without it the select-all is queried before the grid renders and reads as absent.
    await openLocationsTab(f, browser, quoteId, locationsTab, uploadCaption);
    // The COUNT is the measurement, not the click: the select-all's own state stays false while the rows
    // become checked, so a boolean would report failure on a success. See the port's own comment.
    const selected = await browser.selectAllRows(selectAll);
    if (selected < recipientIds.length) {
      await shoot(f, browser, "products-locations-not-selected");
      throw new Error(
        `Products (UI): the grid's "${selectAll}" selected ${selected} of ${recipientIds.length} ` +
          `location(s), so the product would not apply to all of them — set scenario.gridSelectAllCaption ` +
          `if this org names the control differently`,
      );
    }
    f.produced["locationsSelected"] = selected;
    f.log?.(`Products (UI) · selected ${selected} of ${recipientIds.length} location(s) via "${selectAll}"`);
    await action(f, browser, `selected all ${selected} locations`);
  } else {
    f.log?.("Products (UI) · no locations on this quote; the line belongs to the quote itself");
  }

  // ── Act 2: add the products through the catalog browser ──
  const browseCaption = (f.scenario["browseCatalogsCaption"] as string | undefined) ?? "Browse Catalogs";
  const catalogPickerLabel = (f.scenario["catalogPickerLabel"] as string | undefined) ?? "Catalog";
  const catalogNextCaption = (f.scenario["catalogNextCaption"] as string | undefined) ?? "Next";
  const priceBookTitle = (f.scenario["priceBookModalTitle"] as string | undefined) ?? "Choose Price Book";
  const priceBookSave = (f.scenario["priceBookSaveCaption"] as string | undefined) ?? "Save";
  // The org's own refusal for a user who may browse no catalog — measured as a dialog titled exactly this.
  const refusedTitle = (f.scenario["catalogRefusedTitle"] as string | undefined) ?? "Unable to browse catalogs";
  // How long the click may take to open SOMETHING (browser, chooser, refusal) — an org can be slower than the one
  // this was measured on, and a test of the "nothing opened" path must not wait the full budget.
  const openMs = (f.scenario["catalogOpenMs"] as number | undefined) ?? GRID_READY_MS;
  const searchLabel = (f.scenario["productSearchLabel"] as string | undefined) ?? "Search for products";
  const addCaption = (f.scenario["productAddCaption"] as string | undefined) ?? "Add";
  const saveQuoteCaption = (f.scenario["saveQuoteCaption"] as string | undefined) ?? "Save Quote";
  const quantityLabel = (f.scenario["quantityLabel"] as string | undefined) ?? "Quantity";
  const declaredPending = f.scenario["catalogPendingLabel"] as string | undefined;
  // The cart counter's caption differs by shape (`New Quote Line Items (N)` / `View Quote Lines (N)`); the one
  // on screen is chosen once the browser is up.
  let pendingLabel = declaredPending ?? "New Quote Line Items";
  const addSelectionCaption = (f.scenario["addSelectionCaption"] as string | undefined) ?? "Add Selection to Quote";
  // ── The row's OTHER button, for a product the capture says needs attributes set ──
  //
  // Measured on a product with required attributes (some required on the product itself, one required by its
  // classification, `classAttributes` alone): the row offers `[Configure] [Add]`, and `Configure` opens a
  // panel titled `Configure <product>` asking for every required field, already carrying a "Warnings (1)"
  // badge before anything is chosen. Its own submit is `Save & Exit` — not `Apply`, not `Done` — and that
  // one click both sets the attributes and adds the line: the catalog's pending counter moves the same way
  // clicking `Add` moves it, so nothing past that point needs to know which route the line took.
  const configureCaption = (f.scenario["productConfigureCaption"] as string | undefined) ?? "Configure";
  const configureSaveCaption =
    (f.scenario["productConfigureSaveCaption"] as string | undefined) ?? "Save & Exit";

  // ── On the quote's OWN page, and the run that skipped this reported the wrong defect ──
  //
  // `Browse Catalogs` is a RECORD-PAGE action, so it exists only while the browser is on the quote. Act 1
  // navigates when there are locations; when there are none — the shape of the example scenario, which runs
  // steps 1 · 2 · 5 and no step 3 — NOTHING navigated, and this step reached for a header action from
  // wherever the previous step's `verify` happened to leave the browser. The foundation's own flow navigates
  // here unconditionally, and `sync.ts` records what the omission costs in one line: four runs on a control
  // that was missing only because the browser was elsewhere.
  //
  // The `goto` is skipped when act 1 ran, and only then: a reload rebuilds the editor and discards the
  // location selection act 1 just made, which is the whole reason both acts live in one step. Nothing is
  // lost by staying — the action is in the highlights panel, which every tab of the record page carries.
  if (!recipientIds.length) await browser.goto(recordPath(f, "Quote", quoteId));

  // ── WAITED for, not clicked once — and the difference is what the report SAYS ──
  //
  // The button is painted by a component that fetches the transaction first, and the port's contract is
  // explicit that the caller owns the retry policy because only the caller knows whether "not there yet" or
  // "not there at all" is being waited on. A one-shot click cannot tell them apart, so it reported the org
  // as missing an out-of-the-box control while the control was merely late. The foundation's suite retries
  // this for 30 s for the same reason.
  const catalogAction = await browser.waitForButton(browseCaption, GRID_READY_MS);
  if (!catalogAction.appeared) {
    await shoot(f, browser, "products-browse-catalogs-not-found");
    const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(
      `Products (UI): no "${browseCaption}" button on the Quote page within ${GRID_READY_MS} ms. ` +
        `Measured causes, in the order they are worth checking: the record page carries no such action ` +
        `(a page built without it, or a different page assigned than the one that has it); the action is ` +
        `visibility-ruled and this quote does not qualify (a rule on Status is the one measured); the ` +
        `page's action budget pushed it into the ▾ overflow, which this step does not open; or the org ` +
        `captions it differently — set scenario.browseCatalogsCaption. The page says: ${said}`,
    );
  }
  if (!(await browser.clickButton(browseCaption))) {
    await shoot(f, browser, "products-browse-catalogs-not-clicked");
    throw new Error(`Products (UI): "${browseCaption}" is present but could not be clicked`);
  }

  // ── The PRICE BOOK modal, which is shape B's answer to that click ──
  //
  // On the foundation's OOTB flow the click can raise `Choose Price Book` before the catalog browser opens,
  // and it must be saved for anything further to render. It is not raised on the org this step was first
  // measured against, so the two cannot be told apart in advance — the step waits for whichever arrives
  // first and reports which one did. That is also why this is not a fixed sleep: an org that never raises
  // the modal pays nothing for handling it.
  //
  // Racing the two rather than waiting for the modal and then the browser is the whole point. Waiting for
  // the modal first would cost every run on shape A the full timeout, and this project has already learnt
  // that a test which is slow by default is a test people stop running.
  // ── What the click OPENED — four answers, each its own diagnosis ──
  //
  // "Neither cart button appeared" used to be reported as "the catalog browser did not open" for two runs that
  // had opened something else, measured on one org:
  //   · a catalog CHOOSER — `All Catalogs`, a radio row per catalog, `Next` (shape B's first screen) — which the
  //     catalog loop below already knows how to answer, but was never reached;
  //   · the org's own refusal — `Unable to browse catalogs: … you don't have any catalogs to display` — shown to a
  //     user with no catalog access, which is an access finding, not a broken page.
  // So the wait now names what it saw: the browser itself, the chooser, the refusal, or the price-book dialog;
  // and only when none of them appears does it say the browser did not open.
  const catalogIsUp = async () =>
    (await browser.isButtonVisible(saveQuoteCaption)) || (await browser.isButtonVisible(addSelectionCaption));
  type Opened = "browser" | "chooser" | "refused" | "price-book";
  const opened = async (): Promise<Opened | null> => {
    if (await catalogIsUp()) return "browser";
    const shown = await browser.visibleText();
    if (shown.includes(refusedTitle)) return "refused";
    if (shown.includes(priceBookTitle)) return "price-book";
    if (await browser.isButtonVisible(catalogNextCaption)) return "chooser";
    return null;
  };
  const waitOpened = async (): Promise<Opened | null> => {
    const by = Date.now() + openMs;
    for (;;) {
      const state = await opened();
      if (state || Date.now() >= by) return state;
      await sleep(500);
    }
  };
  let state = await waitOpened();
  const raisedPriceBook = state === "price-book";
  if (raisedPriceBook) {
    f.log?.(`Products (UI) · the platform asked for a price book first ("${priceBookTitle}")`);
    await action(f, browser, `answered the "${priceBookTitle}" dialog`);
    if (!(await browser.clickButton(priceBookSave))) {
      await shoot(f, browser, "products-price-book-not-saved");
      throw new Error(
        `Products (UI): the "${priceBookTitle}" dialog appeared and "${priceBookSave}" could not be ` +
          `clicked, so the catalog browser never opened — set scenario.priceBookSaveCaption if this org ` +
          `names that button differently`,
      );
    }
  }

  // After the dialog is answered, wait for what comes AFTER it. The dialog may stay painted for a while after
  // Save, and it is itself one of the states `opened` reports — so a plain second wait returned at once on a
  // dialog still closing, and the step said "the catalog browser did not open" without having waited for it.
  if (raisedPriceBook) {
    const by = Date.now() + openMs;
    for (;;) {
      state = await opened();
      if ((state && state !== "price-book") || Date.now() >= by) break;
      await sleep(500);
    }
  }
  if (state === "refused") {
    await shoot(f, browser, "products-catalog-access-refused");
    throw new Error(
      `Products (UI): the org refused to browse catalogs — its own dialog says: ` +
        `"${catalogSays(await browser.visibleText(), refusedTitle)}". The acting user is shown no catalog at all: ` +
        `this is the user's catalog access on this org, not a page or timing failure — compare the user's rights ` +
        `with one that can browse (set scenario.catalogRefusedTitle if this org words the dialog differently)`,
    );
  }
  if (!state || state === "price-book") {
    await shoot(f, browser, "products-catalog-never-opened");
    const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(
      `Products (UI): clicked "${browseCaption}"${raisedPriceBook ? ` and answered "${priceBookTitle}"` : ""} ` +
        `but within ${openMs} ms nothing it can open appeared — not the catalog browser ` +
        `("${saveQuoteCaption}" / "${addSelectionCaption}"), not a catalog chooser ("${catalogNextCaption}"), ` +
        `not the org's "${refusedTitle}" dialog. The catalog browser did not open. The page says: ${said}`,
    );
  }

  // ── Which shape: does this browser have a cart to SAVE, or does `Add` write to the quote at once? ──
  //
  // Read once the browser itself is on screen. Behind a chooser that is only after the first catalog has been
  // chosen and `Next` pressed, so the read is deferred until then rather than made against the chooser.
  //
  // Decided on EVIDENCE, never on one glance. `Add Selection to Quote` is the readiness signal of every shape,
  // so "no Save Quote yet" a moment after it appears says nothing: a cart whose `Save Quote` renders a second
  // later would be taken for a browser that commits on Add, closed instead of saved, and its cart lost.
  //   a cart             `Save Quote` is on the page — whenever it shows up inside the window below
  //   commits on Add     `Save Quote` stayed absent for the WHOLE window, and the page shows that shape's own
  //                      counter (`View Quote Lines (N)`, or the caption the scenario declares FOR THAT COUNTER
  //                      in `catalogLinesCounterLabel`). `catalogPendingLabel` is NOT this evidence: it names the
  //                      counter of lines waiting to be saved, which is what a cart shows — a cart that declares
  //                      it and renders `Save Quote` late would otherwise be closed instead of saved
  //   neither            refused by name: guessing here chooses between losing a cart and saving nothing
  let commitsOnAdd = false;
  let shapeRead = false;
  const readShape = async (): Promise<void> => {
    if (shapeRead) return;
    shapeRead = true;
    const shapeBy = Date.now() + SHAPE_SETTLE_MS;
    let hasSave = await browser.isButtonVisible(saveQuoteCaption);
    while (!hasSave && Date.now() < shapeBy) {
      await sleep(500);
      hasSave = await browser.isButtonVisible(saveQuoteCaption);
    }
    const shown = await browser.visibleText();
    const linesCounter = (f.scenario["catalogLinesCounterLabel"] as string | undefined) ?? COMMITS_ON_ADD_COUNTER;
    const showsLinesCounter = pendingCountText(shown, linesCounter) !== null;
    if (!hasSave && !showsLinesCounter) {
      await shoot(f, browser, "products-catalog-shape-unknown");
      throw new Error(
        `Products (UI): the catalog browser is open, but which kind it is cannot be told — no "${saveQuoteCaption}" ` +
          `appeared within ${SHAPE_SETTLE_MS} ms, and the page shows no "${linesCounter} (N)" counter that ` +
          `a browser writing each line at once carries. Nothing was added. Set scenario.saveQuoteCaption or ` +
          `scenario.catalogLinesCounterLabel if this org words them differently. The page says: ` +
          catalogSays(shown, searchLabel, catalogPickerLabel),
      );
    }
    commitsOnAdd = !hasSave;
    if (!declaredPending) {
      pendingLabel = commitsOnAdd
        ? linesCounter
        : (["New Quote Line Items"].find((label) => pendingCountText(shown, label) !== null) ?? pendingLabel);
    }
    f.log?.(
      `Products (UI) · catalog browser open — ` +
        (commitsOnAdd
          ? `no "${saveQuoteCaption}": each "${addCaption}" writes its line to the quote at once`
          : `"${addCaption}" fills a cart that "${saveQuoteCaption}" writes`) +
        ` · counter "${pendingLabel}"`,
    );
  };
  if (state === "browser") {
    await readShape();
    await action(f, browser, `opened ${browseCaption}`);
  } else {
    f.log?.(`Products (UI) · "${browseCaption}" opened a catalog chooser first — a catalog must be chosen and "${catalogNextCaption}" pressed`);
    await action(f, browser, `opened ${browseCaption} — the catalog chooser`);
  }

  // Whether anything went through the cart (`Add`, then `Save Quote`) rather than a Configure route that
  // commits on its own — see Act 3, which needs this to know whether there is anything TO save.
  let anyCartAdds = false;

  for (const p of products) {
    // Both facts read from the org: the NAME a person types, and the CATALOG that offers it.
    const named = await f.session.queryRows<{ Name: string | null }>(
      `SELECT Name FROM Product2 WHERE Id = '${p.productId}'`,
    );
    const query = (named[0]?.Name ?? "").trim() || p.code;
    const where = await catalogOf(f, p.productId);
    if (!where) {
      await shoot(f, browser, "products-catalog-unknown");
      throw new Error(
        `Products (UI): "${p.code}" is in no product category, so no catalog offers it and the browser ` +
          `cannot reach it. A product chosen by role must be catalogued to be sellable through the UI`,
      );
    }
    if ("refusal" in where) {
      await shoot(f, browser, "products-catalog-ambiguous");
      throw new Error(`Products (UI): ${where.refusal}`);
    }
    const { catalog, category } = where;

    // ── The AMBIGUITY guard: refuse rather than add a twin ──
    //
    // Selection already skips products whose name is shared, so this is defence at the point of USE — the same
    // reason the post-add `Product2Id` check stays. Measured on a real org: two ACTIVE products share one
    // name, one with a price and one priced 0. The catalog
    // card carries the product's NAME and nothing else that identifies it — probed, its `ProductCode` appears
    // nowhere, not in the visible text and not anywhere in the card's DOM — so two twins are one address.
    //
    // Scoping by the PRICE shown on the card would technically work and is refused on principle: the price is
    // the value under test. An address made of it means the product is findable only while its price has not
    // moved, so the first real price regression reports "product not found" instead of "old price → new price" — the test
    // masking the exact event it exists to catch. Same class of prohibition as keying on a record Id.
    const twins = await f.session.queryRows<{ Id: string; ProductCode: string | null }>(
      `SELECT Id, ProductCode FROM Product2 WHERE Name = '${query.replace(/'/g, "\\'")}' ` +
        `AND Id IN (SELECT ProductId FROM ProductCategoryProduct)`,
    );
    if (twins.length > 1) {
      await shoot(f, browser, "products-name-is-ambiguous");
      throw new Error(
        `Products (UI): ${twins.length} catalogued products share the name "${query}" ` +
          `(${twins.map((t) => t.ProductCode ?? "no code").join(", ")}), and a catalog card carries the ` +
          `name only — no code anywhere in its markup. Adding one would be a guess, and a wrong guess ` +
          `passes every count-based check. This is a finding about the catalog's data, not about the run`,
      );
    }

    // ── The catalog is chosen by NAME read from the org, through whichever picker this org renders ──
    //
    // Never by position, in either shape. Shape A is a combobox of the org's catalogs; shape B — the one the
    // foundation's suite drives — is a RADIO datatable of all catalogs followed by `Next`, which is a
    // different control and a different number of acts. Tried in that order and the answer is LOGGED,
    // because "which picker this org has" is a fact about the org that a reader of the report needs and no
    // capture records.
    //
    // `clickCard` is the right instrument for the row and not a guess: it tries a RADIO first and confirms
    // with `isChecked()`, which exists because clicking a chooser's heading text once reported success and
    // advanced with nothing selected. A row that cannot be ticked fails here honestly.
    //
    // ── RETRIED, not one-shot — measured intermittent on a heavier catalog ──
    //
    // The catalog list is fetched once the browser opens rather than baked into the page, and a catalog
    // whose products carry required attributes behind a Configure step (measured on one such catalog) was seen to
    // sometimes still be loading when the first attempt reads it — passing cleanly on one run and reporting
    // "could not choose" on the next with nothing else different. `selectOption` and `clickCard` already
    // return a plain `false` for "not there", which is what makes retrying safe here: the SAME two calls,
    // no new mechanism, on the SAME `GRID_READY_MS` budget every other wait in this act already uses.
    let picker: "combobox" | "row" | null = null;
    const catalogDeadline = Date.now() + GRID_READY_MS;
    for (;;) {
      if (await browser.selectOption(catalogPickerLabel, catalog)) {
        picker = "combobox";
        break;
      }
      if (await browser.clickCard(catalog)) {
        // `Next` belongs to shape B only: the combobox commits on selection, the datatable needs the step
        // advanced. Its absence after a ticked row is a real failure, not a "not yet" — the catalog IS
        // chosen and unreachable, so this throws immediately rather than joining the retry around it.
        if (!(await browser.clickButton(catalogNextCaption))) {
          await shoot(f, browser, "products-catalog-next-not-clicked");
          throw new Error(
            `Products (UI): the row for catalog "${catalog}" was selected but "${catalogNextCaption}" could ` +
              `not be clicked, so the catalog was never opened — set scenario.catalogNextCaption if this org ` +
              `names that button differently`,
          );
        }
        picker = "row";
        break;
      }
      if (Date.now() >= catalogDeadline) break;
      await sleep(500);
    }
    // ── Past the chooser, the BROWSER must arrive — and its absence is a failure of its own ──
    //
    // The row and `Next` were the chooser's answer; what follows needs the catalog browser itself. Waited for on
    // the same budget, and reported as "chose it, pressed Next, nothing opened" — not as a search box missing a
    // moment later, which would point at the wrong act.
    if (picker === "row") {
      const by = Date.now() + openMs;
      while (!(await catalogIsUp()) && Date.now() < by) await sleep(500);
      if (!(await catalogIsUp())) {
        await shoot(f, browser, "products-catalog-not-opened-after-next");
        throw new Error(
          `Products (UI): chose catalog "${catalog}" in the chooser and pressed "${catalogNextCaption}", but the ` +
            `catalog browser ("${saveQuoteCaption}" / "${addSelectionCaption}") did not appear within ${openMs} ms. ` +
            `The page says: ${catalogSays(await browser.visibleText(), catalog, catalogNextCaption)}`,
        );
      }
    }
    if (picker) await readShape();
    if (!picker) {
      await shoot(f, browser, "products-catalog-not-selectable");
      const offered = (await browser.optionsOf(catalogPickerLabel)).join(" · ");
      const said = catalogSays(await browser.visibleText(), searchLabel, catalogPickerLabel, pendingLabel);
      throw new Error(
        `Products (UI): could not choose catalog "${catalog}" — neither as an option of a ` +
          `"${catalogPickerLabel}" picker (it offers: ${offered || "nothing this run could read"}) nor as a ` +
          `selectable row named "${catalog}". The page says: ${said}`,
      );
    }
    f.log?.(
      `Products (UI) · catalog "${catalog}" › category "${category}" (read from the org for ${p.code}, ` +
        `chosen through the ${picker === "combobox" ? "catalog picker" : "catalog row + " + catalogNextCaption})`,
    );

    // ── The SEARCH box, submitted — and `fillField` was measured not to submit ──
    //
    // The grid offers a product search, and it is the right control. The first attempt used `fillField`,
    // which commits a value the way a FORM needs — type, then blur — and a search box does not act on a
    // blur. The failure frame proved it: the box held the full product name, its clear button showing, while
    // the list still offered three unrelated products. `search()` types and presses Enter.
    //
    // The category is read alongside the catalog and logged rather than clicked: it says WHERE the org
    // thinks the product lives, which is what makes a "not offered there" failure diagnosable.
    // ── The CATEGORY first, and the search alone was measured not to be enough ──
    //
    // The category is read from the org beside the catalog, and this step used to only LOG it. Measured
    // on a product picked from the form: the browser sat on `All Products` with the query typed and the
    // list showing five unrelated products, so the scoped `Add` found no row and the run failed on a
    // product the org says is catalogued. Clicking the category narrows the list the way a person does;
    // the search then narrows it further. Best-effort, because a catalog whose products all sit at the
    // root has no category control to click and searching from `All Products` is then correct.
    if (await browser.clickButton(category)) {
      await action(f, browser, `opened ${catalog} › ${category}`);
    }
    if (!(await browser.search(searchLabel, query))) {
      await shoot(f, browser, "products-search-not-found");
      throw new Error(`Products (UI): no field labelled "${searchLabel}" in the catalog browser`);
    }
    await action(f, browser, `searched ${catalog} for ${query}`);

    // Quantity BEFORE the add: the row's spinbutton belongs to the product, and adding first would then
    // need the line edited in the grid instead.
    if (p.quantity && p.quantity !== 1) {
      if (!(await browser.fillField(quantityLabel, String(p.quantity)))) {
        // Refused, not warned: the default 1 standing in for a requested quantity is a quote built to the
        // wrong spec, and a warning in the log let it pass as the run that was asked for.
        await shoot(f, browser, "products-quantity-not-set");
        throw new Error(`Products (UI): could not set "${quantityLabel}" to ${p.quantity} for "${query}" — the default would stand in for the requested quantity`);
      }
    }

    // ── A required attribute neither the capture nor the scenario can answer — REFUSE, don't add it broken ──
    //
    // The alternative is silence: the platform accepts the line anyway and marks it `ValidationResult =
    // "Warning"`, which is the exact defect this whole mechanism exists to stop. Refusing here is the same
    // doctrine as the ambiguity guard above — a wrong or missing answer fails the run rather than passing
    // over a broken line.
    if (p.unresolvedAttributes?.length) {
      await shoot(f, browser, "products-attributes-unresolved");
      throw new Error(
        `Products (UI): "${query}" has ${p.unresolvedAttributes.length} attribute value(s) that ` +
          `neither the capture nor the caller can answer — ${p.unresolvedAttributes.join(", ")}. Add a ` +
          `value under scenario.attributeValues (keyed "${p.code}|<attributeCode>"), or give the attribute ` +
          `a default or an IsDefault picklist value in the org`,
      );
    }

    if (p.attributes?.length) {
      // ── Required attributes: CONFIGURE, and `Save & Exit` is its OWN commit — not a step before `Add` ──
      //
      // Measured, and it cost a duplicate line to learn: `Save & Exit` writes the configured line to the
      // ORG directly — a mechanism of its own, separate from the catalog's pending-cart counter, which
      // stays at `(0)` throughout. The first attempt then clicked the row's `Add` afterward "to be safe",
      // and the org came back with **2** lines for one product. So for a product with required attributes,
      // Configure IS the add — nothing else in this loop touches that row again.
      if (!(await browser.clickInSection(query, configureCaption))) {
        await shoot(f, browser, "products-configure-not-clicked");
        // ── "Not found" and "found, but the ORG disabled it" are different failures ──
        //
        // Measured live: this exact message used to read "no Configure button in its row" for a button
        // that WAS there — `title="Configure"`, matched by name — and carried `disabled=""` straight
        // from the platform, with no console error and no failed request behind it. That sent the next
        // reader hunting for a selector bug that did not exist. Asked once, after the poll above already
        // gave up, so this never costs a render-timing false positive of its own.
        const disabled = await browser.disabledInSection(query, configureCaption);
        throw new Error(
          disabled
            ? `Products (UI): "${query}" has ${p.attributes.length} attribute(s) to set, and its ` +
              `"${configureCaption}" button is present but DISABLED by the org — this product cannot be ` +
              `configured right now regardless of selector or timing. Check this product's setup in ` +
              `Salesforce against one that works (an eligibility/compatibility rule, a missing setup ` +
              `step, or a permission is the likely cause, not this tool).`
            : `Products (UI): "${query}" has ${p.attributes.length} attribute(s) to set but no ` +
              `"${configureCaption}" button in its row — set scenario.productConfigureCaption if this org ` +
              `names it differently`,
        );
      }
      const configureUp = await browser.waitForButton(configureSaveCaption, GRID_READY_MS);
      if (!configureUp.appeared) {
        await shoot(f, browser, "products-configure-never-opened");
        const said = catalogSays(await browser.visibleText(), configureSaveCaption, query);
        throw new Error(
          `Products (UI): clicked "${configureCaption}" for "${query}" but "${configureSaveCaption}" never ` +
            `appeared within ${GRID_READY_MS} ms — the configuration panel did not open. The page says: ${said}`,
        );
      }
      // ── Driven by `shown`, and the panel is ASKED which kind of control it is ──
      //
      // `shown` is the DisplayValue: a picklist control is driven by the text it renders, and the
      // stored form is frequently a different string (measured: about a third of the values on one org).
      // `stored` is what the record ends up holding, so it belongs to the assertion, not to a click.
      //
      // Two controls are tried in turn rather than chosen from the capture's `DataType`, because
      // PORTABILITY's rule for this is "try each shape in turn and LOG which one answered": an
      // attribute whose definition says `Picklist` still renders as a plain field on some orgs, and
      // `selectOption` — which opens a combobox and clicks a `role="option"` — correctly finds nothing
      // there. Which one answered is recorded per attribute, so a report can say it rather than a
      // reader having to infer it.
      const setBy = new Map<string, "picklist" | "field">();
      const unset: AttributeValue[] = [];
      for (const attr of p.attributes) {
        if (await browser.selectOption(attr.label, attr.shown)) setBy.set(attr.code, "picklist");
        else if (await browser.fillField(attr.label, attr.shown)) setBy.set(attr.code, "field");
        else unset.push(attr);
      }
      // ── Not a throw, and the backstop is what makes that safe ──
      //
      // A double miss is usually the panel labelling the attribute differently, not the value being
      // wrong, and refusing there would kill a run over a selector quirk. So the step says what it
      // could not set and carries on — and `verifyProducts` then asks the PLATFORM whether the line
      // it produced is complete (`ValidationResult`), which is the only check that cannot be fooled by
      // a control we failed to find. Without that assertion this branch would be a silent pass, which
      // is exactly the defect the whole mechanism exists to remove.
      if (unset.length) {
        await shoot(f, browser, "products-attribute-not-set");
        f.log?.(
          `Products (UI) · ⚠ no picklist and no field answered to ${unset
            .map((a) => `"${a.label}"=${a.shown} (${a.source})`)
            .join(", ")} on "${query}" — continuing; the line's own ValidationResult is what decides`,
        );
      }
      const configured = p.attributes.filter((a) => setBy.has(a.code));
      if (configured.length) {
        f.log?.(
          `Products (UI) · configured ${configured
            .map(
              (a) =>
                `${a.label}=${a.shown}${a.stored === a.shown ? "" : ` (stores ${a.stored})`}` +
                ` via ${setBy.get(a.code)} (${a.source})`,
            )
            .join(", ")} on "${query}"`,
        );
      }
      await action(f, browser, `configured ${query}`);
      if (!(await browser.clickButton(configureSaveCaption))) {
        await shoot(f, browser, "products-configure-save-not-clicked");
        throw new Error(`Products (UI): "${configureSaveCaption}" is present but could not be clicked for "${query}"`);
      }
      // ── One retry of the CLICK, not just a longer wait ──
      //
      // Two failure shapes look identical from the outside — the click silently missing (measured
      // elsewhere in this file as a real Lightning behaviour) and the platform's own persist call
      // genuinely taking longer under a heavier session. A second click is a fast no-op when the panel
      // already closed (`clickButton` on an absent control returns false, never throws), so it costs
      // nothing in the common case and is the cheap answer to the first shape while the widened budget
      // answers the second.
      let panelClosed = await waitForTextGone(browser, configureSaveCaption, CONFIGURE_SAVE_MS);
      if (!panelClosed) {
        await browser.clickButton(configureSaveCaption);
        panelClosed = await waitForTextGone(browser, configureSaveCaption, CONFIGURE_SAVE_MS);
      }
      if (!panelClosed) {
        await shoot(f, browser, "products-configure-panel-not-closed");
        const said = catalogSays(await browser.visibleText(), configureSaveCaption, query);
        throw new Error(
          `Products (UI): "${configureSaveCaption}" was clicked (and retried once) but the panel is ` +
            `still open after ${CONFIGURE_SAVE_MS * 2} ms combined for "${query}"` +
            (unset.length
              ? ` — likely because ${unset.join(", ")} really was needed and never got set`
              : "") +
            `. The page says: ${said}`,
        );
      }
      f.log?.(`Products (UI) · added "${query}" (configured)`);
      await action(f, browser, `added ${query} from ${catalog}`);
    } else {
      // ── `Add` SCOPED to the product's own row, and the unscoped version added the wrong product ──
      //
      // Measured: an unscoped `clickButton("Add")` clicked the FIRST product on the page. The search had not
      // narrowed the list — or had not settled — and the org came back with three lines for
      // a product nobody chose while the scenario had chosen a different product entirely. Every count-based
      // check still passed: three lines, three recipients, one per location. Only the per-product checks
      // caught it, which is exactly why they compare by `Product2Id` rather than by arithmetic.
      //
      // Same fix as the Quote's `New Quote` button: the row's own caption is the only thing that distinguishes
      // one product's `Add` from another's. This also stops depending on the search filtering at all — the
      // search brings the product into view, the scope decides what gets clicked.
      //
      // Read BEFORE the click, and only on THIS branch: the Configure route commits on its own and
      // never moves the pending counter, so a needle read there would never come back. See
      // `pendingCountText` for why a fixed `(0)` measures the first product of the loop and nothing after.
      const pendingBefore =
        pendingCountText(await browser.visibleText(), pendingLabel) ??
        (f.scenario["catalogEmptyCartText"] as string | undefined) ??
        `${pendingLabel} (0)`;

      if (!(await browser.clickInSection(query, addCaption))) {
        await shoot(f, browser, "products-add-not-clicked");
        // Anchored on the search box: the catalog states its own emptiness right beside it, and that
        // sentence is the difference between "our selector missed" and "this org offers nothing here".
        const said = catalogSays(await browser.visibleText(), searchLabel, pendingLabel);
        throw new Error(
          `Products (UI): no "${addCaption}" button inside a row for "${query}" in catalog "${catalog}" — ` +
            `either the product is not offered there, or the catalog is showing nothing at all. Read what ` +
            `the browser says before blaming the selector: ${said}`,
        );
      }
      // ── Wait for the BROWSER to acknowledge the add, and the run that skipped this proved why ──
      //
      // The modal's own header counts what is pending: `New Quote Line Items (0)` before anything is added.
      // Until it moves, `Save Quote` is DISABLED — and a disabled button is the port's blind spot, because the
      // fallback click passes `force: true` and reports success without acting.
      //
      // Measured on two runs of the same code: with `--slow 250` the catalog wrote 3 lines; with no slowMo it
      // wrote **0 of 3** and every check failed. Nothing was wrong with the clicks — the add had simply not
      // registered yet, and `Save Quote` was still disabled when it was pressed. The first read of the
      // symptom was the right one: it had simply not finished loading.
      //
      // Not applicable to the Configure route above: that commit is confirmed by the panel CLOSING, and
      // this counter never moves for it at all (see the note on that branch) — waiting on it there would
      // simply time out.
      //
      // So the honest signal is the counter CHANGING. Not "equal to N": with locations selected one add
      // becomes one line per location, so the number it lands on is the platform's arithmetic, not ours.
      //
      // And not "leaving zero" either: `(0)` is already gone by the second product of the loop, so
      // `waitForTextGone` returned on its first read and products 2..N were assumed rather than
      // acknowledged — the check switched itself off on exactly the multi-product run it was written for.
      if (!(await waitForTextGone(browser, pendingBefore, ADD_ACK_MS))) {
        await shoot(f, browser, "products-add-not-acknowledged");
        const said = catalogSays(await browser.visibleText(), pendingLabel, searchLabel);
        throw new Error(
          `Products (UI): clicked "${addCaption}" for "${query}" but the catalog still reads ` +
            `"${pendingBefore}" after ${ADD_ACK_MS} ms, so nothing was added and "${saveQuoteCaption}" ` +
            `would be disabled. The browser says: ${said}`,
        );
      }
      anyCartAdds = true;
      f.log?.(`Products (UI) · added "${query}"${p.quantity && p.quantity !== 1 ? ` × ${p.quantity}` : ""}`);
      await action(f, browser, `added ${query} from ${catalog}`);
    }
  }

  // ── Act 3: close the browser — `Save Quote` only when the CART actually has something pending ──
  //
  // Measured: with every product routed through Configure (nothing ever added to the cart), `Save Quote`
  // reported a successful click and then the modal sat open for the full timeout — the same disabled-button
  // blind spot the port's own doc warns about, because there was nothing in the cart FOR it to save. A cart
  // with nothing pending closes by cancelling, not by saving something that is not there.
  // Shape C has nothing to save — each `Add` already wrote its line — so it only closes. Shapes A/B save the
  // cart when something is in it, and cancel when everything went through Configure.
  // Readiness from the org: one line per product per selected location — except a BUNDLE product,
  // whose own required, default components land as further lines the platform adds alongside it
  // (see `ProductChoice.expectedLineCount`). Waiting on the naive `products.length` here was not just
  // a wrong number in the log: `waitForChildCount` returns as soon as the count reaches its target, so
  // it would return the instant a bundle's OWN line appeared — before the platform finished adding its
  // required components — and the step would proceed to Reprice All against a still-arriving cart.
  const expectedLines = products.reduce((sum, p) => sum + (p.expectedLineCount ?? 1), 0);
  const expected = expectedLines * Math.max(1, recipientIds.length);

  // ── Shape C: the ORG has the lines BEFORE we leave the transaction ──
  //
  // `Add` acknowledges at once, and the platform writes the line asynchronously a few seconds later. `Close` then
  // asks "Leave transaction? … your changes will be lost", and `Continue` discards whatever has not been written
  // yet. Measured over several runs of the same code: the line usually landed before `Continue`, and in one run
  // `Continue` came first — the line was never created (not even in the Recycle Bin) while the screen read
  // `View Quote Lines (1)`. So leaving waits for the org, which answers exactly; a line that never arrives is
  // refused here, by name, before the transaction it is pending in is thrown away.
  if (commitsOnAdd) {
    const written = await waitForChildCount(f, "QuoteLineItem", "QuoteId", quoteId, expected, LINES_MS);
    if (written < expected) {
      await shoot(f, browser, "products-lines-not-written");
      throw new Error(
        `Products (UI): the catalog accepted every Add, but the org carries ${written} of ${expected} line(s) ` +
          `after ${LINES_MS} ms — the platform did not write them, so the transaction was not left (leaving ` +
          `would discard what is still pending)`,
      );
    }
  }

  const saving = anyCartAdds && !commitsOnAdd;
  const closeCaption = saving
    ? saveQuoteCaption
    : commitsOnAdd
      ? ((f.scenario["catalogDoneCaption"] as string | undefined) ?? "Close")
      : ((f.scenario["catalogCloseCaption"] as string | undefined) ?? "Cancel and close");
  if (!(await browser.clickButton(closeCaption))) {
    await shoot(f, browser, "products-save-quote-not-clicked");
    throw new Error(
      `Products (UI): "${closeCaption}" could not be clicked` + (saving ? ", so nothing was written to the quote" : ""),
    );
  }
  // ── Shape C asks before it lets go: "Leave transaction?" ──
  //
  // Measured: `Close` raises "If you leave now, your changes to the transaction will be lost" with Cancel ·
  // Continue. The lines are already written — the org was asked above and answered before `Close` was
  // clicked — so leaving is what a person does here, and the line-count and price checks below are what would
  // show anything lost. Answered only when it appears; a shape that does not ask pays nothing.
  // Watched for in the SAME loop that waits for the browser to close, under its one deadline. A separate, short
  // wait for the confirmation was tried first: a dialog that rendered a moment after that wait ended
  // was then answered by nobody, and the step reported "still open" over a question it never read.
  const leave = (f.scenario["leaveTransactionCaption"] as string | undefined) ?? "Continue";
  // The modal closing is the evidence the click was ACCEPTED. Read from the browser's own controls, NOT from
  // the caption's text: `Close` is a substring of `Closed`, which a quote's status path shows, so that text
  // never leaves the page.
  // ── Closed is a condition that is OBSERVED — not the absence of a reason to keep waiting ──
  //
  //   closed  =  none of the browser's controls is visible  AND  no confirmation is showing,
  //              and for a browser that commits on Add that has held for `LEAVE_GRACE_MS`
  //
  // Every turn reads both. The confirmation is read whether or not it was already answered: a click on
  // `Continue` that the driver reports as made says a click was SENT, not that the dialog went away, and a
  // dialog that covers the browser hides the very controls the other half reads. It is read FIRST, for the
  // same reason. The grace exists because a dialog can paint a moment after the controls behind it are gone.
  // The loop ends in success only through `closed = true`; the deadline ends it otherwise — except that a
  // grace already running is allowed to finish, since it is bounded and is itself the observation.
  const closedBy = Date.now() + GRID_READY_MS;
  let leaveClicked = false;
  let downSince: number | null = null;
  let closed = false;
  let stillAsking = false;
  for (;;) {
    stillAsking = commitsOnAdd && (await browser.isButtonVisible(leave));
    if (stillAsking && !leaveClicked) {
      f.log?.(`Products (UI) · the catalog asked to confirm leaving the transaction; answering "${leave}"`);
      await action(f, browser, `confirmed leaving the catalog ("${leave}")`);
      if (!(await browser.clickButton(leave))) {
        await shoot(f, browser, "products-leave-not-confirmed");
        throw new Error(`Products (UI): the catalog asked to confirm leaving and "${leave}" could not be clicked`);
      }
      leaveClicked = true;
      downSince = null;
      continue;
    }
    if (stillAsking || (await catalogIsUp())) {
      downSince = null;
      if (Date.now() >= closedBy) break;
    } else {
      downSince ??= Date.now();
      if (!commitsOnAdd || Date.now() - downSince >= LEAVE_GRACE_MS) {
        closed = true;
        break;
      }
    }
    await sleep(500);
  }
  if (!closed && stillAsking) {
    await shoot(f, browser, "products-leave-still-asking");
    throw new Error(
      `Products (UI): "${leave}" was clicked, but the catalog is still asking to confirm leaving after ` +
        `${GRID_READY_MS} ms — the browser never closed, so the step does not go on`,
    );
  }
  if (!closed) {
    await shoot(f, browser, "products-catalog-never-closed");
    throw new Error(
      `Products (UI): "${closeCaption}" was clicked but the catalog browser is still open after ` +
        `${GRID_READY_MS} ms` + (saving ? ", so the save was refused" : ""),
    );
  }

  const seen = await waitForChildCount(f, "QuoteLineItem", "QuoteId", quoteId, expected, LINES_MS);
  f.log?.(`Products (UI) · the org carries ${seen} of ${expected} line(s)`);
  await action(f, browser, commitsOnAdd ? "closed the catalog; each Add wrote its line" : "saved the quote with its new lines");

  // ── Act 4: price. `Instant Pricing` reads Active, and this still clicks Reprice All ──
  //
  // Two reasons, both recorded rather than assumed. Whether the Active toggle prices a line added this way
  // is UNTESTED, and *"Reprice All must run before Create Order will even consider the quote"* — so the
  // click is required by a later step regardless of what the toggle does here.
  //
  // A pricing failure is a FINDING, not a crash, exactly as in the API step: the lines exist either way,
  // and "priced wrongly" versus "the pricing would not run" is precisely what a report must distinguish.
  // ── Unlike `Browse Catalogs`, this one IS behind a tab — and it is waited for either way ──
  //
  // Measured across two orgs: the catalog action sits in the highlights panel, `Reprice All` sits in the
  // line editor's OWN toolbar, which is inside a tab. A fresh load opens whichever tab the org marked
  // active, and on both orgs' RLM quote pages that is the editor's — so the tab is clicked only if the
  // button is not already there. That ordering matters because a tab CAPTION is an org fact ("Lines" on one
  // org, and not that on the next), so a step that must click the tab to work is a step that needs a
  // scenario key set before it can price anything.
  //
  // Still a FINDING and not a crash, as in the API step: the lines exist either way, and "priced wrongly"
  // versus "the pricing would not run" is precisely what a report must distinguish.
  await browser.goto(recordPath(f, "Quote", quoteId));
  let repriceUp = await browser.waitForButton(repriceCaption, GRID_READY_MS);
  if (!repriceUp.appeared && (await browser.clickButton(linesTab))) {
    repriceUp = await browser.waitForButton(repriceCaption, GRID_READY_MS);
  }
  if (!repriceUp.appeared) {
    f.produced["pricingError"] =
      `no "${repriceCaption}" button on the Quote page within ${GRID_READY_MS} ms, and no ` +
      `"${linesTab}" tab that reveals one — set scenario.repriceCaption or scenario.linesTabCaption if ` +
      `this org names either differently`;
    f.log?.(`Products (UI) · ⚠ "${repriceCaption}" never appeared`);
  } else if (await browser.clickButton(repriceCaption)) {
    f.produced["pricingRan"] = true;
    f.log?.(`Products (UI) · clicked "${repriceCaption}"`);
  } else {
    f.produced["pricingError"] = `the "${repriceCaption}" button is present but could not be clicked`;
    f.log?.(`Products (UI) · ⚠ "${repriceCaption}" could not be clicked`);
  }

  const lines = await f.session.queryChildren<{ Id: string }>(
    "QuoteLineItem",
    ["Id"],
    "QuoteId",
    quoteId,
  );
  // Lines are the Quote's children and cascade with it, so they are NOT recorded: adopting a record that
  // dies with its parent would only produce an already-gone at cleanup time. Step 3's recipients are
  // recorded for the same reason inverted — they were measured to survive.
  f.produced["lineIds"] = lines.map((l) => l.Id);
  await action(f, browser, "the priced Lines grid");
}

export const uiStep5Products: FlowStep = {
  id: "5",
  name: "Products on the quote",
  creates: ["QuoteLineItem"],
  tag: "standard",
  ...LOGICAL.products,
  params: composeParams(
    [
      FIELD.products,
      FIELD.repriceCaption,
      FIELD.locationsTabCaption,
      FIELD.locationsUploadCaption,
      caption("linesTabCaption", "Caption of the tab that shows the quote lines"),
      caption("gridSelectAllCaption", "Caption of the control that selects every location in the grid"),
      caption("browseCatalogsCaption", "Caption of the button that opens the catalog browser"),
      caption("catalogPickerLabel", "Label of the catalog picker"),
      caption("catalogNextCaption", "Caption of the Next button in the catalog picker"),
      caption("priceBookModalTitle", "Title of the dialog that asks for a price book"),
      caption("priceBookSaveCaption", "Caption of the Save button on the price book dialog"),
      caption("productSearchLabel", "Label of the product search box"),
      caption("productAddCaption", "Caption of the Add button beside a product"),
      caption("productConfigureCaption", "Caption of the Configure button beside a bundle"),
      caption("productConfigureSaveCaption", "Caption of the button that saves a configured bundle"),
      caption("quantityLabel", "Label of the quantity field"),
      caption("catalogPendingLabel", "Label of the counter of lines waiting to be saved"),
      caption("saveQuoteCaption", "Caption of the button that saves the catalog's lines to the Quote"),
      caption("catalogEmptyCartText", "Text the catalog shows while nothing has been added"),
      caption("catalogCloseCaption", "Caption of the control that closes the catalog browser"),
      caption("addSelectionCaption", "Caption of the button every shape of the catalog browser shows while it is open"),
      caption("catalogDoneCaption", "Caption of the control that ends a catalog browser whose Add writes each line at once"),
      caption("leaveTransactionCaption", "Caption of the button that confirms leaving such a catalog browser"),
      caption("catalogLinesCounterLabel", "Label of the counter of lines already on the quote, which such a catalog browser shows"),
      caption("catalogRefusedTitle", "Title of the dialog the org shows to a user who may browse no catalog"),
      {
        name: "catalog",
        type: "text",
        required: false,
        meaning:
          "Name of the product catalog to browse when the product sits in several; with one catalog it is not needed",
      },
      {
        name: "catalogOpenMs",
        type: "number of milliseconds",
        required: false,
        meaning: "How long the Browse Catalogs click may take to open the browser, a chooser or a refusal",
      },
    ],
    NAVIGATION_PARAMS,
  ),
  effects: [
    { op: "update", object: "Quote", when: "the page asks for a price book before the catalog opens" },
    { op: "create", object: "QuoteLineItem", when: "always — a bundle also brings the lines of its components" },
    { op: "update", object: "Quote", when: "always — the page re-prices the quote" },
    { op: "update", object: "QuoteLineItem", when: "always — the pricing run writes prices onto the lines" },
  ],
  requires: ["quoteId"],
  provides: ["lineIds"],

  // Same predicate, same key as the API step: no product chosen means nothing to place, and a pricing step
  // with no line proves nothing about pricing. Reported as a skip rather than passed empty.
  applicable: (f) => (scenarioOf(f).products?.length ?? 0) > 0,

  async run(f: FlowContext): Promise<void> {
    // The lines this step adds are NOT recorded in the ledger: the page creates them and never hands their Ids
    // to the step, and reading the Quote's lines afterwards would record whatever hangs there, not what this
    // step made. They leave with the recorded Quote, as they always have — a stated gap of cleanup, not a
    // claim that it is safe (`delete-guard.ts`, "What this guard does NOT check").
    await addProductsThroughUi(f);
  },

  async verify(f: FlowContext): Promise<ChainCheck[]> {
    const browser = requireBrowser(f, "5");
    const s = scenarioOf(f);
    const quoteId = required<string>(f, "quoteId");
    const recipientIds = Array.isArray(f.produced["recipientIds"])
      ? (f.produced["recipientIds"] as string[])
      : [];
    const pricingError = f.produced["pricingError"];

    // ── The ORG half is the API step's own verification, unchanged ──
    //
    // Line count, one line per location, unit price set, the discount's effect, the selling model, the revenue
    // kind, the net price set by the pricing call. None of those questions changes with the executor, so a
    // second implementation would only be free to disagree with this one.
    const checks: ChainCheck[] = [
      ...(pricingError
        ? [
            {
              step: "5",
              what: "pricing call ran",
              status: "FAIL" as const,
              expected: "a pricing run",
              actual: String(pricingError),
            },
          ]
        : []),
      ...(await verifyProducts(f.session, quoteId, {
        quoteId,
        products: s.products ?? [],
        // The Configure panel placed these, and it adds a bundle's required, default components as
        // further lines — the same arithmetic the wait above used. See `ProductChoice.expectedLineCount`.
        placedVia: "configure",
        ...(recipientIds.length ? { recipientIds } : {}),
      })),
    ];

    // ── The SCREEN half — and the summary strip is what carries it ──
    //
    // In a UI run the figures are read from the screenshot and compared against the SAME baseline an API run
    // uses — that parity is the point. The org checks above prove the
    // platform computed something; they say nothing about what a person reading the quote is shown. The
    // `Quote Summary` strip under the grid is the assertable arithmetic, and it is present even at zero lines
    // (`Grand Total USD 0.00`), so it is a real before/after rather than only an end state.
    await shoot(f, browser, "products");
    const shown = await browser.visibleText();

    const grandOnScreen = MONEY_AFTER("Grand Total").exec(shown);
    const screenTotal = grandOnScreen ? Number(grandOnScreen[2]!.replace(/,/g, "")) : null;

    const quote = await f.session.queryRows<{ GrandTotal: number | null; TotalPrice: number | null }>(
      `SELECT GrandTotal, TotalPrice FROM Quote WHERE Id = '${quoteId}'`,
    );
    // The same fallback `orders.ts` uses: an org that populates one and not the other must not read as zero.
    const orgTotal = quote[0]?.GrandTotal ?? quote[0]?.TotalPrice ?? null;

    // A price was SET — the operational gate, and deliberately not a comparison against the price book: the
    // book is the catalog's yardstick, and inside a quote test computed ≠ book is NORMAL once attributes or
    // tiers are involved. The split is settled; do not collapse it.
    //
    // ── "Not zero" is the WRONG universal expectation — measured on "Self Installation Kit", USD 0 ──
    //
    // The blunt `screenTotal > 0` was written to catch pricing NOT running at all, and it also rejects a
    // cart that is legitimately free: a $0 total the pricing call correctly computed reads identically to
    // a $0 total nothing ever priced. Only the CAPTURE can tell the two apart, so it is asked: when every
    // line's own `expectedUnitPrice` is a KNOWN number (not merely absent) and they sum to zero, zero is
    // the expected answer. `expectedUnitPrice` missing on any line means the capture does not actually
    // know what this cart should cost, and the stricter "must be positive" check is what still catches a
    // pricing call that silently did nothing.
    const priced = s.products ?? [];
    const allPricesKnown = priced.length > 0 && priced.every((p) => p.expectedUnitPrice != null);
    const expectedTotal = priced.reduce((sum, p) => sum + (p.expectedUnitPrice ?? 0) * (p.quantity ?? 1), 0);
    const expectsZero = allPricesKnown && expectedTotal === 0;
    checks.push({
      step: "5",
      what: "the quote SHOWS the expected grand total · read from the SCREEN",
      status: expectsZero
        ? screenTotal === 0
          ? "PASS"
          : "FAIL"
        : screenTotal !== null && screenTotal > 0
          ? "PASS"
          : "FAIL",
      expected: expectsZero
        ? "0 — every product on this quote is free by the capture's own expected price"
        : "a non-zero grand total on the page",
      actual: screenTotal === null ? "the page prints no grand total" : String(screenTotal),
    });

    // The pair. `screen ≠ org` is a DISPLAY defect; `org ≠ expected` is behavioural — which is why the two
    // reads are separate checks with separate labels rather than one collapsed verdict.
    checks.push({
      step: "5",
      what: "the grand total on the SCREEN matches the one in the ORG",
      status:
        screenTotal !== null && orgTotal !== null && Math.abs(screenTotal - orgTotal) < 0.01
          ? "PASS"
          : "FAIL",
      expected: orgTotal === null ? "a grand total on the quote record" : String(orgTotal),
      actual: screenTotal === null ? "the page prints no grand total" : String(screenTotal),
    });

    // Reported, not asserted: the subtotal is the sum of LIST and the grand total the sum of NET, so they are
    // equal on a clean cart and legitimately different under a discount. A check would have to know which
    // scenario it is in; a reader can see it.
    const subOnScreen = MONEY_AFTER("Subtotal").exec(shown);
    checks.push({
      step: "5",
      what: "the quote's subtotal · read from the SCREEN",
      status: "INFO",
      actual: subOnScreen ? subOnScreen[2]! : "the page prints no subtotal",
    });

    return checks;
  },
};

/**
 * Which catalog offers this product, read from the org.
 *
 * `ProductCategoryProduct` is the junction from a product to a category, and a category belongs to a catalog —
 * all native ARM objects, no namespace. A product in several catalogs returns the first and the caller logs
 * which one it used: any catalog that offers it can add it, and picking one is not a judgement about the
 * others.
 *
 * `null` means the product is in no category at all, which is a real finding rather than an error — a product
 * chosen by role from a capture may simply not be catalogued, and then no UI route can reach it.
 */
async function catalogOf(
  f: FlowContext,
  productId: string,
): Promise<{ catalog: string; category: string } | { refusal: string } | null> {
  const rows = await f.session.queryRows<{
    ProductCategory: { Name: string | null; Catalog: { Name: string | null } | null } | null;
  }>(
    `SELECT ProductCategory.Name, ProductCategory.Catalog.Name ` +
      `FROM ProductCategoryProduct WHERE ProductId = '${productId}'`,
  );
  const placed = rows.flatMap((r) => {
    const catalog = r.ProductCategory?.Catalog?.Name;
    const category = r.ProductCategory?.Name;
    return catalog && category ? [{ catalog, category }] : [];
  });
  const chosen = chooseCatalog(placed, f.scenario["catalog"] as string | undefined);
  if (!chosen || "refusal" in chosen) return chosen;
  // The chooser and the picker address a catalog by NAME, so two catalogs sharing one are one address.
  const same = await f.session.queryRows<{ Id: string }>(
    `SELECT Id FROM ProductCatalog WHERE Name = '${chosen.catalog.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`,
  );
  if (same.length > 1) {
    return {
      refusal:
        `${same.length} catalogs are named "${chosen.catalog}", and the chooser shows a catalog by its name only — ` +
        `picking one would be a guess. This is a finding about the catalogs, not about the run`,
    };
  }
  return chosen;
}

/**
 * Which catalog a product is browsed through, from where the ORG places it — `ProductCategoryProduct` rows, each
 * naming a category and its catalog. One catalog: that one (its categories sorted, so the choice is the same on
 * every run). Several catalogs: the one the scenario names (`scenario.catalog`) when it is among them, otherwise a
 * refusal naming them — browsing the product through the first row the org happened to return would make the run
 * depend on a query's order.
 */
export function chooseCatalog(
  placed: ReadonlyArray<{ catalog: string; category: string }>,
  declared?: string,
): { catalog: string; category: string } | { refusal: string } | null {
  if (!placed.length) return null;
  const catalogs = [...new Set(placed.map((p) => p.catalog))].sort();
  const catalog = catalogs.length === 1 ? catalogs[0]! : declared && catalogs.includes(declared) ? declared : undefined;
  if (!catalog) {
    return {
      refusal:
        `the product is offered through ${catalogs.length} catalogs (${catalogs.join(", ")})` +
        (declared ? `, and scenario.catalog "${declared}" is not one of them` : "") +
        ` — which one to browse is a choice, not a fact the org settles. Name it in scenario.catalog`,
    };
  }
  const category = placed.filter((p) => p.catalog === catalog).map((p) => p.category).sort()[0]!;
  return { catalog, category };
}
