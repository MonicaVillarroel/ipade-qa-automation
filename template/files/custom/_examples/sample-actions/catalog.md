# Actions: the product browser of a quote, Browse Catalogs (sample)

In [catalog.ts](catalog.ts). A sample learned on another Revenue Cloud org, walked there by hand as the connected
admin. Adding a product that is expected to be saved is `addProduct` in [quote-lines.ts](quote-lines.ts).

| Action | Does |
|---|---|
| `openCatalog(run, quoteId)` | Opens the quote and its product browser. |
| `searchCatalog(run, { catalog, name, label?, expectListed? })` | Picks the catalog, searches the name, says whether a product of exactly that name is listed. Adds nothing. One screenshot per search. |
| `tryAddFromCatalog(run, { quoteId, catalog, name })` | Searches and presses Add; returns whether a line appeared and what the page said. For a product the org should refuse. |
| `closeCatalog(run)` | *Cancel and close*. |

## Placeholders

- `refusal` of `tryAddFromCatalog`: the default matches the standard "Your quote was not updated" toast. When your
  org refuses with a validation rule of its own, pass a pattern for its words. Example (invented):
  `/not updated|<your rule's words>/i`.

## Found on the org it was learned on

- **The list shows names and prices, no product code**, and names can repeat (example (invented): a current and a
  legacy product both called `<Product Name>`). Look a product up only by a name that is unique among the products
  of the catalogs (`ProductCategoryProduct`), and check that in the script.
- **The list does not apply validation rules.** A product that a validation rule on `QuoteLineItem` refuses is still
  listed with its Add button; Add then gives a toast "Your quote was not updated. …", no line, and the quote's
  `CalculationStatus` is `SaveFailedOrIncomplete` until the next good save.
- A Login As from the same browser session signs the session out for a moment: a product "not listed" at that moment
  is not the page's answer.
