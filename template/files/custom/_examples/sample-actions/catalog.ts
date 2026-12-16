// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `refusal` of `tryAddFromCatalog` (your org's refusal words; the default matches the standard toast); catalog and product names are parameters.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Actions in the product browser of a quote ("Browse Catalogs"): open it, look a product up by name without
// adding it, try to add one and read what the page answers. See catalog.md.

import type { Run } from "@kit";
import { shotOf } from "./marks";
import { openQuote, quoteState, screenMessages, waitForQuote } from "./quote-lines";

/** Open the quote and its product browser; returns when the browser's heading is there. */
export async function openCatalog(run: Run, quoteId: string): Promise<void> {
  const page = run.page;
  await openQuote(run, quoteId);
  await run.click(page.getByRole("button", { name: "Browse Catalogs" }).first(), "Browse Catalogs");
  await page.getByRole("heading", { name: "Browse Products" }).waitFor({ timeout: 60_000 });
  await run.settled();
}

export interface CatalogHit {
  /** The browser lists a product with exactly this name in this catalog. */
  listed: boolean;
  /** How many products the search returned in all. */
  results: number;
}

/**
 * In the open product browser: pick the catalog, search the product's name, and say whether a product of
 * exactly that name is listed. Nothing is added. The list shows names and prices, no product code: the caller
 * must pass a name that is unique among the catalog's products. `expectListed` only colours the box in the video.
 */
export async function searchCatalog(run: Run, o: { catalog: string; name: string; label?: string; expectListed?: boolean }): Promise<CatalogHit> {
  const page = run.page;
  await run.click(page.getByRole("combobox", { name: "Catalog" }), "Catalog");
  await run.click(page.getByRole("option", { name: o.catalog, exact: true }).first(), `catalog ${o.catalog}`);
  const search = page.getByRole("searchbox", { name: "Search for products" });
  await run.type(search, o.name, "Search for products");
  await run.mark(search, "press: Enter", "act");
  await search.press("Enter");
  await run.settled();
  await run.clearMarks();
  await page.waitForTimeout(2_500);
  const row = page.getByRole("listitem").filter({ has: page.getByRole("checkbox", { name: o.name, exact: true }) });
  const listed = (await row.count()) > 0;
  const results = await page.getByRole("listitem").filter({ has: page.getByRole("checkbox") }).count();
  const asExpected = o.expectListed === undefined || o.expectListed === listed;
  if (listed) await run.mark(row.first(), `${o.label ? `${o.label}: ` : ""}listed`, asExpected ? "pass" : "fail");
  else await run.mark(search, `${o.label ? `${o.label}: ` : ""}searched "${o.name}": not listed`, asExpected ? "pass" : "fail", "below");
  await run.shot(`Browse Catalogs · ${o.catalog} · "${o.name}"${o.label ? ` (${o.label})` : ""} → ${listed ? "LISTED" : "not listed"} · ${results} result(s)`);
  await page.waitForTimeout(1_200);
  await run.clearMarks();
  return { listed, results };
}

export interface AddTry {
  /** A new line for the product is on the quote. */
  added: boolean;
  /** What the page said (toasts and alerts), longest first. */
  messages: string[];
}

/**
 * In the open product browser: search the product and press its Add; report whether a line appeared and what the
 * page said. A line that appears goes into the ledger. For a product the org is expected to refuse.
 */
export async function tryAddFromCatalog(run: Run, o: { quoteId: string; catalog: string; name: string; label?: string; refusal?: RegExp }): Promise<AddTry> {
  const page = run.page;
  const before = await quoteState(run, o.quoteId);
  const hit = await searchCatalog(run, o);
  if (!hit.listed) return { added: false, messages: ["the product is not listed"] };
  const row = page.getByRole("listitem").filter({ has: page.getByRole("checkbox", { name: o.name, exact: true }) }).first();
  await run.click(row.locator('button[name="Add"]'), `Add ${o.name}`);
  // A refusal comes as a toast within a few seconds; a line that is saved shows in the data.
  const { state } = await waitForQuote(run, o.quoteId, (s) => s.lines.length > before.lines.length, 12_000);
  const messages = (await screenMessages(run)).sort((a, b) => b.length - a.length);
  const line = state.lines.find((l) => !before.lines.some((b) => b.Id === l.Id));
  if (line) await run.created("QuoteLineItem", line.Id, { Name: o.name });
  // PLACEHOLDER: the default matches the standard "…was not updated" toast; pass `refusal` to match your org's own words.
  const refusal = messages.find((m) => (o.refusal ?? /not updated|cannot/i).test(m));
  await shotOf(
    run,
    `Add "${o.name}"${o.label ? ` (${o.label})` : ""} → ${line ? "a line was added" : refusal ? `refused: ${refusal.replace(/^Error notification\.+/, "").slice(0, 110)}` : "no line, no message"}`,
    { at: row.locator('button[name="Add"]'), label: `pressed: Add ${o.name}`, kind: "act" },
    { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's answer", kind: "pass", place: "below" },
  );
  return { added: !!line, messages };
}

/** Close the product browser. */
export async function closeCatalog(run: Run): Promise<void> {
  await run.click(run.page.getByRole("button", { name: "Cancel and close" }), "Cancel and close (the catalog)").catch(() => {});
}
