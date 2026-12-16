# Actions: a quote line's attributes on screen (sample)

In [line-attributes.ts](line-attributes.ts). A sample learned on another Revenue Cloud org, walked there by hand as the
connected admin.

| Action | Does |
|---|---|
| `lineAttributes(run, lineId)` | What the org holds: attribute code → label and value as stored (`QuoteLineItemAttribute`). Not kept as evidence. |
| `readLineAttributesShown(run, { quoteId, productName, section })` | Opens the quote, the line's side panel, Attributes → the attribute category `section`; returns label → text as the panel shows it, with a screenshot. |
| `setLineAttributes(run, { quoteId, lineId, productName, values })` | Types attribute values (label → value) in the product configurator and saves; waits until the org holds them. |

## How

**Read.** Lines tab → the line's name (a link) → the side panel opens (tabs Details, Attributes, Promotions) →
*Attributes* → the attribute category's section (closed at first) → each attribute is its label above its value.

**Change.** In the panel, on its *Attributes* tab, the header's wrench is the button *Configure* (on the Details tab the
header has an Edit pencil instead, and *Configure* is not there) → the configurator opens in a dialog: each numeric
attribute is a `spinbutton` named by its label, shown as money ("$1.00") → type the value → Tab → *Save & Exit* → back
on the quote. The end sign is the data: `QuoteLineItemAttribute.AttributeValue` holds the value (compared as numbers).

## Placeholders

- `section`: the name of your org's attribute category as the panel shows it (e.g. `<Your attribute category>`).
- The reader of the section assumes numeric values (a value line matches `^-?[\d.,$ ]+$`). Picklist or text
  attributes need another reader.

## Found on the org it was learned on

- A numeric attribute kept as text is stored in its own format: typed "2.00" was stored "2.0", and a default "1.50"
  became "1.5" on a new line. The panel shows the stored text; the configurator shows money ("$2.50"). Compare as
  numbers.
- A bundle's component line got the attribute rows too, empty.
- Whether an attribute changes the price is the catalog's set-up: with attributes that are not price-impacting the
  line's price stayed and the quote stayed `CompletedWithPricing`.
- On `QuoteLineItemAttribute` a filter `QuoteLineItem.Product2.ProductCode IN (…)` returned rows of other products
  (the same filter with `=` did not); filter by `QuoteLineItemId` or `QuoteLineItem.QuoteId = …`.
- With the configurator's Instant Pricing off, its summary shows "-" for prices until *Update Prices*. Not needed
  for attributes that do not change the price.
