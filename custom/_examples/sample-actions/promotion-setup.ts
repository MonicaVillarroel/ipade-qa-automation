// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none in code (the rule library, template, catalog and product are parameters); the org's custom qualification object is left out.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Actions of a promotion's set-up, on screen, in the standard Promotions & Offers app: the New Promotion wizard as
// far as its product, the promotion's Eligibility tab and its Promotion Products form. Walked by hand as the
// connected admin. See promotion-setup.md.

import type { Run } from "@kit";
import { soqlString, type FoundRecord, type SaveLookup } from "@kit";
import type { Locator } from "playwright";
import { shotOf } from "./marks";

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Open the Promotions & Offers app from the App Launcher, like a person. */
export async function openPromotionsApp(run: Run): Promise<void> {
  const page = run.page;
  await run.click(page.getByRole("button", { name: "App Launcher" }), "App Launcher");
  const box = page.getByPlaceholder("Search apps and items...");
  await box.waitFor({ timeout: 20_000 });
  await run.type(box, "Promotions & Offers", "Search apps and items");
  const item = page.locator("one-app-launcher-menu-item").filter({ hasText: "Promotions & Offers" }).first();
  await item.waitFor({ timeout: 20_000 });
  await run.click(item, "Promotions & Offers");
  await page.getByText("New Promotion", { exact: true }).first().waitFor({ timeout: 60_000 });
  await run.settled();
  await shotOf(run, "The Promotions & Offers app is open", { at: page.getByText("New Promotion", { exact: true }).first(), label: "New Promotion", kind: "expect" });
}

export interface DraftPromotion {
  id: string;
  name: string;
  /** What the data holds right after the wizard's first Next. */
  isActive: boolean;
  /** The questions of the wizard's "Define Promotion Eligibility" step, as the page words them. */
  eligibilityQuestions: string[];
  /** The wizard's steps, as its side list names them. */
  wizardSteps: string[];
}

async function findPromotion(l: SaveLookup, name: string): Promise<FoundRecord[]> {
  if (!l.by) throw new Error("the browser's user is not known, so the promotion cannot be told apart by its creator");
  const rows = await l.soql<{ Id: string }>(`SELECT Id FROM Promotion WHERE Name = '${soqlString(name)}' AND CreatedBy.Username = '${soqlString(l.by)}' AND CreatedDate >= ${l.sinceSoql}`);
  return rows.map((r) => ({ sobject: "Promotion", id: r.Id, fields: { Name: name } }));
}

/**
 * New Promotion: name, a start date, the rule library, Next. The wizard saves the promotion at that Next, as an
 * inactive draft, and stays on "Define Promotion Eligibility". The promotion is never activated here.
 */
export async function createDraftPromotion(run: Run, o: { name: string; startDate: string; ruleLibrary: string }): Promise<DraftPromotion> {
  const page = run.page;
  await run.click(page.getByText("New Promotion", { exact: true }).first(), "New Promotion");
  const nameBox = page.getByRole("textbox", { name: "Name", exact: true });
  await nameBox.waitFor({ timeout: 60_000 });
  await run.type(nameBox, o.name, "Name");
  const date = page.getByRole("group", { name: "Start Datetime" }).getByRole("textbox", { name: "Date" });
  await run.type(date, o.startDate, "Start Date");
  await date.press("Tab");
  await run.click(page.getByRole("combobox", { name: "Rule Library ID" }), "Rule Library");
  const lib = page.getByRole("option").filter({ hasText: o.ruleLibrary }).first();
  await lib.waitFor({ timeout: 20_000 });
  await run.click(lib, o.ruleLibrary);
  const wizardSteps = (await page.getByRole("listitem").filter({ hasText: /Primary Information|Promotion Eligibility|Promotion Template|Distribution Assets|Activate Promotion/ }).allInnerTexts()).map((t) => squash(t).replace(/^(Active|Complete)\s+/, ""));
  const next = page.getByRole("button", { name: "Next", exact: true });
  await shotOf(run, `New Promotion · primary information filled: ${o.name}, start ${o.startDate}, rule library ${o.ruleLibrary}`, { at: nameBox, label: "Name", kind: "act" }, { at: next, label: "Next saves the draft", kind: "expect" });
  const made = await run.saving("New Promotion · Next", { lookFor: `the Promotion named "${o.name}"`, find: (l) => findPromotion(l, o.name) }, async () => {
    await run.click(next, "Next");
    await page.getByRole("heading", { name: "Define Promotion Eligibility" }).waitFor({ timeout: 60_000 });
    const rows = await run.snap<{ Id: string; IsActive: boolean }>(`the promotion made by the wizard (${o.name})`, `SELECT Id, Name, IsActive, StartDate, RuleLibrary.Name, CreatedBy.Username FROM Promotion WHERE Name = '${soqlString(o.name)}'`);
    if (rows.length !== 1) throw new Error(`${rows.length} promotions are named ${o.name} after the wizard's first Next; one was expected`);
    await run.created("Promotion", rows[0]!.Id, { Name: o.name });
    return rows[0]!;
  });
  await run.settled();
  const eligibilityQuestions = (await page.getByRole("article").allInnerTexts()).map((t) => squash(t).replace(/\s*(Help\s*)?No$/, "").replace(/^(.+\?)\s+\1.*$/, "$1")).filter(Boolean);
  await shotOf(run, `New Promotion · step "Define Promotion Eligibility": ${eligibilityQuestions.join(" · ")}`, { at: page.getByRole("heading", { name: "Define Promotion Eligibility" }), label: "the wizard's eligibility step", kind: "expect", place: "below" });
  return { id: made.Id, name: o.name, isActive: made.IsActive, eligibilityQuestions, wizardSteps };
}

const whatCustomersGet = (run: Run): Locator => run.page.getByRole("article").filter({ hasText: "What Customers Get" });

/** From "Define Promotion Eligibility": Next, the one template, Next, and "Product" in Product or Category. */
export async function wizardToProductSearch(run: Run, template: string): Promise<void> {
  const page = run.page;
  const next = page.getByRole("button", { name: "Next", exact: true });
  await run.click(next, "Next");
  await page.getByRole("heading", { name: "Select Promotion Template" }).waitFor({ timeout: 60_000 });
  await run.click(page.getByRole("heading", { name: template }), template);
  await run.click(next, "Next");
  await page.getByRole("heading", { name: "Configure Promotion Template" }).waitFor({ timeout: 60_000 });
  const card = whatCustomersGet(run);
  await run.click(card.getByRole("combobox").first(), "Product or Category");
  await run.click(page.getByRole("option", { name: "Product", exact: true }), "Product");
  await card.getByPlaceholder("Search products...").waitFor({ timeout: 20_000 });
}

/** Type words into the wizard's product search and read what it lists ("Browse" is its own row and is left out). */
export async function wizardSearchProducts(run: Run, words: string): Promise<string[]> {
  const page = run.page;
  const search = whatCustomersGet(run).getByPlaceholder("Search products...");
  await run.type(search, words, "Search products");
  await page.waitForTimeout(3_500);
  const listed = (await page.getByRole("option").allInnerTexts()).map(squash).filter((t) => t !== "Browse");
  await shotOf(run, `New Promotion · product search for "${words}": ${listed.length ? listed.join(" · ") : "nothing listed but Browse"}`, { at: search, label: `searched: ${words}`, kind: "act" }, { at: page.getByRole("option").first(), label: "what the search lists", kind: "expect", place: "below" });
  return listed;
}

/** Choose a listed product by its code and read what the Product Selling Model list then offers. */
export async function wizardChooseProduct(run: Run, code: string, name: string): Promise<{ chosen: string; sellingModels: string[] }> {
  const page = run.page;
  const card = whatCustomersGet(run);
  await run.click(page.getByRole("option").filter({ hasText: code }), name);
  await page.waitForTimeout(3_000);
  const model = card.getByRole("combobox", { name: "Product Selling Model" });
  await run.click(model, "Product Selling Model");
  await page.waitForTimeout(2_000);
  const open = (await model.getAttribute("aria-expanded")) === "true";
  const sellingModels = open ? (await page.getByRole("option").allInnerTexts()).map(squash) : [];
  const chosen = await card.getByPlaceholder("Search products...").inputValue();
  await shotOf(run, `New Promotion · "${chosen}" is chosen; Product Selling Model offers: ${sellingModels.join(", ") || "nothing (the list does not open)"}`, { at: card.getByPlaceholder("Search products..."), label: "the chosen product", kind: "expect" }, { at: model, label: "Product Selling Model", kind: "expect", place: "below" });
  if (open) await page.keyboard.press("Escape");
  return { chosen, sellingModels };
}

/** The search's other way: Browse → a catalog → its products. Returns the product rows listed first; closes the dialog. */
export async function wizardBrowseCatalog(run: Run, catalogCode: string, catalogName: string): Promise<string[]> {
  const page = run.page;
  const browse = page.getByRole("option", { name: "Browse" });
  // "Browse" is the last row of the search's list: it is there after a search, else the box is opened first.
  if (!(await browse.isVisible().catch(() => false))) await run.click(whatCustomersGet(run).getByPlaceholder("Search products..."), "the product search");
  await browse.waitFor({ timeout: 20_000 });
  await run.click(browse, "Browse");
  const catalogs = page.getByRole("dialog", { name: "Select product catalog" });
  await catalogs.waitFor({ timeout: 60_000 });
  await run.click(catalogs.getByRole("row").filter({ hasText: catalogCode }).locator(".slds-radio_faux, .slds-radio--faux").first(), catalogName);
  await run.click(catalogs.getByRole("button", { name: "Next" }), "Next");
  await page.getByText("Select products eligible for the promotion.").waitFor({ timeout: 60_000 });
  await run.settled();
  const dialog = page.locator("section[role='dialog'], [role='dialog']").filter({ hasText: "Select products eligible for the promotion." }).last();
  const rows = (await dialog.locator("tbody tr").allInnerTexts()).map(squash);
  await shotOf(run, `New Promotion · Browse → catalog ${catalogName}: the products of that catalog`, { at: dialog.locator("tbody").first(), label: `products of ${catalogName}`, kind: "expect" });
  // Leave without choosing: the dialog's own close, else Escape.
  const close = page.getByRole("button", { name: /^(close|cancel and close)/i }).last();
  if (await close.isVisible().catch(() => false)) await run.click(close, "Close");
  else await page.keyboard.press("Escape");
  await page.waitForTimeout(1_500);
  if (await page.getByText("Select products eligible for the promotion.").isVisible().catch(() => false)) await page.keyboard.press("Escape");
  return rows;
}

/** Open a promotion's page on its Eligibility tab; returns the titles of the lists it shows, in order. */
export async function openEligibility(run: Run, promotionId: string): Promise<string[]> {
  const page = run.page;
  await run.goto(run.recordPath("Promotion", promotionId));
  await run.settled();
  await run.click(page.getByRole("tab", { name: "Eligibility" }), "Eligibility");
  await page.locator("article h2").first().waitFor({ timeout: 60_000 });
  await run.settled();
  return (await page.locator("article h2").allInnerTexts()).map((t) => squash(t).replace(/\s*\(\d+\+?\)$/, ""));
}


const listCard = (run: Run, title: string): Locator => run.page.locator("article").filter({ hasText: title }).first();
const form = (run: Run): Locator => run.page.getByRole("dialog").last();

/**
 * On the Eligibility tab (already open): Add on Promotion Products, search the Product lookup for each word, read
 * what it offers, Cancel. Nothing is saved.
 */
export async function promotionProductLookup(run: Run, words: string[]): Promise<Record<string, string[]>> {
  const page = run.page;
  await run.click(listCard(run, "Promotion Products").getByRole("button", { name: "Add" }), "Add (Promotion Products)");
  const d = form(run);
  const box = d.getByRole("combobox", { name: "Product" });
  await box.waitFor({ timeout: 60_000 });
  const out: Record<string, string[]> = {};
  for (const w of words) {
    await run.type(box, w, "Product");
    await page.waitForTimeout(4_000);
    out[w] = (await page.getByRole("option").allInnerTexts()).map(squash).filter((t) => !/^Search Show more results|^Add New Product$/.test(t));
    await shotOf(run, `New Promotion Product · the Product lookup for "${w}": ${out[w]!.join(" · ") || "nothing"}`, { at: box, label: `searched: ${w}`, kind: "act" }, { at: page.getByRole("listbox").last(), label: "what the lookup offers", kind: "expect", place: "below" });
  }
  await page.keyboard.press("Escape");
  await run.click(d.getByRole("button", { name: "Cancel", exact: true }), "Cancel");
  await page.waitForTimeout(2_000);
  return out;
}
