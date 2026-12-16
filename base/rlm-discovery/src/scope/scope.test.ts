import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ProbeFile, ScopePolicy } from "@rlm/contracts";
import type { OrgConnection } from "@rlm/infra";
import { defaultScopePolicy, resolveScope } from "./index";

const noPace = { paceOptions: { sleeper: async () => {} } };

/**
 * A connection answering SOQL from a table of `matcher → records`. The first matching entry
 * wins, so a test states only the queries it cares about.
 */
function fakeConn(answers: Array<[RegExp, Record<string, unknown>[] | number]>): OrgConnection {
  return {
    async query(soql: string) {
      for (const [rx, answer] of answers) {
        if (!rx.test(soql)) continue;
        if (typeof answer === "number") return { records: [], totalSize: answer, truncated: false };
        return { records: answer, totalSize: answer.length, truncated: false };
      }
      return { records: [], totalSize: 0, truncated: false };
    },
  } as unknown as OrgConnection;
}

/** Product rows as the org answers them: an Id per record, derived from the code so a test can read it. */
const codes = (...list: string[]) => list.map((ProductCode) => ({ Id: `01t${ProductCode}`, ProductCode }));

const probe = (over: Record<string, { state: string; rowCount: number | null }> = {}): ProbeFile =>
  ({
    axes: {
      products: { object: "Product2", state: "LIVE", rowCount: 3 },
      pbes: { object: "PricebookEntry", state: "LIVE", rowCount: 9 },
      categoryProducts: { object: "ProductCategoryProduct", state: "LIVE", rowCount: 3 },
      ...over,
    },
    probeOnly: {},
  }) as unknown as ProbeFile;

test("scope — the default is every product, and it says so", async () => {
  const conn = fakeConn([
    [/FROM Product2$/, codes("A", "B", "C")],
    [/COUNT\(\) FROM PricebookEntry/, 9],
  ]);
  const { result, productCodes } = await resolveScope(conn, probe(), noPace);

  assert.equal(result.strategy, "all");
  assert.equal(result.productCount, 3);
  assert.equal(result.pbeCount, 9);
  assert.equal(result.truncated, false);
  assert.equal(result.coversAllProducts, true, "3 of the org's 3 products");
  assert.deepEqual(productCodes, ["A", "B", "C"]);
  assert.equal(defaultScopePolicy.chain[0]!.kind, "all");
});

// A chain that fell through has to leave a trail. Otherwise a capture scoped by `sample` is
// indistinguishable from one scoped by `all`, and the baseline covers less than anyone believes.
test("scope — a fall-through records the strategy skipped and why", async () => {
  const policy: ScopePolicy = { chain: [{ kind: "catalog" }, { kind: "all" }] };
  const conn = fakeConn([
    [/FROM Product2$/, codes("A", "B", "C")],
    [/COUNT\(\) FROM PricebookEntry/, 9],
  ]);
  const { result } = await resolveScope(conn, probe({ categoryProducts: { state: "EMPTY", rowCount: 0 } }), {
    ...noPace,
    policy,
  });

  assert.equal(result.strategy, "all");
  assert.match(result.fellThrough!["catalog"]!, /categoryProducts" is EMPTY/);
});

// Not asking is cheaper and more honest than asking and getting nothing: the reason names the
// axis state rather than reporting an empty result as a decision.
test("scope — a strategy whose axis the org lacks is never attempted", async () => {
  let asked = false;
  const conn = {
    async query(soql: string) {
      if (/ProductCategoryProduct/.test(soql)) asked = true;
      if (/FROM Product2$/.test(soql)) return { records: codes("A"), totalSize: 1, truncated: false };
      return { records: [], totalSize: 0, truncated: false };
    },
  } as unknown as OrgConnection;

  await resolveScope(conn, probe({ categoryProducts: { state: "ABSENT", rowCount: null } }), {
    ...noPace,
    policy: { chain: [{ kind: "catalog" }, { kind: "all" }] },
  });
  assert.equal(asked, false);
});

// A pinned code list is client policy, but a typo in it narrows the baseline silently — which
// is the one thing a pinned list must not buy.
test("scope — explicit codes are verified against the org, and misses are named", async () => {
  const conn = fakeConn([
    [/WHERE ProductCode IN/, codes("A", "B")],
    [/COUNT\(\) FROM PricebookEntry/, 4],
  ]);
  const { result, productCodes } = await resolveScope(conn, probe(), {
    ...noPace,
    policy: { chain: [{ kind: "explicit", productCodes: ["A", "B", "TYPO"] }] },
  });

  assert.deepEqual(productCodes, ["A", "B"]);
  assert.deepEqual(result.missingCodes, ["TYPO"]);
  assert.equal(result.coversAllProducts, false, "2 of 3 is not everything");
});

// A cap that bites must be visible. An absorbed cap turns a partial capture into one that
// looks complete, and a baseline frozen from it under-covers forever.
test("scope — the product cap truncates loudly, and truncation is never 'covers all'", async () => {
  const conn = fakeConn([
    [/FROM Product2$/, codes("A", "B", "C")],
    [/COUNT\(\) FROM PricebookEntry/, 2],
  ]);
  const { result, productCodes } = await resolveScope(conn, probe(), {
    ...noPace,
    policy: { chain: [{ kind: "all" }], maxPbes: 2 },
  });

  assert.equal(result.truncated, true);
  assert.equal(result.productCount, 2);
  assert.deepEqual(productCodes, ["A", "B"]);
  assert.equal(result.coversAllProducts, false);
});

// An unordered LIMIT returns a different set on consecutive runs, so a baseline frozen from one
// of them compares against noise rather than against a catalog.
test("scope — a sample is ordered, so two runs scope the same products", async () => {
  let seen = "";
  const conn = {
    async query(soql: string) {
      if (/LIMIT/.test(soql)) {
        seen = soql;
        return { records: codes("A", "B"), totalSize: 2, truncated: false };
      }
      return { records: [], totalSize: 0, truncated: false };
    },
  } as unknown as OrgConnection;

  await resolveScope(conn, probe(), { ...noPace, policy: { chain: [{ kind: "sample", limit: 2 }] } });
  assert.match(seen, /ORDER BY ProductCode, Id LIMIT 2/);
});

// An empty scope would compare clean against anything — the most dangerous possible pass.
test("scope — every strategy failing throws instead of returning an empty scope", async () => {
  const conn = fakeConn([]);
  await assert.rejects(
    () => resolveScope(conn, probe(), { ...noPace, policy: { chain: [{ kind: "all" }] } }),
    /every strategy in the chain fell through/,
  );
});

test("scope — a catalog strategy chooses the RECORDS attached to a category, and their codes", async () => {
  const conn = fakeConn([
    [
      /FROM ProductCategoryProduct/,
      [
        { ProductId: "01tA", Product: { ProductCode: "A" } },
        { ProductId: "01tB", Product: { ProductCode: "B" } },
      ],
    ],
    [/COUNT\(\) FROM PricebookEntry/, 5],
  ]);
  const { result, productIds, productCodes } = await resolveScope(conn, probe(), {
    ...noPace,
    policy: { chain: [{ kind: "catalog" }] },
  });
  assert.equal(result.strategy, "catalog");
  assert.deepEqual(productIds, ["01tA", "01tB"]);
  assert.deepEqual(productCodes, ["A", "B"]);
});

// ══ The defect this change exists for: a twin sharing a code ══
//
// Measured on a real org: a catalog reloaded beside a legacy one left hundreds of codes on TWO active products each,
// with only the new one attached to a category. Scoping by code pulled both twins into every capture.

test("scope — a twin the strategy did NOT choose never enters scope, though it shares the code", async () => {
  let pbeCount = "";
  const conn = {
    async query(soql: string) {
      // The org's category holds ONE of the two products carrying code "A" — the new one.
      if (/FROM ProductCategoryProduct/.test(soql)) {
        return { records: [{ ProductId: "01tNEW", Product: { ProductCode: "A" } }], totalSize: 1, truncated: false };
      }
      if (/COUNT\(\) FROM PricebookEntry/.test(soql)) {
        pbeCount = soql;
        return { records: [], totalSize: 2, truncated: false };
      }
      return { records: [], totalSize: 0, truncated: false };
    },
  } as unknown as OrgConnection;
  const { result, productIds } = await resolveScope(conn, probe(), { ...noPace, policy: { chain: [{ kind: "catalog" }] } });
  assert.deepEqual(productIds, ["01tNEW"], "the legacy twin is not in scope");
  assert.equal(result.productCount, 1);
  assert.equal(result.duplicateCodes, undefined, "one product per code IN SCOPE — nothing to report");
  assert.match(pbeCount, /Product2Id IN \('01tNEW'\)/, "the PBE count follows the record, not the code");
});

test("scope — two CHOSEN products sharing a code are named on the result, not left to collide silently", async () => {
  const conn = fakeConn([
    [
      /FROM ProductCategoryProduct/,
      [
        { ProductId: "01tX1", Product: { ProductCode: "X" } },
        { ProductId: "01tX2", Product: { ProductCode: "X" } },
        { ProductId: "01tY", Product: { ProductCode: "Y" } },
      ],
    ],
    [/COUNT\(\) FROM PricebookEntry/, 3],
  ]);
  const { result, productIds } = await resolveScope(conn, probe(), { ...noPace, policy: { chain: [{ kind: "catalog" }] } });
  assert.deepEqual(productIds, ["01tX1", "01tX2", "01tY"]);
  assert.equal(result.productCount, 3, "counted by record: three products, two codes");
  assert.deepEqual(result.duplicateCodes, ["X"]);
});
