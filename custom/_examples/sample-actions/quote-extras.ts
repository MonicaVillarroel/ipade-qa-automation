// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `generateQuoteDocument` takes your org's document action as parameters (menu item, button, answer);
// the sample's own labels came from a custom document generation and are not kept.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// What a seller does on a quote before it is submitted: a discount on the whole quote, the quote document, the sync
// to the opportunity. Walked by hand as the connected admin. See quote-extras.md.

import type { Run } from "@kit";
import { openQuote, quoteState, screenMessages, waitForQuote, type QuoteState } from "./quote-lines";
import { shotOf } from "./marks";

/**
 * Lines tab → Manage Header Adjustment → Adjustment Type "Percentage" → the value → Apply. (With Percentage the
 * "Adjustment Distribution Logic" box is greyed.) Waits until the quote's grand total is the caller's expected one.
 */
export async function applyHeaderDiscount(run: Run, o: { quoteId: string; percent: number; expectTotal: number }): Promise<{ ok: boolean; state: QuoteState; messages: string[] }> {
  const page = run.page;
  await openQuote(run, o.quoteId);
  await run.click(page.getByRole("button", { name: /Header Adjustment/i }).first(), "Manage Header Adjustment");
  const dlg = page.getByRole("dialog").last();
  const apply = dlg.getByRole("button", { name: "Apply", exact: true });
  await apply.waitFor({ timeout: 45_000 });
  await run.click(dlg.getByRole("combobox", { name: "Adjustment Type" }), "Adjustment Type");
  await run.click(page.getByRole("option").filter({ hasText: /^Percentage$/ }).first(), "Percentage");
  await run.type(dlg.getByLabel("Adjustment Value"), String(o.percent), `Adjustment Value ${o.percent}`);
  await shotOf(run, `Manage Header Adjustment: Percentage ${o.percent}, before Apply`, { at: dlg.getByLabel("Adjustment Value"), label: `typed: ${o.percent}`, kind: "act" }, { at: apply, label: "next: Apply", kind: "expect", place: "below" });
  await run.click(apply, "Apply");
  await page.waitForTimeout(3_000);
  const messages = await screenMessages(run);
  const w = await waitForQuote(run, o.quoteId, (s) => s.quote.CalculationStatus === "CompletedWithPricing" && Math.abs(Number(s.quote.GrandTotal) - o.expectTotal) < 0.005, 60_000);
  await run.settled();
  await shotOf(run, `after the header adjustment of ${o.percent} %: grand total ${w.state.quote.GrandTotal}`, { at: page.locator("records-highlights2:visible").first().getByText("Grand Total", { exact: false }).locator("xpath=.."), label: "the quote's grand total", kind: "pass", place: "below" });
  return { ok: w.ok, state: w.state, messages };
}

export interface FileRow {
  ContentDocumentId: string;
  ContentDocument: { Title: string; FileExtension: string; ContentSize: number };
}

/** The files attached to a record, as the org holds them. */
export const filesOf = (run: Run, recordId: string) =>
  run.soql<FileRow>(`SELECT ContentDocumentId, ContentDocument.Title, ContentDocument.FileExtension, ContentDocument.ContentSize FROM ContentDocumentLink WHERE LinkedEntityId = '${recordId}'`);

/**
 * Quote → more actions → `menuItem` → `generateButton` (the dialog's options left as offered) → waits for the file on
 * the quote and ledgers it (also when the action fails after the press). Returns the options as offered and the
 * dialog's answer matched by `answer`.
 * PLACEHOLDER: document generation is usually an org's own build. Example (invented): an org might offer a menu item
 * '<Your document action>' whose dialog has a button '<Your generate button>' and answers '<Your confirmation text>'.
 */
export async function generateQuoteDocument(
  run: Run,
  o: { quoteId: string; menuItem: string; generateButton: string; answer?: RegExp },
): Promise<{ files: FileRow[]; said: string; options: Record<string, boolean> }> {
  const page = run.page;
  const quoteId = o.quoteId;
  const before = new Set((await filesOf(run, quoteId)).map((f) => f.ContentDocumentId));
  await openQuote(run, quoteId);
  await run.click(page.locator("records-highlights2:visible").first().getByRole("button", { name: /Show more actions/i }).first(), "more actions");
  await run.click(page.getByRole("menuitem", { name: o.menuItem }), o.menuItem);
  const dlg = page.getByRole("dialog").last();
  const generate = dlg.getByRole("button", { name: o.generateButton });
  await generate.waitFor({ timeout: 60_000 });
  await run.settled();
  const options: Record<string, boolean> = {};
  for (const box of await dlg.getByRole("checkbox").all()) options[(await box.getAttribute("aria-label")) ?? (await box.evaluate((e) => (e as unknown as { labels?: Array<{ innerText: string }> }).labels?.[0]?.innerText ?? ""))] = await box.isChecked();
  await shotOf(run, `${o.menuItem}: the options, before ${o.generateButton}`, { at: dlg.getByRole("checkbox").first(), label: "the options, as offered", kind: "expect" }, { at: generate, label: `next: ${o.generateButton}`, kind: "expect", place: "below" });
  let made: FileRow[] = [];
  let said = "";
  try {
    await run.click(generate, o.generateButton);
    await page.waitForTimeout(6_000);
    const text = (await page.getByRole("dialog").last().innerText().catch(() => "")).replace(/\s+/g, " ");
    said = (o.answer ? text.match(o.answer)?.[0] : text.slice(0, 300)) ?? "";
    await shotOf(run, `${o.menuItem}: requested`, { at: page.getByRole("dialog").last(), label: "the org's answer", kind: "pass" });
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      made = (await filesOf(run, quoteId)).filter((f) => !before.has(f.ContentDocumentId));
      if (made.length) break;
      await page.waitForTimeout(2_500);
    }
  } finally {
    made = (await filesOf(run, quoteId)).filter((f) => !before.has(f.ContentDocumentId));
    for (const f of made) await run.created("ContentDocument", f.ContentDocumentId, { Title: f.ContentDocument.Title });
  }
  const close = page.getByRole("dialog").last().getByRole("button", { name: "Close", exact: true });
  if (await close.isVisible().catch(() => false)) await run.click(close, "Close");
  await page.waitForTimeout(1_000);
  return { files: made, said, options };
}

export interface OpportunityProduct {
  Product2: { ProductCode: string };
  Quantity: number;
  UnitPrice: number;
  TotalPrice: number;
}

/**
 * Quote → Start Sync → Continue ("you'll replace all opportunity products with the quote line items"). Waits until
 * the opportunity holds as many products as the quote has lines.
 */
export async function startSync(run: Run, o: { quoteId: string; opportunityId: string }): Promise<{ products: OpportunityProduct[]; opportunity: { Amount: number | null; SyncedQuoteId: string | null } | undefined; messages: string[] }> {
  const page = run.page;
  const lines = (await quoteState(run, o.quoteId)).lines.length;
  await openQuote(run, o.quoteId);
  await run.click(page.locator("records-highlights2").getByRole("button", { name: "Start Sync" }).first(), "Start Sync");
  const go = page.getByRole("dialog").last().getByRole("button", { name: "Continue" });
  await go.waitFor({ timeout: 45_000 });
  await shotOf(run, "Sync Quote: the confirmation", { at: go, label: "next: Continue", kind: "expect" });
  await run.click(go, "Continue");
  await page.waitForTimeout(3_000);
  const messages = await screenMessages(run);
  const read = () => run.soql<OpportunityProduct>(`SELECT Product2.ProductCode, Quantity, UnitPrice, TotalPrice FROM OpportunityLineItem WHERE OpportunityId = '${o.opportunityId}' ORDER BY Product2.ProductCode`);
  const until = Date.now() + 60_000;
  let products = await read();
  while (Date.now() < until && products.length < lines) {
    await page.waitForTimeout(2_500);
    products = await read();
  }
  await run.settled();
  await shotOf(run, "after Start Sync → Continue", { at: page.locator('.toastMessage:visible, .slds-notify_toast:visible').first(), label: "the page's answer", kind: "pass", place: "below" });
  const opportunity = (await run.soql<{ Amount: number | null; SyncedQuoteId: string | null }>(`SELECT Amount, SyncedQuoteId FROM Opportunity WHERE Id = '${o.opportunityId}'`))[0];
  return { products, opportunity, messages };
}
