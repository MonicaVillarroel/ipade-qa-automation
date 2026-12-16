// ══════════════════════════════════════════════════════════
// ── Step 1, driven through the UI ──────────────────────────
// ══════════════════════════════════════════════════════════
//
// The first step that imitates a person, and one rule governs it: in a UI test EVERYTHING goes through the
// UI, imitating a person's actions in a browser — so there is no API setup here, not even to create the
// record this step is about.
//
// ── Why step 1 is the right first UI step, and not step 5 or 7 ──
//
// Because it is the only one that proves the whole spine on its own. It WRITES, so the write gate, the
// ledger and cleanup all engage; it verifies by READING the org, so the assertion does not trust the page;
// and it produces a screenshot and a video, so the report has its evidence. Steps 5 and 7 have measured
// selectors too, but under "everything through the UI" neither can run until 1·2·(3) have — so starting
// there would mean four half-built steps instead of one whole one.
//
// ── The page facts here are STANDARD Salesforce, and the client's are not ──
//
// `/lightning/o/{sobject}/new` and a `Save` button are stock Lightning — they work on any org, which is
// what lets this step live in Zone A. Anything specific to one org's layout (a record type, a required
// custom field, a renamed button) arrives through `scenario`, because CLAUDE.md hard rule #2 says org
// strings are Zone B input and the leak gate cannot see a neutral-looking caption.
//
// Read off the 2026-07-28 walkthrough recording: the New Account modal opens directly by URL, its title is
// `New Account: Account`, `Account Name` is the ONLY required field, and the buttons are
// `Cancel · Save & New · Save`.

import { soqlEscape } from "@rlm/infra";
import { verifyAccount, type ChainCheck, type TestAddress } from "../../quote-chain";
import { NAVIGATION_PARAMS, objectPath, recordPath, requireBrowser } from "./browser";
import { action, shoot } from "./evidence";
import { adoptSavedRecord, enterFills, SAVE_PARAMS, saveAndConfirm } from "./forms";
import { accountValues, planForm, readBackFills } from "../form-plan";
import { composeParams } from "../contract";
import { caption, FIELD } from "../declared";
import type { FlowContext, FlowStep } from "../step";

/**
 * How long to let the New Account modal render its form.
 *
 * Measured, not guessed: a probe found the form present after ~9 s on this org, and the step's first run
 * failed because a 5 s field-fill timeout started before it existed. 25 s leaves headroom over the observed
 * figure without approaching the two-minute deadline the build author set for a test giving up.
 */
const MODAL_READY_MS = 25_000;

/**
 * The account name this run will create.
 *
 * Computed the SAME way in `run` and in `verify`, from the naming policy — never remembered in a variable
 * between them. That is deliberate: `verify` finds the record by this exact name, so if the two ever
 * disagreed the step would report "not created" for a record sitting in the org. Deriving twice from one
 * pure function makes the disagreement impossible rather than unlikely.
 */
function accountNameFor(f: FlowContext): string {
  return f.naming.testDataName({
    kind: "account",
    method: f.method,
    now: f.now,
    runShort: f.runShort,
    ...(f.scenarioCode ? { scenario: f.scenarioCode } : {}),
  });
}

/**
 * Step 1 — create the Account by filling Salesforce's own New Account modal.
 *
 * `provides` names `accountId` exactly as the API step does, so a scenario can mix a UI step with API
 * steps downstream without either one knowing which produced the id.
 */
export const uiCreateAccount: FlowStep = {
  id: "1",
  name: "Account created through the UI",
  tag: "standard",
  // A PART of step 1, not a step of its own: `uiStep1AccountAndOpportunity` composes these declarations.
  params: composeParams(
    [
      {
        name: "accountMode",
        type: 'text — "existing", or absent',
        required: false,
        meaning: 'Say "existing" to run on an Account that is already in the org instead of creating one',
      },
      {
        name: "existingAccountId",
        type: "record Id",
        required: false,
        meaning: "The Account to use when accountMode is existing. It is never recorded for cleanup",
      },
      FIELD.saveCaption,
      caption("accountNameLabel", "Label of the Account Name field on the New Account form"),
      FIELD.address,
    ],
    NAVIGATION_PARAMS,
    SAVE_PARAMS,
  ),
  effects: [{ op: "create", object: "Account", when: "unless the scenario says accountMode: existing" }],
  provides: ["accountId", "accountName", "accountFormPlan"],

  async run(f: FlowContext): Promise<void> {
    const browser = requireBrowser(f, "1");

    // ── Reuse an existing Account instead of creating one — a per-RUN choice, never a scenario one ──
    //
    // Set via `uiOptions` from the form's "Use an existing Account" picker — the same bag
    // `quote-run.ts` merges into `f.scenario` FIRST so a person's choice for THIS run can override
    // what the scenario would otherwise do. Checked here, before anything else, so choosing "existing"
    // skips the New Account modal entirely rather than creating one and then discarding it.
    //
    // ── Why this Account is NEVER recorded in the cleanup ledger, and that is the whole point ──
    //
    // `adoptSavedRecord` below records what THIS RUN created, because on a `clientFacing` org deletion
    // happens only by recorded id — nothing else can name what to delete. An existing Account was not
    // created by this run and must still exist after it, whatever cleanup does to the Opportunity,
    // Quote and Lines this run DID create. Recording it here would make a person's real Account
    // collectible by the next teardown — the same class of mistake hard rule #7 exists to prevent
    // ("never delete an account carrying an Order"), one level up the chain: this is "never let a run
    // delete an Account it did not make," which the ledger already enforces for every OTHER record type
    // by construction. So this branch simply never calls `adoptSavedRecord`.
    const existingAccountId =
      f.scenario["accountMode"] === "existing"
        ? ((f.scenario["existingAccountId"] as string | undefined)?.trim() ?? "")
        : "";
    if (existingAccountId) {
      const rows = await f.session.queryRows<{ Id: string; Name: string | null }>(
        `SELECT Id, Name FROM Account WHERE Id = '${soqlEscape(existingAccountId)}'`,
      );
      const row = rows[0];
      if (!row) {
        throw new Error(
          `Account (UI): asked to reuse Account "${existingAccountId}", and it is not readable — ` +
            `deleted, or the id belongs to a different org than the one this run is connected to`,
        );
      }
      // ── A NAMED currency against an Account this run did not make ──
      //
      // A new Account gets the run's currency typed into its form (`accountValues`). An existing one is opened
      // as it is — and the Opportunity then takes ITS currency, whatever the run named. So when a currency was
      // asked for, the Account must already be in it, and that is read before anything is created. A currency a
      // sweep merely handed down is not an ask, and no run without a named currency reads anything here.
      const named = f.ctx.currency && f.ctx.currencyOrigin !== "sweep-selection" ? f.ctx.currency : undefined;
      if (named) {
        let held: string | null | undefined;
        try {
          const ccy = await f.session.queryRows<{ CurrencyIsoCode?: string | null }>(
            `SELECT CurrencyIsoCode FROM Account WHERE Id = '${soqlEscape(existingAccountId)}'`,
          );
          held = ccy[0]?.CurrencyIsoCode;
        } catch (err) {
          throw new Error(
            `Account (UI): this run names currency ${named}, and the currency of the existing Account ` +
              `"${row.Name ?? row.Id}" could not be read (${err instanceof Error ? err.message : String(err)}) — ` +
              "that the two agree was not checked. Nothing was created.",
          );
        }
        if (!held) {
          throw new Error(
            `Account (UI): this run names currency ${named}, and the existing Account "${row.Name ?? row.Id}" ` +
              "returned no currency — that the two agree was not checked. Nothing was created.",
          );
        }
        if (held !== named) {
          throw new Error(
            `Account (UI): this run names currency ${named}, and the existing Account "${row.Name ?? row.Id}" is in ` +
              `${held} — its Opportunity would take the Account's currency, not the run's. Choose an Account in ` +
              `${named}, or let the run create one. Nothing was created.`,
          );
        }
      }
      f.produced["accountId"] = row.Id;
      f.produced["accountName"] = row.Name ?? "";
      f.produced["accountReused"] = true;
      f.log?.(
        `Account (UI) · reusing existing Account "${row.Name ?? row.Id}" — not created, not recorded for cleanup`,
      );
      await browser.goto(recordPath(f, "Account", row.Id));
      await action(f, browser, "opened the existing Account chosen for this run");
      return;
    }

    const name = accountNameFor(f);
    const values = accountValues(f);

    // The form, planned before the browser touches anything — a required field nothing can supply refuses
    // with nothing created. No prerequisite: the Account is what a prerequisite would hang on.
    const planned = await planForm(f, "Account", "UI", { who: "Account (UI)", values, prerequisites: false });

    // By URL, not by clicking through a list view. Measured in the recording: the modal opens directly,
    // and a URL avoids the App Launcher entirely — which prior art records as a source of intermittent
    // failure, because Lightning keeps closed launcher modals attached at `display:none` and a naive
    // lookup binds to the invisible cached one.
    //
    // The URL carries the record type the run resolved: `/new` with none opens the RUNNING USER's default
    // and skips the chooser — measured on the Opportunity — so a scenario naming another Account type would
    // be silently ignored. The API door sends the same id, and both read it back.
    const accountType = f.ctx.recordTypes?.Account;
    await browser.goto(
      objectPath(f, "Account", "new") +
        (accountType && accountType.offered.length > 1 ? `?recordTypeId=${encodeURIComponent(accountType.id)}` : ""),
    );

    const saveCaption = (f.scenario["saveCaption"] as string | undefined) ?? "Save";

    // ── The modal is READY when its Save button exists, and this wait is not belt-and-braces ──
    //
    // Measured: the first run of this step failed with "no field labelled Account Name" while the label was
    // perfectly correct — the form simply had not rendered yet. The driver's own settle waits for the
    // framework's loading overlay, and the overlay clears BEFORE a modal's form paints, so it is the wrong
    // signal for this page.
    //
    // A control appearing is the readiness signal this org actually gives, and it is the same one the
    // fulfilment step relies on. Waiting for Save rather than for the field is deliberate: Save is the last
    // thing a form renders, so its presence means the whole form is there — waiting for the first field
    // could still race the rest of it.
    const ready = await browser.waitForButton(saveCaption, MODAL_READY_MS);
    if (!ready.appeared) {
      await shoot(f, browser, "account-modal-never-opened");
      throw new Error(
        `Account (UI): the New Account modal did not render a "${saveCaption}" button within ${MODAL_READY_MS} ms`,
      );
    }

    const label = (f.scenario["accountNameLabel"] as string | undefined) ?? "Account Name";
    if (!(await browser.fillField(label, name))) {
      // Named, not generic: on another org this field may be labelled differently, and the message has to
      // tell the reader which string to put in the scenario rather than sending them to read this file.
      // The screenshot is what turns this from a guess into a diagnosis — the first failure of this step
      // had no frame, and the label it blamed turned out to be correct.
      await shoot(f, browser, "account-field-not-found");
      throw new Error(
        `Account (UI): no field labelled "${label}" on the New Account modal — ` +
          `set scenario.accountNameLabel if this org names it differently`,
      );
    }

    await action(f, browser, "filled the Account name");

    // ── The SAME address the API door binds, through the form a person uses ──
    //
    // The parity audit measured the divergence: the API door set the Account's billing address from the
    // scenario while this step filled only the name — two doors, two different records from one scenario.
    // So the address comes from `accountValues` — `billingFields`, the mapping the API door writes with — and
    // each part is entered by the label DESCRIBE gives it (`planned.given`), never by a typed caption. A part
    // the form does not offer refuses at planning, before anything is made.
    if (planned.given.length) {
      await enterFills(f, browser, "Account (UI)", planned.given);
      await action(f, browser, "entered the Account values from the run");
    }

    // ── Everything else the form requires, from the plan ──
    await enterFills(f, browser, "Account (UI)", planned.fills);

    // Through the shared saver: this form raises no confirmation today, but a layout gaining a dependent
    // field would make it do so — and the failure mode is a step that reports "not readable" 15 s later
    // while blaming the wrong thing.
    if (!(await saveAndConfirm(f, browser, saveCaption))) {
      await shoot(f, browser, "account-save-not-clicked");
      throw new Error(
        `Account (UI): the save did not go through — either no "${saveCaption}" button, or a confirmation ` +
          `dialog appeared and could not be answered`,
      );
    }

    // Evidence BEFORE the assertion, and best-effort: a step must never fail because its screenshot did.
    f.produced["accountName"] = name;
    f.log?.(`Account (UI) · saved "${name}", waiting for the record to be readable`);

    // ── The save is asynchronous, so the ORG is asked, and the ledger learns the id HERE ──
    //
    // The browser created the record, so `create()` never ran and the ledger never saw it. Without the
    // adoption the Account is an orphan no cleanup can name — and on a `clientFacing` org a prefix-scoped
    // sweep is banned, so nothing else would ever find it.
    //
    // The inference happens at ADOPTION time, against a name unique to this run, at the one moment we can
    // prove the record is ours. Deletion still happens only by recorded Id — the same shape
    // adoption in `cleanupRun` uses for records a platform flow created.
    const id = await adoptSavedRecord(f, browser, "Account", name, "Account (UI)");
    await action(f, browser, "saved the Account");
    f.produced["accountId"] = id;
  },

  async verify(f: FlowContext): Promise<ChainCheck[]> {
    const browser = requireBrowser(f, "1");
    const id = f.produced["accountId"] as string | undefined;
    const name = f.produced["accountName"] as string | undefined;
    const reused = f.produced["accountReused"] === true;
    const checks: ChainCheck[] = [];

    // The step's evidence, taken on the record page the save landed on and filed through the runner's
    // callback — NOT onto a check. `ChainCheck` has no screenshot field, so an earlier version of this
    // attached one by spread, which type-checks (spread skips excess-property checking) and is read by
    // nobody: the image would have been produced on every run and silently dropped. The same family as a
    // renderer reading fields no route sends, inverted.
    await shoot(f, browser, "account-account");

    // Worded by what actually happened this run: a reused Account was never saved, so a check claiming
    // "read back after a UI save" would assert an act that did not occur — the same class of false
    // statement a check exists to catch, aimed at itself.
    checks.push({
      step: "1",
      what: reused
        ? "the Account chosen for this run exists in the org (reused, not created)"
        : "the Account exists in the org, read back after a UI save",
      status: id ? "PASS" : "FAIL",
      expected: "an Account id",
      actual: id ?? "none",
    });

    if (!id || !name) return checks;

    if (!reused) {
      // Read back rather than trusting what was typed — a framework that ignored the input silently is a
      // measured failure mode: the field looks filled and the record saves with the value absent. The SAME
      // check the API door makes (`verifyAccount`). It used to read the name here and compare it to nothing,
      // and it never read the address it had just entered.
      checks.push(
        ...(await verifyAccount(f.session, id, name, f.scenario["address"] as TestAddress | undefined)),
      );
      // Each value this door entered, read back once — not again where the checks above already read it.
      const covered = new Set(checks.map((c) => c.what));
      checks.push(...(await readBackFills(f, "Account", id, "UI", { values: accountValues(f) })).filter((c) => !covered.has(c.what)));
    }
    return checks;
  },
};
