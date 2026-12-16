# Sample actions from a Revenue Cloud org

These are **examples**, not part of the tool. They were learned on **one** other Salesforce Revenue Cloud org, where
a model walked each scenario by hand in a live session and then wrote the action from the walk. They drive standard
Revenue Cloud pages (a quote's Lines grid, Browse Catalogs, the line's Promotions panel, Advanced Approvals, Create
Order, the orchestration plan, the account's Assets tab, Promotions & Offers).

What was done to make them neutral:

- **Names of that org were replaced or removed.** Its labels, custom fields and objects, its own buttons and forms,
  its product, price-book, promotion, group and flow names are gone. Where an action still needs one of them, it is
  a parameter the caller passes, or an invented placeholder that is obviously not real: `Example_…__c` for a custom
  field or object, text in angle brackets (`<Your contract action>`, `<TEST-PREFIX>`) for a label or a value.
- **Observations about that org's own build were cut or turned into invented examples.** What its custom forms,
  flows, validation rules, Apex, integrations and sharing did, its failures, its record counts and its measured
  timings are not reported as facts. Where the lesson is general, it stays as a sentence marked "Example
  (invented)", with made-up labels (for instance: a custom flow may apply a change one save late; order activation
  may start a callout to another system, so read what it starts before pressing).
- **What remains under "Found" is how standard Salesforce pages and objects behaved there.** Those are observations
  of one org on one release: they may differ on yours.

- **None of them is used by any test.** They are type-checked by `npm run type-check` (so they stay in step with
  the kit) and imported by nothing: the kit's client is another folder, and no command lists or runs anything here.
- **None of them is proven on any other org.** A label, a dialog, a toast or a timing that held there may not hold
  on yours: Lightning pages differ by release, by layout and by the org's own configuration.
- They also type-check when copied into an engagement's `actions/` folder as a set (they import each other relatively,
  and the kit as `@kit`, `@kit/observe`, `@kit/inputs`, `@rlm/...`).

## How to use one

1. Copy the action's `.ts` and `.md` (and the samples it imports: `marks.ts` and `quote-lines.ts` almost always) into
   `custom/<client>/actions/`.
2. Add `export * from "./<name>";` to `custom/<client>/actions/index.ts`, so the live session hands it to the walker.
3. Replace every placeholder with what **your** org shows, and pass your org's labels where the action takes them as
   parameters. The `.ts` header names them, and the `.md` has a "Placeholders" section. Placeholders look like
   `Example_…__c`, `<…>` in angle brackets, or a parameter the caller passes.
4. Walk it on your org in a live session (`npm run test:explore -- start <id>`, then `do` with the action, `look`
   at the page), one act at a time. Fix what your page does differently; write what you found into the action's
   `.md`, under "Found", and drop the findings of the other org that do not hold on yours.
5. Only then use it from a test (`import { … } from "@actions/<name>"`) and prove the test.

## The samples

| File | What it does, on which page | Standard | Placeholder or left to you |
|---|---|---|---|
| `marks.ts` | Helpers every action uses: a captioned screenshot with its subject boxed (`shotOf`), tick a hidden checkbox (`tick`), press a control by its place (`pressAt`). | Kit calls only. | Nothing. |
| `quote-lines.ts` | Quote record page: open it, add a product through **Browse Catalogs**, change a quantity in the **Lines** grid; read quote, lines and price adjustments; poll the data; read toasts. | Quote, QuoteLineItem, QuoteLinePriceAdjustment, ProductCategoryProduct, Browse Catalogs, Lines grid. | `refusal` of `addProduct`: your org's refusal words (the default matches the standard toast). |
| `catalog.ts` | **Browse Catalogs**: search a catalog by product name without adding; try an Add the org should refuse. | Browse Catalogs, the catalog combobox, the product list. | `refusal` of `tryAddFromCatalog`. Catalog and product names are parameters. |
| `line-discount.ts` | Lines grid: a manual discount on one line (Adjustment Type cell → Discount (Amount / Percentage) → value → Save). | The Lines grid, Instant Pricing. | Nothing; the discount types are the ones the standard grid offered there. |
| `line-attributes.ts` | The line's side panel → **Attributes**; the product configurator (**Configure** → **Save & Exit**). | QuoteLineItemAttribute, the line panel, the configurator. | `section`: your attribute category's name. Numeric attributes only. |
| `promotions.ts` | The line's side panel → **Promotions**: switch a promotion on or off, a second promotion, **Add a Promo Code**; judge the outcome from the data. | The Promotions panel, QuoteLinePriceAdjustment. | Nothing; promotion and product names are parameters. |
| `promotion-setup.ts` | **Promotions & Offers** app: New Promotion wizard as far as its product, the promotion's Eligibility tab, the Promotion Products lookup. | Promotion, the New Promotion wizard, rule library, Eligibility tab. | Rule library, template, catalog and product are parameters. |
| `quote-status.ts` | Quote path: **Mark as Current Status**; **Submit Quote for Approval** where the org is expected to refuse. | Quote path, the Submit dialog, ApprovalSubmission. | `refusal` / `answer`: your org's refusal words (the defaults are generic). |
| `approvals.ts` | **Submit Quote for Approval** with a comment (ledgers each ApprovalSubmission); the approver's decision in the **Work Guide** of the Approvals tab; closing open approvals before cleanup. | Advanced Approvals: ApprovalSubmission, ApprovalWorkItem, Work Guide, Review dialog. | `expectSubmissions` (how many your flows file); `<TEST-PREFIX>` in the cleanup comment. |
| `approval-chain.ts` | Approvals that come one after another: wait for a named step, decide it, wait for the next; decide from the work item's own page (**Review**). | ApprovalWorkItem, ApprovalChainName, Review dialog. | Chain names are parameters (your org's own approval steps). |
| `quote-extras.ts` | **Manage Header Adjustment** (percentage on the whole quote); a quote document from a menu item; **Start Sync**; the files of a record. | Header adjustment, Start Sync, OpportunityLineItem, ContentDocumentLink. | `generateQuoteDocument` takes your org's document action as parameters (menu item, button, answer). |
| `order.ts` | **Create Order** → *Create Single Order* → Finish (ledgers the order); the "prices aren't up to date" banner → Refresh; open an order. | Order, the Create Order dialog, the price banner. | Nothing. |
| `order-activate.ts` | Order path → **Mark Status as Complete**; the fulfilment plan's steps; complete a failed step by hand on the plan's page; Decomposition Details; the account's Assets tab; assets of a customer. | Order, FulfillmentPlan, FulfillmentStep, Asset, Decomposition Details, the orchestration plan page. | `Example_Integration_Log__c` with `Example_Status__c`, `Example_Message__c`, `Example_Type__c` and `<Your log type>`: an invented integration log (delete the block if yours has none). |
| `contract.ts` | Quote → your org's contract action (ledgers the contract); Contract → **Edit** → Status → Save; the contract's Assets tab. | Contract (standard fields), the record edit dialog. | `createContract` takes the menu item, the save button and a section heading as parameters. |
| `assets.ts` | Account → **Assets** → tick → **Amend** → keep the offered date → Submit: an amendment quote. | The Assets tab, Set Amendment Date, OriginalActionType. | Nothing. Known gap: it does not ledger the opportunity made at the first save (see `assets.md`). |
| `asset-changes.ts` | The same with **Amend** or **Cancel** and a date typed; ledgers the quote, its lines and its opportunity. | Set Amendment / Cancellation Date. | Nothing. |
| `quote-observe.ts` | Read-only readers of each stage (customer, quote, lines, price) in the shape of `kit/observe.ts`, every query kept as evidence. | Account, Contact, Opportunity, Quote, QuoteLineItem, QuoteLineItemAttribute, QuoteLinePriceAdjustment. | `Example_Country__c` on Account; the count of child accounts (0 when your org makes none). |
| `quote.ts` | A customer and quote through the API, by the engine's own flow (`executeRun`), records handed to the test's ledger before the flow starts. | Engine code only (`@rlm/run`, `@rlm/infra`). | The scenario names must exist in your `scenarios/index.ts`. |
| `opportunity-price-book.ts` | The opportunity's **Products** related list, whose title names its price book. | Opportunity Products related list. | Nothing. |

## Left out, and why

| Part of the source | Why it is not a sample |
|---|---|
| A customer wizard | It was the org's own Lightning component on a custom tab. Neutral, it would teach a page no other org has. Its one standard-page part is `opportunity-price-book.ts`. |
| Customer sites and their dialogs | The org's own components, flows and custom fields. Nothing in it is a standard Revenue Cloud page. |
| A custom tab of `quote-extras` | Custom fields behind a custom button. The rest of `quote-extras` is kept. |
| Agreement documents, signature and contract activation (of `contract`) | The org's own flows and an outside service. The rest of `contract` is kept. |
| Custom records of a promotion (of `promotion-setup`) | A custom object with its own flow. The standard Promotions & Offers half is kept. |
| The org's plan rules | Not an action: that org's own expectations. Your engagement writes its own from its own owners. |
