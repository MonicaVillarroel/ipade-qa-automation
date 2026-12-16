// EXAMPLE of one action with its note (browse-catalog.md), wired the way a real client wires it. Copy the
// shape: an action is what a user does on ONE page, through the screen, with a box and a caption on every act.
// This one drives a standard Revenue Cloud page (the quote's product browser), so it may work on your org as
// it stands; walk it there with `npm run test:explore` before a test uses it. It reads and creates nothing.
//
// Taken from ../../sample-actions/catalog.ts, which also adds a product and needs two more action files.

import type { Run } from "@kit";

/** Open the quote's record page and its product browser; returns when the browser's heading is there. */
export async function openCatalog(run: Run, quoteId: string): Promise<void> {
  const page = run.page;
  // A record page is opened by its address: it does not depend on the app the user happens to be in.
  await run.goto(run.recordPath("Quote", quoteId));
  await run.click(page.getByRole("button", { name: "Browse Catalogs" }).first(), "Browse Catalogs");
  await page.getByRole("heading", { name: "Browse Products" }).waitFor({ timeout: 60_000 });
  await run.settled();
}

export interface CatalogHit {
  /** The browser lists a product with exactly this name in this catalog. */
  listed: boolean;
  /** How many products the search returned in all. */
  results: number;
  /** The page shows an error message (an alert or an error toast) after the search. */
  error: boolean;
}

/**
 * In the open product browser: pick the catalog, search the product's name, and say whether a product of
 * exactly that name is listed. Nothing is added. The list shows names and prices and no product code: the
 * caller must pass a name that is unique among the catalog's products (the test chooses it by a query).
 * `expectListed` only colours the box in the video; the judging is the caller's.
 * `term` is what is typed when it is not the name itself: an empty search, a part of a name, a very long text,
 * a wildcard character. The row looked for is still the one named exactly `name`.
 */
export async function searchCatalog(run: Run, o: { catalog: string; name: string; term?: string; expectListed?: boolean }): Promise<CatalogHit> {
  const term = o.term ?? o.name;
  const shown = term.length > 40 ? `${term.slice(0, 20)}… (${term.length} characters)` : term;
  const page = run.page;
  await run.click(page.getByRole("combobox", { name: "Catalog" }), "Catalog");
  await run.click(page.getByRole("option", { name: o.catalog, exact: true }).first(), `catalog ${o.catalog}`);
  const search = page.getByRole("searchbox", { name: "Search for products" });
  await run.type(search, term, "Search for products");
  await run.mark(search, "press: Enter", "act");
  await search.press("Enter");
  await run.settled();
  await run.clearMarks();
  const row = page.getByRole("listitem").filter({ has: page.getByRole("checkbox", { name: o.name, exact: true }) });
  const listed = (await row.count()) > 0;
  const results = await page.getByRole("listitem").filter({ has: page.getByRole("checkbox") }).count();
  const asExpected = o.expectListed === undefined || o.expectListed === listed;
  if (listed) await run.mark(row.first(), "listed", asExpected ? "pass" : "fail");
  else await run.mark(search, `searched "${shown}": "${o.name}" is not listed`, asExpected ? "pass" : "fail", "below");
  const error = (await page.getByRole("alert").filter({ hasText: /error|went wrong|problem/i }).count()) > 0;
  // The caption says only what the page shows.
  await run.shot(`Browse Catalogs · ${o.catalog} · searched "${shown}" → "${o.name}" ${listed ? "LISTED" : "not listed"} · ${results} result(s)${error ? " · an error message" : ""}`);
  await run.clearMarks();
  return { listed, results, error };
}

/** Close the product browser without adding anything. */
export async function closeCatalog(run: Run): Promise<void> {
  await run.click(run.page.getByRole("button", { name: "Cancel and close" }), "Cancel and close (the catalog)").catch(() => {});
}
