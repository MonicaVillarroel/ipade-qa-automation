# Actions: promotions on a quote line (sample)

In [promotions.ts](promotions.ts). A sample learned on another Revenue Cloud org, walked there by hand first as a QA
sales rep, then again as the connected admin, which is what the findings below state.

| Action | Does |
|---|---|
| `openLinePromotions(run, productName)` | Opens the line's side panel, its Promotions tab; returns the eligible promotions and whether each switch is on. |
| `setPromotion(run, { quoteId, productName, promotion, on })` | Switches one promotion on or off, saves, and waits on the data. Outcome: `changed`, `not-offered`, `already`, `not-saved`. Throws when the panel does not open after one retry. |
| `outcomeOf(change)` | The org's answer to a `setPromotion` call: on the line or not (from the data), offered or not, and its words for a check. Throws on a page that shows what the data does not hold. |
| `requireOff(change)` | After a removal that only prepares the next case: throws unless the data holds the promotion off. |
| `promotionsOn(state, lineId)` | Names of the promotions the data holds for a line. |
| `promotionCards(run)` | What the open panel shows per eligible promotion: switch, "Discount:", "Duration of Reward:". `setPromotion` returns it as `cards`. |
| `addSecondPromotion(run, { quoteId, productName, second })` | On a line that has one promotion on: switches a second on, Save, reads the switches on the same page and after a refresh, and the data. |
| `typePromoCode(run, { quoteId, productName, code })` | Types a code into *Add a Promo Code*, presses Add, returns the panel's answer and the data. |

## How

Lines tab → the product's link opens a side panel (Details, Attributes, Promotions) → **the last** tab called
"Promotions" (the quote has its own tab of that name) → *Eligible Promotions (N)* lists one region per
promotion with a switch → click the switch's visible part (`.slds-checkbox_faux`; the input is hidden) →
*Save* → wait until `QuoteLinePriceAdjustment` holds (or no longer holds) the promotion and pricing is complete.

What an applied promotion looks like in the data: a `QuoteLinePriceAdjustment` with
`AdjustmentSource = Promotion`, `PriceAdjustmentCause.Name` = the promotion, `AdjustmentType`
`AdjustmentAmount` or `AdjustmentPercentage`, `AdjustmentValue` = the design's discount; the line's
`NetUnitPrice` and `TotalAdjustmentAmount` follow.

## What a caller does with each outcome of `setPromotion`

An earlier version returned a `panel-error` outcome with the line's state from before the act, and a check that the
promotion is *not* on the line passed although nothing had been tried. That is why a panel that does not open throws.

| Outcome | What it means | What a caller does |
|---|---|---|
| `changed` | The switch was pressed, Save, and the data holds the asked state. | Judge it: supports both "applied" and "taken off". |
| `not-saved` | The switch was pressed, Save, and the data did not change: read after the page went quiet (`run.quiet`, a strict wait of up to a minute), from the data read again after that wait. A page that never goes quiet throws instead. | The org's answer (it refused or ignored the save). Supports "is not applied"; fails "is applied". On a removal that only prepares the next case, `requireOff` throws. |
| `not-offered` | The panel does not list the promotion; nothing was pressed. | The org's answer: it does not offer the promotion on this line. Supports "is not applied" (say "not offered" in the check's actual value, `outcomeOf(…).result` does); fails "is applied". |
| `already` | The fresh panel showed the switch in the asked state; nothing was pressed. | `outcomeOf` reads the data: if it agrees, the state is the org's and can be judged; if not, it throws (the page, not the org). |
| *(throws)* | The Promotions panel did not open twice (a `PanelError` for the page's own error dialog), or Save never appeared twice. | Nothing: let it throw. The step fails and the run stops; no check is judged. |

Rules for a script: judge an attempt with `outcomeOf(change)` (its `on` comes from the data, its `result` names
how the org answered); never treat "the promotion is not on the line" as a pass without an attempt behind it;
after a removal that sets up the next case, call `requireOff(change)`. `addSecondPromotion` and `typePromoCode`
have no outcome: they throw when the panel does not open, or when the page has not gone quiet a minute after Save
or Add, and return what the page and the data hold after that wait.

## Found on the org it was learned on (as the admin)

- **The panel lists only promotions in the quote's currency** and only for the line's product, each with its
  discount ("USD 5", "100%") and, when it has one, "Duration of Reward: N Months".
- **A line whose product has no price in the quote's currency gets "Eligible Promotions (0)".**
- **The page's success toast proves nothing.** Switching on a second promotion on a line that has one showed
  "Quote … was updated" and left both switches on; after a refresh one was on; the data kept the first all along.
  `setPromotion` reports a save that changed nothing as `not-saved`; `addSecondPromotion` walks this case on purpose.
- **An applied promotion carries its coupon**: `QuoteLinePriceAdjustment.CouponCode` holds the promotion's
  coupon code after the switch is used.
- **What *Add a Promo Code* answers, read from its calls**: a promotion code (`Promotion.PromotionCode`) or an
  unknown code goes to the server (`validateCoupons` → `CouponInvalid`) → "This promo code isn't valid. Check the
  code and try again."; the coupon of another product's or another currency's promotion goes to the server
  (`CartDoesNotQualify`) → "Enter a promo code that is eligible for this line item."; the coupon of a promotion
  **already listed for the line** is refused by the page itself with the same "eligible" message and no server
  call. Read the calls on your org too: whether a code applies depends on its promotions and features.
- **A seller needs read access to the promotion records**: Promotion, Coupon, PromotionExecutionEvalGrp and
  PromotionExecEvalGrpItem. Without it the panel shows "Sorry to interrupt" (`getPromotionDetails` fails). Read the
  sharing of these objects in your org before a seller's test.
- **A custom field may run one save late.** Example (invented): an org might have a field `<Your first promotion
  field>` on `QuoteLineItem` that its own flow fills with the name of the first applied promotion; a flow on the
  line's save that reads the adjustments of the save before leaves it empty while the promotion is on and fills it
  after it is taken off. If your org has such a field, re-read it after a second save before judging it.
- A promotion with a duration (free trial, time-bound) left no end date on the adjustment
  (`AdjEffectiveEndDateTime`, `AdjCommitmentEndDateTime` empty).
