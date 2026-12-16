# Action: show an opportunity's price book on screen (sample)

`showOpportunityPriceBook(run, { opportunityId, about })` in [opportunity-price-book.ts](opportunity-price-book.ts).
Only the standard Opportunity Products related list.

## How

Opens `/lightning/r/Opportunity/<id>/related/OpportunityLineItems/view`. The list's title is "Products (<price book>)",
or "Products" alone when the opportunity has no price book. The title is boxed for the screenshot; nothing is pressed.

## Why

When neither the quote's layout nor the opportunity's shows a Price Book field, a check of "which price book did
this customer's quote land in" has no page to show it except this list. Read the
quote's `Pricebook2.Name` through the API as well, and give both in the report: the page for what a user sees, the
query for what the org holds.

## Found on the org it was learned on

- A new customer's opportunity had no price book until a product was added or the quote was synced, while its
  quote already had one (example (invented): an org that sets the quote's price book by its own rule, say by
  currency). The list then reads "Products" alone. Read the quote too.
