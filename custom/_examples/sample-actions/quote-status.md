# Actions: a quote's status and Submit Quote for Approval (sample)

In [quote-status.ts](quote-status.ts). A sample learned on another Revenue Cloud org, walked there by hand as the
connected admin.

| Action | Does |
|---|---|
| `setQuoteStatus(run, { quoteId, status })` | In the path: the status, then *Mark as Current Status*. Returns the status the org holds and what the page said. |
| `submitQuoteForApproval(run, { quoteId })` | *Submit Quote for Approval* → *Submit* in the dialog. Returns the page's answer and how many approval submissions the quote has. Types no comment and ledgers nothing: for a Submit the org is expected to refuse. `submitWithComment` in [approvals.ts](approvals.ts) is the one for a Submit that files. |

## Placeholders

- `refusal` of `setQuoteStatus` and `answer` of `submitQuoteForApproval`: patterns for the words of your org's
  refusals. The defaults match only generic words ("error", "required", "approval"). Example (invented):
  `answer: /<Your refusal heading>|<your rule's words>/i`.

## Found on the org it was learned on

- **A Submit that is not refused files a real approval request**, and the org's flows may mail a queue's members.
  Whether the sandbox sends the e-mail at all is Setup → Deliverability, not readable through the API. Read what the
  button starts before the first press, and say in the report what was filed.
- What a Submit or a status change refuses is the org's own build (Apex behind the button, triggers on Quote,
  validation rules). Example (invented): an org might refuse Submit with an info toast "<Your refusal heading> —
  <your rule's words>" and file nothing (0 `ApprovalSubmission`), and refuse Draft → Presented by hand with the same
  words as an error toast. Read the rules in your org and match their words.
- A status change by hand that goes through answers "Status changed successfully".
- A status moved forward may not be moved back by this action; a test does its refused changes first.
