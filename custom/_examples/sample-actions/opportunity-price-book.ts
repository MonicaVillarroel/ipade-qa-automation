// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none (the standard Opportunity Products related list).
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Show on screen which price book an opportunity is in. See opportunity-price-book.md.

import type { Run } from "@kit";

/**
 * When neither the quote's nor the opportunity's layout shows a Price Book field, the opportunity's Products list,
 * opened by its address, still names the price book in its title: "Products (Standard Price Book)", or just
 * "Products" when the opportunity has none (its quote may have one all the same: read the quote too). Takes a screenshot with the title boxed and the opportunity's name left readable above it. Returns the name
 * the page shows, "" when it shows none. Nothing is pressed.
 */
export async function showOpportunityPriceBook(run: Run, o: { opportunityId: string; about: string }): Promise<string> {
  const page = run.page;
  await run.goto(`/lightning/r/Opportunity/${o.opportunityId}/related/OpportunityLineItems/view`);
  const title = page.locator("h1:visible").filter({ hasText: /^\s*Products/ }).first();
  await title.waitFor({ timeout: 60_000 });
  await run.settled();
  const shown = /^Products \((.+)\)$/.exec((await title.innerText()).trim())?.[1] ?? "";
  const says = shown ? `names its price book: ${shown}` : "names no price book (the opportunity has none)";
  await run.mark(title, shown ? `price book of this opportunity: ${shown}` : "this opportunity has no price book", "expect", "below");
  await run.shot(`${o.about} · the opportunity's Products list ${says}`);
  await page.waitForTimeout(1_800);
  await run.clearMarks();
  return shown;
}
