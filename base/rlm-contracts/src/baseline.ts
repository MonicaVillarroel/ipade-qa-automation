// ══════════════════════════════════════════════════════════
// ── BASELINE — the frozen etalon (DATA-LAYOUT §2) ─────────
// ══════════════════════════════════════════════════════════

import type { AxisId, AxisState, Row } from "./core";
import type { FieldMap, Fingerprint, PricingContext, ScopeResult } from "./capture";

/**
 * A baseline is PROMOTED from a capture, never collected directly, and promotion is an
 * explicit approved act. `fromCapture` is mandatory — a baseline without provenance
 * cannot be explained to a client and is therefore not a baseline.
 */
export interface CatalogBaseline {
  version: 1;
  /** kebab-case, meaningful: "default", "pre-r264", "post-catalog-load". */
  label: string;
  org: string;
  release: string;
  /** Provenance — the captureId this baseline was promoted from. Mandatory. */
  fromCapture: string;
  frozenAt: string;
  frozenBy: string;
  /**
   * The money tolerance this baseline was frozen with, recorded so a later reader knows what
   * "equal" meant (regression spec, rule 4). A comparison run under a different epsilon than the
   * freeze is comparing against a different definition of unchanged, and without the number in
   * the file nothing can say so.
   */
  epsilon: number;
  /** The collection configuration travels WITH the data, so the next run compares both. */
  axes: Record<AxisId, AxisState>;
  fieldMap: FieldMap;
  context: PricingContext;
  scope: ScopeResult;
  fingerprint: Fingerprint;
  /**
   * Blockers a `--force` freeze overrode, written INTO the etalon.
   *
   * The freeze door's own `force` flag has always been documented as *"the blockers are then reported
   * as part of the etalon, never dropped"*, and until 2026-09-22 they were reported in the RESULT only —
   * a console line, which is gone by the time anyone opens the file. The baseline is what a later reader
   * has, and a forced etalon has to carry its own caveat: every comparison from here measures against
   * something somebody knowingly accepted.
   *
   * Optional on the type, always written by promotion: absent means the file predates this field, which
   * is a different statement from `[]` — nothing was overridden.
   */
  forced?: readonly string[];
  /**
   * Axes the capture behind this baseline did NOT read completely — written only by a forced freeze, which is
   * the only way a capture with gaps becomes an etalon. Carried as data, not only as the `forced` sentence:
   * the comparison reads it so a row the freeze never saw is not reported as NEW against it. Absent = none.
   */
  gaps?: Record<AxisId, string>;
  /**
   * One entry per registered axis — flat Row arrays, sorted by canonical `key` before
   * writing (SOQL row order is not guaranteed; unsorted baselines produce phantom diffs).
   */
  rows: Record<AxisId, Row[]>;
}

// ══════════════════════════════════════════════════════════
// ── PRICED baseline — prices AS COMPUTED (DATA-LAYOUT §2) ─
// ══════════════════════════════════════════════════════════
//
// A second KIND, not a section of the one above, and the reason is which act produced it:
// `CatalogBaseline` is promoted from a capture, and discovery only READS. This one is
// promoted from a sweep, which creates quotes, prices them through the pricing engine and
// cleans up after itself. Two different collections, at two different times, maturing at
// two different times — so one label cannot be honest about both. The owner's requirement
// is the computed price, not the configured one: what the price book says is what the book
// says; what the engine returns is what breaks in a regression.
//
// Prior art (HARVEST #78) carries the configured price on the SAME product row as the
// computed one, and that is taken deliberately: an expected value stored apart from its
// actual is only as good as whichever capture happens to be on disk when someone compares.

/** One line the pricing engine produced. Money as read — never re-derived, never summed as floats. */
export interface PricedLine {
  /** The line's OWN product code. Absent when the run could not attribute the line. */
  productCode?: string;
  /**
   * The line's product Id, set ONLY when the code could not be resolved — a bundle's child lines
   * point at products the sweep never chose, so this is a real case and not a theoretical one.
   *
   * An address, in the sense the rest of the platform uses: carried by a run, never compared, and
   * STRIPPED at promotion. It is here so an unattributable line can be recognised and refused
   * rather than silently frozen with an Id sitting where a product code belongs — which is the
   * "no record Ids in a baseline" rule arriving through a side door.
   */
  productId?: string;
  quantity?: number;
  unitPrice?: number;
  listPrice?: number;
  /** The NEGOTIATED price — present when an adjustment moved the line off list. */
  netUnitPrice?: number;
  totalPrice?: number;
  currencyIsoCode?: string;
}

export interface PricedProduct {
  /** Product code — the natural key here, as everywhere else. Never a record Id. */
  code: string;
  /** What the price book said, from the capture the sweep selected against. */
  expectedUnitPrice?: number;
  /**
   * Whether the engine priced it at all. Frozen as a FACT rather than as a verdict: on this
   * engagement's org a large share of the catalog cannot be sold at a price, so "this product
   * priced" is itself a regression target, and a baseline that stored only successes would
   * make the day one of them stops pricing look like the product simply left the sweep.
   */
  priced: boolean;
  /** The line(s) on this product's own quote. Empty when `priced` is false. */
  lines: PricedLine[];
  subtotal?: number;
  grandTotal?: number;
  /**
   * The conditions these prices were measured under. Absent on an etalon frozen before they were recorded —
   * and then every comparison against this product is UNKNOWN, never assumed to match.
   */
  context?: PriceContext;
  /**
   * The product's OWN run inside the sweep — its evidence: that report holds the price-book entry Id, the quote,
   * the checks and the screenshots. A run id, not a record Id: it names an artifact of this tool, and it is how
   * an etalon row is traced back without putting an org Id into the baseline. The entry itself is identified
   * by its natural key — `code` plus the context's price book, currency and selling model.
   */
  run?: string;
}

/**
 * The conditions ONE product's price was measured under — recorded by the run that priced it, carried by a
 * sweep's outcome, copied into the etalon at freeze, and judged by ONE function (`judgePriceContext`,
 * rlm-baseline) before two prices are ever compared, inline in a run or offline.
 *
 * Every field is optional because an old file may not carry it, and an absent field is UNKNOWN — never a
 * default. Two kinds of field:
 *
 *   · DEFINING — a different value is a different question (`incompatible`): currency, price book,
 *     quantity, discount, the attribute values the run set, the selling model, products on the quote;
 *   · MARKED — a difference is stated beside the prices, which are still compared: scenario, persona.
 *
 * Named `PriceContext`, not `PricingContext`: that name is the CATALOG's context (the books, models and
 * currencies a capture saw), a different fact about a different moment.
 */
export interface PriceContext {
  /** ISO currency of the records the product was priced in — from the selection, never from the lines. */
  currency?: string;
  /** The price book, by name. */
  pricebook?: string;
  /** Quantity on the product's line. A sweep prices 1, by construction. */
  quantity?: number;
  /** The manual discount on the line, in percent. `0` states "no discount". */
  discountPercent?: number;
  /**
   * Attribute values the RUN set on the line, `attributeCode → value` — values the org would not have
   * resolved on its own. `{}` states "none set". The API door sets none (it has no mechanism to), so an
   * API run is `{}` whatever was asked; the UI door sets what its Configure panel entered beyond the default.
   */
  attributes?: Readonly<Record<string, string>>;
  /** The selling model of the chosen entry, by name. */
  sellingModel?: string;
  /** How many products shared the quote — 1 is the isolated cart a sweep prices. */
  productsOnQuote?: number;
  /** The scenario the run belonged to. MARKED. */
  scenario?: string;
  /** The persona the run acted as (`RunPersona.id`). MARKED. */
  persona?: string;
}

export interface PricedBaseline {
  version: 1;
  /** kebab-case, meaningful. Its own label — never shared with a catalog baseline. */
  label: string;
  org: string;
  release: string;
  /**
   * Provenance — the `runId` of the SWEEP this was promoted from. Mandatory, and deliberately
   * NOT `fromCapture`: this data was never in a capture, so naming one would be a false
   * statement about where the numbers came from.
   */
  fromRun: string;
  frozenAt: string;
  frozenBy: string;
  /** The money tolerance recorded, for the reason `CatalogBaseline.epsilon` is recorded. */
  epsilon: number;
  /**
   * The currency every price here is in, as the selector resolved it. Empty when the capture
   * carries no currency on its entries at all — which happens, so this is recorded rather than
   * required. What it must not do is differ silently at compare time; that is the comparator's
   * currency guard, not a promotion refusal.
   */
  currency: string;
  /** The price book by NAME. An Id would go stale and cannot be read across orgs. Empty if unread. */
  pricebook: string;
  /** The rule that chose the products, verbatim — so a later reader knows what "all" meant. */
  because: string;
  /**
   * The persona id the sweep ran as (`RunPersona.id`). Absent on an etalon frozen before sweeps recorded
   * one — which is "unknown", not "the org default", and a comparison says so rather than assuming.
   */
  persona?: string;
  /** Blockers overridden by a forced freeze — see `CatalogBaseline.forced`, same rule, same reason. */
  forced?: readonly string[];
  /**
   * `candidate` — a snapshot of what the pricing engine RETURNED: it detects a change, and proves nothing about
   * whether the business charges that price. `approved` — a person confirmed these are the right prices.
   * A freeze writes a candidate; an approved etalon is never replaced by one. Absent: written before etalons
   * recorded it — nobody can say it was not approved, so it is protected like one.
   */
  status?: "candidate" | "approved";
  /** The tool build (git sha) the sweep ran on, when the sweep recorded it. */
  build?: string;
  /** Sorted by `code` before writing, for the reason catalog rows are sorted. */
  products: PricedProduct[];
}
