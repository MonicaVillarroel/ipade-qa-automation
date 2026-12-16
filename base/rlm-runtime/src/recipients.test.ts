import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cleanupOrder } from "@rlm/infra";
import { createRecipients, verifyRecipients } from "./recipients";
import { fakeOrg, json, ledgerFor, openSession, PROFILE, type Handler } from "./test-support";

// The three Arizona sites from the engagement's smallest fixture — the size the build author
// himself tests with.
const SITES = [
  {
    Name: "Example HQ",
    ServiceStreet: "100 Example Street",
    ServiceCity: "Exampleville",
    ServiceState: "AZ",
    ServicePostalCode: "00000",
    ServiceCountry: "US",
  },
  {
    Name: "Phoenix Downtown Office",
    ServiceStreet: "201 E Washington St",
    ServiceCity: "Phoenix",
    ServiceState: "AZ",
    ServicePostalCode: "85004",
    ServiceCountry: "US",
  },
  {
    Name: "Tempe Office",
    ServiceStreet: "60 E Rio Salado Pkwy",
    ServiceCity: "Tempe",
    ServiceState: "AZ",
    ServicePostalCode: "85281",
    ServiceCountry: "US",
  },
];

/** `describe` answering as this org does: RecipientType offers Location | Subscriber | Site. */
const describeRecipient = (values = ["Location", "Subscriber", "Site"]): Handler => ({
  match: /\/sobjects\/QuoteLineItemRecipient\/describe/,
  method: "GET",
  respond: () =>
    json({
      fields: [
        { name: "Name", type: "string", nillable: false, createable: true },
        {
          name: "RecipientType",
          type: "picklist",
          createable: true,
          nillable: true,
          picklistValues: values.map((value) => ({ value, active: true })),
        },
      ],
    }),
});

/** Every POST gets the next id, so creation ORDER is observable. */
function createSeq(ids: string[]): Handler {
  let n = 0;
  return {
    match: /\/sobjects\/QuoteLineItemRecipient$/,
    method: "POST",
    respond: () => json({ id: ids[n++] ?? `1GE${n}`, success: true }, 201),
  };
}

const childQuery = (rows: Array<Record<string, unknown>>): Handler => ({
  match: /\/query\?q=.*QuoteLineItemRecipient/,
  method: "GET",
  respond: () => json({ records: rows, totalSize: rows.length, done: true }),
});

test("recipients — one per row, in file order, each pointing at the quote", async () => {
  const { ledger, file } = ledgerFor("run-loc");
  const { fetchFn, calls } = fakeOrg([
    describeRecipient(),
    createSeq(["1GEa", "1GEb", "1GEc"]),
  ]);
  const { session } = await openSession(fetchFn, PROFILE, ledger);

  const out = await createRecipients(session, { quoteId: "0Q0QTE", rows: SITES });

  assert.deepEqual(out.ids, ["1GEa", "1GEb", "1GEc"]);
  assert.equal(out.recipientType, "Location");
  const posts = calls.filter((c) => c.method === "POST").map((c) => c.body!);
  assert.deepEqual(posts.map((b) => b["Name"]), [
    "Example HQ",
    "Phoenix Downtown Office",
    "Tempe Office",
  ]);
  assert.equal(posts[0]!["QuoteId"], "0Q0QTE");
  assert.equal(posts[0]!["RecipientType"], "Location");
  assert.equal(posts[0]!["ServicePostalCode"], "00000");

  // All three are in the ledger, so cleanup takes them before the Quote they hang off.
  assert.deepEqual(
    cleanupOrder(file, "run-loc").map((r) => r.id),
    ["1GEc", "1GEb", "1GEa"],
  );
});

// A non-restricted picklist accepts an unknown value SILENTLY — 100 rows of a type nothing reads.
test("recipients — a RecipientType this org does not offer is refused, listing what it does", async () => {
  const { fetchFn } = fakeOrg([describeRecipient(), createSeq(["1GEa"])]);
  const { session } = await openSession(fetchFn);
  await assert.rejects(
    () => createRecipients(session, { quoteId: "0Q0QTE", rows: SITES, recipientType: "Premise" }),
    /"Premise" is not offered by this org. Allowed: "Location", "Subscriber", "Site"/,
  );
});

test("recipients — a row with no Name is refused by row number, never given a placeholder", async () => {
  const { fetchFn } = fakeOrg([describeRecipient(), createSeq(["1GEa", "1GEb"])]);
  const { session } = await openSession(fetchFn);
  await assert.rejects(
    () =>
      createRecipients(session, {
        quoteId: "0Q0QTE",
        rows: [SITES[0]!, { ...SITES[1]!, Name: "  " }],
        source: "locations_3.csv",
      }),
    /locations_3\.csv row 3: no Name/,
  );
});

test("recipients — an empty fixture is refused: a locations step with no locations is not a test", async () => {
  const { fetchFn } = fakeOrg([describeRecipient()]);
  const { session } = await openSession(fetchFn);
  await assert.rejects(
    () => createRecipients(session, { quoteId: "0Q0QTE", rows: [], source: "empty.csv" }),
    /empty\.csv has no rows/,
  );
});

// ══ verify — ask the QUOTE, not our own bookkeeping ══

test("verify — the count comes from the org, and matching sites pass", async () => {
  const { fetchFn, calls } = fakeOrg([
    describeRecipient(),
    childQuery(SITES.map((s, i) => ({ Id: `1GE${i}`, RecipientType: "Location", ...s }))),
  ]);
  const { session } = await openSession(fetchFn);

  const checks = await verifyRecipients(session, "0Q0QTE", SITES);
  assert.equal(checks.filter((c) => c.status === "FAIL").length, 0);
  assert.equal(checks[0]!.expected, "3");
  assert.equal(checks[0]!.actual, "3");

  // The query filters on the parent — that is what makes it a different claim from our own count.
  // Matched by OBJECT, not by "the first /query": the write gate's own Organization query runs
  // first, and picking that one asserted nothing while looking like it did.
  const q = decodeURIComponent(
    calls.find((c) => c.url.includes("/query?q=") && c.url.includes("QuoteLineItemRecipient"))!.url,
  );
  assert.match(q, /WHERE QuoteId = '0Q0QTE'/);
  assert.match(q, /ORDER BY CreatedDate/);
});

// The failure a count of our own successful creates would report as fine.
test("verify — a recipient attached to ANOTHER quote shows up as a missing site", async () => {
  const { fetchFn } = fakeOrg([
    describeRecipient(),
    // The org returns only two: the third went to a different quote.
    childQuery(SITES.slice(0, 2).map((s, i) => ({ Id: `1GE${i}`, RecipientType: "Location", ...s }))),
  ]);
  const { session } = await openSession(fetchFn);

  const checks = await verifyRecipients(session, "0Q0QTE", SITES);
  const failed = checks.filter((c) => c.status === "FAIL");
  assert.equal(failed[0]!.what, "recipients on the quote");
  assert.equal(failed[0]!.expected, "3");
  assert.equal(failed[0]!.actual, "2");
  assert.ok(failed.some((c) => c.what === 'location "Tempe Office" exists'));
});

// THE CSV COLUMN-SHIFT FAILURE, caught here rather than at address validation three steps later.
test("verify — a shifted column is a per-site address failure naming both values", async () => {
  const shifted = { ...SITES[0]!, ServicePostalCode: "Exampleville", ServiceCity: "00000" };
  const { fetchFn } = fakeOrg([
    describeRecipient(),
    childQuery([
      { Id: "1GE0", RecipientType: "Location", ...shifted },
      { Id: "1GE1", RecipientType: "Location", ...SITES[1]! },
      { Id: "1GE2", RecipientType: "Location", ...SITES[2]! },
    ]),
  ]);
  const { session } = await openSession(fetchFn);

  const checks = await verifyRecipients(session, "0Q0QTE", SITES);
  const failed = checks.filter((c) => c.status === "FAIL");
  assert.equal(failed.length, 1, "one failure per SITE, not per field — 100 sites must stay readable");
  assert.equal(failed[0]!.what, 'location "Example HQ" address');
  assert.match(failed[0]!.expected!, /ServiceCity=Exampleville/);
  assert.match(failed[0]!.actual!, /ServiceCity=00000/);
});
