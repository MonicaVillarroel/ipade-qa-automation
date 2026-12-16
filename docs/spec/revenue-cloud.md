# Revenue Cloud (native RLM) — the platform substance

What this tool relies on about the platform, and where `base/` reaches it. A sentence saying *the tool
does* is a statement about the code and names the module. A sentence saying *measured* is an
observation made on a live org: it explains why the code is shaped the way it is, and none of it is a
constant the tool depends on. No release or API version belongs here — the connection discovers the
latest version the org serves unless an org profile pins one (`rlm-infra/src/connect/connection.ts`).

## Object surface — all standard, no managed package

The quote path writes `Account` · `Opportunity` · `Quote` · `QuoteLineItemRecipient` · `QuoteLineItem`;
the order path adds `Order` · `OrderItem` · `FulfillmentPlan` · `FulfillmentStep` · `Asset`. The catalog
a run prices from — `Product2`, `Pricebook2`, `PricebookEntry`, `ProductSellingModel`,
`ProductRelatedComponent`, attribute definitions and the rest — is read by discovery through the axis
registry (`rlm-platform/src/axes/registry.ts`), never listed in code as data.

Nothing here carries the `vlocity_cmt__` namespace; that is the managed-package leg, a different platform.
The rule is enforced on code (CLAUDE.md, the leak gate) — no connect-time check refuses such an org.

`FulfillmentOrder` is not on this path either. It belongs to DRO-style fulfillment; the native engine is
`FulfillmentPlan` / `FulfillmentStep` (`rlm-runtime/src/fulfillment.ts`). Similar names, different
mechanism.

## The pricing axis is the PricebookEntry

A product is priced per `PricebookEntry`, and each entry carries a `ProductSellingModel` whose
`SellingModelType` is `OneTime`, `Evergreen` or `TermDefined`. One product with several entries is
several priced scenarios. The catalog axis keys an entry on business-natural parts —
`Product2.ProductCode × ProductSellingModel.Name × Pricebook2.Name × CurrencyIsoCode` (`registry.ts`) —
never on its record Id, which goes stale on a re-seed. The priced etalon keys a line by product code
(`rlm-run/src/etalon.ts`).

The model decides what a run can prove — a `OneTime` line makes MRR zero and every margin assertion
vacuous — so `selectProducts` takes the revenue kind as a stated input.

## Building a quote — plain sObject creates, behind the write gate

Every write goes through `WriteSession` (`rlm-runtime/src/write.ts`), and `open()` is the only way to get
one: it passes both halves of the write gate first — `OrgProfile.writesAllowed` with a stated reason, and
the org's own `IsSandbox` or `TrialExpirationDate` (`rlm-infra/src/write-gate`). Each create's Id is
appended to the ledger before the response is judged; each DML is paced inside the primitive.

The chain is Account → Opportunity → Quote → lines, each a REST `POST /sobjects/{type}`
(`quote-chain.ts`, `products.ts`). The API door creates its own Account on every run — concurrent DML
under one shared parent was measured producing `UNABLE_TO_LOCK_ROW`. (The UI door may attach to an
existing Account; that one is never put in the ledger.) Shaped by measurement:

1. **The quote sits on the chosen entry's own price book** — and on a multi-currency org its currency,
   set on the Opportunity too because Salesforce validates the pair. A line whose entry belongs to
   another book is refused.
2. **The Quote insert does not keep `Pricebook2Id`.** The field is createable and sent, and the record
   came back on the standard book; the same value applied by an update sticks. `createQuote` reads it
   back and re-applies only on a mismatch — unconditionally would hide the day the insert starts working.
3. **A line is sent four fields** — `QuoteId`, `Product2Id`, `PricebookEntryId`, `Quantity`. `ListPrice`
   and `ProductSellingModelId` are filled from the entry on insert; the tool never sends the model.
   `ServiceDate`/`StartDate` are set too: nillable on the line, but the Order later requires them. An
   `Evergreen` line gets `PeriodBoundary = Anniversary`, quoted from the platform's own refusal.
4. **One product on N locations is N lines**, one per `QuoteLineItemRecipient` — what the UI produces.
5. **A `PATCH` answers `204` with no body**; the connection returns `null` for it.

## Pricing — one synchronous call, then read the org back

An insert leaves `UnitPrice`, `NetUnitPrice`, `NetTotalPrice` and `TotalPrice` empty; the grid's
"Instant Pricing" badge is the grid calling a pricing service, not a trigger. Two routes were measured
to their ends (`products.ts`):

- `buildContext` + `runSalesforcePricing` computes prices and cannot persist them: those fields are
  `updateable = false` on `QuoteLineItem`, so no context mapping lands them.
- **`RevSalesTrxn.PlaceSalesTransactionExecutor`**, the published Apex API behind *Reprice All*, is what
  `priceQuote` calls: graph `updateQuote`, the Quote as a `PATCH` whose id goes in the `RecordResource`
  constructor (not in `fieldValues`), `PricingPreferenceEnum.Force`, `ConfigurationExecutionEnum.Skip`.
  No pricing-procedure name is needed; the platform resolves it from the transaction.

It runs as anonymous Apex and returns synchronously — the tool polls no pricing status. A response with
`isSuccess != true` is thrown explicitly, because it is not an Apex exception and would otherwise read as
a priced quote; step 5's `verify` then reports it as a finding. (The Connect REST
`sales-transaction/actions/place` resource also exists on the platform; this tool does not call it.)

Results are read back by SOQL over the Quote's children, never from a response (`verifyProducts`):
line count, a price on every line (`UnitPrice != null` — zero is a legitimate price), the chosen selling
model, and `ValidationResult` — anything but `Success` fails, because a line missing a required attribute
lands flagged while every price check passes. A `Discount` set at insert is judged by its effect, net
below list, never by reading the field back.

**Pricing goes stale.** An update to a priced line invalidates it, and `createOrderFromQuote` then refuses
with *"the prices aren't updated. Click Reprice All"*. So step 11 re-prices before ordering
(`steps/standard.ts`) — the UI's own remedy for a state stale by design, not a retry of a flaky call.

## Bundles — the line count depends on the door

An API insert of a bundle creates exactly ONE line; nothing adds its components. They arrive only through
the UI Configure panel, which adds the bundle plus each component that is both `IsDefaultComponent` and
`IsComponentRequired` — counted from the captured `ProductRelatedComponent` rows (`select-products.ts`).
So `verifyProducts` is told which door placed the lines (`placedVia: "insert" | "configure"`) rather than
inferring it from the lines it is checking.

## After the quote

Sync is one field, `Opportunity.SyncedQuoteId` (`sync.ts`). The Order is the standard action
`createOrderFromQuote` (`orders.ts`); fulfillment is `submitSalesTransaction`, synchronous
(`fulfillment.ts`). Ids an action returns are recorded at once; rows it creates without naming
(`OrderItem`, `FulfillmentStep`, `Asset`) are adopted by querying their parent while it exists. The one
thing polled is assetization (`assets.ts`), and a timeout is reported as a timeout.

## Cleanup — by recorded Id, in reverse creation order

`cleanupRun` (`cleanup.ts`) deletes exactly what the ledger recorded, newest first — children before
parents for free, since a child cannot be created before its parent. Each record gets its own delete;
nothing relies on a cascade. Two refinements, both measured:

- A dependency the schema cannot see — the plan's string pointer at its Order — refuses once, so the
  loop repeats while a pass makes progress.
- An Activated Order makes its whole chain undeletable, the Account included. Step 12's teardown reverts
  it to Draft; on the recovery path cleanup tries that unlock once, on an Order it recorded.

A REST DELETE is a soft delete; `presence()` tells gone from recycle bin, and there is no hard delete, by
decision. An Account is never deleted while an `Order` (or a `FulfillmentOrder`, where the object exists)
hangs off it — deleting it would cascade a Draft one, including one the run did not create; the check
fails closed (`accountDeleteBlocker`, `cleanup.ts`).

## Known gap

**`TermDefined` is recognised, not exercised.** Selection treats it as recurring when the model carries a
pricing term unit (`isRecurring`, `select-products.ts`), but `placeProducts` sends no term field — `SubscriptionTerm` appears nowhere in `base/`. Whether a line is accepted that way,
and what `EndDate` the platform derives, has not been measured by this tool; treat the first `TermDefined`
run on any org as unverified.
