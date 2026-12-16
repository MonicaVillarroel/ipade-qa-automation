import { strict as assert } from "node:assert";
import { test } from "node:test";
import { OrgConnection } from "@rlm/infra";
import { WriteSession } from "./write";
import { auth, fakeOrg, json, ledgerFor, PROFILE } from "./test-support";

// `update` is the one write with no undo, so its guard gets its own tests. A create can be deleted
// by recorded id; an overwritten field's previous value is simply gone.

const CREATED = "001NEW";

async function sessionWithCreate() {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/sobjects\/Account$/, method: "POST", respond: () => json({ id: CREATED, success: true }, 201) },
    { match: /\/sobjects\/\w+\/\w+$/, method: "PATCH", respond: () => new Response(null, { status: 204 }) },
  ]);
  const conn = new OrgConnection(PROFILE, auth(), undefined, fetchFn);
  const session = await WriteSession.open({ conn, ledger: ledgerFor().ledger });
  return { session, calls };
}

test("update — a record this session created is updatable", async () => {
  const { session, calls } = await sessionWithCreate();
  const id = await session.create("Account", { Name: "x" });

  await session.update("Account", id, { Name: "y" });

  const patch = calls.find((c) => c.method === "PATCH");
  assert.ok(patch, "a PATCH was sent");
  assert.match(patch.url, new RegExp(`/sobjects/Account/${CREATED}$`));
  assert.deepEqual(patch.body, { Name: "y" });
});

// THE guard. On a client-facing org an update can change something a client is shown, and unlike a
// stray create there is nothing to delete afterwards.
test("update — REFUSES an id this session did not create", async () => {
  const { session, calls } = await sessionWithCreate();

  await assert.rejects(
    () => session.update("Account", "001FOREIGN", { Name: "y" }),
    (e: Error) => {
      assert.match(e.message, /did not create it/);
      assert.match(e.message, /unrecordedBecause/, "the message names the escape hatch");
      return true;
    },
  );
  assert.equal(calls.filter((c) => c.method === "PATCH").length, 0, "nothing was sent");
});

// The hatch takes a REASON, not a boolean — the same shape as OrgProfile.writesAllowed, so an audit
// sees why someone thought touching a pre-existing record was acceptable.
test("update — the escape hatch needs a stated reason, and then it proceeds", async () => {
  const { session, calls } = await sessionWithCreate();

  await session.update(
    "Opportunity",
    "006FOREIGN",
    { StageName: "Closed Won" },
    { unrecordedBecause: "adopted from the platform, recorded in the ledger" },
  );

  const patch = calls.find((c) => c.method === "PATCH");
  assert.ok(patch);
  assert.match(patch.url, /\/sobjects\/Opportunity\/006FOREIGN$/);
});

test("update — a null clears a field (the unsync path) rather than being dropped", async () => {
  const { session, calls } = await sessionWithCreate();
  const id = await session.create("Account", { Name: "x" });

  await session.update("Account", id, { SyncedQuoteId: null });

  const patch = calls.find((c) => c.method === "PATCH");
  assert.deepEqual(patch?.body, { SyncedQuoteId: null }, "null must survive serialisation");
});

// A create records to the ledger because it can be cleaned up. An update creates nothing, so a
// ledger line for it would claim a record needs removing that this run did not add.
test("update — appends nothing to the ledger", async () => {
  const { fetchFn } = fakeOrg([
    { match: /\/sobjects\/Account$/, method: "POST", respond: () => json({ id: CREATED, success: true }, 201) },
    { match: /\/sobjects\/\w+\/\w+$/, method: "PATCH", respond: () => new Response(null, { status: 204 }) },
  ]);
  const conn = new OrgConnection(PROFILE, auth(), undefined, fetchFn);
  const { ledger, file } = ledgerFor("run-upd");
  const session = await WriteSession.open({ conn, ledger });

  const id = await session.create("Account", { Name: "x" });
  await session.update("Account", id, { Name: "y" });

  const { readAllRuns } = await import("@rlm/infra");
  const records = readAllRuns(file).get("run-upd") ?? [];
  assert.equal(records.length, 1, "the create only — the update added no line");
});

// An org refusal must surface as itself, not be swallowed into a generic failure: the caller has to
// be able to tell "the guard stopped me" from "the org rejected the field".
test("update — the org's own error surfaces", async () => {
  const { fetchFn } = fakeOrg([
    { match: /\/sobjects\/Account$/, method: "POST", respond: () => json({ id: CREATED, success: true }, 201) },
    {
      match: /\/sobjects\/Account\/\w+$/,
      method: "PATCH",
      respond: () =>
        json([{ errorCode: "FIELD_INTEGRITY_EXCEPTION", message: "bad value for restricted picklist" }], 400),
    },
  ]);
  const conn = new OrgConnection(PROFILE, auth(), undefined, fetchFn);
  const session = await WriteSession.open({ conn, ledger: ledgerFor().ledger });
  const id = await session.create("Account", { Name: "x" });

  await assert.rejects(
    () => session.update("Account", id, { Type: "nope" }),
    /FIELD_INTEGRITY_EXCEPTION.*restricted picklist/s,
  );
});
