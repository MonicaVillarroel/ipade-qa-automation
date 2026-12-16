// The observation, version 1 (docs/REDESIGN.md §11.2 and §11.0a, step B1.4, 2026-12-04): what the org holds after a
// stage, in one shape whatever the door, read by query (and, on the screen door only, what the page showed). The
// ends a run can reach are defined here once, by those facts, never by an executor saying it got there.
//
// Two kinds of "nothing", kept apart (§11.0a point 2):
//   - acquired and found empty or absent: evidence. A value read and empty is `null`; a row or control looked for and
//     not there is named in `absent`. The checks judge it against the plan (a missing line can be the defect);
//   - not acquired (the query failed, the page could not be reached): the tool's failure, not the org's. The reader
//     throws `NotAcquired`; a value is never filled in for it. The run then takes the existing stopped path.
//
// Not wired yet (B2.1 writes `observations/<stage>.json`); no test imports this file. The fields are of standard
// objects (Account, Quote, QuoteLineItem, PricebookEntry), so the shape is the tool's; which statuses mean "first"
// and "priced" are the client's (`EndRules`).

import { soldProducts } from "./outcome";
import type { Plan } from "./plan";

export const OBSERVATION_VERSION = 1;
export const STAGES = ["customer", "quote", "lines", "price"] as const;
export type Stage = (typeof STAGES)[number];
export type ObservedDoor = "ui" | "api" | "setup";

export interface ObservedCustomer {
  accountId: string | null;
  accountName: string | null;
  country: string | null;
  contactId: string | null;
  opportunityId: string | null;
  opportunityRecordType: string | null;
  locationAccounts: number | null;
}
export interface ObservedQuote {
  quoteId: string | null;
  number: string | null;
  currency: string | null;
  priceBook: string | null;
  status: string | null;
}
export interface ObservedLine {
  code: string;
  name: string;
  quantity: number | null;
  entryId: string | null;
  listPrice: number | null;
  unitPrice: number | null;
  sellingModel: string | null;
  /** A bundle's component names its root; null on a root or a flat line. */
  parentCode: string | null;
  attributes: Record<string, string | null> | null;
  promotions: string[] | null;
  discountPct: number | null;
}
export interface ObservedPrice {
  pricingStatus: string | null;
  total: number | null;
  linesPriced: number | null;
  /** The org's message when it refused (a closed product's line); null when it refused nothing. */
  refused: string | null;
}

export interface Observation {
  version: 1;
  stage: Stage;
  /** `setup`: made through the API on a stage the scenario tests on screen. */
  door: ObservedDoor;
  /** ISO time of the read. */
  at: string;
  /** Names of the `run.snap()`s it was built from, so the report links them. */
  queries: string[];
  customer?: ObservedCustomer;
  quote?: ObservedQuote;
  lines?: ObservedLine[];
  price?: ObservedPrice;
  /**
   * Stage `lines`, screen door only (2026-12-04): whether the catalog offered each product looked for, by product
   * code. `false` is acquired absence (Browse Catalogs answered "No results found" for it): evidence that a product
   * expected not to be offered was not. A product not looked for has no key; a key left `undefined` is not acquired.
   */
  offered?: Record<string, boolean>;
  /** Screen door only: what the page showed, by name, as text. */
  shown?: Record<string, string | null>;
  /** Rows or controls looked for and found absent ("line:<code>", "shown:<name>"): evidence, never a reader's failure. */
  absent?: string[];
}

/** The reader could not acquire a fact: the tool's failure. The stage's step throws it and the run takes the stopped path. */
export class NotAcquired extends Error {
  constructor(
    readonly stage: Stage,
    readonly what: string,
    why?: string,
  ) {
    super(`could not read ${what} after stage ${stage}${why ? `: ${why}` : ""} (the tool's failure, not the org's: tried once more, then the run stops)`);
    this.name = "NotAcquired";
  }
}

/** A value a reader acquired: `null` (read, empty) passes; `undefined` (never read) throws `NotAcquired`. */
export function acquired<T>(value: T | undefined, stage: Stage, what: string): T {
  if (value === undefined) throw new NotAcquired(stage, what);
  return value;
}

const PART_FIELDS: Record<"customer" | "quote" | "price", string[]> = {
  customer: ["accountId", "accountName", "country", "contactId", "opportunityId", "opportunityRecordType", "locationAccounts"],
  quote: ["quoteId", "number", "currency", "priceBook", "status"],
  price: ["pricingStatus", "total", "linesPriced", "refused"],
};
const LINE_FIELDS = ["code", "name", "quantity", "entryId", "listPrice", "unitPrice", "sellingModel", "parentCode", "attributes", "promotions", "discountPct"];

/** Every field the shape names that holds `undefined` (not acquired), as "<part>.<field>". */
function unacquired(o: Partial<Observation>): string[] {
  const out: string[] = [];
  for (const part of ["customer", "quote", "price"] as const) {
    const v = o[part] as Record<string, unknown> | undefined;
    if (v) for (const f of PART_FIELDS[part]) if (v[f] === undefined) out.push(`${part}.${f}`);
  }
  (o.lines ?? []).forEach((l, i) => {
    for (const f of LINE_FIELDS) if ((l as unknown as Record<string, unknown>)[f] === undefined) out.push(`lines[${i}].${f}`);
  });
  for (const [k, v] of Object.entries(o.shown ?? {})) if (v === undefined) out.push(`shown.${k}`);
  for (const [k, v] of Object.entries(o.offered ?? {})) if (v === undefined) out.push(`offered.${k}`);
  return out;
}

/** Problems of an observation's shape (none: it is one). Not acquired values are refused by `observation`, not here. */
export function validateObservation(o: unknown): string[] {
  const out: string[] = [];
  if (!o || typeof o !== "object") return ["an observation is an object"];
  const x = o as Partial<Observation>;
  if (x.version !== OBSERVATION_VERSION) out.push(`version must be ${OBSERVATION_VERSION}`);
  if (!STAGES.includes(x.stage as Stage)) out.push(`stage must be one of ${STAGES.join(", ")}`);
  if (!["ui", "api", "setup"].includes(x.door as string)) out.push("door must be ui, api or setup");
  if (typeof x.at !== "string" || Number.isNaN(Date.parse(x.at))) out.push("at must be an ISO time");
  if (!Array.isArray(x.queries)) out.push("queries must list the kept queries it was built from");
  if (x.shown && x.door !== "ui") out.push("shown is the screen door's only: the page was not looked at on this door");
  if (x.lines && !Array.isArray(x.lines)) out.push("lines must be a list");
  if (x.absent && (!Array.isArray(x.absent) || x.absent.some((a) => typeof a !== "string"))) out.push("absent must list names");
  if (x.offered !== undefined) {
    if (!x.offered || typeof x.offered !== "object" || Array.isArray(x.offered)) out.push("offered is an object of product code → true or false");
    else {
      if (x.stage !== "lines") out.push("offered is a fact of the lines stage: what the catalog offered when the products were added");
      if (x.door !== "ui") out.push("offered is the screen door's only: the catalog browser was not used on this door");
      if (Object.values(x.offered).some((v) => v !== undefined && typeof v !== "boolean")) out.push("offered holds true or false per product code");
    }
  }
  return out;
}

/**
 * An observation, checked: its shape, and that every value is acquired. A value left `undefined` throws
 * `NotAcquired` (the run stops); `null` and `absent` are kept as evidence.
 */
export function observation(o: Omit<Observation, "version"> & { version?: 1 }): Observation {
  const full = { ...o, version: OBSERVATION_VERSION } as Observation;
  const problems = validateObservation(full);
  if (problems.length) throw new Error(`not an observation: ${problems.join("; ")}`);
  const missing = unacquired(full);
  if (missing.length) throw new NotAcquired(full.stage, missing.join(", "));
  return JSON.parse(JSON.stringify(full)) as Observation;
}

// ── ends, by facts ──

/** The client's statuses an end is judged by (confirmed in the walks): the quote's first status, the pricing marked complete. */
export interface EndRules {
  /** Quote.Status values of a new quote; absent: any status. */
  quoteFirstStatus?: string[];
  /** Pricing status values that mean "priced". */
  pricingComplete: string[];
}

export interface EndsReached {
  /** The furthest end reached in order, or null. */
  reached: Stage | null;
  /** Per end: reached or not, and the facts that say so. */
  ends: Record<Stage, { reached: boolean; why: string }>;
}

/** The latest observation that carries a part. */
export function latest<K extends "customer" | "quote" | "lines" | "price" | "shown" | "offered">(obs: readonly Observation[], part: K): Observation[K] | undefined {
  for (let i = obs.length - 1; i >= 0; i--) if (obs[i]![part] !== undefined) return obs[i]![part];
  return undefined;
}

/**
 * Which ends a run reached, from the observations and the plan (§11.2, "Ends in one vocabulary"): `customer` an
 * Account, its Contact and an Opportunity; `quote` a Quote with a currency (a book or its absence recorded), in a
 * first status; `lines` one line per planned product the org is expected to take (`outcomeOf` on the door the lines
 * stage took: a product not offered or refused is not wanted), and per expected component, linked to its root;
 * `price` every line with a unit price, the quote total, pricing complete. An end counts only when the ends before it
 * are reached. A run whose every product is expected not to become a line reaches `quote` at most.
 */
export function endsReached(plan: Pick<Plan, "products">, obs: readonly Observation[], rules: EndRules, linesDoor?: string | null): EndsReached {
  const c = latest(obs, "customer");
  const q = latest(obs, "quote");
  const lines = latest(obs, "lines");
  const p = latest(obs, "price");
  const ends = {} as EndsReached["ends"];
  ends.customer = !c
    ? { reached: false, why: "no customer was observed" }
    : c.accountId && c.contactId && c.opportunityId
      ? { reached: true, why: `Account ${c.accountId}, Contact ${c.contactId}, Opportunity ${c.opportunityId}` }
      : { reached: false, why: `missing: ${[!c.accountId && "Account", !c.contactId && "Contact", !c.opportunityId && "Opportunity"].filter(Boolean).join(", ")}` };
  ends.quote = !q
    ? { reached: false, why: "no quote was observed" }
    : !q.quoteId
      ? { reached: false, why: "no Quote on the Opportunity" }
      : !q.currency
        ? { reached: false, why: `Quote ${q.quoteId} has no currency` }
        : rules.quoteFirstStatus && !rules.quoteFirstStatus.includes(q.status ?? "")
          ? { reached: false, why: `Quote ${q.quoteId} is in status ${q.status ?? "(none)"}, not ${rules.quoteFirstStatus.join(" or ")}` }
          : { reached: true, why: `Quote ${q.quoteId} in ${q.currency}, book ${q.priceBook ?? "(none)"}, status ${q.status ?? "(none)"}` };
  const taken = soldProducts(plan.products, linesDoor);
  const want = [...taken.map((x) => ({ code: x.code, parent: null as string | null })), ...taken.flatMap((x) => x.expectedComponents.map((k) => ({ code: k, parent: x.code })))];
  const missing = want.filter((w) => !(lines ?? []).some((l) => l.code === w.code && (w.parent === null || l.parentCode === w.parent)));
  ends.lines = !lines
    ? { reached: false, why: "no lines were observed" }
    : !want.length
      ? { reached: false, why: "no line was planned to be taken (every product is expected to be refused)" }
      : missing.length
        ? { reached: false, why: `no line of ${missing.map((m) => (m.parent ? `${m.code} under ${m.parent}` : m.code)).join(", ")}` }
        : { reached: true, why: `${want.length} planned line(s) present` };
  const unpriced = (lines ?? []).filter((l) => l.unitPrice === null).map((l) => l.code);
  ends.price = !p
    ? { reached: false, why: "no pricing was observed" }
    : unpriced.length
      ? { reached: false, why: `no unit price on ${unpriced.join(", ")}` }
      : p.total === null
        ? { reached: false, why: "the quote has no total" }
        : !rules.pricingComplete.includes(p.pricingStatus ?? "")
          ? { reached: false, why: `pricing status ${p.pricingStatus ?? "(none)"}, not ${rules.pricingComplete.join(" or ")}` }
          : { reached: true, why: `every line priced, total ${p.total}, pricing ${p.pricingStatus}` };
  let reached: Stage | null = null;
  for (const s of STAGES) {
    if (!ends[s].reached) break;
    reached = s;
  }
  // An end after one not reached does not count, whatever its own facts.
  let broken = false;
  for (const s of STAGES) {
    if (broken && ends[s].reached) ends[s] = { reached: false, why: `${ends[s].why}; but an earlier end was not reached` };
    if (!ends[s].reached) broken = true;
  }
  return { reached, ends };
}
