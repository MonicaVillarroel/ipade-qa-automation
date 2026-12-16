// ══════════════════════════════════════════════════════════
// ── Step 2 through the UI — the Quote ──────────────────────
// ══════════════════════════════════════════════════════════
//
// The reference flow's step 2 is "Quote creation (RCA CPQ)". Here it is a person filling the New Quote
// modal and choosing the Opportunity step 1 made.
//
// ── Created FROM the Opportunity, which is the decided route ──
//
// The route is Account first, then an Opportunity FROM that Account, then a Quote FROM that Opportunity —
// and the recording agrees: frame 9:14:34 shows the Opportunity's `Quotes` tab with `Quotes (0)` and a
// `New Quote` button.
//
// The alternative — the New Quote modal by URL with the Opportunity chosen in its lookup — produces the
// same link with less to go wrong, and it was what this step did first. It is worth keeping as a SECOND
// scenario rather than as the default, because the two assert different things: the parent route tests the
// related-list button and the platform's pre-fill, the URL route tests only that a quote can be linked.
//
// ── What the modal actually contains, measured 2026-07-31 ──
//
//   Quote Number            read-only
//   * Quote Name            the ONLY required field
//     Opportunity Name      lookup — this is what relates the quote
//     Account Name          lookup
//     One Time Total · Recurring Total · Approval Level · Line Items   "calculated upon save"
//     Quote Record Type     read-only (the org default)
//     Start Date · Expiration Date   dates, format 12/31/2024
//     Status                Draft · Syncing False · Contract Term --None--
//     Address Information   Bill To Name, Bill To Street, …
//
// So the step fills two controls and lets the platform compute the rest — which is the point: a test that
// filled the calculated fields would be asserting its own arithmetic.

import type { ChainCheck, TestAddress } from "../../quote-chain";
import { NAVIGATION_PARAMS, recordPath, requireBrowser } from "./browser";
import { action, shoot } from "./evidence";
import { adoptSavedRecord, chooseRecordTypeIfAsked, enterFills, linkParent, openChildForm, RECORD_TYPE_PARAMS, SAVE_PARAMS, saveAndConfirm } from "./forms";
import { makePrerequisites, planForm, quoteValues, readBackFills } from "../form-plan";
import { composeParams } from "../contract";
import { caption, FIELD, LOGICAL } from "../declared";
import { stepQuote } from "../standard";
import { RESOLVED_FROM_THE_ORG, type FlowContext, type FlowStep } from "../step";

const MODAL_READY_MS = 25_000;
// The status Path component renders AFTER the rest of the record page and does not share the
// generic Lightning spinner `goto` already waits on — measured flaky (PASS one run, FAIL the next
// against the same org) when read once immediately after navigation. Same timeout class as
// `sync.ts`'s HEADER_READY_MS for the same reason: an async Lightning component, not a modal.
const STATUS_READY_MS = 25_000;

function quoteNameFor(f: FlowContext): string {
  return f.naming.testDataName({
    kind: "quote",
    method: f.method,
    now: f.now,
    runShort: f.runShort,
    ...(f.scenarioCode ? { scenario: f.scenarioCode } : {}),
  });
}

export const uiStep2CreateQuote: FlowStep = {
  id: "2",
  name: "Quote creation",
  creates: ["Quote"],
  createsFormPrerequisites: true,
  tag: "standard",
  ...LOGICAL.quote,
  params: composeParams(
    [
      FIELD.address,
      FIELD.quoteFields,
      FIELD.fieldValues,
      {
        name: "quoteTabs",
        type: "list of text",
        required: false,
        meaning: "Tabs the Quote page must show; with no list the check reports INFO and asserts nothing",
      },
      FIELD.saveCaption,
      caption("quotesListCaption", "Caption of the Quotes related list on the Opportunity page"),
      caption("newQuoteCaption", "Caption of the New Quote button"),
      caption("listViewNewCaption", "Caption of the New button on the Quotes list view"),
      caption("quoteNameLabel", "Label of the Quote Name field"),
      caption("quoteOpportunityLabel", "Label of the Opportunity lookup on the Quote form"),
    ],
    NAVIGATION_PARAMS,
    RECORD_TYPE_PARAMS,
    SAVE_PARAMS,
  ),
  effects: [
    { op: "create", object: "Quote", when: "always" },
    {
      op: "create",
      object: RESOLVED_FROM_THE_ORG,
      decidedBy: "the org's own Quote create form — a required lookup it demands is created first",
      when: "the Quote create form requires a lookup to a record that does not exist yet",
    },
  ],
  requires: ["opportunityId", "opportunityName"],
  provides: ["quoteId", "quoteName", "quoteRoute", "quoteAddress", "quoteFormPlan"],

  async run(f: FlowContext): Promise<void> {
    const browser = requireBrowser(f, "2");
    const name = quoteNameFor(f);
    const saveCaption = (f.scenario["saveCaption"] as string | undefined) ?? "Save";

    // ── Created FROM the Opportunity, which is what the recording shows a person doing ──
    //
    // The Opportunity page carries a `Quotes` tab with a `New Quote` button (frame 9:14:34 shows
    // `Quotes (0)` beside it). The route is to create the Quote FROM the Opportunity, so the browser goes
    // to the Opportunity this run made, opens that tab, and uses its button.
    //
    // The caption `New Quote` is distinctive enough not to need scoping: measured, it is the only match on
    // the page. `New` alone would not be — a record page carries one per related list.
    const opportunityId = f.produced["opportunityId"] as string;
    const address = f.scenario["address"] as TestAddress | undefined;

    // The form, planned before the browser touches anything; its prerequisites hang on the run's Account.
    // `quoteValues` is the API door's own declaration — the address and `quoteFields` by API name — so a value
    // this door cannot enter (a field describe does not offer, a lookup by Id) refuses here, with nothing made.
    const planned = await planForm(f, "Quote", "UI", { who: "Quote (UI)", values: quoteValues(f) });
    const accountId = f.produced["accountId"] as string | undefined;
    if (accountId) await makePrerequisites(f, planned, accountId, "Quote (UI)");

    // ── Scoped to the Quotes CARD, and the unscoped version was measured wrong ──
    //
    // `New Quote` reads unique, and clicking it unscoped produced a Quote with **no Opportunity related** —
    // the check caught it, cleanup removed it. Measured afterwards: the button is present on this page both
    // before and after the tab is opened, so "found it" never meant "found the one inside the Quotes list".
    //
    // Scoping to the card removes the ambiguity the way it was removed for the Opportunity: the list's own
    // name is the only thing that distinguishes one related list's action from another's. Measured on a
    // second org: the Opportunity layout carries no Quotes list at all — `openChildForm` then takes the
    // Quotes list view and the Opportunity is chosen in the form's lookup.
    const listCaption = (f.scenario["quotesListCaption"] as string | undefined) ?? "Quotes";
    const newQuoteCaption = (f.scenario["newQuoteCaption"] as string | undefined) ?? "New Quote";
    const route = await openChildForm(
      f,
      browser,
      {
        who: "Quote (UI)",
        parentObject: "Opportunity",
        parentId: opportunityId,
        listCaption,
        newCaption: newQuoteCaption,
        childObject: "Quote",
        listViewNewCaption: (f.scenario["listViewNewCaption"] as string | undefined) ?? "New",
      },
      MODAL_READY_MS,
    );
    f.produced["quoteRoute"] = route;

    // Same chooser can appear here: Quote has record types on this org too (the modal's title reads
    // "New Quote: Standard Quote", which is a type).
    await chooseRecordTypeIfAsked(f, browser, "Quote", saveCaption, MODAL_READY_MS);

    const ready = await browser.waitForButton(saveCaption, MODAL_READY_MS);
    if (!ready.appeared) {
      await shoot(f, browser, "quote-modal-never-opened");
      throw new Error(`Quote (UI): the New Quote modal did not render within ${MODAL_READY_MS} ms`);
    }

    const nameLabel = (f.scenario["quoteNameLabel"] as string | undefined) ?? "Quote Name";
    if (!(await browser.fillField(nameLabel, name))) {
      await shoot(f, browser, "quote-name-not-found");
      throw new Error(`Quote (UI): no field labelled "${nameLabel}" on the New Quote modal`);
    }

    // ── From the parent the Opportunity arrives PRE-FILLED, so this step does not set it ──
    //
    // Creating from the parent means the platform makes the relationship, and `verify` asserts the
    // platform's link rather than one this step typed. On the list-view route there is no parent to relate
    // from, so the lookup is used the way a person uses it. Reading `Quote.OpportunityId` back from the org is
    // the only evidence the link exists rather than being displayed.
    await linkParent(f, browser, "Quote (UI)", route, {
      label: (f.scenario["quoteOpportunityLabel"] as string | undefined) ?? "Opportunity Name",
      parentId: opportunityId,
      parentObject: "Opportunity",
    });

    // ── Everything else the form requires, from the plan ──
    await enterFills(f, browser, "Quote (UI)", planned.fills);

    // ── Data parity with the API door: the quote's address and the engagement's quote fields ──
    //
    // The SAME values the API door writes, from the same declaration (`quoteValues`): the address through
    // `billingFields`, `quoteFields` by API name. A form needs LABELS, and they come from describe — the
    // label this org shows for each field and its control kind (a picklist is selected by its value's label,
    // a date in the modal's format) — never an English caption typed here, which broke on any org that
    // relabels the field. A field the layout does not show fails by name with a frame, as before.
    await enterFills(f, browser, "Quote (UI)", planned.given);

    // The filled FORM, before the save — it was missing entirely: fill and save shared one label taken AFTER
    // the save, so the report showed the Opportunity page and the result and never the quote form itself.
    await action(f, browser, "filled the New Quote form");

    if (!(await saveAndConfirm(f, browser, saveCaption))) {
      await shoot(f, browser, "quote-save-not-clicked");
      throw new Error(
        `Quote (UI): the save did not go through — either no "${saveCaption}" button, or a confirmation ` +
          `dialog appeared and could not be answered`,
      );
    }

    f.produced["quoteName"] = name;
    f.log?.(`Quote (UI) · saved "${name}", waiting for the record to be readable`);

    const id = await adoptSavedRecord(f, browser, "Quote", name, "Quote (UI)");
    await action(f, browser, "saved the Quote");
    f.produced["quoteId"] = id;
    // What this door entered, so the API twin's verify asserts it in its one address row — the address was
    // typed and never read back before — and the report states which address the quote is bound to.
    if (address) f.produced["quoteAddress"] = { value: address, how: "entered" };
  },

  async verify(f: FlowContext): Promise<ChainCheck[]> {
    const browser = requireBrowser(f, "2");
    await shoot(f, browser, "quote");

    const id = f.produced["quoteId"] as string | undefined;
    const accountId = f.produced["accountId"] as string | undefined;

    // ── The record core is the API twin's OWN verify, called on this run ──
    //
    // ONE code path for record assertions through either door — the property custom steps 4·6·8·11 get
    // from their spread, applied to a standard step whose UI half needs its own `run`. The parity audit
    // measured what two verifies produce: the same facts under two wordings, then different facts as they
    // drift. Everything below this call is only what a BROWSER can additionally claim: what the page
    // SHOWS, and how the record came to be (inheritance).
    const checks = await stepQuote.verify!.call(stepQuote, f);
    if (!id) return checks;
    // What this door entered from the plan beyond what the API twin's read-back already covers. The twin read
    // the address (its one row, from `quoteAddress`) and the declared fields; only a fill the UI plan made and
    // the API door's own fields hide is new here, so each entered value is asserted once.
    const covered = new Set(checks.map((c) => c.what));
    checks.push(...(await readBackFills(f, "Quote", id, "UI", { values: quoteValues(f) })).filter((c) => !covered.has(c.what)));

    const rows = await f.session.queryRows<{
      Name: string;
      OpportunityId: string | null;
      AccountId: string | null;
      Status: string | null;
    }>(`SELECT Name, OpportunityId, AccountId, Status FROM Quote WHERE Id = '${id}'`);
    const row = rows[0];

    // ── The Account is INHERITED, and whether it is gets measured rather than assumed ──
    //
    // The step never touches `Account Name`; the platform should populate it from the chosen Opportunity.
    // Reported as INFO when it does not, not FAIL: an org where the quote carries no Account is a fact
    // worth seeing, and it is the platform's behaviour rather than a defect of this step. Precedent on this
    // engagement: a REST-inserted quote does NOT inherit the Account's billing address, so inheritance here
    // is exactly the kind of thing that must be read, never assumed.
    const inherited = row?.AccountId === accountId;
    checks.push({
      step: "2",
      what: "the Account was inherited from the Opportunity (not set by this step)",
      status: inherited ? "PASS" : "INFO",
      expected: accountId ?? "step 1's Account id",
      actual: row?.AccountId ?? "no Account on the quote",
    });



    // ── The same fact from the SCREEN — and the first run of this check earned its keep ──
    //
    // See the stage pair in step 1 for the reasoning. What it found immediately: `the page does not show it`,
    // because creating from a related list leaves the browser on the PARENT — so the quote's own page had
    // never been opened. That is the SECOND time this session that missing navigation masqueraded as
    // something else, and a screen-read check named it in one run where the price book took four.
    //
    // So the step goes to the Quote's page before reading it. On the record page, not a form: a form can
    // display a value the save refused.
    const quoteId = f.produced["quoteId"] as string;
    await browser.goto(recordPath(f, "Quote", quoteId));
    const status = row?.Status ?? null;
    // `pathShows`, not `waitForText` — measured live: the status PATH component can visibly show a
    // stage and still miss it in `visibleText()`'s page-wide search, transiently, because the
    // component re-renders shortly after the record page loads. Reading the path's own
    // `aria-current`/`title` attributes instead is what makes this reliable. See the port doc.
    const statusShown = status ? await browser.pathShows(status, STATUS_READY_MS) : false;
    // Read AFTER the poll (whether it found the text or timed out), so the tabs check below gets
    // whatever extra render time the poll bought it rather than the pre-poll snapshot.
    const shown = await browser.visibleText();
    checks.push({
      step: "2",
      what: "the Quote page SHOWS that status · read from the SCREEN",
      status: statusShown ? "PASS" : "FAIL",
      expected: status ?? "a status",
      actual: statusShown ? status! : "the page does not show it",
    });

    // ── The TABS, because the reference document asks for them by name ──
    //
    // Its own `Verify` for this step reads *"page shows tabs Lines · Locations · Details · Related plus the MRR &
    // Margin tab"* — a SCREEN fact, and exactly the kind a UI test should own rather than leave to a reader. The
    // audit found it missing.
    //
    // The LIST comes from the scenario, never from here: one of those tabs is this engagement's custom build, and
    // a tab caption is a fact about one org until proven standard (CLAUDE.md hard rule #2). No list declared → the
    // check reports INFO rather than inventing an expectation, because a check that asserts a guess is worse than
    // one that abstains and says so.
    const wantTabs = (f.scenario["quoteTabs"] as string[] | undefined) ?? [];
    if (wantTabs.length) {
      const missingTabs = wantTabs.filter((t) => !shown.includes(t));
      checks.push({
        step: "2",
        what: "the Quote page shows every tab this engagement expects · read from the SCREEN",
        status: missingTabs.length ? "FAIL" : "PASS",
        expected: wantTabs.join(" · "),
        actual: missingTabs.length ? `not on the page: ${missingTabs.join(" · ")}` : "all present",
      });
    } else {
      checks.push({
        step: "2",
        what: "the Quote page's tabs · read from the SCREEN",
        status: "INFO",
        actual: "no `scenario.quoteTabs` declared, so no tab list was asserted",
      });
    }

    return checks;
  },
};
