// ══════════════════════════════════════════════════════════
// ── Step 7 through the UI — sync the quote to its Opportunity ──
// ══════════════════════════════════════════════════════════
//
// The reference flow's step 7. A person clicks `Start Sync` in the quote's header, confirms the dialog the
// platform raises, and the platform copies the lines onto the Opportunity.
//
// ── Two clicks, not one, and the second one was measured necessary ──
//
// `ui-path.md`, 2026-07-29: *"`Start Sync` → **confirmation modal, then** `Continue`. Two-step. The modal is
// titled Sync Quote; the button alone does nothing."* The same shape as the New Opportunity form's
// *"Continue with save?"* — an act whose first click only asks.
//
// A method note from that same session, and it is why the dialog is confirmed rather than waited out: after
// clicking `Start Sync` the accessibility snapshot showed no dialog and the data showed `IsSyncing false`,
// which read as *"the click did not register"*. A SCREENSHOT showed the modal sitting there, waiting.
//
// ── What the API door does instead, and why the two are still one step ──
//
// The API sets `Opportunity.SyncedQuoteId` in one field write — the UI's button calls a Lightning-internal
// controller (`SyncQuoteActionController/ACTION$syncQuote`), which is not a supported interface. So the two
// doors reach the same state by different routes, which is exactly the case `method: "UI" | "API"` exists for:
// the ACT differs, the assertion does not. `verifySync` is reused unchanged.

import { sleep } from "@rlm/infra";
import { verifySync } from "../../sync";
import type { ChainCheck } from "../../quote-chain";
import { NAVIGATION_PARAMS, recordPath, requireBrowser } from "./browser";
import { composeParams } from "../contract";
import { caption, LOGICAL } from "../declared";
import { action, shoot, waitForText } from "./evidence";
import { required, type FlowContext, type FlowStep } from "../step";

/** The header renders with the record; this is the ceiling before the button is called absent. */
const HEADER_READY_MS = 25_000;
/** The confirmation modal is raised by the click, so a short window is honest — its absence is a failure. */
const CONFIRM_MS = 15_000;
/**
 * How long the platform may take to copy the lines.
 *
 * Generous for the reason every window here is: a sync that is merely slow must not be reported as a sync that
 * did not happen.
 */
const SYNC_MS = 90_000;

export const uiStep7Sync: FlowStep = {
  id: "7",
  name: "Sync to Opportunity",
  creates: [],
  tag: "standard",
  ...LOGICAL.sync,
  params: composeParams(
    [
      caption("startSyncCaption", "Caption of the Start Sync button on the Quote page"),
      caption("syncConfirmCaption", "Caption of the button on the dialog that confirms the sync"),
      caption("syncingFlagCaption", "Caption of the flag the Quote page shows while it is the synced quote"),
    ],
    NAVIGATION_PARAMS,
  ),
  effects: [
    { op: "update", object: "Opportunity", when: "always — its synced quote is set" },
    { op: "create", object: "OpportunityLineItem", when: "by the platform, as a result of the sync" },
  ],
  requires: ["quoteId", "opportunityId"],
  provides: ["syncedQuote"],

  async run(f: FlowContext): Promise<void> {
    const browser = requireBrowser(f, "7");
    const quoteId = required<string>(f, "quoteId");
    const opportunityId = required<string>(f, "opportunityId");

    const startCaption = (f.scenario["startSyncCaption"] as string | undefined) ?? "Start Sync";
    const confirmCaption = (f.scenario["syncConfirmCaption"] as string | undefined) ?? "Continue";

    // Always navigated to, never assumed: the previous step ends on the Lines tab after `Reprice All`, and
    // this project has spent four runs on a control that was missing only because the browser was elsewhere.
    await browser.goto(recordPath(f, "Quote", quoteId));
    const header = await browser.waitForButton(startCaption, HEADER_READY_MS);
    if (!header.appeared) {
      await shoot(f, browser, "sync-button-not-found");
      throw new Error(
        `Sync (UI): no "${startCaption}" button on the Quote page within ${HEADER_READY_MS} ms — set ` +
          `scenario.startSyncCaption if this org names it differently`,
      );
    }
    if (!(await browser.clickButton(startCaption))) {
      await shoot(f, browser, "sync-button-not-clicked");
      throw new Error(`Sync (UI): "${startCaption}" is present but could not be clicked`);
    }

    // ── The dialog is REQUIRED here, so its absence is a failure rather than the ordinary case ──
    //
    // Unlike `saveAndConfirm`, where a confirmation is the exception, this act is documented as two-step: the
    // button alone does nothing. So a missing `Continue` means the click did not open what it should have, and
    // the run must say that instead of proceeding to wait 90 s for a sync nobody started.
    const raised = await browser.waitForButton(confirmCaption, CONFIRM_MS);
    if (!raised.appeared) {
      await shoot(f, browser, "sync-confirm-never-appeared");
      const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
      throw new Error(
        `Sync (UI): clicked "${startCaption}" but no "${confirmCaption}" appeared within ${CONFIRM_MS} ms. ` +
          `This act is two clicks on this org — the button alone does nothing. The page says: ${said}`,
      );
    }
    await action(f, browser, `clicked ${startCaption} and the platform asked to confirm`);

    if (!(await browser.clickButton(confirmCaption))) {
      await shoot(f, browser, "sync-not-confirmed");
      throw new Error(`Sync (UI): the confirmation dialog appeared and "${confirmCaption}" could not be clicked`);
    }

    // ── Readiness from the ORG, because the click is a request and not a fact ──
    //
    // The doctrine this flow keeps re-earning. The page's own acknowledgement is the `Syncing` checkbox, which
    // is asserted from the SCREEN in `verify`; what tells the run it may proceed is the Opportunity actually
    // carrying the quote. Polled rather than slept, so a fast org costs nothing.
    const deadline = Date.now() + SYNC_MS;
    let synced = "";
    for (;;) {
      const rows = await f.session.queryRows<{ SyncedQuoteId: string | null }>(
        `SELECT SyncedQuoteId FROM Opportunity WHERE Id = '${opportunityId}'`,
      );
      synced = rows[0]?.SyncedQuoteId ?? "";
      if (synced === quoteId || Date.now() >= deadline) break;
      await sleep(1_000);
    }
    f.produced["syncedQuote"] = synced === quoteId;
    f.log?.(
      synced === quoteId
        ? `Sync (UI) · Opportunity.SyncedQuoteId → ${quoteId} (the platform copies the lines)`
        : `Sync (UI) · ⚠ the Opportunity carries "${synced || "nothing"}" after ${SYNC_MS} ms`,
    );
    await action(f, browser, "the synced quote");
  },

  async verify(f: FlowContext): Promise<ChainCheck[]> {
    const browser = requireBrowser(f, "7");
    const quoteId = required<string>(f, "quoteId");

    // The expected count comes from what step 5 actually placed, not from the scenario's intent — the API
    // step's own comment, and the reason is the same here: comparing against intent would report a sync
    // mismatch for a problem that happened two steps earlier.
    const lineIds = f.produced["lineIds"];
    const quoteLineCount = Array.isArray(lineIds) ? lineIds.length : 0;
    const checks: ChainCheck[] = await verifySync(
      f.session,
      { quoteId, opportunityId: required<string>(f, "opportunityId") },
      quoteLineCount,
    );

    // ── The SCREEN half: the quote's own `Syncing` flag ──
    //
    // The header carries `Syncing` as a checkbox, so this is the page's own statement about the state the org
    // check above read from the record. `screen ≠ org` is a display defect; `org ≠ expected` is behavioural —
    // two reads, two labels, per the owner's rule.
    await browser.goto(recordPath(f, "Quote", quoteId));
    const flag = (f.scenario["syncingFlagCaption"] as string | undefined) ?? "Syncing";
    const shows = await waitForText(browser, flag, HEADER_READY_MS);
    await shoot(f, browser, "sync");
    checks.push({
      step: "7",
      what: `the Quote page SHOWS its "${flag}" state · read from the SCREEN`,
      // INFO, not PASS/FAIL, and deliberately so: the page prints the FIELD's label whether or not it is
      // ticked, and this port reads text rather than a checkbox's state. Claiming the label's presence proves
      // the flag would be a check that cannot fail — the false-PASS shape this project keeps removing. The
      // record's `IsSyncing` is asserted by `verifySync` above, which is where the claim belongs.
      status: "INFO",
      actual: shows ? `the page shows "${flag}"` : `the page does not show "${flag}"`,
    });

    return checks;
  },
};
