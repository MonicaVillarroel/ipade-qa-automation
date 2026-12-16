// ══════════════════════════════════════════════════════════
// ── Views over the capture — what the tabs and the forms read, assembled from `catalog.json` ──
// ══════════════════════════════════════════════════════════
//
// The capture IS the tool's knowledge of the org (DATA-LAYOUT §0) — served, never re-queried. Every
// function here takes a loaded capture and returns the shape ONE consumer renders: the catalog
// hierarchy, the summary with per-screen coverage, one axis paged, the two narrowing selects, the
// product picker. Joins are by NATURAL KEY (`Catalog.Code`, `ProductCategory.Code`,
// `Product.ProductCode`) rather than by record Id, which is the same rule the axis registry follows:
// an Id is an address, a code is an identity.
//
// Pure over the capture, so each view is tested offline against a hand-built capture — a browser-side
// version would put tier-1 logic into untested JavaScript, which is how a renderer comes to disagree
// with the engine.

import type { EngagementPaths } from "@rlm/contracts";
import { type LoadedCapture, readCapture } from "@rlm/discovery";
import { type AxisDef, coverageBySurface, displayColumnsOf } from "@rlm/platform";

const str = (v: unknown) => (v == null ? "" : String(v));

/**
 * What the capture-driven state machine calls a "profile": in this base that IS the capture, so
 * `exists` means a readable capture is present and `schemaOk` means this build can read it. A version
 * mismatch reports its DIRECTION — older needs a re-discover, newer needs a newer tool — because the
 * two have opposite fixes.
 */
export function profileStatus(paths: EngagementPaths, org: string): Record<string, unknown> {
  try {
    const capture = readCapture(paths, org);
    return { exists: true, schemaOk: true, captureId: capture.captureId, capturedAt: capture.meta.capturedAt };
  } catch (e) {
    const message = (e as Error).message;
    const schemaMismatch = /schema/i.test(message);
    return { exists: schemaMismatch, schemaOk: false, ...(schemaMismatch ? { schemaHint: message } : {}) };
  }
}

/**
 * The catalog HIERARCHY the Catalog tab renders as a table — a different question from the summary
 * below, and they used to share one answer: serving the summary for both made that tab show
 * "undefined catalogs · undefined categories · undefined products" over an empty table, a shape
 * mismatch that looks like missing DATA rather than a wrong endpoint.
 */
export function catalogHierarchy(capture: LoadedCapture): Record<string, unknown> {
  const rows = capture.catalog;

  // code → product codes, from the join table.
  const prodByCatalog = new Map<string, Set<string>>();
  const prodByCategory = new Map<string, Set<string>>();
  for (const cp of rows["categoryProducts"] ?? []) {
    const cat = str(cp["Catalog.Code"]);
    const cgy = str(cp["ProductCategory.Code"]);
    const prod = str(cp["Product.ProductCode"]);
    if (!prod) continue;
    if (cat) (prodByCatalog.get(cat) ?? prodByCatalog.set(cat, new Set()).get(cat)!).add(prod);
    if (cgy) (prodByCategory.get(cgy) ?? prodByCategory.set(cgy, new Set()).get(cgy)!).add(prod);
  }

  const catsByCatalog = new Map<string, Array<{ name: string; productCodes: string[] }>>();
  for (const c of rows["categories"] ?? []) {
    const owner = str(c["Catalog.Code"]);
    const code = str(c["Code"]);
    const list = catsByCatalog.get(owner) ?? catsByCatalog.set(owner, []).get(owner)!;
    list.push({ name: str(c["Name"]) || code, productCodes: [...(prodByCategory.get(code) ?? [])].sort() });
  }

  const catalogs = (rows["catalogs"] ?? []).map((c) => {
    const code = str(c["Code"]);
    return {
      name: str(c["Name"]) || code,
      code,
      catalogType: str(c["CatalogType"]),
      productCodes: [...(prodByCatalog.get(code) ?? [])].sort(),
      categories: catsByCatalog.get(code) ?? [],
    };
  });

  return {
    captureId: capture.captureId,
    capturedAt: capture.meta.capturedAt,
    count: catalogs.length,
    categories: (rows["categories"] ?? []).length,
    // DISTINCT product codes, not the join-table row count: a product in three categories is one
    // product, and summing the rows would report the catalog as three times its size.
    products: new Set((rows["categoryProducts"] ?? []).map((cp) => str(cp["Product.ProductCode"])).filter(Boolean)).size,
    catalogs,
  };
}

/**
 * The capture SUMMARY — row counts per axis, scope, key health — what the Products tab and the status
 * strip read, with coverage per screen computed here and served beside the metadata it derives from.
 * Not a route of its own: every one of the Products & Baselines tabs needs exactly this, so a second
 * route would be a second thing to keep in step. `coverageBySurface` is pure and tested offline — this
 * view's whole job is to hand it what the capture already said.
 */
export function captureSummary(capture: LoadedCapture): Record<string, unknown> {
  const rowCounts = Object.fromEntries(Object.entries(capture.catalog).map(([axis, rows]) => [axis, rows.length]));
  return {
    captureId: capture.captureId,
    capturedAt: capture.meta.capturedAt,
    release: capture.meta.release,
    scope: capture.scope,
    states: capture.states,
    axisRowCounts: rowCounts,
    gaps: capture.gaps,
    keyHealth: capture.identity.health,
    integrity: capture.meta.integrity,
    surfaces: coverageBySurface({
      states: capture.states,
      rowCounts,
      keyHealth: capture.identity.health,
      ...(capture.gaps ? { gaps: capture.gaps } : {}),
    }),
  };
}

export interface AxisRowsQuery {
  offset?: number;
  limit?: number;
  /** `"*"` for every captured field, `"a,b"` to narrow, absent for `displayColumnsOf`. */
  fields?: string | null;
}

/**
 * The rows of ONE axis, paged — the only detail view the tabs need. ONE view, not one per screen:
 * every tab asks the same question, "the rows of these axes, with the columns that mean something".
 *
 * Paged, and the reason is measured: a capture's `catalog.json` runs to megabytes while the metadata
 * beside it is kilobytes, and a single price-entry axis can carry hundreds of rows. A cap the caller
 * cannot raise past 500: a browser table of hundreds of rows is not a view, and an unbounded `limit`
 * turns this into the whole-capture read it exists to avoid.
 *
 * `fields` — because a purpose-built view knows what it shows. The default is `displayColumnsOf`:
 * identity, meaning, money, window. That is the right answer for a generic table and the WRONG one for
 * a business view — an attribute screen wants the definition's own label, data type and default, none
 * of which is a key component or a money field. A field the org does not have comes back `null` rather
 * than missing — the same rule as everywhere else here. `key` rides along because it IS the row's
 * business identity and it is what a finding names.
 */
export function axisRows(capture: LoadedCapture, axis: AxisDef, q: AxisRowsQuery = {}): Record<string, unknown> {
  const all = capture.catalog[axis.id] ?? [];
  const offset = Math.max(0, Number(q.offset ?? 0) || 0);
  const limit = Math.min(500, Math.max(1, Number(q.limit ?? 50) || 50));
  const asked = q.fields ?? null;
  const columns =
    asked === "*"
      ? [...new Set(all.flatMap((r) => Object.keys(r)))].filter((c) => c !== "key")
      : asked
        ? asked
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : displayColumnsOf(axis);
  return {
    axis: axis.id,
    object: axis.object,
    surface: axis.surface,
    state: capture.states[axis.id] ?? "UNKNOWN",
    // The TOTAL, always — a page of 50 out of 900 must never read as 50 rows existing.
    total: all.length,
    offset,
    columns,
    rows: all.slice(offset, offset + limit).map((row) => {
      const picked: Record<string, unknown> = { key: row.key };
      for (const c of columns) picked[c] = row[c] ?? null;
      return picked;
    }),
  };
}

/**
 * The two narrowing controls the test forms offer. Both lists carry a `productCount` and BOTH are
 * filtered on it by the same rule — "skip what has nothing to test in it". Reusing that rule rather
 * than inventing a second one matters here, because the data made it decisive: measured on a
 * real org, a good share of the catalogs held no product and most of the price books priced nothing at
 * all. Offering those would be offering a choice that cannot run.
 */
export function captureFilters(capture: LoadedCapture): {
  catalogs: Array<Record<string, unknown>>;
  pricebooks: Array<Record<string, unknown>>;
  categories: Array<Record<string, unknown>>;
} {
  // Product membership per catalog, counted DISTINCT: a product reachable through two categories of
  // one catalog is one product, not two.
  const productsPerCatalog = new Map<string, Set<string>>();
  for (const m of capture.catalog["categoryProducts"] ?? []) {
    const catalogId = str(m["CatalogId"]);
    const code = str(m["Product.ProductCode"]);
    if (!catalogId || !code) continue;
    const seen = productsPerCatalog.get(catalogId) ?? new Set<string>();
    seen.add(code);
    productsPerCatalog.set(catalogId, seen);
  }

  const catalogs = (capture.catalog["catalogs"] ?? [])
    .map((c) => ({
      id: str(c["Id"]),
      name: str(c["Name"]),
      code: str(c["Code"]),
      productCount: productsPerCatalog.get(str(c["Id"]))?.size ?? 0,
    }))
    .filter((c) => c.productCount > 0)
    .sort((a, b) => b.productCount - a.productCount);

  // Priced products per book, DISTINCT by code for the same reason: an org can carry a USD and a CAD
  // entry for the same product in the same book, so counting rows would report twice the catalogue.
  const pricedPerBook = new Map<string, Set<string>>();
  for (const e of capture.catalog["pbes"] ?? []) {
    const bookId = str(e["Pricebook2Id"]);
    const code = str(e["Product2.ProductCode"] ?? e["ProductCode"]);
    if (!bookId || !code) continue;
    const seen = pricedPerBook.get(bookId) ?? new Set<string>();
    seen.add(code);
    pricedPerBook.set(bookId, seen);
  }

  const pricebooks = (capture.catalog["pricebooks"] ?? [])
    .map((b) => ({
      id: str(b["Id"]),
      name: str(b["Name"]),
      isStandard: b["IsStandard"] === true,
      isActive: b["IsActive"] === true,
      // The book's own currency, so a form can default its currency filter to the book's without guessing
      // from the name. The standard book can still hold entries in several currencies; the entries say which.
      currency: str(b["CurrencyIsoCode"]) || null,
      productCount: pricedPerBook.get(str(b["Id"]))?.size ?? 0,
    }))
    .filter((b) => b.productCount > 0)
    .sort((a, b) => (b.isStandard ? 1 : 0) - (a.isStandard ? 1 : 0));

  // Categories, each with the catalog it belongs to and its DISTINCT product count, for the category filter.
  // A category holding no product is not offered, by the same rule as the two lists above.
  const productsPerCategory = new Map<string, Set<string>>();
  for (const m of capture.catalog["categoryProducts"] ?? []) {
    const cgy = str(m["ProductCategory.Code"]);
    const code = str(m["Product.ProductCode"]);
    if (!cgy || !code) continue;
    const seen = productsPerCategory.get(cgy) ?? new Set<string>();
    seen.add(code);
    productsPerCategory.set(cgy, seen);
  }
  const catalogIdByCode = new Map((capture.catalog["catalogs"] ?? []).map((c) => [str(c["Code"]), str(c["Id"])]));
  const categories = (capture.catalog["categories"] ?? [])
    .map((c) => ({
      code: str(c["Code"]),
      name: str(c["Name"]) || str(c["Code"]),
      catalogId: str(c["CatalogId"]) || catalogIdByCode.get(str(c["Catalog.Code"])) || "",
      productCount: productsPerCategory.get(str(c["Code"]))?.size ?? 0,
    }))
    .filter((c) => c.code && c.productCount > 0)
    .sort((a, b) => a.name.localeCompare(b.name));

  return { catalogs, pricebooks, categories };
}


/** Which engagement fields the picker serves beside the platform's own (`services/picker-fields`). */
export interface PickerFieldNames {
  product?: ReadonlyArray<{ field: string }>;
  pricebookEntry?: ReadonlyArray<{ field: string }>;
}

/** `{field: value}` for the named fields of one row; a field the capture does not hold is null. */
function extraOf(row: Record<string, unknown>, fields: ReadonlyArray<{ field: string }> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const { field } of fields ?? []) out[field] = row[field] ?? null;
  return out;
}

/** Is a date-only window `[from, to]` open on `today` (YYYY-MM-DD)? A missing bound is open. */
function openOn(today: string, from: unknown, to: unknown): boolean {
  const f = str(from).slice(0, 10);
  const t = str(to).slice(0, 10);
  return (!f || f <= today) && (!t || t >= today);
}

/**
 * The product picker's contract — never a raw axis dump. The UI needs each product with the price-book
 * entries that price it (`pbes`), because a product can carry SEVERAL entries in the same book and the
 * run has to price through the one the user chose. Field names come from the captured rows; the shape
 * is the consumer's.
 *
 * Catalog membership rides along, WITHOUT WHICH the catalog filter is worse than absent: the form hides
 * every product whose `catalogIds` misses the chosen catalog, so an unserved field meant picking any
 * catalog emptied the list. Not every product belongs to a catalog — a handful legitimately vanish under
 * any catalog choice, which is the org's shape rather than a bug, and "All catalogs" still shows them.
 *
 * What else the capture already holds and a picker chooses by (2026-12-04): the categories (code and name;
 * a product can sit in several), the product's `Type` and the number of its component rows (a bundle is a
 * product WITH components: `Type` alone can say Bundle over a product that has none), whether a product
 * disqualification applies today and why, and the engagement's own fields (`fields`, from
 * `services/picker-fields`) on the product and on each entry. `productClass` was served from a field this
 * platform's Product2 does not have, so it was always empty; `type` replaces it.
 */
export function captureProducts(
  capture: LoadedCapture,
  fields: PickerFieldNames = {},
  today: string = new Date().toISOString().slice(0, 10),
): Array<Record<string, unknown>> {
  const rows = capture.catalog["products"] ?? [];
  const standardBookIds = new Set(
    (capture.catalog["pricebooks"] ?? []).filter((b) => b["IsStandard"] === true).map((b) => String(b["Id"])),
  );

  const pbesByCode = new Map<string, Array<Record<string, unknown>>>();
  for (const pbe of capture.catalog["pbes"] ?? []) {
    const code = String(pbe["Product2.ProductCode"] ?? pbe["ProductCode"] ?? "");
    if (!code) continue;
    const bookId = String(pbe["Pricebook2Id"] ?? "");
    const list = pbesByCode.get(code) ?? [];
    list.push({
      pbeId: pbe["Id"],
      pricebookId: bookId,
      pricebook: pbe["Pricebook2.Name"],
      unitPrice: pbe["UnitPrice"],
      currency: pbe["CurrencyIsoCode"],
      sellingModelType: pbe["ProductSellingModel.Name"],
      isStandard: standardBookIds.has(bookId),
      isActive: pbe["IsActive"],
      ...(fields.pricebookEntry?.length ? { extra: extraOf(pbe, fields.pricebookEntry) } : {}),
    });
    pbesByCode.set(code, list);
  }

  const catalogIdsByCode = new Map<string, Set<string>>();
  const categoriesByCode = new Map<string, Map<string, string>>();
  const categoryName = new Map(
    (capture.catalog["categories"] ?? []).map((c) => [str(c["Code"]), str(c["Name"]) || str(c["Code"])]),
  );
  for (const m of capture.catalog["categoryProducts"] ?? []) {
    const code = String(m["Product.ProductCode"] ?? "");
    if (!code) continue;
    const catalogId = String(m["CatalogId"] ?? "");
    if (catalogId) {
      const seen = catalogIdsByCode.get(code) ?? new Set<string>();
      seen.add(catalogId);
      catalogIdsByCode.set(code, seen);
    }
    const cgy = str(m["ProductCategory.Code"]);
    if (cgy) {
      const cats = categoriesByCode.get(code) ?? new Map<string, string>();
      cats.set(cgy, categoryName.get(cgy) ?? cgy);
      categoriesByCode.set(code, cats);
    }
  }

  // Component rows per PARENT product: a bundle is what has them.
  const componentsByCode = new Map<string, number>();
  for (const c of capture.catalog["components"] ?? []) {
    const parent = str(c["ParentProduct.ProductCode"]);
    if (parent) componentsByCode.set(parent, (componentsByCode.get(parent) ?? 0) + 1);
  }

  // Disqualifications. Only a row that is in force today and names no parent or root product disqualifies the
  // product on its own; a row naming one applies inside that bundle only. Every row is still listed.
  const disqByCode = new Map<string, Array<Record<string, unknown>>>();
  for (const d of capture.catalog["disqualifications"] ?? []) {
    const code = str(d["Product.ProductCode"]);
    if (!code || d["IsDisqualified"] === false) continue;
    const list = disqByCode.get(code) ?? [];
    list.push({
      reason: str(d["Reason"]) || null,
      inBundle: str(d["ParentProduct.ProductCode"]) || str(d["RootProduct.ProductCode"]) || null,
      from: d["EffectiveFromDate"] ?? null,
      to: d["EffectiveToDate"] ?? null,
      inForce: openOn(today, d["EffectiveFromDate"], d["EffectiveToDate"]),
    });
    disqByCode.set(code, list);
  }

  return rows.map((r) => {
    const code = String(r["ProductCode"] ?? r["key"] ?? "");
    const disq = disqByCode.get(code) ?? [];
    const own = disq.filter((d) => d["inForce"] && !d["inBundle"]);
    const reasons = [...new Set(own.map((d) => d["reason"]).filter(Boolean))];
    return {
      code,
      name: r["Name"],
      id: r["Id"],
      isActive: r["IsActive"],
      type: r["Type"] ?? null,
      componentCount: componentsByCode.get(code) ?? 0,
      // The product's OWN currency, and it is not decoration: an org can price the same product in USD
      // and CAD inside one book, so the picker needs a stated way to choose between two equally active
      // entries instead of taking whichever row arrived first.
      currencyIsoCode: r["CurrencyIsoCode"],
      catalogIds: [...(catalogIdsByCode.get(code) ?? [])],
      categories: [...(categoriesByCode.get(code) ?? new Map<string, string>()).entries()].map(([c, name]) => ({ code: c, name })),
      disqualified: own.length > 0,
      disqualifiedReason: reasons.length ? reasons.join("; ") : null,
      disqualifications: disq,
      ...(fields.product?.length ? { extra: extraOf(r, fields.product) } : {}),
      pbes: pbesByCode.get(code) ?? [],
    };
  });
}
