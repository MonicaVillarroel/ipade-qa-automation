// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `refusal` of `addProduct` (the words of your org's own refusal toast, if it has a validation rule on
// QuoteLineItem); the default matches only the standard "…was not updated" toast.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Actions on a quote's lines, done on screen the way a seller does them: open the quote, add a product
// through Browse Catalogs, change a quantity in the Lines grid. See quote-lines.md.

import type { Run } from "@kit";
// The lookup after a failed save (kit/run.ts, `run.saving`).
import { soqlString, type FoundRecord, type SaveLookup } from "@kit";
import { shotOf } from "./marks";

export interface QuoteHeader {
  Id: string;
  QuoteNumber: string;
  Name: string;
  Status: string;
  CalculationStatus: string | null;
  LastPricedDate: string | null;
  GrandTotal: number | null;
  CurrencyIsoCode: string;
}
export interface QuoteLine {
  Id: string;
  Quantity: number;
  ListPrice: number | null;
  UnitPrice: number | null;
  NetUnitPrice: number | null;
  TotalPrice: number | null;
  Product2: { Name: string; ProductCode: string };
}
export interface LineAdjustment {
  Id: string;
  QuoteLineItemId: string;
  AdjustmentSource: string | null;
  AdjustmentType: string | null;
  AdjustmentValue: number | null;
  PriceAdjustmentCause: { Name: string } | null;
}
export interface QuoteState {
  quote: QuoteHeader;
  lines: QuoteLine[];
  adjustments: LineAdjustment[];
}

// CurrencyIsoCode exists only in a multi-currency org; drop it from QUOTE if yours is not.
const QUOTE = "Id, QuoteNumber, Name, Status, CalculationStatus, LastPricedDate, GrandTotal, CurrencyIsoCode";
const LINE = "Id, Quantity, ListPrice, UnitPrice, NetUnitPrice, TotalPrice, Product2.Name, Product2.ProductCode";
const ADJ = "Id, QuoteLineItemId, AdjustmentSource, AdjustmentType, AdjustmentValue, PriceAdjustmentCause.Name";

/** What the org holds for the quote now. With `keepAs` the three queries are kept as evidence under that name. */
export async function quoteState(run: Run, quoteId: string, keepAs?: string): Promise<QuoteState> {
  const read = <T>(what: string, q: string) => (keepAs ? run.snap<T>(`${keepAs} — ${what}`, q) : run.soql<T>(q));
  const quote = (await read<QuoteHeader>("quote", `SELECT ${QUOTE} FROM Quote WHERE Id = '${quoteId}'`))[0];
  if (!quote) throw new Error(`quote ${quoteId} cannot be read`);
  const lines = await read<QuoteLine>("lines", `SELECT ${LINE} FROM QuoteLineItem WHERE QuoteId = '${quoteId}' ORDER BY CreatedDate`);
  const adjustments = await read<LineAdjustment>("price adjustments", `SELECT ${ADJ} FROM QuoteLinePriceAdjustment WHERE QuoteLineItem.QuoteId = '${quoteId}'`);
  return { quote, lines, adjustments };
}

/** Poll the org until `done(state)` holds. The data is the end sign of a save; the screen is not. */
export async function waitForQuote(run: Run, quoteId: string, done: (s: QuoteState) => boolean, timeoutMs = 90_000): Promise<{ ok: boolean; state: QuoteState }> {
  const until = Date.now() + timeoutMs;
  let state = await quoteState(run, quoteId);
  while (!done(state) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2_500));
    state = await quoteState(run, quoteId);
  }
  return { ok: done(state), state };
}

/** Messages the page is showing: toasts and alerts, de-duplicated. */
export async function screenMessages(run: Run): Promise<string[]> {
  const texts = await run.page.locator('[role="status"], [role="alert"], .toastMessage, .slds-notify').allTextContents().catch(() => []);
  return [...new Set(texts.map((t) => t.trim().replace(/\s+/g, " ")).filter((t) => t && !/^Loading|^\d* ?items?$/.test(t)).map((t) => t.slice(0, 300)))];
}

/** Open the quote's record page in the org's app and wait until its Lines tab is there. */
export async function openQuote(run: Run, quoteId: string): Promise<void> {
  const lines = () => run.page.getByRole("tab", { name: "Lines" }).first();
  await run.goto(run.recordPath("Quote", quoteId));
  // The record page that never finished loading gets one more load, as a person would give it.
  if (!(await lines().waitFor({ timeout: 45_000 }).then(() => true, () => false))) {
    run.log("the quote page did not show its Lines tab within 45 s — loading it once more");
    await run.goto(run.recordPath("Quote", quoteId));
    await lines().waitFor({ timeout: 90_000 });
  }
  await run.settled();
}

export interface AddedProduct {
  /** False when the catalog did not list the product for this quote, or the org refused the line. */
  added: boolean;
  why?: string;
  line?: QuoteLine;
  messages: string[];
  catalog: string;
  productName: string;
}

/**
 * Add a product to the quote through Browse Catalogs, as the user the browser is signed in as.
 * The catalog and the product's name are read from the org by product code; nothing is typed from memory.
 */
export async function addProduct(run: Run, o: { quoteId: string; productCode: string; quantity?: number; refusal?: RegExp }): Promise<AddedProduct> {
  const page = run.page;
  const where = (
    await run.soql<{ Product: { Name: string }; ProductCategory: { Catalog: { Name: string } } }>(
      `SELECT Product.Name, ProductCategory.Catalog.Name FROM ProductCategoryProduct WHERE Product.ProductCode = '${o.productCode}' AND Product.IsActive = true LIMIT 1`,
    )
  )[0];
  if (!where) return { added: false, why: `product ${o.productCode} is in no catalog category, so Browse Catalogs cannot offer it`, messages: [], catalog: "", productName: "" };
  const productName = where.Product.Name;
  const catalog = where.ProductCategory.Catalog.Name;
  const before = await quoteState(run, o.quoteId);

  await openQuote(run, o.quoteId);
  await run.click(page.getByRole("button", { name: "Browse Catalogs" }).first(), "Browse Catalogs");
  await page.getByRole("heading", { name: "Browse Products" }).waitFor({ timeout: 60_000 });
  await run.settled();
  await run.click(page.getByRole("combobox", { name: "Catalog" }), "Catalog");
  await run.click(page.getByRole("option", { name: catalog, exact: true }).first(), `catalog ${catalog}`);
  const search = page.getByRole("searchbox", { name: "Search for products" });
  await run.type(search, productName, "Search for products");
  await run.mark(search, "press: Enter", "act");
  await search.press("Enter");
  await run.settled();
  await run.clearMarks();
  const row = page.getByRole("listitem").filter({ has: page.getByRole("checkbox", { name: productName, exact: true }) }).first();
  const listed = await row.waitFor({ timeout: 30_000 }).then(() => true, () => false);
  if (!listed) {
    await shotOf(run, `Browse Catalogs: catalog ${catalog}, search "${productName}" — the product is not listed for this quote`, { at: search, label: `searched "${productName}": not listed`, kind: "expect", place: "below" });
    // Kept raw: a close on the way out that may find nothing to press; boxed only when it is on screen.
    const close = page.getByRole("button", { name: "Cancel and close" });
    if (await close.isVisible().catch(() => false)) {
      await run.mark(close, "press: Cancel and close", "act");
      await page.waitForTimeout(1_200);
      await run.clearMarks();
    }
    await close.click().catch(() => {});
    return { added: false, why: `catalog ${catalog} does not list "${productName}" for this quote`, messages: await screenMessages(run), catalog, productName };
  }
  for (let i = 1; i < (o.quantity ?? 1); i++) {
    await run.click(row.getByRole("button", { name: "Increase Quantity" }), `Increase Quantity → ${i + 1}`);
  }
  await shotOf(run, `Browse Catalogs: ${productName} × ${o.quantity ?? 1} in catalog ${catalog}, before Add`, { at: row, label: `${productName} × ${o.quantity ?? 1}`, kind: "act" });

  // From the press of Add on, the line may exist. If anything below fails before it is ledgered (a query, the wait,
  // a screenshot, a stop), the kit looks up the line of this product on this quote that was not there before, made by
  // the browser's user since the press, and ledgers it (`findNewLine`). When it finds nothing, the org's refusal toast
  // still on the page is the evidence that nothing was saved (`addRefused`); without it the run's cleanup line reads
  // INCOMPLETE.
  return run.saving(
    `Browse Catalogs · Add ${productName}`,
    { lookFor: `a QuoteLineItem of product ${o.productCode} on quote ${o.quoteId}`, find: (l) => findNewLine(l, o.quoteId, o.productCode, productName, before.lines.map((b) => b.Id)), rejected: () => addRefused(run, o.refusal ?? STANDARD_REFUSAL) },
    async () => {
      await run.click(row.locator('button[name="Add"]'), `Add ${productName}`);

      const { ok, state } = await waitForQuote(
        run,
        o.quoteId,
        (s) => s.lines.some((l) => l.Product2.ProductCode === o.productCode && !before.lines.some((b) => b.Id === l.Id)) && s.quote.CalculationStatus === "CompletedWithPricing",
      );
      const messages = await screenMessages(run);
      await shotOf(
        run,
        `Browse Catalogs: Add ${productName} → ${ok ? "the line is saved and priced" : "the line was NOT saved"}`,
        { at: row.locator('button[name="Add"]'), label: `pressed: Add ${productName}`, kind: "act" },
        { at: page.locator('.toastMessage, [role="status"]').first(), label: ok ? "the line is saved and priced" : "the line was NOT saved", kind: ok ? "pass" : "fail", place: "below" },
      );
      await run.click(page.getByRole("button", { name: "Cancel and close" }), "Cancel and close (the catalog)").catch(() => {});
      const line = state.lines.find((l) => l.Product2.ProductCode === o.productCode && !before.lines.some((b) => b.Id === l.Id));
      // Back on the quote: point at the new line, so the video ends the act on its result.
      if (line)
        await run
          .show(page.getByRole("tabpanel", { name: "Lines" }).getByRole("link", { name: productName, exact: true }).first(), `${productName} × ${line.Quantity} is on the quote · list price ${line.ListPrice}`, "pass")
          .catch(() => {});
      if (line) await run.created("QuoteLineItem", line.Id, lineName(productName, line.Quantity));
      return { added: ok && !!line, ...(ok ? {} : { why: messages.join(" | ") || "no line appeared within 90 s" }), ...(line ? { line } : {}), messages, catalog, productName };
    },
  );
}

/** The ledger's name of a quote line: the same on the normal path and after a failed save. */
const lineName = (productName: string, quantity: number): Record<string, string> => ({ Name: `${productName} × ${quantity}` });

/**
 * After a failed Add whose lookup found nothing: the org's refusal still on the page, read the way `tryAddFromCatalog`
 * reads it (catalog.ts). Nothing is pressed. Null when the page shows no such message, or cannot be read (after a stop).
 * PLACEHOLDER: `words` defaults to the standard "…was not updated" toast; a caller whose org refuses with its own
 * validation message passes a pattern that also matches it, e.g. /not updated|<your rule's words>/i.
 */
const STANDARD_REFUSAL = /not updated/i;
async function addRefused(run: Run, words: RegExp): Promise<string | null> {
  const refusal = (await screenMessages(run)).find((m) => words.test(m));
  return refusal ? `the page shows the org's refusal: "${refusal.replace(/^Error notification\.*\s*/, "").slice(0, 160)}"` : null;
}

/** After a failed Add: the line of this product on this quote that was not there before, made by the browser's user since the press. */
async function findNewLine(l: SaveLookup, quoteId: string, productCode: string, productName: string, before: string[]): Promise<FoundRecord[]> {
  if (!l.by) throw new Error("the browser's user is not known, so the line cannot be told apart by its creator");
  const rows = await l.soql<{ Id: string; Quantity: number }>(
    `SELECT Id, Quantity FROM QuoteLineItem WHERE QuoteId = '${quoteId}' AND Product2.ProductCode = '${soqlString(productCode)}' AND CreatedBy.Username = '${soqlString(l.by)}' AND CreatedDate >= ${l.sinceSoql}`,
  );
  return rows.filter((r) => !before.includes(r.Id)).map((r) => ({ sobject: "QuoteLineItem", id: r.Id, fields: lineName(productName, r.Quantity) }));
}

/**
 * Change a line's quantity in the Lines grid: double-click the Quantity cell, type, Enter, Save. The quote's
 * page must be open. Waits until the org holds the new quantity and pricing is complete. Returns the line.
 */
export async function setQuantity(run: Run, o: { quoteId: string; productName: string; quantity: number }): Promise<{ ok: boolean; line: QuoteLine | undefined }> {
  const page = run.page;
  const before = await quoteState(run, o.quoteId);
  const was = before.lines.find((l) => l.Product2.Name === o.productName);
  if (!was) throw new Error(`the quote has no line for "${o.productName}"`);
  await run.click(page.getByRole("tab", { name: "Lines" }).first(), "Lines tab");
  const panel = page.getByRole("tabpanel", { name: "Lines" });
  // The grid's rows and cells cannot be clicked as locators (they time out), but their texts have a place on the
  // screen: the quantity to press is the one on the product link's own line.
  const link = panel.getByRole("link", { name: o.productName, exact: true }).first();
  await link.waitFor({ timeout: 45_000 });
  const at = await link.boundingBox();
  if (!at) throw new Error(`the line "${o.productName}" is not on screen`);
  let box: { x: number; y: number; width: number; height: number } | null = null;
  for (const cell of await panel.getByText(Number(was.Quantity).toFixed(2), { exact: true }).all()) {
    const b = await cell.boundingBox().catch(() => null);
    // Same line, and the first such number to the right of the name: Quantity comes before Start/End Quantity.
    if (b && Math.abs(b.y + b.height / 2 - (at.y + at.height / 2)) < 12 && b.x > at.x && (!box || b.x < box.x)) box = b;
  }
  if (!box) throw new Error(`the Quantity cell of "${o.productName}" is not on screen`);
  // The cell cannot be boxed as a locator; the line's name can, and the caption says what is typed.
  await run.mark(link, `quantity ${was.Quantity} → ${o.quantity}`, "act");
  await run.shot(`${o.productName} · Lines grid · change the quantity from ${was.Quantity} to ${o.quantity}: double-click the Quantity cell, type ${o.quantity}, Enter`);
  await run.clearMarks();
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(1_200);
  // Kept raw: the cell editor takes keys, not a locator fill; the line is boxed while they are typed.
  await run.mark(link, `type: ${o.quantity}, Enter`, "act");
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(String(o.quantity));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1_500);
  await run.clearMarks();
  await run.click(page.getByRole("button", { name: "Save", exact: true }).last(), "Save");
  const { ok, state } = await waitForQuote(run, o.quoteId, (s) => s.lines.find((l) => l.Id === was.Id)?.Quantity === o.quantity && s.quote.CalculationStatus === "CompletedWithPricing", 60_000);
  await run.settled();
  await shotOf(run, `${o.productName} · quantity ${was.Quantity} → ${o.quantity}${ok ? "" : " — the data did NOT change"}`, { at: link, label: ok ? `quantity ${o.quantity} saved` : "the data did NOT change", kind: ok ? "pass" : "fail" });
  return { ok, line: state.lines.find((l) => l.Id === was.Id) };
}
