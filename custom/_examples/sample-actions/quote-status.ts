// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `refusal` / `answer`, the words your org's refusals use (the defaults match only generic words).
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// Actions on a quote's status and approval, on screen: move the status in the path; press Submit Quote for
// Approval. Walked by hand as the connected admin. See quote-status.md.

import type { Run } from "@kit";
import { shotOf } from "./marks";
import { openQuote, screenMessages } from "./quote-lines";

export interface StatusChange {
  /** The quote's status in the org after the act. */
  status: string;
  changed: boolean;
  /** What the page said, longest first (a refusal carries the rule's own words). */
  messages: string[];
}

/** Open the quote, choose a status in the path and press "Mark as Current Status"; read the answer and the data. */
export async function setQuoteStatus(run: Run, o: { quoteId: string; status: string; about?: string; refusal?: RegExp }): Promise<StatusChange> {
  const page = run.page;
  const before = (await run.soql<{ Status: string }>(`SELECT Status FROM Quote WHERE Id = '${o.quoteId}'`))[0]?.Status ?? "";
  await openQuote(run, o.quoteId);
  await run.click(page.getByRole("listbox", { name: "Path Options" }).getByRole("option", { name: o.status, exact: true }), `the status ${o.status} in the path`);
  await page.waitForTimeout(1_500);
  await run.click(page.getByRole("button", { name: /Mark as Current Status/i }).first(), "Mark as Current Status");
  await page.waitForTimeout(8_000);
  await run.quiet("the status change");
  const messages = (await screenMessages(run)).sort((a, b) => b.length - a.length);
  const status = (await run.soql<{ Status: string }>(`SELECT Status FROM Quote WHERE Id = '${o.quoteId}'`))[0]?.Status ?? "";
  const refusal = messages.find((m) => (o.refusal ?? /error/i).test(m))?.replace(/^Error notification\.?/, "").replace(/Press Command.*$/, "").trim();
  await shotOf(
    run,
    `${o.about ? `${o.about} · ` : ""}status ${before} → ${o.status} by hand → ${status === o.status ? "changed" : `REFUSED, still ${status}${refusal ? `: ${refusal.slice(0, 150)}` : ""}`}`,
    { at: page.getByRole("listbox", { name: "Path Options" }).getByRole("option", { name: o.status, exact: true }), label: `chosen: ${o.status}`, kind: "act" },
    { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's answer", kind: "pass", place: "below" },
  );
  await page.waitForTimeout(1_500);
  return { status, changed: status === o.status && before !== o.status, messages };
}

export interface ApprovalSubmit {
  /** The page's answer: the refusal with its reason when the org refuses, else what it said. */
  messages: string[];
  /** Approval submissions the org holds for the quote afterwards. */
  submissions: number;
  status: string;
}

/**
 * Press Submit Quote for Approval and Submit in its dialog; the dialog is closed afterwards. A submission that is not
 * refused files a real approval request (Example (invented): an org might start '<Approval Flow A>' on Submit and
 * mail the members of '<Approvers Queue>'). `answer` matches the words of your org's answer; the default is generic. In a test sandbox the scenario's buttons are pressed, approvals included: before a
 * script first presses it, what it starts is read in the org and written into SPEC.md, and the report says what the
 * run filed (`submissions` counts the approval submissions the quote holds afterwards). Never in production.
 */
export async function submitQuoteForApproval(run: Run, o: { quoteId: string; about?: string; answer?: RegExp }): Promise<ApprovalSubmit> {
  const page = run.page;
  await openQuote(run, o.quoteId);
  await run.click(page.getByRole("button", { name: "Submit Quote for Approval" }).first(), "Submit Quote for Approval");
  const dialog = page.getByRole("dialog").last();
  const submit = dialog.getByRole("button", { name: "Submit", exact: true });
  await submit.waitFor({ timeout: 45_000 });
  await run.click(submit, "Submit (in the approval dialog)");
  await page.waitForTimeout(8_000);
  await run.quiet("Submit Quote for Approval");
  const messages = (await screenMessages(run)).sort((a, b) => b.length - a.length);
  const said = messages.find((m) => (o.answer ?? /error|required|approval/i).test(m))?.replace(/^(Info|Error|Success) notification\.?/, "").replace(/Press Command.*$/, "").trim();
  await shotOf(
    run,
    `${o.about ? `${o.about} · ` : ""}Submit Quote for Approval → ${said ? said.slice(0, 170) : "no message"}`,
    { at: submit, label: "pressed: Submit", kind: "act" },
    { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's answer", kind: "pass", place: "below" },
  );
  await page.waitForTimeout(1_500);
  // Kept raw: the dialog may already be gone, and the press is then a no-op; boxed only when it is on screen.
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  if (await cancel.isVisible().catch(() => false)) {
    await run.mark(cancel, "press: Cancel", "act");
    await page.waitForTimeout(1_200);
    await run.clearMarks();
  }
  await cancel.click().catch(() => {});
  const submissions = Number((await run.soql<{ n: number }>(`SELECT COUNT(Id) n FROM ApprovalSubmission WHERE RelatedRecordId = '${o.quoteId}'`))[0]?.n ?? 0);
  const status = (await run.soql<{ Status: string }>(`SELECT Status FROM Quote WHERE Id = '${o.quoteId}'`))[0]?.Status ?? "";
  return { messages, submissions, status };
}
