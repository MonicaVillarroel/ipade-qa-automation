# Actions: a quote's approval, seller and approver (sample)

In [approvals.ts](approvals.ts) and [approval-chain.ts](approval-chain.ts). A sample learned on another Revenue Cloud
org (Advanced Approvals: `ApprovalSubmission`, `ApprovalWorkItem`, the Work Guide on the quote's Approvals tab),
walked there by hand as the connected admin.

| Action | Does |
|---|---|
| `submitWithComment(run, { quoteId, comment, expectSubmissions? })` | *Submit Quote for Approval* → types the comment for the approvers → *Submit*. Ledgers every `ApprovalSubmission` the press made (also when the action fails after the press), waits until the quote leaves Draft / Needs Review. Returns the submissions, the page's words, the status, and whether the comment box was marked required. |
| `decideApproval(run, { quoteId, decision, comment })` | As the approver: quote → *Approvals* tab → Work Guide → *Approve* or *Reject*, *Decision Comments*, *Finish*. Waits until the open work item is decided and the quote has left In Review. Needs exactly one open work item. |
| `openApprovalsTab(run, quoteId)` | Opens the quote afresh and its *Approvals* tab (Approvals Required, Approval Work Items, Work Guide). |
| `workItemsOf(run, quoteId)` | The quote's `ApprovalWorkItem`s as the org holds them. |
| `closeOpenApprovals(run, quoteId)` | Before cleanup, after a run that stopped mid-approval: rejects every work item still Assigned, so the submissions close and can be deleted. |

`submitQuoteForApproval` in [quote-status.ts](quote-status.ts) is the older action for a Submit the org is expected
to refuse; it types no comment and ledgers nothing.

## Placeholders

- `expectSubmissions`: how many submissions one Submit files depends on your org's approval flows (one per flow it
  starts).
- The comment typed by `closeOpenApprovals` starts with `<TEST-PREFIX>`: put your engagement's test-record prefix.

## What the press starts (read it in your org before the first press)

What the button starts is the org's own design. Example (invented): an org might run Apex behind the button that
starts `<Approval Flow A>` and `<Approval Flow B>` side by side, each filing one `ApprovalSubmission`, assign a step
to `<Approvers Group>` and mail its members, and approve at once a quote that needs no approval. Read the flows,
the groups and the e-mail alerts in your org, and say in the report what the run filed.

## Found on the org it was learned on

- **The page does not show what the approval flows did.** After Submit, after a decision, the quote page still shows
  the old status in its path until it is opened again: `openApprovalsTab` reloads. The data is the end sign.
- After Submit the quote page showed the yellow banner "The prices aren't up to date or the validation isn't
  complete. Refresh" and kept it through the approvals; see [order.md](order.md) for what it does to Create Order.
- The dialog's "Comments for approver(s)" was not marked required and Submit was enabled while it was empty. The
  comment is kept on each `ApprovalSubmission.Comments`.
- The Work Guide's decision is a radio group (*Approve*, *Reject*) whose inputs are hidden: the label is pressed.
- A rejection set the work item Rejected with the comment. What happens next (the quote's status, what a
  resubmission raises again) is the approval flow's design: read it in your org.
- Whether a requester may decide his own request is the org's set-up; check it before a test relies on either.
- Cleanup: deleting the run's `ApprovalSubmission`s takes their `ApprovalWorkItem`s with them; the quote and the
  account then delete normally. `FlowOrchestrationInstance` rows of the approval flows stay (not deletable).

## Several approvals on one quote: [approval-chain.ts](approval-chain.ts)

Walked by hand on a quote that raised two steps of one approval flow. Example (invented): `<Step A>`, then
`<Step B>`.

| Action | Does |
|---|---|
| `waitForOpenApproval(run, quoteId, chain)` | Waits until the named approval is open on the quote. |
| `decideApprovalStep(run, { quoteId, chain, decision, comment, then })` | Decides the one open approval, which must be the named chain, then waits for what comes next: `next:<chain>` (the quote stays In Review and that approval opens) or `status:<quote status>`. |
| `decideOpenByReview(run, { quoteId, decision, comment, max? })` | Decides every open approval from its work item's own page, one after another, while the quote is In Review. |

- **The steps of one approval flow can come one after another, not side by side**: Submit raised only the first
  step; after it was approved, the second opened some seconds later, and the quote stayed In Review in between.
  `decideApproval` of `approvals.ts` waits for the quote to leave In Review and so waits its whole 90 s on a first
  approval of two: use `decideApprovalStep` there.

## Deciding from the work item's own page: `decideOpenByReview`

Work item page → *Review* → "Approve the work item" / "Reject the work item" → Comments → *Confirm*.

- **The connected admin may be offered *Review* on a work item of a group he is not a member of**, and the decision
  is then taken with `ReviewedBy` = the admin. Check what your org allows. The work item's menu also offers Reassign
  and Override; the submission's menu offers Recall, Cancel, Suspend (not pressed).
- The *Review* button is matched by its exact name inside the record's header: a looser match found the "Preview"
  button first and timed out. `closeOpenApprovals` in this sample matches it the same way.
