// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: none in code; the approval chain names are parameters (your org's own approval steps, e.g. '<Step A>').
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// A quote whose approvals come one after another (step A, then step B of one approval flow): deciding one step while
// the quote stays In Review; and deciding from the work item's own page. Walked by hand as the connected admin. See
// approvals.md, "Several approvals on one quote".

import type { Run } from "@kit";
import { openApprovalsTab, workItemsOf, type WorkItemRow } from "./approvals";
import { shotOf } from "./marks";

export interface StepDecided {
  /** The work item that was decided. */
  item: WorkItemRow | undefined;
  /** The quote's status after the decision. */
  status: string;
  /** The work items open after the decision (the next approval of the chain, when one follows). */
  open: WorkItemRow[];
}

const statusOf = async (run: Run, quoteId: string) => (await run.soql<{ Status: string }>(`SELECT Status FROM Quote WHERE Id = '${quoteId}'`))[0]?.Status ?? "";

/** Wait until exactly the named approval is open on the quote (the flow makes its work item seconds after the status moves). */
export async function waitForOpenApproval(run: Run, quoteId: string, chain: string, timeoutMs = 90_000): Promise<WorkItemRow[]> {
  const until = Date.now() + timeoutMs;
  let open = (await workItemsOf(run, quoteId)).filter((w) => w.Status === "Assigned");
  while (!open.some((w) => w.ApprovalChainName === chain) && Date.now() < until) {
    await run.page.waitForTimeout(2_500);
    open = (await workItemsOf(run, quoteId)).filter((w) => w.Status === "Assigned");
  }
  return open;
}

/**
 * As the approver: quote → Approvals tab → Work Guide → Approve or Reject, Decision Comments, Finish, for the one
 * approval that is open and must be the named chain. Then waits for what the caller says comes next:
 * `then: "next:<chain>"` (the quote stays In Review and that approval opens), or `then: "status:<quote status>"`.
 */
export async function decideApprovalStep(
  run: Run,
  o: { quoteId: string; chain: string; decision: "Approve" | "Reject"; comment: string; then: `next:${string}` | `status:${string}` },
): Promise<StepDecided> {
  const page = run.page;
  const openBefore = await waitForOpenApproval(run, o.quoteId, o.chain);
  if (openBefore.length !== 1 || openBefore[0]!.ApprovalChainName !== o.chain) {
    throw new Error(`expected the one open approval ${o.chain} on the quote, found: ${openBefore.map((w) => w.ApprovalChainName).join(", ") || "none"}`);
  }
  await openApprovalsTab(run, o.quoteId);
  const finish = page.getByRole("button", { name: "Finish" }).first();
  await finish.waitFor({ timeout: 45_000 });
  await page.getByRole("radio", { name: o.decision }).first().scrollIntoViewIfNeeded();
  await run.click(page.locator("label").filter({ hasText: new RegExp(`^${o.decision}$`) }).first(), `Approval Decision: ${o.decision}`);
  await run.type(page.getByRole("textbox", { name: "Decision Comments" }).first(), o.comment, "Decision Comments");
  await run.click(finish, "Finish");
  const want = o.then.slice(o.then.indexOf(":") + 1);
  const until = Date.now() + 90_000;
  let item: WorkItemRow | undefined;
  let status = "";
  let open: WorkItemRow[] = [];
  while (Date.now() < until) {
    const items = await workItemsOf(run, o.quoteId);
    item = items.find((w) => w.Id === openBefore[0]!.Id);
    open = items.filter((w) => w.Status === "Assigned");
    status = await statusOf(run, o.quoteId);
    const reached = o.then.startsWith("next:") ? open.some((w) => w.ApprovalChainName === want) : status === want;
    if (item?.Status !== "Assigned" && reached) break;
    await page.waitForTimeout(2_500);
  }
  await run.settled();
  return { item, status, open };
}

/**
 * Decide every approval that is open on the quote from its work item's own page: Review → Approve (or Reject) the
 * work item → Comments → Confirm. As the connected admin, Review may be offered also on a work item of a group the
 * admin is not a member of: check what your org allows before relying on it. Goes on while the
 * quote is In Review (a chain's next approval opens after the one before). Returns the chains decided, in order.
 * The button is matched by its exact name: "Review" also sits inside "Preview".
 */
export async function decideOpenByReview(run: Run, o: { quoteId: string; decision: "Approve" | "Reject"; comment: string; max?: number }): Promise<{ decided: string[]; status: string }> {
  const page = run.page;
  const decided: string[] = [];
  let status = await statusOf(run, o.quoteId);
  for (let round = 0; round < (o.max ?? 4) && status === "In Review"; round++) {
    // The flow makes a work item some seconds after the quote goes In Review.
    const until = Date.now() + 60_000;
    let open = (await workItemsOf(run, o.quoteId)).filter((w) => w.Status === "Assigned");
    while (!open.length && Date.now() < until && (status = await statusOf(run, o.quoteId)) === "In Review") {
      await page.waitForTimeout(2_500);
      open = (await workItemsOf(run, o.quoteId)).filter((w) => w.Status === "Assigned");
    }
    if (!open.length) break;
    const w = open[0]!;
    await run.goto(run.recordPath("ApprovalWorkItem", w.Id));
    await run.settled();
    await run.click(page.locator("records-highlights2:visible").first().getByRole("button", { name: "Review", exact: true }).first(), `Review (${w.ApprovalChainName})`);
    const d = page.getByRole("dialog").last();
    const confirm = d.getByRole("button", { name: "Confirm" });
    await confirm.waitFor({ timeout: 30_000 });
    await run.click(d.getByText(`${o.decision} the work item`, { exact: true }).first(), `${o.decision} the work item`);
    await run.type(d.getByRole("textbox").last(), o.comment, "Comments");
    await shotOf(run, `Review of ${w.ApprovalChainName}: ${o.decision}, before Confirm`, { at: d.getByText(`${o.decision} the work item`, { exact: true }), label: `chosen: ${o.decision}`, kind: "act" }, { at: confirm, label: "next: Confirm", kind: "expect", place: "below" });
    await run.click(confirm, "Confirm");
    const end = Date.now() + 60_000;
    while (Date.now() < end && (await workItemsOf(run, o.quoteId)).some((x) => x.Id === w.Id && x.Status === "Assigned")) await page.waitForTimeout(2_500);
    decided.push(w.ApprovalChainName ?? w.Id);
    await page.waitForTimeout(6_000);
    status = await statusOf(run, o.quoteId);
  }
  // A quote whose last approval was just decided needs a moment to leave In Review.
  const settle = Date.now() + 30_000;
  while (Date.now() < settle && status === "In Review" && !(await workItemsOf(run, o.quoteId)).some((x) => x.Status === "Assigned")) {
    await page.waitForTimeout(2_500);
    status = await statusOf(run, o.quoteId);
  }
  return { decided, status };
}
