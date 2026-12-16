// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none in code; asset names are parameters, "Amend" and "Set Amendment Date" are the platform's labels.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Actions on a customer's assets: start a change (amendment) quote from the account's Assets tab, keeping the date
// the dialog offers. Walked by hand as the connected admin. See assets.md.

import type { Run } from "@kit";
import { assetTick } from "./asset-changes";
import { shotOf } from "./marks";
import type { QuoteLine } from "./quote-lines";

export interface Amendment {
  quoteId: string;
  quoteNumber: string;
  /** The date the dialog offered and that was kept (today in the org's time zone). */
  amendmentDate: string;
  lines: (QuoteLine & { StartQuantity: number | null; EndQuantity: number | null })[];
}

/**
 * On the account's page: Assets tab → select the assets by name → Amend → keep the date the dialog offers →
 * Submit. The org opens a new quote "Amendment Quote" with one line per asset (quantity change 0). The quote and
 * its lines go into the ledger; the account and its assets are not changed by this.
 */
export async function amendAssets(run: Run, o: { accountId: string; assets: string[] }): Promise<Amendment> {
  const page = run.page;
  await run.goto(run.recordPath("Account", o.accountId));
  const tab = page.getByRole("tab", { name: "Assets", exact: true }).first();
  await tab.waitFor({ timeout: 60_000 });
  await run.click(tab, "the Assets tab");
  const panel = page.getByRole("tabpanel", { name: "Assets" }).first();
  await panel.getByRole("button", { name: "Amend", exact: true }).first().waitFor({ timeout: 60_000 });
  await run.settled();
  for (const name of o.assets) {
    const box = panel.getByRole("checkbox", { name: assetTick(name) }).first();
    // The input is hidden behind its label, as everywhere in Lightning.
    await run.click(box.locator("xpath=following-sibling::label | ..").first(), `select the asset ${name}`);
  }
  await shotOf(
    run,
    `Account · Assets · ${o.assets.length} asset(s) selected: ${o.assets.join(", ")}`,
    ...o.assets.map((name) => ({
      at: panel.getByRole("checkbox", { name: assetTick(name) }).first().locator("xpath=following-sibling::label | ..").first(),
      label: `selected: ${name}`,
      kind: "act" as const,
    })),
  );
  await run.click(panel.getByRole("button", { name: "Amend", exact: true }).first(), "Amend");
  const dialog = page.getByRole("dialog", { name: "Set Amendment Date" });
  const date = dialog.getByRole("textbox", { name: "Amendment Date" });
  await date.waitFor({ timeout: 60_000 });
  const amendmentDate = await date.inputValue();
  // The date picker can be open over Submit: a click on the dialog's heading shuts it.
  // Kept raw: the heading is pressed only to shut the picker, not as a step of the scenario; boxed for the video.
  await run.mark(dialog.getByRole("heading", { name: "Set Amendment Date" }), "press: the dialog's heading (shuts the date picker)", "act");
  await page.waitForTimeout(1_200);
  await run.clearMarks();
  await dialog.getByRole("heading", { name: "Set Amendment Date" }).click();
  await page.waitForTimeout(800);
  await run.show(date, `Amendment Date: ${amendmentDate} (the date the org offers)`, "expect");
  await run.click(dialog.getByRole("button", { name: "Submit", exact: true }), "Submit");
  await page.waitForURL(/\/Quote\/0Q0/, { timeout: 120_000 });
  const quoteId = /Quote\/(0Q0\w{15})/.exec(page.url())![1]!;
  await run.created("Quote", quoteId);
  await page.getByRole("tab", { name: "Lines" }).first().waitFor({ timeout: 90_000 });
  await run.settled();
  const quote = (await run.soql<{ QuoteNumber: string }>(`SELECT QuoteNumber FROM Quote WHERE Id = '${quoteId}'`))[0]!;
  const lines = await run.soql<Amendment["lines"][number]>(
    `SELECT Id, Quantity, StartQuantity, EndQuantity, ListPrice, UnitPrice, NetUnitPrice, TotalPrice, Product2.Name, Product2.ProductCode FROM QuoteLineItem WHERE QuoteId = '${quoteId}' ORDER BY CreatedDate`,
  );
  for (const l of lines) await run.created("QuoteLineItem", l.Id, { Name: l.Product2.Name });
  await shotOf(run, `Amendment quote ${quote.QuoteNumber} is open · ${lines.length} asset line(s), quantity change 0`, { at: page.locator("records-highlights2"), label: `quote ${quote.QuoteNumber}`, kind: "pass", place: "below" });
  return { quoteId, quoteNumber: quote.QuoteNumber, amendmentDate, lines };
}
