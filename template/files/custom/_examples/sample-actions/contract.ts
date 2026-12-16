// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `createContract` takes your org's contract action as parameters (menu item, save button, a section
// heading of its form); the sample's own labels came from a custom guided form and are not kept.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// A contract from an approved quote, and its status changed by hand, on screen. Walked by hand as the connected
// admin. See contract.md. Only the standard Contract page is kept; anything an org builds around it (its own
// agreement documents, signature or activation steps) is left out.

import type { Run } from "@kit";
import { shotOf } from "./marks";

/** Standard Contract fields only; add your org's own fields when a test needs them. */
export interface ContractRow {
  Id: string;
  ContractNumber: string;
  Status: string;
  AccountId: string | null;
  StartDate: string | null;
  ContractTerm: number | null;
  EndDate: string | null;
  ActivatedDate: string | null;
}

const FIELDS = "Id, ContractNumber, Status, AccountId, StartDate, ContractTerm, EndDate, ActivatedDate";

/** The contract as the org holds it; `keepAs` keeps the query and its answer as evidence. */
export async function contractState(run: Run, contractId: string, keepAs?: string): Promise<ContractRow> {
  const q = `SELECT ${FIELDS} FROM Contract WHERE Id = '${contractId}'`;
  const rows = keepAs ? await run.snap<ContractRow>(keepAs, q) : await run.soql<ContractRow>(q);
  if (!rows[0]) throw new Error(`contract ${contractId} is not in the org`);
  return rows[0];
}

/** Open the contract's record page afresh and return the buttons its header offers. */
export async function openContract(run: Run, contractId: string): Promise<string[]> {
  await run.goto(run.recordPath("Contract", contractId));
  const head = run.page.locator("records-highlights2:visible").first();
  await head.getByRole("button", { name: "Edit", exact: true }).waitFor({ timeout: 60_000 });
  await run.settled();
  return (await head.getByRole("button").allInnerTexts()).map((t) => t.trim()).filter(Boolean);
}

/**
 * Quote → more actions → `menuItem` → the form as the org filled it → `saveButton`. Ledgers the contract (also when
 * the action fails after the press). Returns it with the form's values.
 * PLACEHOLDER: how a contract is made from a quote is often an org's own build. Example (invented): an org might
 * offer a menu item '<Your contract action>' that opens a guided form with a section '<Your terms section>' and a
 * button '<Your form's save button>'. Pass your org's labels. The contract is found by the standard
 * `Contract.SourceQuoteId`: check that your org fills it.
 */
export async function createContract(
  run: Run,
  o: { quoteId: string; menuItem: string; saveButton: string; section?: string },
): Promise<{ contract: ContractRow | undefined; form: Record<string, string | boolean> }> {
  const page = run.page;
  const quoteId = o.quoteId;
  const idsOf = async () => (await run.soql<{ Id: string }>(`SELECT Id FROM Contract WHERE SourceQuoteId = '${quoteId}' ORDER BY CreatedDate`)).map((r) => r.Id);
  const before = new Set(await idsOf());
  await run.goto(run.recordPath("Quote", quoteId));
  await page.getByRole("tab", { name: "Lines" }).first().waitFor({ timeout: 60_000 });
  await run.settled();
  await run.click(page.locator("records-highlights2:visible").first().getByRole("button", { name: /Show more actions/i }).first(), "more actions");
  await run.click(page.getByRole("menuitem", { name: o.menuItem }), o.menuItem);
  const save = page.getByRole("button", { name: o.saveButton });
  await save.waitFor({ timeout: 60_000 });
  await page.waitForTimeout(1_500);
  const dlg = page.getByRole("dialog").last();
  const form: Record<string, string | boolean> = {};
  const fields = await dlg.locator("input:visible, select:visible").evaluateAll((els) =>
    els.map((e) => {
      const i = e as unknown as { labels?: Array<{ innerText: string }>; type: string; checked: boolean; value: string; getAttribute(n: string): string | null };
      return { label: (i.labels?.[0]?.innerText ?? i.getAttribute("aria-label") ?? "").replace(/^\*/, "").trim(), value: i.type === "checkbox" ? i.checked : i.value };
    }),
  );
  for (const f of fields) if (f.label) form[f.label] = f.value;
  await shotOf(run, `${o.menuItem}: the contract details as the org filled them from the quote`, { at: o.section ? dlg.getByText(o.section, { exact: true }) : dlg, label: "filled by the org from the quote", kind: "expect" }, { at: save, label: `next: ${o.saveButton}`, kind: "expect", place: "below" });
  let made: string[] = [];
  try {
    await run.click(save, o.saveButton);
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      made = (await idsOf()).filter((id) => !before.has(id));
      if (made.length) break;
      await page.waitForTimeout(2_500);
    }
  } finally {
    made = (await idsOf()).filter((id) => !before.has(id));
    for (const id of made) await run.created("Contract", id);
  }
  if (!made[0]) return { contract: undefined, form };
  // The press is expected to end on the contract's page: wait for its header's standard Edit button.
  await page.locator("records-highlights2:visible").first().getByRole("button", { name: "Edit", exact: true }).waitFor({ timeout: 60_000 }).catch(() => {});
  await run.settled();
  const contract = await contractState(run, made[0]);
  await shotOf(run, `the new contract ${contract.ContractNumber}: ${contract.Status}`, { at: page.locator("records-highlights2:visible").first(), label: "the contract the press made", kind: "pass", place: "below" });
  return { contract, form };
}

/**
 * Contract → Edit → Status → the value → Save, the way a user changes a status by hand. Returns whether the org saved
 * it and, when it refused, the message under the field. A refusal's edit is cancelled.
 */
export async function setContractStatus(run: Run, o: { contractId: string; status: string }): Promise<{ saved: boolean; refusal: string; contract: ContractRow }> {
  const page = run.page;
  await openContract(run, o.contractId);
  await run.click(page.locator("records-highlights2:visible").first().getByRole("button", { name: "Edit", exact: true }), "Edit");
  const save = page.locator('button[name="SaveEdit"]:visible').first();
  await save.waitFor({ timeout: 45_000 });
  const dlg = page.getByRole("dialog").last();
  const status = dlg.getByRole("combobox", { name: "Status" }).first();
  await status.scrollIntoViewIfNeeded();
  await run.click(status, "Status");
  await run.click(page.getByRole("option", { name: o.status, exact: true }), o.status);
  await run.click(save, "Save");
  const until = Date.now() + 20_000;
  let contract = await contractState(run, o.contractId);
  let refusal = "";
  while (Date.now() < until) {
    contract = await contractState(run, o.contractId);
    if (contract.Status === o.status) break;
    if (await page.getByText("We hit a snag.", { exact: false }).first().isVisible().catch(() => false)) {
      // The rule's own words stand under the Status field, on the line after the value chosen.
      const lines = (await dlg.innerText().catch(() => "")).split("\n").map((l) => l.trim()).filter(Boolean);
      const at = lines.indexOf(o.status);
      refusal = at >= 0 && (lines[at + 1] ?? "").length > 25 ? lines[at + 1]! : "";
      break;
    }
    await page.waitForTimeout(1_500);
  }
  const saved = contract.Status === o.status;
  await shotOf(
    run,
    `Edit → Status "${o.status}" → Save: ${saved ? "saved" : `refused${refusal ? `: ${refusal}` : ""}`}`,
    ...(saved
      ? [{ at: page.locator("records-highlights2:visible").first().getByText("Status", { exact: true }).locator("xpath=.."), label: `the status is now ${o.status}`, kind: "pass" as const, place: "below" as const }]
      : [
          { at: dlg.locator(".slds-has-error").first(), label: "the org's refusal, under the field", kind: "fail" as const, place: "below" as const },
          { at: page.getByText("We hit a snag.", { exact: false }).first(), label: `not saved: Status ${o.status}`, kind: "fail" as const },
        ]),
  );
  if (!saved) {
    const cancel = page.locator('button[name="CancelEdit"]:visible').first();
    if (await cancel.isVisible().catch(() => false)) await run.click(cancel, "Cancel");
    await page.waitForTimeout(1_000);
  }
  return { saved, refusal, contract };
}

/** Contract page → Assets tab; returns the tab's heading ("Managed Assets (0)"). */
export async function contractAssetsTab(run: Run, contractId: string): Promise<string> {
  const page = run.page;
  await openContract(run, contractId);
  await run.click(page.getByRole("tab", { name: "Assets", exact: true }).last(), "Assets tab");
  const heading = page.locator('[role="tabpanel"]:visible').last().getByText(/Managed Assets \(\d+\)/).first();
  await heading.waitFor({ timeout: 45_000 });
  await run.settled();
  return (await heading.innerText()).trim();
}
