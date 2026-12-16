# Actions: a quote's lines on screen (sample)

In [quote-lines.ts](quote-lines.ts). A sample learned on another Revenue Cloud org, walked there by hand as a sales
rep and as the admin. Walk it on your own org before a test uses it.

| Action | Does |
|---|---|
| `openQuote(run, quoteId)` | Opens the quote's record page and waits for its Lines tab. |
| `addProduct(run, { quoteId, productCode, quantity })` | Adds a product through **Browse Catalogs** and waits until the line exists and is priced. |
| `setQuantity(run, { quoteId, productName, quantity })` | Changes a line's quantity in the Lines grid. |
| `quoteState(run, quoteId, keepAs?)` | Quote, lines and price adjustments as the org holds them. With `keepAs` the queries are kept as evidence. |
| `waitForQuote(run, quoteId, done)` | Polls the org until `done(state)`. |
| `screenMessages(run)` | Toasts and alerts on the page. |

## How

**Add a product.** *Browse Catalogs* → combobox *Catalog* → the product's catalog → searchbox *Search for
products* (the product's name, read from the org by its code) → the list item's *Increase Quantity* →
`button[name="Add"]` → wait for the line and `Quote.CalculationStatus = CompletedWithPricing` → *Cancel and close*.
The new line goes into the ledger.

**When Add fails after the press**: if the wait, a query, a screenshot or a stop breaks the action before the new
line is ledgered, the kit (`run.saving`) looks up the line of that product code on that quote that was not there
before, made by the browser's user since the press, and ledgers it; the step still fails with its own error. A lookup
that fails is logged as `RECORDS MAY BE LEFT IN THE ORG` and the cleanup line reads INCOMPLETE. A lookup that finds
nothing is not proof that nothing was saved: only the org's refusal toast still on the page (read with
`screenMessages`, nothing pressed) counts as evidence, and the run stays clean. Without it the log says
`SAVE NOT CONFIRMED EITHER WAY` and the cleanup line reads INCOMPLETE with the line to look for. A refusal that the
action waits out normally (no line within 90 s) is not a failure of the save: `addProduct` returns `added: false`.

**Change a quantity.** Double-click the Quantity cell (by its place on the screen: a locator click on the cell
times out, the grid covers it) → select all, type, Enter → *Save*. Instant Pricing re-prices the quote.

## Why this way

The data is the end sign of every act: a toast says "Quote … was updated" whether or not anything changed
(see promotions.md), so each action waits on a query, not on the page.

## Placeholders

- `refusal` of `addProduct`: the words of the org's refusal toast. The default matches the standard "Your quote
  was not updated" toast; when your org refuses with a validation rule of its own, pass a pattern for its words.
  Example (invented): `/not updated|<your rule's words>/i`.

## Found on the org it was learned on

- A product with **no price in the quote's currency is added at 0** and the page says nothing. Check
  `ListPrice > 0` after adding.
- A seller's profile may not allow pricing through the API (anonymous Apex refused) while the same pricing works on
  screen.
