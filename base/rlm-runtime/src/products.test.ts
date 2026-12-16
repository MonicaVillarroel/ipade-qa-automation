import { strict as assert } from "node:assert";
import { test } from "node:test";
import { verifyProducts } from "./products";
import type { ProductChoice } from "./products";
import type { WriteSession } from "./write";

// ══════════════════════════════════════════════════════════
// ── Step 5's rows, as a business reader meets them ─────────
// ══════════════════════════════════════════════════════════
//
// Spec §amendment 2026-08-05: "one fact, one row", and the labels name the PRODUCT while the values are
// PRICES rather than counts. Read off a real report, the rows said `"<SKU>" unit price set | 1 priced
// line(s) | 1` — the product is a code, the assertion is phrased as an internal count, and the one number
// a business reader came for is nowhere in the row.
//
// `verifyProducts` only READS, so the session it needs is one method: the lines the org returns. No org,
// no ledger, no write gate — which is why these rules can be asserted at all.

type Line = Record<string, unknown>;

const sessionOf = (lines: Line[]): WriteSession =>
  ({ queryChildren: async () => lines }) as unknown as WriteSession;

const MODEL = { id: "0jpEVER", name: "Monthly", type: "Evergreen", recurring: true };

const choice = (over: Partial<ProductChoice> = {}): ProductChoice =>
  ({
    productId: "01tDEMO",
    pricebookEntryId: "01uDEMO",
    code: "DEMO-1",
    name: "Demo Router 5000",
    sellingModel: MODEL,
    ...over,
  }) as ProductChoice;

const line = (over: Line = {}): Line => ({
  Id: "0QL1",
  Product2Id: "01tDEMO",
  Quantity: 1,
  UnitPrice: 249,
  ListPrice: 249,
  NetUnitPrice: 249,
  TotalPrice: 249,
  ProductSellingModelId: "0jpEVER",
  ...over,
});

const row = (checks: Awaited<ReturnType<typeof verifyProducts>>, what: string) =>
  checks.find((c) => c.what === what);

test("§5 — unit and net AGREE, so there is ONE price row, and it names the product", () => {
  return verifyProducts(sessionOf([line()]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice()],
    currency: "USD",
  }).then((checks) => {
    const priceRow = row(checks, "Demo Router 5000 — price");
    assert.ok(priceRow, "labelled by NAME — a bare SKU names nothing a business reader recognises");
    assert.equal(priceRow!.status, "PASS");
    // The number a reader came for, with its currency: a bare figure is ambiguous on an org selling
    // through two books, by exactly the amount that matters.
    assert.equal(priceRow!.actual, "249.00 USD");
    // The operational gate stays in the expectation rather than being dropped for readability.
    assert.equal(priceRow!.expected, "set by the pricing call");
    // And the pair it replaced is gone — on a clean cart it printed one figure twice.
    assert.equal(row(checks, "Demo Router 5000 — unit price"), undefined);
    assert.equal(row(checks, "Demo Router 5000 — net price"), undefined);
  });
});

test("§5 — a DISCOUNT splits the row again, because that is when the diagnosis is wanted", () => {
  // Not a rare branch: a discount scenario produces it every run. Net below list is the whole point of
  // the scenario, and folding the two would hide which of them moved.
  return verifyProducts(sessionOf([line({ NetUnitPrice: 158.5 })]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice()],
    currency: "USD",
  }).then((checks) => {
    assert.equal(row(checks, "Demo Router 5000 — price"), undefined, "folded only on agreement");
    assert.equal(row(checks, "Demo Router 5000 — unit price")!.actual, "249.00 USD");
    assert.equal(row(checks, "Demo Router 5000 — net price")!.actual, "158.50 USD");
  });
});

test("§5 — an UNPRICED line fails, and the failing row carries the count that explains it", () => {
  // The row gets more informative when it fails, not less: on a partial failure the count is the
  // explanation, so the failing branch keeps it while the passing one states the price.
  return verifyProducts(sessionOf([line({ UnitPrice: null, NetUnitPrice: null })]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice()],
  }).then((checks) => {
    const unit = row(checks, "Demo Router 5000 — unit price")!;
    assert.equal(unit.status, "FAIL");
    assert.match(unit.actual ?? "", /0 of 1 lines priced/);
  });
});

test("§5 — the currency is optional, and its absence states the number BARE", () => {
  // Never a guessed symbol. A hardcoded `USD` is exactly the defect that made every run in another
  // currency state the wrong one on the report's Cart Total row.
  return verifyProducts(sessionOf([line()]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice()],
  }).then((checks) => {
    assert.equal(row(checks, "Demo Router 5000 — price")!.actual, "249.00");
  });
});

test("§5 — a product with no captured name falls back to its CODE, never to nothing", () => {
  // Built without the key rather than with `undefined`: `exactOptionalPropertyTypes` is on, and the
  // distinction is real — "absent" is what a capture with no Name produces.
  const noName = choice();
  delete (noName as { name?: string }).name;
  return verifyProducts(sessionOf([line()]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [noName],
  }).then((checks) => {
    assert.ok(row(checks, "DEMO-1 — price"), "the code is a worse label than the name and a fine fallback");
  });
});

test("§5 — the selling-model row CARRIES the revenue caveat instead of a row of its own", () => {
  // One fact, one row: the row already names the model, and a one-time line makes MRR zero — which a
  // reader has to know, because it means the run proved nothing about a margin band.
  return verifyProducts(
    sessionOf([line({ ProductSellingModelId: "0jpONCE" })]),
    "0Q0QTE",
    {
      quoteId: "0Q0QTE",
      products: [
        choice({
          sellingModel: { id: "0jpONCE", name: "One-Time", type: "OneTime", recurring: false },
        }),
      ],
    },
  ).then((checks) => {
    const model = row(checks, "Demo Router 5000 — selling model")!;
    assert.equal(model.status, "PASS");
    assert.match(model.actual ?? "", /One-Time — one-time, so MRR is 0/);
    assert.equal(row(checks, "Demo Router 5000 — revenue kind"), undefined, "no row of its own");
  });
});

test("§5 — a RECURRING line gets no caveat: a warning printed anyway is noise dressed as rigour", () => {
  return verifyProducts(sessionOf([line()]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice()],
  }).then((checks) => {
    assert.equal(row(checks, "Demo Router 5000 — selling model")!.actual, "Monthly");
  });
});

test("§5 — the line COUNT states its arithmetic in `expected`, not inside the row's name", () => {
  // It used to be `lines on the quote (1 product × 1 location)`, so the same assertion arrived under a
  // different NAME on every run — which makes it impossible to follow across two reports.
  return verifyProducts(sessionOf([line(), line({ Id: "0QL2" })]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice()],
    recipientIds: ["0QR1", "0QR2"],
  }).then((checks) => {
    const count = row(checks, "Lines on the quote");
    assert.ok(count, "one stable name");
    assert.match(count!.expected ?? "", /2 \(1 product × 2 locations\)/);
  });
});

// ══════════════════════════════════════════════════════════
// ── A bundle's lines depend on the DOOR that placed it ─────
// ══════════════════════════════════════════════════════════
//
// `expectedLineCount` was measured on the UI door: the Configure panel adds a bundle's required, default
// components as further lines. An API insert adds none — `placeProducts` is one `QuoteLineItem` per
// product per recipient. The first version counted components on both doors, which would have FAILED
// every bundle on the API door for lines nobody created; these pin the split.

test("§5 — a bundle placed through the Configure panel expects its components too, and says so", () => {
  const bundle = choice({ code: "BUN-1", name: "Bundle", expectedLineCount: 3 });
  return verifyProducts(sessionOf([line(), line({ Id: "0QL2" }), line({ Id: "0QL3" })]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [bundle],
    placedVia: "configure",
  }).then((checks) => {
    const count = row(checks, "Lines on the quote");
    assert.equal(count?.status, "PASS");
    assert.equal(count?.expected, "3 (1 product × 1 location — 3 line(s) once bundle components are counted)");
  });
});

test("§5 — the SAME bundle inserted by the API door expects ONE line, and names why", () => {
  const bundle = choice({ code: "BUN-1", name: "Bundle", expectedLineCount: 3 });
  return verifyProducts(sessionOf([line()]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [bundle],
    placedVia: "insert",
  }).then((checks) => {
    const count = row(checks, "Lines on the quote");
    assert.equal(count?.status, "PASS", "one inserted line IS the whole of what an API insert creates");
    assert.equal(count?.expected, "1 (1 product × 1 location — 1 bundle(s); an API insert adds no components)");
  });
});

test("§5 — `placedVia` absent reads as insert: the arithmetic every existing scenario was measured on", () => {
  return verifyProducts(sessionOf([line()]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice({ expectedLineCount: 5 })],
  }).then((checks) => {
    const count = row(checks, "Lines on the quote");
    assert.equal(count?.status, "PASS");
    assert.equal(count?.expected, "1 (1 product × 1 location — 1 bundle(s); an API insert adds no components)");
  });
});

// ══ A stale capture refuses before anything is written ══

test("staleChoices — every way a captured entry can stop standing, one reason each; a live one passes", async () => {
  const { staleChoices } = await import("./products");
  const choice = (code: string, pbe: string, price = 4.5) => ({ code, productId: `01t${code}`, pricebookEntryId: pbe, expectedUnitPrice: price });
  const live = [
    { Id: "01uOK", IsActive: true, Product2Id: "01tA", Pricebook2Id: "01sSTD", UnitPrice: 4.5 },
    { Id: "01uOFF", IsActive: false, Product2Id: "01tB", Pricebook2Id: "01sSTD", UnitPrice: 4.5 },
    { Id: "01uMOVED", IsActive: true, Product2Id: "01tOTHER", Pricebook2Id: "01sSTD", UnitPrice: 4.5 },
    { Id: "01uBOOK", IsActive: true, Product2Id: "01tD", Pricebook2Id: "01sUSA", UnitPrice: 4.5 },
    { Id: "01uPRICE", IsActive: true, Product2Id: "01tE", Pricebook2Id: "01sSTD", UnitPrice: 9 },
  ];
  let soql = "";
  const reasons = await staleChoices(
    async (q) => ((soql = q), live),
    [choice("A", "01uOK"), choice("B", "01uOFF"), choice("C", "01uMOVED"), choice("D", "01uBOOK"), choice("E", "01uPRICE"), choice("F", "01uGONE")],
    "01sSTD",
  );
  assert.match(soql, /FROM PricebookEntry WHERE Id IN \('01uOK','01uOFF'/);
  assert.deepEqual(reasons, [
    "B: entry 01uOFF is inactive now",
    "C: entry 01uMOVED now belongs to another product",
    "D: entry 01uBOOK is in another price book than the run's",
    "E: entry 01uPRICE is priced 9 now, the capture recorded 4.5",
    "F: entry 01uGONE no longer exists",
  ]);
});

test("staleChoices — an Id is escaped into the statement, never stripped or passed as it is", async () => {
  const { staleChoices } = await import("./products");
  let soql = "";
  const odd = "01u'x\\y";
  const reasons = await staleChoices(async (q) => ((soql = q), []), [{ code: "Q", productId: "01tQ", pricebookEntryId: odd, expectedUnitPrice: 1 }], "01sSTD");
  assert.ok(soql.endsWith("WHERE Id IN ('01u\\'x\\\\y')"), soql);
  assert.deepEqual(reasons, [`Q: entry ${odd} no longer exists`]);
});

test("staleChoices — nothing chosen asks the org nothing", async () => {
  const { staleChoices } = await import("./products");
  let asked = false;
  assert.deepEqual(await staleChoices(async () => ((asked = true), []), [], "01s"), []);
  assert.equal(asked, false);
});

// `Quantity` was read and never compared, so a quantity lost on the way left the default 1 and passed.
test("§5 — a REQUESTED quantity is read back: 3 asked, 1 on the line, FAIL; nothing asked, no row", async () => {
  const lost = await verifyProducts(sessionOf([line({ Quantity: 1 })]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice({ quantity: 3 })],
    currency: "USD",
  });
  const q = row(lost, "Demo Router 5000 — quantity");
  assert.equal(q?.status, "FAIL");
  assert.equal(q?.expected, "3");
  assert.equal(q?.actual, "1");
  const kept = await verifyProducts(sessionOf([line({ Quantity: 3 })]), "0Q0QTE", {
    quoteId: "0Q0QTE",
    products: [choice({ quantity: 3 })],
    currency: "USD",
  });
  assert.equal(row(kept, "Demo Router 5000 — quantity")?.status, "PASS");
  const none = await verifyProducts(sessionOf([line()]), "0Q0QTE", { quoteId: "0Q0QTE", products: [choice()], currency: "USD" });
  assert.equal(row(none, "Demo Router 5000 — quantity"), undefined, "the platform's default is not asserted");
});
