# Actions: a promotion's set-up in Promotions & Offers (sample)

In [promotion-setup.ts](promotion-setup.ts). A sample learned on another Revenue Cloud org, walked there by hand as the
connected admin. Only the standard pages are kept; anything an org adds to a promotion of its own (custom objects
on the Eligibility tab, their flows) is left out of this sample.

| Action | Does |
|---|---|
| `openPromotionsApp(run)` | App Launcher → "Promotions & Offers"; waits for the console's New Promotion card. |
| `createDraftPromotion(run, { name, startDate, ruleLibrary })` | New Promotion: name, start date, rule library, Next. Ledgers the promotion; returns its Id, whether the data holds it active, the wizard's steps and the questions of its eligibility step. Leaves the wizard on "Define Promotion Eligibility". |
| `wizardToProductSearch(run, template)` | Next → the template → Next → "Product" in Product or Category. |
| `wizardSearchProducts(run, words)` | Types into the wizard's product search; returns what it lists (without the "Browse" row). |
| `wizardChooseProduct(run, code, name)` | Chooses a listed product; returns what Product Selling Model then offers. |
| `wizardBrowseCatalog(run, catalogCode, catalogName)` | Browse → the catalog → its product rows; closes the dialog without choosing. |
| `openEligibility(run, promotionId)` | The promotion's page, tab Eligibility; returns the titles of its lists in order. |
| `promotionProductLookup(run, words[])` | Promotion Products → Add: what the Product lookup offers for each word; Cancel. Saves nothing. |

## Found on the org it was learned on (as the admin)

- **The wizard saves the promotion at the first Next**, inactive, and says so in a toast. It asks for a rule
  library when an active one exists ("Select a rule library because there are active rule libraries…"); the org had
  one. A start date is required; the tests gave one far ahead and never activated, so the promotion could never be
  offered on a quote.
- **The wizard has no step for qualification rules.** Its steps: Enter Primary Information → Define
  Promotion Eligibility (sales channels, customers, coupons) → Select Promotion Template (one: "Get Discount +
  Rewards on X (Based on Selling Model)") → Configure Promotion Template → Review And Activate Promotion.
- **The wizard's product search filters what it loaded first**, the products in the order of their names. A product
  further down the alphabet was not found by typing: only "Browse" was listed. Browse → a catalog → Simple Products / Bundled Products lists that catalog's products.
- **A product with no selling model can be chosen in the wizard**; its Product Selling Model list then does not
  open, so the rule cannot be finished with it. The Product lookup of New Promotion Product (Eligibility tab →
  Promotion Products → Add) offers such a product too.
- The promotion's page opened by `run.recordPath` opens in the org's default sales app; the wizard and the console
  are in Promotions & Offers. Leaving the wizard by a navigation asks nothing.
