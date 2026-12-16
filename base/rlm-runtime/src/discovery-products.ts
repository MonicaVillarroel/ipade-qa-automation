// ══════════════════════════════════════════════════════════
// ── Product Discovery — what the CATALOG offers, over REST ──
// ══════════════════════════════════════════════════════════
//
// The ruling: the API must observe the SAME logic as the UI — one logic, one pool, two doors.
//
// ── Why this endpoint and not a price-book read ──
//
// Selection has always drawn from `PricebookEntry` rows in a capture. That answers *"is there a price"* and
// says nothing about *"can anyone sell it"*, and the two differ on real data: measured on the engagement org,
// **9 products carry an active price-book entry and no product category at all**, so the API door could put on
// a quote what no salesperson can reach in the catalog. Two doors drawing from two pools cannot be compared,
// which is the single property `method: "UI" | "API"` exists to protect.
//
// ── The endpoint was TRACED, not guessed ──
//
// Captured from the browser's own network calls while the catalog browser was open: the screen goes through
// Aura to `ICpqConnectFeatureController` — `productList`, `categoryList`, `searchProductList` — and the whole
// screen is started by a client flow. The public equivalent takes the identical request body and was verified
// against the live org before this file existed:
//
//   POST /services/data/vXX.0/connect/cpq/products
//     {enableQualification, enablePricing, includeCatalogDetails, contextMapping, correlationId}
//   → {apiStatus: {statusCode: "FetchedDetailsSuccessfully"}, cursor, result: [...]}
//
// Each result carries what BOTH doors need in one place: `productCode`, `catalogs`, `categories`,
// `qualificationContext`, and `prices[]` already holding `priceBookEntryId` and the selling model. So the
// choice stops being "find an entry and hope it is sellable" and becomes "take what the catalog offers".
//
// ── What it adds beyond the pool, and why that matters later ──
//
// `enableQualification` is what the catalog UI sends, and the response carries qualification per product. This
// org has no qualification rules configured today (recon: zero of any kind), so it changes nothing yet — and
// the day rules are added, a price-book-based selection would keep selling products the catalog would refuse,
// silently. Reading them here is what stops that from being a future surprise.
//
// ── The API version is NOT hardcoded ──
//
// It comes from the connection, the same way every other REST path in this codebase does. A version pinned in
// Zone A is a fact about the org that was current when the line was written.

import type { WriteSession } from "./write";

/** One product as the catalog offers it, reduced to what a selection needs. */
export interface OfferedProduct {
  id: string;
  name: string;
  code: string;
  /** Catalog names offering it — plural, because a product can sit in more than one. */
  catalogs: string[];
  /** Category names, in the same spirit. Empty means uncatalogued, which the caller must treat as a finding. */
  categories: string[];
  /**
   * Prices as the catalog computed them, each carrying the price-book entry it came from.
   *
   * `priceBookEntryId` is the bridge to the existing insert path: a chosen offer can still be placed by the
   * same `placeProducts` that always did it, so adopting this endpoint changes WHERE the choice comes from
   * without changing how a line is created.
   */
  prices: Array<{
    currency: string;
    price: number | null;
    priceBookEntryId: string;
    /** The selling model the price is quoted on — `OneTime` / `Evergreen` / `TermDefined`. */
    modelId: string;
    modelName: string;
    modelType: string;
  }>;
  /** Whether the platform reported it qualified for this context. `null` when it said nothing. */
  qualified: boolean | null;
}

/** What the read as a whole reports, so a caller can state coverage rather than assume it. */
export interface DiscoveryResult {
  offered: OfferedProduct[];
  /** The platform's own status word, surfaced rather than swallowed. */
  status: string;
  /** How many pages were walked. Stated because a truncated read is a narrowed universe. */
  pages: number;
  /** True when the walk stopped at `maxPages` with a cursor still outstanding. */
  truncated: boolean;
}

/** Read a string out of an unknown JSON node without asserting a shape. */
const s = (v: unknown): string => (typeof v === "string" ? v : "");
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Ask the platform which products the catalog offers, walking every page.
 *
 * ── Paginated, and the cursor is followed rather than ignored ──
 *
 * The endpoint returns a `cursor` and a page of ten. A single-page read would silently narrow the universe to
 * whatever came first — the same defect class as a sweep that stops early and still claims coverage. So the
 * walk continues while the cursor moves, and `maxPages` is a backstop that REPORTS when it bites.
 *
 * A repeated cursor terminates the walk: a server that keeps handing back the same page would otherwise loop
 * forever, and this has to be a guard rather than a trust.
 */
export async function discoverOfferedProducts(
  session: WriteSession,
  input: { contextMapping: string; apiVersion: string; maxPages?: number },
): Promise<DiscoveryResult> {
  const maxPages = input.maxPages ?? 200;
  const offered: OfferedProduct[] = [];
  let cursor: string | null = null;
  let status = "";
  let pages = 0;
  const seenCursors = new Set<string>();

  for (;;) {
    const res = obj(
      await session.post(
        `/services/data/v${input.apiVersion}/connect/cpq/products`,
        {
          enableQualification: true,
          enablePricing: true,
          includeCatalogDetails: true,
          contextMapping: input.contextMapping,
          // Echoed back by the platform. A fixed value is fine — it correlates ONE request with ONE response,
          // and the walk is sequential.
          correlationId: "rlm-discovery",
          ...(cursor ? { cursor } : {}),
        },
        { purpose: `catalog discovery page ${pages + 1}` },
      ),
    );
    pages++;
    status = s(obj(res["apiStatus"])["statusCode"]) || status;

    for (const raw of arr(res["result"])) {
      const p = obj(raw);
      const code = s(p["productCode"]);
      const id = s(p["id"]);
      if (!id) continue;
      offered.push({
        id,
        name: s(p["name"]),
        code,
        catalogs: arr(p["catalogs"]).map((c) => s(obj(c)["name"])).filter(Boolean),
        categories: arr(p["categories"]).map((c) => s(obj(c)["name"])).filter(Boolean),
        prices: arr(p["prices"]).map((raw2) => {
          const pr = obj(raw2);
          const model = obj(pr["pricingModel"]);
          return {
            currency: s(pr["currencyIsoCode"]),
            price: typeof pr["price"] === "number" ? (pr["price"] as number) : null,
            priceBookEntryId: s(pr["priceBookEntryId"]),
            modelId: s(model["id"]),
            modelName: s(model["name"]),
            modelType: s(model["pricingModelType"]),
          };
        }),
        // `undefined` and `false` are different answers: the platform saying "not qualified" is a fact, and it
        // saying nothing is an absence. Only a real boolean becomes one.
        qualified: typeof p["isQualified"] === "boolean" ? (p["isQualified"] as boolean) : null,
      });
    }

    const next = s(res["cursor"]);
    if (!next || seenCursors.has(next) || pages >= maxPages) {
      return { offered, status, pages, truncated: Boolean(next) && pages >= maxPages };
    }
    seenCursors.add(next);
    cursor = next;
  }
}
