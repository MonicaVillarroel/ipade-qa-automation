// ══════════════════════════════════════════════════════════
// ── The etalon comparison, INSIDE the run's own report ─────
// ══════════════════════════════════════════════════════════
//
// The regression the whole priced kind was built for used to live in a SECOND report, produced by a
// separate command that someone had to remember to run. A run's own report showed only the book
// comparison, went green, and said nothing about the etalon disagreeing. So the run now carries it.
//
// ── The row is EXPECTED vs ACTUAL, and the book appears only when it disagrees ──
//
// The frozen report's table is `Field | Expected | Actual | Status`, and those two columns are the
// comparison a reader came for: **Expected is the frozen price, Actual is what this quote computed.**
// The first version crammed three numbers into the Field column and repeated two of them in the other
// two — a crowded label instead of a comparison.
//
// The book is a third number, and when it agrees with the computed figure it says nothing. When it
// DISAGREES it is the whole story, because it is what separates "the catalog was edited and the engine
// followed" from "the engine broke". So it is named exactly then, in the row's label:
//
//   engine = book   →  `"CODE" price matches the etalon "label"`
//   engine ≠ book   →  `… — the price book says 160, so the engine is not following it`
//
// ── Why the book check cannot simply be replaced by this ──
//
// Three reasons, each sufficient on its own:
//
//   1. a NEW org has no etalon. First contact with any future client is discovery → capture → sweep,
//      and there is nothing frozen yet. Remove the book and the first runs on every engagement have
//      no price assertion at all.
//   2. the book is the DISAMBIGUATOR. An etalon comparison alone cannot tell "the book changed and
//      the engine followed" from "the engine broke" — the configured price is the only fact that can.
//   3. step 5 is an operational gate: a run whose pricing returned nothing must fail there, by name,
//      rather than reaching the Order with unpriced lines.
//
// ── And why the book is not a universal yardstick either ──
//
// The book's figure is the expectation for a CLEAN cart only: one product, quantity 1, no attributes,
// no tiers, no adjustments, no discount. The 207-product sweep matches the book precisely because it
// IS a clean cart. Once scenarios become rich — attribute-based pricing, volume tiers, bundle
// adjustments — computed ≠ book is normal, and a check that does not know that becomes a generator of
// permanent false failures, which is how a suite gets switched off.
//
// So the etalon is the only yardstick invariant to pricing complexity: BOTH sides of it went through
// the same rules, discounts and attributes. That is the deep reason behind the requirement: HOW it came
// out priced is what matters for a regression, not merely that a number appeared.

import { moneyEqual, type EngagementPaths, type Finding, type PriceContext, type PricedBaseline, type PricedLine, type PricedProduct } from "@rlm/contracts";
import { comparePriced, PRICED_AXIS } from "@rlm/baseline";
import type { ChainCheck, ProductChoice } from "@rlm/runtime";
import type { CompareOptions } from "./compare";
import { judgePriced } from "./priced-compare";
import { listBaselines, readPricedBaseline } from "./baseline-store";

/** The step this comparison files its checks under — the one that priced the lines. */
const PRICING_STEP = "5";

/**
 * The conditions each chosen product is priced under, by code — built ONCE by the run that prices it, written
 * beside its prices (`cart-prices.json`), and so carried by a sweep's outcome into the etalon it freezes.
 *
 * Every field from the SELECTION and the request, never from the priced lines: a run whose pricing came back
 * empty must still state its conditions, or its empty result would read as "context unknown" and a real
 * regression would be explained away as a mismatch.
 */
export function priceContextsOf(o: {
  products: readonly ProductChoice[];
  method: "API" | "UI";
  /**
   * Each chosen entry's currency and price book, by product code — from the capture row it was chosen from, so a
   * run handed a book by Id (a sweep's unit) states it by the same name the sweep and the etalon record.
   */
  entryOf: ReadonlyMap<string, { currency?: string; pricebook?: string }>;
  /** The run's explicit currency, when the caller named one. Wins over the entry's. */
  currency?: string;
  /** The book the run resolved, by name — used only when the entry row does not name one. */
  pricebook?: string;
  /** The scenario's discount, applied when a choice carries none of its own. */
  discountPercent?: number;
  scenario?: string;
  persona?: string;
}): Record<string, PriceContext> {
  const out: Record<string, PriceContext> = {};
  for (const p of o.products) {
    const entry = o.entryOf.get(p.code);
    const currency = o.currency ?? entry?.currency;
    const pricebook = entry?.pricebook ?? o.pricebook;
    // What the RUN set on the line beyond what the org resolves itself. The API door sets nothing (it has no
    // mechanism to); the UI door's Configure panel enters every resolved value, and only a value the org would
    // NOT have chosen on its own — supplied, or the first of a picklist with no default — changes the question.
    const attributes =
      o.method === "UI"
        ? Object.fromEntries(
            (p.attributes ?? []).filter((a) => a.source === "provided" || a.source === "picklist-first").map((a) => [a.code, a.stored]),
          )
        : {};
    out[p.code] = {
      ...(currency ? { currency } : {}),
      ...(pricebook ? { pricebook } : {}),
      quantity: p.quantity ?? 1,
      discountPercent: p.discountPercent ?? o.discountPercent ?? 0,
      attributes,
      ...(p.sellingModel?.name ? { sellingModel: p.sellingModel.name } : {}),
      productsOnQuote: o.products.length,
      ...(o.scenario ? { scenario: o.scenario } : {}),
      ...(o.persona ? { persona: o.persona } : {}),
    };
  }
  return out;
}

/** Priced baselines on disk for this org, by label. Sorted, so a choice among them is stable. */
export function pricedLabels(paths: EngagementPaths, org: string): string[] {
  return listBaselines(paths, org, "priced").map((b) => b.label);
}

export interface EtalonCheckInput {
  paths: EngagementPaths;
  /** The engagement's severity policy and waivers — the same options the offline priced compare takes. */
  compare?: CompareOptions;
  org: string;
  /** Explicit label. Absent → resolved from disk when exactly ONE exists; see `resolveLabel`. */
  label?: string;
  /** The lines the pricing engine produced for this run. */
  lines: readonly PricedLine[];
  /** What the price book said, per product code — the third number, and the disambiguator. */
  book: ReadonlyMap<string, number>;
  epsilon: number;
  /**
   * The conditions each chosen product was priced under, by code — what `comparePriced` judges against the
   * etalon's own (`judgePriceContext`). This replaced three guards of this check's own: a discount refusal, a
   * currency refusal and a persona row, which the offline compare did not have, so the same run and etalon got
   * two decisions. A product with no context here is UNKNOWN, and is not compared.
   */
  context?: Readonly<Record<string, PriceContext>>;
  /**
   * The products this run CHOSE, by code. With exactly one, the quote IS that product — every line on it
   * (a bundle's children included) and its totals project onto it, the same projection a sweep's priced
   * comparison uses. With several, each product gets only its own lines and no totals (they belong to the
   * quote), and the check says the comparison was partial.
   */
  chosen?: readonly string[];
  /** The quote's own totals, for the single-product projection. */
  quoteTotals?: { subtotal?: number; grandTotal?: number };
  /** The price book this run priced from, by name — the etalon's book must match, as in the offline compare. */
  pricebook?: string;
}

/**
 * Which etalon to compare against, and the reason — never a guess.
 *
 * One on disk → that one, and the check says which. Several → REFUSED, because picking would compare
 * against an etalon nobody chose and report the verdict under it. None → nothing to compare, which is
 * the normal state of a new org rather than a failure.
 */
export function resolveLabel(
  labels: readonly string[],
  asked?: string,
): { label: string } | { refused: string } {
  if (asked) {
    return labels.includes(asked)
      ? { label: asked }
      : {
          refused:
            `no priced baseline "${asked}" for this org — have: ${labels.join(", ") || "none"}`,
        };
  }
  if (!labels.length) return { refused: "no priced baseline is frozen for this org yet" };
  if (labels.length > 1) {
    return {
      refused:
        `${labels.length} priced baselines exist (${labels.join(", ")}) and none was named — ` +
        `a comparison against one nobody chose would report its verdict as if it had been`,
    };
  }
  return { label: labels[0]! };
}


const money = (n: number | undefined): string => (n === undefined ? "—" : String(n));

/**
 * One check per product priced in this run: computed against the etalon, with the book beside it.
 *
 * Emitted for the pricing step, so the check lands in the step card that produced the numbers rather
 * than in a section of its own. When there is no etalon the result is a single INFO row — NEW is not
 * PASS, and a run that could not compare must say so rather than look like one that compared clean.
 */
export function etalonChecks(input: EtalonCheckInput): ChainCheck[] {
  const resolved = resolveLabel(pricedLabels(input.paths, input.org), input.label);
  if ("refused" in resolved) {
    return [
      {
        step: PRICING_STEP,
        what: "priced etalon comparison",
        status: "INFO",
        actual: resolved.refused,
      },
    ];
  }

  const read = readPricedBaseline(input.paths, input.org, resolved.label);
  if (read.state !== "ok") {
    // A named etalon that cannot be read is INFO, not a failure of the org: the run priced fine and
    // the tool could not do its own job. Reporting it as a price defect would blame the wrong thing.
    // `absent` is reachable too: the label was listed a moment ago and the file is gone now.
    const why =
      read.state === "corrupt"
        ? read.error
        : read.state === "unsupported-version"
          ? `baseline version ${JSON.stringify(read.version)} is not one this build reads`
          : "the file is gone";
    return [
      {
        step: PRICING_STEP,
        what: "priced etalon comparison",
        status: "INFO",
        actual: `baseline "${resolved.label}" could not be read: ${why.slice(0, 90)}`,
      },
    ];
  }
  const etalon: PricedBaseline = read.value;

  const epsilon = etalon.epsilon ?? input.epsilon;
  const label = resolved.label;

  // ── ONE comparison, the offline one — the conditions included ──
  //
  // Discount, currency, quantity, attributes, persona: all judged by `comparePriced` through
  // `judgePriceContext`, on the contexts this run recorded — the same function, with the same fixture, the
  // offline compare uses. A difference that only MARKS the rows (persona, scenario) is stated before them.
  //
  // This check compared each product's net price against `was.lines[0]` — the projection the offline
  // comparator calls a defect — and set a bundle's child lines aside as INFO "not in this etalon", so a child
  // price that moved passed here while the offline compare of the very same data said PRICE_MOVED. Now the
  // run is projected onto products exactly as a sweep is, and `comparePriced` judges it: one semantics,
  // including the price-book guard this check never had.
  const projection = projectRun(input);
  const comparison = comparePriced(etalon, {
    products: projection.products,
    currency: input.lines.map((l) => l.currencyIsoCode).find(Boolean) ?? "",
    pricebook: input.pricebook ?? "",
    fullWidth: false,
  });
  const markRows: ChainCheck[] = comparison.marks.map((m) => ({
    step: PRICING_STEP,
    what: `pricing context vs the etalon "${label}"`,
    status: "INFO",
    actual: m,
  }));
  if (!comparison.comparable) {
    const why = comparison.findings[0]?.note ?? Object.values(comparison.coverage.skipped)[0] ?? "not comparable";
    return [
      ...markRows,
      { step: PRICING_STEP, what: `priced etalon comparison against "${label}"`, status: "INFO", actual: `NOT COMPARABLE — ${why}` },
    ];
  }
  // The engagement's severity and waivers, through the SAME judgement the offline compare uses.
  const { findings } = judgePriced(comparison, input.compare);

  const checks: ChainCheck[] = [];
  for (const product of projection.products) {
    const code = product.code;
    const mine = findings.filter((f) => f.key === code && f.axis === PRICED_AXIS);
    const now = displayPrice(product);
    const bookValue = input.book.get(code);
    // The BOOK is named only when it disagrees with what the engine computed: then it is what separates
    // "the catalog was edited and the engine followed" from "the engine broke".
    const why =
      bookValue === undefined || now === undefined || moneyEqual(now, bookValue, epsilon)
        ? ""
        : ` — the price book says ${money(bookValue)}, so the engine is not following it`;
    const fold = projection.folded.get(code);
    const suffix = (fold ? ` (${fold} identical lines)` : "") + why;

    if (mine.some((f) => f.status === "NEW")) {
      // In the run and not in the etalon: unverified, not verified — the offline comparator's NEW.
      checks.push({ step: PRICING_STEP, what: `"${code}" price vs etalon "${label}"`, status: "INFO", expected: "not in this etalon", actual: money(now) });
      continue;
    }
    const was = etalon.products.find((p) => p.code === code);
    // Where this product STANDS in the comparison, as the comparison states it — never inferred from the
    // absence of a finding. Measured in review: a product excluded for a different discount had no finding, and
    // this loop printed it as "price matches the etalon … PASS" with expected 20, actual 999.
    const standing = comparison.products.find((p) => p.code === code);
    if (standing && standing.status !== "compared") {
      // What WAS compared for it — whether it priced at all — still reports as itself (a lost pricing result is
      // a failure under any conditions); its prices are named as not compared, with the reasons.
      for (const f of mine) checks.push(findingRow(code, f, label, suffix));
      checks.push({
        step: PRICING_STEP,
        what: `"${code}" price vs etalon "${label}" — not compared`,
        status: "INFO",
        expected: money(was ? displayPrice(was) : undefined),
        actual: `${money(now)} — ${standing.status}${standing.reasons?.length ? `: ${standing.reasons.join("; ")}` : ""}`,
      });
      continue;
    }
    if (!mine.length) {
      checks.push({
        step: PRICING_STEP,
        what: `"${code}" price matches the etalon "${label}"` + suffix,
        status: "PASS",
        expected: money(was ? displayPrice(was) : undefined),
        actual: money(now),
      });
      continue;
    }
    for (const f of mine) checks.push(findingRow(code, f, label, suffix));
  }
  for (const note of [...comparison.partial, ...projection.partial]) {
    checks.push({ step: PRICING_STEP, what: `priced etalon comparison against "${label}" — partial`, status: "INFO", actual: note });
  }

  if (!checks.length) {
    return [
      ...markRows,
      {
        step: PRICING_STEP,
        what: `priced etalon comparison against "${label}"`,
        status: "INFO",
        actual: "this run produced no priced line to compare",
      },
    ];
  }
  return [...markRows, ...checks];
}

/** One finding as a row. A waived finding is the engagement's accepted deviation: shown, never a failure. */
function findingRow(code: string, f: Finding, label: string, suffix: string): ChainCheck {
  const critical = f.severity === "CRITICAL" && !f.waived;
  return {
    step: PRICING_STEP,
    what:
      (f.field && !PRICE_FIELDS.has(f.field) ? `"${code}" ${f.field} matches the etalon "${label}"` : `"${code}" price matches the etalon "${label}"`) +
      suffix +
      (f.waived ? " — waived by the engagement" : ""),
    status: critical ? "FAIL" : "INFO",
    expected: String(f.baseline ?? "—"),
    actual: String(f.current ?? "—"),
  };
}

/** The fields whose change reads as "the price moved" — everything else is named by its field. */
const PRICE_FIELDS: ReadonlySet<string> = new Set(["netUnitPrice", "unitPrice", "grandTotal", "subtotal", "totalPrice"]);

/** What a reader means by "the product's price": the one line's net figure, or the quote total for a multi-line product. */
function displayPrice(p: PricedProduct): number | undefined {
  if (p.lines.length === 1) return p.lines[0]!.netUnitPrice ?? p.lines[0]!.unitPrice;
  return p.grandTotal ?? p.subtotal;
}

/**
 * The run as priced PRODUCTS — the sweep's projection (`priced-compare`), so the inline and offline doors
 * judge the same thing.
 *
 * Identical lines of one product FOLD into one first: a locations scenario puts one line on the quote per
 * site, and three equal lines are one price stated three times, not a product whose shape changed. Folded
 * only when the figures AGREE; the quote's totals then cover three lines against an etalon of one, so they
 * are NOT compared and the comparison says so.
 */
function projectRun(input: EtalonCheckInput): { products: PricedProduct[]; folded: Map<string, number>; partial: string[] } {
  const priceOf = (l: PricedLine): number | undefined => l.netUnitPrice ?? l.unitPrice;
  const folded = new Map<string, number>();
  const lines: PricedLine[] = [];
  const byCode = new Map<string, PricedLine[]>();
  for (const l of input.lines) {
    if (!l.productCode) {
      lines.push(l);
      continue;
    }
    byCode.set(l.productCode, [...(byCode.get(l.productCode) ?? []), l]);
  }
  for (const [code, group] of byCode) {
    const first = priceOf(group[0]!);
    if (group.length > 1 && group.every((l) => priceOf(l) === first)) {
      folded.set(code, group.length);
      lines.push(group[0]!);
    } else lines.push(...group);
  }

  const partial: string[] = [];
  const chosen = input.chosen?.length ? input.chosen : [...byCode.keys()];
  if (chosen.length === 1) {
    const code = chosen[0]!;
    const totals = folded.size ? {} : input.quoteTotals ?? {};
    if (folded.size) partial.push(`totals not compared: ${folded.get(code) ?? 0} identical lines (one per location) against an etalon of one`);
    return {
      products: [
        {
          code,
          priced: lines.length > 0,
          lines,
          ...(input.context?.[code] ? { context: input.context[code] } : {}),
          ...(totals.subtotal !== undefined ? { subtotal: totals.subtotal } : {}),
          ...(totals.grandTotal !== undefined ? { grandTotal: totals.grandTotal } : {}),
        },
      ],
      folded,
      partial,
    };
  }
  const unattributed = lines.filter((l) => !l.productCode).length;
  partial.push(
    `${chosen.length} products on one quote: each compared on its own lines, the quote's totals not compared` +
      (unattributed ? `, ${unattributed} line(s) not attributable to a chosen product` : ""),
  );
  return {
    products: chosen.map((code) => {
      const own = lines.filter((l) => l.productCode === code);
      return { code, priced: own.length > 0, lines: own, ...(input.context?.[code] ? { context: input.context[code] } : {}) };
    }),
    folded,
    partial,
  };
}
