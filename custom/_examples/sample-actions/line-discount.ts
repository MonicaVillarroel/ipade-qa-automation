// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none in code; the two discount types are the ones the other org's Lines grid offered.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// A manual discount on one quote line, on screen, the way a seller gives it: in the Lines grid, the line's
// Adjustment Type cell → "Discount (Amount)" or "Discount (Percentage)" → the value → Enter → Save. Walked by hand
// as the connected admin. See line-discount.md.

import type { Run } from "@kit";
import { shotOf } from "./marks";
import { openQuote, waitForQuote, type QuoteLine } from "./quote-lines";

export type DiscountType = "Discount (Amount)" | "Discount (Percentage)";

/**
 * Give a line a manual discount and wait until the org holds the expected net unit price, priced. `expectNet` is the
 * caller's own arithmetic (list price less the discount), so the end sign is the data, never the page's toast.
 * Returns whether the data reached it within a minute, and the line as the org holds it.
 */
export async function setLineDiscount(
  run: Run,
  o: { quoteId: string; productName: string; type: DiscountType; value: number; expectNet: number },
): Promise<{ ok: boolean; line: QuoteLine | undefined }> {
  const page = run.page;
  await openQuote(run, o.quoteId);
  await run.click(page.getByRole("tab", { name: "Lines" }).first(), "Lines tab");
  const panel = page.getByRole("tabpanel", { name: "Lines" });
  const link = panel.getByRole("link", { name: o.productName, exact: true }).first();
  await link.waitFor({ timeout: 45_000 });
  // The grid's cells cannot be clicked as locators (they time out under the grid's own layer); the line's name and
  // the column's header have a place on screen, and the cell is where they cross.
  const at = await link.boundingBox();
  const header = await panel.getByText("Adjustment Type", { exact: true }).first().boundingBox().catch(() => null);
  if (!at || !header) throw new Error(`the Adjustment Type cell of "${o.productName}" is not on screen`);
  await run.mark(link, `discount ${o.value} (${o.type})`, "act");
  await run.shot(`${o.productName} · Lines grid · double-click its Adjustment Type cell to give a discount`);
  await run.clearMarks();
  await page.mouse.dblclick(header.x + header.width / 2, at.y + at.height / 2);
  const type = page.getByRole("combobox").filter({ hasText: "Select an Option" }).first();
  await type.waitFor({ timeout: 15_000 });
  await run.click(type, "Adjustment Type: Select an Option");
  await run.click(page.getByRole("option", { name: o.type, exact: true }).first(), o.type);
  // The value box opens in the same cell, left of the type list: the only text input on the line's row there.
  let value = null;
  for (const input of await page.locator("input[type=text]:visible").all()) {
    const b = await input.boundingBox();
    if (b && Math.abs(b.y + b.height / 2 - (at.y + at.height / 2)) < 20 && b.x > header.x - 60 && b.x < header.x + header.width) value = input;
  }
  if (!value) throw new Error(`the discount value box of "${o.productName}" did not open`);
  await run.type(value, String(o.value), `discount value ${o.value}`);
  // Kept raw: Enter is pressed in the open cell editor, which has no button; boxed while it is pressed.
  await run.mark(value, "press: Enter", "act");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1_500);
  await run.clearMarks();
  await run.click(page.getByRole("button", { name: "Save", exact: true }).last(), "Save");
  const { ok, state } = await waitForQuote(
    run,
    o.quoteId,
    (s) => s.lines.some((l) => l.Product2.Name === o.productName && l.NetUnitPrice === o.expectNet) && s.quote.CalculationStatus === "CompletedWithPricing",
    60_000,
  );
  await run.settled();
  const line = state.lines.find((l) => l.Product2.Name === o.productName);
  await shotOf(
    run,
    `${o.productName} · discount ${o.value} saved · net unit price ${line?.NetUnitPrice ?? "?"}${ok ? "" : " — NOT the expected " + o.expectNet}`,
    { at: link, label: `discount ${o.value} saved · net ${line?.NetUnitPrice ?? "?"}`, kind: ok ? "pass" : "fail" },
  );
  return { ok, line };
}
