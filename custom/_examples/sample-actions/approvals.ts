// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `expectSubmissions`; `<TEST-PREFIX>` in the cleanup comment of `closeOpenApprovals` (your engagement's test-record prefix).
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// A quote's approval, on screen, both sides of it: the seller's Submit Quote for Approval with a comment for the
// approvers, and the approver's decision in the Work Guide of the quote's Approvals tab (Advanced Approvals:
// ApprovalSubmission, ApprovalWorkItem). Walked by hand as the connected admin. See approvals.md.
//
// A Submit that is not refused FILES approval requests and may MAIL the members of each approval group: read what it
// starts in your org before the first press, and say in the report what was filed. Every ApprovalSubmission it makes
// goes into the ledger at once, also when the action fails after the press, so the run's cleanup deletes it before
// the quote; its ApprovalWorkItems go with it.
import type { Run } from "@kit";
import { shotOf } from "./marks";
import { openQuote, screenMessages } from "./quote-lines";

export interface SubmissionRow {
  Id: string;
  Name: string;
  Status: string;
  Comments: string | null;
}
export interface WorkItemRow {
  Id: string;
  ApprovalSubmissionId: string;
  Status: string;
  ApprovalChainName: string | null;
  AssignedToId: string | null;
  Comments: string | null;
  ReviewedById: string | null;
}

const submissionsOf = (run: Run, quoteId: string) =>
  run.soql<SubmissionRow>(`SELECT Id, Name, Status, Comments FROM ApprovalSubmission WHERE RelatedRecordId = '${quoteId}' ORDER BY CreatedDate`);
export const workItemsOf = (run: Run, quoteId: string) =>
  run.soql<WorkItemRow>(
    `SELECT Id, ApprovalSubmissionId, Status, ApprovalChainName, AssignedToId, Comments, ReviewedById FROM ApprovalWorkItem WHERE RelatedRecordId = '${quoteId}' ORDER BY CreatedDate`,
  );
const statusOf = async (run: Run, quoteId: string) => (await run.soql<{ Status: string }>(`SELECT Status FROM Quote WHERE Id = '${quoteId}'`))[0]?.Status ?? "";

export interface Submitted {
  /** The submissions this press made (the quote's earlier ones are not repeated here). */
  made: SubmissionRow[];
  /** What the page said, longest first. */
  messages: string[];
  status: string;
  /** Read in the dialog before typing: whether its comment box is marked required, and whether Submit is enabled while it is empty. */
  commentBox: { required: boolean; submitEnabledWhenEmpty: boolean };
}

/**
 * Submit Quote for Approval → type the comment for the approvers → Submit. Waits (up to a minute) until the org holds
 * new submissions for the quote and ledgers each one; then until the quote has left Draft / Needs Review.
 * `expectSubmissions` is how many the caller's scenario should make (one per approval flow your org starts on Submit).
 */
export async function submitWithComment(run: Run, o: { quoteId: string; comment: string; expectSubmissions?: number }): Promise<Submitted> {
  const page = run.page;
  const before = new Set((await submissionsOf(run, o.quoteId)).map((s) => s.Id));
  await openQuote(run, o.quoteId);
  await run.click(page.locator("records-highlights2").getByRole("button", { name: "Submit Quote for Approval" }).first(), "Submit Quote for Approval");
  const dialog = page.getByRole("dialog").last();
  const submit = dialog.getByRole("button", { name: "Submit", exact: true });
  await submit.waitFor({ timeout: 45_000 });
  const box = dialog.locator("textarea").first();
  const commentBox = {
    required: (await box.getAttribute("required")) !== null || (await box.getAttribute("aria-required")) === "true",
    submitEnabledWhenEmpty: !(await submit.isDisabled()),
  };
  await shotOf(
    run,
    `Submit for Approval dialog · comment box ${commentBox.required ? "required" : "not marked required"}, Submit ${commentBox.submitEnabledWhenEmpty ? "enabled" : "disabled"} while it is empty`,
    { at: box, label: `comment box: ${commentBox.required ? "required" : "not marked required"}`, kind: "pass" },
    { at: submit, label: `Submit: ${commentBox.submitEnabledWhenEmpty ? "enabled" : "disabled"} while empty`, kind: "pass", place: "below" },
  );
  await run.type(box, o.comment, "Comments for approver(s)");
  let made: SubmissionRow[] = [];
  try {
    await run.click(submit, "Submit (in the approval dialog)");
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      made = (await submissionsOf(run, o.quoteId)).filter((s) => !before.has(s.Id));
      if (made.length >= (o.expectSubmissions ?? 1)) break;
      await page.waitForTimeout(2_500);
    }
  } finally {
    // Whatever happened after the press, what it filed is this run's and is deleted by its Id.
    made = (await submissionsOf(run, o.quoteId)).filter((s) => !before.has(s.Id));
    for (const s of made) await run.created("ApprovalSubmission", s.Id, { Name: s.Name });
  }
  const messages = (await screenMessages(run)).sort((a, b) => b.length - a.length);
  let status = await statusOf(run, o.quoteId);
  const until = Date.now() + 30_000;
  while (/^(Draft|Needs Review)$/.test(status) && Date.now() < until) {
    await page.waitForTimeout(2_500);
    status = await statusOf(run, o.quoteId);
  }
  await run.settled();
  await shotOf(
    run,
    `Submit Quote for Approval → ${made.length} approval submission(s) filed · quote ${status}`,
    { at: page.locator("records-highlights2").getByRole("button", { name: "Submit Quote for Approval" }), label: "pressed: Submit Quote for Approval", kind: "act" },
    { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's message", kind: "pass", place: "below" },
  );
  return { made, messages, status, commentBox };
}

export interface Decided {
  item: WorkItemRow | undefined;
  /** The quote's status once it left In Review (or In Review when it did not within 90 s). */
  status: string;
}

/**
 * As the approver: open the quote's Approvals tab, choose Approve or Reject in its Work Guide, type the decision
 * comment, Finish. Waits until the work item that was open is decided and the quote has left In Review.
 */
export async function decideApproval(run: Run, o: { quoteId: string; decision: "Approve" | "Reject"; comment: string }): Promise<Decided> {
  const page = run.page;
  const open = (await workItemsOf(run, o.quoteId)).filter((w) => w.Status === "Assigned");
  if (open.length !== 1) throw new Error(`expected one open approval work item on the quote, found ${open.length}`);
  await openApprovalsTab(run, o.quoteId);
  const finish = page.getByRole("button", { name: "Finish" }).first();
  await finish.waitFor({ timeout: 45_000 });
  await page.getByRole("radio", { name: o.decision }).first().scrollIntoViewIfNeeded();
  await run.click(page.locator("label").filter({ hasText: new RegExp(`^${o.decision}$`) }).first(), `Approval Decision: ${o.decision}`);
  await run.type(page.getByRole("textbox", { name: "Decision Comments" }).first(), o.comment, "Decision Comments");
  await run.click(finish, "Finish");
  const until = Date.now() + 90_000;
  let item: WorkItemRow | undefined;
  let status = "";
  while (Date.now() < until) {
    item = (await workItemsOf(run, o.quoteId)).find((w) => w.Id === open[0]!.Id);
    status = await statusOf(run, o.quoteId);
    if (item?.Status !== "Assigned" && status !== "In Review") break;
    await page.waitForTimeout(2_500);
  }
  await run.settled();
  return { item, status };
}

/** Open the quote afresh (the page does not show a status the approval flows changed) and its Approvals tab. */
export async function openApprovalsTab(run: Run, quoteId: string): Promise<void> {
  const page = run.page;
  await openQuote(run, quoteId);
  await run.click(page.getByRole("tab", { name: "Approvals" }).first(), "Approvals tab");
  await run.settled();
}

/**
 * Before cleanup, after a run that stopped in the middle of an approval: an ApprovalSubmission that is still open
 * cannot be deleted ("We couldn't delete this approval submission because it's active"), seen when a run failed
 * after a Submit and left one behind on a deleted quote. This rejects, as the
 * approver on screen, every work item of the quote that is still Assigned (work item page → Review → Reject the work
 * item → Confirm), so the run's submissions close and its cleanup can delete them. A no-op when nothing is open.
 * Only for the run's own quote; the admin must be a member of the item's group.
 */
export async function closeOpenApprovals(run: Run, quoteId: string): Promise<number> {
  const open = (await workItemsOf(run, quoteId)).filter((w) => w.Status === "Assigned");
  const page = run.page;
  for (const w of open) {
    await run.goto(run.recordPath("ApprovalWorkItem", w.Id));
    // By its exact name, in the record's header: "Review" also sits inside "Preview" (a looser match found Preview first).
    await run.click(page.locator("records-highlights2:visible").first().getByRole("button", { name: "Review", exact: true }).first(), "Review (closing the run's open approval before cleanup)");
    const d = page.getByRole("dialog").last();
    await d.getByRole("button", { name: "Confirm" }).waitFor({ timeout: 30_000 });
    await run.click(d.getByText("Reject the work item", { exact: true }).first(), "Reject the work item");
    await run.type(d.getByRole("textbox").last(), "<TEST-PREFIX> cleanup: the test run stopped before this approval was decided", "Comments");
    await run.click(d.getByRole("button", { name: "Confirm" }), "Confirm");
    const until = Date.now() + 60_000;
    while (Date.now() < until && (await workItemsOf(run, quoteId)).some((x) => x.Id === w.Id && x.Status === "Assigned")) await page.waitForTimeout(2_500);
    await shotOf(run, `closed the run's open approval ${w.ApprovalChainName ?? w.Id} before cleanup`, { at: page.locator("records-highlights2"), label: "the work item, rejected for cleanup", kind: "pass", place: "below" }, { at: page.locator('.toastMessage, [role="status"]').first(), label: "the page's message", kind: "pass" });
  }
  return open.length;
}
