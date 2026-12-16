# The regression model — what a Revenue Cloud baseline freezes, and why

A price check alone says *"something broke."* A regression suite worth running says
*"which change broke it."* So a baseline freezes both what the org **declares** (catalog,
structure, attributes, qualification) and what it **computed** (the priced cart) — because
the declared side is where the cause lives, and the computed side is only the symptom.

Field surfaces below were read from live orgs at R262/v67, not from documentation.

## The six dimensions

| # | Dimension | Frozen from | Why it can break a test |
|---|---|---|---|
| 1 | **product** | `Product2`: code, name, `IsActive`, family, class | A deactivated or renamed product fails a test that has nothing to do with pricing |
| 2 | **pricing** | `PricebookEntry` per product: `UnitPrice`, selling model + `PricingTerm`, currency, pricebook — **and** the priced cart read back: per-line `NetUnitPrice`/`TotalPrice`/quantity, quote totals | The headline regression: a price moved |
| 3 | **structure** | `ProductRelatedComponent`: child code, `Quantity`, `MinQuantity`, `MaxQuantity`, `IsComponentRequired`, `IsDefaultComponent`, `IsQuantityEditable`, **`DoesBundlePriceIncludeChild`**, `QuantityScaleMethod`, `Sequence`, group · `ProductComponentGroup`: `Code`, **`MinBundleComponents`/`MaxBundleComponents`** | A bundle can change total without a single price changing — flip `DoesBundlePriceIncludeChild` and the child stops rolling up. Group min/max changes which configurations are even valid |
| 4 | **attributes** | `ProductAttributeDefinition`: name, `IsRequired`, `IsHidden`, `IsReadOnly`, `DefaultValue`, **`IsPriceImpacting`**, `MinimumValue`/`MaximumValue`/`StepValue`, `DisplayType`, `Status`, `Sequence` · plus `QuoteLineItemAttribute` (`AttributeName`, `AttributeValue`, `IsPriceImpacting`) — what the line actually received | A default value change silently reprices. `IsRequired` flipping breaks configuration. `IsPriceImpacting` tells you whether an attribute diff can even explain a price diff |
| 5 | **qualification** | `ProductQualification`: `IsQualified`, `EffectiveFromDate`, `EffectiveToDate`, product / root / parent | Eligibility decides whether the product may be sold at all — and it is **date-effective**, so see the time rule below |
| 6 | **adjustments** | `PriceAdjustmentSchedule` / `PriceAdjustmentTier`, attribute-based adjustment rules | A discount schedule change moves the net price while the list price is untouched |

**Measured availability differs per org, and that is the normal case.** One live customer
sandbox had bundles (20 components / 10 groups) and **zero** attributes, qualification, or
quote-line attributes; our demo org had all of it (55 attribute definitions, 5
qualifications, 155 line attributes, 9 adjustment rules). A baseline must therefore treat a
whole missing dimension the way it treats a missing field: **INFO — not comparable** —
never a diff.

## The runtime layer — because a price can match FOR THE WRONG REASON

The six dimensions above are what the org **declares** plus what it **charged**. Neither
proves the engine did what it should. One rule stops firing while another compensates: the
catalog diff is silent, the price check is green, and the configuration has already moved.

So a seventh dimension freezes what the engine **did**. Verified live — `QuoteLineItem`
returns **101 fields of which 44 carry a value**, so the rule is not "read everything" but
**would a diff on this field change what someone does next?**

| Kept | Answers |
|---|---|
| `netUnitPrice` · `totalPrice` · `quantity` | what was charged — the verdict |
| **`listPrice`** | **splits the two root causes of a price move.** list moved → the catalog changed; list held but net moved → a **rule** changed. Without both, every price diff needs a manual investigation |
| **`totalAdjustmentAmount`** | how much the rules moved it. Zero → non-zero means a rule woke up |
| **`priceWaterfallIdentifier`** | same price, different chain |
| `sellingModelType` · `pricingTermCount` · `subscriptionTermUnit` · `billingFrequency` | what the platform **derived**. `pricingTermCount` is where "EndDate wins the pricing math over SubscriptionTerm" becomes visible, and a silently coerced term unit shows up nowhere else |
| `validationResult` | the engine's own verdict on the line |
| **Dropped** | `SortOrder`, `LineNumber`, `Visibility`, `AggregatedQuantity`, `RevenueCloudPackagingFlag`, the date/time trio — populated, but a diff tells nobody anything |
| **Excluded outright** | every `…__c` field. A live run surfaced a customer's custom field; a shipped tool must never bake one into a report or a baseline, and `FIELDS(ALL)` would drag them all in |

Three objects carry the evidence a price cannot:

- **`QuoteLinePriceAdjustment`** — *which* rule fired: `AdjustmentSource`, `AdjustmentType`,
  `AdjustmentValue`, `Priority` (order matters — combining a percentage and an amount is
  order-dependent), and whether a `PriceAdjustmentCauseId` links it to its cause.
  **Zero applied is itself a fact worth freezing:** zero → one means a rule woke up.
- **`QuoteLineRelationship`** — the platform's **own link** from a cart line back to the
  catalog component (`ProductRelatedComponentId`), plus `IsPriceInclusive`, which pairs
  directly with the catalog's `DoesBundlePriceIncludeChild`. So expansion is asserted
  **per component**, not by counting lines.
- **`PricingProcessExecution` / `PricingApiExecution`** — `Status` per step. Catches
  *"the price did not change because the procedure silently did not run"*, which is
  invisible in the price **and** in `CalculationStatus` (that one is about the quote, not
  the procedure). Scoping caveat, measured: `ReferenceKey` is **null** on this platform, so
  there is no join to the quote — it is scoped by the run's time window and grouped by
  `ExecutionKey`, and the report says so rather than implying a precise join.

**Availability is org-dependent, exactly like the declared dimensions.** Measured: a thin
customer sandbox returns **zero rows from all three** while a configured org returns
adjustments, 3 relationship links for a 3-component bundle, and a 6-step engine log. Absent
is recorded, never invented.

### Coverage is TWO-dimensional, and conflating the axes misleads

| Axis | Cost to grow |
|---|---|
| **products / scenarios** | expensive — a quote plus cleanup per scenario |
| **signals per run** | nearly free — the same runs, a few more SOQL reads, **zero new DML** |

So the order of work is: widen the signals read from the runs you already do, then widen the
scenarios. The reverse pays for every `place` while still discarding most of what it returns.
Quoting "3 % coverage" without naming which axis is a misleading number.

## The five rules that decide whether this works at all

### 1. Volatile values must be normalised, or every run is a false regression

Freezing anything derived from *now* or from *this run* produces a diff on the next run,
and a suite that cries wolf daily gets switched off. **Excluded from every dimension:**

- record ids that are per-run — quote, line, account (`pbeId` is the **key**, not a value)
- `StartDate` / `EndDate` — the platform derives them from today (`start + term − 1 day`),
  so they move daily. Freeze the **term** (count + unit); never the dates
- `Name` fields we generate dynamically (`Test_API_CPQ_*`), and every timestamp
- `MayEdit`, `IsLocked` — permission- and session-dependent, not configuration
- `CreatedDate` / `LastModifiedDate` and friends

### 2. Match by key, never by position

Line order is not guaranteed. A bundle line matches on its **path** —
`parentCode > childCode` — plus its `pbeId`; a top-level line on `pbeId`. Comparing arrays
by index turns a reordering into a wall of phantom diffs.

### 3. A scenario is its INPUT, not just its product

The same `pbeId` priced with different quantity, term, or attribute values is a **different
scenario** and deserves its own baseline entry. So the entry key is a hash of the input —
`pbeId` + quantity + term + sorted attribute values + bundle selections — and the input is
stored verbatim, because a baseline you cannot replay is a number without provenance.

### 4. Money compares with a stated tolerance

Values round-trip through JSON and pricing engines carry more decimals than they display.
Compare with an explicit epsilon (`0.005`) rather than `===`, and record the epsilon in the
baseline so a later reader knows what "equal" meant.

### 5. Time-dependent dimensions need a reason, not just a diff

`ProductQualification` carries `EffectiveFromDate`/`EffectiveToDate`. A qualification that
was effective at capture and is not effective now has changed **without anyone editing
anything**. That diff is expected, so the comparison evaluates the effective window against
the run date and labels a date-driven change **INFO with the explanation** — while a
`IsQualified` flip *inside* an unchanged window stays a FAIL. Reporting the first as a
defect trains people to ignore the second.

## Diff severity — per dimension, decided once

| Change | Verdict |
|---|---|
| price, net price, or quote total moved | **FAIL** — the regression this exists to catch |
| bundle child added/removed · quantity, min/max, required, default, or **price-inclusion** changed | **FAIL** — behaviour changed |
| component-group min/max changed | **FAIL** |
| attribute definition changed **and** `IsPriceImpacting` | **FAIL** |
| attribute definition changed and not price-impacting (help text, sequence, display) | **INFO** — a change, not a defect |
| `IsQualified` flipped inside an unchanged effective window | **FAIL** |
| qualification changed because an effective date passed | **INFO** + the dates |
| adjustment schedule or tier changed | **FAIL** |
| product `IsActive` false, or the product is gone | **FAIL** — and say the test could not run, not that pricing broke |
| a dimension present in the baseline and absent on this org | **INFO — not comparable** |
| a dimension absent in the baseline and present now | **INFO — new dimension, re-capture to cover it** |
| `apiVersion` / release differs | **INFO** stamped on the report (never a silent pass) |

**INFO is never a disguised pass.** The success rate excludes INFO rows and renders `—`
when nothing was comparable, exactly as it does for a missing baseline.

## What the report gains

No new layout — the frozen format already groups the validations table by category, allows
config-card rows, and sanctions an optional **Prices** extension. Four additions, each
answering a question the report could not previously answer:

| Added | The question it answers |
|---|---|
| **Price Build-up** — per line: list → adjustment → net → qty → total → term/billing | *Why* is the number what it is, and did the catalog or a rule move it |
| **Applied Pricing Rules** — source · type · value · amount · priority · cause-linked | *Which* rule fired. **"None applied" renders explicitly**, because omitting the section would make "no rules fired" indistinguishable from "we did not look" |
| **Bundle Expansion** — parent · component · role · price-inclusive · linked-to-catalog-component | Did every expected component expand, with the same price-inclusion — structurally, not by counting lines |
| **Pricing engine** (a Configuration row) | Did the procedure actually run. `⚠ N non-Success step(s) — the price may be untouched rather than correct` |

Plus, for a baseline run:

- validations **grouped by dimension** (pricing · structure · attributes · qualification ·
  adjustments), each row `field | expected (baseline) | actual | status`
- the `Expected` column header names the source — `Expected (baseline)` once a real
  baseline exists, `Expected (price book)` for a consistency check
- config rows: **Compared against**, baseline captured **when / by whom**, baseline
  `apiVersion` vs the org's now
- an explicit **coverage line**: which dimensions were compared and which were skipped with
  the reason. A report that silently compares two of six dimensions reads exactly like one
  that compared all six

## Storage

Baselines live in the engagement, beside the org they describe — never inside the tool:

```
custom/{client}/baselines/{org}/catalog/{label}.json          promoted from a CAPTURE  (fromCapture)
custom/{client}/baselines/{org}/priced/{label}.json           promoted from a RUN      (fromRun)
custom/{client}/baselines/{org}/{kind}/archive/{label}-{YYYYMMDD-HHMMSS}.json   what a re-freeze replaced
```

Both carry `label`, `org`, `release`, their provenance id, `frozenAt` and `frozenBy`; a priced baseline
adds `epsilon`, `currency` and the price book by name. Provenance is mandatory — a baseline that cannot
say which capture or run it was frozen from cannot be explained to a client and is refused by `freeze`.
The kind is DERIVED from the source (`--from-run` or not), never declared, so the path cannot contradict
the file. `frozenBy` prints on the report, so a baseline one person froze cannot pose as an agreed one.

[`DATA-LAYOUT.md` §2](../DATA-LAYOUT.md) is authoritative for the paths and the shapes
(`CatalogBaseline` / `PricedBaseline` in `rlm-contracts/src/baseline.ts`); this section only states
what the regression model relies on.
