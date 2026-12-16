// ══════════════════════════════════════════════════════════
// ── The price book a run is made in — who names it ─────────
// ══════════════════════════════════════════════════════════
//
// Three ways in: an Id from the caller, a NAME from the scenario, or the org's standard book. The second
// exists because an org that sells through named books may keep its standard book switched off — measured
// on two orgs, one each way — and a scenario cannot carry an Id, which is a fact about one org.
//
// Every refusal here happens while the context is being RESOLVED, which is before a run creates anything.
// The book names below are invented: a real one would be a fact about one org.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resolveTransactionContext } from "./context";
import { fakeOrg, json, openSession, type Handler } from "./test-support";

const q = (fragment: string, respond: () => Response): Handler => ({
  match: new RegExp(`/query\\?q=.*${fragment}`),
  method: "GET",
  respond,
});
const rows = (records: unknown[]) => () => json({ records, totalSize: records.length, done: true });

// `encodeURIComponent` turns a space into %20 and leaves the apostrophe alone; each matcher names the
// clause that makes its query the one it is.
const byId = (respond: () => Response) => q("Pricebook2%20WHERE%20Id", respond);
const byName = (respond: () => Response) => q("Pricebook2%20WHERE%20Name", respond);
const standard = (respond: () => Response) => q("IsStandard", respond);
const activeList = (names: string[]) => q("Pricebook2%20WHERE%20IsActive", rows(names.map((Name) => ({ Name }))));

/** A describe carrying one default record type — the resolver reads it for each of the three objects. */
const described = (sobject: string): Handler => ({
  match: new RegExp(`/sobjects/${sobject}/describe`),
  method: "GET",
  respond: () =>
    json({
      fields: [{ name: "Id", type: "id", custom: false }],
      recordTypeInfos: [
        { name: sobject, recordTypeId: `012${sobject.slice(0, 6)}`, available: true, defaultRecordTypeMapping: true, master: false },
      ],
    }),
});

/** Everything the resolver reads besides the price book. */
const org = (books: Handler[]): Handler[] => [
  described("Account"),
  described("Opportunity"),
  described("Quote"),
  q("OpportunityStage", rows([{ ApiName: "Qualification" }])),
  ...books,
];

const resolve = async (books: Handler[], input: Record<string, unknown>) => {
  const { fetchFn, calls } = fakeOrg(org(books));
  const { conn } = await openSession(fetchFn);
  return { calls, ctx: resolveTransactionContext(conn, { now: new Date(2026, 6, 29), ...input }) };
};

const NORTH_ID = "01s000000000001AAA";

test("price book — a scenario names its book, on an org with NO active standard book", async () => {
  const { ctx, calls } = await resolve(
    [byName(rows([{ Id: NORTH_ID, Name: "North Book", IsActive: true }])), standard(rows([]))],
    { pricebook: "North Book" },
  );
  const got = await ctx;
  assert.equal(got.pricebookId, NORTH_ID);
  assert.equal(got.pricebookName, "North Book");
  assert.match(got.resolvedFrom["Pricebook2Id"]!, /named by the scenario: "North Book"/);
  assert.equal(calls.some((c) => c.url.includes("IsStandard")), false, "a named book never asks for the standard one");
});

test("price book — a name no book carries is refused, with the books that could have been named", async () => {
  const { ctx } = await resolve([byName(rows([])), activeList(["East Book", "North Book"])], { pricebook: "Nort Book" });
  await assert.rejects(ctx, /names price book "Nort Book", and no price book has that name\. Active price books on this org: "East Book", "North Book"/);
});

test("price book — a named book that is not active is refused", async () => {
  const { ctx } = await resolve(
    [byName(rows([{ Id: NORTH_ID, Name: "North Book", IsActive: false }])), activeList(["East Book"])],
    { pricebook: "North Book" },
  );
  await assert.rejects(ctx, /the price book with that name is not active\. Active price books on this org: "East Book"/);
});

test("price book — two active books sharing the name are refused, never the first one", async () => {
  const { ctx } = await resolve(
    [
      byName(rows([{ Id: NORTH_ID, Name: "North Book", IsActive: true }, { Id: "01s000000000002AAA", Name: "North Book", IsActive: true }])),
      activeList(["North Book", "North Book"]),
    ],
    { pricebook: "North Book" },
  );
  await assert.rejects(ctx, /2 active price books share that name/);
});

test("price book — an apostrophe in the name is escaped in the query, not left to end the literal", async () => {
  const { ctx, calls } = await resolve(
    [byName(rows([{ Id: NORTH_ID, Name: "O'Hara Book", IsActive: true }]))],
    { pricebook: "O'Hara Book" },
  );
  assert.equal((await ctx).pricebookName, "O'Hara Book");
  assert.match(decodeURIComponent(calls.find((c) => c.url.includes("Pricebook2%20WHERE%20Name"))!.url), /WHERE Name = 'O\\'Hara Book'/);
});

test("price book — an Id AND a name that are one book go through, and say so", async () => {
  const { ctx } = await resolve([byId(rows([{ Name: "North Book" }]))], { pricebookId: NORTH_ID, pricebook: "North Book" });
  const got = await ctx;
  assert.equal(got.pricebookId, NORTH_ID);
  assert.match(got.resolvedFrom["Pricebook2Id"]!, /supplied by the caller: "North Book" — the book the scenario names/);
});

test("price book — an Id AND a name that are two books are refused, naming both", async () => {
  const { ctx } = await resolve([byId(rows([{ Name: "East Book" }]))], { pricebookId: NORTH_ID, pricebook: "North Book" });
  await assert.rejects(ctx, new RegExp(`given price book ${NORTH_ID} \\("East Book"\\) but the scenario names "North Book"`));
});

test("price book — an Id AND a name, the Id's name unreadable: refused, because unchecked is not agreed", async () => {
  const { ctx } = await resolve([byId(rows([]))], { pricebookId: NORTH_ID, pricebook: "North Book" });
  await assert.rejects(ctx, /could not be checked — the book's name is not readable by this user/);
});

test("price book — an Id AND a name, the read by Id failing: refused, naming the failure", async () => {
  const { ctx } = await resolve(
    [byId(() => json([{ errorCode: "INSUFFICIENT_ACCESS", message: "no access to Pricebook2" }], 403))],
    { pricebookId: NORTH_ID, pricebook: "North Book" },
  );
  await assert.rejects(ctx, /could not be checked — reading the book by Id failed/);
});

test("price book — an Id alone whose name is unreadable still goes through, as before", async () => {
  const { ctx } = await resolve([byId(rows([]))], { pricebookId: NORTH_ID });
  const got = await ctx;
  assert.equal(got.pricebookId, NORTH_ID);
  assert.match(got.resolvedFrom["Pricebook2Id"]!, /not readable by this user/);
});

test("price book — nothing named and no active standard book: the refusal says what to name", async () => {
  const { ctx } = await resolve([standard(rows([])), activeList(["East Book", "North Book"])], {});
  await assert.rejects(ctx, /no active standard Pricebook2 on this org[\s\S]*`context\.pricebook`\. Active price books on this org: "East Book", "North Book"/);
});

const listFails = q("Pricebook2%20WHERE%20IsActive", () => json([{ errorCode: "INSUFFICIENT_ACCESS", message: "no access to the list" }], 403));

test("price book — the list of books failing does not replace the reason a NAMED book was refused", async () => {
  const { ctx } = await resolve([byName(rows([{ Id: NORTH_ID, Name: "North Book", IsActive: false }])), listFails], { pricebook: "North Book" });
  await assert.rejects(ctx, (err: Error) => {
    assert.match(err.message, /names price book "North Book", and the price book with that name is not active/);
    assert.match(err.message, /The list of active price books could not be read/);
    assert.doesNotMatch(err.message, /no active price book at all/, "an unread list is not an empty one");
    return true;
  });
});

test("price book — the list of books failing does not replace the no-standard-book refusal or its hint", async () => {
  const { ctx } = await resolve([standard(rows([])), listFails], {});
  await assert.rejects(ctx, (err: Error) => {
    assert.match(err.message, /no active standard Pricebook2 on this org/);
    assert.match(err.message, /`context\.pricebook`/);
    assert.match(err.message, /The list of active price books could not be read/);
    assert.doesNotMatch(err.message, /no active price book at all/);
    return true;
  });
});

test("price book — nothing named and an active standard book: unchanged", async () => {
  const { ctx } = await resolve([standard(rows([{ Id: "01s000000000009AAA", Name: "Standard Book" }]))], {});
  const got = await ctx;
  assert.equal(got.pricebookId, "01s000000000009AAA");
  assert.match(got.resolvedFrom["Pricebook2Id"]!, /read: standard book "Standard Book"/);
});

// ══ the currency — never resolved, only stated, with who stated it ══

test("currency — none given: the context carries none and reports none", async () => {
  const { ctx } = await resolve([standard(rows([{ Id: "01s000000000009AAA", Name: "Standard Book" }]))], {});
  const got = await ctx;
  assert.equal(got.currency, undefined);
  assert.equal(got.currencyOrigin, undefined);
  assert.equal(got.resolvedFrom["CurrencyIsoCode"], undefined);
});

test("currency — the run header says whose currency it is; with no origin given it is the caller's", async () => {
  for (const [currencyOrigin, said] of [
    [undefined, /named by the caller: AAA/],
    ["caller", /named by the caller: AAA/],
    ["scenario", /named by the scenario: AAA/],
    ["sweep-selection", /from the sweep's selection: AAA/],
  ] as const) {
    const { ctx } = await resolve([standard(rows([{ Id: "01s000000000009AAA", Name: "Standard Book" }]))], {
      currency: "AAA",
      ...(currencyOrigin ? { currencyOrigin } : {}),
    });
    const got = await ctx;
    assert.equal(got.currency, "AAA");
    assert.equal(got.currencyOrigin, currencyOrigin ?? "caller");
    assert.match(got.resolvedFrom["CurrencyIsoCode"]!, said);
  }
});
