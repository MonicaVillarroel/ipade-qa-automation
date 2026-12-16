# Actions: an order from an approved quote, and its activation (sample)

In [order.ts](order.ts) and [order-activate.ts](order-activate.ts). A sample learned on another Revenue Cloud org,
walked there by hand as the connected admin.

| Action | Does |
|---|---|
| `createSingleOrder(run, { quoteId, waitMs?, about? })` | *Create Order* → the *Create Single Order* tile → *Finish*; screenshot 2 s later; waits for an `Order` with this `QuoteId` and ledgers it (also when the action fails after the press). No order is returned, not thrown. |
| `refreshPrices(run, quoteId)` | The quote page's banner "The prices aren't up to date or the validation isn't complete." → its *Refresh*. |
| `openOrder(run, orderId)` | Opens the order's record page. |

## Activation: [order-activate.ts](order-activate.ts)

| Action | Does |
|---|---|
| `activateOrder(run, { orderId, settleMs? })` | Order page → the path's *Mark Status as Complete* (Draft → Activated). Waits for the status and for the fulfilment plan to come to rest. Ledgers the plan and, when your org has one, the integration log rows. Returns the order, the plan's steps, the log rows. |
| `completeStepByHand(run, { planId, stepName })` | Fulfilment plan page → the step's menu → *Complete*; waits until every step is Completed. |
| `decompositionTab(run, orderId)` | Order → *Decomposition Details* tab; returns its text ("Fulfillment Plan In Progress …"). |
| `assetsOf(run, accountId, keepAs?)` | The assets of a customer and of its child accounts. |
| `accountAssetsTab(run, accountId)` | Account → *Assets* tab; returns its heading ("Managed Assets (0)"). |

## Placeholders

- `Example_Integration_Log__c`, its fields `Example_Status__c`, `Example_Message__c`, `Example_Type__c` and the value
  `<Your log type>` in `activateOrder` are invented names for an org's own integration log. Put yours, or delete
  that block when your org has none.

## Read what activation starts before the first press

What happens on activation is the org's own design: record-triggered flows, the orchestration plan's steps, callouts.
Example (invented): an org might submit the activated order to a plan with the steps `<Send order details>`,
`<Provisioning callout>`, `<Point of no return>`, where the callout posts the order to an outside system and writes a
row into a custom log. Read the equivalent in your org (flows on Order, the plan's decomposition and step
definitions, named credentials) before the first press, and say in the report what the run sent.

## Found on the org it was learned on

- An org may refuse activation for its own reasons (a validation rule, a missing related record). Read the refusal
  on the page and the rule behind it; *Create Order* puts the quote's contract on the order when one exists.
- When a plan step fails, the order page says nothing about it: the order is Activated, the later steps stay
  Pending, `Order.OrchestrationSbmsStatus` does not reach Completed and no asset is made. *Decomposition Details*
  showed "Fulfillment Plan: In Progress". Read the steps' `State` and `ExecutionMessage`.
- **Completing a failed step by hand** (a stand-in, to be reported as one): order → Decomposition Details → *View
  Orchestration Plan* opens the plan's page (`/lightning/r/FulfillmentPlan/<id>/view`); each step is a card with a
  round menu arrow; the menu of a failed step offers *Retry* and *Complete*. The cards sit under the plan's canvas
  and take no locator click: the arrow is pressed by its place on screen, and the first press only selects the card.
  After *Complete* the later steps ran, `OrchestrationSbmsStatus` became Completed and the assets appeared (one per
  subscription line).
- **Cleanup**: the Activated order deletes by Id (the tool reverts it to Draft first) and takes its items with it.
  The `FulfillmentPlan` (its steps go with it) and any log rows stay unless ledgered: `activateOrder` ledgers both.
- *Create Order* was offered on an Approved quote. The dialog's options are tiles, not radios (*Create Single
  Order*, *Create Order By Group* — greyed when the lines have no group —, *Create Order By Field*).
- **While the quote shows the yellow "prices aren't up to date" banner (it appeared after Submit for Approval),
  Create Order → Create Single Order → Finish closed the dialog and made nothing.** The page said so for a moment:
  "We couldn't create the order because the prices aren't updated. Click Reprice All and try again."
  (`createSingleOrder` takes a screenshot 2 s after Finish to catch it). After the banner's *Refresh* ("The prices
  were refreshed and the configuration was validated", the quote repriced while Approved, same total) the same press
  made a Draft order.
- The order: Draft, the quote's account and price book, one `OrderItem` per quote line with the line's net total,
  one `OrderAction`. Deleting the order by Id takes its items and its action with it.
