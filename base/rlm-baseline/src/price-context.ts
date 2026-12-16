// ══════════════════════════════════════════════════════════
// ── judgePriceContext — may these two prices be compared? ──
// ══════════════════════════════════════════════════════════
//
// The ONE answer to "were these two prices measured under the same conditions", asked by `comparePriced`
// for every product before a single number is compared — so a run's inline etalon rows and the offline
// compare cannot disagree about it. They did: the inline check refused a discounted run and marked a persona,
// the offline compare knew neither, and both compared a quantity-3 line against a quantity-1 etalon.
//
// Three answers, never two. `unknown` exists because the absence of a fact is not a match: an etalon frozen
// before it recorded its quantity has not said its quantity was 1, and comparing on that assumption reports
// a regression — or a pass — about a question nobody can state.
//
// This judges the CONDITIONS only. Whether the product was measured at all — priced, priced nothing, never
// reached the pricing step — is the comparison's own business, decided separately and never explained away
// as a context mismatch.

import type { PriceContext } from "@rlm/contracts";

export type PriceContextStatus = "compatible" | "incompatible" | "unknown";

export interface PriceContextVerdict {
  status: PriceContextStatus;
  /** Why it is not compatible — one sentence per dimension. Empty when compatible. */
  reasons: string[];
  /**
   * MARKED differences: the prices are still compared, and the reader is told the rows answer a slightly
   * different question (another persona may be allowed to see or pay something else).
   */
  marks: string[];
}

type Key = keyof PriceContext;

/** A different value here is a different question. */
const DEFINING: ReadonlyArray<readonly [Key, string]> = [
  ["currency", "currency"],
  ["pricebook", "price book"],
  ["quantity", "quantity"],
  ["discountPercent", "discount"],
  ["sellingModel", "selling model"],
  ["productsOnQuote", "number of products on the quote"],
  ["attributes", "attribute values set by the run"],
];

/** A different value here is stated, never refused. */
const MARKED: ReadonlyArray<readonly [Key, string]> = [
  ["scenario", "scenario"],
  ["persona", "persona"],
];

/** For messages only — never for deciding (see `same`). */
const show = (v: PriceContext[Key]): string => {
  if (v === undefined) return "not recorded";
  if (typeof v === "object") {
    const pairs = Object.entries(v).sort(([a], [b]) => a.localeCompare(b));
    return pairs.length ? pairs.map(([k, x]) => `${k}=${x}`).join(", ") : "none";
  }
  return String(v);
};

/**
 * Equality on the VALUES, never on their display: `show` joins a map into "k=v, k=v", so `{ A: "x, B=y" }` and
 * `{ A: "x", B: "y" }` printed alike and were judged the same conditions (review). A map is compared as its
 * entries sorted by key, serialised; a number stays a number ("1" is not 1).
 */
const canonical = (v: PriceContext[Key]): string =>
  typeof v === "object" && v !== null
    ? JSON.stringify(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : JSON.stringify(v);

const same = (a: PriceContext[Key], b: PriceContext[Key]): boolean => canonical(a) === canonical(b);

export function judgePriceContext(etalon: PriceContext | undefined, run: PriceContext | undefined): PriceContextVerdict {
  const was = etalon ?? {};
  const now = run ?? {};
  const differs: string[] = [];
  const unknown: string[] = [];
  for (const [key, what] of DEFINING) {
    const a = was[key];
    const b = now[key];
    if (a === undefined || b === undefined) {
      unknown.push(
        a === undefined && b === undefined
          ? `neither side records its ${what}`
          : a === undefined
            ? `the etalon does not record its ${what} (frozen before etalons recorded it) — refreeze to compare`
            : `this run does not record its ${what}`,
      );
    } else if (!same(a, b)) {
      differs.push(`${what} differs — the etalon "${show(a)}", this run "${show(b)}"`);
    }
  }
  const marks: string[] = [];
  for (const [key, what] of MARKED) {
    const a = was[key];
    const b = now[key];
    if (a === undefined && b === undefined) continue;
    if (a === undefined || b === undefined) {
      marks.push(`${what} not compared: ${a === undefined ? "the etalon records none" : "this run records none"}`);
    } else if (!same(a, b)) {
      marks.push(
        `${what}: the etalon "${show(a)}", this run "${show(b)}" — prices still compared, but a difference may be ` +
          `what this ${what} is allowed to see or pay rather than a regression`,
      );
    }
  }
  if (differs.length) return { status: "incompatible", reasons: differs, marks };
  if (unknown.length) return { status: "unknown", reasons: unknown, marks };
  return { status: "compatible", reasons: [], marks };
}
