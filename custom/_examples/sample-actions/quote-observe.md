# Readers: what the org holds after each stage of a new customer's quote (sample)

In [quote-observe.ts](quote-observe.ts). A sample written on another Revenue Cloud org. Read-only; each returns
`run.observe(...)` in the shape of `kit/observe.ts` (version 1) and keeps every query as evidence under a fixed name
(`Q`), so the required assertions of a test can name them.

| Reader | Stage | Reads |
|---|---|---|
| `observeCustomer(run, made, door)` | customer | Account (Name, the country field), its child accounts, Contact, Opportunity (record type) |
| `observeQuote(run, quoteId, door)` | quote | QuoteNumber, CurrencyIsoCode, Pricebook2.Name, Status |
| `observeLines(run, quoteId, door, { absent, shown, offered })` | lines | every QuoteLineItem: product, quantity, entry, list and net unit price, selling model, bundle root (`ParentQuoteLineItem`), discount; its attributes (`QuoteLineItemAttribute`, by the lines' Ids); promotions (`QuoteLinePriceAdjustment` with source Promotion, by name). On the screen door it also records `offered`, given by the script from what Browse Catalogs showed when each product was looked for |
| `observePrice(run, quoteId, door, { refused })` | price | CalculationStatus, GrandTotal, how many lines carry a net unit price |

## Placeholders

- `Example_Country__c` on Account: an invented name for a custom country field. Use your org's field (or a
  standard address field such as `BillingCountry`), or read null.
- Child accounts: some orgs make child accounts with a new customer (example (invented): `<N>` site accounts per
  customer). The observation's `locationAccounts` counts them; it is 0 when your org makes none.

## Decisions

- `unitPrice` is the line's **NetUnitPrice**: what the customer pays per unit after adjustments. Without a discount
  or promotion it equals the list price; a bundle's included component reads 0 (its ListPrice and UnitPrice keep the
  component's price).
- `offered`: `{ "<code>": true }` when Browse Catalogs listed the product (added or not), `false` when its search
  answered "No results found". A product never looked for (in no catalog category) has no key, and nothing is recorded
  on the API door: the kit's stage check then says "not recorded" instead of judging (`kit/stage-checks.ts`,
  `observation.offered`).
- A record not found is read as empty (`null`), never filled in; a failed query throws and stops the run.
- `promotions` are the names of the promotions on a line, not their codes.

## Found on the org it was learned on

- A new quote was `Status = Draft`, `CalculationStatus = NotStarted`, total 0; after a product was added and priced,
  `CompletedWithPricing`.
- On `QuoteLineItemAttribute` an `IN` over a relationship path returned rows of other products: the reader filters by
  the lines' own Ids.
