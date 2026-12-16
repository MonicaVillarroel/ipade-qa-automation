import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readAllRuns, cleanupOrder } from "@rlm/infra";
import { resolveTransactionContext } from "./context";
import { namingPolicy } from "./naming";
import { compareName,
  addressFromRow,
  addressLine,
  billingFields,
  createAccountAndOpportunity,
  createQuote,
  verifyAccountAndOpportunity,
  verifyQuote,
} from "./quote-chain";
import {
  createOk,
  fakeOrg,
  json,
  ledgerFor,
  openSession,
  PROFILE,
  type Handler,
} from "./test-support";

// ── the org's answers, shaped exactly as this org gave them (measured 2026-07-29) ──

const describeWith = (sobject: string, recordTypes: Array<[string, boolean]>): Handler => ({
  match: new RegExp(`/sobjects/${sobject}/describe`),
  method: "GET",
  respond: () =>
    json({
      fields: [{ name: "Id", type: "id", custom: false }],
      recordTypeInfos: [
        ...recordTypes.map(([name, isDefault]) => ({
          name,
          recordTypeId: `012${name.replace(/\W/g, "").slice(0, 6)}`,
          available: true,
          defaultRecordTypeMapping: isDefault,
          master: false,
        })),
        // Master is always present and must never be chosen.
        { name: "Master", recordTypeId: "012000000000000AAA", available: true, master: true },
      ],
    }),
});

const soql = (contains: string, records: unknown[]): Handler => ({
  match: new RegExp(`/query\\?q=.*${contains}`),
  method: "GET",
  respond: () => json({ records, totalSize: records.length, done: true }),
});

/** Everything `resolveTransactionContext` reads, answered as the engagement org answers it. */
function orgAnswers(extra: Handler[] = []): Handler[] {
  return [
    describeWith("Account", [["Account", true], ["Partner", false]]),
    describeWith("Opportunity", [["COM+RLM+Opportunity", true], ["Simple+Opportunity", false]]),
    describeWith("Quote", [["Standard+Quote", true]]),
    soql("OpportunityStage", [{ ApiName: "Qualification" }]),
    soql("Pricebook2", [{ Id: "01sSTD", Name: "Standard Price Book" }]),
    // `createQuote` re-applies the price book with a PATCH, because the platform accepts the field on
    // insert and stores the STANDARD book instead — measured on a live org, and it cost a whole price
    // book being untestable. A fake with no PATCH handler turns that correction into a 404, and the
    // failure then reads as a defect in the step rather than as a gap in the fixture.
    {
      match: /\/sobjects\/Quote\//,
      method: "PATCH",
      respond: () => new Response(null, { status: 204 }),
    },
    ...extra,
  ];
}

const naming = namingPolicy("Test_XX");

// ══ resolve — every fact read, and its provenance recorded ══

test("resolve — record type is the org's DEFAULT, never Master, never the first row", async () => {
  const { fetchFn } = fakeOrg(orgAnswers());
  const { conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29) });

  assert.equal(ctx.opportunityRecordTypeId, "012COMRLM");
  assert.match(ctx.resolvedFrom["Opportunity.RecordTypeId"]!, /org default "COM\+RLM\+Opportunity"/);
  assert.notEqual(ctx.accountRecordTypeId, "012000000000000AAA", "Master is not a business record type");
});

test("resolve — a book supplied by Id arrives WITH its name, which is what a UI step picks it by", async () => {
  // Measured on the first server-side UI sweep: each unit was handed its book by Id, the name was never read,
  // and the Opportunity form's Price Book was left empty on every unit.
  const answers = orgAnswers().map((h) => (String(h.match).includes("Pricebook2") ? soql("Pricebook2", [{ Name: "Partner Book" }]) : h));
  const { fetchFn, calls } = fakeOrg(answers);
  const { conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { pricebookId: "01sOTHERBOOK00000A", now: new Date(2026, 6, 29) });
  assert.equal(ctx.pricebookId, "01sOTHERBOOK00000A");
  assert.equal(ctx.pricebookName, "Partner Book");
  assert.match(ctx.resolvedFrom["Pricebook2Id"]!, /supplied by the caller: "Partner Book"/);
  assert.match(decodeURIComponent(calls.find((c) => c.url.includes("Pricebook2"))!.url), /WHERE Id = '01sOTHERBOOK00000A'/);
  await assert.rejects(resolveTransactionContext(conn, { pricebookId: "x' OR Name != '", now: new Date() }), /not a Pricebook2 Id/);
});

test("resolve — the stage is the first ACTIVE, NOT-CLOSED stage by SortOrder", async () => {
  const { fetchFn, calls } = fakeOrg(orgAnswers());
  const { conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29) });

  assert.equal(ctx.stageName, "Qualification");
  const q = decodeURIComponent(calls.find((c) => c.url.includes("OpportunityStage"))!.url);
  assert.match(q, /IsActive = true AND IsClosed = false/);
  assert.match(q, /ORDER BY SortOrder/);
});

test("resolve — CloseDate is a plain ISO calendar date, offset from the injected clock", async () => {
  const { fetchFn } = fakeOrg(orgAnswers());
  const { conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29), closeInDays: 3 });
  assert.equal(ctx.closeDate, "2026-08-01");
});

// The measured + stated decision. Two independent sources said this field is not part of the
// flow: every quote on the org has it null, and the build author said "do not touch it".
test("resolve — SalesTransactionTypeId is OMITTED, and not even queried, unless named", async () => {
  const { fetchFn, calls } = fakeOrg(orgAnswers());
  const { conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29) });

  assert.equal(ctx.salesTransactionTypeId, undefined);
  assert.match(ctx.resolvedFrom["Quote.SalesTransactionTypeId"]!, /omitted/);
  assert.equal(
    calls.filter((c) => c.url.includes("SalesTransactionType")).length,
    0,
    "an API call to decide a field we will not send is a call spent for nothing",
  );
});

test("resolve — a NAMED transaction type is resolved, and an unknown one names the choices", async () => {
  const types = soql("SalesTransactionType", [
    { Id: "1ChA", Name: "COM_Default" },
    { Id: "1ChB", Name: "Work_Order_Estimate" },
  ]);
  const { fetchFn } = fakeOrg(orgAnswers([types]));
  const { conn } = await openSession(fetchFn);

  const ctx = await resolveTransactionContext(conn, {
    now: new Date(2026, 6, 29),
    salesTransactionType: "COM_Default",
  });
  assert.equal(ctx.salesTransactionTypeId, "1ChA");

  await assert.rejects(
    () =>
      resolveTransactionContext(conn, {
        now: new Date(2026, 6, 29),
        salesTransactionType: "Nope",
      }),
    /no SalesTransactionType named "Nope".*COM_Default.*Work_Order_Estimate/s,
  );
});

test("resolve — the record type travels by NAME too, with everything offered, for the UI chooser", async () => {
  const { fetchFn } = fakeOrg(orgAnswers());
  const { conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, {
    now: new Date(2026, 6, 29),
    opportunityRecordType: "Simple+Opportunity",
  });
  // The NON-default one — the case where accepting a chooser's pre-selection created the wrong type.
  assert.deepEqual(ctx.recordTypes?.Opportunity, {
    id: "012Simple",
    name: "Simple+Opportunity",
    offered: ["COM+RLM+Opportunity", "Simple+Opportunity"],
  });
  assert.equal(ctx.opportunityRecordTypeId, ctx.recordTypes?.Opportunity?.id);
  assert.ok(!ctx.recordTypes?.Opportunity?.offered.includes("Master"), "Master is never offered");
});

test("resolve — a named record type that does not exist lists what the org offers", async () => {
  const { fetchFn } = fakeOrg(orgAnswers());
  const { conn } = await openSession(fetchFn);
  await assert.rejects(
    () => resolveTransactionContext(conn, { opportunityRecordType: "Enterprise Deal" }),
    /no available record type named "Enterprise Deal".*COM\+RLM\+Opportunity/s,
  );
});

test("resolve — an org with no open stage refuses instead of creating an unusable Opportunity", async () => {
  const { fetchFn } = fakeOrg([
    describeWith("Account", [["Account", true]]),
    describeWith("Opportunity", [["Std", true]]),
    describeWith("Quote", [["Std", true]]),
    soql("OpportunityStage", []),
    soql("Pricebook2", [{ Id: "01sSTD", Name: "Standard" }]),
  ]);
  const { conn } = await openSession(fetchFn);
  await assert.rejects(() => resolveTransactionContext(conn), /no active, open OpportunityStage/);
});

// ══ create — the chain, and the trail it leaves ══

async function chainFixture(extra: Handler[] = []) {
  const { file, ledger } = ledgerFor("run-chain");
  const { fetchFn, calls } = fakeOrg([
    ...orgAnswers(extra),
    createOk("Account", "001ACC"),
    createOk("Opportunity", "006OPP"),
    createOk("Quote", "0Q0QTE"),
  ]);
  const { session, conn } = await openSession(fetchFn, PROFILE, ledger);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29) });
  return { session, ctx, calls, file };
}

/** Steps 1 and 2 back to back — what a full run does, through the two separate entry points. */
async function runSteps12(session: Awaited<ReturnType<typeof openSession>>["session"], ctx: Parameters<typeof createQuote>[1]["ctx"], now: Date, quoteFields?: Record<string, unknown>) {
  const made = await createAccountAndOpportunity(session, { ctx, naming, runShort: "ab12cd", now, method: "API" });
  const quote = await createQuote(session, {
    ctx,
    naming,
    runShort: "ab12cd",
    now,
    method: "API",
    opportunityId: made.opportunityId,
    ...(quoteFields ? { quoteFields } : {}),
  });
  return { ...made, ...quote };
}

test("steps 1-2 — parents before children, and every id is in the ledger as it is returned", async () => {
  const { session, ctx, calls, file } = await chainFixture();

  const chain = await runSteps12(session, ctx, new Date(2026, 6, 29, 14, 5));

  assert.equal(chain.accountId, "001ACC");
  assert.equal(chain.opportunityId, "006OPP");
  assert.equal(chain.quoteId, "0Q0QTE");
  // The record kind left the name on 2026-07-29, so all three of a run's records share one — the
  // accepted consequence of that, asserted here rather than left to be discovered. They are always
  // created together, so the name identifies the RUN and the object type distinguishes the record.
  const RUN_NAME = "Test_XX_A_0729_140500_ab12cd";
  assert.equal(chain.names.account, RUN_NAME);
  assert.equal(chain.names.opportunity, RUN_NAME);
  assert.equal(chain.name, RUN_NAME);

  assert.deepEqual(
    calls.filter((c) => c.method === "POST").map((c) => c.url.split("/sobjects/")[1]),
    ["Account", "Opportunity", "Quote"],
    "a child is never created before the parent it points at",
  );

  // Reversed creation order IS a valid delete order — the whole reason cleanup needs no schema.
  assert.deepEqual(
    cleanupOrder(file, "run-chain").map((r) => r.sobject),
    ["Quote", "Opportunity", "Account"],
  );
  const recorded = readAllRuns(file).get("run-chain")!;
  assert.equal(recorded.length, 3);
  assert.equal(recorded[0]!.fields["Name"], RUN_NAME);
});

test("step 1 — the Opportunity carries the account, the stage, the close date AND a price book", async () => {
  const { session, ctx, calls } = await chainFixture();
  await createAccountAndOpportunity(session, { ctx, naming, runShort: "ab12cd", now: new Date(2026, 6, 29), method: "API" });

  const opp = calls.find((c) => c.method === "POST" && c.url.endsWith("/Opportunity"))!.body!;
  assert.equal(opp["AccountId"], "001ACC");
  assert.equal(opp["StageName"], "Qualification");
  assert.equal(opp["CloseDate"], "2026-08-28");
  assert.equal(opp["Pricebook2Id"], "01sSTD", "set explicitly — a defaulted field is not a chosen one");
  assert.equal(opp["RecordTypeId"], "012COMRLM");
});

// The author's instruction, and the data agrees: this field is not part of the flow.
test("step 2 — the Quote is sent WITHOUT SalesTransactionTypeId, and linked to the Opportunity", async () => {
  const { session, ctx, calls } = await chainFixture();
  await runSteps12(session, ctx, new Date(2026, 6, 29));

  const quote = calls.find((c) => c.method === "POST" && c.url.endsWith("/Quote"))!.body!;
  assert.equal(quote["OpportunityId"], "006OPP");
  assert.equal(quote["Pricebook2Id"], "01sSTD");
  assert.equal("SalesTransactionTypeId" in quote, false);
  // And nothing creates an OpportunityLineItem: products reach the Opportunity through Sync only.
  assert.equal(
    calls.filter((c) => c.url.includes("OpportunityLineItem")).length,
    0,
    "products are never configured on the Opportunity",
  );
});

// How a Zone B field reaches the record without the base ever naming it.
test("step 2 — caller-supplied quote fields are merged, so a client field needs no base change", async () => {
  const { session, ctx, calls } = await chainFixture();
  await runSteps12(session, ctx, new Date(2026, 6, 29), {
    Contract_Term__c: "24",
    ExpirationDate: "2027-07-29",
  });
  const quote = calls.find((c) => c.method === "POST" && c.url.endsWith("/Quote"))!.body!;
  assert.equal(quote["Contract_Term__c"], "24");
  assert.equal(quote["ExpirationDate"], "2027-07-29");
});

// ══ verify — read the org back, never trust the ids we sent ══

// ══════════════════════════════════════════════════════════
// ── Currency, and the price book the insert does not keep ──
// ══════════════════════════════════════════════════════════
//
// `XTS` is the ISO 4217 code RESERVED for testing, chosen on purpose: a real currency here would read
// as a fact about some org's configuration, and this is a fact about the field being sent.

test("step 2 — a currency in the context reaches BOTH the Opportunity and the Quote", async () => {
  // Both, because the quote inherits the deal's currency and the platform validates the pair — setting
  // it in one place only moves the same failure one step later.
  const { file, ledger } = ledgerFor("run-currency");
  const { fetchFn, calls } = fakeOrg([
    ...orgAnswers(),
    createOk("Account", "001ACC"),
    createOk("Opportunity", "006OPP"),
    createOk("Quote", "0Q0QTE"),
  ]);
  const { session, conn } = await openSession(fetchFn, PROFILE, ledger);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29), currency: "XTS" });
  await runSteps12(session, ctx, new Date(2026, 6, 29));

  const opp = calls.find((c) => c.method === "POST" && c.url.endsWith("/Opportunity"))!.body!;
  const quote = calls.find((c) => c.method === "POST" && c.url.endsWith("/Quote"))!.body!;
  assert.equal(opp["CurrencyIsoCode"], "XTS");
  assert.equal(quote["CurrencyIsoCode"], "XTS");
  assert.ok(file);
});

test("step 2 — with NO currency in the context the field is not sent at all", async () => {
  // The negative half, and it is the one that matters for an org with a single currency: sending
  // `CurrencyIsoCode` to an org that has multi-currency disabled is an error, so absent must mean
  // absent rather than a default this base invented.
  const { session, ctx, calls } = await chainFixture();
  await runSteps12(session, ctx, new Date(2026, 6, 29));
  const opp = calls.find((c) => c.method === "POST" && c.url.endsWith("/Opportunity"))!.body!;
  const quote = calls.find((c) => c.method === "POST" && c.url.endsWith("/Quote"))!.body!;
  assert.equal("CurrencyIsoCode" in opp, false);
  assert.equal("CurrencyIsoCode" in quote, false);
});

/**
 * An org that derives the deal's currency from its ACCOUNT, as one measured org does with a before-save
 * automation: the Opportunity takes the Account's currency whatever the insert said, the Quote takes the
 * Opportunity's, and a line whose entry is in another currency is refused with the platform's own words.
 * The Account takes `ORG_DEFAULT` unless the insert names one — the form default that caused the defect.
 */
function currencyFromAccountOrg(entryCurrency: string) {
  const ORG_DEFAULT = "XXX";
  const held: Record<string, string> = {};
  let calls: Array<{ body?: Record<string, unknown> }> = [];
  const sent = () => calls.at(-1)?.body ?? {};
  const created = (sobject: string, id: string, currency: () => string): Handler => ({
    match: new RegExp(`/sobjects/${sobject}$`),
    method: "POST",
    respond: () => {
      held[sobject] = currency();
      return json({ id, success: true }, 201);
    },
  });
  const org = fakeOrg([
    ...orgAnswers(),
    created("Account", "001ACC", () => String(sent()["CurrencyIsoCode"] ?? ORG_DEFAULT)),
    created("Opportunity", "006OPP", () => held["Account"]!),
    created("Quote", "0Q0QTE", () => held["Opportunity"]!),
    {
      match: /\/sobjects\/QuoteLineItem$/,
      method: "POST",
      respond: () =>
        held["Quote"] === entryCurrency
          ? json({ id: "0QLLINE", success: true }, 201)
          : json([{ errorCode: "FIELD_INTEGRITY_EXCEPTION", message: "The price book entry currency code is different than the one assigned to the Quote." }], 400),
    },
    { match: /\/sobjects\/Account\/001ACC\?fields=/, method: "GET", respond: () => json({ Name: "A" }) },
    {
      match: /\/sobjects\/Opportunity\/006OPP\?fields=/,
      method: "GET",
      respond: () => json({ Name: "O", AccountId: "001ACC", Pricebook2Id: "01sSTD", RecordTypeId: "012COMRLM", CurrencyIsoCode: held["Opportunity"] }),
    },
    {
      match: /\/sobjects\/Quote\/0Q0QTE\?fields=/,
      method: "GET",
      respond: () => json({ Name: "Q", OpportunityId: "006OPP", Pricebook2Id: "01sSTD", Status: "Draft", CurrencyIsoCode: held["Quote"] }),
    },
  ]);
  calls = org.calls;
  return { ...org, held };
}

test("a currency set on the run reaches the Opportunity and the Quote even where the org copies it from the Account — and the line inserts", async () => {
  // The multi-currency bulk sweep defect: the Opportunity was sent the run's currency, an org automation replaced it with
  // the Account's form default, the Quote inherited that, and the line step was refused.
  const { fetchFn, held } = currencyFromAccountOrg("XTS");
  const { session, conn } = await openSession(fetchFn, PROFILE, ledgerFor("run-ccy-account").ledger);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29), currency: "XTS" });
  const now = new Date(2026, 6, 29);
  const made = await createAccountAndOpportunity(session, { ctx, naming, runShort: "ab12cd", now, method: "API" });
  const quote = await createQuote(session, { ctx, naming, runShort: "ab12cd", now, method: "API", opportunityId: made.opportunityId });

  assert.deepEqual(held, { Account: "XTS", Opportunity: "XTS", Quote: "XTS" }, "every record of the run is in its currency");
  const lineId = await session.create("QuoteLineItem", { QuoteId: quote.quoteId, PricebookEntryId: "01uENTRY", Quantity: 1 });
  assert.equal(lineId, "0QLLINE", "and the line the defect could not insert goes in");

  const checks = [...(await verifyAccountAndOpportunity(session, made, ctx)), ...(await verifyQuote(session, quote, made.opportunityId))];
  assert.deepEqual(
    checks.filter((c) => /currency/.test(c.what)).map((c) => [c.what, c.status, c.actual]),
    [["Opportunity currency", "PASS", "XTS"], ["Quote currency", "PASS", "XTS"]],
  );
});

test("NEGATIVE: an org that keeps another currency on the deal FAILS at step 1, naming it — not three steps later", async () => {
  // The org is the authority on what it kept. Here the automation is fed an Account the tool did not set (the
  // old payload), so the deal lands in the default — and the run must say so where it happened.
  const { fetchFn } = currencyFromAccountOrg("XTS");
  const { session, conn } = await openSession(fetchFn, PROFILE, ledgerFor("run-ccy-neg").ledger);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29), currency: "XTS" });
  const { currency: _notSent, ...withoutCurrency } = ctx;
  const made = await createAccountAndOpportunity(session, { ctx: withoutCurrency, naming, runShort: "ab12cd", now: new Date(2026, 6, 29), method: "API" });

  const row = (await verifyAccountAndOpportunity(session, made, ctx)).find((c) => c.what === "Opportunity currency")!;
  assert.equal(row.status, "FAIL");
  assert.equal(row.expected, "XTS");
  assert.equal(row.actual, "XXX", "the currency the ORG kept, read back");
});

test("no currency on the run → no currency is read or reported (a single-currency org has no such field)", async () => {
  const { session, ctx, calls } = await chainFixture([
    { match: /\/sobjects\/Account\/001ACC\?fields=/, method: "GET", respond: () => json({ Name: "A" }) },
    { match: /\/sobjects\/Opportunity\/006OPP\?fields=/, method: "GET", respond: () => json({ Name: "O", AccountId: "001ACC", Pricebook2Id: "01sSTD" }) },
  ]);
  const made = await createAccountAndOpportunity(session, { ctx, naming, runShort: "ab12cd", now: new Date(2026, 6, 29), method: "API" });
  const account = calls.find((c) => c.method === "POST" && c.url.endsWith("/Account"))!.body!;
  assert.equal("CurrencyIsoCode" in account, false);
  const rows = await verifyAccountAndOpportunity(session, made, ctx);
  assert.equal(rows.some((c) => /currency/.test(c.what)), false);
  assert.equal(calls.some((c) => c.url.includes("CurrencyIsoCode")), false);
});

test("step 2 — the price book is re-applied by PATCH when the insert did not keep it", async () => {
  // The measured platform behaviour: `Quote.Pricebook2Id` is accepted on insert and the created record
  // comes back carrying the STANDARD book. Here the read-back answers with another book, which is what
  // that looks like from the tool's side.
  const { session, ctx, calls } = await chainFixture([
    readBack("Quote", "0Q0QTE", { Pricebook2Id: "01sOTHER" }),
  ]);
  await runSteps12(session, ctx, new Date(2026, 6, 29));

  const patch = calls.find((c) => c.method === "PATCH" && c.url.includes("/Quote/0Q0QTE"));
  assert.ok(patch, "a quote that came back on the wrong book must be corrected");
  assert.equal(patch!.body!["Pricebook2Id"], "01sSTD", "and corrected to the book the context resolved");
});

test("step 2 — and NOT re-applied when the insert did keep it", async () => {
  // The positive control, and it is the half that makes the correction honest rather than a blind second
  // write: an unconditional PATCH would hide whether the platform ever honours the insert, so the day it
  // starts we would never learn. This test fails if the write becomes unconditional.
  const { session, ctx, calls } = await chainFixture([
    readBack("Quote", "0Q0QTE", { Pricebook2Id: "01sSTD" }),
  ]);
  await runSteps12(session, ctx, new Date(2026, 6, 29));

  assert.equal(
    calls.filter((c) => c.method === "PATCH" && c.url.includes("/Quote/0Q0QTE")).length,
    0,
    "the insert was honoured, so there is nothing to correct",
  );
});

const readBack = (sobject: string, id: string, row: Record<string, unknown>): Handler => ({
  match: new RegExp(`/sobjects/${sobject}/${id}\\?fields=`),
  method: "GET",
  respond: () => json(row),
});

test("verify — a correctly related chain passes every check the document asks for", async () => {
  const made = { accountId: "001ACC", opportunityId: "006OPP", names: { account: "A", opportunity: "O" } };
  const quote = { quoteId: "0Q0QTE", name: "Q" };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Account", "001ACC", { Name: "A" }),
    readBack("Opportunity", "006OPP", {
      Name: "O",
      AccountId: "001ACC",
      Pricebook2Id: "01sSTD",
      StageName: "Qualification",
      RecordTypeId: "012COMRLM",
    }),
    readBack("Quote", "0Q0QTE", {
      Name: "Q",
      OpportunityId: "006OPP",
      Pricebook2Id: "01sSTD",
      Status: "Draft",
      SalesTransactionTypeId: null,
    }),
  ]);
  const { session, conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29) });

  const checks = [
    ...(await verifyAccountAndOpportunity(session, made, ctx)),
    ...(await verifyQuote(session, quote, made.opportunityId)),
  ];
  assert.equal(checks.filter((c) => c.status === "FAIL").length, 0);
  assert.equal(checks.find((c) => c.what === "Quote status at creation")!.status, "INFO");
  // ONE price-book row now, and it reports the book by NAME. The pair it replaced said "any | <id>"
  // and then compared the same id again — one event reported twice.
  const book = checks.find((c) => c.what === "Opportunity price book")!;
  assert.equal(book.status, "PASS");
  assert.equal(book.actual, "Standard Price Book", "a business reader gets the name, not an 18-char key");
  assert.equal(
    checks.some((c) => c.what === "Opportunity has a Price Book"),
    false,
    "the weaker row is gone — an Opportunity with no book fails the remaining one instead",
  );
  // The rows this run TYPED are marked, so the report can LIST them as facts rather than assert them.
  assert.deepEqual(
    checks.filter((c) => c.decidedBy === "test").map((c) => c.what),
    ["Account", "Opportunity", "Quote"],
  );
});

// The check that earns its keep: a create can return 201 while the relationship is wrong.
test("verify — a Quote pointing at the WRONG Opportunity fails, with both values shown", async () => {
  const made = { accountId: "001ACC", opportunityId: "006OPP", names: { account: "A", opportunity: "O" } };
  const quote = { quoteId: "0Q0QTE", name: "Q" };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Account", "001ACC", { Name: "A" }),
    readBack("Opportunity", "006OPP", {
      Name: "O",
      AccountId: "001ACC",
      Pricebook2Id: "01sSTD",
      RecordTypeId: "012COMRLM",
    }),
    readBack("Quote", "0Q0QTE", {
      Name: "Q",
      OpportunityId: "006OTHER",
      Pricebook2Id: "01sSTD",
      Status: "Draft",
    }),
  ]);
  const { session, conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29) });

  const checks = [
    ...(await verifyAccountAndOpportunity(session, made, ctx)),
    ...(await verifyQuote(session, quote, made.opportunityId)),
  ];
  const failed = checks.filter((c) => c.status === "FAIL");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.what, "Quote is on the Opportunity");
  // A lookup is compared by ID and reported by NAME — but only while the ids AGREE, because then the
  // name is known to be the linked record name. On a mismatch the name would be a false statement, so
  // the row prints the ID somebody has to go and look at. It gets MORE diagnostic when it fails.
  assert.equal(failed[0]!.expected, "O", "the record we meant, named");
  assert.match(failed[0]!.actual ?? "", /a different record \(006OTHER\)/);
});

test("verify — NEGATIVE CONTROL: an Opportunity on a different record type FAILS, naming the one asked for", async () => {
  const made = { accountId: "001ACC", opportunityId: "006OPP", names: { account: "A", opportunity: "O" } };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Account", "001ACC", { Name: "A" }),
    // The org DEFAULT stored while the scenario named the other type — the UI door's old behaviour.
    readBack("Opportunity", "006OPP", {
      Name: "O",
      AccountId: "001ACC",
      Pricebook2Id: "01sSTD",
      RecordTypeId: "012COMRLM",
    }),
  ]);
  const { session, conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, {
    now: new Date(2026, 6, 29),
    opportunityRecordType: "Simple+Opportunity",
  });

  const row = (await verifyAccountAndOpportunity(session, made, ctx)).find(
    (c) => c.what === "Opportunity record type",
  )!;
  assert.equal(row.status, "FAIL");
  assert.equal(row.expected, "Simple+Opportunity");
  assert.match(row.actual ?? "", /a different record \(012COMRLM\)/);
});

test("verify — an Opportunity with NO price book fails the document's own step-1 check", async () => {
  const made = { accountId: "001ACC", opportunityId: "006OPP", names: { account: "A", opportunity: "O" } };
  const quote = { quoteId: "0Q0QTE", name: "Q" };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Account", "001ACC", { Name: "A" }),
    readBack("Opportunity", "006OPP", { Name: "O", AccountId: "001ACC", Pricebook2Id: null }),
    readBack("Quote", "0Q0QTE", { Name: "Q", OpportunityId: "006OPP", Pricebook2Id: null, Status: "Draft" }),
  ]);
  const { session, conn } = await openSession(fetchFn);
  const ctx = await resolveTransactionContext(conn, { now: new Date(2026, 6, 29) });

  const checks = [
    ...(await verifyAccountAndOpportunity(session, made, ctx)),
    ...(await verifyQuote(session, quote, made.opportunityId)),
  ];
  // The two rows folded into one, and no coverage moved: a null book fails the remaining row on
  // "not linked", which says more than the old "expected: any" ever did.
  const book = checks.find((c) => c.what === "Opportunity price book")!;
  assert.equal(book.status, "FAIL", "a null price book is the silent failure this step exists to catch");
  assert.equal(book.actual, "not linked");
  assert.equal(book.expected, "Standard Price Book", "and it still names the book that was asked for");
});

// ══════════════════════════════════════════════════════════
// ── The quote's own address — not the site addresses ──────
// ══════════════════════════════════════════════════════════

// The fixtures name their columns for the RECIPIENT object, so a row headed for an Account's Billing*
// fields has to be mapped. One mapping, one place — the reason this is a function and not a spread.
test("addressFromRow — reads the fixtures' Service* columns and the plain ones alike", () => {
  const fromFixture = addressFromRow({
    Name: "Example HQ",
    ServiceStreet: "123 E Main St",
    ServiceCity: "Phoenix",
    ServiceState: "AZ",
    ServicePostalCode: "85004",
    ServiceCountry: "US",
  });
  assert.deepEqual(fromFixture, {
    street: "123 E Main St",
    city: "Phoenix",
    state: "AZ",
    postalCode: "85004",
    country: "US",
  });

  // A UI that sends {street, city} needs no adapter of its own.
  assert.deepEqual(addressFromRow({ street: "1 Market St", city: "SF" }), {
    street: "1 Market St",
    city: "SF",
  });
  // And a read of an org record, whose fields are already Billing*.
  assert.deepEqual(addressFromRow({ BillingStreet: "9 A Rd", BillingCity: "Tempe" }), {
    street: "9 A Rd",
    city: "Tempe",
  });
});

// An empty result must be `undefined`, not `{}`: an object with no parts would let a run report that
// it bound the quote to an address while having sent five nulls.
test("addressFromRow — a row with no address parts is undefined, never an empty address", () => {
  assert.equal(addressFromRow({ Name: "no address here" }), undefined);
  assert.equal(addressFromRow({ ServiceStreet: "   " }), undefined, "whitespace is not a street");
  assert.equal(addressFromRow(undefined), undefined);
});

test("billingFields — only the parts that exist, so a partial fixture sends no nulls", () => {
  assert.deepEqual(billingFields({ street: "1 A St", city: "Phoenix" }), {
    BillingStreet: "1 A St",
    BillingCity: "Phoenix",
  });
  assert.deepEqual(billingFields({}), {}, "nothing given, nothing written");
});

// The report prints this line, so its punctuation is output, not cosmetics: a fixture with no country
// used to be the case that produced a trailing comma.
test("addressLine — postal order, and no dangling separators when a part is missing", () => {
  assert.equal(
    addressLine({ street: "123 E Main St", city: "Phoenix", state: "AZ", postalCode: "85004", country: "US" }),
    "123 E Main St, Phoenix, AZ 85004, US",
  );
  assert.equal(addressLine({ street: "123 E Main St", city: "Phoenix" }), "123 E Main St, Phoenix");
  assert.equal(addressLine({ city: "Phoenix", state: "AZ" }), "Phoenix, AZ");
  assert.equal(addressLine(undefined), "");
});

// ══════════════════════════════════════════════════════════
// ── One fact, one row — the folds, and what they must NOT drop ──
// ══════════════════════════════════════════════════════════

test("step 2 — the address row CARRIES how it arrived, instead of a second row saying it", () => {
  // Two rows about one field meant a reader met the same address twice, the second time as a sentence
  // with no value in it. The provenance is the part that could change under us — the day the platform
  // stops copying the Account's address, this is what says so — so it is a parenthetical on the value.
  const made = {
    quoteId: "0Q0QTE",
    name: "Q",
    address: { value: { street: "1 Example Way", city: "Springfield" }, how: "set" as const },
  };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Opportunity", "006OPP", { Name: "O", Pricebook2Id: "01sSTD" }),
    readBack("Quote", "0Q0QTE", {
      Name: "Q",
      OpportunityId: "006OPP",
      Pricebook2Id: "01sSTD",
      Status: "Draft",
      BillingStreet: "1 Example Way",
      BillingCity: "Springfield",
    }),
  ]);
  return openSession(fetchFn)
    .then(({ session }) => verifyQuote(session, made, "006OPP"))
    .then((checks) => {
      const addr = checks.find((c) => c.what === "Quote address")!;
      assert.equal(addr.status, "PASS");
      assert.match(addr.actual ?? "", /1 Example Way/);
      assert.match(addr.actual ?? "", /set by the test — the platform did not copy/);
      assert.equal(
        checks.some((c) => c.what === "Quote address arrived by"),
        false,
        "one field, one row",
      );
    });
});

test("step 2 — `price book applied by` is SILENT on the ordinary path", () => {
  // A row saying "the create itself" on every run for ever confirms that nothing unusual happened,
  // which is not what a row is for.
  const made = { quoteId: "0Q0QTE", name: "Q", pricebookAppliedBy: "the create itself" as const };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Opportunity", "006OPP", { Name: "O", Pricebook2Id: "01sSTD" }),
    readBack("Quote", "0Q0QTE", { Name: "Q", OpportunityId: "006OPP", Pricebook2Id: "01sSTD", Status: "Draft" }),
  ]);
  return openSession(fetchFn)
    .then(({ session }) => verifyQuote(session, made, "006OPP"))
    .then((checks) => {
      assert.equal(checks.some((c) => c.what === "Quote price book applied by"), false);
    });
});

test("step 2 — and it SPEAKS when the platform needed a second call", () => {
  // The anomaly it exists to name: the platform accepts `Pricebook2Id` on insert and stores another
  // book, so the quote was briefly on the wrong one and the tool corrected it. A reader needs that.
  const made = {
    quoteId: "0Q0QTE",
    name: "Q",
    pricebookAppliedBy: "a second call, because the insert did not keep it" as const,
  };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Opportunity", "006OPP", { Name: "O", Pricebook2Id: "01sSTD" }),
    readBack("Quote", "0Q0QTE", { Name: "Q", OpportunityId: "006OPP", Pricebook2Id: "01sSTD", Status: "Draft" }),
  ]);
  return openSession(fetchFn)
    .then(({ session }) => verifyQuote(session, made, "006OPP"))
    .then((checks) => {
      const row = checks.find((c) => c.what === "Quote price book applied by")!;
      assert.equal(row.status, "INFO", "an anomaly worth printing is not a failure");
      assert.match(row.actual ?? "", /the insert did not keep it/);
    });
});

// ══ A name the org DECORATES is still our record; a name it REPLACES is not ══
//
// Measured on a real org: automation rewrote every Opportunity to `Oppty-{our name}--{record type}-{date}`,
// and strict equality failed a record created exactly as asked.

test("compareName — the org kept our run-unique name inside its own convention: PASS, and the row says so", () => {
  const c = compareName("1", "Opportunity", "TQA_A_Q1L_0925_130252_13cec4", "Oppty-TQA_A_Q1L_0925_130252_13cec4--Direct Sales-9/25/2026");
  assert.equal(c.status, "PASS");
  assert.match(c.what, /naming rule kept our name/);
  assert.equal(c.actual, "Oppty-TQA_A_Q1L_0925_130252_13cec4--Direct Sales-9/25/2026", "what the org stored stays visible");
});

test("compareName — NEGATIVE CONTROL: a name replaced outright still FAILS — our stamp is gone", () => {
  assert.equal(compareName("1", "Opportunity", "TQA_A_Q1L_0925_130252_13cec4", "Oppty-Direct Sales-9/25/2026").status, "FAIL");
  assert.equal(compareName("1", "Opportunity", "TQA_A_Q1L_0925_130252_13cec4", null).status, "FAIL");
});

test("compareName — an exact read-back is the plain PASS (positive control)", () => {
  const c = compareName("1", "Account", "TQA_A", "TQA_A");
  assert.equal(c.status, "PASS");
  assert.equal(c.what, "Account");
});

test("step 2 — an Opportunity with NO price book is INFO, not a mismatch against nothing", () => {
  // Measured: on an org whose page offers no Price Book field the UI door leaves the Opportunity's unset and
  // the book is chosen on the Quote. Comparing the Quote's book against `null` failed the run over a state
  // the org's own configuration produced. Step 1 owns the Opportunity's book; this row says what happened.
  const made = { quoteId: "0Q0QTE", name: "Q" };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Opportunity", "006OPP", { Name: "O", Pricebook2Id: null }),
    readBack("Quote", "0Q0QTE", { Name: "Q", OpportunityId: "006OPP", Pricebook2Id: "01sSTD", Status: "Draft" }),
  ]);
  return openSession(fetchFn)
    .then(({ session }) => verifyQuote(session, made, "006OPP"))
    .then((checks) => {
      const row = checks.find((c) => c.what === "Quote price book matches the Opportunity's")!;
      assert.equal(row.status, "INFO");
      assert.match(row.actual ?? "", /carries no price book; the Quote's is 01sSTD/);
    });
});

test("step 2 — a DIFFERENT price book on each side still fails", () => {
  const made = { quoteId: "0Q0QTE", name: "Q" };
  const { fetchFn } = fakeOrg([
    ...orgAnswers(),
    readBack("Opportunity", "006OPP", { Name: "O", Pricebook2Id: "01sOTHER" }),
    readBack("Quote", "0Q0QTE", { Name: "Q", OpportunityId: "006OPP", Pricebook2Id: "01sSTD", Status: "Draft" }),
  ]);
  return openSession(fetchFn)
    .then(({ session }) => verifyQuote(session, made, "006OPP"))
    .then((checks) => {
      assert.equal(checks.find((c) => c.what === "Quote price book matches the Opportunity's")!.status, "FAIL");
    });
});
