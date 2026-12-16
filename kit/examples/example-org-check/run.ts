// EXAMPLE, read-only. The smallest complete test: steps, queries kept as evidence, checks that name the
// source of what they expect, one finding, a row of test data. It creates nothing, so it runs on any org.
//
// Copy the shape, not the content. A real test takes its expected values from the story, the design or the
// org's own configuration, and says which (kit/README.md, kit/PLAYBOOK.md).
import { test } from "@kit";

test(__dirname, async (run) => {
  // A step is one thing a person would say they did. What it returns is what the next step works with.
  const org = await run.step("Read what the org says it is", async () => {
    // `snap` runs the query and keeps its text and rows in the report ("What the org answered").
    const rows = await run.snap<{ Name: string; IsSandbox: boolean; OrganizationType: string; TrialExpirationDate: string | null }>(
      "organization",
      "SELECT Name, IsSandbox, OrganizationType, TrialExpirationDate FROM Organization",
    );
    const o = rows[0]!;
    // A row of the report's Test Data card.
    run.data("Org", `${o.Name} · ${o.OrganizationType} · sandbox: ${o.IsSandbox}`);
    // `expected` against `actual`, and `source`: where the expectation comes from. A check with no owner is not a check.
    run.check("The org is not production", {
      expected: "a sandbox, or an org with a trial end date",
      actual: o.IsSandbox ? "sandbox" : o.TrialExpirationDate ? `trial until ${o.TrialExpirationDate}` : "neither",
      ok: o.IsSandbox || !!o.TrialExpirationDate,
      source: "the tool's rule: tests never run on production (README.md, Safety)",
    });
    return o;
  });

  await run.step("Count what a quote needs: active price books and products", async () => {
    const books = await run.snap<{ Name: string; IsStandard: boolean }>("active price books", "SELECT Name, IsStandard FROM Pricebook2 WHERE IsActive = true ORDER BY Name");
    const products = await run.snap<{ n: number }>("active products", "SELECT COUNT(Id) n FROM Product2 WHERE IsActive = true");
    const n = Number(products[0]?.n ?? 0);
    run.data("Active price books", books.map((b) => b.Name).join(" · ") || "none");
    // `ok` replaces equality when the expectation is "at least".
    run.check("At least one price book is active", { expected: "at least 1", actual: `${books.length}`, ok: books.length > 0, source: "a quote cannot be priced without a price book" });
    run.check("At least one product is active", { expected: "at least 1", actual: `${n}`, ok: n > 0, source: "a quote line needs a product" });
    // A finding is one thing the reader should know, said once: FAIL (a defect) or INFO (a fact).
    // It is made inside the step that shows it; `queries` names the kept queries that prove it.
    if (books.length > 0 && books.every((b) => b.IsStandard)) {
      run.finding("Only the standard price book is active", {
        kind: "INFO",
        text: `${org.Name} has no active custom price book. Read through the API (query "active price books"). Not a defect by itself: whether selling price books are expected here is the project's to say.`,
        queries: ["active price books"],
      });
    }
  });
});
