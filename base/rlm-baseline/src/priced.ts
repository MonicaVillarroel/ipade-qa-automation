// ══════════════════════════════════════════════════════════
// ── Comparing a PRICED baseline (DATA-LAYOUT §2b) ─────────
// ══════════════════════════════════════════════════════════
//
// This file contains NO diff logic, and that is the whole design.
//
// `compareAxis` already diffs two `Row[]` with the money fields, the tolerance, the volatile set and
// the address rule all PASSED IN — which is exactly why *"add a typed per-axis diff"* is a
// do-not-undo row: one `Row`, one comparator, per-kind knowledge supplied as config. A second diff
// engine for prices would be that rule broken in a new place, and only one of the two copies would
// ever get the next fix.
//
// So what is here is a PROJECTION (`PricedProduct` → `Row`) and the two guards a price comparison
// needs that a catalog one does not: currency and price book. Severity needed nothing at all —
// `pricing` is already a BEHAVIOURAL dimension, so a money move arrives as `PRICE_MOVED` → CRITICAL
// and a `priced` flip as `FIELD_MOVED` in a behavioural dimension → CRITICAL, both from the existing
// policy. The only thing this module supplies is the dimension.

import type { Coverage, PriceContext, PricedBaseline, PricedProduct, Row } from "@rlm/contracts";
import { compareAxis, type RawFinding } from "./compare";
import { judgePriceContext, type PriceContextStatus } from "./price-context";

/**
 * The axis id a priced comparison files its findings under.
 *
 * NOT a registered axis — the registry describes what DISCOVERY reads, and no capture contains
 * computed prices. It is a stable name for a dimension of comparison, which is what `Finding.axis`
 * is used for downstream (grouping in the report, keying waivers).
 */
export const PRICED_AXIS = "pricedProducts";

/** Money fields on a projected row — the COMPUTED prices, which is what this kind exists to watch. */
const PRICED_MONEY_FIELDS = [
  "unitPrice",
  "listPrice",
  "netUnitPrice",
  "totalPrice",
  "subtotal",
  "grandTotal",
] as const;

/**
 * Carried on the row and NOT compared.
 *
 * `expectedUnitPrice` is the CONFIGURED price, and the `catalog` kind already watches it through the
 * price-book-entry axis. Comparing it here as well would report ONE change to the price book as a
 * finding under two different kinds, against two different etalons, and whoever read the second one
 * would go looking for a pricing-engine change that never happened.
 *
 * It stays on the row because it is the context a reader needs beside a computed move — but it is
 * excluded through the comparator's own exclusion seam rather than by being left out of the
 * projection, so the value is in the artifact and only the COMPARISON declines it.
 */
const CONTEXT_FIELDS: ReadonlySet<string> = new Set(["expectedUnitPrice"]);

/** One side of a priced comparison: a frozen baseline, or a sweep that just ran. */
export interface PricedSide {
  products: readonly PricedProduct[];
  currency: string;
  pricebook: string;
  /**
   * Did this sweep cover EVERY product available to its rule, or a slice?
   *
   * It decides what a baseline product's absence MEANS, and nothing else can tell:
   *
   *   slice      → nobody asked about it. Coverage, not a finding.
   *   full width → it is gone from the catalog. A real MISSING.
   *
   * Measured, and the reason this field exists: a 25-product sweep against a 207-product etalon
   * produced **182 CRITICAL MISSING and a REGRESSION verdict** while all 25 products it actually
   * compared were clean. That is the third appearance of one distinction this project has already
   * settled twice — `UNKNOWN` vs `ABSENT` on a probe, `NOT_COMPARABLE` vs defect on an axis — and it
   * had no home at product level until now. Absent → treated as a slice, which is the safe reading:
   * under-claiming coverage is honest, over-claiming it invents regressions.
   */
  fullWidth?: boolean;
  /**
   * Products the sweep ATTEMPTED but could not measure — crashed, refused, or stopped.
   *
   * Distinct from both of the above: we asked, and got no answer. Their fields are compared by
   * nobody, so leaving them in would report a crash as a price of null.
   */
  notMeasured?: readonly string[];
}

export interface PricedComparison {
  findings: RawFinding[];
  coverage: Coverage;
  /**
   * False when a guard refused and NOTHING was compared.
   *
   * This exists because `computeVerdict` returns PASS for an INFO-only finding set, which is correct
   * by design on the catalog side — *"drop a `NOT_COMPARABLE` row, or let it fail the verdict"* is a
   * do-not-undo row, because there such a row is one axis among forty-odd that WERE compared. The
   * distinction the verdict cannot see: **"a NOT_COMPARABLE row must not fail the verdict" is not
   * "a comparison that compared nothing is a pass."** The second is about empty coverage, not about
   * a severity, so the guard belongs at the door and not inside shared verdict logic. A caller that
   * prints PASS while this is false is printing a false green.
   */
  comparable: boolean;
  /**
   * Field findings swallowed by `foldPricedFlips` — one event now costs one finding instead of ten.
   * Reported so a summary can say what was folded: a fold with no trace reads as one that never fired.
   */
  folded: number;
  /** Products where the data CONTRADICTED a `priced` flip. Named, never folded. */
  contradictions: string[];
  /** Products whose per-line prices were NOT compared, with the reason. Never silently dropped. */
  partial: string[];
  /** Etalon products this sweep never asked about — coverage, not findings. */
  notAttempted: string[];
  /**
   * MARKED context differences (`judgePriceContext`) — the prices were compared, and these say the rows answer
   * a slightly different question. Every door shows them before the rows they qualify.
   */
  marks: string[];
  /**
   * Every product's place in the comparison, stated — what a door renders per product. A product with no
   * finding is a match ONLY when it is `compared`; reading "no finding" as "matched" printed a PASS for a
   * product whose prices were never compared.
   */
  products: PricedProductStatus[];
  /** Lines for the report's provenance block — what was compared against what. */
  notes: string[];
}

/** Where one product stands in a priced comparison. */
export interface PricedProductStatus {
  code: string;
  /**
   * `compared` — its prices were compared (its findings, or none, are the answer);
   * `excluded` — its pricing context is not compatible: only whether it priced at all was compared;
   * `unmeasured` — attempted and not measured (crashed, refused, stopped);
   * `not-attempted` — an etalon product this sweep never asked about.
   */
  status: "compared" | "excluded" | "unmeasured" | "not-attempted";
  /** Why it is not `compared`, when there is a reason to give. */
  reasons?: string[];
}

/**
 * Project one product onto a comparable row.
 *
 * A product with exactly ONE line gets that line's fields inline; `lineCount` is always present, so
 * a product that starts returning three lines where it returned one is a finding before anything
 * about per-line keying has to be decided.
 *
 * A MULTI-LINE product (a bundle whose children expand onto the quote) gets its totals and its
 * count, and **not** the first line's prices. Taking `lines[0]` and comparing it as "the product's
 * price" is the same defect as slicing price-book rows and calling the result N distinct products:
 * it looks like a comparison and silently measures one arbitrary member of a set. How such a product
 * SHOULD key per line is undecided on purpose — it needs data, and on the engagement org 25 of 25
 * swept products returned a single line, so there is nothing yet to decide it on.
 */
export function pricedRow(p: PricedProduct): Row {
  const row: Row = { key: p.code, priced: p.priced, lineCount: p.lines.length };
  if (p.expectedUnitPrice !== undefined) row["expectedUnitPrice"] = p.expectedUnitPrice;
  if (p.subtotal !== undefined) row["subtotal"] = p.subtotal;
  if (p.grandTotal !== undefined) row["grandTotal"] = p.grandTotal;
  const only = p.lines.length === 1 ? p.lines[0] : undefined;
  if (only) {
    if (only.quantity !== undefined) row["quantity"] = only.quantity;
    if (only.unitPrice !== undefined) row["unitPrice"] = only.unitPrice;
    if (only.listPrice !== undefined) row["listPrice"] = only.listPrice;
    if (only.netUnitPrice !== undefined) row["netUnitPrice"] = only.netUnitPrice;
    if (only.totalPrice !== undefined) row["totalPrice"] = only.totalPrice;
    if (only.currencyIsoCode !== undefined) row["currencyIsoCode"] = only.currencyIsoCode;
  }
  return row;
}

export function pricedRows(products: readonly PricedProduct[]): Row[] {
  return products.map(pricedRow);
}

/** Products carrying more than one line — reported, because they are compared less deeply. */
export function multiLineProducts(products: readonly PricedProduct[]): string[] {
  return products.filter((p) => p.lines.length > 1).map((p) => `${p.code} (${p.lines.length} lines)`);
}

// ══════════════════════════════════════════════════════════
// ── One event, one finding — folding a `priced` flip ──────
// ══════════════════════════════════════════════════════════
//
// A product that stops pricing moves TEN fields at once: `priced`, `lineCount`, `quantity`,
// `currencyIsoCode` and six money fields. Every one of the nine is a consequence of the tenth, and
// the key already names the product — so nine findings repeat what the flip said. Measured: at 207
// products with five stopping, that is 50 CRITICAL rows for 5 events, and a second real regression
// drowns in them.
//
// **The rule for when to fold, which is the part worth remembering:** fold when the consequences are
// FULLY DETERMINED by the event; keep them when each one adds information. That is why this does not
// contradict `STATE_CHANGED`, which deliberately keeps both its axis finding and every row MISSING —
// there each MISSING names WHICH row disappeared, which the axis finding cannot say. The precedent it
// follows is `NOT_COMPARABLE` (the real cause of every row finding on an unreadable axis is the axis)
// and the time rule (one named cause turns field noise into one explained finding), one level down.
//
// **The fold never goes quiet**, and never guesses. It states what it swallowed, and it refuses
// wherever the data contradicts the story: a product claiming not to have priced while still carrying
// a grand total is a data-integrity finding in its own right, and suppression must not eat it.

/**
 * Fields DERIVED from the unit price: when it moves, they move with it and add nothing.
 *
 * The second fan-out, measured on the same demonstration that found the first: one product whose
 * price changed produced FIVE CRITICAL rows — `unitPrice`, `netUnitPrice`, `totalPrice`, `subtotal`,
 * `grandTotal`, all saying `160 → 200`. At 207 products with five repriced that is 25 rows for 5
 * events, and the same drowning the flip fold exists to prevent.
 *
 * `listPrice` is NOT here. It is the book's own figure on the line, so it moving is a fact about the
 * PRICE BOOK rather than a consequence of the unit price — see the `catalog` kind, which watches the
 * book. Folding it would hide which of the two moved.
 */
const DERIVED_FROM_UNIT_PRICE: readonly string[] = [
  "netUnitPrice",
  "totalPrice",
  "subtotal",
  "grandTotal",
];

/** Fields whose movement is fully determined by a `priced` flip — nothing else. */
const CONSEQUENT_OF_FLIP: readonly string[] = [
  "lineCount",
  "quantity",
  "currencyIsoCode",
  "unitPrice",
  "listPrice",
  "netUnitPrice",
  "totalPrice",
  "subtotal",
  "grandTotal",
];

/** Empty in the sense the flip implies: no value at all, or a count of zero. */
function impliedEmpty(field: string, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return field === "lineCount" && value === 0;
}

export interface FoldedFindings {
  findings: RawFinding[];
  /** How many field findings were swallowed — for a summary line, never as the only trace. */
  folded: number;
  /** Products where the data contradicted the flip. Named, and never folded. */
  contradictions: string[];
}

/**
 * Collapse the consequences of a `priced` flip into the flip itself.
 *
 * Works in BOTH directions: a product that starts pricing is equally one event, and its consequent
 * fields are empty on the BASELINE side rather than the current one — so the side that is checked is
 * whichever one says `priced: false`, not a fixed one.
 *
 * Order is preserved exactly: findings are filtered in place rather than regrouped, because
 * `compareAxis` output is sorted by (key, field) and a suite asserts that shuffling the input cannot
 * change the output.
 */
export function foldPricedFlips(findings: readonly RawFinding[]): FoldedFindings {
  const flipByKey = new Map<string, RawFinding>();
  for (const f of findings) {
    if (f.field === "priced" && f.status === "FIELD_MOVED") flipByKey.set(f.key, f);
  }
  // Still runs the PRICE fold. The first version returned here outright, and that early exit skipped
  // the second fold in exactly its most common case — a price moved and nothing flipped, which is what
  // a normal repricing looks like. Caught by the test that asserted one row instead of five.
  if (!flipByKey.size) {
    return foldPriceMoves({ findings: [...findings], folded: 0, contradictions: [] });
  }

  // Per key: which fields are safe to fold, and which contradict the flip.
  const swallowed = new Map<string, string[]>();
  const conflicting = new Map<string, string[]>();
  for (const f of findings) {
    const flip = flipByKey.get(f.key);
    if (!flip || f === flip || !f.field || !CONSEQUENT_OF_FLIP.includes(f.field)) continue;
    // The side that claims not to have priced is the side whose fields must be empty.
    const goneSide = flip.current === false ? f.current : f.baseline;
    const bucket = impliedEmpty(f.field, goneSide) ? swallowed : conflicting;
    bucket.set(f.key, [...(bucket.get(f.key) ?? []), f.field]);
  }

  const out: RawFinding[] = [];
  let folded = 0;
  for (const f of findings) {
    const flip = flipByKey.get(f.key);
    if (flip && f === flip) {
      const eaten = swallowed.get(f.key) ?? [];
      const clash = conflicting.get(f.key) ?? [];
      const direction = flip.current === false ? "stopped pricing" : "started pricing";
      out.push({
        ...f,
        note:
          `${direction}` +
          (eaten.length
            ? ` — ${eaten.length} consequent field finding(s) folded into this one ` +
              `(${eaten.join(", ")}): all follow from the lines ` +
              `${flip.current === false ? "disappearing" : "appearing"}`
            : "") +
          (clash.length
            ? ` — NOT folded for ${clash.join(", ")}: those still carry a value, which contradicts ` +
              `${direction} and is reported separately`
            : ""),
      });
      folded += eaten.length;
      // The contradiction is the finding, and no single field says it: "this product claims not to
      // have priced while still carrying a total" is a statement about the COMBINATION.
      if (clash.length) {
        out.push({
          axis: f.axis,
          key: f.key,
          status: "FIELD_MOVED",
          field: "priced/consistency",
          baseline: String(flip.baseline),
          current: String(flip.current),
          note:
            `data integrity: \`priced\` is ${String(flip.current)} while ${clash.join(", ")} ` +
            `still carr${clash.length === 1 ? "ies" : "y"} a value. One of the two is wrong, and ` +
            `which one cannot be decided from this comparison`,
        });
      }
      continue;
    }
    if (flip && f.field && (swallowed.get(f.key) ?? []).includes(f.field)) continue;
    out.push(f);
  }
  return foldPriceMoves({
    findings: out,
    folded,
    contradictions: [...conflicting.entries()].map(([key, fields]) => `${key} (${fields.join(", ")})`),
  });
}

/**
 * Collapse the fields DERIVED from a unit price into the unit-price move itself.
 *
 * Same rule as the flip fold — fold when the consequences are fully determined by the event — applied
 * to the second fan-out: `unitPrice: 160 → 200` drags `netUnitPrice`, `totalPrice`, `subtotal` and
 * `grandTotal` along, and four rows repeat what the first one said.
 *
 * **A derived field that moved while the unit price did NOT is never folded, and it is not treated as
 * a contradiction either.** That distinction matters and the flip fold's vocabulary does not fit it: a
 * `priced: false` row carrying a grand total is genuinely self-contradictory, but a net price moving
 * under a steady list price is a perfectly coherent event with a DIFFERENT cause — a discount, an
 * adjustment or a pricing rule. Calling it an integrity problem would send the reader hunting a
 * corrupt row instead of a changed rule, so it keeps its own finding and the note names the cause
 * class.
 */
export function foldPriceMoves(input: FoldedFindings): FoldedFindings {
  const movedUnit = new Set(
    input.findings.filter((f) => f.field === "unitPrice" && f.status === "PRICE_MOVED").map((f) => f.key),
  );
  // Keys where a derived field moved on its own — the unit price held, so the cause is downstream.
  const derivedOnly = new Map<string, string[]>();
  for (const f of input.findings) {
    if (!f.field || !DERIVED_FROM_UNIT_PRICE.includes(f.field) || movedUnit.has(f.key)) continue;
    derivedOnly.set(f.key, [...(derivedOnly.get(f.key) ?? []), f.field]);
  }

  const swallowed = new Map<string, string[]>();
  for (const f of input.findings) {
    if (!f.field || !movedUnit.has(f.key) || !DERIVED_FROM_UNIT_PRICE.includes(f.field)) continue;
    swallowed.set(f.key, [...(swallowed.get(f.key) ?? []), f.field]);
  }

  let folded = input.folded;
  const out: RawFinding[] = [];
  for (const f of input.findings) {
    if (f.field === "unitPrice" && movedUnit.has(f.key)) {
      const eaten = swallowed.get(f.key) ?? [];
      folded += eaten.length;
      out.push({
        ...f,
        note:
          (f.note ? `${f.note} · ` : "") +
          (eaten.length
            ? `${eaten.length} derived field(s) folded into this one (${eaten.sort().join(", ")}): ` +
              `each follows from the unit price moving`
            : "the unit price moved and nothing derived from it did"),
      });
      continue;
    }
    if (f.field && movedUnit.has(f.key) && DERIVED_FROM_UNIT_PRICE.includes(f.field)) continue;
    if (f.field && derivedOnly.get(f.key)?.includes(f.field)) {
      out.push({
        ...f,
        note:
          (f.note ? `${f.note} · ` : "") +
          "the LIST price did not move, so this is downstream of it — a discount, an adjustment or a " +
          "pricing rule changed, not the product's price",
      });
      continue;
    }
    out.push(f);
  }
  return { ...input, findings: out, folded };
}

/**
 * Compare a sweep against a frozen priced baseline.
 *
 * The two guards, and why refusing beats comparing:
 *
 * - **currency** — the same product at 50 USD and 50 CAD is not the same price, and diffing them
 *   would report every product in the sweep as a CRITICAL price move while nothing about the org
 *   changed. The catalog comparator already refuses across currencies; this is the same rule.
 * - **price book** — a different book is a different set of prices by definition. Comparing across
 *   them answers a question nobody asked and buries the one real answer under N false ones.
 *
 * Both are `NOT_COMPARABLE` (INFO) plus a coverage line, never a silent empty result: "we could not
 * compare" reported as "nothing changed" is the failure this project already refuses on the catalog
 * side, and it is worse here, because a green priced PASS is what someone ships on.
 */
export function comparePriced(baseline: PricedBaseline, current: PricedSide): PricedComparison {
  const notes = [
    `baseline "${baseline.label}" · from run ${baseline.fromRun} · frozen ${baseline.frozenAt}`,
    `epsilon ${baseline.epsilon} (from the baseline file, not this run's default)`,
  ];

  // ── Gate the comparison by what this sweep ACTUALLY ASKED ──
  //
  // A baseline product the sweep never attempted is not missing from the catalog; nobody asked about
  // it. Left in the UNION it becomes a CRITICAL MISSING, and 182 of those turned a run whose every
  // compared product was clean into a REGRESSION. So the etalon side is narrowed to what was
  // attempted, and what was dropped is NAMED in coverage — the same treatment an unreadable axis
  // gets, one level down.
  //
  // On a FULL-WIDTH sweep nothing is dropped, because there absence is the real finding: the rule
  // offered every product it could and this one was not among them.
  const attempted = new Set(current.products.map((p) => p.code));
  const unmeasured = new Set(current.notMeasured ?? []);
  const notAttempted = current.fullWidth
    ? []
    : baseline.products.filter((p) => !attempted.has(p.code)).map((p) => p.code);
  const skippedCodes = new Set([...notAttempted, ...unmeasured]);

  const measuredLeft = baseline.products.filter((p) => !skippedCodes.has(p.code));
  const measuredRight = current.products.filter((p) => !skippedCodes.has(p.code));

  // ── Then, separately, the CONDITIONS — `judgePriceContext`, per product ──
  //
  // After the measurement gate, never instead of it: a product that priced nothing is a finding, and it
  // must not be explained away as a context mismatch. Each pair is judged on what both sides recorded; a
  // side's top-level currency and book (and the etalon's persona) fill in for a product that predates
  // per-product contexts. Anything but `compatible` leaves the comparison BY NAME, with its reasons.
  const etalonContext = (p: PricedProduct): PriceContext => ({
    ...(baseline.currency ? { currency: baseline.currency } : {}),
    ...(baseline.pricebook ? { pricebook: baseline.pricebook } : {}),
    ...(baseline.persona ? { persona: baseline.persona } : {}),
    ...p.context,
  });
  const runContext = (p: PricedProduct): PriceContext => ({
    ...(current.currency ? { currency: current.currency } : {}),
    ...(current.pricebook ? { pricebook: current.pricebook } : {}),
    ...p.context,
  });
  const excluded: Array<{ code: string; status: PriceContextStatus; reasons: string[] }> = [];
  const marks = new Set<string>();
  for (const now of measuredRight) {
    const was = measuredLeft.find((p) => p.code === now.code);
    if (!was) continue;
    const verdict = judgePriceContext(etalonContext(was), runContext(now));
    for (const m of verdict.marks) marks.add(m);
    if (verdict.status !== "compatible") excluded.push({ code: now.code, status: verdict.status, reasons: verdict.reasons });
  }
  const excludedCodes = new Set(excluded.map((e) => e.code));
  const leftSide = measuredLeft.filter((p) => !excludedCodes.has(p.code));
  const rightSide = measuredRight.filter((p) => !excludedCodes.has(p.code));

  // ── An excluded product still answers ONE question: did it price at all? ──
  //
  // Its NUMBERS cannot be compared under different conditions; whether the engine produced a result is not a
  // condition-dependent fact. Measured in review: a measured product with no lines and a different discount
  // came back as NOT_COMPARABLE only — the loss of pricing was explained away by the mismatch. So the excluded
  // pairs are compared on `priced` alone, through the same comparator and the same flip fold.
  const excludedFacts = compareAxis(
    measuredLeft.filter((p) => excludedCodes.has(p.code)).map((p) => ({ key: p.code, priced: p.priced })),
    measuredRight.filter((p) => excludedCodes.has(p.code)).map((p) => ({ key: p.code, priced: p.priced })),
    { axis: PRICED_AXIS, moneyFields: PRICED_MONEY_FIELDS, epsilon: baseline.epsilon },
  );

  // Every product's place in this comparison, STATED — never inferred from the absence of a finding. A
  // consumer that read "no finding" as "matched" printed PASS for a product it had excluded (review, inline).
  const products: PricedProductStatus[] = [
    ...current.products.map((p): PricedProductStatus => {
      if (unmeasured.has(p.code)) return { code: p.code, status: "unmeasured" };
      const e = excluded.find((x) => x.code === p.code);
      return e ? { code: p.code, status: "excluded", reasons: [`pricing context ${e.status}`, ...e.reasons] } : { code: p.code, status: "compared" };
    }),
    ...notAttempted.map((code): PricedProductStatus => ({ code, status: "not-attempted" })),
  ];

  // Nothing left to compare — no numbers and no change in whether anything priced: one NOT_COMPARABLE
  // finding per distinct reason (a currency difference across 200 products is one statement, not 200).
  if (excluded.length && !leftSide.length && !excludedFacts.length) {
    const byReason = new Map<string, string[]>();
    for (const e of excluded) {
      const why = `${e.status}: ${e.reasons.join("; ")}`;
      byReason.set(why, [...(byReason.get(why) ?? []), e.code]);
    }
    return {
      findings: [...byReason].map(([why, codes]) => ({
        axis: PRICED_AXIS,
        key: "pricing context",
        status: "NOT_COMPARABLE" as const,
        note: `${codes.length} product(s) (${codes.slice(0, 5).join(", ")}${codes.length > 5 ? ", …" : ""}) — ${why}`,
      })),
      coverage: {
        compared: [],
        skipped: {
          [PRICED_AXIS]:
            `not compared: the pricing context of every measured product differs from the etalon's or is ` +
            `not recorded — ${[...byReason.keys()][0]}`,
        },
      },
      comparable: false,
      folded: 0,
      contradictions: [],
      partial: [],
      notAttempted,
      marks: [...marks],
      products,
      notes,
    };
  }


  // ── A sweep in which NOTHING priced is compared, and said once ──
  //
  // This was a refusal (NOT_COMPARABLE) for the case where every product came back priceless, written
  // when a run against a non-pricing scenario produced exactly that shape. It no longer can: `prices` is
  // recorded only when the pricing step ran (`quote-run.ts`, guarded by `lineIds`), so a product nobody
  // priced arrives in `notMeasured` and is gated out above. Everything still here was MEASURED, and a
  // measured total loss of pricing is the worst regression this comparison can report. Measured on the
  // refusal: two products losing their prices read NOT_COMPARABLE while one product doing the same read
  // REGRESSION — the same event, two verdicts. The statement is kept, as a note beside the findings.
  if (leftSide.length > 1 && leftSide.some((p) => p.priced) && rightSide.length > 0 && !rightSide.some((p) => p.priced)) {
    notes.push(
      `not one measured product in this run carries a priced line, while the etalon has ` +
        `${leftSide.filter((p) => p.priced).length} — every one of them is reported below`,
    );
  }

  const rawFindings = [...excludedFacts, ...compareAxis(pricedRows(leftSide), pricedRows(rightSide), {
    axis: PRICED_AXIS,
    moneyFields: PRICED_MONEY_FIELDS,
    // FROM THE BASELINE FILE. A run comparing under its own default tolerance is comparing against
    // a different definition of "unchanged" than the one that was frozen, and nothing in the output
    // would say so.
    epsilon: baseline.epsilon,
    // The comparator's exclusion seam, used for a field that is CONTEXT here and OWNED by the
    // catalog kind — see `CONTEXT_FIELDS`.
    volatileFields: CONTEXT_FIELDS,
  })];

  // Folded HERE rather than at the door, so every caller gets one finding per event and none has to
  // remember a post-processing step. `folded` and `contradictions` ride along so a summary can state
  // what happened — a swallowed finding with no trace reads as one that never fired.
  const flips = foldPricedFlips(rawFindings);

  // A product we asked about and could not measure is NOT_COMPARABLE — INFO, visible, and not a
  // defect. "We were blocked from asking" is not "the answer is no", the same rule the catalog side
  // applies to an axis.
  const unmeasuredFindings: RawFinding[] = [...unmeasured]
    .filter((code) => attempted.has(code))
    .sort()
    .map((code) => ({
      axis: PRICED_AXIS,
      key: code,
      status: "NOT_COMPARABLE" as const,
      note:
        "the sweep attempted this product and could not measure it (crashed, refused or stopped), " +
        "so its prices were compared by nothing — a crash must not read as a price of null",
    }));

  const partial = multiLineProducts(rightSide);
  // ── The GENERAL rule, not just the guarded cases ──
  //
  // `comparable` was introduced for the two named guards (currency, price book) and left `true`
  // everywhere else, which made it a statement about THOSE GUARDS rather than about coverage. Reached
  // without any guard firing — a sweep that shares no product with the etalon — the result was zero
  // findings, `comparable: true`, and a printed PASS over nothing. So the flag now says what it always
  // claimed to: nothing compared is not a pass, whatever the reason nothing was compared.
  // An excluded pair counts: whether it priced WAS compared (it reaches here only with such a finding, or
  // beside products whose numbers were compared).
  const comparedSomething = leftSide.length > 0 || excluded.length > 0;
  return {
    findings: [...flips.findings, ...unmeasuredFindings],
    folded: flips.folded,
    contradictions: flips.contradictions,
    comparable: comparedSomething,
    coverage: {
      // Never claims the axis was compared when no row was. A coverage line saying "compared" over
      // zero rows is the same false statement as the verdict it feeds.
      compared: comparedSomething ? [PRICED_AXIS] : [],
      skipped: {
        ...(comparedSomething
          ? {}
          : {
              [PRICED_AXIS]:
                "not compared: this run and the etalon have no product in common, so there was " +
                "nothing to compare — check that both describe the same catalog and currency",
            }),
        ...(notAttempted.length
          ? {
              [`${PRICED_AXIS}: not attempted`]:
                `${leftSide.length} of ${baseline.products.length} etalon product(s) compared — the ` +
                `other ${notAttempted.length} were not in this sweep's width, so nothing was asked ` +
                `about them. Run a full-width sweep to cover them; absence here is coverage, not a ` +
                `regression`,
            }
          : {}),
        ...(unmeasured.size
          ? {
              [`${PRICED_AXIS}: not measured`]:
                `${unmeasured.size} product(s) were attempted and could not be measured, so their ` +
                `prices were compared by nothing`,
            }
          : {}),
        ...(excluded.length
          ? {
              [`${PRICED_AXIS}: pricing context`]:
                `${excluded.length} product(s) whose prices were not compared — their pricing context differs ` +
                `from the etalon's or is not recorded; whether each priced at all WAS compared. Each is named ` +
                `with its reasons: ${excluded.map((e) => `"${e.code}" (${e.status}: ${e.reasons.join("; ")})`).join(", ")}`,
            }
          : {}),
        ...(multiLineProducts(rightSide).length
          ? {
              [`${PRICED_AXIS}: per-line prices`]:
                `${multiLineProducts(rightSide).length} product(s) carry more than one line, so their totals and line ` +
                `count were compared and their per-line prices were not — ${multiLineProducts(rightSide).join(", ")}`,
            }
          : {}),
      },
    },
    partial,
    notAttempted,
    marks: [...marks],
    products,
    notes: [
      ...notes,
      `${baseline.products.length} product(s) frozen · ${current.products.length} in this run` +
        ` · ${leftSide.length} compared` +
        (current.fullWidth ? " · full-width sweep, so an absent product IS missing" : ""),
      `currency ${current.currency || "unknown"} · book ${current.pricebook || "unknown"}`,
    ],
  };
}
