import { strict as assert } from "node:assert";
import { test } from "node:test";
import { verifyAssets } from "./assets";
import { PRICED_ORDER_STATUSES, verifyOrder } from "./orders";
import { fakeOrg, json, openSession } from "./test-support";

// The check "pricing reached the order" used a prefix, and `CompletedWithoutPricing` shares it — so the
// one state meaning nothing was priced passed. The negative half names exactly that token.
test("order pricing — CompletedWithoutPricing is NOT priced, whatever it shares with the priced states", () => {
  assert.equal(PRICED_ORDER_STATUSES.has("CompletedWithoutPricing"), false);
  assert.equal(PRICED_ORDER_STATUSES.has("CompletedWithPricing"), true);
  assert.equal(PRICED_ORDER_STATUSES.has("CompletedWithTax"), true);
  assert.equal(PRICED_ORDER_STATUSES.has(""), false, "an unread status is not a priced one");
  assert.equal(PRICED_ORDER_STATUSES.has("PriceCalculationFailed"), false);
});

// The local `round((n ?? 0) * 100)` made a MISSING order total equal a ZERO quote total. "No value" is not
// zero; the shared `moneyEqual` says so, and this pins it at the order check.
test("verifyOrder — a MISSING order total does not equal a zero quote total", async () => {
  const { fetchFn } = fakeOrg([
    {
      match: /\/sobjects\/Order\/801O\?/,
      respond: () =>
        json({ Id: "801O", OrderNumber: "1", QuoteId: "0Q0Q", AccountId: "001A", OpportunityId: "006O", TotalAmount: null, CalculationStatus: "Completed" }),
    },
    { match: /FROM%20OrderItem%20WHERE%20OrderId/, respond: () => json({ totalSize: 0, done: true, records: [] }) },
    { match: /\/sobjects\/Quote\/0Q0Q\?/, respond: () => json({ Id: "0Q0Q", GrandTotal: 0, TotalPrice: 0 }) },
  ]);
  const { session } = await openSession(fetchFn);
  const checks = await verifyOrder(session, { orderId: "801O", quoteId: "0Q0Q", accountId: "001A", opportunityId: "006O" }, 0);
  const total = checks.find((c) => c.what === "order total equals the quote NET total")!;
  assert.equal(total.status, "FAIL", "the old copy reported PASS here");
});

// Assets were checked by total count and set membership, so OrderItems A,B against Assets A,A passed —
// B never assetized — and an asset with no product passed by being skipped. Per-product tallies now.
async function assetChecks(orderItems: Array<string | null>, assets: Array<string | null>) {
  const { fetchFn } = fakeOrg([
    {
      match: /FROM%20OrderItem%20WHERE%20OrderId/,
      respond: () => json({ totalSize: orderItems.length, done: true, records: orderItems.map((p, i) => ({ Id: `802${i}`, Product2Id: p })) }),
    },
    {
      match: /FROM%20Asset%20WHERE%20AccountId/,
      respond: () => json({ totalSize: assets.length, done: true, records: assets.map((p, i) => ({ Id: `02i${i}`, Name: `a${i}`, Product2Id: p })) }),
    },
  ]);
  const { session } = await openSession(fetchFn);
  const out = await verifyAssets(session, { orderId: "801O", accountId: "001A" }, { Id: "r", AssetizationStatus: "Completed" } as never);
  return out.checks.find((c) => c.what.startsWith("the assets are the ordered products"))!;
}

test("verifyAssets — a duplicate of one product does not stand in for another (A,B ordered, A,A assetized)", async () => {
  const c = await assetChecks(["01tA", "01tB"], ["01tA", "01tA"]);
  assert.equal(c.status, "FAIL", "the old count-and-set check passed this");
  assert.match(c.actual ?? "", /01tB: ordered 1, assets 0/);
});

test("verifyAssets — an asset with no product is a mismatch, not skipped; the right composition passes", async () => {
  assert.equal((await assetChecks(["01tA"], [null])).status, "FAIL");
  assert.equal((await assetChecks(["01tA", "01tB"], ["01tB", "01tA"])).status, "PASS");
});
