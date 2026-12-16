// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none (helpers over the kit's run object only).
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// What every act of an action owes the video and the screenshots: a box and a caption on every act, every fill and
// every button, and every screenshot shows what was done, marked.
//
// `run.click` and `run.type` box the element and caption the act in the video, then clear the box, so a screenshot
// taken afterwards shows no box. A screenshot therefore marks what it is about itself: `shotOf` boxes one or more
// elements, takes the captioned screenshot and clears the boxes. `tick` and `pressAt` are for the two acts that
// cannot go through `run.click`: a checkbox whose input is hidden, and a control that only takes a press by its
// place on screen.

import type { Run } from "@kit";
import type { Locator } from "playwright";

export type Kind = "act" | "expect" | "pass" | "fail";
export interface Marked {
  /** The element the screenshot is about. Skipped when it is not on screen. */
  at: Locator | undefined;
  /** The label on the box: what was done there, or what it shows. */
  label: string;
  kind?: Kind;
  place?: "above" | "below";
}

/** A captioned screenshot with its subject boxed: the control just used (`act`), where a result is expected (`expect`), a result (`pass` / `fail`). */
export async function shotOf(run: Run, caption: string, ...marks: Marked[]): Promise<string> {
  for (const m of marks) {
    if (!m.at) continue;
    const el = m.at.first();
    if (!(await el.isVisible().catch(() => false))) continue;
    await el.scrollIntoViewIfNeeded().catch(() => {});
    await run.mark(el, m.label, m.kind ?? "expect", m.place ?? "above");
  }
  const file = await run.shot(caption);
  await run.clearMarks();
  return file;
}

/**
 * Tick a checkbox whose input Lightning hides: box its label (or the nearest thing on screen that stands for it),
 * hold so the video shows it, then check it.
 */
export async function tick(run: Run, box: Locator, what: string): Promise<void> {
  const shown = (await box.first().isVisible().catch(() => false)) ? box.first() : box.first().locator("xpath=ancestor-or-self::*[self::label or self::span or self::td or self::th or self::div][1]");
  await shown.scrollIntoViewIfNeeded().catch(() => {});
  await run.mark(shown, `tick: ${what}`, "act");
  await run.page.waitForTimeout(1_200);
  await run.clearMarks();
  await box.first().check({ force: true });
}

/** Press a control by its place on screen (one that takes no locator click), boxed and held like `run.click`. */
export async function pressAt(run: Run, target: Locator, what: string): Promise<boolean> {
  const b = await target.first().boundingBox().catch(() => null);
  if (!b) return false;
  await run.mark(target.first(), `press: ${what}`, "act");
  await run.page.waitForTimeout(1_200);
  await run.clearMarks();
  await run.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  return true;
}
