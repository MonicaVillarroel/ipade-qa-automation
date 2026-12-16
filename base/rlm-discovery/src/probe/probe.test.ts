import { strict as assert } from "node:assert";
import { test } from "node:test";
import { AuthExpiredError, type OrgConnection, SalesforceRestError } from "@rlm/infra";
import { AXES } from "@rlm/platform";
import { liveAxisIds, probeOrg, probeSummary } from "./index";

/** No sleeping in tests — pacing is injected everywhere it is used. */
const noPace = { paceOptions: { sleeper: async () => {} }, skipHeadroomCheck: true };

/** What SOQL answers for an object the org genuinely does not have. */
const notSupported = (object: string) =>
  new SalesforceRestError(
    `INVALID_TYPE: sObject type '${object}' is not supported`,
    400,
    "INVALID_TYPE",
  );

/**
 * A connection stand-in modelling the org, not the probe: `exposed` drives ONLY the global
 * describe, and `counts` drives what a COUNT() answers — a number, or an Error to throw. An
 * object absent from `counts` is one the org does not have, so SOQL refuses it.
 */
function fakeConn(exposed: string[], counts: Record<string, number | Error>): OrgConnection {
  return {
    async sobjectNames() {
      return new Set(exposed);
    },
    async query(soql: string) {
      const object = /FROM (\w+)/.exec(soql)?.[1] ?? "";
      if (!(object in counts)) throw notSupported(object);
      const answer = counts[object]!;
      if (answer instanceof Error) throw answer;
      return { records: [], totalSize: answer, truncated: false };
    },
  } as unknown as OrgConnection;
}

const allObjects = AXES.map((a) => a.object);
const countsFor = (objects: string[], n = 0) => Object.fromEntries(objects.map((o) => [o, n]));

test("probe — LIVE, EMPTY and ABSENT are three different answers", async () => {
  const present = allObjects.filter((o) => o !== "PriceAdjustmentMatrix");
  const conn = fakeConn(present, { ...countsFor(present), Product2: 325 });
  const probe = await probeOrg(conn, noPace);

  assert.equal(probe.axes["products"]!.state, "LIVE");
  assert.equal(probe.axes["products"]!.rowCount, 325);
  assert.equal(probe.axes["catalogs"]!.state, "EMPTY");
  assert.equal(probe.axes["catalogs"]!.rowCount, 0, "EMPTY still carries a measured count");
  assert.equal(probe.axes["adjustmentMatrices"]!.state, "ABSENT");
  assert.equal(probe.axes["adjustmentMatrices"]!.rowCount, null);
});

// The reason UNKNOWN exists. Folding "we were blocked" into ABSENT makes a revoked permission
// read as a deleted object, and the diff then sends someone hunting through the catalog.
test("probe — a blocked object is UNKNOWN, never ABSENT", async () => {
  const blocked = new SalesforceRestError(
    "INSUFFICIENT_ACCESS: insufficient access rights on object id",
    403,
    "INSUFFICIENT_ACCESS",
  );
  const conn = fakeConn(allObjects, { ...countsFor(allObjects, 1), Product2: blocked });
  const probe = await probeOrg(conn, noPace);

  assert.equal(probe.axes["products"]!.state, "UNKNOWN");
  assert.match(probe.axes["products"]!.reason!, /INSUFFICIENT_ACCESS/);
  assert.equal(probe.axes["pbes"]!.state, "LIVE", "one blocked object must not spoil the rest");
});

// Measured against the live org, and it produced a false ABSENT before it was caught:
// `/sobjects` does NOT list every object an org has — PricebookEntryDerivedPrice describes and
// answers SOQL yet never appears there. So the COUNT is the authority and the list only
// explains a refusal. Trusting the list would report a live object as missing.
test("probe — an object missing from the global describe but answering SOQL is NOT absent", async () => {
  const listed = allObjects.filter((o) => o !== "PricebookEntryDerivedPrice");
  const conn = fakeConn(listed, {
    ...countsFor(allObjects),
    PricebookEntryDerivedPrice: 7, // unlisted, yet it answers
  });
  const probe = await probeOrg(conn, noPace);

  assert.equal(probe.axes["derivedPrices"]!.state, "LIVE");
  assert.equal(probe.axes["derivedPrices"]!.rowCount, 7);
});

// An object listed by the global describe but refused by SOQL is not the org lacking it —
// it exists and is visible, so the failure is about access or queryability.
test("probe — listed by describe yet unqueryable is UNKNOWN, with the org's own words", async () => {
  const conn = fakeConn(allObjects, {
    ...countsFor(allObjects, 1),
    CostBook: notSupported("CostBook"),
  });
  const probe = await probeOrg(conn, noPace);

  assert.equal(probe.axes["costBooks"]!.state, "UNKNOWN");
  assert.match(probe.axes["costBooks"]!.reason!, /not queryable/);
  assert.match(probe.axes["costBooks"]!.reason!, /INVALID_TYPE/);
});

test("probe — an ABSENT reason admits what the platform cannot tell us apart", async () => {
  const conn = fakeConn([], {});
  const probe = await probeOrg(conn, noPace);
  assert.match(probe.axes["products"]!.reason!, /invisible to this user/);
  assert.match(probe.axes["products"]!.reason!, /does not distinguish/);
});

// One broken connection is not sixty findings. Writing an all-UNKNOWN probe into a capture
// would make the next comparison report the entire catalog as changed.
test("probe — refuses to return a result in which nothing was determined", async () => {
  const boom = new SalesforceRestError("UNABLE_TO_LOCK_ROW: whatever", 500, "UNABLE_TO_LOCK_ROW");
  const conn = fakeConn(allObjects, Object.fromEntries(allObjects.map((o) => [o, boom])));
  await assert.rejects(() => probeOrg(conn, noPace), /probe determined nothing/);
});

// An expired session is about the run, not about an object: marking every remaining object
// UNKNOWN would hide the one thing that actually needs fixing.
test("probe — a run-fatal error aborts instead of degrading every object", async () => {
  const conn = fakeConn(allObjects, {
    ...Object.fromEntries(allObjects.map((o) => [o, 1])),
    Product2: new AuthExpiredError("session expired"),
  });
  await assert.rejects(() => probeOrg(conn, noPace), AuthExpiredError);
});

// The two objects are taken FROM the probe-only list rather than named: an object promoted to a
// real axis later would otherwise fail this test for a reason that has nothing to do with what it
// asserts. (`UnitOfMeasure` was named here and did exactly that when it became an axis.)
test("probe — probe-only objects are answered too, separately from axes", async () => {
  // The registry's list is empty since its objects became axes; the mechanism is tested with two names
  // no axis reads.
  const [answering, silent] = ["StateOnlyA", "StateOnlyB"] as const;

  const conn = fakeConn([...allObjects, answering], {
    ...countsFor(allObjects),
    [answering]: 4,
  });
  const probe = await probeOrg(conn, { ...noPace, probeOnlyObjects: [answering, silent] });

  assert.equal(probe.probeOnly[answering]!.state, "LIVE");
  assert.equal(probe.probeOnly[answering]!.rowCount, 4);
  assert.equal(probe.probeOnly[silent]!.state, "ABSENT", "the org does not have this one");
  // A probe-only object is state-only: it never appears among the row axes.
  assert.ok(!AXES.some((a) => a.object === answering), `${answering} must not also be an axis`);
});

test("liveAxisIds + probeSummary — only LIVE axes get read; the tally is the run header", async () => {
  const conn = fakeConn(allObjects, {
    ...countsFor(allObjects),
    Product2: 325,
    PricebookEntry: 900,
  });
  const probe = await probeOrg(conn, noPace);

  assert.deepEqual(liveAxisIds(probe).sort(), ["pbes", "products"]);
  const tally = probeSummary(probe);
  assert.equal(tally.LIVE, 2);
  assert.equal(tally.EMPTY, AXES.length - 2);
  assert.equal(tally.UNKNOWN, 0);
  assert.equal(tally.rows, 1225);
});
