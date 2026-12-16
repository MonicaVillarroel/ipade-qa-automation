// ══════════════════════════════════════════════════════════
// ── Step 11 through the UI — the Order from the Quote ──────
// ══════════════════════════════════════════════════════════
//
// The twin trick, applied to a STANDARD step: spread the API original and replace only `run`, so every
// assertion it makes about the Order — the amount against the quote's net total, one order product per quote
// line, the recipient links — applies to what the browser did. `verify` is a function on the step object, which
// is what makes this possible; a second copy of those checks would be free to drift.
//
// ── What the button actually opens, measured 2026-07-29 ──
//
// `Create Order` in the quote's header does not create anything. It opens a modal —
//
//   Communications: Create Orders from Quote
//   "Select an option to use for generating orders."
//     Create Single Order              "Create a single order from the quote."          enabled
//     Create Orders by Recipients      "…an order for each recipient."                  enabled here
//     Create Orders by Recipient Groups                          greyed: "No recipient groups found."
//     Create Order By Group                                      greyed: "No groups are associated …"
//
// — and the CHOICE is a test parameter rather than a detail. On a locations scenario `by Recipients` produces
// three Orders instead of one, which is a different assertion and a different cleanup cascade. So the card is
// named by the scenario, defaulting to the single-order route the API twin also takes; anything else would make
// the two doors build different things under one step number.
//
// The modal also prints WHY a card is disabled, which is worth knowing: it lets a run tell *"this quote has no
// groups"* from *"the control is broken"* — normally the hardest distinction to make from outside.
//
// ── One ordering constraint, and it is not ours ──
//
// `Reprice All` must have run before `Create Order` will consider the quote at all (recorded 2026-07-29). Step 5
// clicks it, so the flow satisfies this by construction — stated here because a run of step 11 alone would not.

import { stepOrder } from "../standard";
import { NAVIGATION_PARAMS, recordPath, requireBrowser } from "./browser";
import { composeParams } from "../contract";
import { caption, FIELD } from "../declared";
import { action, shoot, waitForByName, waitForTextGone } from "./evidence";
import { required, type FlowContext, type FlowStep } from "../step";

/** The header renders with the record. */
const HEADER_READY_MS = 25_000;
/** The chooser is raised by the click; its absence means the click did not open what it should have. */
const CHOOSER_MS = 25_000;
/** Order creation runs the platform's own generation, so this covers a round trip rather than a repaint. */
const ORDER_MS = 90_000;

export const uiStep11Order: FlowStep = {
  ...stepOrder,
  executor: "UI",
  // `...stepOrder` above brings the logical step's `key` and `what`. `params` and `effects` are stated
  // again because they are per DOOR: this implementation reads captions the API one never sees.
  params: composeParams(
    [
      FIELD.repriceCaption,
      caption("createOrderCaption", "Caption of the Create Order button on the Quote page"),
      caption("createOrderOption", "Caption of the option that creates a single order"),
      caption("orderChooserNextCaption", "Caption of the Next button on the order chooser"),
      caption("orderChooserTitle", "Title of the dialog that creates orders from a quote"),
    ],
    NAVIGATION_PARAMS,
  ),
  effects: [
    { op: "update", object: "Quote", when: "the page offers a re-price before ordering" },
    { op: "update", object: "QuoteLineItem", when: "the page offers a re-price before ordering" },
    { op: "create", object: "Order", when: "always" },
    { op: "create", object: "OrderItem", when: "by the platform, with the Order" },
  ],

  async run(f: FlowContext): Promise<void> {
    const browser = requireBrowser(f, "11");
    const quoteId = required<string>(f, "quoteId");
    const quoteName = f.produced["quoteName"] as string | undefined;

    const createCaption = (f.scenario["createOrderCaption"] as string | undefined) ?? "Create Order";
    // The single-order route by default, because it is the one the API twin takes. A scenario wanting one order
    // per recipient names that card instead — and then it is asking a different question, deliberately.
    const optionCaption = (f.scenario["createOrderOption"] as string | undefined) ?? "Create Single Order";

    await browser.goto(recordPath(f, "Quote", quoteId));

    // ── Re-price FIRST — the staleness trap the API twin already encodes, measured here through the UI ──
    //
    // The margin calculation (step 6) writes cost and per-line margin back onto every line, and ANY line
    // update after pricing invalidates it (roadmap, do-not-undo). Run without this, the chooser's flow
    // FINISHES with no Order and a toast that names its own remedy: *"We couldn't create the order because
    // the prices aren't updated. Click Reprice All and try again."* The API twin re-prices before creating;
    // this is the same remedy through the same button a person would use.
    const repriceCaption = (f.scenario["repriceCaption"] as string | undefined) ?? "Reprice All";
    const repriceReady = await browser.waitForButton(repriceCaption, HEADER_READY_MS);
    if (repriceReady.appeared && (await browser.clickButton(repriceCaption))) {
      // 5 s, not 20: the toast is EVIDENCE, never a condition — the assertion is the Order's own
      // existence below. Measured cost of the wider window: a re-price that shows no toast (which is
      // the normal case on this org) spent the full 20 s waiting for something optional.
      const repriceToast = await browser.waitForToast(5_000);
      f.log?.(`Order (UI) · re-priced before ordering${repriceToast ? ` — ${repriceToast.replace(/\s+/g, " ").slice(0, 80)}` : ""}`);
      await action(f, browser, "re-priced the quote before ordering");
    } else {
      f.log?.(`Order (UI) · "${repriceCaption}" not clickable — proceeding; the flow will say if prices are stale`);
    }

    const header = await browser.waitForButton(createCaption, HEADER_READY_MS);
    if (!header.appeared) {
      await shoot(f, browser, "order-button-not-found");
      throw new Error(
        `Order (UI): no "${createCaption}" button on the Quote page within ${HEADER_READY_MS} ms — set ` +
          `scenario.createOrderCaption if this org names it differently`,
      );
    }
    if (!(await browser.clickButton(createCaption))) {
      await shoot(f, browser, "order-button-not-clicked");
      throw new Error(`Order (UI): "${createCaption}" is present but could not be clicked`);
    }

    // ── The chooser is a FLOW, and its options are cards rather than buttons ──
    //
    // Measured on the real modal: five cards (the recording showed four — `Create Order By Field` has been added
    // since), two of them greyed WITH their reasons printed, and a footer carrying `Pause` and `Next`. So the act
    // is: pick a card, then advance the flow. The first version waited for the option as a BUTTON and timed out
    // while the modal sat open on screen — the failure frame is what said so.
    const nextCaption = (f.scenario["orderChooserNextCaption"] as string | undefined) ?? "Next";
    const chooser = await browser.waitForButton(nextCaption, CHOOSER_MS);
    if (!chooser.appeared) {
      await shoot(f, browser, "order-chooser-never-opened");
      const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
      throw new Error(
        `Order (UI): clicked "${createCaption}" but the chooser's "${nextCaption}" never appeared within ` +
          `${CHOOSER_MS} ms. This button opens a chooser and creates nothing by itself. The page says: ${said}`,
      );
    }
    await action(f, browser, `opened ${createCaption} — the platform's own order options`);

    if (!(await browser.clickCard(optionCaption))) {
      await shoot(f, browser, "order-option-not-clicked");
      throw new Error(
        `Order (UI): no card titled "${optionCaption}" in the chooser. It greys out options it cannot offer ` +
          `AND prints the reason underneath — read the frame before assuming the control is broken`,
      );
    }
    await action(f, browser, `chose "${optionCaption}"`);
    if (!(await browser.clickButton(nextCaption))) {
      await shoot(f, browser, "order-next-not-clicked");
      throw new Error(`Order (UI): the card was chosen but "${nextCaption}" could not be clicked`);
    }
    // ── A frame IMMEDIATELY after Next, and its absence was a defect in the DIAGNOSIS ──
    //
    // The failure frame below is taken after the 90-second wait, by which time a second flow screen — or an error
    // the flow printed — has long since closed or timed out. Two runs were spent looking at a Quote page that had
    // simply returned to normal. So this frame exists to catch what the flow does NEXT, not to prove anything.
    await action(f, browser, `advanced the chooser with "${nextCaption}"`);

    // ── The frame that matters is taken when the modal CLOSES ──
    //
    // Measured: immediately after `Next` the modal is still open and SPINNING, so the flow did start. Ninety
    // seconds later the page has returned to normal and the org has no Order. A flow that fails prints its
    // error and then closes, which means the only moment the reason is on screen is the moment of closing —
    // and neither of the two frames this step used to take was anywhere near it.
    //
    // So the run waits for the chooser to go, photographs THAT, and keeps the page's words. If the flow
    // refused, its message is in `closedWith` and lands in the error below instead of being lost.
    // ── The flow's own words, captured as EVIDENCE rather than pattern-matched into a decision ──
    //
    // Measured failure shape: the flow FINISHES ("YOUR FLOW FINISHED") having created nothing, and the
    // reason arrives as a transient toast. So the toast is read FIRST — miss it and the only diagnosis
    // evaporates with it. It is carried into the error below, never interpreted here: a success toast and
    // a refusal toast both land in the log, and the ORDER's existence is the only verdict.
    const flowToast = await browser.waitForToast(15_000);
    if (flowToast) f.log?.(`Order (UI) · the flow said: ${flowToast.replace(/\s+/g, " ").slice(0, 160)}`);

    // The button's caption was the gone-marker, and a one-word caption can be a SUBSTRING of text
    // that never leaves the page — measured: this org's own brand name contains the word, so the
    // chooser sat closed while the step reported it open for the full 90 s. The chooser's TITLE is
    // the marker that actually appears and disappears with the modal.
    const chooserTitle = (f.scenario["orderChooserTitle"] as string | undefined) ?? "Create Orders from Quote";
    const closed = await waitForTextGone(browser, chooserTitle, ORDER_MS);
    if (!closed) {
      // The finished screen holds the modal open until dismissed — close it so the page is usable,
      // best-effort: the Order query below is the assertion, not the modal's state.
      await browser.clickButton("Cancel and close");
    }
    const closedWith = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 400);
    await action(f, browser, closed ? "the chooser closed" : "the chooser finished and was dismissed");

    // ── The Order's name is the QUOTE's name, measured — which is what makes it findable ──
    //
    // The browser never says what it created, and this Order carries no name of our choosing. Measured on a real
    // run: `Order Name` comes back as the quote's own name, and the quote's name is unique per run because the
    // naming policy made it so. So the same by-name adoption every other UI step uses works here too.
    if (!quoteName) {
      throw new Error(
        `Order (UI): step 2 produced no quote name, so the Order it creates cannot be found by name. This is a ` +
          `bug in the earlier step's \`provides\`, not in the org`,
      );
    }
    const orderId = await waitForByName(f, "Order", quoteName, ORDER_MS);
    if (!orderId) {
      await shoot(f, browser, "order-not-created");
      const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
      throw new Error(
        `Order (UI): the chooser accepted "${optionCaption}" and ${closed ? "closed" : "finished"}, but no ` +
          `Order named "${quoteName}" is readable after ${ORDER_MS} ms.` +
          `${flowToast ? ` The flow's own toast: ${flowToast.replace(/\s+/g, " ").slice(0, 200)}.` : ""} ` +
          `What the page said as it closed: ${closedWith}. What it says now: ${said}`,
      );
    }
    f.session.recordPlatformCreated("Order", orderId, { Name: quoteName });

    const rows = await f.session.queryRows<{ OrderNumber: string | null }>(
      `SELECT OrderNumber FROM Order WHERE Id = '${orderId}'`,
    );
    // Both keys the API twin provides, by the same names: later steps `require` them, and a twin that produced
    // different keys would break the PLAN rather than the step.
    f.produced["orderId"] = orderId;
    f.produced["orderNumber"] = rows[0]?.OrderNumber ?? "";
    f.log?.(`Order (UI) · Order ${orderId} (${f.produced["orderNumber"]}) recorded in the ledger`);

    await browser.goto(recordPath(f, "Order", orderId));
    await action(f, browser, "the Order created from the quote");
  },
};
