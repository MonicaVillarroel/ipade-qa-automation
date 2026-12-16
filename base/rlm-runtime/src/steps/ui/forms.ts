// ── Saving a Lightning form, including the dialog that can follow ──
//
// Shared because the second copy of this is where one step forgets the confirmation and fails in a way
// that looks like a validation error.

import { sleep } from "@rlm/infra";
import type { BrowserDriver } from "@rlm/contracts";
import { action, shoot, waitForByName } from "./evidence";
import { objectPath, recordPath } from "./browser";
import { caption } from "../declared";
import type { FlowContext, StepParam } from "../step";

/** What `chooseRecordTypeIfAsked` reads from the scenario — composed into the `params` of its callers. */
export const RECORD_TYPE_PARAMS: readonly StepParam[] = [
  caption("recordTypeNextCaption", "Caption of the Next button on the record-type chooser"),
];

/** What `saveAndConfirm` reads from the scenario — composed into the `params` of its callers. */
export const SAVE_PARAMS: readonly StepParam[] = [
  caption("confirmSaveCaption", "Caption of the button on the confirmation dialog a save can raise"),
];
import type { RecordTypeObject } from "../../context";
import type { FieldFill } from "../../create-form";

/**
 * How long a UI save may take to become readable.
 *
 * ── Generous, and measured rather than chosen ──
 *
 * It was 12 s for the Account and 15 s for the Opportunity and the Quote, and the Account's 12 s failed on a
 * run where the save WORKED: the toast on the failure frame read *`Account "…" was created`* and the org
 * timestamped the record ~15 s after the click. So the step reported a defect that did not exist, and left
 * behind a record it had not recorded.
 *
 * The standing rule settles the direction: leave the timings long enough that everything finishes loading,
 * because tightening them later is always possible. One window for every object, wide enough that a slow org
 * is not read as a broken one. Nothing waits the whole window — `waitForByName` returns as soon as the record
 * is there — so the cost of generosity is paid only on genuine failures.
 */
const SAVE_SETTLE_MS = 45_000;

/**
 * A last look whose ONLY purpose is to make a late record deletable.
 *
 * Not a second chance for the run: a save slower than `SAVE_SETTLE_MS` is a finding, and the step still
 * fails. But a record created and never recorded cannot be deleted by this tool at all — the org is
 * `clientFacing`, so prefix-scoped sweeps are banned and the ledger is the only route to a delete. Measured
 * on the run that prompted all of this: `cleanup deleted 0 record(s)` while an Account sat in the org.
 */
const ADOPT_WINDOW_MS = 15_000;

/**
 * How long to wait for a post-save confirmation dialog before deciding there is not one.
 *
 * Short on purpose. Its absence is the NORMAL case — step 1 saves with no dialog at all — so this is the
 * cost paid on every save, and it must stay small enough not to matter.
 */
const CONFIRM_WINDOW_MS = 4_000;

/**
 * Answer the record-type chooser, if the platform puts one between the button and the form.
 *
 * ── Measured: creating from a related list can open a CHOOSER first ──
 *
 * Clicking `New` in an Account's Opportunities list does not open the form. It opens
 * **`New Opportunity — Select a record type`**, offering this org's three types with the default already
 * selected, and `Cancel · Next`. The step was waiting for `Save`, which that dialog does not have, so it
 * timed out at 25 s reporting "the modal did not render" — while the modal on screen was a different one.
 *
 * ── The type the API door resolved is CHOSEN, never the pre-selection accepted ──
 *
 * This step used to click `Next` on whatever the dialog pre-selected, reasoning that the pre-selection is the
 * default and the API door resolves the default too. That held only while no scenario named a type. Measured
 * on a real org: the default Opportunity type is refused by a validation rule, the scenario names another, the
 * API door created that other type — and the UI door created the default and reported a form that did not
 * match. One resolver now decides for both doors (`ctx.recordTypes`, read in `context.ts`), and this step
 * picks that NAME.
 *
 * The radio is matched by the name's START (`leading`): each radio's accessible name is the type followed by
 * its description, and on that org the wanted type sat below one whose name ENDED with it (`Enterprise` below
 * `Regional Enterprise`, in the tests' terms), so a substring match took the wrong one. Refused by name, rather than falling back to the pre-selection, when the chooser does not
 * offer the type or when another offered name begins with it (`Enterprise Renewal`), since the start of the
 * accessible name could then belong to either. A run on the wrong record type fills a different form and
 * verifies a different record.
 *
 * Returns whether the chooser was present. Absent is the ordinary case: a single-record-type object goes
 * straight to its form.
 */
export async function chooseRecordTypeIfAsked(
  f: FlowContext,
  browser: BrowserDriver,
  sobject: RecordTypeObject,
  saveCaption: string,
  timeoutMs: number,
): Promise<boolean> {
  const nextCaption = (f.scenario["recordTypeNextCaption"] as string | undefined) ?? "Next";

  // ── Wait for EITHER dialog, not for one with a guessed timeout ──
  //
  // The first attempt gave the chooser a short fixed window and it failed: these modals take ~9 s to render
  // on this org, so 4 s expired before the chooser existed, the step went on to wait for `Save`, and 25 s
  // later reported "the modal did not render" — with the chooser sitting on screen the whole time.
  //
  // Lengthening that window would have cost every run without a chooser the same 25 s. So both are polled:
  // whichever appears first decides. That is also the honest readiness signal — the form is ready when its
  // Save exists, and the chooser is up when its Next does.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await browser.isButtonVisible(nextCaption)) {
      await pickRecordType(f, browser, sobject);
      await browser.clickButton(nextCaption);
      return true;
    }
    // The form itself — no chooser on this object, which is the ordinary case for a single-type object.
    if (await browser.isButtonVisible(saveCaption)) return false;
    if (Date.now() >= deadline) return false;
    await sleep(500);
  }
}

/** Select, in an open chooser, the record type the transaction resolved for `sobject` — or refuse by name. */
async function pickRecordType(f: FlowContext, browser: BrowserDriver, sobject: RecordTypeObject): Promise<void> {
  const rt = f.ctx.recordTypes?.[sobject];
  if (!rt) {
    // describe offered this user no record type on the object, yet the page asks for one — the two readers
    // disagree about who is looking. Refused: a guess here is exactly the drift this function exists to end.
    await shoot(f, browser, `${sobject.toLowerCase()}-record-type-unresolved`);
    throw new Error(
      `${sobject} (UI): a record-type chooser appeared, but describe offered no record type for ${sobject} — ` +
        `the API read and the browser are probably not the same user`,
    );
  }
  const shadowed = rt.offered.filter((n) => n !== rt.name && n.startsWith(`${rt.name} `));
  if (shadowed.length) {
    throw new Error(
      `${sobject} (UI): another offered record type begins with "${rt.name}" ` +
        `(${shadowed.map((n) => `"${n}"`).join(", ")}), so the chooser cannot be answered unambiguously`,
    );
  }
  if (!(await browser.selectRadio(rt.name, { leading: true }))) {
    await shoot(f, browser, `${sobject.toLowerCase()}-record-type-not-offered`);
    const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(
      `${sobject} (UI): the record-type chooser does not offer "${rt.name}", which this run resolved ` +
        `(${f.ctx.resolvedFrom[`${sobject}.RecordTypeId`] ?? "no provenance"}). The page says: ${said}`,
    );
  }
  f.log?.(`   record-type chooser: chose "${rt.name}", the type the run resolved for ${sobject}`);
}

/**
 * Click Save, and answer the confirmation dialog if the platform raises one.
 *
 * ── The dialog is real, measured, and it silently swallowed a whole step ──
 *
 * On this org's New Opportunity form, choosing a Stage changes which fields are visible, and Save then
 * raises a second dialog:
 *
 *   **Continue with save?** — *Some of the fields that you updated were hidden due to changes you made.
 *   We save changes only for visible fields, so the updates to the hidden fields will be discarded.*
 *   `Cancel` · `Continue`
 *
 * Nothing clicked it, so nothing saved — and the failure surfaced 15 s later as *"no Opportunity named X
 * is readable"*, which reads like a validation problem or a slow index. The screenshot is what told the
 * truth. Without handling it, every form whose layout has dependent fields would fail this way.
 *
 * ── Why it is confirmed rather than avoided ──
 *
 * The dialog warns that HIDDEN fields' updates are discarded. That is exactly what a person clicking
 * Continue accepts, and the fields in question are ones this step never touched — it fills only what the
 * form asked for. Cancelling instead would mean the step cannot save at all on any layout with dependent
 * fields. The choice is stated here so a reader knows it was made, not defaulted into.
 *
 * Returns whether Save was clicked at all. A dialog that appears and cannot be confirmed is a failure of
 * the save, so it returns false rather than pretending.
 */
export async function saveAndConfirm(
  f: FlowContext,
  browser: BrowserDriver,
  saveCaption: string,
): Promise<boolean> {
  if (!(await browser.clickButton(saveCaption))) return false;

  const confirmCaption = (f.scenario["confirmSaveCaption"] as string | undefined) ?? "Continue";
  const raised = await browser.waitForButton(confirmCaption, CONFIRM_WINDOW_MS);
  if (!raised.appeared) return true; // no dialog — the ordinary case

  f.log?.(`   the form asked to confirm the save; answering "${confirmCaption}"`);
  if (!(await browser.clickButton(confirmCaption))) {
    f.log?.(`   ⚠ a confirmation dialog appeared and "${confirmCaption}" could not be clicked`);
    return false;
  }
  return true;
}

/**
 * Learn the id of what a UI save just created, and record it in the ledger.
 *
 * ── One helper because there were three, and they disagreed ──
 *
 * The Account, the Opportunity and the Quote each carried the same eight lines — poll by name, record, or
 * throw — with a different timeout each. That is the "two variants of one pattern" this project treats as a
 * defect, and the disagreement was the defect: the shortest of the three windows failed on a save that had
 * worked.
 *
 * ── The browser never says what it made, so the org is asked ──
 *
 * A Lightning save gives back a toast and a URL, neither of which this port reads as an id. The name is
 * generated per run and unique, which is what makes a lookup by name a safe way to learn it.
 *
 * ── The failure path ADOPTS, and that is the part that was missing ──
 *
 * A record created but not recorded is worse than a failed run: on a `clientFacing` org, deletion happens
 * only by recorded Id, so nothing in this tool can ever remove it. So when the wait expires, one more look
 * happens for the sole purpose of recording whatever is there — and then the step still fails, because a save
 * slower than `SAVE_SETTLE_MS` is a finding about the org rather than something to shrug off.
 *
 * Throws rather than returning null: every caller's next line needs the id, and three copies of the same
 * refusal is how the wording drifts.
 */
export async function adoptSavedRecord(
  f: FlowContext,
  browser: BrowserDriver,
  sobject: string,
  name: string,
  /** For the error message and the failure frame, e.g. "Account (UI)". */
  who: string,
): Promise<string> {
  const id = await waitForByName(f, sobject, name, SAVE_SETTLE_MS);
  if (id) {
    f.session.recordPlatformCreated(sobject, id, { Name: name });
    f.log?.(`${who} · ${sobject} ${id} recorded in the ledger`);
    return id;
  }

  await shoot(f, browser, `${sobject.toLowerCase()}-save-failed`);
  const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);

  const late = await waitForByName(f, sobject, name, ADOPT_WINDOW_MS);
  if (late) {
    f.session.recordPlatformCreated(sobject, late, { Name: name });
    throw new Error(
      `${who}: the ${sobject} "${name}" was not readable within ${SAVE_SETTLE_MS} ms but appeared ` +
        `${ADOPT_WINDOW_MS} ms later, so the save worked and this org is slower than the step allows. ` +
        `${late} HAS been recorded in the ledger and cleanup will remove it. The page says: ${said}`,
    );
  }

  throw new Error(
    `${who}: clicked save but no ${sobject} named "${name}" is readable after ` +
      `${SAVE_SETTLE_MS + ADOPT_WINDOW_MS} ms. Nothing was recorded, so nothing was created. ` +
      `The page says: ${said}`,
  );
}

/**
 * The date, in the format a Lightning modal states it wants (`Format: 12/31/2024` beside the field).
 *
 * Only the RENDERING differs between the doors: the value is the same ISO date the API door sends.
 */
export function asModalDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${m}/${d}/${y}`;
}

/**
 * Enter, on the open form, the values the create-form PLAN says the form would not have on its own — in plan
 * order, so a controlling picklist is set before the ones it controls.
 *
 * Found by the LABEL the layout gave the field, which is what a person reads; a picklist by the value's label
 * and a lookup by the prerequisite's run-unique name. Refused by name when a control cannot take its value —
 * the save would otherwise fail later as "Review the following fields", which names the field but not why.
 */
export async function enterFills(
  f: FlowContext,
  browser: BrowserDriver,
  who: string,
  fills: readonly FieldFill[],
): Promise<void> {
  for (const fill of fills) {
    const shown = fill.display ?? String(fill.value);
    let ok: boolean;
    switch (fill.dataType) {
      case "Picklist":
        ok = await browser.selectOption(fill.label, shown);
        break;
      case "Reference":
        ok = await browser.selectLookup(fill.label, shown);
        break;
      case "Date":
        ok = await browser.fillField(fill.label, asModalDate(String(fill.value)));
        break;
      default:
        ok = await browser.fillField(fill.label, shown);
    }
    if (!ok) {
      await shoot(f, browser, `${who.split(" ")[0]!.toLowerCase()}-field-not-entered`);
      throw new Error(`${who}: could not enter "${shown}" in "${fill.label}" (${fill.source}: ${fill.note})`);
    }
    f.log?.(`${who} · ${fill.label} "${shown}" — ${fill.source}: ${fill.note}`);
  }
}

/** How a child record's New form is reached: from its parent's related list, or from its own list view. */
export type CreateRoute = "parent" | "object";

export interface ChildFormRoute {
  /** For logs, frames and refusals, e.g. "Quote (UI)". */
  who: string;
  parentObject: string;
  parentId: string;
  /** The related list on the parent page, and its New button there. */
  listCaption: string;
  newCaption: string;
  childObject: string;
  /** The New button on the child's own list view. */
  listViewNewCaption: string;
}

/**
 * Open the New form of a child record the way a person on THIS org can: from the parent's related list when
 * the org offers that button, otherwise from the child's own list view — and say which.
 *
 * ── Why a fallback, and why it is not silent ──
 *
 * The decided route is FROM the parent: the platform pre-fills the link, and the related-list button is part
 * of what a person exercises. Measured on a second org: the Account layout's Opportunities list has no `New`,
 * and the Opportunity layout carries no Quotes list at all, while each object's list view has a `New` that a
 * person uses and then picks the parent in the form's lookup. Refusing there would make the UI door unusable
 * on an org that is working as designed; so the other route is taken, returned, logged and photographed, and
 * the caller links the parent in its lookup (`linkParent`) and words its link check for the route taken.
 */
export async function openChildForm(f: FlowContext, browser: BrowserDriver, r: ChildFormRoute, readyMs: number): Promise<CreateRoute> {
  await browser.goto(recordPath(f, r.parentObject, r.parentId));
  // `clickInSection` scrolls the card into view and waits for it — related lists render lazily.
  if (await browser.clickInSection(r.listCaption, r.newCaption)) {
    await action(f, browser, `clicked ${r.newCaption} in the ${r.parentObject}'s ${r.listCaption} list`);
    return "parent";
  }
  await shoot(f, browser, `${r.childObject.toLowerCase()}-no-new-on-the-${r.parentObject.toLowerCase()}`);
  f.log?.(
    `${r.who} · the ${r.parentObject}'s "${r.listCaption}" list offers no "${r.newCaption}" — creating from the ` +
      `${r.childObject} list view and choosing the ${r.parentObject} in the lookup`,
  );
  await browser.goto(objectPath(f, r.childObject, "list"));
  const listNew = await browser.waitForButton(r.listViewNewCaption, readyMs);
  if (!listNew.appeared || !(await browser.clickButton(r.listViewNewCaption))) {
    await shoot(f, browser, `${r.childObject.toLowerCase()}-new-not-found`);
    const said = (await browser.visibleText()).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(
      `${r.who}: no "${r.newCaption}" in the ${r.parentObject}'s "${r.listCaption}" list, nor ` +
        `"${r.listViewNewCaption}" on the ${r.childObject} list view. The page says: ${said}`,
    );
  }
  await action(f, browser, `clicked ${r.listViewNewCaption} on the ${r.childObject} list view`);
  return "object";
}

/**
 * On the object route, choose the parent in the form's lookup by the name the org SHOWS for it. Nothing on
 * the parent route: the platform pre-filled it, and filling it anyway would test this step's own write.
 *
 * The name is read by Id, not taken from what this run typed: measured, an org's automation renames a new
 * Opportunity around the typed name (a prefix before it; the record type and a date after), and a lookup row
 * is chosen only when it reads exactly
 * the query — so the typed name would never be picked. A person picks the record by what the list shows.
 */
export async function linkParent(
  f: FlowContext,
  browser: BrowserDriver,
  who: string,
  route: CreateRoute,
  lookup: { label: string; parentId: string; parentObject: string },
): Promise<void> {
  if (route !== "object") return;
  const rows = await f.session.queryRows<{ Name: string }>(
    `SELECT Name FROM ${lookup.parentObject} WHERE Id = '${lookup.parentId.replace(/'/g, "")}'`,
  );
  const parentName = rows[0]?.Name;
  if (!parentName) throw new Error(`${who}: the ${lookup.parentObject} ${lookup.parentId} is not readable`);
  if (!(await browser.selectLookup(lookup.label, parentName))) {
    await shoot(f, browser, `${lookup.parentObject.toLowerCase()}-lookup-not-chosen`);
    throw new Error(
      `${who}: could not choose the ${lookup.parentObject} "${parentName}" in "${lookup.label}" — this ` +
        `run created it, so this is the control or the search index`,
    );
  }
  f.log?.(`${who} · ${lookup.parentObject} "${parentName}" chosen in "${lookup.label}"`);
}
