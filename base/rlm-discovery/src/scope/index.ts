// ══════════════════════════════════════════════════════════
// ── Phase 2 — scope: which products the capture covers ─────
// ══════════════════════════════════════════════════════════
//
// Read-only. A strategy chain with fallback: the first strategy that yields a non-empty scope
// wins, and every strategy skipped along the way records WHY. A chain that fell through to a
// narrower strategy must say so, or a capture scoped by `sample` reads exactly like one scoped
// by `all` and the baseline covers less than anyone believes.
//
// The default is `all`, and that is a considered choice rather than laziness. Narrowing by
// PricebookEntry or by category would drop precisely the products whose loss of a PBE or a
// category IS the regression being hunted — the scope would move with the defect and hide it.
//
// Selection stays ALGORITHMIC over discovered data (hard rule #2): `explicit` is the single
// deliberate exception, it is client policy, and it lives behind the ScopePolicy port. Even
// then the codes are verified against the org, because a typo in a pinned list narrows a
// baseline silently.

import type { Log, ProbeFile, ScopePolicy, ScopeResult, ScopeStrategy } from "@rlm/contracts";
import {
  type OrgConnection,
  pace,
  type PaceOptions,
  tolerantQuery,
  tolerantQueryChunked,
} from "@rlm/infra";

/**
 * Cap on how many products one capture will scope. Not a performance tuning knob: it is the
 * line past which a capture stops being reviewable by a human, and crossing it must be visible
 * (`truncated: true`) rather than absorbed.
 */
export const DEFAULT_MAX_PRODUCTS = 20_000;

/** Base chain: everything, because catalog regression is about the whole catalog. */
export const defaultScopePolicy: ScopePolicy = { chain: [{ kind: "all" }] };

export interface ScopeOptions {
  log?: Log;
  paceOptions?: PaceOptions;
  policy?: ScopePolicy;
}

export interface ScopeOutcome {
  result: ScopeResult;
  /**
   * The product RECORDS in scope, by Id — what every scoped axis read filters on. Sorted by code, then Id.
   *
   * ── Why Ids, when every key in a capture is a product CODE ──
   *
   * A strategy chooses records: `catalog` means "the products attached to a category", which is a set of
   * rows, not of codes. Handing the reader codes lost that: an org holding two ACTIVE products with one
   * code — measured on a real org, hundreds of them after a catalog was reloaded beside the legacy one — pulled
   * BOTH twins into the capture, although only one of each was attached to a category. So the scope travels
   * as Ids and the reader filters on the same relationship's Id. Canonical keys stay business-natural
   * (codes); only SELECTION is by record, and an Id never becomes a baseline key.
   */
  productIds: string[];
  /** The distinct codes of those products, sorted — for display and the explicit-policy check. */
  productCodes: string[];
}

/** One product a strategy chose. */
interface Chosen {
  id: string;
  code: string;
}

/**
 * What a read is driven by: a plain statement, or an `IN` list that may be too long for one URI and has
 * to be split. The union rather than a second chunked twin, because two functions that differ only in how
 * they reach the server drift — and the de-duplication and dot-path walk below are the part nobody should
 * be maintaining twice.
 */
type ChosenQuery =
  | string
  | { field: string; values: readonly string[]; build: (inFragment: string) => string };

/** A dot-path column arrives nested: `Product.ProductCode` → {Product: {ProductCode}}. */
const at = (rec: Record<string, unknown>, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (cur, part) => (cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined),
      rec,
    );

/**
 * Read the products a query chose — Id and code, de-duplicated by Id, sorted by code then Id. A row with
 * no Id names no record and is dropped; a product with no code is KEPT (with ""): it is in scope, and the
 * capture's key health is where a missing code is reported, not here.
 */
async function readChosen(
  conn: OrgConnection,
  query: ChosenQuery,
  idColumn: string,
  codeColumn: string,
  opts: ScopeOptions,
): Promise<Chosen[]> {
  const log = opts.log ? { log: opts.log } : {};
  const r =
    typeof query === "string"
      ? await tolerantQuery<Record<string, unknown>>(conn, query, log)
      : await tolerantQueryChunked<Record<string, unknown>>(
          conn,
          query.field,
          query.values,
          query.build,
          {
            ...log,
            onChunk: async () => {
              await pace("read", opts.paceOptions);
            },
          },
        );
  await pace("read", opts.paceOptions);
  const byId = new Map<string, Chosen>();
  for (const rec of r.records) {
    const id = at(rec, idColumn);
    if (typeof id !== "string" || !id) continue;
    const code = at(rec, codeColumn);
    byId.set(id, { id, code: typeof code === "string" ? code : "" });
  }
  return [...byId.values()].sort((a, b) =>
    a.code < b.code ? -1 : a.code > b.code ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
}

/** Run ONE strategy. Returns the products it chose — empty means "fall through to the next". */
async function runStrategy(
  conn: OrgConnection,
  strategy: ScopeStrategy,
  opts: ScopeOptions,
): Promise<{ chosen: Chosen[]; note?: string }> {
  switch (strategy.kind) {
    case "all":
      return { chosen: await readChosen(conn, "SELECT Id, ProductCode FROM Product2", "Id", "ProductCode", opts) };

    case "explicit": {
      if (!strategy.productCodes.length) return { chosen: [], note: "the policy named no codes" };
      // Verified against the org: a pinned code the org does not have is a silent narrowing, and silence is
      // exactly what a pinned list must not buy. A code naming TWO products scopes both — a code list cannot
      // say which one was meant — and `duplicateCodes` on the result says so.
      return {
        chosen: await readChosen(
          conn,
          {
            field: "ProductCode",
            values: strategy.productCodes,
            build: (inFragment) => `SELECT Id, ProductCode FROM Product2 WHERE ${inFragment}`,
          },
          "Id",
          "ProductCode",
          opts,
        ),
      };
    }

    case "catalog":
      // The products attached to a category — BY RECORD. The one strategy whose whole meaning is a set of
      // rows, and the one a twin sharing a code used to leak through.
      return {
        chosen: await readChosen(
          conn,
          "SELECT ProductId, Product.ProductCode FROM ProductCategoryProduct",
          "ProductId",
          "Product.ProductCode",
          opts,
        ),
      };

    case "pricebook":
      return {
        chosen: await readChosen(
          conn,
          "SELECT Product2Id, Product2.ProductCode FROM PricebookEntry WHERE IsActive = true",
          "Product2Id",
          "Product2.ProductCode",
          opts,
        ),
      };

    case "family":
      if (!strategy.families.length) return { chosen: [], note: "the policy named no families" };
      return {
        chosen: await readChosen(
          conn,
          {
            field: "Family",
            values: strategy.families,
            build: (inFragment) => `SELECT Id, ProductCode FROM Product2 WHERE ${inFragment}`,
          },
          "Id",
          "ProductCode",
          opts,
        ),
      };

    case "sample":
      // ORDER BY makes the sample REPRODUCIBLE. An unordered LIMIT returns a different set on consecutive
      // runs, and a baseline frozen from one of those compares against noise. `Id` breaks the tie between
      // products sharing a code, for the same reason.
      return {
        chosen: await readChosen(
          conn,
          `SELECT Id, ProductCode FROM Product2 ORDER BY ProductCode, Id LIMIT ${Math.max(1, strategy.limit)}`,
          "Id",
          "ProductCode",
          opts,
        ),
      };
  }
}

/** Count PBEs in scope — recorded for the fingerprint and the scope preview (HARVEST #58). */
async function countPbes(
  conn: OrgConnection,
  ids: string[],
  coversAll: boolean,
  opts: ScopeOptions,
): Promise<number> {
  const log = opts.log ? { log: opts.log } : {};

  // `COUNT()` over chunks SUMS correctly because the chunks partition the Id list, so no
  // PricebookEntry is counted twice. This is the read that died on 414 against a large org:
  // the scope cap left 20,000 values, and 20,000 values is a 300 KB URI. By Product2Id, like every
  // scoped read, so a twin sharing a code is never counted as in scope.
  const r = coversAll
    ? await tolerantQuery(conn, "SELECT COUNT() FROM PricebookEntry", log)
    : await tolerantQueryChunked(
        conn,
        "Product2Id",
        ids,
        (inFragment) => `SELECT COUNT() FROM PricebookEntry WHERE ${inFragment}`,
        {
          ...log,
          onChunk: async () => {
            await pace("read", opts.paceOptions);
          },
        },
      );
  await pace("read", opts.paceOptions);
  return r.absent ? 0 : r.totalSize;
}

/**
 * Phase 2. Walks the chain, records what fell through, and never returns a partial scope
 * without saying so.
 *
 * `probe` is consulted so a strategy is not attempted against an axis this org does not have:
 * a `catalog` strategy on an org with no `ProductCategoryProduct` is a fall-through with a
 * stated reason, not an error and not an empty scope pretending to be a decision.
 */
export async function resolveScope(
  conn: OrgConnection,
  probe: ProbeFile,
  opts: ScopeOptions = {},
): Promise<ScopeOutcome> {
  const policy = opts.policy ?? defaultScopePolicy;
  const maxProducts = policy.maxPbes ?? DEFAULT_MAX_PRODUCTS;
  const fellThrough: Record<string, string> = {};

  /** Axes a strategy depends on; if the org lacks them, do not even ask. */
  const dependsOn: Partial<Record<ScopeStrategy["kind"], string>> = {
    catalog: "categoryProducts",
    pricebook: "pbes",
  };

  const totalProducts = probe.axes["products"]?.rowCount ?? null;

  for (const strategy of policy.chain) {
    const needed = dependsOn[strategy.kind];
    if (needed) {
      const state = probe.axes[needed]?.state;
      if (state !== "LIVE") {
        fellThrough[strategy.kind] = `axis "${needed}" is ${state ?? "unprobed"} on this org`;
        continue;
      }
    }

    const { chosen, note } = await runStrategy(conn, strategy, opts);
    if (!chosen.length) {
      fellThrough[strategy.kind] = note ?? "yielded no products";
      continue;
    }

    const truncated = chosen.length > maxProducts;
    const kept = truncated ? chosen.slice(0, maxProducts) : chosen;
    const scopedIds = kept.map((c) => c.id);
    const scoped = [...new Set(kept.map((c) => c.code).filter(Boolean))].sort();
    // "Covers everything" is decided by comparing against the org's own product count, not by
    // trusting the strategy's name — a truncated `all` does NOT cover everything.
    const coversAllProducts =
      !truncated && totalProducts !== null && kept.length >= totalProducts;

    if (truncated) {
      opts.log?.warn("scope truncated at the product cap — the capture is an honest partial", {
        strategy: strategy.kind,
        found: chosen.length,
        cap: maxProducts,
      });
    }

    // Two products IN SCOPE sharing a code: their rows will collide on the canonical key. Selection by Id
    // keeps out a twin the strategy did not choose; this is the case it cannot fix — the strategy chose both —
    // so it is named on the result instead of surfacing later as a key collision nobody can trace.
    const perCode = new Map<string, number>();
    for (const c of kept) if (c.code) perCode.set(c.code, (perCode.get(c.code) ?? 0) + 1);
    const duplicateCodes = [...perCode].filter(([, n]) => n > 1).map(([code]) => code).sort();
    if (duplicateCodes.length) {
      opts.log?.warn("products in scope share a product code — their rows will collide on the key", {
        strategy: strategy.kind,
        codes: duplicateCodes.length,
      });
    }

    const result: ScopeResult = {
      strategy: strategy.kind,
      productCount: kept.length,
      pbeCount: await countPbes(conn, scopedIds, coversAllProducts, opts),
      truncated,
      coversAllProducts,
    };
    if (duplicateCodes.length) result.duplicateCodes = duplicateCodes;
    if (Object.keys(fellThrough).length) result.fellThrough = fellThrough;
    if (strategy.kind === "explicit") {
      const missing = strategy.productCodes.filter((c) => !scoped.includes(c));
      if (missing.length) result.missingCodes = [...missing].sort();
    }

    return { result, productIds: scopedIds, productCodes: scoped };
  }

  // Every strategy fell through. That is a real answer and it must not masquerade as an empty
  // catalog: a capture with no scope would compare clean against anything.
  throw new Error(
    "scope resolution found no products: every strategy in the chain fell through — " +
      Object.entries(fellThrough)
        .map(([k, why]) => `${k}: ${why}`)
        .join("; "),
  );
}
