# Actions: the whole-quote discount, the quote document, the sync (sample)

In [quote-extras.ts](quote-extras.ts). A sample learned on another Revenue Cloud org, walked there by hand as the
connected admin. Custom tabs and buttons of that org are left out.

| Action | Does |
|---|---|
| `applyHeaderDiscount(run, { quoteId, percent, expectTotal })` | *Manage Header Adjustment* → *Percentage* → the value → *Apply*; waits for the expected grand total. |
| `generateQuoteDocument(run, { quoteId, menuItem, generateButton, answer? })` | More actions → `menuItem` → `generateButton`; waits for the file on the quote and ledgers it. |
| `startSync(run, { quoteId, opportunityId })` | *Start Sync* → *Continue*; waits for the opportunity's products. |
| `filesOf(run, recordId)` | The files attached to a record. |

## Placeholders

- Document generation is usually an org's own build, so `generateQuoteDocument` takes its labels as parameters.
  Example (invented): a menu item `<Your document action>`, a button `<Your generate button>`, and an answer matched
  by `answer: /<Your confirmation text>/`. Walk your org's and pass its labels. Read first what it starts (a document
  service outside the org?).

## Found on the org it was learned on

- *Manage Header Adjustment*: with Adjustment Type *Percentage* the box "Adjustment Distribution Logic" is greyed;
  only the value is typed. A header discount of 5 % took each line's net price down by 5 %. It is not
  a `QuoteLinePriceAdjustment` row. The page answered "The prices were refreshed and the configuration was
  validated".
- The quote's header held Browse Catalogs, Submit Quote for Approval (Create Order once Approved), Start Sync and
  Edit; the rest depends on the org's layout.
- A generated document arrives on the quote as a file (`ContentDocumentLink`) some seconds after the press:
  `generateQuoteDocument` waits for it.
- *Start Sync* asks first ("you'll replace all opportunity products with the quote line items"); after *Continue*
  the opportunity gets the price book, one product per line at the line's net total, and the quote's total as its
  amount. The opportunity's products go with the opportunity when it is deleted.
- After some quote actions the quote page shows the yellow banner "The prices aren't up to date or the validation
  isn't complete. Refresh" (see [order.md](order.md)).
