// ══════════════════════════════════════════════════════════
// ── Step 2, driven through the UI ──────────────────────────
// ══════════════════════════════════════════════════════════
//
// The Opportunity, created by filling Salesforce's own New Opportunity modal and LINKED to the Account
// step 1 created — through the lookup, the way a person does it, not by writing a foreign key.
//
// ── Every value comes from a READ, and that is what makes this comparable to the API step ──
//
// Hard rule #2: the tool reads, it does not know. So the stage and the close date are taken from the
// SAME resolved context the API path uses (`ctx.stageName`, `ctx.closeDate`, both read from this org),
// which means the two executors put identical values in and any difference in the result is the product's,
// not the tool's.
//
// `Forecast Category` is the interesting one. It is REQUIRED on this org's layout, it is not defaulted,
// and its values are one org's configuration — so it can be neither hardcoded here nor typed into a
// config. The step READS the picklist's own options and takes the first real one. That rule survives the
// next org; a value would not.
//
// ── What the modal actually contains, measured 2026-07-30 ──
//
//   * Opportunity Name      text, required
//     Account Name          LOOKUP, not required — but the flow needs the link
//     Amount                text
//     Opportunity Record Type   read-only (the org default)
//   * Stage                 picklist, "--None--"
//     Start Date            date
//   * Close Date            date, format 12/31/2024
//   * Opportunity Currency  picklist, already defaulted
//   * Forecast Category     picklist, "--None--"  ← required AND not defaulted
//   buttons                 Cancel · Save & New · Save

import type { BrowserDriver } from "@rlm/contracts";
import { compareName, recordTypeCheck, type ChainCheck } from "../../quote-chain";
import { NAVIGATION_PARAMS, recordPath, requireBrowser } from "./browser";
import { action, shoot } from "./evidence";
import { adoptSavedRecord, asModalDate, chooseRecordTypeIfAsked, enterFills, linkParent, openChildForm, RECORD_TYPE_PARAMS, SAVE_PARAMS, saveAndConfirm } from "./forms";
import { composeParams } from "../contract";
import { caption, FIELD } from "../declared";
import { forecastCategoryOf } from "../../context";
import { layoutHasField } from "../../create-form";
import { makePrerequisites, planForm, readBackFills } from "../form-plan";
import { RESOLVED_FROM_THE_ORG, type FlowContext, type FlowStep } from "../step";

/** How long to let the New Opportunity modal render its form. Same basis as step 1's. */
const MODAL_READY_MS = 25_000;
/** Same basis as `quote.ts`'s `STATUS_READY_MS` — the path component's own re-render window. */
const STAGE_READY_MS = 25_000;

/**
 * The placeholder a Lightning picklist shows when nothing is chosen.
 *
 * Matched loosely on purpose — the platform renders it with surrounding dashes and the exact form has
 * varied. It is a UI convention, not an org fact, so it belongs in Zone A.
 */
const NONE_OPTION = /^-+\s*none\s*-+$/i;

/**
 * Set the Opportunity's price book through the Details tab's INLINE EDIT.
 *
 * The Details TAB: clicking it on sight returned false headless and true headed, a timing flake
 * rather than a wrong selector, so it is waited for like every other control here.
 *
 * **What IS established, by measurement:**
 *
 *   · `Edit Price Book` exists on an Opportunity with NO price book — it is in the page's button list, named
 *     by its INNER TEXT with no aria-label.
 *   · it is hidden until the field is hovered, so `offsetParent` is null and `isVisible()` is false. The
 *     driver now force-clicks as a last resort for exactly this shape.
 *   · timing is ruled out: with the render settle at 2.5 s the pencil was still not found.
 *
 * **The one thing left:** the step's `clickButton("Details")` does not open the tab. A direct
 * `getByRole("tab", {name: /^Details$/})` click does — a standalone probe then found every control on the
 * tab. So `clickButton` is matching something else named "Details" (the walker sees `button, a`; a tab is an
 * anchor, so it can match a WRONG one) and reporting success. The port needs a real tab click, or the walker
 * needs to prefer `role="tab"` — measure which, then wire this in. Every failure so far has been a control
 * reported missing while the tab behind it was never opened.
 *
 * Skipped with a stated reason rather than failing when the org resolved no book name — a step that cannot
 * name what to choose must not pick something.
 */
async function setPriceBookInline(f: FlowContext, browser: BrowserDriver): Promise<void> {
  const bookName = f.ctx.pricebookName;
  if (!bookName) {
    f.log?.("Opportunity (UI) · no price-book NAME resolved for this org — leaving the field as it is");
    return;
  }
  // ── Whether the field is on the page is asked of the PAGE first, and the layout only explains ──
  //
  // `/ui-api/layout` returns the classic page LAYOUT. A Lightning record page can render a field the layout
  // does not carry (Dynamic Forms), and measured on a second org exactly that: the layout answered "no Price
  // Book" while the page offered `Edit Price Book` and a previous UI run had set it there. Skipping on the
  // layout's word therefore stopped setting a field a person CAN set. So the control is tried first; the
  // layout is read only when the control is absent, to say whether that absence is the org's configuration
  // (INFO — the price book is chosen downstream) or a defect (FAIL, as before).
  // ── Go to the OPPORTUNITY first, and this one line was the entire bug ──
  //
  // Creating from a related list leaves the browser on the PARENT. The failure screenshot showed the Account
  // page with the Account's own Details tab open and a green banner reading *Opportunity "…" was created* —
  // so the tab click had worked perfectly, on the wrong record, and `Edit Price Book` was correctly absent.
  //
  // Five probes and four failed runs went to controls that were exactly where they should be. The evidence
  // said so from the first failure: the frame carried the Account's name in its header. **Read the screenshot
  // before theorising about the selector.**
  const opportunityId = f.produced["opportunityId"] as string;
  await browser.goto(recordPath(f, "Opportunity", opportunityId));

  const detailsTab = (f.scenario["detailsTabCaption"] as string | undefined) ?? "Details";
  const editCaption = (f.scenario["editPriceBookCaption"] as string | undefined) ?? "Edit Price Book";
  const bookLabel = (f.scenario["priceBookLabel"] as string | undefined) ?? "Price Book";
  const saveCaption = (f.scenario["saveCaption"] as string | undefined) ?? "Save";

  // ── The tab is WAITED for, not clicked on sight ──
  //
  // Measured both ways: headless with no pacing, `clickButton("Details")` returned false — the tab was not
  // there yet; headed with 600 ms of pacing the same call returned true and the Details content appeared. So
  // the selector was right and the timing was wrong, which is the definition of the flake this project keeps
  // finding. Waiting removes it, and it is the same rule every other control here already follows.
  const tab = await browser.waitForButton(detailsTab, MODAL_READY_MS);
  if (!tab.appeared || !(await browser.clickButton(detailsTab))) {
    await shoot(f, browser, "opportunity-details-tab-not-found");
    throw new Error(`Opportunity (UI): no "${detailsTab}" tab on the Opportunity page`);
  }
  // ── Clicked WITHOUT waiting for visibility, and that is the whole fix ──
  //
  // Measured: `Edit Price Book` IS in the DOM on an Opportunity with no price book — it appears in the page's
  // button list, named by its inner text with no aria-label. What it is NOT is *visible*: an inline-edit
  // pencil stays hidden until the field is hovered, so `offsetParent` is null for the walker and
  // `isVisible()` is false for a locator.
  //
  // So requiring visibility first was the defect, not the selector. Three runs were spent reporting "no Edit
  // Price Book control" about a control that was there the whole time. Playwright moves the mouse to an
  // element as part of clicking it, which reveals the pencil — so the click alone is the right act.
  //
  // The appear-poll is deliberately NOT relaxed to fix this. `isButtonVisible` meaning "actually visible" is
  // what makes step 12's "the Fulfill button appears once the Contract is Activated" a real assertion.
  if (!(await browser.clickButton(editCaption))) {
    const onLayout = await layoutHasField((p) => f.session.read(p), "Opportunity", "Pricebook2Id", {
      ...(f.ctx.recordTypes?.Opportunity ? { recordTypeId: f.ctx.recordTypes.Opportunity.id } : {}),
    });
    f.produced["opportunityPricebookOnLayout"] = onLayout;
    if (!onLayout) {
      f.log?.(
        `Opportunity (UI) · no "${editCaption}" control, and the Opportunity layout has no Price Book field for ` +
          `this user — a person cannot set it here, so the step does not; the price book is chosen downstream`,
      );
      return;
    }
    await shoot(f, browser, "opportunity-price-book-pencil-not-found");
    throw new Error(
      `Opportunity (UI): no "${editCaption}" control on the Details tab — ` +
        `set scenario.editPriceBookCaption if this org labels it differently`,
    );
  }
  if (!(await browser.selectLookup(bookLabel, bookName))) {
    await shoot(f, browser, "opportunity-price-book-not-chosen");
    throw new Error(
      `Opportunity (UI): could not choose the price book "${bookName}" — it was read from THIS org, so it ` +
        `exists; this is the control or the search index`,
    );
  }
  f.produced["opportunityPricebookOnLayout"] = true;
  await action(f, browser, `chose the price book "${bookName}" on the Details tab`);

  // ONE Save for the whole form. Through the shared saver, because an inline edit can raise the same
  // "Continue with save?" dialog a modal does.
  if (!(await saveAndConfirm(f, browser, saveCaption))) {
    await shoot(f, browser, "opportunity-price-book-not-saved");
    throw new Error(`Opportunity (UI): the price book was chosen but the form did not save`);
  }
  await action(f, browser, "saved the price book");
  f.log?.(`Opportunity (UI) · price book "${bookName}" set through the Details tab`);
}

function opportunityNameFor(f: FlowContext): string {
  return f.naming.testDataName({
    kind: "opportunity",
    method: f.method,
    now: f.now,
    runShort: f.runShort,
    ...(f.scenarioCode ? { scenario: f.scenarioCode } : {}),
  });
}

export const uiCreateOpportunity: FlowStep = {
  id: "1",
  name: "Opportunity created through the UI",
  tag: "standard",
  // A PART of step 1, not a step of its own: `uiStep1AccountAndOpportunity` composes these declarations.
  params: composeParams(
    [
      FIELD.fieldValues,
      {
        name: "stage",
        type: "text",
        required: false,
        meaning: "The stage to choose; without it the first open stage the org offers is taken",
      },
      {
        name: "forecastCategory",
        type: "text",
        required: false,
        meaning: "The forecast category to choose; without it the one the org maps to the stage is taken",
      },
      FIELD.saveCaption,
      caption("opportunitiesListCaption", "Caption of the Opportunities related list on the Account page"),
      caption("relatedNewCaption", "Caption of the New button on a related list"),
      caption("opportunityNameLabel", "Label of the Opportunity Name field"),
      caption("opportunityAccountLabel", "Label of the Account lookup on the Opportunity form"),
      caption("forecastCategoryLabel", "Label of the Forecast Category field"),
      caption("detailsTabCaption", "Caption of the Details tab on the Opportunity page"),
      caption("editPriceBookCaption", "Caption of the inline control that edits the price book"),
      caption("priceBookLabel", "Label of the Price Book field"),
    ],
    NAVIGATION_PARAMS,
    RECORD_TYPE_PARAMS,
    SAVE_PARAMS,
  ),
  effects: [
    {
      op: "create",
      object: RESOLVED_FROM_THE_ORG,
      decidedBy: "the org's own Opportunity create form — a required lookup it demands is created first",
      when: "the Opportunity create form requires a lookup to a record that does not exist yet",
    },
    { op: "create", object: "Opportunity", when: "always" },
    {
      op: "update",
      object: "Opportunity",
      when: "the org resolved a price book and the Opportunity page lets this user set it",
    },
  ],
  requires: ["accountId", "accountName"],
  provides: ["opportunityId", "opportunityName", "opportunityStage", "opportunityRoute", "opportunityFormPlan", "opportunityPricebookOnLayout"],

  async run(f: FlowContext): Promise<void> {
    const browser = requireBrowser(f, "2");
    const name = opportunityNameFor(f);
    const saveCaption = (f.scenario["saveCaption"] as string | undefined) ?? "Save";

    // ── The form is READ, planned and its prerequisites made BEFORE the browser touches anything ──
    //
    // A field nothing can supply refuses here, with nothing created; a required lookup's record is created
    // now (ledgered), so the form can point at it. See create-form.ts for the sources and why each exists.
    const planned = await planForm(f, "Opportunity", "UI", { who: "Opportunity (UI)" });
    await makePrerequisites(f, planned, f.produced["accountId"] as string, "Opportunity (UI)");

    // ── Created FROM the Account when the org offers that; otherwise from the object, linked in the lookup ──
    //
    // The route is the Account first, then the Opportunity FROM it — the parent arrives pre-filled, and the
    // related-list button is part of what a person exercises. The Account's page carries several buttons
    // named exactly `New`, one per related list, so the click is scoped to the list by its NAME. Measured on a
    // second org: that list has no `New` on the Account layout, and a substring match had clicked `New` in a
    // sibling list (`Opportunities (<a custom lookup's label>)`), filling a different lookup. `openChildForm` takes the
    // list-view route there and says so.
    const accountId = f.produced["accountId"] as string;
    const listCaption = (f.scenario["opportunitiesListCaption"] as string | undefined) ?? "Opportunities";
    const newCaption = (f.scenario["relatedNewCaption"] as string | undefined) ?? "New";
    const route = await openChildForm(
      f,
      browser,
      {
        who: "Opportunity (UI)",
        parentObject: "Account",
        parentId: accountId,
        listCaption,
        newCaption,
        childObject: "Opportunity",
        listViewNewCaption: newCaption,
      },
      MODAL_READY_MS,
    );
    f.produced["opportunityRoute"] = route;

    // Creating from a related list can open a record-type CHOOSER before the form — measured on this org,
    // and it is why an earlier version timed out waiting for a Save button that dialog does not have.
    await chooseRecordTypeIfAsked(f, browser, "Opportunity", saveCaption, MODAL_READY_MS);

    // Readiness is the Save button, for the reason step 1 records: the framework's spinner clears before a
    // modal's form paints, so any earlier signal races the form.
    const ready = await browser.waitForButton(saveCaption, MODAL_READY_MS);
    if (!ready.appeared) {
      await shoot(f, browser, "opportunity-modal-never-opened");
      throw new Error(`Opportunity (UI): the New Opportunity modal did not render within ${MODAL_READY_MS} ms`);
    }

    const nameLabel = (f.scenario["opportunityNameLabel"] as string | undefined) ?? "Opportunity Name";
    if (!(await browser.fillField(nameLabel, name))) {
      await shoot(f, browser, "opportunity-name-not-found");
      throw new Error(`Opportunity (UI): no field labelled "${nameLabel}" on the New Opportunity modal`);
    }

    // ── From the parent the Account arrives PRE-FILLED, so this step does not set it ──
    //
    // That is the whole point of creating from the parent: the platform relates the record, and `verify`
    // then asserts the relationship the PLATFORM made rather than one this step typed. A step that filled
    // the lookup anyway would be testing its own write. On the object route there is no parent to relate
    // from, so the lookup is used the way a person uses it — searched by the run-unique name.
    //
    // Not asserted here on the page — `verify` reads `Opportunity.AccountId` from the org, which is the
    // only evidence that the link exists rather than merely being displayed.
    await linkParent(f, browser, "Opportunity (UI)", route, {
      label: (f.scenario["opportunityAccountLabel"] as string | undefined) ?? "Account Name",
      parentId: accountId,
      parentObject: "Account",
    });

    // ── Stage: the scenario may NAME one; otherwise the value read from this org ──
    //
    // Default is `ctx.stageName` — "the first open stage", resolved by reading the org, which is also what
    // the API executor uses, so the two stay comparable when nothing is named. A scenario naming a different
    // one is a legitimate business choice (an opportunity that starts further along), and it is the same
    // shape as Forecast Category below: Zone B names the value, Zone A verifies it is on offer.
    //
    // Refused rather than substituted when the named stage is not offered: a run that quietly picked
    // something else would report a verdict on an opportunity nobody asked for.
    const wantedStage = f.scenario["stage"] as string | undefined;
    const offeredStages = (await browser.optionsOf("Stage")).filter((o) => !NONE_OPTION.test(o));
    if (wantedStage && !offeredStages.includes(wantedStage)) {
      await shoot(f, browser, "opportunity-stage-not-offered");
      throw new Error(
        `Opportunity (UI): the scenario asks for stage "${wantedStage}" but this org offers ` +
          `${offeredStages.join(", ")}`,
      );
    }
    const stage = wantedStage ?? f.ctx.stageName;
    if (!(await browser.selectOption("Stage", stage))) {
      await shoot(f, browser, "opportunity-stage-not-set");
      throw new Error(`Opportunity (UI): could not choose stage "${stage}" — it is on this org's list`);
    }
    // Remembered, because `verify` must assert what was CHOSEN, not what the default would have been.
    f.produced["opportunityStage"] = stage;
    f.log?.(
      `Opportunity (UI) · Stage "${stage}"` +
        (wantedStage ? " (named by the scenario)" : " (first open stage, read from this org)"),
    );
    const closeDate = asModalDate(f.ctx.closeDate);
    if (!(await browser.fillField("Close Date", closeDate))) {
      await shoot(f, browser, "opportunity-close-date-not-set");
      throw new Error(`Opportunity (UI): no "Close Date" field to fill with ${closeDate}`);
    }

    // ── Forecast Category: the ENGAGEMENT names it, else the STAGE's own mapping ──
    //
    // Required here and not defaulted. An earlier version took "the first real option" — a reading-not-knowing
    // rule that produced `Omitted`, which means EXCLUDED FROM THE FORECAST. The walkthrough recording shows
    // the build author choosing **`Pipeline`**, so the first-option rule was quietly creating a materially
    // different record while looking principled.
    //
    // The value the API door gets without asking is the org's mapping of the chosen stage
    // (`OpportunityStage.ForecastCategoryName`) — so that is the default here, and the two doors create the
    // same record. Only when the stage maps to nothing is the first offered option taken, and the log says it
    // was arbitrary.
    const forecastLabel = (f.scenario["forecastCategoryLabel"] as string | undefined) ?? "Forecast Category";
    const wanted = f.scenario["forecastCategory"] as string | undefined;
    const offered = await browser.optionsOf(forecastLabel);
    const real = offered.filter((o) => !NONE_OPTION.test(o));

    if (real.length === 0) {
      // A layout without this field, or a picklist already carrying a value: both reach here legitimately.
      f.log?.(`Opportunity (UI) · "${forecastLabel}" offered no selectable option — left as the form had it`);
    } else {
      if (wanted && !real.includes(wanted)) {
        await shoot(f, browser, "opportunity-forecast-not-offered");
        throw new Error(
          `Opportunity (UI): the scenario asks for "${forecastLabel}" = "${wanted}" but this org offers ` +
            `${real.join(", ")} — a run that silently picked something else would report a verdict on a ` +
            `record nobody asked for`,
        );
      }
      const mapped =
        stage === f.ctx.stageName
          ? f.ctx.forecastCategory
          : await forecastCategoryOf((q) => f.session.queryRows(q), stage);
      // The mapping is stored as the picklist VALUE; the option shows the label. Compared loosely so a
      // value like `BestCase` still finds `Best Case`.
      const loose = (v: string) => v.replace(/\s+/g, "").toLowerCase();
      const mappedOption = mapped ? real.find((o) => loose(o) === loose(mapped)) : undefined;
      const choice = wanted ?? mappedOption ?? real[0]!;
      if (!(await browser.selectOption(forecastLabel, choice))) {
        await shoot(f, browser, "opportunity-forecast-not-set");
        throw new Error(`Opportunity (UI): could not choose "${choice}" in "${forecastLabel}" — it was on offer`);
      }
      f.log?.(
        `Opportunity (UI) · ${forecastLabel} "${choice}"` +
          (wanted
            ? " (named by the scenario)"
            : mappedOption
              ? ` (the stage "${stage}" maps to it — what an API insert gets)`
              : ` — ARBITRARY: first of ${real.length} offered, the stage maps to ${mapped ? `"${mapped}", not offered` : "none"}`),
      );
    }

    // ── Everything else the form requires, from the plan ──
    await enterFills(f, browser, "Opportunity (UI)", planned.fills);

    await action(f, browser, "filled the New Opportunity form");

    // Save, and answer the "Continue with save?" dialog this org's layout raises — choosing a Stage changes
    // which fields are visible, and the platform asks before discarding hidden-field updates.
    if (!(await saveAndConfirm(f, browser, saveCaption))) {
      await shoot(f, browser, "opportunity-save-not-clicked");
      throw new Error(
        `Opportunity (UI): the save did not go through — either no "${saveCaption}" button, or a confirmation ` +
          `dialog appeared and could not be answered`,
      );
    }

    f.produced["opportunityName"] = name;
    f.log?.(`Opportunity (UI) · saved "${name}", waiting for the record to be readable`);

    // The browser created it, so `create()` never ran and the ledger never saw it. Adopted here, against a
    // name unique to this run — inference at adoption time, deletion still only by recorded Id.
    const id = await adoptSavedRecord(f, browser, "Opportunity", name, "Opportunity (UI)");
    await action(f, browser, "saved the Opportunity");
    f.produced["opportunityId"] = id;

    // The reference document makes the price book part of THIS step: "Set `Opportunity.Pricebook2Id`", with
    // "the Opportunity has a Price Book" as its verify. The form never asks, so it happens on the Details tab.
    await setPriceBookInline(f, browser);
  },

  async verify(f: FlowContext): Promise<ChainCheck[]> {
    const browser = requireBrowser(f, "2");
    await shoot(f, browser, "opportunity-opportunity");

    const id = f.produced["opportunityId"] as string | undefined;
    const name = f.produced["opportunityName"] as string | undefined;
    const accountId = f.produced["accountId"] as string | undefined;
    const checks: ChainCheck[] = [];

    checks.push({
      step: "1",
      what: "the Opportunity exists in the org, read back after a UI save",
      status: id ? "PASS" : "FAIL",
      expected: "an Opportunity id",
      actual: id ?? "none",
    });
    if (!id) return checks;

    const rows = await f.session.queryRows<{
      Name: string;
      AccountId: string | null;
      StageName: string;
      RecordTypeId?: string | null;
      CurrencyIsoCode?: string | null;
    }>(
      `SELECT Name, AccountId, StageName${f.ctx.recordTypes?.Opportunity ? ", RecordTypeId" : ""}${f.ctx.currency ? ", CurrencyIsoCode" : ""} ` +
        `FROM Opportunity WHERE Id = '${id}'`,
    );
    const row = rows[0];

    if (f.ctx.currency) checks.push({
      step: "1",
      what: "Opportunity currency",
      status: row?.CurrencyIsoCode === f.ctx.currency ? "PASS" : "FAIL",
      expected: f.ctx.currency,
      actual: row?.CurrencyIsoCode ?? "none",
    });

    // The name this door typed, read back — the SAME check the API door makes (`compareName`, which accepts
    // an org that keeps our name inside its own convention). It used to read the name and compare it to
    // nothing.
    if (name) checks.push({ ...compareName("1", "Opportunity", name, row?.Name), decidedBy: "test" });

    // The same row the API door reports: the chooser answered with the resolved type, and this reads back
    // whether the org stored it.
    const rtRow = recordTypeCheck("1", "Opportunity", f.ctx, row?.RecordTypeId);
    if (rtRow) checks.push(rtRow);

    // What the plan made this step enter, read back from the org.
    checks.push(...(await readBackFills(f, "Opportunity", id, "UI")));

    // The point of the whole step: the lookup actually related the two records. A screenshot of a chosen
    // lookup proves the CONTROL was used; only this proves the LINK exists.
    const fromParent = f.produced["opportunityRoute"] !== "object";
    checks.push({
      step: "1",
      what: fromParent
        ? "the Opportunity was created FROM the Account and carries the link"
        : "the Opportunity carries the link to the Account chosen in its lookup",
      status: row?.AccountId && row.AccountId === accountId ? "PASS" : "FAIL",
      expected: accountId ?? "step 1's Account id",
      actual: row?.AccountId ?? "no Account related",
    });

    // ── The PRICE BOOK, asserted because the API executor asserts it ──
    //
    // Found by comparing the two executors on the same two steps: the API step checks that the Opportunity
    // has a price book and that it is the resolved one, and the UI step checked neither. Two PASSes under
    // one step number were therefore not the same claim — which defeats the point of `method` swapping
    // labels only.
    //
    // It is not a formality here. The API step SETS `Pricebook2Id`; the New Opportunity form never asked
    // for one. So whether a UI-created Opportunity has a price book at all is a fact about the platform,
    // and it decides whether step 5 has anything to price. Reported as INFO rather than FAIL when absent:
    // a missing price book is the platform's behaviour on this route, not a defect of this step, and the
    // report should say so rather than blame the click.
    const pb = await f.session.queryRows<{ Pricebook2Id: string | null }>(
      `SELECT Pricebook2Id FROM Opportunity WHERE Id = '${id}'`,
    );
    const bookId = pb[0]?.Pricebook2Id ?? null;
    // INFO, not FAIL, when the layout offers no Price Book: the step could not set what a person cannot, and
    // a FAIL would blame the click for the org's page design. The API door, which sets it, still asserts it.
    const offLayout = f.produced["opportunityPricebookOnLayout"] === false;
    checks.push({
      step: "1",
      // FAIL now that the step sets it: the reference document's step 1 requires a price book, and step 5 has
      // nothing to price without one.
      what: offLayout
        ? "the Opportunity has a price book — this org's Opportunity layout offers no Price Book field"
        : "the Opportunity has a price book",
      status: bookId ? "PASS" : offLayout ? "INFO" : "FAIL",
      expected: f.ctx.pricebookId,
      actual: bookId ?? (offLayout ? "none — not settable through this layout" : "none — a UI-created Opportunity carries no price book on this route"),
    });
    if (bookId) {
      checks.push({
        step: "1",
        what: "the Opportunity's price book is the one resolved from this org",
        status: bookId === f.ctx.pricebookId ? "PASS" : "FAIL",
        expected: f.ctx.pricebookId,
        actual: bookId,
      });
    }

    // Against what was CHOSEN. Comparing to the org default would pass by luck when a scenario names the
    // default and fail wrongly whenever it names anything else.
    const chosenStage = (f.produced["opportunityStage"] as string | undefined) ?? f.ctx.stageName;
    checks.push({
      step: "1",
      what: "the Opportunity carries the stage this run chose · read from the ORG",
      status: row?.StageName === chosenStage ? "PASS" : "FAIL",
      expected: chosenStage,
      actual: row?.StageName ?? "not readable",
    });

    // ── The same fact, read from the SCREEN — the first place this rule was wired ──
    //
    // Information must not be pulled from the API to stand in for the screen. A UI test whose ACTUAL comes
    // only from SOQL proves the clicks made
    // the right records and proves nothing about what the UI shows. So the same fact is asserted twice, from
    // two independent places, and the two are labelled:
    //
    //   screen ≠ org      a DISPLAY defect — the record is right and the page is lying
    //   org ≠ expected    a behavioural defect — the click did not do what it should
    //
    // Collapsing them into one row would lose that distinction, which is the whole reason to read the screen.
    //
    // Read from the record page rather than the form: measured today, a FORM can display a value the save
    // refused, while a record page exists only if the record does.
    //
    // `pathShows`, not a raw `visibleText().includes(...)` — measured live: a path component visibly
    // showing a stage can still miss it in a page-wide text search, transiently, because the component
    // re-renders shortly after the page loads. See the port doc; this is the same fix as the Quote
    // status check just below in `quote.ts`, and the two are a pair for exactly that reason.
    const stageShown = await browser.pathShows(chosenStage, STAGE_READY_MS);
    checks.push({
      step: "1",
      what: "the Opportunity page SHOWS that stage · read from the SCREEN",
      status: stageShown ? "PASS" : "FAIL",
      expected: chosenStage,
      actual: stageShown ? chosenStage : "the page does not show it",
    });

    return checks;
  },
};
