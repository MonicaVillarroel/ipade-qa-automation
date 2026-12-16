// ══════════════════════════════════════════════════════════
// ── Policy ports — how an engagement bends the base ──────
// ══════════════════════════════════════════════════════════
//
// Zone A declares these; custom/{client}/policy/ implements them; the composition
// root wires them. Base ships a working default for every port here, so a fresh
// engagement runs before anyone writes a policy — adapters override, they do not fill
// blanks. A client-specific `if` inside base/ is always one of these, missing.

import type { AxisId, FindingStatus, Row, Severity } from "../core";
import type { ScopeStrategyKind } from "../capture";

// ── ScopePolicy — which products enter scope (Phase 2) ────
//
// A strategy chain with fallback: the first strategy that yields a non-empty scope
// wins. Selection stays algorithmic over discovered data; "explicit" is the one
// deliberate exception, and it is client policy, so it lives behind this port.

export type ScopeStrategy =
  /**
   * Every product in the org — the correct DEFAULT for catalog regression, and the reason this
   * kind exists. Narrowing by PBE or category would drop exactly the products whose loss of a
   * PBE or category is the regression we are looking for, and calling the full set a "sample"
   * would make `scope.json` misdescribe the capture. `maxPbes` still caps it, and a cap that
   * bites records `truncated: true` rather than quietly shrinking the scope.
   */
  | { kind: "all" }
  | { kind: "explicit"; productCodes: readonly string[] }
  /** Products attached to a catalog category (ProductCategoryProduct). */
  | { kind: "catalog" }
  /** Products carrying an active PricebookEntry. */
  | { kind: "pricebook" }
  | { kind: "family"; families: readonly string[] }
  | { kind: "sample"; limit: number };

export interface ScopePolicy {
  /** Ordered; first non-empty result wins. */
  chain: readonly ScopeStrategy[];
  /** Hard cap on the PBE scan for very large orgs. The capture records `truncated`. */
  maxPbes?: number;
}

export type { ScopeStrategyKind };

// ── SeverityPolicy — one client's WARNING is another's CRITICAL ──

/**
 * The six dimensions the regression spec ranks severity by, plus the ones our axis set covers
 * beyond it. An axis without a dimension is deliberately UNRANKED — the spec does not rule on it,
 * and claiming CRITICAL on an unranked axis trains people to ignore CRITICAL.
 */
export type Dimension =
  | "product"
  | "pricing"
  | "structure"
  | "attributes"
  | "qualification"
  | "adjustments"
  | "taxonomy"
  | "sellingModel";

export interface SeverityInput {
  axis: AxisId;
  status: FindingStatus;
  field?: string;
  /**
   * Which of the spec's dimensions this axis belongs to. Supplied by the orchestrator from the
   * platform registry — `rlm-baseline` may import nothing but contracts, so it never asks the
   * registry itself (the same seam `moneyFields` uses).
   */
  dimension?: Dimension;
  /**
   * The row the finding is about, when there is one. Required by the spec's attribute rule: only a
   * PRICE-IMPACTING definition change can explain a price move, and `IsPriceImpacting` is a VALUE
   * on the row, not a field name — so a policy that only sees `{axis, status, field}` cannot tell
   * a repriced default from a corrected help text, and would have to call both the same thing.
   */
  row?: Row;
}

export interface SeverityPolicy {
  severityOf(input: SeverityInput): Severity;
}

// ── FieldPolicy — classify custom fields by TYPE, never by name ──
//
// Field names are client-specific by definition; a name list is portable to exactly
// zero other orgs. The base default classifies by describe type; an engagement may
// override for fields the client has declared significant or volatile.

export interface DescribedField {
  name: string;
  /** describe type: "currency", "picklist", "datetime", … */
  type: string;
  custom: boolean;
}

export type FieldClass =
  | "compare" // frozen and diffed
  | "volatile" // captured but excluded from compare (timestamps, run-derived values)
  | "ignore"; // not captured at all

export interface FieldPolicy {
  classify(object: string, field: DescribedField): FieldClass;
}

// ── RequiredFieldSet — fields whose ABSENCE must fail loudly ──
//
// Read this next to `FieldPolicy` above, because the two look alike and are opposites.
// `FieldPolicy` classifies by TYPE and refuses name lists on purpose — a name list is
// portable to zero other orgs. This port IS a name list by design, and that is exactly why
// it lives in the engagement rather than as a base default.
//
// ── The failure it exists to prevent ──
//
// `describe` returns only the fields the running user may see. So a field hidden by
// field-level security is INDISTINGUISHABLE from a field that was never created: both are
// simply absent from the response. Every downstream read of them then returns null, every
// assertion built on them passes vacuously, and the run is green over a value nobody can see.
//
// Measured on a live org: a client's cost model sat on a custom field their own documentation
// warns is invisible without a permission set — even to a System Administrator. It happened to
// be readable. "Happened to be" is not a guarantee: a permission set can be withdrawn between
// two runs, and nothing else in this repo would notice.
//
// So an engagement DECLARES the fields its steps depend on, and an org-connected gate proves
// they are readable before anything is built on them. The gate cannot say WHICH of the two
// causes it hit — that ambiguity is the point — so it must report both.

export interface RequiredFieldGroup {
  /** SObject the fields live on. */
  object: string;
  /** API names. Client-specific by nature; that is what makes this Zone B. */
  fields: readonly string[];
  /** Why these matter, printed by the gate so a failure explains itself without a lookup. */
  reason: string;
}

export interface RequiredFieldSet {
  groups: readonly RequiredFieldGroup[];
}

// ── WaiverSet — known-accepted deviations ─────────────────
//
// A waiver suppresses a finding from the verdict WITHOUT freezing it into the baseline
// as if it were correct — the difference between "we know and accept this" and "we
// shipped a bug as the etalon". Reason and owner are mandatory.

export interface Waiver {
  axis: AxisId;
  key: string;
  /** Waive one field of the row; omitted → the whole row. */
  field?: string;
  reason: string;
  owner: string;
  /** ISO date the waiver was last reviewed. */
  reviewed: string;
}

export interface WaiverSet {
  waivers: readonly Waiver[];
}

// ── ScenarioSource — REMOVED 2026-09-22, and the reason is the rule ──
//
// It declared `select(catalog): Scenario[]` — choose which products to place, by role, from a capture
// — together with `Scenario` and `ScenarioInput`. Nothing implemented it and nothing read it: all four
// entry points load `custom/{client}/scenarios/index.ts` BY PATH, and that module exports
// `FlowScenario[]`, a different type for a different job (a named selection of STEPS, not of products).
// The collision of the word is documented at `rlm-run/src/quote-run.ts`.
//
// So an engagement could set `ports.scenarios` and watch it change nothing — a port that exists while
// nothing consumes it, which is the failure class `scripts/lib/engagement.ts` was written about, and
// the opposite of hard rule #4: an interface is extracted at TWO real consumers, and this had none.
//
// The job it described is not missing. `selectProducts` in `rlm-runtime` chooses by role over captured
// rows, with the revenue kind stated by the caller, and it is tested. If an engagement ever needs to
// OVERRIDE that choice, the port comes back with a consumer in the same commit.

// ── NamingPolicy — the PREFIX is a client convention, the SHAPE is not ──

/**
 * Everything a test-data name is built from. An options object rather than positional
 * arguments, and the prior art is the argument: the previous engine's equivalent was
 * `generateTestName(flowCode, extra?, modePrefix?)`, which produced real call sites like
 * `generateTestName("CPQ_TEST", "", "Res")` — an empty string passed purely to reach the
 * third parameter. Two optional positionals is where that starts.
 */
export interface TestDataNameInput {
  /**
   * What the record IS — "account", "quote", "opportunity".
   *
   * **It does NOT appear in the name.** It is passed for error context: a refusal from this function
   * says which call made it. The kind was in the name until 2026-07-29 and came out because it is
   * redundant everywhere a name is read — the object type is always adjacent (a list view is one
   * object, a report row names its object, a cleanup line prints `Account 001…`). It also read
   * twice: scenario `create-quote` plus kind `quote` produced `…_CREATE-QUOTE_QUOTE_…`.
   *
   * The consequence, accepted deliberately by the owner: the Account, Opportunity and Quote of one
   * run now share one name. They are always created together, so the name identifies the RUN and the
   * object type distinguishes the record within it.
   */
  kind: string;
  /**
   * How the run drives the org. The SAME concept the report carries as `method`, deliberately
   * not a second one: it used to live inside the client's prefix ("Test_API_AR"), which meant a
   * UI run produced records whose names said API. A base fact was sitting in Zone B.
   *
   * Accepted long, RENDERED as one letter (`A`/`U`) since 2026-08-18 — see `namingPolicy`. Passing
   * the letter is not allowed: `"A"` alone does not say which door, and the caller always knows.
   */
  method: "API" | "UI";
  /**
   * The scenario that produced the record — a SHORT code, e.g. "Q1L", not the scenario's full name.
   * Omitted → absent from the name. Worth its length: without it, two runs sitting side by side in
   * the org are indistinguishable, and "which of these was the discounted one" needs the report to
   * answer.
   *
   * Short because of where these names GO. Records created here flow into downstream systems
   * (billing, provisioning) that cap name lengths, and a truncated name loses its right-hand end —
   * which is `runShort`, the join back to the report. So the scenario passes its `code`, and its
   * readable `name` stays in the report where nothing truncates it.
   */
  scenario?: string;
  /**
   * 1-based position when one run creates SEVERAL records of one kind, so a bulk run's rows are
   * telling apart in a list view. Omitted for the single case.
   */
  index?: number;
  /** Injected by the caller — pure logic never reads the clock. */
  now: Date;
  /**
   * The run's short id, and it MUST be in the name: a second-resolution timestamp collides the
   * moment two runs start in the same second, and run isolation depends on names being unique
   * ACROSS concurrent runs (ARCHITECTURE — Run isolation). It is also the join back to the
   * report — the same short id names the run's report directory.
   */
  runShort: string;
}

export interface NamingPolicy {
  /**
   * The human marker that a record is test data — e.g. "T" or "TAR". Short by intent: downstream
   * systems cap name lengths, and this part is the cheapest to shorten because it is the one part
   * a reader identifies from context anyway.
   *
   * NOT a way to find records for deletion here: this base deletes only by Id recorded in the
   * ledger, because the org is shown to clients. The previous engine did sweep by prefix, and
   * its cleanup script had to carry every prefix the convention had ever used — a name-scoped
   * sweep makes a naming change a data-loss risk forever.
   */
  testDataPrefix: string;
  /** Full record name for a created artifact. */
  testDataName(input: TestDataNameInput): string;
}

// ── The full port surface an engagement wires ─────────────

import type { PersonaPolicy } from "./persona";

export interface EngagementPorts {
  // No `orgs`. It was declared required here, filled by every composition root at import time, and read by
  // nothing: org configs are read where an org is chosen (`loadOrgProfile`, the app server's listing). A port
  // nobody consumes lets an engagement set it and watch it change nothing — removed 2026-10-13, like
  // `ScenarioSource` before it.
  scope?: ScopePolicy;
  severity?: SeverityPolicy;
  field?: FieldPolicy;
  /**
   * Fields the engagement's steps depend on being READABLE. Optional because an engagement that
   * touches no custom field needs none — but once one is declared, `npm run fields:verify` is the gate
   * that keeps it true, and an absent declaration means nothing is checked rather than nothing is
   * needed. The gate says which of those two it is, out loud.
   */
  requiredFields?: RequiredFieldSet;
  waivers?: WaiverSet;
  naming?: NamingPolicy;
  /**
   * WHO a run acts as — the roles, the default, the one that cleans up. Optional: an engagement that
   * declares none runs as the org's own alias, exactly as before, and the run's identity line says so
   * (INERT) rather than implying a persona was chosen. See ports/persona.ts.
   */
  personas?: PersonaPolicy;
  /**
   * The engagement's own objects discovery should read — custom objects, custom metadata types, custom
   * settings — declared in the registry's shape (see `AxisDeclaration` below). Registered by the door that loads the
   * ports, before discovery runs; the base registry stays free of any client's names.
   */
  axes?: readonly AxisDeclaration[];
}

// Re-export so a policy file can import everything it implements from one place.
export type { Row };

// ══════════════════════════════════════════════════════════
// ── AxisDeclaration — an engagement's own objects, read like the platform's ──
// ══════════════════════════════════════════════════════════
//
// The platform registry (`rlm-platform/axes/registry.ts`) names standard Revenue Cloud objects only: a
// client's custom objects and custom metadata types cannot be named in `base/`. Without a port they were read
// by nothing — a margin threshold, a default price book per currency or an approver setting could change and
// no capture would hold it.
//
// So an engagement DECLARES them, in the shape the registry uses, and the same probe, describe, read and key
// machinery reads them. The port is deliberately the smallest slice of the registry's row: what an object is,
// how a row is identified, whether the product scope narrows it, and where it is shown. Release windows and
// cross-axis references stay platform-only — they encode measured platform behaviour, which an engagement's
// own objects do not have.

/**
 * Where a human goes to LOOK at an axis — the screen it belongs on. Declared here rather than in the registry
 * because an engagement's axis needs one too; the registry re-exports it and documents why it is required.
 */
export type Surface =
  | "catalog"
  | "products"
  | "attributes"
  | "structure"
  | "pricing"
  | "rules"
  | "usage"
  | "promotions"
  | "context"
  | "fulfillment"
  | "settings";

/** One object an engagement asks discovery to read. Every rule of the registry's keys applies. */
export interface AxisDeclaration {
  /** Unique across the registry and the engagement. */
  id: AxisId;
  /** The sObject API name — a custom object, a custom metadata type, a custom setting. */
  object: string;
  /** Business-natural, never a record Id: `DeveloperName` for a custom metadata type, a name or a code. */
  keyFields: readonly string[];
  /** Dot-path companions for lookups whose TARGET matters. */
  naturalFields?: readonly string[];
  surface: Surface;
  /** Whether the product scope narrows it — only meaningful when the key holds a product code. */
  scoped: boolean;
  dimension?: Dimension;
  moneyFields?: readonly string[];
  /** Fields holding a record address under a name that does not say so. */
  addressFields?: readonly string[];
  /** Fields that move on their own — captured, never compared. */
  volatileFields?: readonly string[];
  effectiveWindow?: { readonly from: string; readonly to: string };
  /** No row has exercised this key yet. */
  keyUnproven?: boolean;
}
