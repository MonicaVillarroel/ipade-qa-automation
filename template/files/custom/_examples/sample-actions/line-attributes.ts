// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `section` (your org's attribute category as the line panel shows it); attribute labels are parameters.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// A quote line's attributes on screen, the way a seller sees and changes them: the line's side panel → Attributes →
// an attribute category section shows each attribute as text; the panel's Configure opens the product configurator,
// whose attribute boxes are typed and saved with "Save & Exit". Walked by hand as the connected admin. See
// line-attributes.md.

import type { Run } from "@kit";
import { shotOf } from "./marks";
import { openQuote } from "./quote-lines";

export interface LineAttributeRow {
  QuoteLineItemId: string;
  AttributeName: string | null;
  AttributeValue: string | null;
  AttributeDefinition: { Code: string } | null;
}

/** The attributes the org holds for one line: code → { label, value as stored }. */
export async function lineAttributes(run: Run, lineId: string): Promise<Record<string, { label: string; value: string | null }>> {
  const rows = await run.soql<LineAttributeRow>(`SELECT QuoteLineItemId, AttributeName, AttributeValue, AttributeDefinition.Code FROM QuoteLineItemAttribute WHERE QuoteLineItemId = '${lineId}'`);
  return Object.fromEntries(rows.filter((r) => r.AttributeDefinition?.Code).map((r) => [r.AttributeDefinition!.Code, { label: r.AttributeName ?? r.AttributeDefinition!.Code, value: r.AttributeValue }]));
}

/** Open the side panel of a line (the quote's page must be open). Tries once more when it does not open, as promotions.ts does. */
async function openLinePanel(run: Run, quoteId: string, productName: string): Promise<void> {
  const page = run.page;
  for (const attempt of [1, 2]) {
    await run.click(page.getByRole("tab", { name: "Lines" }).first(), "Lines tab");
    const link = page.getByRole("tabpanel", { name: "Lines" }).getByRole("link", { name: productName, exact: true }).first();
    await link.waitFor({ timeout: 45_000 });
    await run.click(link, `the line ${productName}`);
    // The panel's own tab list: "Details", "Attributes", "Promotions" (the quote's page has a "Promotions" tab too).
    const tab = page.getByRole("tab", { name: "Attributes" });
    for (let i = 0; i < 30 && !(await tab.count()); i++) await page.waitForTimeout(500);
    if (await tab.count()) return;
    if (attempt === 2) throw new Error(`the side panel of line "${productName}" did not open`);
    run.log(`the side panel of "${productName}" did not open; opening the quote again`);
    await openQuote(run, quoteId);
  }
}

/**
 * Read what the line's panel shows under Attributes → the attribute category `section`: label → text, as on screen.
 * A screenshot of the panel goes with it. The quote's page is opened first.
 * PLACEHOLDER: `section` is the name of your org's own attribute category as the panel shows it (a collapsible
 * section of the Attributes tab), e.g. '<Your attribute category>'.
 */
export async function readLineAttributesShown(run: Run, o: { quoteId: string; productName: string; section: string }): Promise<Record<string, string | null>> {
  const page = run.page;
  await openQuote(run, o.quoteId);
  await openLinePanel(run, o.quoteId, o.productName);
  await run.click(page.getByRole("tab", { name: "Attributes" }).last(), "the line's Attributes tab");
  const section = page.getByRole("button", { name: o.section }).last();
  await section.waitFor({ timeout: 30_000 });
  if ((await section.getAttribute("aria-expanded")) !== "true") await run.click(section, o.section);
  await run.settled();
  // Each attribute is a label above its value inside the open section (walked: "<attribute A>" / "1.0", "<attribute B>" / "1.5").
  const panel = page.getByRole("tabpanel", { name: "Attributes" }).last();
  const text = (await panel.innerText()).split("\n").map((t) => t.trim()).filter(Boolean);
  const out: Record<string, string | null> = {};
  for (let i = 0; i < text.length; i++) {
    const label = text[i]!;
    if (label === o.section) continue;
    // A label is followed by its value; a value is a number here, never a label of the same section.
    const next = text[i + 1];
    if (next !== undefined && /^-?[\d.,$ ]+$/.test(next)) {
      out[label] = next;
      i++;
    }
  }
  await shotOf(run, `${o.productName} · the line's Attributes: ${Object.entries(out).map(([k, v]) => `${k} ${v}`).join(", ") || "none shown"}`, { at: panel, label: "what the line's attributes show", kind: "expect" });
  return out;
}

/**
 * Change attribute values of a line in the product configurator: the line's panel → Configure → type each value in
 * the box labelled with the attribute's name → Save & Exit; then wait until the org holds every value (compared as
 * numbers when both are numbers: the org stores "2.0" for "2.00"). `values` is label → value as a person types it.
 * Returns whether the data reached it within a minute, and the attributes as the org holds them.
 */
export async function setLineAttributes(
  run: Run,
  o: { quoteId: string; lineId: string; productName: string; values: Record<string, string> },
): Promise<{ ok: boolean; held: Record<string, { label: string; value: string | null }> }> {
  const page = run.page;
  await openQuote(run, o.quoteId);
  await openLinePanel(run, o.quoteId, o.productName);
  // The panel offers Configure on its Attributes tab only (walked: on Details its header has an Edit pencil instead).
  await run.click(page.getByRole("tab", { name: "Attributes" }).last(), "the line's Attributes tab");
  await run.click(page.getByRole("button", { name: "Configure" }).last(), "Configure");
  const save = page.getByRole("button", { name: "Save & Exit" });
  await save.waitFor({ timeout: 60_000 });
  await run.settled();
  for (const [label, value] of Object.entries(o.values)) {
    const box = page.getByRole("spinbutton", { name: label, exact: true }).first();
    await box.waitFor({ timeout: 30_000 });
    await run.type(box, value, label);
    // Leaving the box is what the configurator takes as the end of the entry (walked: Tab, then the summary follows).
    await page.keyboard.press("Tab");
  }
  await run.settled();
  await shotOf(run, `Configure ${o.productName} · ${Object.entries(o.values).map(([k, v]) => `${k} ${v}`).join(", ")} typed, before Save & Exit`, ...Object.keys(o.values).map((label) => ({ at: page.getByRole("spinbutton", { name: label, exact: true }), label: `${label}: ${o.values[label]}`, kind: "act" as const })));
  await run.click(save, "Save & Exit");
  const same = (a: string | null | undefined, b: string): boolean => a === b || (a != null && a.trim() !== "" && Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Number(a) === Number(b));
  const until = Date.now() + 60_000;
  let held = await lineAttributes(run, o.lineId);
  const done = (): boolean => Object.entries(o.values).every(([label, v]) => Object.values(held).some((h) => h.label === label && same(h.value, v)));
  while (!done() && Date.now() < until) {
    await page.waitForTimeout(2_500);
    held = await lineAttributes(run, o.lineId);
  }
  await run.settled();
  return { ok: done(), held };
}
