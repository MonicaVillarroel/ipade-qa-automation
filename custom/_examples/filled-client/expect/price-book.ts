// EXAMPLE of a client's plan rules (a made-up client, invented names). Copy the shape when a test declares
// inputs and its expectations come from rules of the client, not from the script (kit/plan.ts, `PlanRules`;
// docs/HOW-IT-WORKS.md section 4.7a). A client that needs no such rules has no such file.
//
// The file's name and its export are fixed: the tool loads `custom/<client>/expect/price-book.ts` and reads its
// `planRules` (scripts/serve.ts for the dashboard; a test imports it itself). Under another name it is not found.
//
// Each rule says whose it is (`source`): a rule without an owner is the script's opinion.

import type { PlanRules } from "@kit/plan";

export const planRules: PlanRules = {
  // The price book a new customer's quote is expected to land in, by the customer's country.
  // null: the client does not sell to that country, and a test for it is a test of a refusal.
  priceBook(country) {
    if (country === "US") return { book: "Template Price Book A", currency: "USD", source: "the design, section 'Price books' (2026-01-15)" };
    if (country === "DE") return { book: "Template Price Book B", currency: "EUR", source: "the design, section 'Price books' (2026-01-15)" };
    return null;
  },
  // The product field that closes a product for new sales, and the rule that refuses such a line.
  sellLifecycle: {
    field: "TPL_Sell_Status__c",
    closed: ["Closed"],
    rule: "TPL_No_Closed_Products",
    message: "This product is closed for new sales.",
    source: "the org's own validation rule, read on 2026-01-20 (npm run org:find -- --object QuoteLineItem)",
  },
  floorPriceField: "TPL_Floor_Price__c",
  // Revenue Cloud names the promotion on a line by the Promotion record's Name; "name" is also the default.
  promotionMatch: "name",
};
