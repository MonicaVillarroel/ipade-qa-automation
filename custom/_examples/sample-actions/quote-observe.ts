// SAMPLE learned on another Revenue Cloud org; not wired into the build and not proven on any other org.
// Placeholders: `Example_Country__c` on Account (an invented name for a custom country field); the child accounts are
// counted only if your org makes them with a customer (`locationAccounts` is otherwise 0).
// Copy into custom/<client>/actions/, walk it on your own org with `npm run test:explore` before a test uses it.
//
// What the org holds after each stage of a new customer's quote, read by query in the shape of kit/observe.ts
// (observation version 1). Every read is kept as evidence (`run.snap`) under a name that is the same in every run, so
// a required assertion can name it. Read-only. See quote-observe.md.
//
// A value read and empty is null; a record looked for and not there is null too (its Id read as empty). A query that
// fails throws: the run stops (the tool's failure, never the org's).

import type { Run } from "@kit";
import type { Observation, ObservedLine } from "@kit/observe";
import type { StageDoor } from "@kit/inputs";

/** The names of the kept queries, one per read, the same in every run: required assertions in test.json name them. */
export const Q = {
  account: "customer: account",
  locations: "customer: child accounts",
  contact: "customer: contact",
  opportunity: "customer: opportunity",
  quote: "quote: header",
  lines: "lines: quote line items",
  attributes: "lines: attributes",
  adjustments: "lines: price adjustments",
  price: "price: quote after pricing",
} as const;

type Door = StageDoor;
const one = <T>(rows: T[]): T | undefined => rows[0];
const ids = (xs: string[]): string => xs.map((x) => `'${x.replace(/'/g, "")}'`).join(", ");

export interface MadeCustomer {
  accountId: string;
  contactId: string;
  opportunityId: string;
}

/**
 * Stage `customer`: the Account (its country), its child accounts, the Contact, the Opportunity.
 * PLACEHOLDER: `Example_Country__c` is an invented name: put your org's own country field on Account (or the standard
 * BillingCountry); with none, read null. Child accounts are counted for an org whose customer set-up makes them.
 */
export async function observeCustomer(run: Run, made: MadeCustomer, door: Door): Promise<Observation> {
  const account = one(await run.snap<{ Id: string; Name: string; Example_Country__c: string | null }>(Q.account, `SELECT Id, Name, Example_Country__c FROM Account WHERE Id = '${made.accountId}'`));
  const locations = await run.snap<{ Id: string }>(Q.locations, `SELECT Id, Name FROM Account WHERE ParentId = '${made.accountId}'`);
  const contact = one(await run.snap<{ Id: string }>(Q.contact, `SELECT Id, AccountId FROM Contact WHERE Id = '${made.contactId}'`));
  const opp = one(await run.snap<{ Id: string; RecordType: { Name: string } | null }>(Q.opportunity, `SELECT Id, AccountId, RecordType.Name FROM Opportunity WHERE Id = '${made.opportunityId}'`));
  return run.observe({
    stage: "customer",
    door,
    at: new Date().toISOString(),
    queries: [Q.account, Q.locations, Q.contact, Q.opportunity],
    customer: {
      accountId: account?.Id ?? null,
      accountName: account?.Name ?? null,
      country: account?.Example_Country__c ?? null,
      contactId: contact?.Id ?? null,
      opportunityId: opp?.Id ?? null,
      opportunityRecordType: opp?.RecordType?.Name ?? null,
      locationAccounts: locations.length,
    },
  });
}

interface QuoteRow {
  Id: string;
  QuoteNumber: string;
  CurrencyIsoCode: string | null;
  Pricebook2: { Name: string } | null;
  Status: string | null;
  CalculationStatus: string | null;
  GrandTotal: number | null;
}
const QUOTE_FIELDS = "Id, QuoteNumber, CurrencyIsoCode, Pricebook2.Name, Status, CalculationStatus, GrandTotal";

/** Stage `quote`: number, currency, price book (null: the quote has none), status. */
export async function observeQuote(run: Run, quoteId: string, door: Door): Promise<Observation> {
  const q = one(await run.snap<QuoteRow>(Q.quote, `SELECT ${QUOTE_FIELDS} FROM Quote WHERE Id = '${quoteId}'`));
  return run.observe({
    stage: "quote",
    door,
    at: new Date().toISOString(),
    queries: [Q.quote],
    quote: { quoteId: q?.Id ?? null, number: q?.QuoteNumber ?? null, currency: q?.CurrencyIsoCode ?? null, priceBook: q?.Pricebook2?.Name ?? null, status: q?.Status ?? null },
  });
}

export interface LineRow {
  Id: string;
  Product2: { ProductCode: string; Name: string };
  Quantity: number | null;
  PricebookEntryId: string | null;
  ListPrice: number | null;
  UnitPrice: number | null;
  NetUnitPrice: number | null;
  ProductSellingModel: { Name: string } | null;
  ParentQuoteLineItemId: string | null;
  ParentQuoteLineItem: { Product2: { ProductCode: string } | null } | null;
  Discount: number | null;
}
const LINE_FIELDS =
  "Id, Product2.ProductCode, Product2.Name, Quantity, PricebookEntryId, ListPrice, UnitPrice, NetUnitPrice, ProductSellingModel.Name, ParentQuoteLineItemId, ParentQuoteLineItem.Product2.ProductCode, Discount";

/**
 * Stage `lines`: every line of the quote with its entry, prices, selling model, its bundle root, its attributes
 * (code → value as the org stores it; `{}` for a line with none) and the names of the promotions on it. `unitPrice` is
 * the line's net unit price (what the customer pays per unit after adjustments; a bundle's included component reads
 * 0). `absent` names the planned lines not found ("line:<code>"); `shown` is what the page showed, screen door only;
 * `offered` is whether Browse Catalogs listed each product looked for (code → true, or false for "No results found"),
 * screen door only: the kit judges a disqualified product's "not offered" from it.
 */
export async function observeLines(
  run: Run,
  quoteId: string,
  door: Door,
  o: { absent?: string[]; shown?: Record<string, string | null>; offered?: Record<string, boolean> } = {},
): Promise<{ observation: Observation; rows: LineRow[] }> {
  const rows = await run.snap<LineRow>(Q.lines, `SELECT ${LINE_FIELDS} FROM QuoteLineItem WHERE QuoteId = '${quoteId}' ORDER BY CreatedDate`);
  const lineIds = rows.map((r) => r.Id);
  // By the lines' own Ids: on QuoteLineItemAttribute an IN over a relationship path (QuoteLineItem.Product2.ProductCode)
  // returned rows of other products; a filter on the record's own field does not.
  const none = "'000000000000000AAA'";
  const attrs = await run.snap<{ QuoteLineItemId: string; AttributeDefinition: { Code: string } | null; AttributeValue: string | null }>(
    Q.attributes,
    `SELECT QuoteLineItemId, QuoteLineItem.Product2.ProductCode, AttributeDefinition.Code, AttributeName, AttributeValue FROM QuoteLineItemAttribute WHERE QuoteLineItemId IN (${lineIds.length ? ids(lineIds) : none})`,
  );
  const adjs = await run.snap<{ QuoteLineItemId: string; AdjustmentSource: string | null; PriceAdjustmentCause: { Name: string } | null }>(
    Q.adjustments,
    `SELECT QuoteLineItemId, AdjustmentSource, AdjustmentType, AdjustmentValue, PriceAdjustmentCause.Name FROM QuoteLinePriceAdjustment WHERE QuoteLineItemId IN (${lineIds.length ? ids(lineIds) : none})`,
  );
  const lines: ObservedLine[] = rows.map((r) => ({
    code: r.Product2.ProductCode,
    name: r.Product2.Name,
    quantity: r.Quantity ?? null,
    entryId: r.PricebookEntryId ?? null,
    listPrice: r.ListPrice ?? null,
    unitPrice: r.NetUnitPrice ?? null,
    sellingModel: r.ProductSellingModel?.Name ?? null,
    parentCode: r.ParentQuoteLineItem?.Product2?.ProductCode ?? null,
    attributes: Object.fromEntries(attrs.filter((a) => a.QuoteLineItemId === r.Id && a.AttributeDefinition).map((a) => [a.AttributeDefinition!.Code, a.AttributeValue ?? null])),
    promotions: adjs.filter((a) => a.QuoteLineItemId === r.Id && a.AdjustmentSource === "Promotion").map((a) => a.PriceAdjustmentCause?.Name ?? "(unnamed)"),
    discountPct: r.Discount ?? null,
  }));
  const observation = run.observe({
    stage: "lines",
    door,
    at: new Date().toISOString(),
    queries: [Q.lines, Q.attributes, Q.adjustments],
    lines,
    ...(o.absent?.length ? { absent: o.absent } : {}),
    ...(o.shown && door === "ui" ? { shown: o.shown } : {}),
    ...(o.offered && door === "ui" && Object.keys(o.offered).length ? { offered: o.offered } : {}),
  });
  return { observation, rows };
}

/** Stage `price`: the quote's pricing status, grand total, how many lines carry a net unit price; the org's refusal, if any. */
export async function observePrice(run: Run, quoteId: string, door: Door, o: { refused?: string | null } = {}): Promise<Observation> {
  const q = one(await run.snap<QuoteRow & { QuoteLineItems?: unknown }>(Q.price, `SELECT ${QUOTE_FIELDS}, (SELECT Id, NetUnitPrice FROM QuoteLineItems) FROM Quote WHERE Id = '${quoteId}'`));
  const children = ((q as unknown as { QuoteLineItems?: { records?: { NetUnitPrice: number | null }[] } | null })?.QuoteLineItems?.records ?? []) as { NetUnitPrice: number | null }[];
  return run.observe({
    stage: "price",
    door,
    at: new Date().toISOString(),
    queries: [Q.price],
    price: { pricingStatus: q?.CalculationStatus ?? null, total: q?.GrandTotal ?? null, linesPriced: children.filter((c) => c.NetUnitPrice !== null && c.NetUnitPrice !== undefined).length, refused: o.refused ?? null },
  });
}
