# Action: a manual discount on a quote line (sample)

`setLineDiscount(run, { quoteId, productName, type, value, expectNet })` in [line-discount.ts](line-discount.ts).
A sample learned on another Revenue Cloud org, walked there by hand as the connected admin.

## How

Lines tab → double-click the line's **Adjustment Type** cell (where the line's name and the column's header cross:
the grid's cells time out as locators) → combobox "Select an Option" → *Discount (Amount)* or *Discount
(Percentage)* → the value box opens in the same cell → type the value → Enter → *Save* at the bottom of the grid →
wait until the line's `NetUnitPrice` is the caller's expected net and the quote is `CompletedWithPricing`.

## Found on the org it was learned on

- The two types offered were *Discount (Amount)* and *Discount (Percentage)*; no price override in this cell.
- A manual discount is not a `QuoteLinePriceAdjustment` row: the line holds it (Adjustment Type, Total Adjustment
  Amount −8, Net Unit Price 12 for list 20). The quote's grand total follows.
- Instant Pricing re-prices on Save in a few seconds.
