// ══════════════════════════════════════════════════════════
// ── Step 3 through the UI — the customer's locations ───────
// ══════════════════════════════════════════════════════════
//
// The reference flow's step 3 is "Locations upload". A person opens the Quote's `Locations` tab, chooses a
// CSV, and the platform imports one `QuoteLineItemRecipient` per row.
//
// ── What the tab actually contains, measured 2026-07-31 on a real Quote ──
//
//   Locations Address Validation      the validation — a SECOND act, and a CUSTOM one
//   Location(s) (3)                   the tab's own count
//   Assigned / Inactive               a toggle
//   Search this list · Manage Group
//   Add Location(s) from a file       THE UPLOAD. Recorded for two days only as "an upload icon"
//   Add Locations                     the "+", one location at a time
//   Delete · View · Show · Organise Menu
//   grid: # · Service Street · Account ID · Name · Service City · Service Postal Code · Service Country
//
// The empty tab states the two-part shape in its own words: *"No locations yet. Add service locations to this
// quote, then run Locations Address Validation."* So this step ADDS them and nothing more — the validation is
// this engagement's custom step and is spliced in after "3" by the scenario that wants it. Asserting the
// validation banner here would make a standard step depend on a custom build.
//
// ── The page refresh is part of the step, not a workaround ──
//
// A real org, with out-of-the-box behaviour, requires the page to be reloaded — always. That is simply how
// Salesforce built this screen. The import is asynchronous — the notification bell
// carries *"The CSV file … was imported"* — and the grid does not repaint on its own. A step that skipped the
// refresh would read an empty grid and report the upload as broken.
//
// So the order is: upload → wait for the ORG to carry the rows → reload the page → read the grid. Readiness
// from the org, the assertion from the screen: the same division `waitForByName` established in step 2, and
// the reason a fixed sleep is not used is that the org answers the question exactly.
//
// ── Why the file, and not the "+" ──
//
// Both add locations, and the file is the route a person uses: Locations → Upload → Options. Going through the
// file is what exercises the location address validation this build performs, and three locations is the set a
// test uses.
// The `+` remains a legitimate second scenario — it tests a different control — but it fills one form per
// location, so as the default it would trade the thing under test for typing.

import { basename } from "node:path";
import { scenarioOf } from "../standard";
import { verifyRecipients } from "../../recipients";
import type { ChainCheck } from "../../quote-chain";
import { NAVIGATION_PARAMS, recordPath, requireBrowser } from "./browser";
import { composeParams } from "../contract";
import { caption, FIELD, LOGICAL } from "../declared";
import { action, shoot, waitForChildCount, waitForText, waitForTextGone } from "./evidence";
import { required, type FlowContext, type FlowStep } from "../step";

/** The tab must render its grid before a screenshot means anything. */
const TAB_READY_MS = 25_000;
/** The upload dialog renders in its own overlay — measured at the same order as the New-record modals. */
const DIALOG_READY_MS = 25_000;
/**
 * How long the dialog may take to acknowledge the chosen file.
 *
 * The `Upload Files` control uploads before it acknowledges, so this covers a network round trip, not just a
 * repaint.
 */
const FILE_REGISTERED_MS = 30_000;
/**
 * How long the import may take before the run calls it short.
 *
 * Generous on purpose, and the standing rule is why: leave the timings long enough that everything finishes
 * loading — tightening them later is always possible, while a run that failed on a false timeout has to be
 * repeated. An import that is merely slow must not be
 * reported as an import that failed — and `waitForChildCount` returns the count it did see, so a short one
 * is named as `2 of 3` rather than as a timeout.
 */
const IMPORT_MS = 90_000;
/**
 * How many location names are read off the screen.
 *
 * A three-row grid renders whole; a hundred-row grid virtualises, so rows below the fold are absent from the
 * page's text and a check over all of them would fail for a reason that is not a defect. Measured at 3 only —
 * paging a long grid is unmeasured, so the cap is STATED in the check's own text rather than applied quietly.
 */
const SCREEN_ROWS_READ = 10;

/** `Location(s) (3)` — the tab prints its own count, which is a second, independent screen fact. */
const COUNT_ON_SCREEN = /Location\(s\)\s*\((\d+)\)/;

/**
 * The upload modal's own counter, once the transfer is finished: `1 of 1 file uploaded`.
 *
 * Matched on the leading fragment rather than the whole sentence — the count is the fact, the wording around
 * it is Salesforce's and may be localised. One file is always uploaded here, so `1 of 1` is exact rather than
 * a pattern.
 */
const UPLOAD_COMPLETE = "1 of 1";

export const uiStep3Locations: FlowStep = {
  id: "3",
  name: "Locations upload",
  creates: ["QuoteLineItemRecipient", "ContentDocument"],
  tag: "standard",
  ...LOGICAL.locations,
  params: composeParams(
    [
      FIELD.sites,
      FIELD.sitesFile,
      FIELD.sitesSource,
      FIELD.locationsTabCaption,
      FIELD.locationsUploadCaption,
      caption("locationsChooseFileCaption", "Caption of the control that opens the file chooser"),
      caption("locationsAddCaption", "Caption of the Add button on the upload dialog"),
      caption("uploadDoneCaption", "Caption of the Done button after a file is uploaded"),
      caption("locationsEmptyFileText", "Text the upload dialog shows before a file is added"),
      {
        name: "locationsUnvalidatedText",
        type: "text",
        required: false,
        meaning:
          "Text the page shows for a location that has not been validated; with none declared that " +
          "check reports INFO and asserts nothing",
      },
    ],
    NAVIGATION_PARAMS,
  ),
  effects: [
    { op: "create", object: "ContentDocument", when: "always — the uploaded CSV file" },
    { op: "create", object: "QuoteLineItemRecipient", when: "by the platform, one per row of the uploaded file" },
  ],
  requires: ["quoteId"],
  provides: ["recipientIds"],

  // The same predicate as the API step, reading the same key. Locations are OPTIONAL in this flow: they can be
  // skipped entirely and products added straight away, in which case the lines simply belong to no location —
  // so no fixture is a legitimate skip, and the runner reports it.
  applicable: (f) => (scenarioOf(f).sites?.length ?? 0) > 0,

  async run(f: FlowContext): Promise<void> {
    const browser = requireBrowser(f, "3");
    const s = scenarioOf(f);
    const sites = s.sites ?? [];
    const quoteId = required<string>(f, "quoteId");

    // ── Rows without a file are refused BY NAME ──
    //
    // The UI adds locations by choosing a file, so a run handed rows from a form has nothing to upload. It
    // must say that rather than reach for the scenario's fixture: a fixture of three uploaded for a request
    // of two would pass its own screen check and fail the org check, and the report would name the wrong
    // defect. The writer that turns arbitrary rows into a CSV belongs with the form route that needs it.
    const file = s.sitesFile;
    // ── Only the file's NAME is ever printed ──
    //
    // The first failure message printed the full path the fixture was loaded from, and a report must not
    // disclose where on a machine a file lives. An
    // absolute path is a fact about this machine, so it belongs in neither a report nor a log — and Zone A is
    // forbidden absolute local paths outright (hard rule #1). The driver receives the full path because the
    // file chooser needs one; every string a reader sees is the basename.
    const shownFile = file ? basename(file) : "";
    if (!file) {
      throw new Error(
        `Locations (UI): ${sites.length} location row(s) were supplied without a file ` +
          `(source: ${s.sitesSource ?? "unstated"}), and the UI adds locations by uploading one. ` +
          `Run a scenario with \`locationsFile\`, or write the rows to a CSV first.`,
      );
    }

    const tabCaption = (f.scenario["locationsTabCaption"] as string | undefined) ?? "Locations";
    const uploadCaption =
      (f.scenario["locationsUploadCaption"] as string | undefined) ?? "Add Location(s) from a file";
    const chooseCaption = (f.scenario["locationsChooseFileCaption"] as string | undefined) ?? "Upload Files";
    const addCaption = (f.scenario["locationsAddCaption"] as string | undefined) ?? "Add";

    // ── The CSV becomes a FILE in the org, and that was measured, not assumed ──
    //
    // `Upload Files` is Salesforce's own file component, so the chosen CSV lands as a `ContentDocument`. Two of
    // them were found sitting in the org after this step first passed — and its `ContentDocumentLink` points at
    // the **User** who uploaded it, not at the Quote. So deleting the Quote cannot cascade it, and `adopts`
    // cannot reach it either: that mechanism queries children by a foreign key on the parent record, and there
    // is no such key here.
    //
    // Hence a before/after difference, taken by Id. Not a query by title: a title-scoped delete would remove
    // every run's copy of the fixture, which is precisely the name-scoped sweep this org bans.
    const fileTitle = shownFile.replace(/\.[^.]+$/, "");
    const filesBefore = await fileIdsTitled(f, fileTitle);

    await openLocationsTab(f, browser, quoteId, tabCaption, uploadCaption);
    await action(f, browser, `opened the Quote's ${tabCaption} tab`);

    // ── The upload is a DIALOG of three acts, and one click was measured wrong ──
    //
    // The first version treated `Add Location(s) from a file` as the control that opens the file chooser. The
    // failure frame showed what really happens: the icon opens a modal —
    //
    //   Add Location(s) from a file
    //   "Upload a CSV file with the Location(s). Make sure that the first row in the file contains
    //    headers of Location data."
    //   * Select CSV File            [ No CSV File added yet ]        Map Columns ⓘ
    //   [ ⬆ Upload Files ]  Or drop files
    //                                                        Cancel   Add   ← disabled until a file is chosen
    //
    // — so the chooser belongs to `Upload Files`, and the import begins at `Add`. Three acts, three frames.
    if (!(await browser.clickButton(uploadCaption))) {
      await shoot(f, browser, "locations-upload-control-not-found");
      throw new Error(
        `Locations (UI): no "${uploadCaption}" control on the ${tabCaption} tab — set ` +
          `scenario.locationsUploadCaption if this org names it differently`,
      );
    }
    const dialog = await browser.waitForButton(chooseCaption, DIALOG_READY_MS);
    if (!dialog.appeared) {
      await shoot(f, browser, "locations-upload-dialog-never-opened");
      throw new Error(
        `Locations (UI): clicked "${uploadCaption}" but no "${chooseCaption}" button appeared within ` +
          `${DIALOG_READY_MS} ms — the upload dialog did not open`,
      );
    }
    await action(f, browser, `opened the "${uploadCaption}" dialog`);

    // ── The file goes in through the CHOOSER EVENT, and that is measured, not stylistic ──
    //
    // `input[type="file"]` count in this page's light DOM is ZERO: the input lives inside a shadow root, so
    // there is nothing to locate and set files on. `uploadFile` arms the chooser BEFORE the click that opens
    // it, which is the only ordering that is not a race.
    if (!(await browser.uploadFile(chooseCaption, file))) {
      await shoot(f, browser, "locations-file-not-attached");
      throw new Error(
        `Locations (UI): "${chooseCaption}" opened no file chooser, so "${shownFile}" was never attached`,
      );
    }

    // ── A NESTED modal, and waiting for the file NAME was measured wrong ──
    //
    // Choosing the file opens Salesforce's own upload modal ON TOP of the dialog:
    //
    //   Upload Files
    //   [csv] <the chosen file> · 252 B                 ▓▓▓▓▓▓▓▓▓▓  ⊗
    //   0 of 1 file uploaded                                      Done   ← disabled until it is 1 of 1
    //
    // The first version waited for the page to show the file's NAME, which that progress row satisfies the
    // instant the transfer starts. So the run went on to click `Add` while the file was still uploading —
    // and `Add` was both disabled and covered by this overlay, which is HARVEST #99 exactly: an open overlay
    // eats the next click and the click reports success. The org imported nothing and the checks said so.
    //
    // The honest signal is the counter reaching its total, and then the overlay actually being GONE — clicking
    // `Done` is not evidence that it closed.
    const uploaded = await waitForText(browser, UPLOAD_COMPLETE, FILE_REGISTERED_MS);
    if (!uploaded) {
      await shoot(f, browser, "locations-file-not-uploaded");
      const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
      throw new Error(
        `Locations (UI): the upload of "${shownFile}" did not reach "${UPLOAD_COMPLETE}" within ` +
          `${FILE_REGISTERED_MS} ms. The dialog says: ${said}`,
      );
    }
    await action(f, browser, `uploaded ${shownFile} (${sites.length} row(s))`);

    const doneCaption = (f.scenario["uploadDoneCaption"] as string | undefined) ?? "Done";
    if (!(await browser.clickButton(doneCaption))) {
      await shoot(f, browser, "locations-upload-not-dismissed");
      throw new Error(
        `Locations (UI): the upload finished but no "${doneCaption}" button closed its dialog — set ` +
          `scenario.uploadDoneCaption if this org names it differently`,
      );
    }

    // The empty state disappearing is what proves the OUTER dialog took the file. Waiting for the overlay to
    // clear and for the CSV to register are the same wait: while `No CSV File added yet` is on screen, either
    // the progress modal is still up or the dialog did not accept it — and `Add` is disabled in both cases.
    const emptyState = (f.scenario["locationsEmptyFileText"] as string | undefined) ?? "No CSV File added yet";
    if (!(await waitForTextGone(browser, emptyState, DIALOG_READY_MS))) {
      await shoot(f, browser, "locations-file-not-registered");
      throw new Error(
        `Locations (UI): the dialog still says "${emptyState}" ${DIALOG_READY_MS} ms after the upload, so ` +
          `the CSV was never registered and "${addCaption}" would be disabled`,
      );
    }
    await action(f, browser, `the dialog with ${shownFile} attached`);

    if (!(await browser.clickButton(addCaption))) {
      await shoot(f, browser, "locations-add-not-clicked");
      throw new Error(
        `Locations (UI): no "${addCaption}" button on the upload dialog — set scenario.locationsAddCaption ` +
          `if this org names it differently`,
      );
    }
    f.log?.(`Locations (UI) · started the import of ${sites.length} row(s) from ${shownFile}`);

    // Readiness from the org: the import is asynchronous and the page is the one place that does not say so.
    const imported = await waitForChildCount(f, "QuoteLineItemRecipient", "QuoteId", quoteId, sites.length, IMPORT_MS);
    f.log?.(`Locations (UI) · the org carries ${imported} of ${sites.length} after the import`);

    // The refresh the platform requires. Not conditional on `imported`: a short import is reported by the
    // checks, and a reader still wants the frame of what the grid actually shows.
    await openLocationsTab(f, browser, quoteId, tabCaption, uploadCaption);
    await action(f, browser, "the imported locations, after the page refresh the platform requires");

    // ── The ids come from the org, and every one of them is recorded ──
    //
    // The browser never told us what it created, and the ledger is the only thing that makes a record
    // deletable on a `clientFacing` org (no prefix sweeps, ever). They are appended AFTER the Quote, so
    // `cleanupOrder` — creation order reversed — removes them before it.
    const rows = await f.session.queryChildren<{ Id: string; Name: string | null }>(
      "QuoteLineItemRecipient",
      ["Id", "Name"],
      "QuoteId",
      quoteId,
    );
    for (const r of rows) {
      f.session.recordPlatformCreated("QuoteLineItemRecipient", r.Id, { Name: r.Name ?? "—" });
    }
    f.produced["recipientIds"] = rows.map((r) => r.Id);
    f.log?.(`Locations (UI) · ${rows.length} × QuoteLineItemRecipient recorded in the ledger`);

    // The uploaded file, recorded so cleanup removes it. Without this the org gathers one CSV per UI run
    // forever — a residue nothing in this tool could ever delete, because the ledger is the only route.
    const added = (await fileIdsTitled(f, fileTitle)).filter((id) => !filesBefore.includes(id));
    for (const id of added) f.session.recordPlatformCreated("ContentDocument", id, { Title: fileTitle });
    f.log?.(
      added.length
        ? `Locations (UI) · ${added.length} × ContentDocument (the uploaded CSV) recorded in the ledger`
        : `Locations (UI) · ⚠ the uploaded CSV was not found as a ContentDocument — nothing to clean up, ` +
          `but check whether this org stores it elsewhere`,
    );
  },

  async verify(f: FlowContext): Promise<ChainCheck[]> {
    const browser = requireBrowser(f, "3");
    await shoot(f, browser, "locations");

    const sites = scenarioOf(f).sites ?? [];
    const quoteId = required<string>(f, "quoteId");

    // ── The ORG half, and it is the API step's own function ──
    //
    // `verifyRecipients` compares every address field of every row against the record the platform made.
    // Reused rather than re-expressed: the question *"did the customer's sites arrive intact"* does not
    // change with the door, and a second implementation of it would be free to disagree.
    const checks: ChainCheck[] = await verifyRecipients(f.session, quoteId, sites);

    // ── The SCREEN half — the harder of the two, and what makes a UI run a UI run ──
    //
    // In a UI run the figures are read from the screenshot, generalised: a UI run's ACTUAL comes from the page.
    // The org
    // check above proves the records exist; it says nothing about whether the grid a person looks at shows
    // them. Measured precedent for the gap: the quote's status was in the org and absent from the screen
    // because the browser had never navigated to the record.
    const shown = await browser.visibleText();

    const readable = Math.min(sites.length, SCREEN_ROWS_READ);
    const names = sites.map((r) => (r["Name"] ?? "").trim()).filter(Boolean);
    const looked = names.slice(0, readable);
    const missing = looked.filter((n) => !shown.includes(n));
    checks.push({
      step: "3",
      what:
        readable < names.length
          ? `the grid SHOWS the first ${readable} of ${names.length} locations · read from the SCREEN ` +
            `(a longer grid virtualises; paging it is unmeasured)`
          : `the grid SHOWS every uploaded location · read from the SCREEN`,
      status: missing.length ? "FAIL" : "PASS",
      expected: looked.join(" · "),
      actual: missing.length ? `not on the page: ${missing.join(" · ")}` : `all ${looked.length} present`,
    });

    // The tab's own count — a second screen fact, independent of the names, and the one that would catch a
    // grid showing MORE rows than this run uploaded (a previous run's locations on the same quote).
    const printed = COUNT_ON_SCREEN.exec(shown);
    checks.push({
      step: "3",
      what: "the Locations tab's own count · read from the SCREEN",
      // INFO when the caption is absent: a count this run could not read is not the same as a wrong count,
      // and the names check above already carries the "did the grid render" question.
      status: !printed ? "INFO" : Number(printed[1]) === sites.length ? "PASS" : "FAIL",
      expected: String(sites.length),
      actual: printed ? printed[1]! : "the tab prints no count this run could read",
    });

    // ── The pre-validation banner, which makes step 4 a measurable TRANSITION ──
    //
    // The document's `Verify` for this step: *"the Locations status banner reflects the count and an
    // 'unvalidated' state before Step 4."* Measured here as *"Validation required — N of N locations new or
    // changed since the last check"*, and its counterpart after step 4 reads *"All N locations validated"*.
    //
    // Asserting the BEFORE state is what turns step 4 from "it says validated" into "it moved from one stated
    // state to the other" — the same reason a priced etalon beats a lone number. The wording is this
    // engagement's custom component, so it arrives from the scenario; absent, the check abstains and says so
    // rather than guessing a caption.
    const unvalidated = f.scenario["locationsUnvalidatedText"] as string | undefined;
    checks.push(
      unvalidated
        ? {
            step: "3",
            what: "the tab states the locations are NOT yet validated · read from the SCREEN",
            status: shown.includes(unvalidated) ? "PASS" : "FAIL",
            expected: unvalidated,
            actual: shown.includes(unvalidated) ? unvalidated : "the page does not say it",
          }
        : {
            step: "3",
            what: "the tab's pre-validation state · read from the SCREEN",
            status: "INFO",
            actual: "no `scenario.locationsUnvalidatedText` declared, so nothing was asserted",
          },
    );

    return checks;
  },
};

/**
 * Every file in the org carrying this title, by Id.
 *
 * Read twice — before the upload and after it — because the difference is the only unambiguous way to name the
 * file THIS run created: the title is the fixture's, so it is shared by every run that ever uploaded it.
 *
 * A concurrent run uploading the same fixture would land in the difference too, and deleting its copy is
 * harmless: the import has already consumed the file, and the locations it produced are separate records.
 */
async function fileIdsTitled(f: FlowContext, title: string): Promise<string[]> {
  const rows = await f.session.queryRows<{ Id: string }>(
    `SELECT Id FROM ContentDocument WHERE Title = '${title.replace(/'/g, "\\'")}'`,
  );
  return rows.map((r) => r.Id);
}

/**
 * Land on the Quote's Locations tab, from wherever the browser is.
 *
 * Exported because step 5 needs the same landing: it ticks the locations before adding a product, and its
 * first attempt reached for the grid's select-all with no wait at all — the checkbox was not yet rendered, so
 * the query answered "absent" for a control that arrives a moment later. One helper, so the readiness signal
 * cannot differ between the step that adds locations and the step that selects them.
 *
 * Always by `goto`, never by assuming — the session's most expensive lesson was four runs spent on a control
 * that was missing only because creating from a related list leaves the browser on the PARENT. It doubles as
 * the platform-required refresh: a fresh navigation is what makes the imported rows appear.
 */
export async function openLocationsTab(
  f: FlowContext,
  browser: NonNullable<FlowContext["browser"]>,
  quoteId: string,
  tabCaption: string,
  /**
   * A control that exists only once the tab's own toolbar has rendered.
   *
   * Deliberately NOT the tab itself: the tab is on the page before the click and after it, so waiting for it
   * would pass whether or not anything opened — which is the false-PASS shape this project keeps finding.
   */
  proofOfRender: string,
): Promise<void> {
  await browser.goto(recordPath(f, "Quote", quoteId));
  // A tab here is an ANCHOR or a `role=tab` whose text CONTAINS the caption, which is why the port tries the
  // tab first — recorded in `ui-path.md` two days before four failures were traced to an equality match.
  if (!(await browser.clickButton(tabCaption))) {
    await shoot(f, browser, "locations-tab-not-found");
    throw new Error(
      `Locations (UI): no "${tabCaption}" tab on the Quote page — set scenario.locationsTabCaption if this ` +
        `org names it differently`,
    );
  }
  const ready = await browser.waitForButton(proofOfRender, TAB_READY_MS);
  if (!ready.appeared) {
    await shoot(f, browser, "locations-tab-never-rendered");
    throw new Error(
      `Locations (UI): the ${tabCaption} tab was clicked but "${proofOfRender}" never appeared within ` +
        `${TAB_READY_MS} ms — the tab did not open, or its toolbar is named differently on this org`,
    );
  }
}
