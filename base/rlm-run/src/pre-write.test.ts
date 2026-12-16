// The orchestrators themselves, run without an org — up to the moment they would first write.
//
// `runQuoteFlow` and `runBulkSweep` are driven here over a real `OrgConnection` whose transport is a
// stand-in that answers the reads a run makes before it creates anything and RECORDS every request, and
// over a real capture written to a temporary engagement. What is asserted is behaviour: which reads were
// made, that no request other than a GET left the process, that no step ran, and what the run returned.
//
// This exists because a test of a helper, and a test that reads the orchestrator's source, both stay green
// when the orchestrator hands the helper an empty list or wraps its call in a condition that is never
// true. Only running the orchestrator shows that the guard is on the path.

import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type CatalogRows, type EngagementPaths, type NamingPolicy, type OrgProfile, type ProbeFile } from "@rlm/contracts";
import { writeCapture } from "@rlm/discovery";
import { OrgConnection, type AuthStrategy } from "@rlm/infra";
import type { FlowStep } from "@rlm/runtime";
import { runBulkSweep, type BulkSweepRequest } from "./bulk";
import { runQuoteFlow, type QuoteRunRequest } from "./quote-run";

const BOOK = "01sSTD000000000AAA";
const ENTRY_A = "01uA00000000000AAA";
const ENTRY_B = "01uB00000000000AAA";
const PRODUCT_A = "01tA00000000000AAA";
const PRODUCT_B = "01tB00000000000AAA";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const auth = (): AuthStrategy => ({
  kind: "sf-cli",
  resolve: async () => ({ accessToken: "tok", instanceUrl: "https://example-org.my.salesforce.com" }),
  invalidate() {},
});

const profile: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://example-org.my.salesforce.com",
  isSandbox: true,
  authMethod: "sf-cli",
  apiVersion: "62.0",
  writesAllowed: true,
  writesAllowedReason: "a stand-in org that exists only inside this test",
};

/** No record is named in these tests — a name asked for means the run went past its pre-write checks. */
const naming: NamingPolicy = {
  testDataPrefix: "TST",
  testDataName: () => {
    throw new Error("a record name was asked for — the run went past its pre-write checks");
  },
};

type LiveRow = { Id: string; IsActive: boolean; Product2Id: string; Pricebook2Id: string; UnitPrice: number };
const liveA: LiveRow = { Id: ENTRY_A, IsActive: true, Product2Id: PRODUCT_A, Pricebook2Id: BOOK, UnitPrice: 30.95 };
const liveB: LiveRow = { Id: ENTRY_B, IsActive: true, Product2Id: PRODUCT_B, Pricebook2Id: BOOK, UnitPrice: 30.95 };

interface Org {
  /** What the live read of the chosen entries answers; "fail" makes the org refuse it. */
  entries: LiveRow[] | "fail";
}

/** A real connection over a transport that answers a run's pre-write reads and records every request. */
function orgOf(org: Org) {
  const requests: Array<{ method: string; soql?: string; url: string }> = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const q = /[?&]q=([^&]+)/.exec(url)?.[1];
    const soql = q ? decodeURIComponent(q.replace(/\+/g, " ")) : undefined;
    requests.push({ method, url, ...(soql ? { soql } : {}) });
    if (method !== "GET") return json([{ errorCode: "TEST", message: "a write reached the transport" }], 500);
    if (url.endsWith("/limits")) return json({ DailyApiRequests: { Max: 100_000, Remaining: 90_000 } });
    if (/\/sobjects\/[A-Za-z]+\/describe$/.test(url)) return json({ recordTypeInfos: [], fields: [] });
    // The preflight's object listing — a read made after the entries stood, before any create.
    if (url.endsWith("/sobjects")) {
      const all = ["Account", "Opportunity", "Quote", "QuoteLineItem", "Order", "OrderItem", "Contact", "Product2", "Pricebook2", "PricebookEntry"];
      return json({ sobjects: all.map((name) => ({ name, queryable: true, createable: true, deletable: true })) });
    }
    if (!soql) return json([{ errorCode: "TEST", message: `an unexpected GET: ${url}` }], 500);
    if (/FROM OpportunityStage\b/i.test(soql)) {
      return json({ records: [{ ApiName: "Prospecting", ForecastCategoryName: "Pipeline" }], done: true });
    }
    if (/FROM Organization\b/i.test(soql)) {
      return json({ records: [{ Name: "Stand-in", IsSandbox: true, TrialExpirationDate: null, OrganizationType: "Developer Edition" }], done: true });
    }
    // The run context names the price book it resolved — a read, made before the live check of the entries.
    if (/^SELECT Name FROM Pricebook2 WHERE Id = /i.test(soql)) return json({ records: [{ Name: "Standard Price Book" }], done: true });
    if (/FROM PricebookEntry WHERE Id IN/i.test(soql)) {
      if (org.entries === "fail") return json([{ errorCode: "SERVER_UNAVAILABLE", message: "try later" }], 503);
      return json({ records: org.entries, done: true });
    }
    return json([{ errorCode: "TEST", message: `an unexpected query: ${soql}` }], 500);
  };
  const conn = new OrgConnection(profile, auth(), undefined, fetchFn);
  const liveReads = () => requests.filter((r) => /FROM PricebookEntry WHERE Id IN/i.test(r.soql ?? ""));
  const writes = () => requests.filter((r) => r.method !== "GET");
  return { conn, requests, liveReads, writes };
}

const entry = (id: string, productId: string, code: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  Id: id,
  Product2Id: productId,
  "Product2.ProductCode": code,
  "Product2.Name": `Product ${code}`,
  Pricebook2Id: BOOK,
  "Pricebook2.Name": "Standard Price Book",
  CurrencyIsoCode: "USD",
  UnitPrice: 30.95,
  IsActive: true,
  ProductSellingModelId: "0jpEVERGREEN0000AAA",
  ...over,
});

/** The selling model a selection BY ROLE resolves — the id form the selector matches entries to models by. */
const ROLE_MODEL = "0jphmEVERGREEN";

/** A catalog whose every product is offered by a category under a name of its own — what a run's own selection chooses from. */
const catalogOf = (entries: Record<string, unknown>[], pbes = entries.map((e): Record<string, unknown> => ({ ...e, ProductSellingModelId: ROLE_MODEL }))): Record<string, unknown[]> => ({
  pbes,
  sellingModels: [{ Id: ROLE_MODEL, Name: "Monthly", SellingModelType: "Evergreen", PricingTermUnit: "Months", Status: "Active" }],
  products: [...new Set(pbes.map((p) => String(p["Product2Id"])))].map((Id) => ({
    Id,
    Name: String(pbes.find((p) => p["Product2Id"] === Id)!["Product2.Name"]),
  })),
  categoryProducts: [...new Set(pbes.map((p) => String(p["Product2Id"])))].map((ProductId) => ({ ProductId })),
});

/** A temporary engagement holding one capture of the stand-in org: two entries in one book. */
function engagement(files: Record<string, string> = {}, catalog?: Record<string, unknown[]> | "no capture"): EngagementPaths {
  const root = mkdtempSync(join(tmpdir(), "rlm-prewrite-"));
  const paths = engagementPaths(root);
  if (catalog === "no capture") return paths;
  writeCapture({
    paths,
    org: profile.org,
    captureId: "20260728-120000-abc123",
    capturedAt: "2026-07-28T12:00:00.000Z",
    release: "62.0",
    toolVersion: "0.1.0",
    probe: { axes: {}, probeOnly: {} } as unknown as ProbeFile,
    fields: { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} },
    scope: { strategy: "all", productCount: 2, pbeCount: 2, truncated: false, coversAllProducts: true },
    catalog: (catalog ?? {
      pbes: [entry(ENTRY_A, PRODUCT_A, "A"), entry(ENTRY_B, PRODUCT_B, "B")],
      sellingModels: [{ Id: "0jpEVERGREEN0000AAA", Name: "Monthly", SellingModelType: "Evergreen" }],
    }) as unknown as CatalogRows,
    identity: { index: {}, health: {} },
    context: { pricebookIds: [BOOK], sellingModelIds: [], currencies: ["USD"] },
  } as Parameters<typeof writeCapture>[0]);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return paths;
}

/** Five stand-in steps. Any that runs is recorded — before the first write none may. */
function steps(ran: string[]): FlowStep[] {
  return ["1", "2", "3", "4", "5"].map(
    (id): FlowStep => ({
      id,
      name: `step ${id}`,
      tag: "standard",
      run: async () => {
        ran.push(id);
        throw new Error(`step ${id} ran — the run went past its pre-write checks`);
      },
      verify: async () => [],
    }),
  );
}

function quoteRequest(o: ReturnType<typeof orgOf>, ran: string[], over: Partial<QuoteRunRequest> = {}): QuoteRunRequest {
  return {
    profile,
    paths: engagement(),
    conn: o.conn,
    naming,
    standardSteps: steps(ran),
    method: "API",
    now: new Date(Date.UTC(2026, 6, 29)),
    runShort: "aa11bb",
    runId: "20260729-000000-aa11bb",
    log: () => {},
    pricebookId: BOOK,
    currency: "USD",
    pricebookEntryIds: [ENTRY_A],
    renderHtml: () => "",
    ...over,
  };
}

const REFUSED_STALE = /no longer matches the org — A: entry 01uA00000000000AAA no longer exists.*Nothing was created/;

// ══ runQuoteFlow — the chosen entries are confirmed live before anything is written ══

test("runQuoteFlow — entries that stand: the live read is made, and a dry run ends PLANNED (the control)", async () => {
  const o = orgOf({ entries: [liveA] });
  const ran: string[] = [];
  const got = await runQuoteFlow(quoteRequest(o, ran, { dryRun: true }));
  assert.equal(got.verdict, "PLANNED");
  assert.equal(o.liveReads().length, 1);
  assert.match(o.liveReads()[0]!.soql!, /WHERE Id IN \('01uA00000000000AAA'\)/, "it asks about the entry the run CHOSE");
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("runQuoteFlow — a stale choice REFUSES a real run: no step runs and no write leaves the process", async () => {
  const o = orgOf({ entries: [] });
  const ran: string[] = [];
  const got = await runQuoteFlow(quoteRequest(o, ran));
  assert.equal(got.verdict, "REFUSED");
  assert.match(got.refusal ?? "", REFUSED_STALE);
  assert.equal(o.liveReads().length, 1);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("runQuoteFlow — an entry the org re-priced or deactivated refuses as well", async () => {
  for (const [row, why] of [
    [{ ...liveA, UnitPrice: 99 }, /priced 99 now, the capture recorded 30\.95/],
    [{ ...liveA, IsActive: false }, /inactive now/],
  ] as const) {
    const o = orgOf({ entries: [row] });
    const ran: string[] = [];
    const got = await runQuoteFlow(quoteRequest(o, ran));
    assert.equal(got.verdict, "REFUSED");
    assert.match(got.refusal ?? "", why);
    assert.deepEqual([ran, o.writes()], [[], []]);
  }
});

test("runQuoteFlow — a dry run asks the same question: it does not say PLANNED over entries the org deleted", async () => {
  const o = orgOf({ entries: [] });
  const ran: string[] = [];
  const got = await runQuoteFlow(quoteRequest(o, ran, { dryRun: true }));
  assert.equal(got.verdict, "REFUSED");
  assert.match(got.refusal ?? "", REFUSED_STALE);
});

test("runQuoteFlow — the live read FAILS: the run ends in that error, with no step run and nothing written", async () => {
  const o = orgOf({ entries: "fail" });
  const ran: string[] = [];
  await assert.rejects(runQuoteFlow(quoteRequest(o, ran)), /SERVER_UNAVAILABLE|try later/);
  assert.ok(o.liveReads().length >= 1);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("runQuoteFlow — no step that places the entries is planned: the org is not asked about them", async () => {
  const o = orgOf({ entries: [] });
  const ran: string[] = [];
  const got = await runQuoteFlow(quoteRequest(o, ran, { dryRun: true, only: ["1", "2", "3", "4"] }));
  assert.equal(got.verdict, "PLANNED", "a quote-only run over a stale capture is still a valid run");
  assert.equal(o.liveReads().length, 0);
});

// ══ runBulkSweep — a NAMED address pool that cannot be read refuses before any child run ══
//
// A child run is a `runQuoteFlow`, and its first act is to read the org's limits and classification. So
// "no child run started" is observable on the transport: no request for the org's classification was made.

const POOL_HEAD = "ServiceStreet,ServiceCity,ServicePostalCode\n";
const GOOD_POOL = `${POOL_HEAD}1 Example Way,Sampletown,00001\n2 Example Way,Sampletown,00001\n`;
const childStarts = (o: ReturnType<typeof orgOf>) => o.requests.filter((r) => /FROM Organization\b/i.test(r.soql ?? "")).length;

function sweepRequest(o: ReturnType<typeof orgOf>, ran: string[], files: Record<string, string>, addressesFrom: string): BulkSweepRequest {
  return {
    profile,
    paths: engagement(files),
    conn: o.conn,
    naming,
    standardSteps: steps(ran),
    method: "API",
    now: new Date(Date.UTC(2026, 6, 29)),
    runShort: "aa11bb",
    runId: "20260729-000000-aa11bb",
    log: () => {},
    pricebookId: BOOK,
    pricebookEntryIds: [ENTRY_A, ENTRY_B],
    addressesFrom,
    // Stand-ins: a refused child writes no report, so neither is asked for anything in these tests.
    renderHtml: () => "",
    renderBulkHtml: () => "",
  };
}

test("runBulkSweep — a readable pool: the child runs START (the control; each is then refused by its own stale check)", async () => {
  // The org answers the live read with nothing, so every child refuses before it writes — which lets the
  // control run to its end offline, and shows the stale check holds on the sweep's path too.
  const o = orgOf({ entries: [] });
  const ran: string[] = [];
  const got = await runBulkSweep(sweepRequest(o, ran, { "pool.csv": GOOD_POOL }, "pool.csv"));
  assert.equal(childStarts(o), 2, "one child run per product");
  assert.equal(got.counts.attempted, 2);
  assert.equal(got.counts.refused, 2);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

for (const [name, files, from, why] of [
  ["a missing file", {}, "absent.csv", /could not be read \(csv not found: .*absent\.csv\) — nothing was created/],
  ["a malformed file", { "bad.csv": `${POOL_HEAD}"1 Example Way,Sampletown,00001\n` }, "bad.csv", /bad\.csv row 2: a quote is opened and never closed/],
  ["a bad SECOND file after a good first", { "pool.csv": GOOD_POOL, "bad.csv": "ServiceStreet,ServiceCity,ServiceStreet\nx,y,z\n" }, "pool.csv, bad.csv", /column "ServiceStreet" appears more than once/],
] as const) {
  test(`runBulkSweep — ${name} named for the pool: the sweep refuses, and NO child run starts`, async () => {
    const o = orgOf({ entries: [liveA, liveB] });
    const ran: string[] = [];
    await assert.rejects(runBulkSweep(sweepRequest(o, ran, files, from)), why);
    assert.equal(childStarts(o), 0);
    assert.deepEqual([ran, o.writes()], [[], []]);
  });
}

// ══════════════════════════════════════════════════════════
// ── A NAMED currency — checked before anything is written ──
// ══════════════════════════════════════════════════════════
//
// The rule lives in `run-currency.ts` and is tested row by row there. Here the ORCHESTRATORS are run, because
// a rule nobody calls passes every one of its own tests: what is asserted is that a refusal leaves no step
// run and no write on the transport, that a sweep refuses with no child started, and — the half that protects
// everything already working — that a run or a sweep nobody named a currency for does exactly what it did.
//
// The currencies are invented (`AAA`, `BBB`): a real code would read as a fact about some org.

const ENTRY_C = "01uC00000000000AAA";
const PRODUCT_C = "01tC00000000000AAA";
/** One product priced in AAA, two in BBB — so "the widest currency" is BBB and a named AAA has to be honoured against it. */
const TWO_CURRENCIES = catalogOf([
  entry(ENTRY_A, PRODUCT_A, "A", { CurrencyIsoCode: "AAA" }),
  entry(ENTRY_B, PRODUCT_B, "B", { CurrencyIsoCode: "BBB" }),
  entry(ENTRY_C, PRODUCT_C, "C", { CurrencyIsoCode: "BBB" }),
]);
const ONLY_BBB = catalogOf([entry(ENTRY_B, PRODUCT_B, "B", { CurrencyIsoCode: "BBB" })]);
const noCurrency = (e: Record<string, unknown>) => {
  const { CurrencyIsoCode: _dropped, ...rest } = e;
  return rest;
};
const NO_CURRENCY_FIELD = catalogOf([noCurrency(entry(ENTRY_A, PRODUCT_A, "A")), noCurrency(entry(ENTRY_B, PRODUCT_B, "B"))]);
const liveC: LiveRow = { Id: ENTRY_C, IsActive: true, Product2Id: PRODUCT_C, Pricebook2Id: BOOK, UnitPrice: 30.95 };

/** A run that chooses its own products (no hand-picked entry, no caller currency) over a given capture. */
function chosenByRole(
  o: ReturnType<typeof orgOf>,
  ran: string[],
  catalog: Record<string, unknown[]> | "no capture",
  over: Partial<QuoteRunRequest> = {},
): { req: QuoteRunRequest; lines: string[] } {
  const lines: string[] = [];
  const { currency: _c, pricebookEntryIds: _p, ...base } = quoteRequest(o, ran);
  return { req: { ...base, paths: engagement({}, catalog), dryRun: true, log: (l) => lines.push(l), ...over }, lines };
}
const scenarioIn = (currency: string | undefined, over: Record<string, unknown> = {}) =>
  ({ name: "s", ...(currency ? { context: { currency } } : {}), ...over }) as NonNullable<QuoteRunRequest["scenario"]>;
const asked = (o: ReturnType<typeof orgOf>) => o.liveReads().map((r) => /WHERE Id IN \(([^)]*)\)/.exec(r.soql ?? "")?.[1] ?? "");
const currencyLine = (lines: string[]) => lines.find((l) => /CurrencyIsoCode/.test(l));

// ── named: the selection is restricted, and every contradiction refuses ──

test("named currency — the run's own selection takes ONLY entries in it, though another currency is wider", async () => {
  const o = orgOf({ entries: [liveA] });
  const ran: string[] = [];
  const { req, lines } = chosenByRole(o, ran, TWO_CURRENCIES, { scenario: scenarioIn("AAA") });
  const got = await runQuoteFlow(req);
  assert.equal(got.verdict, "PLANNED");
  assert.deepEqual(asked(o), [`'${ENTRY_A}'`], "the one AAA entry — not the BBB ones the unnamed rule would take");
  assert.match(currencyLine(lines) ?? "", /named by the scenario: AAA/);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("named currency — the book holds none of it: REFUSED before any step, any write, any live read", async () => {
  const o = orgOf({ entries: [liveB] });
  const ran: string[] = [];
  const { req } = chosenByRole(o, ran, ONLY_BBB, { scenario: scenarioIn("AAA"), dryRun: false });
  const got = await runQuoteFlow(req);
  assert.equal(got.verdict, "REFUSED");
  assert.match(got.refusal ?? "", /scenario names currency AAA.*holds no matching product priced in it — its entries are in BBB/s);
  assert.deepEqual([ran, o.writes(), asked(o)], [[], [], []]);
});

test("named currency — a capture that records no currency on its entries: REFUSED, unshown is not matching", async () => {
  const o = orgOf({ entries: [liveA] });
  const ran: string[] = [];
  const { req } = chosenByRole(o, ran, NO_CURRENCY_FIELD, { scenario: scenarioIn("AAA"), dryRun: false });
  const got = await runQuoteFlow(req);
  assert.equal(got.verdict, "REFUSED");
  assert.match(got.refusal ?? "", /does not record a currency on the entries/);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("named currency — no step places products: a book without it is NOT a refusal, and the records still get it", async () => {
  const o = orgOf({ entries: [] });
  const ran: string[] = [];
  const { req, lines } = chosenByRole(o, ran, ONLY_BBB, { scenario: scenarioIn("AAA"), only: ["1", "2"] });
  const got = await runQuoteFlow(req);
  assert.equal(got.verdict, "PLANNED");
  assert.match(currencyLine(lines) ?? "", /named by the scenario: AAA/);
  assert.deepEqual(asked(o), []);
});

test("named currency — the scenario's own Quote currency contradicts it: REFUSED; equal to it: goes on", async () => {
  for (const [set, verdict] of [["BBB", "REFUSED"], ["AAA", "PLANNED"]] as const) {
    const o = orgOf({ entries: [liveA] });
    const ran: string[] = [];
    const { req } = chosenByRole(o, ran, TWO_CURRENCIES, {
      scenario: scenarioIn("AAA", { quoteFields: { CurrencyIsoCode: set } }),
      dryRun: verdict === "PLANNED",
    });
    const got = await runQuoteFlow(req);
    assert.equal(got.verdict, verdict, `quoteFields currency ${set}`);
    if (verdict === "REFUSED") assert.match(got.refusal ?? "", /quoteFields set the Quote's CurrencyIsoCode to "BBB"/);
    assert.deepEqual([ran, o.writes()], [[], []]);
  }
});

test("named currency — a hand-picked entry priced in another: REFUSED, with both currencies", async () => {
  const o = orgOf({ entries: [liveB] });
  const ran: string[] = [];
  const got = await runQuoteFlow({ ...quoteRequest(o, ran, { currency: "AAA", pricebookEntryIds: [ENTRY_B] }), paths: engagement({}, TWO_CURRENCIES) });
  assert.equal(got.verdict, "REFUSED");
  assert.match(got.refusal ?? "", /the run names currency AAA, and the chosen entry B \(BBB\) is priced in another/);
  assert.deepEqual([ran, o.writes(), asked(o)], [[], [], []]);
});

test("named currency — a hand-picked entry the capture gives no currency for: REFUSED", async () => {
  const o = orgOf({ entries: [liveA] });
  const ran: string[] = [];
  const got = await runQuoteFlow({ ...quoteRequest(o, ran, { currency: "AAA", pricebookEntryIds: [ENTRY_A] }), paths: engagement({}, NO_CURRENCY_FIELD) });
  assert.equal(got.verdict, "REFUSED");
  assert.match(got.refusal ?? "", /no currency for the chosen entry of A/);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("named currency — the caller's wins over the scenario's, and the run says whose it is", async () => {
  const o = orgOf({ entries: [liveA] });
  const ran: string[] = [];
  const { req, lines } = chosenByRole(o, ran, TWO_CURRENCIES, { scenario: scenarioIn("BBB"), currency: "AAA" });
  const got = await runQuoteFlow(req);
  assert.equal(got.verdict, "PLANNED");
  assert.deepEqual(asked(o), [`'${ENTRY_A}'`]);
  assert.match(currencyLine(lines) ?? "", /named by the caller: AAA/);
});

test("named currency — no capture to choose from: the run goes on without products exactly as an unnamed one does", async () => {
  for (const scenario of [scenarioIn("AAA"), scenarioIn(undefined)]) {
    const o = orgOf({ entries: [] });
    const ran: string[] = [];
    const { req, lines } = chosenByRole(o, ran, "no capture", { scenario });
    const got = await runQuoteFlow(req);
    assert.equal(got.verdict, "PLANNED");
    assert.ok(lines.some((l) => /no capture to choose from/.test(l)), "said, not silent");
    assert.deepEqual([ran, o.writes(), asked(o)], [[], [], []]);
  }
});

// ── unnamed: nothing here may change. Each of these passes on the code BEFORE the rule existed. ──

test("unnamed — the run's own selection still takes the widest currency, and states no currency of its own", async () => {
  const o = orgOf({ entries: [liveB] });
  const ran: string[] = [];
  const { req, lines } = chosenByRole(o, ran, TWO_CURRENCIES, { scenario: scenarioIn(undefined) });
  const got = await runQuoteFlow(req);
  assert.equal(got.verdict, "PLANNED");
  assert.deepEqual(asked(o), [`'${ENTRY_B}'`], "BBB is the wider currency, and B its first product");
  assert.equal(currencyLine(lines), undefined, "no currency was named, so none is reported as resolved");
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("unnamed — a capture with no currency on its entries is still chosen from", async () => {
  const o = orgOf({ entries: [liveA] });
  const ran: string[] = [];
  const { req, lines } = chosenByRole(o, ran, NO_CURRENCY_FIELD, { scenario: scenarioIn(undefined) });
  const got = await runQuoteFlow(req);
  assert.equal(got.verdict, "PLANNED");
  assert.deepEqual(asked(o), [`'${ENTRY_A}'`]);
  assert.equal(currencyLine(lines), undefined);
});

test("unnamed — a Quote currency in the scenario's quoteFields is left alone", async () => {
  const o = orgOf({ entries: [liveB] });
  const ran: string[] = [];
  const { req } = chosenByRole(o, ran, TWO_CURRENCIES, { scenario: scenarioIn(undefined, { quoteFields: { CurrencyIsoCode: "AAA" } }) });
  assert.equal((await runQuoteFlow(req)).verdict, "PLANNED");
});

test("unnamed — an empty catalog, and a run that stops before the product step, both plan as before", async () => {
  for (const [catalog, only] of [[catalogOf([]), undefined], [ONLY_BBB, ["1", "2"]]] as const) {
    const o = orgOf({ entries: [] });
    const ran: string[] = [];
    const { req } = chosenByRole(o, ran, catalog, { scenario: scenarioIn(undefined), ...(only ? { only: [...only] } : {}) });
    const got = await runQuoteFlow(req);
    assert.equal(got.verdict, "PLANNED");
    assert.deepEqual([ran, o.writes(), asked(o)], [[], [], []]);
  }
});

// ── a sweep's hand-off is not a named currency ──

test("a currency HANDED DOWN by a sweep is created in and checked for nothing — entry, Quote fields or pool", async () => {
  const o = orgOf({ entries: [liveB] });
  const ran: string[] = [];
  const lines: string[] = [];
  const got = await runQuoteFlow({
    ...quoteRequest(o, ran, { currency: "AAA", currencyOrigin: "sweep-selection", pricebookEntryIds: [ENTRY_B], dryRun: true, log: (l) => lines.push(l) }),
    paths: engagement({}, TWO_CURRENCIES),
    scenario: scenarioIn(undefined, { quoteFields: { CurrencyIsoCode: "BBB" } }),
  });
  assert.equal(got.verdict, "PLANNED", "the same request with the currency NAMED is refused twice over — see above");
  assert.match(currencyLine(lines) ?? "", /from the sweep's selection: AAA/);
});

// ── the sweep: everything knowable is refused before a unit starts ──

function currencySweep(o: ReturnType<typeof orgOf>, ran: string[], catalog: Record<string, unknown[]>, over: Partial<BulkSweepRequest>): BulkSweepRequest {
  const { addressesFrom: _a, pricebookEntryIds: _p, ...base } = sweepRequest(o, ran, {}, "unused");
  return { ...base, paths: engagement({}, catalog), products: 5, ...over };
}

test("sweep, named currency — the selection is restricted to it: one unit per product priced in it", async () => {
  const o = orgOf({ entries: [] });
  const ran: string[] = [];
  const got = await runBulkSweep(currencySweep(o, ran, TWO_CURRENCIES, { scenario: scenarioIn("AAA") }));
  assert.equal(got.currency, "AAA");
  assert.equal(childStarts(o), 1, "one product is priced in AAA; the two in BBB are not swept");
  assert.equal(got.counts.attempted, 1);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("sweep, named currency — the book holds none of it: REFUSED with no unit started", async () => {
  const o = orgOf({ entries: [liveB] });
  const ran: string[] = [];
  const got = await runBulkSweep(currencySweep(o, ran, ONLY_BBB, { scenario: scenarioIn("AAA") }));
  assert.match(got.because, /scenario names currency AAA.*its entries are in BBB/s);
  assert.equal(got.counts.attempted, 0);
  assert.equal(childStarts(o), 0);
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("sweep, named currency — the scenario's Quote currency contradicts it: REFUSED with no unit started; equal: units start", async () => {
  for (const [set, starts] of [["BBB", 0], ["AAA", 1]] as const) {
    const o = orgOf({ entries: [] });
    const ran: string[] = [];
    const got = await runBulkSweep(currencySweep(o, ran, TWO_CURRENCIES, { scenario: scenarioIn("AAA", { quoteFields: { CurrencyIsoCode: set } }) }));
    assert.equal(childStarts(o), starts, `quoteFields currency ${set}`);
    if (!starts) assert.match(got.because, /quoteFields set the Quote's CurrencyIsoCode to "BBB"/);
    assert.deepEqual([ran, o.writes()], [[], []]);
  }
});

test("sweep, named currency — a hand-picked set priced in another: REFUSED with no unit started", async () => {
  const o = orgOf({ entries: [liveB, liveC] });
  const ran: string[] = [];
  const got = await runBulkSweep(currencySweep(o, ran, TWO_CURRENCIES, { scenario: scenarioIn("AAA"), pricebookEntryIds: [ENTRY_B, ENTRY_C] }));
  assert.match(got.because, /names currency AAA, and the chosen entries B \(BBB\), C \(BBB\) are priced in another/);
  assert.equal(childStarts(o), 0);
});

test("sweep, UNNAMED — units start as before, though the scenario's Quote currency differs from the set's", async () => {
  // The same contradiction that refuses a NAMED sweep above. Nobody named a currency here, so the sweep's own
  // currency is a hand-off: every unit starts and runs the REAL single-run path, and each is then stopped by its
  // stale check — the reason it had before this rule existed — not by a currency.
  const o = orgOf({ entries: [] });
  const ran: string[] = [];
  const results: Awaited<ReturnType<typeof runQuoteFlow>>[] = [];
  const got = await runBulkSweep({
    ...currencySweep(o, ran, TWO_CURRENCIES, { scenario: scenarioIn(undefined, { quoteFields: { CurrencyIsoCode: "AAA" } }), pricebookEntryIds: [ENTRY_B, ENTRY_C] }),
    execute: async (unit) => {
      const r = await runQuoteFlow(unit);
      results.push(r);
      return r;
    },
  });
  assert.equal(childStarts(o), 2);
  assert.equal(got.counts.refused, 2);
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.verdict, "REFUSED");
    assert.match(r.refusal ?? "", /no longer matches the org/, "refused for staleness — the pre-existing reason");
    assert.doesNotMatch(r.refusal ?? "", /names currency/);
  }
  assert.deepEqual([ran, o.writes()], [[], []]);
});

test("sweep — the mark travels only when nobody named a currency, on both doors", async () => {
  for (const method of ["API", "UI"] as const) {
    for (const [scenario, mark] of [[scenarioIn(undefined), "sweep-selection"], [scenarioIn("BBB"), undefined]] as const) {
      const o = orgOf({ entries: [] });
      const units: QuoteRunRequest[] = [];
      await runBulkSweep({
        ...currencySweep(o, [], TWO_CURRENCIES, { scenario, pricebookEntryIds: [ENTRY_B, ENTRY_C], method }),
        execute: async (unit) => {
          units.push(unit);
          return { runId: unit.runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal: "stand-in" };
        },
      });
      assert.equal(units.length, 2);
      for (const u of units) assert.deepEqual([u.currency, u.currencyOrigin], ["BBB", mark], `${method}, ${mark ?? "named"}`);
    }
  }
});
