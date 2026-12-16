// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none in code; asset names and the date are parameters, the dialogs' labels are the platform's.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// A change of a customer's assets with a chosen date: an amendment or a cancellation quote from Account → Assets.
// Walked by hand as the connected admin. See assets.md. (`amendAssets` of assets.ts keeps the
// date the dialog offers.)

import type { Run } from "@kit";
import { screenMessages } from "./quote-lines";
import { shotOf } from "./marks";

export interface ChangeLine {
  Id: string;
  Quantity: number;
  StartQuantity: number | null;
  EndQuantity: number | null;
  StartDate: string | null;
  NetUnitPrice: number | null;
  TotalPrice: number | null;
  Product2: { Name: string; ProductCode: string };
}
export interface AssetChange {
  /** Empty when the org made no quote within the wait. */
  quoteId: string;
  quote?: { QuoteNumber: string; Name: string; Status: string; AccountId: string | null; OpportunityId: string | null; OriginalActionType: string | null; GrandTotal: number | null; Opportunity: { Type: string | null } | null };
  /** The date the dialog offered before the caller's date was typed. */
  offered: string;
  lines: ChangeLine[];
  messages: string[];
}

/** "Dec 4, 2026": the format the date dialogs take, from an ISO date or date-time (its UTC day), plus `addDays`. */
export function dialogDate(iso: string, addDays = 0): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + addDays);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/**
 * The name of a row's tick in the Assets grid: "Select Asset Name : X" or "Select Product Name : X" (the grid's first
 * column changed from Asset Name to Product in a release seen while the action was in use; both are taken).
 */
export const assetTick = (name: string): RegExp => new RegExp("^Select (Asset|Product) Name : " + name.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&") + "$");

/**
 * Account → Assets tab → the assets ticked → Amend or Cancel → the date typed → Submit. The org opens the new quote
 * ("Amendment Quote" / "Cancellation Quote"). Ledgers the quote, its lines and the opportunity the org makes for it.
 * No quote within 90 s is returned (quoteId empty), not thrown: it is the org's answer.
 */
export async function changeAssets(run: Run, o: { accountId: string; assets: string[]; action: "Amend" | "Cancel"; date: string }): Promise<AssetChange> {
  const page = run.page;
  const heading = o.action === "Amend" ? "Set Amendment Date" : "Set Cancellation Date";
  await run.goto(run.recordPath("Account", o.accountId));
  const tab = page.getByRole("tab", { name: "Assets", exact: true }).first();
  await tab.waitFor({ timeout: 60_000 });
  await run.click(tab, "the Assets tab");
  const panel = page.getByRole("tabpanel", { name: "Assets" }).first();
  await panel.getByRole("button", { name: o.action, exact: true }).first().waitFor({ timeout: 60_000 });
  await run.settled();
  for (const name of o.assets) {
    // The row's tick is named after the grid's first column: "Asset Name" earlier, "Product Name" later.
    const box = panel.getByRole("checkbox", { name: assetTick(name) }).first();
    await box.waitFor({ state: "attached", timeout: 45_000 });
    await run.click(box.locator("xpath=following-sibling::label | ..").first(), `select the asset ${name}`);
  }
  await shotOf(run, `Account · Assets · selected: ${o.assets.join(", ")}`, { at: panel.getByRole("row").filter({ hasText: o.assets[0]! }), label: "ticked", kind: "act" }, { at: panel.getByRole("button", { name: o.action, exact: true }), label: `next: ${o.action}`, kind: "expect" });
  await run.click(panel.getByRole("button", { name: o.action, exact: true }).first(), o.action);
  const dialog = page.getByRole("dialog", { name: heading });
  const date = dialog.getByRole("textbox").first();
  await date.waitFor({ timeout: 60_000 });
  const offered = await date.inputValue();
  await run.type(date, o.date, `${heading.replace("Set ", "")}: ${o.date}`);
  // The date picker can be open over Submit: a click on the dialog's heading shuts it.
  await run.click(dialog.getByRole("heading", { name: heading }), "the dialog's heading (shuts the date picker)");
  await page.waitForTimeout(800);
  await shotOf(run, `${heading}: ${o.date} (the dialog offered ${offered})`, { at: date, label: `typed: ${o.date}`, kind: "act" }, { at: dialog.getByRole("button", { name: "Submit", exact: true }), label: "next: Submit", kind: "expect", place: "below" });
  await run.click(dialog.getByRole("button", { name: "Submit", exact: true }), "Submit");
  const opened = await page.waitForURL(/\/Quote\/0Q0/, { timeout: 90_000 }).then(() => true, () => false);
  const messages = await screenMessages(run);
  if (!opened) {
    await shotOf(run, `${o.action}: no quote was opened after Submit`, { at: panel.getByRole("row").filter({ hasText: o.assets[0]! }), label: "the asset's row after Submit", kind: "fail" });
    return { quoteId: "", offered, lines: [], messages };
  }
  const quoteId = /Quote\/(0Q0\w{15})/.exec(page.url())![1]!;
  await run.created("Quote", quoteId);
  await page.getByRole("tab", { name: "Lines" }).first().waitFor({ timeout: 90_000 });
  await run.settled();
  const quote = (await run.soql<NonNullable<AssetChange["quote"]>>(`SELECT QuoteNumber, Name, Status, AccountId, OpportunityId, Opportunity.Type, OriginalActionType, GrandTotal FROM Quote WHERE Id = '${quoteId}'`))[0]!;
  if (quote.OpportunityId) await run.created("Opportunity", quote.OpportunityId);
  const lines = await run.soql<ChangeLine>(`SELECT Id, Quantity, StartQuantity, EndQuantity, StartDate, NetUnitPrice, TotalPrice, Product2.Name, Product2.ProductCode FROM QuoteLineItem WHERE QuoteId = '${quoteId}' ORDER BY CreatedDate`);
  for (const l of lines) await run.created("QuoteLineItem", l.Id, { Name: l.Product2.Name });
  await shotOf(run, `${quote.Name} ${quote.QuoteNumber} is open · ${lines.length} line(s)`, { at: page.locator("records-highlights2:visible").first(), label: "the quote the press opened", kind: "pass", place: "below" });
  return { quoteId, quote, offered, lines, messages };
}
