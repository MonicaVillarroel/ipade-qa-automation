# Actions: a change (amendment, cancellation) quote from a customer's assets (sample)

`amendAssets(run, { accountId, assets })` in [assets.ts](assets.ts); `changeAssets(run, { accountId, assets, action,
date })` and `dialogDate(iso, addDays?)` in [asset-changes.ts](asset-changes.ts). A sample learned on another Revenue
Cloud org, walked there by hand as the connected admin.

## How

Account page → tab **Assets** ("Managed Assets") → tick the assets → **Amend** (or **Cancel**) → dialog *Set
Amendment Date* / *Set Cancellation Date* (the field comes filled with today in the org's time zone; its date picker
can be open over the Submit button: a click on the dialog's heading shuts it) → **Submit** → the org opens a new
quote named "Amendment Quote" / "Cancellation Quote".

## Known gap of `amendAssets`

`amendAssets` ledgers the quote and its lines, **not the opportunity the org makes at the amendment's first save**
(see below). Each run of a test built on it left one opportunity behind on the customer it started from. Use
`changeAssets`, or ledger the quote's `OpportunityId` after its first save, before a test relies on it.

## Found on the org it was learned on

- The amendment quote opened with **no account and no opportunity** (`AccountId`, `OpportunityId` empty),
  `OriginalActionType = Amend`, the customer's price book, and one line per asset with `StartQuantity` = the asset's
  quantity and `Quantity` = 0. `Quantity` is the change: typing 1 gives `EndQuantity` = start + 1, typing -1
  start - 1 (`setQuantity` of quote-lines.ts takes both).
- **An amendment quote gets its customer and a new opportunity at its first save, not when it opens.** A cancellation
  quote has both from the start. `changeAssets` ledgers the opportunity it finds at opening.
- Nothing on the customer changes: the assets keep their quantity until an order is activated. Another person's test
  customer may be used to start from; it is never changed.
- **The date the dialog offers can be a day too early.** A new asset starts at 00:00 UTC of the order's day; the
  dialog offers "today" in the org's time zone. In the evening of a time zone west of UTC that is the day before the
  asset starts: *Amend → Submit* then made no quote and said nothing (the asset's row showed a small red "Error"
  mark). With the asset's start day typed, the quote opened in seconds. `changeAssets` always types its date.
- The two dialogs do not survive between two acts of a live session: open, type and submit in one act.
- Whether a change quote's order can be activated depends on the org's own rules (see [order.md](order.md)).
- **Cancel**: the cancellation quote (`OriginalActionType = Cancel`) has one line per asset with `Quantity` −1
  (start 1, end 0) and a negative total. Approved, its order was activated. Once the plan completed, the asset's `LifecycleEndDate` was the last second of the day before the
  cancellation date, and it got an `AssetAction` of type Cancel.
- **Cleanup**: an asset, with its actions and state periods, deletes by Id; so do the cancellation order, its plan,
  both change quotes and their opportunities.
- **The Assets grid changed during use**: its first column became "Product" (it was "Asset Name"), with Service,
  Billing and Shipping account columns, and a row's tick is named "Select Product Name : <name>" (it was "Select
  Asset Name : <name>"). `assetTick` takes either name.
