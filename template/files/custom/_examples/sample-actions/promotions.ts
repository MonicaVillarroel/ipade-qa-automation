// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none in code; promotion and product names are parameters, the panel's labels are the platform's.
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Actions on a quote line's promotions, on screen: open the line's Promotions panel, switch a promotion
// on or off, Save. See promotions.md for the page's quirks.

import type { Run } from "@kit";
import { shotOf } from "./marks";
import { openQuote, quoteState, screenMessages, waitForQuote, type QuoteLine, type QuoteState } from "./quote-lines";

/** Promotion names applied on a line, read from the org. */
export const promotionsOn = (s: QuoteState, lineId: string): string[] =>
  s.adjustments
    .filter((a) => a.QuoteLineItemId === lineId && a.AdjustmentSource === "Promotion")
    .map((a) => a.PriceAdjustmentCause?.Name ?? "?")
    .sort();

/** The page's own error dialog ("Sorry to interrupt") came up instead of the panel. */
export class PanelError extends Error {}

/**
 * Open the side panel of a quote line and its Promotions tab. Returns the eligible promotions the panel
 * lists and whether each toggle is on. The quote page must be open (`openQuote`). Throws `PanelError` with
 * the dialog's text when Lightning shows its error dialog instead of the panel.
 */
export async function openLinePromotions(run: Run, productName: string): Promise<Record<string, boolean>> {
  const page = run.page;
  await run.click(page.getByRole("tab", { name: "Lines" }).first(), "Lines tab");
  const link = page.getByRole("tabpanel", { name: "Lines" }).getByRole("link", { name: productName, exact: true }).first();
  await link.waitFor({ timeout: 45_000 });
  await run.click(link, `the line ${productName}`);
  // The page has two tabs called "Promotions": the quote's own (a table) and the side panel's. The panel's is the last.
  const tabs = page.getByRole("tab", { name: "Promotions" });
  for (let i = 0; i < 30 && (await tabs.count()) < 2; i++) await page.waitForTimeout(500);
  if ((await tabs.count()) < 2) throw new Error(`the side panel of line "${productName}" did not open`);
  await run.click(tabs.last(), "the line's Promotions tab");
  const ready = page.getByRole("button", { name: /Eligible Promotions \(\d+\)/ });
  const broke = page.getByRole("heading", { name: "Sorry to interrupt" });
  await Promise.race([ready.waitFor({ timeout: 45_000 }), broke.waitFor({ timeout: 45_000 })]).catch(() => {});
  if (await broke.count()) {
    const text = ((await broke.locator("xpath=ancestor::*[@role='dialog' or contains(@class,'modal')][1]").first().innerText().catch(() => "")) || "Sorry to interrupt")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
    await shotOf(run, `${productName} · Promotions panel · the page shows its error dialog instead of the panel`, {
      at: broke.locator("xpath=ancestor::*[@role='dialog' or contains(@class,'modal')][1]"),
      label: "the page's error dialog",
      kind: "fail",
    });
    // Kept raw: closing the error dialog on the way to a retry, which may find nothing to press; boxed when it is on screen.
    const ok = page.getByRole("button", { name: "OK", exact: true });
    if (await ok.isVisible().catch(() => false)) {
      await run.mark(ok, "press: OK", "act");
      await page.waitForTimeout(1_200);
      await run.clearMarks();
    }
    await ok.click().catch(() => {});
    throw new PanelError(text);
  }
  await ready.waitFor({ timeout: 5_000 });
  await run.settled();
  const names = (await page.locator('[role="region"] h3').allTextContents()).map((t) => t.trim()).filter(Boolean);
  const out: Record<string, boolean> = {};
  for (const n of names) {
    const region = page.getByRole("region", { name: n, exact: true });
    if (await region.count()) out[n] = await region.getByRole("checkbox").isChecked();
  }
  return out;
}

/**
 * Open the quote and the line's Promotions panel; when the panel does not come up (seen rarely: the
 * side panel stayed shut after the click), open the page again and try once more, as a
 * person would. A `PanelError` (the page's own error dialog) is retried once too and then thrown.
 */
export async function openQuoteLinePromotions(run: Run, quoteId: string, productName: string): Promise<Record<string, boolean>> {
  for (const attempt of [1, 2]) {
    await openQuote(run, quoteId);
    try {
      return await openLinePromotions(run, productName);
    } catch (e) {
      if (attempt === 2) throw e;
      run.log(`the Promotions panel of "${productName}" did not open (${(e as Error).message.split("\n")[0]}); opening the page again`);
    }
  }
  throw new Error("unreachable");
}

export interface PromotionChange {
  /** `changed`: the org now holds what was asked. `not-offered`: the panel does not list the promotion.
   *  `already`: the toggle was already in the asked state. `not-saved`: Save did not change the data.
   *  Each of the four is the org's answer to an attempt. A panel that does not open is not an outcome: it throws
   *  (see `setPromotion`). Judge an outcome with `outcomeOf`, not by reading `outcome` alone. */
  outcome: "changed" | "not-offered" | "already" | "not-saved";
  /** What was asked: the promotion, and whether it was to be switched on. */
  promotion: string;
  asked: boolean;
  eligible: string[];
  /** What the panel showed for each eligible promotion when it was opened (discount, duration of reward). */
  cards: Record<string, PromotionCard>;
  messages: string[];
  line: QuoteLine | undefined;
  /** Promotions on the line after the action, from the org. */
  onLine: string[];
  state: QuoteState;
}

/**
 * Switch one promotion on or off for a line and Save. The page is reopened first: after several actions the
 * toggles can show what the data does not hold, so the state is read from a fresh page and judged by SOQL.
 *
 * Throws when the tool could not operate the page: the Promotions panel did not open (a `PanelError` when the
 * page showed its error dialog, a plain error when the panel stayed shut), after the one retry of
 * `openQuoteLinePromotions`. That is a glitch of the page: the step fails and the run stops, so that no
 * check is judged on a state nobody tried to change. An earlier version returned `panel-error` with the state
 * from before, which a negative check ("the promotion is not on the line") read as a pass.
 */
export async function setPromotion(run: Run, o: { quoteId: string; productName: string; promotion: string; on: boolean; waitMs?: number }): Promise<PromotionChange> {
  const page = run.page;
  const before = await quoteState(run, o.quoteId);
  const lineBefore = before.lines.find((l) => l.Product2.Name === o.productName);
  if (!lineBefore) throw new Error(`the quote has no line for "${o.productName}"`);
  const verb = o.on ? "apply" : "remove";
  let eligible: Record<string, boolean> = {};
  let cards: Record<string, PromotionCard> = {};
  const result = (outcome: PromotionChange["outcome"], state: QuoteState, messages: string[] = []): PromotionChange => {
    const line = state.lines.find((l) => l.Id === lineBefore.Id);
    return { outcome, promotion: o.promotion, asked: o.on, eligible: Object.keys(eligible), cards, messages, line, onLine: promotionsOn(state, lineBefore.Id), state };
  };
  // The dialog says "you might just need to refresh": the opener does what a person would, once; a second
  // failure is thrown from here, never returned as an outcome.
  eligible = await openQuoteLinePromotions(run, o.quoteId, o.productName);
  cards = await promotionCards(run);
  const region = page.getByRole("region", { name: o.promotion, exact: true });
  if (!(await region.count())) {
    await shotOf(run, `${o.productName} · Promotions panel · "${o.promotion}" is NOT in the eligible list (${Object.keys(eligible).length} listed)`, {
      at: page.getByRole("button", { name: /Eligible Promotions \(\d+\)/ }),
      label: `"${o.promotion}" is not listed here`,
      kind: "expect",
    });
    return result("not-offered", before);
  }
  if (eligible[o.promotion] === o.on) return result("already", before);

  // Seen rarely: the side panel shut by itself between the switch and Save
  // (the page re-rendered), so Save never came. A person opens the panel again and repeats; so does this, once.
  const save = page.getByRole("button", { name: "Save", exact: true });
  for (const attempt of [1, 2]) {
    await region.scrollIntoViewIfNeeded();
    await shotOf(run, `${o.productName} · Promotions panel · before ${verb} "${o.promotion}"`, { at: region, label: `${verb}: ${o.promotion}`, kind: "act" });
    // The checkbox input is hidden; the visible switch is the faux element.
    await run.click(region.locator(".slds-checkbox_faux, .slds-checkbox--faux").first(), `the switch of ${o.promotion} (${o.on ? "on" : "off"})`);
    const came = await save.waitFor({ timeout: 20_000 }).then(() => true, () => false);
    if (came) break;
    if (attempt === 2) throw new Error(`Save did not appear after the switch of "${o.promotion}" was pressed, twice`);
    run.log(`the Promotions panel of "${o.productName}" shut before Save; opening it again and repeating the switch`);
    await shotOf(run, `${o.productName} · the panel shut by itself before Save; opening it again`, { at: page.getByRole("tabpanel", { name: "Lines" }), label: "the panel shut before Save", kind: "expect" });
    eligible = await openQuoteLinePromotions(run, o.quoteId, o.productName);
    if (eligible[o.promotion] === o.on) return result("already", await quoteState(run, o.quoteId));
  }
  await run.click(save, "Save");

  const saved = (s: QuoteState) => promotionsOn(s, lineBefore.Id).includes(o.promotion) === o.on && s.quote.CalculationStatus === "CompletedWithPricing" && s.quote.LastPricedDate !== before.quote.LastPricedDate;
  let { ok, state } = await waitForQuote(
    run,
    o.quoteId,
    saved,
    o.waitMs ?? 75_000, // a change is in the data within about 10 s; a caller that expects a refusal can wait less
  );
  if (ok) await run.settled();
  else {
    // "Not saved" is a negative answer: it is read only from a quiet page, and from the data read AFTER the wait. A save
    // still in flight at the end of the polling, or one that completed during the wait, would otherwise read as the
    // org's refusal. A page that never goes quiet is a glitch: `quiet` throws, the step
    // fails and the run stops; no outcome is returned.
    await run.quiet(`Save of "${o.promotion}" on ${o.productName}`);
    state = await quoteState(run, o.quoteId);
    ok = saved(state);
  }
  const messages = await screenMessages(run);
  const line = state.lines.find((l) => l.Id === lineBefore.Id);
  const shows = ok ? (o.on ? `applied · list ${line?.ListPrice} → net ${line?.NetUnitPrice}` : `removed · net ${line?.NetUnitPrice}`) : "the data did NOT change";
  await run.show(region, shows, ok ? "pass" : "fail").catch(() => {});
  await shotOf(run, `${verb} "${o.promotion}" on ${o.productName} → Save → ${ok ? (o.on ? `applied · list ${line?.ListPrice} → net ${line?.NetUnitPrice}` : "removed") : "the data did NOT change"}`, {
    at: region,
    label: shows,
    kind: ok ? "pass" : "fail",
  });
  return result(ok ? "changed" : "not-saved", state, messages);
}

export interface PromotionOutcome {
  /** The data holds the promotion on the line after the attempt. */
  on: boolean;
  /** The line's panel listed the promotion. */
  offered: boolean;
  /** How the org answered the attempt, in words for a check's actual value. */
  result: string;
}

/**
 * What a `setPromotion` call says about the org, for a check. Every outcome it returns is an attempt the org
 * answered; this names the answer and reads the promotion's state from the data. It throws on the one outcome
 * that is the page's doing, not the org's: `already` while the data holds the other state (a fresh panel showed
 * a switch the data does not hold, and nothing was pressed).
 */
export function outcomeOf(c: PromotionChange): PromotionOutcome {
  const on = c.onLine.includes(c.promotion);
  const verb = c.asked ? "on" : "off";
  const where = on ? "on the line" : "off the line";
  const said = c.messages.length ? ` (the page said: ${c.messages.join(" | ").slice(0, 200)})` : "";
  switch (c.outcome) {
    case "changed":
      return { on, offered: true, result: `switched ${verb} and saved: the data holds it ${where}` };
    case "not-saved":
      return { on, offered: true, result: `switched ${verb} and saved, the data did not change: still ${where}${said}` };
    case "not-offered":
      return { on, offered: false, result: `not offered: the line's Promotions panel does not list it (eligible: ${c.eligible.join(", ") || "none"})${on ? "; yet the data holds it on the line" : ""}` };
    case "already":
      if (on !== c.asked) throw new Error(`the switch of "${c.promotion}" showed ${verb} on a fresh panel while the data holds it ${where}: the page could not be operated as asked, nothing was pressed`);
      return { on, offered: true, result: `already ${verb}: the switch showed it and the data holds it ${where}; nothing was pressed` };
  }
}

/**
 * For a removal whose only purpose is a known start for the next case: throws unless the data holds the
 * promotion off the line afterwards, so that no later case starts from a state nobody verified.
 */
export function requireOff(c: PromotionChange): PromotionOutcome {
  const o = outcomeOf(c);
  if (o.on) throw new Error(`"${c.promotion}" is still on the line after it was switched off (${o.result}); the next case would start from a state nobody verified`);
  return o;
}

export interface PromotionCard {
  on: boolean;
  /** "USD 5", "100%" — the panel's "Discount:" line. */
  discount: string | null;
  /** "2 Months" — the panel's "Duration of Reward:" line; null when the card has none. */
  duration: string | null;
}

/** What the open Promotions panel shows for each eligible promotion: switch, discount, duration of reward. */
export async function promotionCards(run: Run): Promise<Record<string, PromotionCard>> {
  const page = run.page;
  const out: Record<string, PromotionCard> = {};
  for (const n of (await page.locator('[role="region"] h3').allTextContents()).map((s) => s.trim()).filter(Boolean)) {
    const region = page.getByRole("region", { name: n, exact: true });
    if (!(await region.count())) continue;
    const text = (await region.innerText()).replace(/\s+/g, " ");
    out[n] = { on: await region.getByRole("checkbox").isChecked(), discount: /Discount:\s*(.+?)(?:\s*Duration|$)/.exec(text)?.[1]?.trim() ?? null, duration: /Duration of Reward:\s*(\d+ \w+)/.exec(text)?.[1] ?? null };
  }
  return out;
}

const switchesNow = async (run: Run, names: string[]): Promise<Record<string, boolean>> => {
  const out: Record<string, boolean> = {};
  for (const n of names) {
    const r = run.page.getByRole("region", { name: n, exact: true });
    if (await r.count()) out[n] = await r.getByRole("checkbox").first().isChecked();
  }
  return out;
};

export interface SecondPromotion {
  /** Switches right after Save, on the same page. */
  afterSave: Record<string, boolean>;
  /** Switches after the page is opened again. */
  afterRefresh: Record<string, boolean>;
  /** Promotions the org holds for the line after Save. */
  onLine: string[];
  line: QuoteLine | undefined;
  messages: string[];
}

/**
 * On a line that already has one promotion applied, switch on a second one and Save; read the switches on the
 * same page, then open the page again and read them once more; read the data. The line must have its first
 * promotion on already (`setPromotion`). Walked by hand as the admin.
 */
export async function addSecondPromotion(run: Run, o: { quoteId: string; productName: string; second: string }): Promise<SecondPromotion> {
  const page = run.page;
  const before = await openQuoteLinePromotions(run, o.quoteId, o.productName);
  const names = Object.keys(before);
  const region = page.getByRole("region", { name: o.second, exact: true });
  await region.scrollIntoViewIfNeeded();
  await shotOf(
    run,
    `${o.productName} · Promotions panel · one promotion is on (${names.filter((n) => before[n]).join(", ") || "none"}); now a second: "${o.second}"`,
    ...names.filter((n) => before[n]).map((n) => ({ at: page.getByRole("region", { name: n, exact: true }), label: `on: ${n}`, kind: "pass" as const })),
    { at: region, label: `switch on: ${o.second}`, kind: "act" },
  );
  await run.click(region.locator(".slds-checkbox_faux, .slds-checkbox--faux").first(), `the switch of ${o.second} (on), with another promotion already on`);
  const save = page.getByRole("button", { name: "Save", exact: true });
  await save.waitFor({ timeout: 20_000 });
  await run.click(save, "Save");
  await page.waitForTimeout(15_000); // a change is in the data within about 10 s
  // What the page and the data hold after Save is read from a quiet page: the data's "the first promotion
  // stayed" is a negative answer, and a save still in flight would read as one. Both reads come after this wait.
  await run.quiet("Save of the second promotion");
  const afterSave = await switchesNow(run, names);
  const messages = await screenMessages(run);
  await run.show(region, `after Save, same page: switches on = ${names.filter((n) => afterSave[n]).join(" + ") || "none"}`, "expect").catch(() => {});
  await shotOf(run, `second promotion "${o.second}" → Save → the page shows on: ${names.filter((n) => afterSave[n]).join(" + ") || "none"}`, {
    at: region,
    label: `after Save, same page: switches on = ${names.filter((n) => afterSave[n]).join(" + ") || "none"}`,
    kind: "expect",
  });
  const state = await quoteState(run, o.quoteId);
  const line = state.lines.find((l) => l.Product2.Name === o.productName);
  const afterRefresh = await openQuoteLinePromotions(run, o.quoteId, o.productName);
  const onLine = line ? promotionsOn(state, line.Id) : [];
  await shotOf(
    run,
    `after a refresh the page shows on: ${names.filter((n) => afterRefresh[n]).join(" + ") || "none"} · the data holds: ${onLine.join(", ") || "none"}`,
    ...[...new Set([...names.filter((n) => before[n]), o.second])].map((n) => ({
      at: page.getByRole("region", { name: n, exact: true }),
      label: `after a refresh: ${afterRefresh[n] ? "on" : "off"} · ${n}`,
      kind: "expect" as const,
    })),
  );
  return { afterSave, afterRefresh, onLine, line, messages };
}

export interface PromoCodeTry {
  /** What the panel says under the box after Add (empty when it says nothing). */
  message: string;
  /** Promotions the org holds for the line afterwards. */
  onLine: string[];
  line: QuoteLine | undefined;
  switches: Record<string, boolean>;
}

/**
 * Type a code into the line panel's "Add a Promo Code" box and press Add, the way a person does; report what
 * the panel answers and what the data holds. Nothing else is pressed. See promotions.md for what was found.
 */
export async function typePromoCode(run: Run, o: { quoteId: string; productName: string; code: string }): Promise<PromoCodeTry> {
  const page = run.page;
  const before = await openQuoteLinePromotions(run, o.quoteId, o.productName);
  const box = page.getByRole("textbox", { name: "Add a Promo Code" }).last();
  await run.type(box, o.code, "Add a Promo Code");
  const add = page.getByRole("button", { name: "Add", exact: true }).last();
  await run.click(add, "Add");
  await page.waitForTimeout(6_000);
  await run.quiet("Add a Promo Code");
  const message = (await screenMessages(run)).filter((m) => /promo code/i.test(m)).join(" | ");
  const switches = await switchesNow(run, Object.keys(before));
  const state = await quoteState(run, o.quoteId);
  const line = state.lines.find((l) => l.Product2.Name === o.productName);
  const onLine = line ? promotionsOn(state, line.Id) : [];
  const answer = message ? `the page answers: ${message}` : "the page says nothing";
  const answerKind = onLine.length > Object.values(before).filter(Boolean).length ? "pass" : "expect";
  await run.show(box, answer, answerKind).catch(() => {});
  await shotOf(
    run,
    `Add a Promo Code "${o.code}" on ${o.productName} → ${message || "no message"} · promotions on the line: ${onLine.join(", ") || "none"}`,
    { at: box, label: answer, kind: answerKind },
  );
  return { message, onLine, line, switches };
}
