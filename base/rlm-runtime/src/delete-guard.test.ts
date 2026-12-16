import { strict as assert } from "node:assert";
import { test } from "node:test";
import { RecoveryLedger } from "@rlm/infra";
import { cleanupRun } from "./cleanup";
import type { LedgerRecord } from "@rlm/infra";
import { DeleteGuard, DeleteRefusedError } from "./delete-guard";
import {
  createdBy,
  deleteOk,
  fakeOrg,
  json,
  ledgerFor,
  ME,
  openSession as open,
  ordersOnAccount,
  paceSpy,
  PROFILE,
  SOMEONE_ELSE,
  whoAmI,
  type Call,
} from "./test-support";

// ══════════════════════════════════════════════════════════
// ── The delete guard — ONE rule: the Id is in THIS run's ledger file ──
// ══════════════════════════════════════════════════════════
//
// Every refusal below asserts that NO DELETE reached the org. Nothing about a record's creator is asked or
// decided any more, and the tests pin that by asserting the creator question is never sent.

const deletes = (calls: Call[]) => calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]);
const queries = (calls: Call[]) => calls.filter((c) => c.url.includes("/query?q=")).map((c) => decodeURIComponent(c.url.split("/query?q=")[1]!));
/** Every read except the write gate's own `Organization` facts at session open. */
const recordReads = (calls: Call[]) => queries(calls).filter((q) => !q.includes("FROM Organization"));

/** A ledger that already holds these records — the state a real run is in when it deletes. */
function recorded(records: Array<[sobject: string, id: string]>) {
  const { ledger } = ledgerFor();
  for (const [sobject, id] of records) ledger.append(sobject, id, { Name: id });
  return ledger;
}

// ── The rule ──

test("guard — a recorded Id is deleted: one DELETE, and no query about the record before it", async () => {
  const { fetchFn, calls } = fakeOrg([whoAmI(ME), deleteOk(/\/sobjects\/Account\/001OURS$/)]);
  const { session } = await open(fetchFn, PROFILE, recorded([["Account", "001OURS"], ["Opportunity", "006OURS"]]));

  assert.equal(await session.delete("Account", "001OURS"), "deleted");
  assert.deepEqual(deletes(calls), ["Account/001OURS"]);
  assert.deepEqual(recordReads(calls), [], "nothing selects the record, its creator or anything else");
  assert.equal(calls.filter((c) => /\/describe$/.test(c.url)).length, 0, "no describe");
  assert.equal(calls.filter((c) => c.url.endsWith("/sobjects")).length, 0, "no object catalog");
});

// Pins the reviewer's requirement: identical ledgered records with different creators — the creator must not
// change the decision.
test("guard — the same recorded Id is deleted whoever created it, and the creator is never asked", async () => {
  for (const creator of [ME, SOMEONE_ELSE]) {
    const { fetchFn, calls } = fakeOrg([
      whoAmI(ME),
      createdBy("Account", [{ Id: "001SAME", CreatedById: creator }]),
      deleteOk(/\/sobjects\/Account\/001SAME$/),
    ]);
    const { session } = await open(fetchFn, PROFILE, recorded([["Account", "001SAME"]]));

    assert.equal(await session.delete("Account", "001SAME"), "deleted", `creator ${creator}`);
    assert.deepEqual(deletes(calls), ["Account/001SAME"], `creator ${creator}`);
    assert.equal(queries(calls).filter((q) => q.includes("CreatedById")).length, 0, `creator ${creator}: not asked`);
  }
});

test("guard — an Id that is not in the run's ledger file is refused and no DELETE is sent", async () => {
  const { fetchFn, calls } = fakeOrg([whoAmI(ME), deleteOk(/\/sobjects\//)]);
  // The ledger holds a DIFFERENT Account, and the same Id under ANOTHER object.
  const { session } = await open(fetchFn, PROFILE, recorded([["Account", "001OTHER"], ["Contact", "001STRAY"]]));

  await assert.rejects(
    () => session.delete("Account", "001STRAY"),
    (e: Error) => {
      assert.ok(e instanceof DeleteRefusedError);
      assert.match(e.message, /not recorded by this run: no line for Account 001STRAY in its ledger file/);
      return true;
    },
  );
  assert.deepEqual(deletes(calls), [], "a refusal never sends a DELETE");
});

test("guard — an Id recorded under ANOTHER run id is refused for this run, and allowed for that run", async () => {
  const { fetchFn, calls } = fakeOrg([whoAmI(ME), deleteOk(/\/sobjects\/Account\/001OTHERRUN$/)]);
  const { file, ledger } = ledgerFor("run-mine");
  new RecoveryLedger(file, "run-other", "demo").append("Account", "001OTHERRUN", { Name: "theirs" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  await assert.rejects(() => session.delete("Account", "001OTHERRUN"), /not recorded by this run/);
  assert.deepEqual(deletes(calls), [], "refused for this run: no DELETE");

  assert.equal(await session.delete("Account", "001OTHERRUN", { runId: "run-other" }), "deleted");
  assert.deepEqual(deletes(calls), ["Account/001OTHERRUN"]);
});

test("guard — the 15- and the 18-character form of a recorded Id match each other", async () => {
  const id15 = "001ABCDEFGHIJKL";
  const id18 = `${id15}XYZ`;
  // Ledger holds 18, delete by 15.
  const a = fakeOrg([whoAmI(ME), deleteOk(/\/sobjects\/Account\//)]);
  const sa = await open(a.fetchFn, PROFILE, recorded([["Account", id18]]));
  assert.equal(await sa.session.delete("Account", id15), "deleted");
  assert.deepEqual(deletes(a.calls), [`Account/${id15}`]);
  // Ledger holds 15, delete by 18.
  const b = fakeOrg([whoAmI(ME), deleteOk(/\/sobjects\/Account\//)]);
  const sb = await open(b.fetchFn, PROFILE, recorded([["Account", id15]]));
  assert.equal(await sb.session.delete("Account", id18), "deleted");
  assert.deepEqual(deletes(b.calls), [`Account/${id18}`]);
});

test("guard — a recorded record the org no longer has answers already-gone (the org decides, not the guard)", async () => {
  // The Recycle Bin is purged by the platform; a guard that refused hard-purged Ids would leave every old
  // trail un-finalisable.
  const { fetchFn, calls } = fakeOrg([
    whoAmI(ME),
    {
      match: /\/sobjects\/Account\/001PURGED/,
      method: "DELETE",
      respond: () => json([{ errorCode: "ENTITY_IS_DELETED", message: "entity is deleted" }], 400),
    },
  ]);
  const { session } = await open(fetchFn, PROFILE, recorded([["Account", "001PURGED"]]));
  assert.equal(await session.delete("Account", "001PURGED"), "already-gone");
  assert.deepEqual(deletes(calls), ["Account/001PURGED"]);
});

// The run's identity is asked at OPEN (it is recorded in the ledger for a later recovery), so an org that
// will not say who a token is refuses the whole session — before anything can be created, let alone deleted.
test("guard — a run whose own identity cannot be resolved never opens, so nothing is created or deleted", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/services\/oauth2\/userinfo$/, respond: () => json({ organization_id: "00D1" }) }, // no user_id
    deleteOk(/\/sobjects\//),
  ]);
  await assert.rejects(() => open(fetchFn, PROFILE, recorded([["Account", "001X"]])), /would not say which user/);
  assert.deepEqual(deletes(calls), []);
});

test("guard — the guard's reads are not paced at write speed; the delete still is", async () => {
  const { fetchFn } = fakeOrg([whoAmI(ME), deleteOk(/\/sobjects\//)]);
  const pace = paceSpy();
  const { session } = await open(fetchFn, PROFILE, recorded([["Account", "001OURS"]]), pace);
  await session.delete("Account", "001OURS");
  assert.deepEqual(pace.waited, [1500]);
});

// ── A record held only in the session's memory is refused ──

test("guard — a record held only in memory (its ledger line was refused) is refused by session.delete: no DELETE sent", async () => {
  const { fetchFn, calls } = fakeOrg([whoAmI(ME), deleteOk(/\/sobjects\//)]);
  const { session } = await open(fetchFn, PROFILE, ledgerFor().ledger);
  // The session remembers the Id (as `unrecorded` does) but no ledger FILE holds it.
  (session.unrecorded as Array<{ sobject: string; id: string; fields: Record<string, string> }>).push({ sobject: "Account", id: "001MEM", fields: {} });

  await assert.rejects(
    () => session.delete("Account", "001MEM"),
    (e: Error) => {
      assert.ok(e instanceof DeleteRefusedError);
      assert.match(e.message, /not recorded by this run/);
      return true;
    },
  );
  assert.deepEqual(deletes(calls), [], "an Id only in memory is never sent a DELETE");
});

// ── Through cleanupRun ──

test("cleanupRun — the guard reads the ledger of the run being cleaned, not the session's own", async () => {
  const { fetchFn, calls } = fakeOrg([whoAmI(ME), ordersOnAccount(), deleteOk(/\/sobjects\//)]);
  const { file, ledger } = ledgerFor("run-mine");
  new RecoveryLedger(file, "run-kept", "demo").append("Account", "001KEPT", { Name: "kept" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  const summary = await cleanupRun(session, "run-kept");
  assert.deepEqual(summary.deleted.map((d) => d.id), ["001KEPT"]);
  assert.deepEqual(deletes(calls), ["Account/001KEPT"]);
});

// ══════════════════════════════════════════════════════════
// ── DeleteGuard.check directly — verdicts, no session ──────
// ══════════════════════════════════════════════════════════

const guardLine = (sobject: string, id: string): LedgerRecord => ({ runId: "r1", org: "demo", createdAt: new Date().toISOString(), sobject, id, fields: {} });

test("DeleteGuard.check — a recorded Id is allowed, with no `visible` property", async () => {
  const v = await new DeleteGuard({ ledger: () => [guardLine("Account", "001A")] }).check("Account", "001A");
  assert.equal(v.allowed, true);
  assert.equal("visible" in v, false);
});

test("DeleteGuard.check — an Id with no line is refused with the not-recorded reason", async () => {
  const v = await new DeleteGuard({ ledger: () => [guardLine("Account", "001OTHER")] }).check("Account", "001STRAY");
  assert.equal(v.allowed, false);
  assert.match((v as { reason: string }).reason, /not recorded by this run/);
});

test("DeleteGuard.check — a ledger that throws is a refusal, and check itself does not throw", async () => {
  const guard = new DeleteGuard({
    ledger: () => {
      throw new Error("disk gone");
    },
  });
  const v = await guard.check("Account", "001A");
  assert.equal(v.allowed, false);
  assert.match((v as { reason: string }).reason, /ledger could not be read/);
});
