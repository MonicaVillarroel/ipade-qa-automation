// The plan of a run that takes inputs (docs/REDESIGN.md §11.2 and §11.4, step B1.3, 2026-12-04): what the org is
// expected to do with the chosen products, computed before the first act from the discovery's capture and a short
// live re-read. A pure function of a capture, the run's values and the client's rules; it reads no file and asks no
// org. Not wired yet (B2.1 writes `plan.json`); no test imports it.
//
// The rules of §11.4 that keep the capture from getting in the way:
//   1. the capture chooses and plans, never judges: every value a check judges is read from the org in the run;
//   2. it is data, not code: nothing here enters a fingerprint;
//   3. the plan records which capture it came from (id, time, age in days, scope);
//   4. what is cheap is read again live (`rereadQueries`, then `applyLive`): the price-book entries, the products'
//      active flag and sell lifecycle, the floor price. The live value is the expectation; where it differs from the
//      capture's the plan says so in one INFO line, never a FAIL;
//   5. a capture older than `STALE_AFTER_DAYS` is flagged, not refused (`OLD_CAPTURE`, §11.7 item 3); a capture of
//      another org, or one whose scope fell back to the sample, is refused for planning; another fallback is flagged.
//
// What belongs to a client is passed in (`PlanRules`): the price book a customer's country leads to, the field that
// closes a product for new sales and the rule that refuses it, the floor-price field. The tool names none of them.

import type { LoadedCapture } from "@rlm/discovery";
import { scopeFallbackOf, STALE_AFTER_DAYS } from "@rlm/discovery";
import { compareAsOf, typedValue, type CompareAs } from "./compare-as";
import { outcomeFrom, outcomeOf, soldProducts, type ProductOutcome } from "./outcome";

export const PLAN_VERSION = 1;

/** A capture older than `STALE_AFTER_DAYS` (seven, the discovery's own line): flagged (the recommendation of §11.7 item 3) or refused. */
export const OLD_CAPTURE: "flag" | "refuse" = "flag";

/** What the plan needs of a capture: `readCapture`'s answer, or a small synthetic one in a unit test. */
export type PlanCapture = Pick<LoadedCapture, "captureId" | "meta" | "scope" | "catalog">;

/** The client's rules the plan applies. Each rule says whose it is (`source`). */
export interface PlanRules {
  /** The book a new customer's quote is expected to land in, by the customer's country; null: the country is not sold to. */
  priceBook(country: string): { book: string; currency: string; source: string } | null;
  /** The product field that closes a product for new sales, its closed values, and the rule that refuses such a line. */
  sellLifecycle?: { field: string; closed: string[]; rule: string; message: string; source: string };
  /** The price-book entry field that holds the floor price. */
  floorPriceField?: string;
  /**
   * How the org names the promotion on a line (2026-12-04): Revenue Cloud names it through
   * `QuoteLinePriceAdjustment.PriceAdjustmentCause`, a Promotion record, by its Name; so `name` is the default. The
   * plan carries both the code and the name from the capture and says which one a line is matched by.
   */
  promotionMatch?: "code" | "name";
}

export { outcomeOf, soldProducts, type ProductOutcome } from "./outcome";

/** An expectation with where it comes from: "capture <id>, <n> days old", "read live at <time>", or a rule's owner. */
export interface Sourced<T> {
  value: T;
  source: string;
}

export interface PlannedEntry {
  id: string;
  unitPrice: number | null;
  active: boolean;
  sellingModel: string | null;
}

export interface PlannedProduct {
  code: string;
  productId: string;
  name: string;
  /** The screen finds a product by its name: false when another product of the capture carries the same name. */
  nameUnique: boolean;
  namesakes: string[];
  quantity: number;
  active: Sourced<boolean>;
  sellLifecycle: Sourced<string | null> | null;
  /** The org is expected to refuse the line (a closed product); null when it is expected to take it. */
  expectRefusal: Sourced<{ rule: string; message: string }> | null;
  /** A product disqualification in force: Browse Catalogs is expected not to offer it (a screen-only fact). */
  disqualified: Sourced<boolean>;
  /** What the org is expected to do with it, from the two facts above (`outcomeOf` adjusts it to a door). */
  outcome: Sourced<ProductOutcome>;
  bundle: boolean;
  components: { code: string; required: boolean; isDefault: boolean; quantity: number | null; min: number | null; max: number | null; group: string | null }[];
  /** The components expected as lines under the root: the required and the default ones. */
  expectedComponents: string[];
  /**
   * The attributes the capture lists for this product: the chosen value, else the default (`value`, as text), and the
   * value as it is compared (`expected`: a number for a numeric data type, `compareAs`). Attribute rows of a line that
   * the capture does not list for its product (the empty fee rows the org gives a bundle's component line) are not
   * planned and not judged: the observation keeps them as evidence.
   */
  attributes: PlannedAttribute[];
  sellingModels: string[];
  defaultSellingModel: string | null;
  /** The entry the line is expected to take, in the expected book and currency; null: the book holds none (itself a fact to judge). */
  entry: Sourced<PlannedEntry | null>;
  floorPrice: Sourced<number | null> | null;
  /**
   * A chosen promotion, with both names the capture gives it and the one a line is matched by (`matchBy`, from the
   * client's `promotionMatch`; `match` is its value, null when the capture holds none).
   */
  promotion: { code: string; name: string | null; onProduct: boolean; matchBy: "code" | "name"; match: string | null } | null;
  discountPct: number | null;
}

export interface PlannedAttribute {
  code: string;
  /** Its label in the capture (AttributeDefinition.Label), or null. */
  name: string | null;
  /** AttributeDefinition.DataType in the capture, or null when the capture does not hold the definition. */
  dataType: string | null;
  compareAs: CompareAs;
  default: string | null;
  chosen: string | null;
  /** The chosen value, else the default, as text. */
  value: string | null;
  /** `value` as it is compared (`typedValue(value, compareAs)`). */
  expected: number | string | null;
}

export interface Plan {
  version: 1;
  org: string;
  /** When the plan was made (ISO). */
  at: string;
  capture: { id: string; capturedAt: string; ageDays: number; stale: boolean; scope: string; fallback: string | null; source: string };
  /** INFO lines the run reports: an old capture, a fallback, namesakes, a product with no entry, a stale value read live. */
  info: string[];
  country: string;
  currency: string;
  priceBook: Sourced<string>;
  products: PlannedProduct[];
  /** The lines the quote is expected to hold: one per product taken, one per expected component of each. */
  expectedLines: number;
  /** The input class of the run (§11.4a), from what was chosen, whether a sample or values of its own. */
  inputClass: string;
  /** Whether `applyLive` has run. */
  live: string | null;
}

/** A refusal to plan: exit 2, "could not run", before any slot is taken. */
export class PlanRefused extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "PlanRefused";
  }
}

/** The values a plan reads: those of the scenario of §11.2 (other fields are the script's). */
export interface PlanValues {
  country: string;
  products: { code: string; quantity?: number; attributes?: Record<string, string | null>; promotion?: string; discountPct?: number }[];
}

/**
 * The values a plan reads, taken from a run's inputs (`run.inputs.values`, a record of the declared fields) without a
 * cast (2026-12-04): each field the plan reads is checked for its shape, other fields are left to the script. A value
 * of the wrong shape is refused (`PlanRefused`, exit 2), never guessed.
 */
export function planValues(values: Readonly<Record<string, unknown>> | PlanValues): PlanValues {
  const v = values as Record<string, unknown>;
  const refuse = (what: string): never => {
    throw new PlanRefused(`the run's values cannot be planned: ${what}`);
  };
  if (typeof v["country"] !== "string" || !v["country"]) refuse('"country" is not a text');
  if (!Array.isArray(v["products"])) refuse('"products" is not a list');
  const products = (v["products"] as unknown[]).map((x, i) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return refuse(`products[${i}] is not an object`);
    const p = x as Record<string, unknown>;
    if (typeof p["code"] !== "string" || !p["code"]) refuse(`products[${i}].code is not a text`);
    if (p["quantity"] !== undefined && (typeof p["quantity"] !== "number" || !Number.isFinite(p["quantity"]))) refuse(`products[${i}].quantity is not a number`);
    if (p["discountPct"] !== undefined && (typeof p["discountPct"] !== "number" || !Number.isFinite(p["discountPct"]))) refuse(`products[${i}].discountPct is not a number`);
    if (p["promotion"] !== undefined && typeof p["promotion"] !== "string") refuse(`products[${i}].promotion is not a text`);
    const attrs = p["attributes"];
    if (attrs !== undefined && (!attrs || typeof attrs !== "object" || Array.isArray(attrs) || Object.values(attrs).some((a) => a !== null && typeof a !== "string"))) refuse(`products[${i}].attributes is not an object of code → text`);
    return {
      code: p["code"] as string,
      ...(p["quantity"] !== undefined ? { quantity: p["quantity"] as number } : {}),
      ...(attrs !== undefined ? { attributes: { ...(attrs as Record<string, string | null>) } } : {}),
      ...(p["promotion"] !== undefined ? { promotion: p["promotion"] as string } : {}),
      ...(p["discountPct"] !== undefined ? { discountPct: p["discountPct"] as number } : {}),
    };
  });
  return { country: v["country"] as string, products };
}

/** One per product taken and one per expected component of each. */
const expectedLinesOf = (products: readonly PlannedProduct[]): number => soldProducts(products).reduce((n, p) => n + 1 + p.expectedComponents.length, 0);

type Row = { key: string; [field: string]: unknown };
const str = (v: unknown): string | null => (typeof v === "string" ? v : v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
const rows = (c: PlanCapture, axis: string): Row[] => (c.catalog[axis] ?? []) as Row[];
const norm = (s: string | null): string => (s ?? "").trim().toLowerCase();

/** The capture's facts: id, time, age in days (one decimal), stale or not, scope and its fallback. Refuses another org or a sampled scope. */
export function captureFacts(c: PlanCapture, org: string, now: Date): Plan["capture"] {
  if (c.meta.org !== org) throw new PlanRefused(`capture ${c.captureId} is of org ${c.meta.org}, not ${org}: a plan is made from a capture of the org it runs on`);
  const fb = scopeFallbackOf(c.scope);
  if (fb?.sample || c.scope.strategy === "sample")
    throw new PlanRefused(`capture ${c.captureId} covers a sample of products, not the catalog (its scope fell back to the sample): the plan could not know the products chosen. Run npm run discover`);
  const ageDays = Math.round(Math.max(0, (now.getTime() - Date.parse(c.meta.capturedAt)) / 86_400_000) * 10) / 10;
  const stale = ageDays > STALE_AFTER_DAYS;
  if (stale && OLD_CAPTURE === "refuse") throw new PlanRefused(`capture ${c.captureId} is ${ageDays} days old (over ${STALE_AFTER_DAYS}): run npm run discover`);
  return { id: c.captureId, capturedAt: c.meta.capturedAt, ageDays, stale, scope: c.scope.strategy, fallback: fb ? fb.used : null, source: `capture ${c.captureId}, ${ageDays} days old` };
}

/** A disqualification row in force on `day` (YYYY-MM-DD): disqualified, from and to dates around the day. */
const inForce = (r: Row, day: string): boolean => r["IsDisqualified"] !== false && (!str(r["EffectiveFromDate"]) || str(r["EffectiveFromDate"])! <= day) && (!str(r["EffectiveToDate"]) || str(r["EffectiveToDate"])! >= day);

/**
 * The input class of a run (§11.4a), with the currency (`flat-usd`, `bundle-cad`). `refused` when every product is
 * expected not to become a line (not offered, or refused by the rule); `mixed` when some are and some are not;
 * otherwise, over the products taken: `lines` (several products or a quantity over one), else `bundle`, else
 * `attributes`, else `flat`. A proof on one member of a class makes the others eligible to sweep, never proven.
 */
export function inputClassOf(p: Pick<Plan, "products" | "currency">): string {
  const sold = soldProducts(p.products);
  // No product at all is no run (`planRun` refuses it); the class of before is kept for it.
  const shape = !p.products.length
    ? "flat"
    : !sold.length
    ? "refused"
    : sold.length < p.products.length
      ? "mixed"
      : sold.length > 1 || sold.some((x) => x.quantity > 1)
        ? "lines"
        : sold[0]!.bundle
          ? "bundle"
          : sold[0]!.attributes.length
            ? "attributes"
            : "flat";
  return `${shape}-${p.currency.toLowerCase()}`;
}

/**
 * The plan of one run: per product its facts and expectations, the book and currency of the quote, the capture it
 * came from. Refused (`PlanRefused`) when the capture cannot plan this run: another org, a sampled scope, a product,
 * attribute or promotion the capture does not hold, a country with no book.
 */
export function planRun(c: PlanCapture, given: PlanValues | Readonly<Record<string, unknown>>, rules: PlanRules, o: { org: string; now: Date }): Plan {
  const values = planValues(given);
  const capture = captureFacts(c, o.org, o.now);
  const src = capture.source;
  const info: string[] = [];
  if (capture.stale) info.push(`capture ${capture.id} is ${capture.ageDays} days old (over ${STALE_AFTER_DAYS}): expectations it gave carry its age; the cheap ones were read again live`);
  if (capture.fallback) info.push(`capture ${capture.id}: its scope fell back to "${capture.fallback}"`);
  const book = rules.priceBook(values.country);
  if (!book) throw new PlanRefused(`no price book is known for a customer of country ${values.country} (the client's rule)`);
  if (!values.products?.length) throw new PlanRefused("no product chosen");

  const products = rows(c, "products");
  const definitions = new Map(rows(c, "attributeDefinitions").map((r) => [str(r["Code"]) ?? r.key, r]));
  const byCode = new Map(products.map((r) => [str(r["ProductCode"]) ?? r.key, r]));
  const day = o.now.toISOString().slice(0, 10);

  const planned = values.products.map((v): PlannedProduct => {
    const p = byCode.get(v.code);
    if (!p) throw new PlanRefused(`product ${v.code} is not in capture ${capture.id} (scope "${capture.scope}"): the plan cannot know it. Choose a product the capture holds, or run npm run discover`);
    const name = str(p["Name"]) ?? v.code;
    const namesakes = products.filter((r) => r !== p && norm(str(r["Name"])) === norm(name)).map((r) => str(r["ProductCode"]) ?? r.key);
    if (namesakes.length) info.push(`product ${v.code} shares its name "${name}" with ${namesakes.join(", ")}: the screen finds a product by its name`);

    const lifecycle = rules.sellLifecycle ? str(p[rules.sellLifecycle.field]) : null;
    const closed = !!rules.sellLifecycle && lifecycle !== null && rules.sellLifecycle.closed.includes(lifecycle);

    const comps = rows(c, "components").filter((r) => str(r["ParentProduct.ProductCode"]) === v.code);
    const components = comps.map((r) => ({
      code: str(r["ChildProduct.ProductCode"]) ?? r.key,
      required: r["IsComponentRequired"] === true,
      isDefault: r["IsDefaultComponent"] === true,
      quantity: num(r["Quantity"]),
      min: num(r["MinQuantity"]),
      max: num(r["MaxQuantity"]),
      group: str(r["ProductComponentGroup.Code"]),
    }));

    const attrRows = rows(c, "attributes").filter((r) => str(r["Product2.ProductCode"]) === v.code);
    const attrCode = (r: Row): string => str(r["AttributeDefinition.Code"]) ?? r.key.split("|").pop()!;
    const chosen = v.attributes ?? {};
    for (const k of Object.keys(chosen))
      if (!attrRows.some((r) => attrCode(r) === k)) throw new PlanRefused(`product ${v.code} has no attribute ${k} in capture ${capture.id} (it has ${attrRows.map(attrCode).join(", ") || "none"})`);
    const attributes = attrRows.map((r): PlannedAttribute => {
      const code = attrCode(r);
      const def = str(r["DefaultValue"]);
      const ch = code in chosen ? (chosen[code] ?? null) : null;
      // Its data type decides how it is compared: a number kept as text is compared as a number ("1.50" and "1.5").
      const d = definitions.get(code);
      const dataType = d ? str(d["DataType"]) : null;
      if (!d) info.push(`attribute ${code} of ${v.code}: its definition is not in capture ${capture.id}, so its data type is not known; it is compared as text`);
      const compareAs = compareAsOf(dataType);
      const value = ch ?? def;
      const expected = typedValue(value, compareAs) as number | string | null;
      if (compareAs === "number" && typeof expected === "string") info.push(`attribute ${code} of ${v.code}: "${expected}" is not a number though its data type is ${dataType}; it is compared as that text`);
      return { code, name: d ? (str(d["Label"]) ?? str(d["Name"])) : str(r["Name"]), dataType, compareAs, default: def, chosen: ch, value, expected };
    });

    const smo = rows(c, "sellingModelOptions").filter((r) => str(r["Product2.ProductCode"]) === v.code);
    const sellingModels = smo.map((r) => str(r["ProductSellingModel.Name"])).filter((x): x is string => !!x);
    const defaultSellingModel = str(smo.find((r) => r["IsDefault"] === true)?.["ProductSellingModel.Name"]);

    const inBook = rows(c, "pbes").filter((r) => str(r["Product2.ProductCode"] ?? r["ProductCode"]) === v.code && str(r["Pricebook2.Name"]) === book.book && str(r["CurrencyIsoCode"]) === book.currency);
    // Several entries of one product in one book differ by selling model: the product's default model is the one a new line takes.
    const e = inBook.find((r) => str(r["ProductSellingModel.Name"]) === defaultSellingModel) ?? inBook.find((r) => r["IsActive"] === true) ?? inBook[0];
    const entry: PlannedEntry | null = e ? { id: str(e["Id"]) ?? e.key, unitPrice: num(e["UnitPrice"]), active: e["IsActive"] === true, sellingModel: str(e["ProductSellingModel.Name"]) } : null;
    if (!entry) info.push(`product ${v.code} has no entry in ${book.book} (${book.currency}) in capture ${capture.id}`);

    let promotion: PlannedProduct["promotion"] = null;
    if (v.promotion) {
      const promos = rows(c, "promotionProducts").filter((r) => str(r["Promotion.PromotionCode"]) === v.promotion);
      if (!promos.length) throw new PlanRefused(`promotion ${v.promotion} is not in capture ${capture.id}`);
      const on = promos.find((r) => str(r["Product.ProductCode"]) === v.code);
      const promoName = str((on ?? promos[0]!)["Promotion.Name"]);
      const matchBy = rules.promotionMatch ?? "name";
      const match = matchBy === "name" ? promoName : v.promotion;
      if (match === null) info.push(`promotion ${v.promotion}: capture ${capture.id} holds no name for it, and a line names its promotion by name; whether it is on the line is not judged`);
      promotion = { code: v.promotion, name: promoName, onProduct: !!on, matchBy, match };
    }
    const disqualified = rows(c, "disqualifications").some((r) => str(r["Product.ProductCode"]) === v.code && inForce(r, day));

    return {
      code: v.code,
      productId: str(p["Id"]) ?? "",
      name,
      nameUnique: namesakes.length === 0,
      namesakes,
      quantity: v.quantity ?? 1,
      active: { value: p["IsActive"] === true, source: src },
      sellLifecycle: rules.sellLifecycle ? { value: lifecycle, source: src } : null,
      expectRefusal: closed ? { value: { rule: rules.sellLifecycle!.rule, message: rules.sellLifecycle!.message }, source: `${rules.sellLifecycle!.source}; ${rules.sellLifecycle!.field} = ${lifecycle} in ${src}` } : null,
      disqualified: { value: disqualified, source: src },
      outcome: outcomeSourced(disqualified, closed, src, rules, lifecycle),
      bundle: components.length > 0,
      components,
      expectedComponents: components.filter((x) => x.required || x.isDefault).map((x) => x.code),
      attributes,
      sellingModels,
      defaultSellingModel,
      entry: { value: entry, source: src },
      floorPrice: rules.floorPriceField ? { value: e ? num(e[rules.floorPriceField]) : null, source: src } : null,
      promotion,
      discountPct: v.discountPct ?? null,
    };
  });

  const plan: Plan = {
    version: PLAN_VERSION,
    org: o.org,
    at: o.now.toISOString(),
    capture,
    info,
    country: values.country,
    currency: book.currency,
    priceBook: { value: book.book, source: book.source },
    products: planned,
    expectedLines: expectedLinesOf(planned),
    inputClass: "",
    live: null,
  };
  plan.inputClass = inputClassOf(plan);
  return plan;
}

/** The outcome with its source: the disqualification in force, or the client's rule on the sell lifecycle. */
function outcomeSourced(disqualified: boolean, closed: boolean, src: string, rules: PlanRules, lifecycle: string | null): Sourced<ProductOutcome> {
  const value = outcomeFrom(disqualified, closed);
  const source =
    value === "notOffered"
      ? `a product disqualification in force (${src}): the catalog does not offer it`
      : value === "refused"
        ? `${rules.sellLifecycle!.source}; ${rules.sellLifecycle!.field} = ${lifecycle} (${src})`
        : src;
  return { value, source };
}

const quoteIds = (ids: string[]): string => ids.map((i) => `'${i.replace(/'/g, "")}'`).join(", ");

/**
 * The live re-read of §11.4 rule 4, as queries by Id list: the planned entries (price, active, floor) with their
 * product's active flag and lifecycle in one query; a second one for products with no planned entry. The run keeps
 * their answers as evidence (`run.snap`) and gives them to `applyLive`.
 */
export function rereadQueries(plan: Plan, rules: PlanRules): { name: string; soql: string }[] {
  const out: { name: string; soql: string }[] = [];
  const entries = plan.products.map((p) => p.entry.value?.id).filter((x): x is string => !!x);
  const pf = ["Id", "ProductCode", "IsActive", ...(rules.sellLifecycle ? [rules.sellLifecycle.field] : [])];
  if (entries.length) {
    const ef = ["Id", "UnitPrice", "IsActive", ...(rules.floorPriceField ? [rules.floorPriceField] : []), "Product2Id", ...pf.map((f) => `Product2.${f}`)];
    out.push({ name: "plan: price-book entries read live", soql: `SELECT ${[...new Set(ef)].join(", ")} FROM PricebookEntry WHERE Id IN (${quoteIds([...new Set(entries)])})` });
  }
  const bare = plan.products.filter((p) => !p.entry.value).map((p) => p.productId).filter(Boolean);
  if (bare.length) out.push({ name: "plan: products read live", soql: `SELECT ${pf.join(", ")} FROM Product2 WHERE Id IN (${quoteIds([...new Set(bare)])})` });
  return out;
}

/** A path into a row as the API returns it (`Product2.IsActive` → `row.Product2.IsActive`), or as the capture flattens it. */
const at = (r: Record<string, unknown>, path: string): unknown => (path in r ? r[path] : path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), r));

/**
 * The plan with what was read live: the live value becomes the expectation (its source "read live at <time>"); each
 * value that differs from the capture's is one INFO line, "capture <id> is stale for <what>", never a FAIL. An entry
 * the live read no longer finds becomes null. Pure: returns a new plan.
 */
export function applyLive(plan: Plan, live: { entries?: Record<string, unknown>[]; products?: Record<string, unknown>[] }, rules: PlanRules, readAt: Date): Plan {
  const src = `read live at ${readAt.toISOString()}`;
  const next: Plan = JSON.parse(JSON.stringify(plan)) as Plan;
  next.live = readAt.toISOString();
  const stale = (what: string, was: unknown, now: unknown): void => {
    if (JSON.stringify(was) !== JSON.stringify(now)) next.info.push(`capture ${plan.capture.id} is stale for ${what}: it held ${JSON.stringify(was)}, the org holds ${JSON.stringify(now)}`);
  };
  const entries = new Map((live.entries ?? []).map((r) => [str(at(r, "Id")), r]));
  const prods = new Map((live.products ?? []).map((r) => [str(at(r, "Id")), r]));
  for (const p of next.products) {
    let prod: Record<string, unknown> | undefined;
    let pre = "";
    if (p.entry.value) {
      const e = entries.get(p.entry.value.id);
      if (!e) {
        stale(`the entry of ${p.code} in ${next.priceBook.value}`, p.entry.value.id, null);
        p.entry = { value: null, source: src };
      } else {
        const now: PlannedEntry = { ...p.entry.value, unitPrice: num(at(e, "UnitPrice")), active: at(e, "IsActive") === true };
        stale(`the unit price of ${p.code}`, p.entry.value.unitPrice, now.unitPrice);
        stale(`whether the entry of ${p.code} is active`, p.entry.value.active, now.active);
        p.entry = { value: now, source: src };
        if (rules.floorPriceField && p.floorPrice) {
          const f = num(at(e, rules.floorPriceField));
          stale(`the floor price of ${p.code}`, p.floorPrice.value, f);
          p.floorPrice = { value: f, source: src };
        }
        prod = e;
        pre = "Product2.";
      }
    }
    if (!prod) {
      prod = prods.get(p.productId);
      pre = "";
    }
    if (!prod) continue;
    const active = at(prod, `${pre}IsActive`) === true;
    stale(`whether ${p.code} is active`, p.active.value, active);
    p.active = { value: active, source: src };
    if (rules.sellLifecycle && p.sellLifecycle) {
      const lc = str(at(prod, `${pre}${rules.sellLifecycle.field}`));
      stale(`the sell lifecycle of ${p.code}`, p.sellLifecycle.value, lc);
      p.sellLifecycle = { value: lc, source: src };
      const closed = lc !== null && rules.sellLifecycle.closed.includes(lc);
      p.expectRefusal = closed ? { value: { rule: rules.sellLifecycle.rule, message: rules.sellLifecycle.message }, source: `${rules.sellLifecycle.source}; ${rules.sellLifecycle.field} = ${lc}, ${src}` } : null;
      const before = outcomeOf(p);
      p.outcome = outcomeSourced(!!p.disqualified?.value, closed, src, rules, lc);
      if (before !== p.outcome.value) next.info.push(`the expected outcome of ${p.code} moved with what was read live: ${before} by the capture, ${p.outcome.value} now`);
    }
  }
  next.expectedLines = expectedLinesOf(next.products);
  const cls = inputClassOf(next);
  if (cls !== next.inputClass) {
    next.info.push(`the input class moved with what was read live: ${next.inputClass} by the capture, ${cls} now`);
    next.inputClass = cls;
  }
  return next;
}

/** One product as a form offers it (`/api/tests/choices`, B3): its code, name and the facts that decide its class. */
export interface ProductChoice {
  code: string;
  name: string;
  active: boolean;
  /** Active and not closed for new sales. */
  sellable: boolean;
  bundle: boolean;
  attributes: number;
  /** The books (and currencies) it has an active entry in. */
  books: string[];
}

/** The products of a capture as choices, with the facts a form shows beside each. */
export function productChoices(c: PlanCapture, rules: Pick<PlanRules, "sellLifecycle">): ProductChoice[] {
  const parents = new Set(rows(c, "components").map((r) => str(r["ParentProduct.ProductCode"])));
  const attrs = new Map<string, number>();
  for (const r of rows(c, "attributes")) {
    const k = str(r["Product2.ProductCode"]) ?? "";
    attrs.set(k, (attrs.get(k) ?? 0) + 1);
  }
  const books = new Map<string, Set<string>>();
  for (const r of rows(c, "pbes")) {
    if (r["IsActive"] !== true) continue;
    const k = str(r["Product2.ProductCode"] ?? r["ProductCode"]) ?? "";
    if (!books.has(k)) books.set(k, new Set());
    books.get(k)!.add(`${str(r["Pricebook2.Name"])} ${str(r["CurrencyIsoCode"])}`);
  }
  return rows(c, "products")
    .map((r) => {
      const code = str(r["ProductCode"]) ?? r.key;
      const active = r["IsActive"] === true;
      const lc = rules.sellLifecycle ? str(r[rules.sellLifecycle.field]) : null;
      return {
        code,
        name: str(r["Name"]) ?? code,
        active,
        sellable: active && !(lc !== null && rules.sellLifecycle!.closed.includes(lc)),
        bundle: parents.has(code),
        attributes: attrs.get(code) ?? 0,
        books: [...(books.get(code) ?? [])].sort(),
      };
    })
    .sort((a, b) => a.code.localeCompare(b.code));
}
