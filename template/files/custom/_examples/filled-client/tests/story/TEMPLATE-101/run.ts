// EXAMPLE of a story test's script (a made-up story of a made-up client). Copy the shape: samples chosen by a
// query, acts through the client's action, a check per criterion with its owner, a finding made in the step
// that shows it, what was not tested and why. It reads only; a test that creates records says so in
// test.json ("writes") and records each one with run.created(), and the kit deletes them by ledger Id.
//
// Written from a walk (npm run test:explore -- start TEMPLATE-101): NOTES.md beside this file has the scenario
// list, what the walk showed and the versions. How to write a test: kit/README.md.
//
// In a real project the import below reads:  import { … } from "@actions/browse-catalog";
// (the @actions/* alias points at custom/<client>/actions/). Here it is a relative path, because this example
// is not the kit's client.
import { soqlString, test } from "@kit";
import { closeCatalog, openCatalog, searchCatalog } from "../../../actions/browse-catalog";

interface Member {
  Product: { Name: string };
  ProductCategory: { Catalog: { Name: string } };
}

test(__dirname, async (run) => {
  // Test data is chosen by a query and kept as evidence, never typed into the script (CLAUDE.md, rule 9).
  // The two products are chosen THROUGH the catalog: a product belongs to a catalog by a category
  // (ProductCategoryProduct → ProductCategory → Catalog). An active product of another catalog would fail AC1
  // for no fault of the org, and an inactive product that was never in this catalog would pass AC2 for nothing.
  const sample = await run.step(
    "Choose the samples: a quote to browse from; in ONE catalog, an active product and an inactive one, each unique by name",
    async () => {
      const quotes = await run.snap<{ Id: string; Name: string }>("a quote to browse from", "SELECT Id, Name FROM Quote ORDER BY LastModifiedDate DESC LIMIT 1");
      const members = (active: boolean) =>
        `SELECT Product.Name, ProductCategory.Catalog.Name FROM ProductCategoryProduct WHERE Product.IsActive = ${active} ORDER BY Product.LastModifiedDate DESC LIMIT 50`;
      const actives = await run.snap<Member>("active products with their catalog", members(true));
      const inactives = await run.snap<Member>("inactive products with their catalog", members(false));
      // The product browser shows a name and no code, so the sample must be the only product of that name.
      const uniqueByName = async (label: string, rows: Member[]): Promise<Member | undefined> => {
        for (const m of rows.slice(0, 10)) {
          const same = await run.snap<{ n: number }>(`${label}: products named like the candidate`, `SELECT COUNT(Id) n FROM Product2 WHERE Name = ${soqlString(m.Product.Name)}`);
          if (same[0]?.n === 1) return m;
        }
        return undefined;
      };
      const active = await uniqueByName("active", actives);
      const catalog = active?.ProductCategory.Catalog.Name;
      const inactive = catalog ? await uniqueByName("inactive", inactives.filter((m) => m.ProductCategory.Catalog.Name === catalog)) : undefined;
      // S3 needs two names that TRULY collide: one active product of this catalog whose whole name is the beginning
      // of another's. They are looked for, not assumed; when the catalog holds no such pair, S3 is said as not tested.
      const mine = actives.filter((m) => m.ProductCategory.Catalog.Name === catalog).map((m) => m.Product.Name);
      let pair: { short: string; long: string } | undefined;
      for (const short of mine) {
        const long = mine.find((n) => n !== short && n.toLowerCase().startsWith(short.toLowerCase()));
        if (!long) continue;
        const both = await run.snap<{ n: number }>("the colliding pair: products of exactly these two names", `SELECT COUNT(Id) n FROM Product2 WHERE Name IN (${soqlString(short)}, ${soqlString(long)})`);
        if (both[0]?.n === 2) {
          pair = { short, long };
          break;
        }
      }
      if (quotes[0]) run.data("Quote browsed from", quotes[0].Name);
      if (catalog) run.data("Catalog", catalog);
      return { quote: quotes[0], catalog, active: active?.Product.Name, inactive: inactive?.Product.Name, pair };
    },
    { door: "read" },
  );

  if (!sample.quote || !sample.catalog || !sample.active) {
    // A part that could not be covered is said, with the reason. It is INFO, never PASS.
    run.notRun("AC1 and AC2: the product browser", { ac: "AC1", why: "the org holds no quote, or no active product that is in a catalog and unique by its name; this test creates none" });
    return;
  }
  const { quote, catalog, active, inactive, pair } = sample;

  // Regression (CLAUDE.md rule 3): something that worked beside the feature before the story and must still work.
  // Here: looking through the browser and leaving it changes nothing on the quote. Not "the same NUMBER of lines"
  // (a line replaced by another would pass that): the same lines, by Id, with the same values, untouched since.
  interface Line {
    Id: string;
    Product2Id: string;
    Quantity: number;
    UnitPrice: number;
    TotalPrice: number;
    LastModifiedDate: string;
  }
  const lines = (label: string): Promise<Line[]> => run.snap<Line>(label, `SELECT Id, Product2Id, Quantity, UnitPrice, TotalPrice, LastModifiedDate FROM QuoteLineItem WHERE QuoteId = ${soqlString(quote.Id)} ORDER BY Id`);
  const linesBefore = await run.step("Regression, before: the quote's lines are read, each with its Id and values", () => lines("the quote's lines before browsing"), { door: "read" });

  // The criteria speak of a SELLER, so the browser is the seller's: test.json names the persona (`salesRep`),
  // and the kit signs in as that QA user through Login As. The queries above are the connected admin's.
  await run.browser();

  // S1, the straight path; and S4, the control for S2: an active product of the SAME catalog IS listed.
  await run.step(`AC1 — as the seller, the active product "${active}" is found in the product browser`, async () => {
    await openCatalog(run, quote.Id);
    const hit = await searchCatalog(run, { catalog, name: active, expectListed: true });
    // `ac` ties the check to its criterion; `source` says whose expectation it is and where the value came from.
    run.check("The active product is listed under its own name", { ac: "AC1", expected: true, actual: hit.listed, source: `AC1; the product is in this catalog and unique by name: query "active products with their catalog"` });
  });
  run.acResult("AC1", `"${active}" is listed in catalog "${catalog}" when the seller searches it by its name.`);

  // S2, the refusal: the org refuses by not listing. The page was read for a message: there is none to expect.
  if (!inactive) {
    run.notRun("AC2: an inactive product is not offered", { ac: "AC2", why: `catalog "${catalog}" holds no inactive product that is unique by its name` });
  } else {
    await run.step(`AC2 — the inactive product "${inactive}" of the same catalog is not offered`, async () => {
      const hit = await searchCatalog(run, { catalog, name: inactive, expectListed: false });
      run.check("The inactive product is not listed", { ac: "AC2", expected: false, actual: hit.listed, source: `AC2; the product belongs to this catalog and is inactive: query "inactive products with their catalog"` });
    });
    run.acResult("AC2", `"${inactive}", an inactive product of catalog "${catalog}", is not listed.`);
  }

  // S3, an edge of "by its name": two names that collide. The search word is the SHORT name, which the long one
  // begins with; both products exist once each (the query in the first step).
  if (!pair) {
    run.notRun("S3: a name that is the beginning of another name", { why: `not tested, because catalog "${catalog}" holds no two active products of which one name is the beginning of the other` });
  } else {
    await run.step(`Edge — "${pair.short}" is also the beginning of "${pair.long}": each is told apart by its exact name`, async () => {
      const short = await searchCatalog(run, { catalog, name: pair.short, expectListed: true });
      run.check("The product of exactly the searched name is listed", { ac: "AC1", expected: true, actual: short.listed, source: `AC1 says "by its name"; the pair was chosen by the query "the colliding pair"` });
      const long = await searchCatalog(run, { catalog, name: pair.long, term: pair.short, expectListed: true });
      if (long.listed) {
        // A finding: one thing the reader should know, said once, in the step that shows it, with how it is known.
        run.finding("The search matches the beginning of a name, not only the whole name", {
          kind: "INFO",
          text: `Searching "${pair.short}" also listed "${pair.long}" (${short.results} rows). Seen on screen (the list). The story and the meetings were searched for "search" and "product browser": nobody expects an exact match, so this is a fact for the reader, not a defect.`,
          screenshot: `"${pair.short}"`,
          queries: ["the colliding pair: products of exactly these two names"],
        });
      }
    });
  }

  // The edges of a search box, each a real search (the capture was read first: the box is the standard component,
  // with no validation rule and no limit of its own). After each, the straight path must still work: an edge that
  // "returns nothing" and leaves the browser broken would otherwise look fine.
  const edges: { what: string; term: string }[] = [
    { what: "an empty search", term: "" },
    { what: "a very long word (255 characters)", term: "x".repeat(255) },
    { what: "a wildcard character (%)", term: "%" },
    { what: "a wildcard character (*)", term: "*" },
  ];
  await run.step("Edges — an empty search, a very long word, a wildcard character: no error, no inactive product, and the browser still works", async () => {
    for (const e of edges) {
      const hit = await searchCatalog(run, { catalog, name: inactive ?? active, term: e.term, ...(inactive ? { expectListed: false } : {}) });
      run.check(`${e.what}: the page shows no error message`, { expected: false, actual: hit.error, source: "the edges of the scenario list (NOTES.md): a search must not break the page it is on; AC1 stands on a working search" });
      // A wildcard, or nothing at all, must not be a way to see what AC2 hides.
      if (inactive) run.check(`${e.what}: the inactive product is still not offered`, { ac: "AC2", expected: false, actual: hit.listed, source: "AC2, however the product is searched" });
    }
    const after = await searchCatalog(run, { catalog, name: active, expectListed: true });
    run.check("After the edges, the active product is found as before", { ac: "AC1", expected: true, actual: after.listed, source: "AC1; the control for the edge searches" });
  });

  // A failure on the way. Nothing is saved here, so there is no refused save; what CAN go wrong on the way is a
  // search repeated, and leaving the browser and coming back. AC1 must hold every time, not only the first.
  await run.step("On the way — the same search twice, then leaving the browser and coming back: the product is found each time", async () => {
    const first = await searchCatalog(run, { catalog, name: active, expectListed: true });
    const second = await searchCatalog(run, { catalog, name: active, expectListed: true });
    run.check("The same search, repeated, lists the product again", { ac: "AC1", expected: true, actual: second.listed, source: "AC1; the failure-on-the-way case of the scenario list" });
    run.check("The repeated search returns the same number of rows", { expected: first.results, actual: second.results, source: "the same search on the same catalog a moment later; nothing was changed in between" });
    await closeCatalog(run);
    await openCatalog(run, quote.Id);
    const back = await searchCatalog(run, { catalog, name: active, expectListed: true });
    run.check("After leaving and coming back, the product is found", { ac: "AC1", expected: true, actual: back.listed, source: "AC1; the failure-on-the-way case of the scenario list" });
  });

  await run.step("Leave the product browser without adding anything; the quote's lines are read again", async () => {
    await closeCatalog(run);
    const linesAfter = await lines("the quote's lines after browsing");
    // No `ac`: this check belongs to no criterion. It is the scenario list's regression case, and its owner is said.
    run.check("Regression: the quote holds the very lines it held before (the same Ids, products, quantities, prices, last change)", {
      expected: linesBefore,
      actual: linesAfter,
      source: 'regression case of the scenario list (NOTES.md): browsing is not adding; queries "the quote\'s lines before browsing" and "… after browsing"',
    });
  });

  // What this test does not cover, and why: the report's Not tested section.
  run.notRun("The same as the connected admin", { why: "the criteria are a seller's; the admin's rights are wider and prove nothing about a seller" });
  run.notRun("Adding the product to the quote", { why: "another story's criterion (TEMPLATE-102); not tested and not reported here" });
});
