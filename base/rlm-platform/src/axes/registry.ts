// ══════════════════════════════════════════════════════════
// ── The axis registry — platform knowledge, not org facts ──
// ══════════════════════════════════════════════════════════
//
// Object API names, relationship paths and canonical key definitions are STANDARD Revenue
// Cloud schema — facts about the platform, which is exactly what tier-1 rlm-platform owns.
// Which axes an org actually HAS (LIVE/EMPTY/ABSENT), which fields exist, and every value
// are org facts and come from a capture, never from here (DATA-LAYOUT §0).
//
// One Row, one comparator: adding an axis is a row in AXES — the comparator, the baseline
// shape and the report do not change.
//
// ── Canonical keys are business-natural, never record Ids ──
//
// A record Id answers "how do I open this record". It cannot answer "is this the same row
// as last week", for two independent reasons, either of which is fatal:
//
//   1. Ids are re-minted by every data re-seed. A POC/demo org gets its catalog re-loaded;
//      afterwards the catalog can be byte-identical and every Id different, so a baseline
//      keyed on Ids reports 100% MISSING + 100% NEW. This kills the baseline on a SINGLE
//      org — no cross-org comparison required.
//   2. Ids are org-local, so `OrgProfile.isReference` — one org as the golden baseline for
//      the others — is unimplementable on Id keys.
//
// And a third, which is about the product rather than correctness: explaining the diff IS
// the deliverable. `PROD-1234|Monthly|Standard|USD` names the row that moved; a row of
// 18-character Ids names nothing.
//
// The Id is not discarded — it is kept beside the row for the job it is good at (the
// report's drill-through link, a follow-up API call) and excluded from comparison by
// `isAddressField`. `identity.json` in each capture resolves any Id back to its key.
//
// ── Every path below was read from `describe` against a live org, not typed from memory ──
//
// A dot path is written against the RELATIONSHIP name, which is NOT derivable from the
// field name — measured 2026-07-28: `ProductAttributeDefinition.ProductClassificationAttributeId`
// traverses as `ProductClassificationAttribute` while the object is called
// `ProductClassificationAttr`; `Product2.ExternalDataSourceId` has no relationship name at
// all. Guessing these produces a query that fails at run time, or worse, a key component
// that silently renders empty. `npm run keys:verify` re-checks every path against an org.
//
// Keys marked `keyUnproven` belong to axes that are EMPTY or ABSENT on every org measured
// so far: no row has ever exercised them. They are honest proposals, not verified keys, and
// the first capture that finds rows is what settles them.

import type { AxisDeclaration, AxisId, Dimension, KeyHealth, Surface } from "@rlm/contracts";

/**
 * Where a human goes to LOOK at this axis — the screen it belongs on.
 *
 * ── Why this is not `dimension` ──
 *
 * `dimension` answers "how bad is a change here" and feeds `SeverityPolicy`. It is deliberately
 * absent on axes the regression spec does not rule on, and an axis may have to be withheld from a
 * dimension ON PURPOSE — a newly captured object compared against a baseline frozen before it
 * existed emits one CRITICAL finding per row, all of them saying "this org grew a model". Deriving
 * the screen from `dimension` would mean that severity decision silently relocates whole tables
 * between two tabs the day it changes. Two questions, two fields.
 *
 * ── Why it is REQUIRED, and why that is the whole point ──
 *
 * An optional surface is an axis with no home, and an axis with no home is invisible on every
 * screen — the failure this platform already paid for once, when LIVE rating objects were captured
 * by nothing until the registry grew to cover them. Required makes `tsc` the gate: adding an axis
 * forces the decision instead of deferring it to whoever notices the gap later. Same argument as
 * `runShort` being required rather than defaulted.
 *
 * ── Not a client choice ──
 *
 * `CostBookEntry` belongs on a pricing screen in ANY RLM org, so this is platform knowledge like
 * `keyFields` beside it. There is deliberately no `SurfacePolicy` port: whether a surface has
 * anything to show is answered by the CAPTURE (all axes EMPTY → the screen says so and names what
 * was asked), never by a config that could hide a screen while the org has data behind it.
 */
export type { Surface } from "@rlm/contracts";

export interface AxisDef {
  id: AxisId;
  /** The sObject whose rows this axis captures; the probe COUNT()s it. */
  object: string;
  /** Supporting objects probed together with this axis (ABSENT detection). */
  relatedObjects?: readonly string[];
  /**
   * Dot-path fields whose values compose the canonical Row key (joined with "|").
   * Business-natural by rule — see the header. Order is part of the key.
   */
  keyFields: readonly string[];
  /**
   * Dot-path companions for lookups that are NOT in the key but whose TARGET matters.
   * These exist because `isAddressField` excludes raw `*Id` from comparison: without a
   * companion, re-pointing a lookup would go unnoticed; with one, it is compared by
   * meaning and reads as a real change instead of an Id churn.
   */
  naturalFields?: readonly string[];
  /**
   * Which of the regression spec's dimensions this axis belongs to. Drives severity: the spec
   * ranks a change by dimension, not by axis. Left undefined on axes the spec does not rule on —
   * an unranked axis defaults to WARNING rather than borrowing a CRITICAL it was never given.
   */
  dimension?: Dimension;
  /**
   * The screen this axis appears on. REQUIRED — see `Surface`. Optional here would mean an axis that
   * no screen shows and nobody misses; `dimension` above is the field that may be absent, and the
   * two are not interchangeable.
   */
  surface: Surface;
  /** Whether Phase-2 product scope applies to this axis's query. */
  scoped: boolean;
  /** Fields compared with the money tolerance instead of strict equality. */
  moneyFields?: readonly string[];
  /**
   * Fields that hold a record ADDRESS under a name that does not say so, and must therefore be
   * excluded from comparison exactly as `*Id` is.
   *
   * `isAddressField` recognises an address by NAME (`Id`, `*Id`), which is the platform's own
   * lookup convention and covers almost everything. Measured 2026-07-30 on the first cross-org
   * run, it does not cover all of it: `ProductCategoryProduct.ProductToCategory` is a *string*
   * field whose value is two 15-char record Ids concatenated — a uniqueness key the platform
   * maintains. It differs in every org by construction, so comparing it reported **58 CRITICAL
   * differences between two orgs that agreed**.
   *
   * Declared per axis rather than detected from the value's shape, on purpose: a shape rule that
   * decides "this looks like an Id" can silently drop a real business field whose codes happen to
   * be 15 alphanumerics, and a silently dropped field is the one failure this project treats as
   * worse than a false positive. It is a fact about the ARM schema, like `keyFields` beside it —
   * not a fact about one org's data, which hard rule #2 forbids.
   */
  addressFields?: readonly string[];
  /**
   * Fields the PLATFORM copies onto this object from a record another axis already compares, so a change
   * there arrives here as a second finding for one edit. Measured: a batch of product renames came back with
   * a further `PricebookEntry.Name` finding for every entry of each renamed product. Captured, read beside the
   * row, never compared. A fact about the standard schema (an entry's Name and ProductCode are its
   * product's, read-only), like `addressFields` beside it — not a fact about one org's data.
   */
  mirrorFields?: readonly string[];
  /**
   * The date window that decides whether a row is IN FORCE. Declared per axis because the field
   * names differ — measured on a live org: `ProductQualification` uses
   * `EffectiveFromDate`/`EffectiveToDate` while `PriceAdjustmentSchedule` uses
   * `EffectiveFrom`/`EffectiveTo`. Prior art hardcoded one axis's names and therefore covered one
   * axis of two.
   *
   * The comparator uses this for the regression spec's time rule: a row whose window lapsed
   * between the freeze and the run has changed **without anyone editing anything**, which is INFO
   * with an explanation, not a defect. Reporting that as a defect trains people to ignore the
   * real ones.
   */
  effectiveWindow?: { readonly from: string; readonly to: string };
  /** No row has ever exercised this key (axis EMPTY/ABSENT everywhere measured). */
  keyUnproven?: boolean;
  /**
   * Declared paths that exist only on SOME releases, keyed by the path.
   *
   * ── The failure this closes, measured rather than reasoned ──
   *
   * The connection uses the highest API version an org serves, and a registry path is written once.
   * Measured 2026-09-22 with `describe` at both versions against ONE org: three lookups on the usage
   * and rating objects exist at 67.0 and are GONE at 68.0. So the same registry is correct on one
   * sandbox and BROKEN on its sibling, and an org that upgrades takes its baseline's keys with it —
   * a key component that stops resolving renders `""`, which is the quiet weakening the whole key
   * health apparatus exists to surface.
   *
   * Declaring the window does NOT make the key stronger on the release that lacks the path; nothing
   * can. It makes the gate HONEST: a path missing where it was declared missing is expected, and a
   * path missing anywhere else is still a defect. Without the distinction the gate cries wolf on
   * every upgraded org, and a gate that is red by construction gets skipped.
   *
   * **The declaration is itself checked.** A path declared gone that `describe` still returns is
   * reported — a stale window is how a real BROKEN path comes to be waved through.
   */
  pathReleases?: Readonly<Record<string, PathRelease>>;
  /**
   * Fields that move on their own — a sync date, a refresh status, the result of the last simulation — so
   * comparing them reports activity, not a change of configuration. Captured, read beside the row, never
   * compared. A fact about the standard schema, like `mirrorFields`.
   */
  volatileFields?: readonly string[];
  /**
   * Lookups whose target is read by ANOTHER axis, resolved after every axis is read: the row gets a field
   * named `refField(field, axis)` holding that target row's canonical key, and `keyFields` may name it.
   *
   * For the lookup a dot path cannot reach: a POLYMORPHIC one whose targets share no natural field (measured
   * on `PricingRecipeTableMapping.LookupTableId` → DecisionMatrixDefinition|DecisionTable: the only common
   * leaf is `Name`, which answers the same word for every row). The Id itself never enters a key; the
   * target's key does.
   */
  idRefs?: Readonly<Record<string, AxisId>>;
  /**
   * The object's `COUNT()` answers fewer rows than a `SELECT` returns — measured, with the reason. The
   * integrity check then does not read "read more than counted" as a contradiction for this axis (it still
   * checks "read fewer"). Without the measurement behind it, this would silence a real check.
   */
  probeUndercounts?: string;
}

/** The row field an `idRefs` entry fills: the target row's key, under a name that is not an Id's. */
export function refField(field: string, axis: AxisId): string {
  return `${field}@${axis}`;
}

/** Whether a key or companion entry is an `idRefs` field rather than a path on the object. */
export function isRefField(path: string): boolean {
  return path.includes("@");
}

/**
 * When one declared path exists, as API releases.
 *
 * Versions are Salesforce's own `"67.0"` / `"68.0"` strings, compared numerically. `because` is
 * required: a window with no measurement behind it is a guess that silences a gate, which is worse
 * than the noise it removes.
 */
export interface PathRelease {
  /** First release the path exists on. Omit when it has always existed. */
  from?: string;
  /** First release the path is GONE on. Omit when it is still present. */
  until?: string;
  /** What was measured, and where. Read by the gate and printed beside the path. */
  because: string;
}

const BASE_AXES: readonly AxisDef[] = [
  // ══ catalog core ══
  {
    id: "products",
    surface: "products",
    dimension: "product",
    object: "Product2",
    // ProductCode measured 325/325 populated, 325 distinct. StockKeepingUnit is 0/325 here
    // and is the key the upstream data plans use — copied unverified it would key the whole
    // catalog on an empty string. Hard rule #2, with a number attached.
    keyFields: ["ProductCode"],
    // `BusinessBrand.Name` was a companion here until 2026-09-22 and is not: `describe` on two real
    // orgs lists no `BusinessBrand` relationship on Product2 (the lookups present were BasedOn,
    // UnitOfMeasure and TaxPolicy). A companion the org lacks is dropped as unresolved on every capture
    // — harmless to the key, but an org-shape assumption in Zone A that read as `keys:verify` noise on
    // every org without the feature. If a second org proves the relationship exists there, it returns
    // as a declared path with a `from`/`until` release, not as a bare companion (PORTABILITY (c)).
    naturalFields: ["BasedOn.Code", "UnitOfMeasure.Name", "TaxPolicy.Name"],
    scoped: true,
  },
  {
    id: "pbes",
    surface: "pricing",
    dimension: "pricing",
    object: "PricebookEntry",
    relatedObjects: ["Pricebook2"],
    keyFields: [
      "Product2.ProductCode",
      "ProductSellingModel.Name",
      "Pricebook2.Name",
      "CurrencyIsoCode",
    ],
    scoped: true,
    moneyFields: ["UnitPrice"],
    mirrorFields: ["Name", "ProductCode"],
  },

  // ══ selling models ══
  { id: "sellingModels", surface: "products", dimension: "sellingModel", object: "ProductSellingModel", keyFields: ["Name"], scoped: false },
  {
    id: "sellingModelOptions",
    surface: "products",
    dimension: "sellingModel",
    object: "ProductSellingModelOption",
    keyFields: ["Product2.ProductCode", "ProductSellingModel.Name"],
    naturalFields: ["ProrationPolicy.Name"],
    scoped: true,
  },

  // ══ bundle structure ══
  {
    id: "components",
    surface: "structure",
    dimension: "structure",
    object: "ProductRelatedComponent",
    relatedObjects: ["ProductRelationshipType"],
    // ChildProductId is NILLABLE and the object also carries ChildProductClassificationId:
    // a component may point at a CLASSIFICATION instead of a product. A three-field key
    // (parent × child × group) collapses every classification-based component onto one key.
    keyFields: [
      "ParentProduct.ProductCode",
      "ChildProduct.ProductCode",
      "ChildProductClassification.Code",
      "ProductComponentGroup.Code",
    ],
    naturalFields: [
      "ProductRelationshipType.Name",
      "ParentSellingModel.Name",
      "ChildSellingModel.Name",
      "UnitOfMeasure.Name",
    ],
    scoped: true,
  },
  {
    id: "componentGroups",
    surface: "structure",
    dimension: "structure",
    object: "ProductComponentGroup",
    // `Code` was the key here and it is NILLABLE — measured 2026-07-30: empty on 21 of 24 rows on
    // two orgs, which collapsed 8 distinct groups per org onto one key `PRODUCT|`. The comparator
    // keeps the first row per key, so it compared the "Installation" group of one org against the
    // "Hardware" group of the other and reported 17 CRITICAL differences that were neither.
    //
    // `Name` is `nillable: false` on this object and `(parent, Name)` collided on ZERO rows across
    // three orgs — a group's identity is what it groups FOR ("the Hardware group of product X"),
    // which is the rule: key on what the row does. `Code` is `unique: true` where present and stays
    // a compared field, so an external identifier changing still reads as a field change.
    keyFields: ["ParentProduct.ProductCode", "Name"],
    // Groups nest (ParentGroupId) — nesting is bundle structure, so it is compared.
    naturalFields: ["ParentGroup.Code"],
    scoped: true,
  },

  // ══ attributes: product-level, class-level (inherited), picklists ══
  {
    id: "attributes",
    surface: "attributes",
    dimension: "attributes",
    object: "ProductAttributeDefinition",
    relatedObjects: ["AttributeDefinition", "AttributeCategory"],
    keyFields: ["Product2.ProductCode", "AttributeDefinition.Code"],
    // `ProductClassificationAttribute` — the relationship name, NOT the object name
    // (`ProductClassificationAttr`). OverrideContext is polymorphic (Product2|Promotion)
    // and is deliberately not traversed.
    naturalFields: [
      "AttributeCategory.Code",
      "ProductClassificationAttribute.Name",
      "UnitOfMeasure.Name",
      "OverriddenProductAttributeDefinition.Name",
    ],
    scoped: true,
  },
  {
    id: "classAttributes",
    surface: "attributes",
    dimension: "attributes",
    object: "ProductClassificationAttr",
    relatedObjects: ["ProductClassification"],
    keyFields: ["ProductClassification.Code", "AttributeDefinition.Code"],
    naturalFields: [
      "AttributeCategory.Code",
      "UnitOfMeasure.Name",
      "OverriddenInheritedAttribute.Name",
    ],
    scoped: false,
  },
  {
    id: "picklistValues",
    surface: "attributes",
    dimension: "attributes",
    object: "AttributePicklistValue",
    relatedObjects: ["AttributePicklist"],
    // `Code` is required and unique WITHIN a picklist; the parent component is what makes the key
    // unique across the axis. That parent component was `Picklist.Code` until 2026-09-22, and the
    // field does not exist: `describe` on two real orgs lists AttributePicklist as `Name, Description,
    // Status, DataType, UnitOfMeasureId` — no `Code`. The path was dropped as unresolved on every
    // capture, so the key collapsed to `|<Code>` and two picklists sharing a value code collided.
    // `Name` is the object's only required natural field. PORTABILITY — verified on two orgs.
    keyFields: ["Picklist.Name", "Code"],
    naturalFields: ["Value"],
    scoped: false,
  },

  // ══ qualification — keyed by POSITION in the hierarchy, not by product alone ══
  {
    id: "qualifications",
    surface: "rules",
    dimension: "qualification",
    object: "ProductQualification",
    // A product can be qualified standalone and disqualified inside a bundle; keying on the
    // product alone merges those into one row and loses the distinction.
    keyFields: ["Product.ProductCode", "RootProduct.ProductCode", "ParentProduct.ProductCode"],
    effectiveWindow: { from: "EffectiveFromDate", to: "EffectiveToDate" },
    scoped: true,
  },
  {
    id: "disqualifications",
    surface: "rules",
    dimension: "qualification",
    object: "ProductDisqualification",
    keyFields: ["Product.ProductCode", "RootProduct.ProductCode", "ParentProduct.ProductCode"],
    effectiveWindow: { from: "EffectiveFromDate", to: "EffectiveToDate" },
    scoped: true,
  },

  // ══ pricing layer 2: adjustments ══
  {
    id: "adjustmentSchedules",
    surface: "rules",
    dimension: "adjustments",
    object: "PriceAdjustmentSchedule",
    relatedObjects: ["PricingRecipe"],
    keyFields: ["Name", "Pricebook2.Name"],
    naturalFields: ["Contract.ContractNumber"],
    // NOTE the field names: `EffectiveFrom`/`EffectiveTo` here, but `EffectiveFromDate`/
    // `EffectiveToDate` on the qualification axes. Measured, not assumed.
    effectiveWindow: { from: "EffectiveFrom", to: "EffectiveTo" },
    scoped: false,
  },
  {
    id: "adjustmentTiers",
    surface: "rules",
    dimension: "adjustments",
    object: "PriceAdjustmentTier",
    keyFields: [
      "PriceAdjustmentSchedule.Name",
      "Product2.ProductCode",
      "ProductSellingModel.Name",
      "LowerBound",
    ],
    naturalFields: ["UpperBound"],
    scoped: false,
    moneyFields: ["TierValue"],
  },
  {
    id: "attributeAdjustments",
    surface: "rules",
    dimension: "adjustments",
    object: "AttributeBasedAdjustment",
    relatedObjects: ["AttributeBasedAdjRule"],
    // AttributeAdjConditionsHash is the platform's own hash of the condition tree — one
    // field instead of walking that tree. It is NILLABLE, so the rule name carries the
    // identity when the hash is absent.
    keyFields: [
      "PriceAdjustmentSchedule.Name",
      "AttributeBasedAdjRule.Name",
      "Product.ProductCode",
      "ProductSellingModel.Name",
      "AttributeAdjConditionsHash",
    ],
    scoped: false,
    moneyFields: ["AdjustmentValue"],
  },
  {
    id: "bundleAdjustments",
    surface: "rules",
    dimension: "adjustments",
    object: "BundleBasedAdjustment",
    keyFields: [
      "PriceAdjustmentSchedule.Name",
      "RootBundle.ProductCode",
      "ParentProduct.ProductCode",
      "Product.ProductCode",
    ],
    naturalFields: [
      "ProductSellingModel.Name",
      "ParentProductSellingModel.Name",
      "RootProductSellingModel.Name",
    ],
    scoped: false,
    moneyFields: ["AdjustmentValue"],
  },

  // ══ taxonomy (findability) — a product can fall out of its category with a live PBE ══
  { id: "catalogs", surface: "catalog", dimension: "taxonomy", object: "ProductCatalog", keyFields: ["Code"], scoped: false },
  {
    id: "categories",
    surface: "catalog",
    dimension: "taxonomy",
    object: "ProductCategory",
    keyFields: ["Catalog.Code", "Code"],
    naturalFields: ["ParentCategory.Code"],
    scoped: false,
  },
  {
    id: "categoryProducts",
    surface: "catalog",
    dimension: "taxonomy",
    object: "ProductCategoryProduct",
    keyFields: ["Catalog.Code", "ProductCategory.Code", "Product.ProductCode"],
    // Measured on three orgs: `ProductToCategory` is `ProductId` + `ProductCategoryId`, two 15-char
    // record Ids in one string field. The two Ids it concatenates are already excluded by name; the
    // concatenation was not, and it produced 58 CRITICAL findings between two orgs that agreed.
    addressFields: ["ProductToCategory"],
    scoped: true,
  },

  // ══════════════════════════════════════════════════════════
  // ── Promoted from relatedObjects to axes of their own ─────
  // ══════════════════════════════════════════════════════════
  //
  // Probing these for state only was a blind spot: a renamed attribute code or a re-parented
  // classification is a catalog regression, and nothing captured the rows it would show in.

  {
    id: "attributeDefinitions",
    surface: "attributes",
    dimension: "attributes",
    object: "AttributeDefinition",
    // Keyed on DeveloperName, not Code, and measured: `Code` is NILLABLE here and 6 of 72 rows
    // carry none, so a Code key sent those six to the Id fallback — org-local, and lost on any
    // data re-seed. `DeveloperName` is REQUIRED and unique, and it is an API name rather than a
    // display label, so it does not churn when someone relabels the attribute.
    keyFields: ["DeveloperName"],
    // `Picklist.Name`, not `Picklist.Code`: AttributePicklist has no `Code` field — see `attributePicklists`.
    naturalFields: ["Code", "Picklist.Name", "UnitOfMeasure.Name"],
    scoped: false,
  },
  { id: "attributeCategories", surface: "attributes", dimension: "attributes", object: "AttributeCategory", keyFields: ["Code"], scoped: false },
  {
    id: "attributePicklists",
    surface: "attributes",
    dimension: "attributes",
    object: "AttributePicklist",
    // `Name`, and the reason is a describe rather than a preference. This axis was keyed on `Code`,
    // which every sibling attribute object carries and this one does NOT: measured on two real orgs
    // (2026-09-22), AttributePicklist's fields are `Name, Description, Status, DataType,
    // UnitOfMeasureId`. An unresolved key path is dropped at capture time and recorded in
    // `KeyHealth.unresolvedPaths`, so the axis kept working — with EVERY row keyed `""`. That is the
    // failure `keys:verify` exists to show, and it showed it. `Name` is required on this object;
    // uniqueness is not enforced by the platform, so a collision is a finding the comparator reports
    // rather than a merge (PORTABILITY — "a canonical key is unique"). Both orgs held zero rows, so
    // the key is also `keyUnproven` here until a capture exercises it.
    keyFields: ["Name"],
    naturalFields: ["UnitOfMeasure.Name"],
    scoped: false,
  },
  {
    id: "classifications",
    surface: "catalog",
    dimension: "taxonomy",
    object: "ProductClassification",
    keyFields: ["Code"],
    // Classification inheritance runs through here; a re-parent changes what products inherit.
    naturalFields: ["ParentProductClassification.Code"],
    scoped: false,
  },
  {
    id: "pricebooks",
    surface: "pricing",
    dimension: "pricing",
    object: "Pricebook2",
    keyFields: ["Name"],
    naturalFields: ["CostBook.Name", "IsActive", "IsStandard"],
    scoped: false,
  },
  {
    id: "pricingRecipes",
    surface: "rules",
    object: "PricingRecipe",
    keyFields: ["DeveloperName"],
    naturalFields: ["DefaultPricingProcedure.DeveloperName"],
    scoped: false,
  },

  // ══════════════════════════════════════════════════════════
  // ── LIVE on the engagement org, outside the original 18 ───
  // ══════════════════════════════════════════════════════════

  {
    id: "attributeCategoryAttrs",
    surface: "attributes",
    dimension: "attributes",
    object: "AttributeCategoryAttribute",
    keyFields: ["AttributeCategory.Code", "AttributeDefinition.Code"],
    scoped: false,
  },
  { id: "relationshipTypes", surface: "structure", object: "ProductRelationshipType", keyFields: ["Name"], scoped: false },
  // ProdtAttrScope carries no lookup at all — Name is the whole identity.
  { id: "attributeScopes", surface: "attributes", object: "ProdtAttrScope", keyFields: ["Name"], scoped: false },
  { id: "prorationPolicies", surface: "products", dimension: "sellingModel", object: "ProrationPolicy", keyFields: ["Name"], scoped: false },
  {
    id: "uomClasses",
    surface: "products",
    object: "UnitOfMeasureClass",
    relatedObjects: ["UnitOfMeasure"],
    keyFields: ["Code"],
    naturalFields: ["BaseUnitOfMeasure.Name", "DefaultUnitOfMeasure.Name"],
    scoped: false,
  },
  {
    // The JUNCTION pricebook↔rate-card. Renamed from `rateCards` so that id can mean the rate
    // card itself, which is now its own axis below — an axis named after a junction while the
    // thing it joins has no axis is how a live object stays invisible.
    id: "pricebookRateCards",
    surface: "pricing",
    dimension: "pricing",
    object: "PriceBookRateCard",
    keyFields: ["PriceBook.Name", "RateCard.Name"],
    scoped: false,
  },
  {
    id: "productSpecTypes",
    surface: "products",
    object: "ProductSpecificationType",
    keyFields: ["DeveloperName"],
    scoped: false,
  },
  {
    id: "productSpecRecTypes",
    surface: "products",
    object: "ProductSpecificationRecType",
    // The comment here used to read "ProductSpecificationType is a FIELD (unique), not a lookup —
    // no traversal", and `describe` says something stranger: it is a **picklist** whose VALUES are
    // record Ids (`7zia50000002uvlAAA`). So it is neither traversable nor comparable — it was an
    // org-local address sitting inside the key, which made this axis report MISSING + NEW between
    // any two orgs by construction. Measured on three orgs 2026-07-30.
    //
    // `DeveloperName` is `nillable: false` and carries the meaning. If two spec types ever hold a
    // rec type of the same DeveloperName the key collides — and `keyHealth` reports that per
    // capture, which is the designed detection rather than a guess made here.
    keyFields: ["DeveloperName"],
    addressFields: ["ProductSpecificationType"],
    // RecordTypeId is a REQUIRED lookup and was covered by neither the key nor a companion, so a
    // re-point was invisible. `keys:verify` is what names that gap.
    naturalFields: ["RecordType.DeveloperName"],
    scoped: false,
  },

  // ══════════════════════════════════════════════════════════
  // ── Rating & usage — LIVE on a real org, and invisible until now ──
  // ══════════════════════════════════════════════════════════
  //
  // SEVEN of these carry rows on the engagement org and not one was captured: `RateCard` was
  // registered only as a `relatedObject`, so its rows were never read, and the six usage policies
  // were not registered at all. An unregistered LIVE object is the quietest blind spot there is —
  // a change in it is undetectable, and EMPTY → LIVE (someone switching on usage-based rating) is
  // equally invisible.
  //
  // The candidate LIST came from upstream data-load plans, i.e. from someone who actually loads
  // this domain. Every KEY below came from `describe` against the org, because a field list from
  // another org is a fact about THAT org (hard rule #2) — and measured here, `UnitOfMeasure` keys
  // on `UnitCode`, `UsageResource` on a required unique `Code`, and `RateCard` has no code at all.
  //
  // Dimensions are split deliberately. The rate-bearing axes are `pricing`: a rate moving IS a
  // price moving. The usage POLICIES are left UNRANKED so they default to WARNING — the spec does
  // not rule on them, and inventing CRITICAL for an axis it never ranked devalues every CRITICAL
  // that does mean something.

  { id: "rateCards", surface: "pricing", dimension: "pricing", object: "RateCard", keyFields: ["Name"], scoped: false },
  {
    id: "rateCardEntries",
    surface: "pricing",
    dimension: "pricing",
    object: "RateCardEntry",
    relatedObjects: ["UsageResource"],
    keyFields: [
      "RateCard.Name",
      "Product.ProductCode",
      "ProductSellingModel.Name",
      "RateUnitOfMeasure.Name",
    ],
    naturalFields: [
      "UsageResource.Code",
      "RateUnitOfMeasureClass.Code",
      "UsageProduct.ProductCode",
      "DefaultUnitOfMeasure.Name",
      "DefaultUnitOfMeasureClass.Code",
    ],
    // `Rate` is the price this axis exists to protect — compared with the money tolerance, not
    // strictly. Measured as a `double` on this org.
    moneyFields: ["Rate"],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "rateAdjustmentTiers",
    surface: "pricing",
    dimension: "pricing",
    object: "RateAdjustmentByTier",
    keyFields: ["RateCard.Name", "Product.ProductCode", "LowerBound"],
    naturalFields: [
      "RateCardEntry.Name",
      "UsageResource.Code",
      "RateUnitOfMeasure.Name",
      "ProductSellingModel.Name",
      "UpperBound",
    ],
    // AdjustmentValue only. `LowerBound`/`UpperBound` are tier BOUNDARIES: exact by nature, and
    // comparing them with a money epsilon would hide a boundary shifting by less than half a cent.
    moneyFields: ["AdjustmentValue"],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "unitsOfMeasure",
    surface: "products",
    object: "UnitOfMeasure",
    // Promoted out of probe-only: six of the axes above traverse it, and an object everything
    // points at while nothing captures it cannot be compared. Keyed on the REQUIRED `UnitCode`.
    keyFields: ["UnitCode"],
    naturalFields: ["Name", "Type", "UnitOfMeasureClass.Code"],
    scoped: false,
  },
  {
    id: "usageResources",
    surface: "usage",
    object: "UsageResource",
    keyFields: ["Code"],
    // `UsageResourceBillingPolicy.Code` is declared gone at 68.0 — see `pathReleases` below.
    naturalFields: [
      "Name",
      "DefaultUnitOfMeasure.UnitCode",
      "UnitOfMeasureClass.Code",
      "UsageDefinitionProduct.ProductCode",
      "UsageResourceBillingPolicy.Code",
      "TokenResource.Code",
    ],
    scoped: false,
    keyUnproven: true,
    // The comment above pointed here for a while and nothing was here: the third of the three lookups
    // measured gone at 68.0 was never declared, so keys:verify on a 68.0 org reported it BROKEN — the
    // declaration this gate exists to check was missing, not the path.
    pathReleases: {
      "UsageResourceBillingPolicy.Code": {
        until: "68.0",
        because:
          "measured with describe at 67.0 and 68.0 on one org, and absent at 68.0 on a second org: " +
          "UsageResource.UsageResourceBillingPolicyId is absent at 68.0",
      },
    },
  },
  {
    id: "productUsageResources",
    surface: "usage",
    object: "ProductUsageResource",
    // This object has NO natural field of its own — its identity is entirely the pair it joins.
    keyFields: ["Product.ProductCode", "UsageResource.Code"],
    naturalFields: ["TokenResource.Code"],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "productUsageGrants",
    surface: "usage",
    object: "ProductUsageGrant",
    // Two levels of traversal, and deliberately through the REQUIRED parent rather than the
    // nillable direct lookups: a grant always has its ProductUsageResource, while `Product` and
    // `UsageRsrc` on the grant itself may be empty.
    keyFields: [
      "ProductUsageResource.Product.ProductCode",
      "ProductUsageResource.UsageResource.Code",
      "UnitOfMeasureClass.Code",
    ],
    naturalFields: [
      "ProductSellingModel.Name",
      "RenewalPolicy.Code",
      "RolloverPolicy.Code",
      "UnitOfMeasure.UnitCode",
      "UsageDefinitionProduct.ProductCode",
    ],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "productUsageResourcePolicies",
    surface: "usage",
    object: "ProductUsageResourcePolicy",
    keyFields: [
      "ProductUsageResource.Product.ProductCode",
      "ProductUsageResource.UsageResource.Code",
      "ProductSellingModel.Name",
    ],
    // The policies ARE the payload of this axis: which overage, rating-frequency, aggregation and
    // commitment policy a product's usage resource is wired to. Compared by name, never by Id.
    naturalFields: [
      "UsageOveragePolicy.Name",
      "RatingFrequencyPolicy.Name",
      "UsageAggregationPolicy.Code",
      "UsageCommitmentPolicy.Name",
    ],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "usageGrantBindings",
    surface: "usage",
    object: "UsagePrdGrantBindingPolicy",
    keyFields: ["Product2.ProductCode", "Name"],
    scoped: true,
    keyUnproven: true,
  },

  // The usage policy DEFINITIONS. Unranked on purpose — see the section note.
  {
    id: "ratingFrequencyPolicies",
    surface: "usage",
    object: "RatingFrequencyPolicy",
    // NOT keyed on `Name`, and the first capture is why: the live row's Name is `RFP-00000001` —
    // an AUTONUMBER. An org-assigned sequence has exactly the defect a record Id has: it is
    // re-minted by a data re-seed, so a Name key would report an unchanged policy as
    // 100% MISSING + 100% NEW. `Name` is the only candidate field the object has, so the key is
    // built from what the policy DOES (`RatingPeriod`) plus what it applies to. Both lookups are
    // nillable and empty on this org, which renders as `||Monthly` — weak-looking but stable,
    // and `keyHealth` reports a collision the moment two policies share a period.
    keyFields: ["UsageResource.Code", "Product.ProductCode", "RatingPeriod"],
    naturalFields: ["Name"],
    scoped: false,
    // Both lookups are GONE at 68.0, so on an upgraded org this key is `RatingPeriod` alone, rendered
    // as `||Monthly`. That is a real weakening and nothing here can undo it — what the declaration buys
    // is that the gate says so instead of reporting two BROKEN paths on every 68.0 org.
    pathReleases: {
      "UsageResource.Code": {
        until: "68.0",
        because:
          "measured with describe at 67.0 and 68.0 on one org, and absent at 68.0 on a second org: " +
          "RatingFrequencyPolicy.UsageResourceId is absent at 68.0",
      },
      "Product.ProductCode": {
        until: "68.0",
        because:
          "measured with describe at 67.0 and 68.0 on one org, and absent at 68.0 on a second org: " +
          "RatingFrequencyPolicy.ProductId is absent at 68.0",
      },
    },
  },
  { id: "usageCommitmentPolicies", surface: "usage", object: "UsageCommitmentPolicy", keyFields: ["Name"], scoped: false },
  {
    id: "usageGrantRenewalPolicies",
    surface: "usage",
    object: "UsageGrantRenewalPolicy",
    keyFields: ["Code"],
    naturalFields: ["Name"],
    scoped: false,
  },
  {
    id: "usageGrantRolloverPolicies",
    surface: "usage",
    object: "UsageGrantRolloverPolicy",
    // `Code` is `nillable: false, unique: true` and looks like the obvious key — but the platform
    // GENERATES it for its own default row: measured `DEFAULT_ROLLOVER1778901677085`, an epoch-ms
    // suffix, and a different number in each org that was seeded separately. Same defect as an
    // autonumber Name: org-assigned, so it is an address wearing a business field's name.
    //
    // `Name` is `nillable: false` and identical across three orgs ("Rollover Grants without
    // Expiry"). `Code` stays a compared field, so the generated difference is still REPORTED — as
    // one field change on one row, which a waiver can accept, instead of MISSING + NEW.
    keyFields: ["Name"],
    scoped: false,
  },
  { id: "usageOveragePolicies", surface: "usage", object: "UsageOveragePolicy", keyFields: ["Name"], scoped: false },
  {
    id: "usageResourceBillingPolicies",
    surface: "usage",
    object: "UsageResourceBillingPolicy",
    keyFields: ["Code"],
    naturalFields: ["Name"],
    scoped: false,
  },

  // ══════════════════════════════════════════════════════════
  // ── Present but empty here — registered so EMPTY is a state ──
  // ══════════════════════════════════════════════════════════
  //
  // An unregistered object produces silence; a registered empty one produces EMPTY, and
  // EMPTY→LIVE later is a captured change rather than a surprise.

  {
    id: "picklistExcludedValues",
    surface: "attributes",
    dimension: "attributes",
    object: "AttrPicklistExcludedValue",
    // `Attribute` is POLYMORPHIC (ProductAttributeDefinition|ProductClassificationAttr):
    // traversal is limited to fields common to both targets, so `Name` is the only safe hop.
    keyFields: ["Attribute.Name", "AttributePicklistValue.Code"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "rampSegments",
    surface: "products",
    object: "ProductRampSegment",
    keyFields: ["Product.ProductCode", "ProductSellingModel.Name", "Name"],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "categoryQualifications",
    surface: "rules",
    dimension: "qualification",
    object: "ProductCategoryQualification",
    keyFields: ["Category.Code", "Name"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "attributeSets",
    surface: "attributes",
    dimension: "attributes",
    object: "ProductAttributeSet",
    keyFields: ["DeveloperName"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "attributeSetItems",
    surface: "attributes",
    dimension: "attributes",
    object: "ProductAttributeSetItem",
    keyFields: ["ProductAttributeSet.DeveloperName", "Sequence"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "attributeSetProducts",
    surface: "attributes",
    dimension: "attributes",
    object: "ProductAttributeSetProduct",
    keyFields: ["ProductAttributeSet.DeveloperName", "Product.ProductCode"],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "productAttributes",
    surface: "attributes",
    dimension: "attributes",
    object: "ProductAttribute",
    // ProductId is UNIQUE on this object — one row per product.
    keyFields: ["Product.ProductCode"],
    naturalFields: ["VariantParent.ProductCode"],
    scoped: true,
    keyUnproven: true,
  },
  // ── The cost axes carry the window in the OTHER spelling, and it is not interchangeable ──
  //
  // `EffectiveFrom`/`EffectiveTo` here, against `EffectiveFromDate`/`EffectiveToDate` on the
  // qualification axes above — both spellings are in force on this platform at the same time, measured
  // on the objects themselves. A wrong name does not throw: it reads `undefined`, so the comparator's
  // time rule never fires and a cost that LAPSED without anyone editing it is reported as an edit
  // nobody made. `npm run keys:verify` resolves both names against a real org, which is the only place
  // this can be checked rather than believed.
  //
  // `keyUnproven` stays on both, deliberately, and this is the one place the template must differ from
  // an engagement that has run: prior art settled these keys against a capture that found rows, but
  // THIS repository has measured nothing. A proposal presented as verified on the strength of somebody
  // else's org is exactly what the flag exists to prevent. The first capture here that finds rows
  // settles them.
  {
    id: "costBooks",
    surface: "pricing",
    object: "CostBook",
    keyFields: ["Name"],
    effectiveWindow: { from: "EffectiveFrom", to: "EffectiveTo" },
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "costBookEntries",
    surface: "pricing",
    object: "CostBookEntry",
    keyFields: ["CostBook.Name", "Product.ProductCode"],
    effectiveWindow: { from: "EffectiveFrom", to: "EffectiveTo" },
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "attributeAdjustmentConditions",
    surface: "rules",
    dimension: "adjustments",
    object: "AttributeAdjustmentCondition",
    keyFields: ["AttributeBasedAdjRule.Name", "Product.ProductCode", "AttributeDefinition.Code"],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "attributeMappedScopes",
    surface: "attributes",
    object: "ProdtAttrMappedScope",
    // AssocProdtAttr is POLYMORPHIC — same constraint as picklistExcludedValues.
    keyFields: ["ProdtAttrScope.Name", "AssocProdtAttr.Name"],
    naturalFields: ["ParentMappedScope.Name"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "configFlowAssignments",
    surface: "structure",
    object: "ProductConfigFlowAssignment",
    relatedObjects: ["ProductConfigurationFlow"],
    keyFields: [
      "ProductConfigurationFlow.Name",
      "Product.ProductCode",
      "ProductClassification.Code",
    ],
    scoped: true,
    keyUnproven: true,
  },
  {
    id: "derivedPrices",
    surface: "pricing",
    dimension: "pricing",
    object: "PricebookEntryDerivedPrice",
    keyFields: [
      "Pricebook.Name",
      "Product.ProductCode",
      "ProductSellingModel.Name",
      "ContributingProduct.ProductCode",
    ],
    // The key reproduces three of the four components of the referenced PBE's own key but
    // not its CURRENCY — so a derived price re-pointed to the same product/pricebook/model
    // in another currency would keep an identical key and compare clean. Found by
    // `keys:verify` reporting PricebookEntryId as covered by nothing; this closes it.
    naturalFields: ["PricebookEntry.CurrencyIsoCode"],
    scoped: true,
    keyUnproven: true,
  },

  // ══════════════════════════════════════════════════════════
  // ── ABSENT here, real on other RLM orgs ──────────────────
  // ══════════════════════════════════════════════════════════
  //
  // Kept registered so the probe records ABSENT rather than saying nothing: "this org does
  // not have constraint objects" is an answer worth capturing, and the axis is ready the
  // day an org does.

  {
    id: "expressionSetConstraints",
    surface: "rules",
    object: "ExpressionSetConstraintObj",
    // NOT `Name`: describe marks it auto-number (a prefix and a running number), so it was an identity minted per row.
    // Measured on one org only, over a small number of rows: the expression set's `ApiName` is unique, and
    // within it the constraint model's tag (`ConstraintModelTag` under its `ConstraintModelTagType`) names the
    // element — every row distinct. `ReferenceObjectId` stays uncompared ON PURPOSE: it is polymorphic, and the one leaf every
    // target shares is `Name`, which is itself an auto-number on `ProductRelatedComponent` — a companion
    // that would trade a silent re-point for a re-seed's worth of noise. The tag names the element instead.
    keyFields: ["ExpressionSet.ApiName", "ConstraintModelTagType", "ConstraintModelTag"],
    scoped: false,
  },
  {
    id: "adjustmentMatrices",
    surface: "rules",
    dimension: "adjustments",
    object: "PriceAdjustmentMatrix",
    keyFields: ["Name"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "categoryDisqualifications",
    surface: "rules",
    dimension: "qualification",
    // `ProductCategoryDisqual`, not `ProductCategoryDisqualification`: the long name was registered from
    // memory and is not an object on any org measured. Measured 2026-12-04 with describe at 68.0 on two
    // orgs: the long name answers NOT_FOUND on both, the short one describes on both — so the axis read as
    // ABSENT while the object was there. No release difference was found, so no alias is declared.
    //
    // Keyed on the category and the window's start, not on `Name`: describe marks `Name` auto-number here
    // (an address minted per row). `EffectiveFromDate` is required, and two disqualifications of one
    // category starting the same day would collide — which key health reports rather than hides.
    object: "ProductCategoryDisqual",
    keyFields: ["Category.Code", "EffectiveFromDate"],
    effectiveWindow: { from: "EffectiveFromDate", to: "EffectiveToDate" },
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "configFlowParameters",
    surface: "structure",
    object: "ProductConfigFlowParameter",
    keyFields: ["Name"],
    scoped: false,
    keyUnproven: true,
  },
  // ══════════════════════════════════════════════════════════
  // ── Read since 2026-12-04: promotions, procedures, context, fulfilment, overrides, tax ──
  // ══════════════════════════════════════════════════════════
  //
  // Found by listing every queryable object of two orgs (global describe) and sorting out the configuration
  // nothing read. Every key below was chosen from `describe` on 68.0 (2026-12-04, two orgs): an own name or
  // code where the object has one; where it has none (a junction whose `Name` is auto-numbered), the
  // registry's convention for such objects — the natural keys of the records it joins, as
  // `productUsageResources` does. Axes with no rows on either org are `keyUnproven`.

  // ── promotions ──
  {
    id: "promotions",
    surface: "promotions",
    object: "Promotion",
    // `Name` is required and NOT unique: measured on a second org, two promotions per name for two currencies,
    // told apart only by `PromotionCode` (unique, nillable — six promotions there carry none). The pair was
    // unique on both orgs measured (12 and 26 rows).
    keyFields: ["Name", "PromotionCode"],
    naturalFields: ["ProductCatalog.Code", "PromotionTemplate.DeveloperName"],
    effectiveWindow: { from: "StartDate", to: "EndDate" },
    scoped: false,
  },
  {
    id: "promotionProducts",
    surface: "promotions",
    object: "PromotionProduct",
    // `Name` is auto-numbered: the identity is the pair it joins, the promotion by its own key.
    keyFields: ["Promotion.Name", "Promotion.PromotionCode", "Product.ProductCode"],
    scoped: true,
  },
  {
    id: "coupons",
    surface: "promotions",
    object: "Coupon",
    // `Name` is auto-numbered; the code is what a seller types.
    keyFields: ["CouponCode"],
    naturalFields: ["Promotion.Name", "Promotion.PromotionCode"],
    scoped: false,
  },
  {
    id: "promotionRuleTemplates",
    surface: "promotions",
    object: "PromotionRuleTemplate",
    keyFields: ["ApiName"],
    scoped: false,
    probeUndercounts:
      "measured 2026-12-04 on one org: SELECT COUNT() answers 4, SELECT Id returns 12 rows — the platform's own " +
      "templates are returned and not counted",
  },
  { id: "promotionTemplates", surface: "promotions", object: "PromotionTemplate", keyFields: ["DeveloperName"], scoped: false, keyUnproven: true },
  {
    id: "promotionCategories",
    surface: "promotions",
    object: "PromotionProductCategory",
    keyFields: ["Promotion.Name", "ProductCategory.Code"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "promotionSegments",
    surface: "promotions",
    object: "PromotionMarketSegment",
    keyFields: ["Promotion.Name", "MarketSegment.Name"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "promotionChannels",
    surface: "promotions",
    object: "PromotionChannel",
    keyFields: ["Promotion.Name", "EngagementChannelType.Name", "RetailStore.Name", "StartDate"],
    naturalFields: ["RetailLocationGroup.Name"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "promotionLimits",
    surface: "promotions",
    object: "PromotionLimit",
    keyFields: ["Promotion.Name", "Category", "Type"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "promotionEvalGroups",
    surface: "promotions",
    object: "PromotionExecutionEvalGrp",
    // How promotions combine: sequenced, stacked, first eligible.
    keyFields: ["Name"],
    naturalFields: ["PricingProcedure.ApiName"],
    scoped: false,
  },
  {
    id: "promotionEvalGroupItems",
    surface: "promotions",
    object: "PromotionExecEvalGrpItem",
    // `Name` is auto-numbered. Both lookups are polymorphic (Promotion|PromotionExecutionEvalGrp) and `Name` is
    // required on both targets, so `Name` is the safe hop.
    keyFields: ["ParentPromEvaluationGroup.Name", "CurrentItemRecord.Name"],
    naturalFields: ["PreviousItemRecord.Name"],
    scoped: false,
  },

  // ── procedures: expression sets, decision tables, matrices, recipes, rulesets ──
  {
    id: "expressionSets",
    surface: "rules",
    object: "ExpressionSet",
    keyFields: ["ApiName"],
    naturalFields: ["ExpressionSetDefinition.DeveloperName"],
    scoped: false,
  },
  {
    id: "expressionSetVersions",
    surface: "rules",
    object: "ExpressionSetVersion",
    keyFields: ["ApiName"],
    naturalFields: ["ExpressionSet.ApiName", "ExpressionSetDefinitionVer.DeveloperName"],
    volatileFields: ["LatestSimulationResult"],
    scoped: false,
  },
  { id: "expressionSetDefinitions", surface: "rules", object: "ExpressionSetDefinition", keyFields: ["DeveloperName"], scoped: false },
  {
    id: "expressionSetDefinitionVersions",
    surface: "rules",
    object: "ExpressionSetDefinitionVersion",
    keyFields: ["DeveloperName"],
    naturalFields: ["ExpressionSetDefinition.DeveloperName"],
    scoped: false,
  },
  {
    id: "expressionSetContexts",
    surface: "rules",
    object: "ExpressionSetDefinitionContextDefinition",
    // The object carries both names as its own fields — no traversal needed.
    keyFields: ["ExpressionSetApiName", "ContextDefinitionApiName"],
    naturalFields: ["ExpressionSetDefinition.DeveloperName", "ContextDefinition.DeveloperName"],
    scoped: false,
  },
  { id: "expressionSetAliases", surface: "rules", object: "ExpressionSetObjectAlias", keyFields: ["DeveloperName"], scoped: false },
  {
    id: "decisionTables",
    surface: "rules",
    object: "DecisionTable",
    keyFields: ["DeveloperName"],
    // A refresh moves these by itself; the table's definition is the rest of the row.
    volatileFields: [
      "LastSyncDate",
      "LastIncrementalSyncDate",
      "RefreshStatus",
      "RefreshFailureReason",
      "UploadStatus",
      "DownloadStatus",
      "HasIncrementalSyncFailed",
    ],
    scoped: false,
  },
  {
    id: "decisionTableParameters",
    surface: "rules",
    object: "DecisionTableParameter",
    keyFields: ["DecisionTable.DeveloperName", "FieldName", "Usage"],
    scoped: false,
  },
  {
    id: "decisionTableDatasetLinks",
    surface: "rules",
    object: "DecisionTableDatasetLink",
    keyFields: ["DeveloperName"],
    naturalFields: ["DecisionTable.DeveloperName"],
    scoped: false,
  },
  {
    id: "decisionTableSourceCriteria",
    surface: "rules",
    object: "DecisionTableSourceCriteria",
    keyFields: ["DecisionTable.DeveloperName", "SequenceNumber"],
    scoped: false,
  },
  {
    id: "calculationMatrices",
    surface: "rules",
    object: "CalculationMatrix",
    keyFields: ["Name"],
    volatileFields: ["LastSyncDate", "RefreshStatus", "MigrationStatus"],
    scoped: false,
  },
  {
    id: "calculationMatrixVersions",
    surface: "rules",
    object: "CalculationMatrixVersion",
    keyFields: ["CalculationMatrix.Name", "VersionNumber"],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "pricingRecipeTableMappings",
    surface: "rules",
    object: "PricingRecipeTableMapping",
    // Recipe and component type are NOT unique (measured: three `ListPrice` mappings in one recipe); the
    // table each one points at is. That lookup is polymorphic and its targets share only `Name`, which
    // answered the same word on every row — so it is resolved through the decision-table axis (`idRefs`).
    keyFields: ["PricingRecipe.DeveloperName", "PricingComponentType", "LookupTableId@decisionTables"],
    idRefs: { LookupTableId: "decisionTables" },
    scoped: false,
  },
  {
    id: "rulesets",
    surface: "rules",
    object: "Ruleset",
    // `ApiName` is unique. Measured: the platform names a promotion's ruleset after the promotion's record Id,
    // so these keys differ between orgs by construction — within one org they are stable.
    keyFields: ["ApiName"],
    scoped: false,
  },
  {
    id: "configurationRules",
    surface: "structure",
    object: "ProductConfigurationRule",
    keyFields: ["ApiName"],
    effectiveWindow: { from: "EffectiveFromDate", to: "EffectiveToDate" },
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "configurationFlows",
    surface: "structure",
    object: "ProductConfigurationFlow",
    // `Name` is auto-numbered; the flow it runs is the identity.
    keyFields: ["FlowIdentifier"],
    scoped: false,
    keyUnproven: true,
  },
  { id: "attributeAdjustmentRules", surface: "rules", dimension: "adjustments", object: "AttributeBasedAdjRule", keyFields: ["Name"], scoped: false, keyUnproven: true },
  {
    id: "priceRevisionPolicies",
    surface: "pricing",
    object: "PriceRevisionPolicy",
    keyFields: ["Name"],
    effectiveWindow: { from: "EffectiveFrom", to: "EffectiveTo" },
    scoped: false,
    keyUnproven: true,
  },

  // ── overrides of bundle structure in a context (a product or a promotion) ──
  {
    id: "componentOverrides",
    surface: "structure",
    dimension: "structure",
    object: "ProductRelComponentOverride",
    // `OverrideContext` is polymorphic (Product2|Promotion): `Name` is the one leaf both share.
    keyFields: [
      "OverrideContext.Name",
      "ProductRelatedComponent.ParentProduct.ProductCode",
      "ProductRelatedComponent.ChildProduct.ProductCode",
    ],
    scoped: false,
    keyUnproven: true,
  },
  {
    id: "componentGroupOverrides",
    surface: "structure",
    dimension: "structure",
    object: "ProductComponentGrpOverride",
    keyFields: ["OverrideContext.Name", "ProductComponentGroup.ParentProduct.ProductCode", "ProductComponentGroup.Name"],
    scoped: false,
    keyUnproven: true,
  },

  // ── tax ──
  { id: "taxPolicies", surface: "pricing", object: "TaxPolicy", keyFields: ["Name"], naturalFields: ["DefaultTaxTreatment.Name"], scoped: false, keyUnproven: true },
  {
    id: "taxTreatments",
    surface: "pricing",
    object: "TaxTreatment",
    keyFields: ["TaxPolicy.Name", "Name"],
    naturalFields: ["Product.ProductCode", "LegalEntity.Name"],
    scoped: false,
    keyUnproven: true,
  },

  // ── context definitions: what a pricing or qualification run is given ──
  { id: "contextDefinitions", surface: "context", object: "ContextDefinition", keyFields: ["DeveloperName"], scoped: false },
  {
    id: "contextDefinitionVersions",
    surface: "context",
    object: "ContextDefinitionVersion",
    keyFields: ["ContextDefinition.DeveloperName", "VersionNumber"],
    scoped: false,
  },
  {
    id: "contextDefinitionReferences",
    surface: "context",
    object: "ContextDefinitionReference",
    keyFields: ["ContextDefinition.DeveloperName", "ReferenceContextDefinition"],
    scoped: false,
  },
  {
    id: "contextNodes",
    surface: "context",
    object: "ContextNode",
    keyFields: ["ContextDefinitionVersion.ContextDefinition.DeveloperName", "ContextDefinitionVersion.VersionNumber", "Title"],
    scoped: false,
  },
  {
    id: "contextAttributes",
    surface: "context",
    object: "ContextAttribute",
    keyFields: [
      "ContextNode.ContextDefinitionVersion.ContextDefinition.DeveloperName",
      "ContextNode.ContextDefinitionVersion.VersionNumber",
      "ContextNode.Title",
      "Title",
    ],
    scoped: false,
  },
  {
    id: "contextMappings",
    surface: "context",
    object: "ContextMapping",
    keyFields: ["ContextDefinitionVersion.ContextDefinition.DeveloperName", "ContextDefinitionVersion.VersionNumber", "Title"],
    scoped: false,
  },
  {
    id: "contextMappingIntents",
    surface: "context",
    object: "ContextMappingIntent",
    keyFields: [
      "ContextMapping.ContextDefinitionVersion.ContextDefinition.DeveloperName",
      "ContextMapping.ContextDefinitionVersion.VersionNumber",
      "ContextMapping.Title",
      "MappingIntent",
    ],
    scoped: false,
  },
  {
    id: "contextNodeMappings",
    surface: "context",
    object: "ContextNodeMapping",
    keyFields: [
      "ContextMapping.ContextDefinitionVersion.ContextDefinition.DeveloperName",
      "ContextMapping.ContextDefinitionVersion.VersionNumber",
      "ContextMapping.Title",
      "ContextNode.Title",
    ],
    scoped: false,
  },
  {
    id: "contextAttributeMappings",
    surface: "context",
    object: "ContextAttributeMapping",
    keyFields: [
      "ContextNodeMapping.ContextMapping.ContextDefinitionVersion.ContextDefinition.DeveloperName",
      "ContextNodeMapping.ContextMapping.ContextDefinitionVersion.VersionNumber",
      "ContextNodeMapping.ContextMapping.Title",
      "ContextNodeMapping.ContextNode.Title",
      "ContextAttribute.Title",
    ],
    scoped: false,
  },

  // ── fulfilment ──
  {
    id: "fulfillmentScenarios",
    surface: "fulfillment",
    object: "ProductFulfillmentScenario",
    keyFields: ["Name"],
    naturalFields: ["FulfillmentStepDefnGroup.Name", "Product.ProductCode", "ProductClassification.Code", "ScenarioRule.ApiName"],
    scoped: false,
  },
  { id: "fulfillmentStepGroups", surface: "fulfillment", object: "FulfillmentStepDefinitionGroup", keyFields: ["Name"], scoped: false },
  {
    id: "fulfillmentSteps",
    surface: "fulfillment",
    object: "FulfillmentStepDefinition",
    keyFields: ["StepDefinitionGroup.Name", "Name"],
    naturalFields: ["AmendGroup.Name", "CancelledGroup.Name"],
    scoped: false,
  },
  {
    id: "decompositionRules",
    surface: "fulfillment",
    object: "ProductFulfillmentDecompRule",
    keyFields: ["Name"],
    naturalFields: ["SourceProduct.ProductCode", "DestinationProduct.ProductCode", "SourceProductClassification.Code", "ExecuteOnRule.ApiName"],
    scoped: false,
    keyUnproven: true,
  },
];

/**
 * Objects probed for axis-state but not captured as row axes — configurator, tax, UoM,
 * fulfilment, overrides, decomposition. LIVE here tells discovery the org uses
 * functionality no axis covers; that is a finding, not a blind spot.
 */
export const PROBE_ONLY_OBJECTS: readonly string[] = [
  // Empty since 2026-12-04: the eight objects probed here for state only (configuration rules, tax policy
  // and treatment, fulfilment scenario and step definition, the two override objects, decomposition rules)
  // are axes now, read like the rest. The list stays for an object whose rows cannot be read.
];

/**
 * Every axis discovery reads: the platform's, then whatever the engagement declared (`registerEngagementAxes`).
 *
 * ── Why a LIVE list rather than a parameter on every phase ──
 *
 * The probe, the field reader, the catalog reader, both comparators, the coverage screens and the dashboard's
 * routes all read the registry, and some of them sit where no engagement port reaches (the dashboard's
 * discover and capture routes receive no axes). A list each door had to thread through would be forgotten by
 * the next door, and an axis captured by one door and not by another reads as an object appearing and
 * disappearing. So the door that loads the engagement's ports registers its axes once, and every reader sees
 * the same list.
 */
export const AXES: readonly AxisDef[] = [...BASE_AXES];

export const axisById: ReadonlyMap<AxisId, AxisDef> = new Map(AXES.map((a) => [a.id, a]));

/** The platform's axes alone — what a template with no engagement reads. */
export const PLATFORM_AXES: readonly AxisDef[] = BASE_AXES;

/**
 * Register an engagement's own axes, REPLACING any registered before (a door that loads ports twice registers
 * the same list twice, and must not get duplicates). Refuses a declaration that would weaken the registry:
 * an id or an object the platform already reads, an empty key, a key component that is a record Id, a
 * product-scoped axis whose key names no product code. Returns the ids registered.
 */
export function registerEngagementAxes(declared: readonly AxisDeclaration[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const objects = new Set<string>();
  for (const d of declared) {
    const where = `engagement axis "${d.id}" (${d.object})`;
    if (BASE_AXES.some((a) => a.id === d.id)) problems.push(`${where}: the platform already has an axis with this id`);
    if (BASE_AXES.some((a) => a.object === d.object)) problems.push(`${where}: the platform already reads this object`);
    if (ids.has(d.id)) problems.push(`${where}: declared twice`);
    if (objects.has(d.object)) problems.push(`${where}: another engagement axis reads this object`);
    ids.add(d.id);
    objects.add(d.object);
    if (!d.keyFields.length) problems.push(`${where}: no key`);
    for (const path of d.keyFields) {
      const leaf = path.split(".").pop()!;
      if (leaf === "Id" || (leaf.length > 2 && leaf.endsWith("Id"))) {
        problems.push(`${where}: key component "${path}" is a record Id — org-local, re-minted by a re-seed`);
      }
    }
    if (d.scoped && !d.keyFields.some((p) => p === "ProductCode" || p.endsWith(".ProductCode"))) {
      problems.push(`${where}: scoped, but its key names no product code to scope by`);
    }
  }
  if (problems.length) throw new Error(`the engagement's axes are refused:\n  ${problems.join("\n  ")}`);

  const live = AXES as AxisDef[];
  live.splice(0, live.length, ...BASE_AXES, ...declared.map((d) => ({ ...d })));
  const map = axisById as Map<AxisId, AxisDef>;
  map.clear();
  for (const a of live) map.set(a.id, a);
  return declared.map((d) => d.id);
}

/** The axes an engagement registered — empty when none did. */
export function engagementAxes(): readonly AxisDef[] {
  return AXES.slice(BASE_AXES.length);
}

/** Every object the Phase-0 probe must ask about. */
export function probeObjects(): readonly string[] {
  const all = AXES.flatMap((a) => [a.object, ...(a.relatedObjects ?? [])]);
  return [...new Set([...all, ...PROBE_ONLY_OBJECTS])];
}

/**
 * Every dot path an axis needs selected — key components first, then companions.
 * Discovery builds its SELECT from this and validates each path against `describe`.
 */
export function selectPaths(axis: AxisDef): readonly string[] {
  return [...new Set([...axis.keyFields, ...(axis.naturalFields ?? [])])];
}

/**
 * Compare two Salesforce release strings (`"67.0"`, `"68.0"`).
 *
 * Numeric, not lexical: `"9.0" < "10.0"` is true as numbers and false as strings, and the platform
 * has already crossed that boundary once. An unparseable version yields `null` — the caller then
 * treats the window as unknown rather than guessing, because guessing here silences a gate.
 */
export function compareReleases(a: string, b: string): number | null {
  const x = Number.parseFloat(a);
  const y = Number.parseFloat(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return x === y ? 0 : x < y ? -1 : 1;
}

/**
 * Is this path expected to exist on `release`?
 *
 * `true` when the axis declares no window for it, when the release is unknown, or when the release
 * falls inside the declared window. The default is deliberate in both directions: an undeclared path
 * is expected everywhere (so a genuinely broken path stays a defect), and an unknown release does not
 * excuse anything (so a connection that could not report its version cannot silence the gate).
 */
export function pathAppliesAt(axis: AxisDef, path: string, release: string | undefined): boolean {
  const win = axis.pathReleases?.[path];
  if (!win || !release) return true;
  if (win.from && (compareReleases(release, win.from) ?? 0) < 0) return false;
  if (win.until && (compareReleases(release, win.until) ?? -1) >= 0) return false;
  return true;
}

/** The declared window for a path, for a message that says WHY it is absent. */
export function pathReleaseOf(axis: AxisDef, path: string): PathRelease | undefined {
  return axis.pathReleases?.[path];
}

/**
 * Resolve a dot path against a record in EITHER shape, because both occur and confusing them
 * produces a silently wrong key:
 *
 *   nested — a raw REST record: `{Product2: {ProductCode: "P-1"}}`   (capture time)
 *   flat   — a stored `Row`:    `{"Product2.ProductCode": "P-1"}`    (baseline re-read)
 *
 * A stored Row is flat by design so a finding can name `Product2.ProductCode` instead of handing
 * the reader a JSON blob. Resolving only the nested shape would make `keyOf` on a stored Row
 * return a key with that component blank — the same key it would build for a row that genuinely
 * has no product, which is exactly the collision the fallback exists to avoid.
 */
function valueAt(record: Record<string, unknown>, path: string): unknown {
  if (path in record) return record[path];
  let cur: unknown = record;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * The rendered key components, before joining. Exposed so key HEALTH is measured from the
 * same code that builds the key — a second implementation would eventually disagree, and
 * the disagreement would be invisible.
 */
export function keyPartsOf(axis: AxisDef, record: Record<string, unknown>): string[] {
  return axis.keyFields.map((f) => {
    const v = valueAt(record, f);
    return v === null || v === undefined ? "" : String(v);
  });
}

/**
 * Build the canonical Row key. Missing/null components render as "" (a real state: e.g. a
 * component outside any group). When EVERY component is empty the row falls back to its Id
 * — an honest identity beats a colliding empty string, and `keyHealthOf` counts how often
 * it happened so a fallback is never mistaken for a healthy key.
 */
export function keyOf(axis: AxisDef, record: Record<string, unknown>): string {
  const parts = keyPartsOf(axis, record);
  if (parts.every((p) => p === "")) return String(record["Id"] ?? "");
  return parts.join("|");
}

/** Cap on reported colliding keys — evidence, not a data dump. */
const MAX_REPORTED_COLLISIONS = 20;

/**
 * Measure how well an axis's key held over real records. A key is a hypothesis until data
 * exercises it; this is the evidence, and it is written into the capture so a later reader
 * can tell a strong key from one propped up by Id fallbacks.
 */
export function keyHealthOf(axis: AxisDef, records: Record<string, unknown>[]): KeyHealth {
  let fallbacks = 0;
  const seen = new Map<string, number>();
  for (const record of records) {
    if (keyPartsOf(axis, record).every((p) => p === "")) fallbacks++;
    const key = keyOf(axis, record);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const colliding = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  return {
    rows: records.length,
    fallbacks,
    collisions: colliding.length,
    collidingKeys: colliding.slice(0, MAX_REPORTED_COLLISIONS).sort(),
  };
}
