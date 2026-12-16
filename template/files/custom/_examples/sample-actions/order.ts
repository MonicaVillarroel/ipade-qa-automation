// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none in code; "Create Single Order" and the price banner are the platform's own labels.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// An order from an approved quote, on screen, left in Draft; the quote page's "prices aren't up to date" banner and
// its Refresh. Walked by hand as the connected admin. See order.md. Activation is in order-activate.ts: read what it
// starts in your org first (flows, orchestration plan, callouts to other systems).

import type { Run } from "@kit";
import { shotOf } from "./marks";
import { openQuote, screenMessages } from "./quote-lines";

export interface OrderRow {
  Id: string;
  OrderNumber: string;
  Status: string;
  TotalAmount: number | null;
  AccountId: string | null;
  ContractId: string | null;
  Pricebook2: { Name: string } | null;
}

const ordersOf = (run: Run, quoteId: string) =>
  run.soql<OrderRow>(`SELECT Id, OrderNumber, Status, TotalAmount, AccountId, ContractId, Pricebook2.Name FROM Order WHERE QuoteId = '${quoteId}' ORDER BY CreatedDate`);

export interface OrderAttempt {
  /** The order the press made, when it made one. */
  order: OrderRow | undefined;
  /** What the page said right after Finish and at the end of the wait, longest first. */
  messages: string[];
}

/**
 * Create Order → the "Create Single Order" tile → Finish. Waits up to `waitMs` for an order of this quote to exist,
 * ledgers it (also when the action fails after the press). No order within the wait is returned, not thrown: it is
 * the org's answer to the press.
 */
export async function createSingleOrder(run: Run, o: { quoteId: string; waitMs?: number; about?: string }): Promise<OrderAttempt> {
  const page = run.page;
  const before = new Set((await ordersOf(run, o.quoteId)).map((r) => r.Id));
  await openQuote(run, o.quoteId);
  await run.click(page.locator("records-highlights2").getByRole("button", { name: "Create Order" }).first(), "Create Order");
  const dialog = page.getByRole("dialog").last();
  const finish = dialog.getByRole("button", { name: "Finish" });
  await finish.waitFor({ timeout: 30_000 });
  // The options are tiles, not radios: the tile's title is what a person presses.
  await run.click(dialog.getByText("Create Single Order", { exact: true }).first(), "Create Single Order");
  await page.waitForTimeout(800);
  let made: OrderRow[] = [];
  const messages: string[] = [];
  try {
    await run.click(finish, "Finish");
    await page.waitForTimeout(2_000);
    messages.push(...(await screenMessages(run)));
    await shotOf(
      run,
      `${o.about ? `${o.about} · ` : ""}Create Order → Create Single Order → Finish: what the page shows 2 s later`,
      { at: finish, label: "pressed: Finish", kind: "act" },
      { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's answer", kind: "pass", place: "below" },
    );
    const until = Date.now() + (o.waitMs ?? 45_000);
    while (Date.now() < until) {
      made = (await ordersOf(run, o.quoteId)).filter((r) => !before.has(r.Id));
      if (made.length) break;
      await page.waitForTimeout(2_500);
    }
  } finally {
    made = (await ordersOf(run, o.quoteId)).filter((r) => !before.has(r.Id));
    for (const r of made) await run.created("Order", r.Id, { Name: r.OrderNumber });
  }
  messages.push(...(await screenMessages(run)));
  await run.settled();
  await shotOf(
    run,
    `${o.about ? `${o.about} · ` : ""}after Create Order: ${made.length ? `order ${made[0]!.OrderNumber}, ${made[0]!.Status}` : "no order made"}`,
    { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's message", kind: "pass" },
    { at: page.locator("records-highlights2"), label: "the page after Create Order", kind: "expect", place: "below" },
  );
  return { order: made[0], messages: [...new Set(messages)].sort((a, b) => b.length - a.length) };
}

/**
 * The quote page's yellow banner "The prices aren't up to date or the validation isn't complete." → its Refresh.
 * Returns whether the banner was there, and what the page said after the Refresh.
 */
export async function refreshPrices(run: Run, quoteId: string): Promise<{ banner: boolean; messages: string[] }> {
  const page = run.page;
  await openQuote(run, quoteId);
  const banner = page.getByText("The prices aren’t up to date or the validation isn’t complete.", { exact: false }).first();
  const shown = await banner.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  if (!shown) return { banner: false, messages: [] };
  await shotOf(run, "the quote page: The prices aren’t up to date or the validation isn’t complete. Refresh", { at: banner, label: "the page says the prices are not up to date", kind: "expect" });
  await run.click(page.getByRole("button", { name: "Refresh" }).or(page.getByRole("link", { name: "Refresh" })).first(), "Refresh");
  await page.waitForTimeout(4_000);
  await run.settled();
  const messages = await screenMessages(run);
  await shotOf(
    run,
    `after Refresh: ${messages.find((m) => /refreshed/i.test(m))?.replace(/Success notification\.?/, "").slice(0, 120) ?? "no message"}`,
    { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's message", kind: "pass" },
    { at: page.locator("records-highlights2"), label: "the quote after Refresh", kind: "expect", place: "below" },
  );
  return { banner: true, messages };
}

/** Open the order's record page (no act on it). */
export async function openOrder(run: Run, orderId: string): Promise<void> {
  await run.goto(run.recordPath("Order", orderId));
  await run.page.getByText("Order Products", { exact: false }).first().waitFor({ timeout: 45_000 }).catch(() => {});
  await run.settled();
}
