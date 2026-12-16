// ══════════════════════════════════════════════════════════
// ── A run's currency — NAMED, and checked before anything is written ─
// ══════════════════════════════════════════════════════════
//
// A quote has one currency, and three things have to agree on it: the records a run creates, the price book
// entries it places, and any currency the scenario sets on the Quote itself. They disagreed quietly. A scenario
// could name a currency for its records while the product selection went on choosing "the widest" currency in
// the book — records in one, entries in another, found out by the platform several steps later, on the line.
//
// The rule here is deliberately the narrow one: a run's currency is NAMED — by the caller, else by the
// scenario — or it is not set at all. It is never worked out from the entries. A run that names none behaves
// exactly as it always has, and nothing in this file is reached for it.
//
// What a NAMED currency buys: the selection is restricted to it, and every way the run could still end up in
// two currencies is a refusal before the first record exists.
//
// ── What does not count as named ──
//
// A sweep hands each of its units the currency of the set it selected. That is a hand-off, not an intent:
// nobody asked for that currency, the sweep worked it out. A unit therefore receives it MARKED
// (`currencyOrigin: "sweep-selection"`) and applies none of these checks — it creates its records in that
// currency exactly as before. Only the sweep's own code sets the mark, and only when no one named a currency;
// the request normalizers do not let it in from outside, because a mark that switches checks off is not
// something a caller gets to send.
//
// Pure: no org, no file. The run and the sweep both call these — one rule, not two.

/** Where a run's currency came from. */
export type CurrencyOrigin = "caller" | "scenario" | "sweep-selection";

/** A currency somebody ASKED for. */
export interface NamedCurrency {
  currency: string;
  by: "caller" | "scenario";
}

/** What a run was given: the currency it creates records in, and whether anyone named it. */
export interface RunCurrency {
  /** The currency the records are created in — named, or handed down by a sweep. Absent → the org default. */
  currency?: string;
  origin?: CurrencyOrigin;
  /** Present only for a named currency; absent for a sweep's hand-off and for no currency at all. */
  named?: NamedCurrency;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * Read a run's currency off its request and its scenario.
 *
 * The request wins over the scenario — the caller naming a currency is the more specific statement of intent,
 * the same precedence the price book has.
 */
export function runCurrencyOf(
  req: { currency?: string; currencyOrigin?: CurrencyOrigin },
  scenarioContext: Readonly<Record<string, unknown>> | undefined,
): RunCurrency {
  const asked = text(req.currency);
  if (asked) {
    if (req.currencyOrigin === "sweep-selection") return { currency: asked, origin: "sweep-selection" };
    return { currency: asked, origin: "caller", named: { currency: asked, by: "caller" } };
  }
  const fromScenario = text(scenarioContext?.["currency"]);
  if (fromScenario) return { currency: fromScenario, origin: "scenario", named: { currency: fromScenario, by: "scenario" } };
  return {};
}

const who = (n: NamedCurrency) => (n.by === "caller" ? "the run names" : "the scenario names");

/**
 * The scenario's own Quote fields against the named currency.
 *
 * `quoteFields` are laid over the Quote's payload last, so a `CurrencyIsoCode` there silently replaces the
 * currency every other record was created in. Equal is fine; different is two currencies in one transaction.
 */
export function quoteFieldsRefusal(named: NamedCurrency, quoteFields: Readonly<Record<string, unknown>> | undefined): string | undefined {
  if (!quoteFields || !("CurrencyIsoCode" in quoteFields)) return undefined;
  const set = quoteFields["CurrencyIsoCode"];
  if (set === named.currency) return undefined;
  return (
    `${who(named)} currency ${named.currency}, and the scenario's quoteFields set the Quote's CurrencyIsoCode to ` +
    `${JSON.stringify(set)} — the Quote would be created in a currency its Account and Opportunity are not in. ` +
    "Make the two agree, or drop one. Nothing was created."
  );
}

/**
 * The pool a selection chose from against the named currency.
 *
 * `poolCurrencies` is the pool BY ROLE in the resolved book, before any currency filter: distinct products per
 * raw `CurrencyIsoCode`, with `""` for entries whose currency the capture does not carry.
 *
 * Only what a run will PLACE is judged. No step places products, no capture, or a pool that is empty whatever
 * the currency — nothing will be placed, so nothing can disagree, and each of those keeps the behaviour it
 * already has (the product step skips and says so).
 */
export function poolRefusal(o: {
  named: NamedCurrency;
  placesProducts: boolean;
  captureRead: boolean;
  poolCurrencies: Readonly<Record<string, number>> | undefined;
  pricebook?: string;
}): string | undefined {
  if (!o.placesProducts || !o.captureRead || !o.poolCurrencies) return undefined;
  const all = Object.entries(o.poolCurrencies).filter(([, n]) => n > 0);
  if (!all.length) return undefined;
  const known = all.map(([c]) => c).filter((c) => c !== "").sort();
  const book = o.pricebook ? `price book "${o.pricebook}"` : "the resolved price book";
  if (!known.length) {
    return (
      `${who(o.named)} currency ${o.named.currency}, and the capture does not record a currency on the entries of ` +
      `${book} — that the products this run would place are priced in ${o.named.currency} cannot be shown. ` +
      "Run `npm run discover` for a fresh capture. Nothing was created."
    );
  }
  if (!known.includes(o.named.currency)) {
    return (
      `${who(o.named)} currency ${o.named.currency}, and ${book} holds no matching product priced in it — ` +
      `its entries are in ${known.join(", ")}. Name a currency the book carries, or the book that carries ` +
      `${o.named.currency}. Nothing was created.`
    );
  }
  return undefined;
}

/**
 * The entries a run is about to place against the named currency — the check a hand-picked entry needs, and
 * the second fence behind a selection that was already restricted.
 *
 * An entry whose currency the capture does not carry is refused, not waved through: "not shown to differ" is
 * not "shown to match".
 */
export function chosenRefusal(o: {
  named: NamedCurrency;
  placesProducts: boolean;
  chosen: readonly { code: string; currency?: string }[];
}): string | undefined {
  if (!o.placesProducts || !o.chosen.length) return undefined;
  const unknown = o.chosen.filter((c) => !c.currency).map((c) => c.code);
  if (unknown.length) {
    return (
      `${who(o.named)} currency ${o.named.currency}, and the capture carries no currency for the chosen ` +
      `entr${unknown.length === 1 ? "y" : "ies"} of ${unknown.join(", ")} — that ${unknown.length === 1 ? "it is" : "they are"} ` +
      `priced in ${o.named.currency} cannot be shown. Run \`npm run discover\` for a fresh capture. Nothing was created.`
    );
  }
  const other = o.chosen.filter((c) => c.currency !== o.named.currency);
  if (other.length) {
    return (
      `${who(o.named)} currency ${o.named.currency}, and the chosen entr${other.length === 1 ? "y" : "ies"} ` +
      `${other.map((c) => `${c.code} (${c.currency})`).join(", ")} ${other.length === 1 ? "is" : "are"} priced in another — ` +
      "a quote has one currency. Choose entries in the named currency, or name theirs. Nothing was created."
    );
  }
  return undefined;
}
