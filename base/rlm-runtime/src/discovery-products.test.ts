// The mapper, tested against the SHAPE the live org returned — the field names and nesting are real, the
// VALUES are synthetic. That split is not fussiness: the leak gate caught a real product code in this file on
// its first run (the seventh time it has caught its own author), and a fixture carrying one org's data is a
// client fact sitting in Zone A. Two pages, so the cursor walk is exercised rather than assumed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverOfferedProducts } from "./discovery-products";

/**
 * A session stub: only `post` is reached, and it records what it was asked for. That the real session's
 * allowlist accepts this path is proven against a real connection in `write.test.ts`.
 */
function stub(pages: unknown[]): {
  session: { post: (p: string, body: unknown, opts: { purpose: string }) => Promise<unknown> };
  calls: unknown[];
} {
  const calls: unknown[] = [];
  let n = 0;
  return {
    calls,
    session: {
      post: async (path: string, body: unknown, opts: { purpose: string }) => {
        calls.push({ path, body, purpose: opts.purpose });
        return pages[n++] ?? { result: [] };
      },
    },
  };
}

const PAGE_ONE = {
  apiStatus: { statusCode: "FetchedDetailsSuccessfully" },
  cursor: "MTAwMDAwMDAxMw==",
  result: [
    {
      id: "01thm0000009a1QAAQ",
      name: "Algo - 8301 Paging Adapter",
      productCode: "CODE-1",
      catalogs: [{ id: "0ZShm0000001ygbGAA", name: "Equipment Purchase" }],
      categories: [{ catalogId: "0ZShm0000001ygbGAA", name: "Paging" }],
      prices: [
        {
          currencyIsoCode: "USD",
          price: 395,
          priceBookEntryId: "01uhm0000004yZmAAI",
          priceBookId: "01shm000000MTFZAA4",
          pricingModel: { id: "0jPhm0000000OAQEA2", name: "One-Time", pricingModelType: "OneTime" },
        },
      ],
    },
  ],
};

const PAGE_TWO = {
  apiStatus: { statusCode: "FetchedDetailsSuccessfully" },
  result: [{ id: "01thm000000AAAAAA", name: "Second", productCode: "X-1", isQualified: false, prices: [] }],
};

test("discovery — maps the org's own response shape, including the price-book entry", async () => {
  const { session, calls } = stub([PAGE_ONE, PAGE_TWO]);
  const out = await discoverOfferedProducts(session as never, { contextMapping: "M", apiVersion: "67.0" });

  assert.equal(out.status, "FetchedDetailsSuccessfully");
  assert.equal(out.pages, 2, "the cursor was followed");
  assert.equal(out.truncated, false);
  assert.equal(out.offered.length, 2);

  const first = out.offered[0]!;
  assert.equal(first.code, "CODE-1");
  assert.deepEqual(first.catalogs, ["Equipment Purchase"]);
  assert.deepEqual(first.categories, ["Paging"]);
  assert.equal(first.prices[0]!.priceBookEntryId, "01uhm0000004yZmAAI", "the bridge to placeProducts");
  assert.equal(first.prices[0]!.modelType, "OneTime");

  // The API version comes from the connection, never a constant in Zone A.
  assert.match((calls[0] as { path: string }).path, /\/v67\.0\/connect\/cpq\/products$/);
});

test("discovery — says nothing rather than false when the platform omits qualification", async () => {
  const { session } = stub([PAGE_ONE, PAGE_TWO]);
  const out = await discoverOfferedProducts(session as never, { contextMapping: "M", apiVersion: "67.0" });
  assert.equal(out.offered[0]!.qualified, null, "absent is not the same as not qualified");
  assert.equal(out.offered[1]!.qualified, false, "a real boolean is kept");
});

test("discovery — a repeated cursor terminates the walk instead of looping", async () => {
  const looping = { apiStatus: { statusCode: "ok" }, cursor: "SAME", result: [] };
  const { session } = stub([looping, looping, looping]);
  const out = await discoverOfferedProducts(session as never, { contextMapping: "M", apiVersion: "67.0" });
  assert.equal(out.pages, 2, "the second page's cursor was already seen, so the walk stopped");
});

test("discovery — a page cap REPORTS that it truncated, so coverage is never overstated", async () => {
  const page = { apiStatus: { statusCode: "ok" }, cursor: "A", result: [] };
  const { session } = stub([page, { ...page, cursor: "B" }, { ...page, cursor: "C" }]);
  const out = await discoverOfferedProducts(session as never, {
    contextMapping: "M",
    apiVersion: "67.0",
    maxPages: 2,
  });
  assert.equal(out.pages, 2);
  assert.equal(out.truncated, true, "a narrowed universe must say so");
});
