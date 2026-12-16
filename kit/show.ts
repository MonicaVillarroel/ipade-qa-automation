// What a viewer sees in the video and in the screenshots: a caption strip and a box around the element acted on.
//
// A video is evidence for someone who was not there only if it shows what is being done and where the
// result is expected. Both marks are drawn in the page itself, so they are in the video and in every
// screenshot. First version; the look is meant to be improved.

import type { Locator, Page } from "playwright";

const CAPTION_ID = "qa-kit-caption";
const BOX_CLASS = "qa-kit-box";

/** A strip at the bottom of the page. Replaces the previous caption. */
export async function caption(page: Page, text: string): Promise<void> {
  await page
    .evaluate(
      ([id, t]) => {
        const d = (globalThis as any).document;
        let el = d.getElementById(id);
        if (!el) {
          el = d.createElement("div");
          el.id = id;
          el.style.cssText =
            "position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:rgba(17,17,17,.86);color:#fff;" +
            "font:600 17px/1.35 -apple-system,Segoe UI,Arial,sans-serif;padding:10px 18px;pointer-events:none";
          d.body.appendChild(el);
        }
        el.textContent = t;
      },
      [CAPTION_ID, text] as const,
    )
    .catch(() => {});
}

export type MarkKind = "act" | "expect" | "pass" | "fail";
const COLOURS: Record<MarkKind, string> = { act: "#1b6ef3", expect: "#b26a00", pass: "#0f8a6c", fail: "#c9302c" };

/** Draw a box with a small label around an element; the label sits above it, or below when what is above must stay readable. Returns nothing; `clearMarks` removes all boxes. */
export async function mark(page: Page, target: Locator, label: string, kind: MarkKind = "act", place: "above" | "below" = "above"): Promise<void> {
  const box = await target.first().boundingBox().catch(() => null);
  if (!box) return;
  await page
    .evaluate(
      ([cls, b, text, colour, where]) => {
        const d = (globalThis as any).document;
        const el = d.createElement("div");
        el.className = cls;
        el.style.cssText =
          `position:fixed;left:${b.x - 4}px;top:${b.y - 4}px;width:${b.width + 8}px;height:${b.height + 8}px;` +
          `border:3px solid ${colour};border-radius:6px;z-index:2147483646;pointer-events:none;box-sizing:border-box`;
        const tag = d.createElement("div");
        tag.textContent = text;
        tag.style.cssText =
          `position:absolute;left:-3px;${where === "below" ? "bottom" : "top"}:-26px;background:${colour};color:#fff;font:600 13px/1.3 -apple-system,Segoe UI,Arial,sans-serif;` +
          "padding:2px 8px;border-radius:4px;white-space:nowrap";
        el.appendChild(tag);
        d.body.appendChild(el);
      },
      [BOX_CLASS, box, label, COLOURS[kind], place] as const,
    )
    .catch(() => {});
}

export async function clearMarks(page: Page): Promise<void> {
  await page
    .evaluate((cls) => {
      for (const el of Array.from((globalThis as any).document.querySelectorAll(`.${cls}`))) (el as any).remove();
    }, BOX_CLASS)
    .catch(() => {});
}
