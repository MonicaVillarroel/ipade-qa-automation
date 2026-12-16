import { strict as assert } from "node:assert";
import { test } from "node:test";
import { adoptionsOf, identitiesOf, LedgerWriteError, OrgConnection, readAllRuns, RecoveryLedger } from "@rlm/infra";
import { cleanupRun, CleanupIncompleteError } from "./cleanup";
import { defaultNamingPolicy, namingPolicy, testDataNameFormat } from "./naming";
import { CleanupOrgMismatchError, LedgerLostError, WriteSession } from "./write";
import {
  auth,
  createOk,
  deleteOk,
  fakeOrg,
  ordersOnAccount,
  json,
  ledgerFor,
  ME,
  openSession as open,
  ownedByMe,
  paceSpy,
  PROFILE,
  whoAmI,
} from "./test-support";

// Every delete passes the guard (`delete-guard.ts`), which asks the org who we are, who created the
// record and what would cascade — `ownedByMe` answers those three in the shape our own records produce.
// The guard's own proofs, positive and negative, are in `delete-guard.test.ts`.

// The harness lives in `test-support.ts` — a real OrgConnection over a fake fetch, shared by
// three test files. See its header for why it is not a structural double.

// ══ the gate is not a call you can forget — it is the only door ══

test("open — refuses when writesAllowed is not set, naming the file to edit", async () => {
  const { fetchFn } = fakeOrg([]);
  const conn = new OrgConnection({ ...PROFILE, writesAllowed: false }, auth(), undefined, fetchFn);
  await assert.rejects(
    () => WriteSession.open({ conn, ledger: ledgerFor().ledger }),
    /writesAllowed is not true.*org\/demo\.json/s,
  );
});

test("open — refuses a permission with no stated reason", async () => {
  const { fetchFn } = fakeOrg([]);
  const profile = { ...PROFILE, writesAllowedReason: "   " };
  const conn = new OrgConnection(profile, auth(), undefined, fetchFn);
  await assert.rejects(
    () => WriteSession.open({ conn, ledger: ledgerFor().ledger }),
    /without writesAllowedReason/,
  );
});

// The org half. The config permits writing; the org's own facts do not.
test("open — refuses when the ORG looks like production, however willing the config is", async () => {
  const prod = {
    records: [
      { Name: "Real Co", IsSandbox: false, OrganizationType: "Enterprise Edition", TrialExpirationDate: null },
    ],
    totalSize: 1,
    done: true,
  };
  const { fetchFn } = fakeOrg([], prod);
  const conn = new OrgConnection(PROFILE, auth(), undefined, fetchFn);
  await assert.rejects(() => WriteSession.open({ conn, ledger: ledgerFor().ledger }), /looks like production/);
});

test("open — a sandbox passes, and `because` names BOTH halves", async () => {
  const { fetchFn } = fakeOrg([]);
  const { session } = await open(fetchFn);
  assert.match(session.because, /config: unit test/);
  assert.match(session.because, /org: sandbox \(IsSandbox true\)/);
  assert.equal(session.classification.isSandbox, true);
});

// ══ two identities — the one that acts, the one that cleans up ══

const whoIs = (orgId: string) => ({ match: /\/services\/oauth2\/userinfo$/, respond: () => json({ organization_id: orgId, user_id: ME }) });
const orgReads = (calls: Array<{ url: string }>) => calls.filter((c) => c.url.includes("Organization")).length;

/** An acting org and a cleanup org, each a real OrgConnection over its own fake fetch. */
function twoIdentities(actingHandlers: Parameters<typeof fakeOrg>[0], cleanupHandlers: Parameters<typeof fakeOrg>[0]) {
  const acting = fakeOrg(actingHandlers);
  const cleaning = fakeOrg(cleanupHandlers);
  return {
    acting,
    cleaning,
    conn: new OrgConnection(PROFILE, auth(), undefined, acting.fetchFn),
    cleanupConn: new OrgConnection(PROFILE, auth(), undefined, cleaning.fetchFn),
  };
}

test("open — with a cleanup identity, the GATE reads the org through it, never through the acting one", async () => {
  // A seller may not be able to read Organization; the gate must not depend on who is being tested.
  const t = twoIdentities([whoIs("00D1")], [whoIs("00D1")]);
  const session = await WriteSession.open({ conn: t.conn, cleanupConn: t.cleanupConn, ledger: ledgerFor().ledger });
  assert.equal(orgReads(t.acting.calls), 0, "the acting identity must not be asked for the org's facts");
  assert.equal(orgReads(t.cleaning.calls), 1);
  assert.notEqual(session.cleanup, session);
});

test("open — NEGATIVE CONTROL: identities from two different orgs are refused before the gate is read", async () => {
  const t = twoIdentities([whoIs("00D1")], [whoIs("00D2")]);
  await assert.rejects(
    () => WriteSession.open({ conn: t.conn, cleanupConn: t.cleanupConn, ledger: ledgerFor().ledger }),
    (e: Error) => e instanceof CleanupOrgMismatchError && e.actingOrgId === "00D1" && e.cleanupOrgId === "00D2",
  );
  assert.equal(orgReads(t.cleaning.calls) + orgReads(t.acting.calls), 0, "a refusal must come before the gate");
});

// Asked exactly once even with ONE identity: the answer is the run's identity line in the ledger, which a
// recovery acting as another user reads to know whose records these are.
test("open — no cleanup identity: cleanup IS the session, and the org is asked once who it is, recorded in the ledger", async () => {
  const { fetchFn, calls } = fakeOrg([]);
  const { file, ledger } = ledgerFor();
  const { session } = await open(fetchFn, PROFILE, ledger);
  assert.equal(session.cleanup, session);
  assert.equal(calls.filter((c) => c.url.includes("userinfo")).length, 1);
  assert.deepEqual([...(identitiesOf(file, "run-1").get("00D1") ?? [])], [ME]);
});

test("cleanup identity — creates go through the actor, deletes through the cleaner, and the Order the actor made may be reverted", async () => {
  const t = twoIdentities(
    [whoAmI(ME, "00D1"), createOk("Account", "001A"), createOk("Order", "801O")],
    [
      // The delete guard asks the cleaner's connection who created each record; the actor did.
      ...ownedByMe([["Account", "001A"], ["Order", "801O"]]),
      { match: /\/sobjects\/Order\/801O$/, method: "PATCH", respond: () => new Response(null, { status: 204 }) },
      deleteOk(/\/sobjects\/(Order\/801O|Account\/001A)$/),
      // The Order tripwire asks the CLEANER's connection what hangs off the Account before deleting it;
      // by then the run's own Order is gone, so the answer is none.
      ordersOnAccount(),
    ],
  );
  const { ledger } = ledgerFor();
  const session = await WriteSession.open({
    conn: t.conn,
    cleanupConn: t.cleanupConn,
    ledger,
    paceOptions: paceSpy().options,
  });
  await session.create("Account", { Name: "a" });
  await session.create("Order", { Name: "o" });

  // `mine` is shared: without it the cleanup session would refuse to touch a record it did not create.
  await session.cleanup.update("Order", "801O", { Status: "Draft" });
  const summary = await cleanupRun(session.cleanup);

  assert.deepEqual(summary.deleted.map((d) => d.id), ["801O", "001A"], "children before parents, by recorded Id");
  const writes = (calls: Array<{ method: string; url: string }>) => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url.replace(/^.*\/sobjects/, "")}`);
  assert.deepEqual(writes(t.acting.calls), ["POST /Account", "POST /Order"]);
  assert.deepEqual(writes(t.cleaning.calls), ["PATCH /Order/801O", "DELETE /Order/801O", "DELETE /Account/001A"]);
});

// ══ create — the ordering that closes the crash window ══

test("create — the id reaches the ledger, with the readable name beside it", async () => {
  const { fetchFn } = fakeOrg([
    { match: /\/sobjects\/Account$/, method: "POST", respond: () => json({ id: "001AAA", success: true }, 201) },
  ]);
  const { session, ledger } = await open(fetchFn);

  const id = await session.create("Account", { Name: "T_QA_ACCOUNT_0728_1200_abc123" }, {
    Name: "T_QA_ACCOUNT_0728_1200_abc123",
  });

  assert.equal(id, "001AAA");
  const recorded = readAllRuns(ledger.file).get("run-1")!;
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.sobject, "Account");
  assert.equal(recorded[0]!.id, "001AAA");
  assert.equal(recorded[0]!.fields["Name"], "T_QA_ACCOUNT_0728_1200_abc123");
});

// THE LOAD-BEARING ORDERING. If an id came back, a record may exist — so it is recorded
// BEFORE the response is judged. Judging first would leave exactly the window that
// append-on-create exists to close.
test("create — an id that arrives with success:false is STILL recorded, then throws", async () => {
  const { fetchFn } = fakeOrg([
    {
      match: /\/sobjects\/Account$/,
      method: "POST",
      respond: () => json({ id: "001BBB", success: false, errors: [{ message: "partial" }] }, 201),
    },
  ]);
  const { session, ledger } = await open(fetchFn);

  await assert.rejects(() => session.create("Account", { Name: "x" }), /did not return a usable id/);
  const recorded = readAllRuns(ledger.file).get("run-1")!;
  assert.equal(recorded.length, 1, "the record is recoverable even though the create is reported failed");
  assert.equal(recorded[0]!.id, "001BBB");
});

test("create — no id at all records nothing and throws", async () => {
  const { fetchFn } = fakeOrg([
    { match: /\/sobjects\/Account$/, method: "POST", respond: () => json({ success: false, errors: [] }, 200) },
  ]);
  const { session, ledger } = await open(fetchFn);
  await assert.rejects(() => session.create("Account", {}), /did not return a usable id/);
  assert.equal(readAllRuns(ledger.file).size, 0);
});

test("create — the POST carries the fields, to the sobject named", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/sobjects\/Account$/, method: "POST", respond: () => json({ id: "001CCC", success: true }, 201) },
  ]);
  const { session } = await open(fetchFn);
  await session.create("Account", { Name: "n", Description: "d" });
  const post = calls.find((c) => c.method === "POST")!;
  assert.match(post.url, /\/services\/data\/v62\.0\/sobjects\/Account$/);
  assert.deepEqual(post.body, { Name: "n", Description: "d" });
});

// Hard rule #8 lives inside the primitive, so no caller can forget it.
test("create and delete each pace afterwards; a read does not", async () => {
  const { fetchFn } = fakeOrg([
    ...ownedByMe([["Account", "001DDD"]]),
    { match: /\/sobjects\/Account$/, method: "POST", respond: () => json({ id: "001DDD", success: true }, 201) },
    { match: /\/sobjects\/Account\/001DDD/, method: "DELETE", respond: () => new Response(null, { status: 204 }) },
    { match: /\/sobjects\/Account\/001DDD/, method: "GET", respond: () => json({ Id: "001DDD", Name: "n" }) },
  ]);
  const pace = paceSpy();
  const { session } = await open(fetchFn, PROFILE, ledgerFor().ledger, pace);

  await session.create("Account", { Name: "n" });
  assert.equal(pace.waited.length, 1);
  await session.readBack("Account", "001DDD", ["Name"]);
  assert.equal(pace.waited.length, 1, "a read is never paced at write speed");
  await session.delete("Account", "001DDD");
  assert.equal(pace.waited.length, 2);
  // `unit` range with random()=0.5 → the midpoint of [1000, 2000].
  assert.deepEqual(pace.waited, [1500, 1500]);
});

// ══ delete — cleanup has to be re-runnable ══

test("delete — a 204 is a delete", async () => {
  const { fetchFn } = fakeOrg([
    ...ownedByMe([["Account", "001EEE"]]),
    { match: /\/sobjects\/Account\/001EEE/, method: "DELETE", respond: () => new Response(null, { status: 204 }) },
  ]);
  const recorded = ledgerFor().ledger;
  recorded.append("Account", "001EEE");
  const { session } = await open(fetchFn, PROFILE, recorded);
  assert.equal(await session.delete("Account", "001EEE"), "deleted");
});

test("delete — an already-deleted record is an outcome, not a failure", async () => {
  const { fetchFn } = fakeOrg([
    ...ownedByMe([["Account", "001FFF"]]),
    {
      match: /\/sobjects\/Account\/001FFF/,
      method: "DELETE",
      respond: () => json([{ errorCode: "ENTITY_IS_DELETED", message: "entity is deleted" }], 400),
    },
  ]);
  const recorded = ledgerFor().ledger;
  recorded.append("Account", "001FFF");
  const { session } = await open(fetchFn, PROFILE, recorded);
  assert.equal(await session.delete("Account", "001FFF"), "already-gone");
});

test("delete — a REAL refusal surfaces instead of being read as already-gone", async () => {
  const { fetchFn } = fakeOrg([
    ...ownedByMe([["Account", "001GGG"]]),
    {
      match: /\/sobjects\/Account\/001GGG/,
      method: "DELETE",
      respond: () =>
        json([{ errorCode: "DELETE_FAILED", message: "Your attempt to delete could not be completed" }], 400),
    },
  ]);
  const recorded = ledgerFor().ledger;
  recorded.append("Account", "001GGG");
  const { session } = await open(fetchFn, PROFILE, recorded);
  await assert.rejects(() => session.delete("Account", "001GGG"), /DELETE_FAILED/);
});

test("readBack — a missing record is null, and a present one is the row", async () => {
  const { fetchFn } = fakeOrg([
    { match: /\/sobjects\/Account\/001HHH/, method: "GET", respond: () => json({ Id: "001HHH", Name: "n" }) },
  ]);
  const { session } = await open(fetchFn);
  assert.deepEqual(await session.readBack("Account", "001HHH", ["Name"]), { Id: "001HHH", Name: "n" });
  assert.equal(await session.readBack("Account", "001ZZZ", ["Name"]), null);
});

// ══ presence — telling "removed" from "in the Recycle Bin" ══
//
// MEASURED on a live org 2026-07-28: after this module's first real delete, the row answered
// `IsDeleted = true` through /queryAll while being invisible to every ordinary query. So a
// delete that "worked" and a record that no longer exists are two different claims, and
// `readBack` cannot tell them apart — both are a 404.

const queryAll = (records: Array<Record<string, unknown>>) => ({
  match: /\/queryAll\?q=/,
  method: "GET",
  respond: () => json({ records, totalSize: records.length, done: true }),
});

test("presence — a soft-deleted row is `recycle-bin`, not `absent`", async () => {
  const { fetchFn } = fakeOrg([queryAll([{ Id: "001SOFT", IsDeleted: true }])]);
  const { session } = await open(fetchFn);
  assert.equal(await session.presence("Account", "001SOFT"), "recycle-bin");
});

test("presence — a live row is `present`, and no row at all is `absent`", async () => {
  const live = await open(fakeOrg([queryAll([{ Id: "001LIVE", IsDeleted: false }])]).fetchFn);
  assert.equal(await live.session.presence("Account", "001LIVE"), "present");

  const none = await open(fakeOrg([queryAll([])]).fetchFn);
  assert.equal(await none.session.presence("Account", "001NONE"), "absent");
});

test("presence — the id is escaped into the SOQL, never interpolated raw", async () => {
  const { fetchFn, calls } = fakeOrg([queryAll([])]);
  const { session } = await open(fetchFn);
  await session.presence("Account", "001'OR Name!='");
  const q = decodeURIComponent(calls.find((c) => c.url.includes("/queryAll"))!.url);
  assert.match(q, /WHERE Id = '001\\'OR Name!=\\''/);
});

// ══ NamingPolicy — the base default ══

const AT = new Date(2026, 6, 28, 10, 15, 42);

test("naming — the DATA-LAYOUT §5 shape, every part in order", () => {
  const name = defaultNamingPolicy.testDataName({
    kind: "account",
    method: "API",
    scenario: "commercial-quote",
    now: AT,
    runShort: "b7e2d4",
  });
  assert.equal(name, "T_QA_A_COMMERCIAL-QUOTE_0728_101542_b7e2d4");
});

// The budget this shape is held to. Downstream billing and provisioning systems cap name lengths, and a
// truncated name loses its RIGHT-hand end — which is `runShort`, the join back to the report. So the
// ceiling is asserted rather than left to be rediscovered when a record arrives there truncated.
test("naming — the whole name stays inside the downstream length budget", () => {
  const name = defaultNamingPolicy.testDataName({
    kind: "account",
    method: "API",
    scenario: "Q1L",
    now: AT,
    runShort: "b7e2d4",
    index: 12,
  });
  assert.equal(name, "T_QA_A_Q1L_0728_101542_b7e2d4_12");
  // 40, not 80: the tightest cap measured on the systems these records reach, with the index part
  // present — the widest the name ever gets for one engagement's own prefix.
  assert.ok(name.length <= 40, `name is ${name.length} chars, over the 40-char budget: ${name}`);
});

// The kind is NOT in the name. It read twice on a scenario that already said it
// (`…_CREATE-QUOTE_QUOTE_…`), and it is redundant everywhere a name is read.
test("naming — the record kind is not part of the name", () => {
  const of = (scenario: string, kind: string) =>
    defaultNamingPolicy.testDataName({ kind, method: "API", scenario, now: AT, runShort: "b7e2d4" });

  assert.equal(of("create-quote", "quote"), "T_QA_A_CREATE-QUOTE_0728_101542_b7e2d4");
  assert.equal(of("product-to-cart", "quote"), "T_QA_A_PRODUCT-TO-CART_0728_101542_b7e2d4");
  // The accepted consequence: one run's Account, Opportunity and Quote share a name. They are always
  // created together, so the name identifies the RUN and the object type distinguishes the record.
  assert.equal(of("create-quote", "account"), of("create-quote", "quote"));
  assert.equal(of("create-quote", "opportunity"), of("create-quote", "quote"));
});

test("naming — scenario is optional and simply absent, never an empty part", () => {
  const name = defaultNamingPolicy.testDataName({
    kind: "quote",
    method: "API",
    now: AT,
    runShort: "b7e2d4",
  });
  assert.equal(name, "T_QA_A_0728_101542_b7e2d4");
  assert.ok(!name.includes("__"), "an omitted part must not leave a doubled separator");
});

// The defect this part exists for: with the method inside the client's prefix, a UI run created
// records whose names said API. Same policy, same run — only the executor differs.
//
// Rendered as ONE letter since 2026-08-18 (the length budget), which does not weaken the rule: what
// matters is that the two doors cannot produce the same name, not how many characters say so.
test("naming — the method is in the name, so a UI record never claims to be an API one", () => {
  const of = (method: "API" | "UI") =>
    defaultNamingPolicy.testDataName({ kind: "quote", method, now: AT, runShort: "b7e2d4" });
  assert.match(of("API"), /_A_0728_/);
  assert.match(of("UI"), /_U_0728_/);
  assert.notEqual(of("API"), of("UI"));
  // The negative half, and it names a token that can only come from the long form: a rendering that
  // quietly went back to `API`/`UI` would still satisfy the two assertions above.
  assert.ok(!of("API").includes("_API_"), "the method must render short, not as the accepted long form");
  assert.ok(!of("UI").includes("_UI_"), "the method must render short, not as the accepted long form");
});

// The dashboard shows this BEFORE a run, because the two parts that make a name unique — the stamp and the
// run's short id — exist only once the run starts. It is derived from the policy itself, never typed: the form
// once showed `…_QUOTE-WITH-ONE-LINE_…` while the run named the quote `…_Q1L_…`, and nobody could find it.
test("naming — the format shown before a run is the policy's own name, its run-time parts as placeholders", () => {
  assert.equal(
    testDataNameFormat(namingPolicy("TX"), { kind: "quote", method: "API", scenario: "Q1L" }),
    "TX_A_Q1L_<MMDD_HHMMSS>_<run>",
  );
  assert.equal(testDataNameFormat(defaultNamingPolicy, { kind: "quote", method: "UI" }), "T_QA_U_<MMDD_HHMMSS>_<run>");
});

// Not defaulted to "API": a record named for the wrong executor is a false statement in an org a
// client is shown, and the caller always knows which one it is.
test("naming — an unknown method is refused, not assumed", () => {
  assert.throws(
    () =>
      defaultNamingPolicy.testDataName({
        kind: "quote",
        method: "REST" as unknown as "API",
        now: AT,
        runShort: "b7e2d4",
      }),
    /needs method "API" or "UI"/,
  );
});

// `_` is the part separator, so a part carrying one would silently ADD a part.
//
// The first version of this test asserted a fixed split count and FAILED — because the prefix
// itself may contain `_` ("T_QA", "Test_AR"). That is worth keeping as the lesson: a name cannot be
// parsed by counting parts from the left, because the client owns the left end and may put any
// number of separators in it. What the format does guarantee is that no OTHER part adds one, so a
// scenario contributes exactly as many parts as a hyphenated one.
test("naming — a part cannot smuggle in a separator", () => {
  const of = (scenario: string) =>
    defaultNamingPolicy.testDataName({ kind: "quote", method: "API", scenario, now: AT, runShort: "b7e2d4" });

  const messy = of("commercial_quote with spaces");
  assert.equal(messy, "T_QA_A_COMMERCIAL-QUOTE-WITH-SPACES_0728_101542_b7e2d4");
  assert.equal(
    messy.split("_").length,
    of("already-hyphenated").split("_").length,
    "an underscore in a scenario must not add a part",
  );
});

test("naming — index is 1-based and padded, so bulk rows sort the way they read", () => {
  const of = (index: number) =>
    defaultNamingPolicy.testDataName({ kind: "quote", method: "API", now: AT, runShort: "b7e2d4", index });
  assert.match(of(2), /_b7e2d4_02$/);
  assert.match(of(11), /_b7e2d4_11$/);
  assert.ok(of(2) < of(11), "padded so string order matches numeric order");
});

// A silent "" here would produce names that look right and collide under exactly the
// conditions runShort exists for.
test("naming — a missing runShort is refused, not defaulted", () => {
  assert.throws(
    () => defaultNamingPolicy.testDataName({ kind: "quote", method: "API", now: AT, runShort: " " }),
    /without runShort/,
  );
});

test("naming — the prefix is the only thing an engagement needs to change", () => {
  const client = namingPolicy("TXX");
  assert.equal(client.testDataPrefix, "TXX");
  assert.equal(
    client.testDataName({ kind: "quote", method: "UI", now: AT, runShort: "aa11" }),
    "TXX_U_0728_101542_aa11",
  );
  assert.throws(() => namingPolicy("  "), /non-empty testDataPrefix/);
});

// The scenario part is a CODE, and the base neither shortens nor validates one: an engagement passing
// its full scenario name still gets it, because an org with no downstream length limit is entitled to
// the readable form. What the base owes is that the choice is the CALLER's and is visible.
test("naming — the scenario part is passed through verbatim, long or short", () => {
  const of = (scenario: string) =>
    namingPolicy("TXX").testDataName({ kind: "quote", method: "API", scenario, now: AT, runShort: "aa11" });
  assert.equal(of("Q1L"), "TXX_A_Q1L_0728_101542_aa11");
  assert.equal(of("quote-with-one-line"), "TXX_A_QUOTE-WITH-ONE-LINE_0728_101542_aa11");
  // The 16 characters the code buys back, which is the whole reason `FlowScenario.code` exists.
  assert.equal(of("quote-with-one-line").length - of("Q1L").length, 16);
});

// ══════════════════════════════════════════════════════════
// ── cleanupRun — deletes by recorded Id, children first ────
// ══════════════════════════════════════════════════════════
//
// These live here rather than in a `cleanup.test.ts` for one reason: they need the same
// fake-org harness above, and a second copy of it would be a second variant of one pattern —
// the defect this project's reuse rule exists to prevent. There is no shared test-support
// convention in this repo yet, and inventing one for five tests is the worse trade.

/** A run that created a parent then a child — the order the ledger records. */
function parentThenChild(ledger: RecoveryLedger) {
  ledger.append("Account", "001PARENT", { Name: "T_QA_ACCOUNT_0728_1200_abc123" });
  ledger.append("Order", "801CHILD", { Name: "T_QA_ORDER_0728_1200_abc123" });
}

/** The guard's answers for that run. */
const ownsParentAndChild = () => ownedByMe([["Account", "001PARENT"], ["Order", "801CHILD"]]);

test("cleanupRun — deletes children before parents, and only recorded Ids", async () => {
  const { fetchFn, calls } = fakeOrg([...ownsParentAndChild(), ordersOnAccount(), deleteOk(/\/sobjects\//)]);
  const { ledger } = ledgerFor();
  parentThenChild(ledger);
  const { session } = await open(fetchFn, PROFILE, ledger);

  const summary = await cleanupRun(session);

  assert.deepEqual(
    calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]),
    ["Order/801CHILD", "Account/001PARENT"],
    "creation order reversed IS children-before-parents",
  );
  assert.equal(summary.failed.length, 0);
  // The id is what gets deleted; the name is what a human reads in the summary.
  assert.deepEqual(summary.deleted, [
    { sobject: "Order", id: "801CHILD", name: "T_QA_ORDER_0728_1200_abc123" },
    { sobject: "Account", id: "001PARENT", name: "T_QA_ACCOUNT_0728_1200_abc123" },
  ]);
});

test("cleanupRun — an already-gone record is not a failure", async () => {
  const { fetchFn } = fakeOrg([
    ...ownsParentAndChild(),
    ordersOnAccount(),
    {
      match: /\/sobjects\/Order\/801CHILD/,
      method: "DELETE",
      respond: () => json([{ errorCode: "ENTITY_IS_DELETED", message: "entity is deleted" }], 400),
    },
    deleteOk(/\/sobjects\/Account/),
  ]);
  const { ledger } = ledgerFor();
  parentThenChild(ledger);
  const { session } = await open(fetchFn, PROFILE, ledger);

  const summary = await cleanupRun(session);
  assert.deepEqual(summary.alreadyGone, [{ sobject: "Order", id: "801CHILD" }]);
  assert.equal(summary.deleted.length, 1);
  assert.equal(summary.failed.length, 0);
});

// Behaviour 1 + 2 together: every record gets its attempt, and the partial reaches the
// caller as a failure so `runWithCleanup` keeps the trail.
test("cleanupRun — one refusal does not stop the rest, and the call THROWS at the end", async () => {
  // A Contact rather than an Order refuses here: a refused ORDER stays on its Account, and then the Order
  // tripwire (below) rightly keeps the Account too — a different behaviour with its own tests.
  const { fetchFn, calls } = fakeOrg([
    ...ownedByMe([["Account", "001PARENT"], ["Contact", "003CHILD"]]),
    ordersOnAccount(),
    {
      match: /\/sobjects\/Contact\/003CHILD/,
      method: "DELETE",
      respond: () => json([{ errorCode: "DELETE_FAILED", message: "could not be completed" }], 400),
    },
    deleteOk(/\/sobjects\/Account/),
  ]);
  const { ledger } = ledgerFor();
  ledger.append("Account", "001PARENT", { Name: "T_QA_ACCOUNT_0728_1200_abc123" });
  ledger.append("Contact", "003CHILD", { Name: "T_QA_CONTACT_0728_1200_abc123" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  await assert.rejects(
    () => cleanupRun(session),
    (e: Error) => {
      assert.equal(e.name, "CleanupIncompleteError");
      const { summary } = e as CleanupIncompleteError;
      assert.deepEqual(summary.failed.map((f) => f.id), ["003CHILD"]);
      assert.deepEqual(summary.deleted.map((f) => f.id), ["001PARENT"]);
      assert.match(e.message, /1 record\(s\) remain/);
      return true;
    },
  );
  // 3, not 2: pass 1 attempts both, and because the parent DID delete (progress), pass 2 retries the
  // one that refused. A permanent refusal costs one extra attempt; a blocked-by-ordering one gets
  // removed. See the retry test below for why that trade is worth making.
  assert.equal(
    calls.filter((c) => c.method === "DELETE").length,
    3,
    "the parent got its attempt, and the refused child was retried once progress had been made",
  );
});

// THE case this retry exists for, measured on a live org: `FulfillmentPlan` references its Order through
// a STRING field, so the schema shows no relationship — the plan is created later and therefore deleted
// EARLIER, and the platform refuses it ("associated with the following orders") until the Order is gone.
// Reverse-creation order cannot express a dependency the schema does not carry.
test("cleanupRun — a record blocked by one deleted later in the same pass is retried and removed", async () => {
  let orderGone = false;
  const { fetchFn, calls } = fakeOrg([
    ...ownedByMe([["Order", "801ORDER"], ["FulfillmentPlan", "13VPLAN"]]),
    ordersOnAccount(),
    {
      // The plan refuses while the Order still exists, and succeeds afterwards.
      match: /\/sobjects\/FulfillmentPlan\/13VPLAN/,
      method: "DELETE",
      respond: () =>
        orderGone
          ? new Response(null, { status: 204 })
          : json([{ errorCode: "DELETE_FAILED", message: "associated with the following orders" }], 400),
    },
    {
      match: /\/sobjects\/Order\/801ORDER/,
      method: "DELETE",
      respond: () => {
        orderGone = true;
        return new Response(null, { status: 204 });
      },
    },
  ]);
  const { ledger } = ledgerFor();
  // Creation order: Order first, then the plan — so reverse order attempts the PLAN first and fails.
  ledger.append("Order", "801ORDER", { Name: "00000662" });
  ledger.append("FulfillmentPlan", "13VPLAN", { Name: "SUCCESS" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  const summary = await cleanupRun(session);

  assert.deepEqual(
    summary.deleted.map((d) => d.sobject),
    ["Order", "FulfillmentPlan"],
    "pass 1 removed the Order; the plan followed on the retry, once its blocker was gone",
  );
  assert.equal(summary.failed.length, 0, "nothing remains, so cleanup does not throw");
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 3);
});

// The RECOVERY path has no steps to ask for a teardown, so a known lock gets one unlock attempt.
// Measured need: a retained fulfillment run leaves an Activated Order, and then the Order, its items,
// the plan and the ACCOUNT all refuse deletion forever.
test("cleanupRun — an activated Order is unlocked and then deleted on the retry", async () => {
  let activated = true;
  const { fetchFn, calls } = fakeOrg([
    ...ownedByMe([["Order", "801ACT"]]),
    ordersOnAccount(),
    {
      match: /\/sobjects\/Order\/801ACT/,
      method: "DELETE",
      respond: () =>
        activated
          ? json(
              [
                {
                  errorCode: "DELETE_FAILED",
                  message: "unable to modify activated or superseded order: cannot delete order",
                },
              ],
              400,
            )
          : new Response(null, { status: 204 }),
    },
    {
      // The unlock: Status back to Draft.
      match: /\/sobjects\/Order\/801ACT/,
      method: "PATCH",
      respond: () => {
        activated = false;
        return new Response(null, { status: 204 });
      },
    },
  ]);
  const { ledger } = ledgerFor();
  ledger.append("Order", "801ACT", { Name: "00000664" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  const summary = await cleanupRun(session);

  assert.deepEqual(summary.deleted.map((d) => d.id), ["801ACT"]);
  assert.equal(summary.failed.length, 0);
  const patch = calls.find((c) => c.method === "PATCH");
  assert.deepEqual(patch?.body, { Status: "Draft" }, "the lock this tool set is the only thing removed");
});

// The unlock is narrow ON PURPOSE: it must not turn every refusal into an attempt to mutate the record.
test("cleanupRun — a refusal that is not the activated-order lock is never unlocked", async () => {
  const { fetchFn, calls } = fakeOrg([
    ...ownedByMe([["Order", "801OTHER"]]),
    ordersOnAccount(),
    {
      match: /\/sobjects\/Order\/801OTHER/,
      method: "DELETE",
      respond: () => json([{ errorCode: "DELETE_FAILED", message: "some other reason entirely" }], 400),
    },
  ]);
  const { ledger } = ledgerFor();
  ledger.append("Order", "801OTHER", { Name: "x" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  await assert.rejects(() => cleanupRun(session), /1 record\(s\) remain/);
  assert.equal(calls.filter((c) => c.method === "PATCH").length, 0, "no record was modified");
});

// A refusal that is NOT about ordering must not loop: once a pass deletes nothing, the refusals are real.
test("cleanupRun — a permanent refusal stops after one retry rather than looping", async () => {
  const { fetchFn, calls } = fakeOrg([
    ...ownedByMe([["Account", "001STUCK"]]),
    ordersOnAccount(),
    {
      match: /\/sobjects\/Account\/001STUCK/,
      method: "DELETE",
      respond: () => json([{ errorCode: "DELETE_FAILED", message: "nope" }], 400),
    },
  ]);
  const { ledger } = ledgerFor();
  ledger.append("Account", "001STUCK", { Name: "stuck" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  await assert.rejects(() => cleanupRun(session), /1 record\(s\) remain/);
  assert.equal(
    calls.filter((c) => c.method === "DELETE").length,
    1,
    "no progress was made, so there was nothing to retry against",
  );
});

// Removing data that was kept on purpose has to be possible — it just has to be asked for.
test("cleanupRun — an explicit runId reaches another run's records, and only those", async () => {
  const { fetchFn, calls } = fakeOrg([...ownedByMe([["Account", "001KEPT"]]), ordersOnAccount(), deleteOk(/\/sobjects\//)]);
  const { file, ledger } = ledgerFor("run-mine");
  parentThenChild(ledger);
  new RecoveryLedger(file, "run-kept", "demo").append("Account", "001KEPT", { Name: "kept" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  const summary = await cleanupRun(session, "run-kept");
  assert.deepEqual(summary.deleted, [{ sobject: "Account", id: "001KEPT", name: "kept" }]);
  assert.deepEqual(
    calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]),
    ["Account/001KEPT"],
    "this run's own records were not touched",
  );
});

// ══════════════════════════════════════════════════════════
// ── The Order tripwire — hard rule #7 ──────────────────────
// ══════════════════════════════════════════════════════════
//
// Deleting an Account cascades its Draft Orders, so an Order this run did not create would leave the org
// as collateral. Each test names the token only the tripwire can produce.

test("tripwire — an Account carrying an Order this run did NOT create is never deleted", async () => {
  const { fetchFn, calls } = fakeOrg([ordersOnAccount(["801FOREIGN"]), deleteOk(/\/sobjects\//)]);
  const { ledger } = ledgerFor();
  ledger.append("Account", "001OURS", { Name: "T_QA_ACCOUNT_0728_1200_abc123" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  await assert.rejects(
    () => cleanupRun(session),
    (e: Error) => {
      const { summary } = e as CleanupIncompleteError;
      assert.deepEqual(summary.deleted, []);
      assert.match(summary.failed[0]!.error, /carries 1 Order record\(s\) \(801FOREIGN\)/);
      return true;
    },
  );
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 0, "no DELETE may reach the Account");
});

test("tripwire — our own Order still attached (it refused) keeps the Account too, and the trail survives", async () => {
  const { fetchFn, calls } = fakeOrg([
    ...ownsParentAndChild(),
    ordersOnAccount(["801CHILD"]),
    {
      match: /\/sobjects\/Order\/801CHILD/,
      method: "DELETE",
      respond: () => json([{ errorCode: "DELETE_FAILED", message: "could not be completed" }], 400),
    },
    deleteOk(/\/sobjects\/Account/),
  ]);
  const { ledger } = ledgerFor();
  parentThenChild(ledger);
  const { session } = await open(fetchFn, PROFILE, ledger);

  await assert.rejects(() => cleanupRun(session), /2 record\(s\) remain/);
  assert.deepEqual(
    calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]),
    ["Order/801CHILD"],
    "the Account was never sent a DELETE while the Order hung off it",
  );
});

test("tripwire — a check that cannot be made fails CLOSED", async () => {
  const { fetchFn, calls } = fakeOrg([
    {
      match: /\/query\?q=SELECT%20Id%20FROM%20Order%20WHERE%20AccountId/,
      method: "GET",
      respond: () => json([{ errorCode: "REQUEST_LIMIT_EXCEEDED", message: "limit" }], 403),
    },
    deleteOk(/\/sobjects\//),
  ]);
  const { ledger } = ledgerFor();
  ledger.append("Account", "001OURS", { Name: "T_QA_ACCOUNT_0728_1200_abc123" });
  const { session } = await open(fetchFn, PROFILE, ledger);

  await assert.rejects(
    () => cleanupRun(session),
    (e: Error) => {
      assert.match((e as CleanupIncompleteError).summary.failed[0]!.error, /could not check for Order rows/);
      return true;
    },
  );
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 0);
});

test("tripwire — an org without FulfillmentOrder is a fact, not a failed check; an attached one blocks", async () => {
  // Absent object: describe answers NOT_FOUND (the harness default) → skipped, and the Account goes.
  {
    const { fetchFn } = fakeOrg([...ownedByMe([["Account", "001OURS"]]), ordersOnAccount(), deleteOk(/\/sobjects\//)]);
    const { ledger } = ledgerFor();
    ledger.append("Account", "001OURS", { Name: "a" });
    const { session } = await open(fetchFn, PROFILE, ledger);
    const summary = await cleanupRun(session);
    assert.deepEqual(summary.deleted.map((d) => d.id), ["001OURS"]);
  }
  // Present object with a row attached → blocked by name.
  {
    const { fetchFn } = fakeOrg([
      ordersOnAccount(),
      {
        match: /\/sobjects\/FulfillmentOrder\/describe/,
        method: "GET",
        respond: () => json({ fields: [{ name: "Id", type: "id" }] }),
      },
      {
        match: /\/query\?q=SELECT%20Id%20FROM%20FulfillmentOrder%20WHERE%20AccountId/,
        method: "GET",
        respond: () => json({ totalSize: 1, done: true, records: [{ Id: "0a3FOREIGN" }] }),
      },
      deleteOk(/\/sobjects\//),
    ]);
    const { ledger } = ledgerFor();
    ledger.append("Account", "001OURS", { Name: "a" });
    const { session } = await open(fetchFn, PROFILE, ledger);
    await assert.rejects(() => cleanupRun(session), /carries 1 FulfillmentOrder record\(s\) \(0a3FOREIGN\)/);
  }
});

test("STANDARD_CLEANUP_OBJECTS covers every object a standard step adopts", async () => {
  const { STANDARD_STEPS } = await import("./steps/standard");
  const { STANDARD_CLEANUP_OBJECTS } = await import("./cleanup");
  const adopted = STANDARD_STEPS.flatMap((s) => (s.adopts ?? []).map((a) => a.sobject));
  assert.ok(adopted.length > 0, "the standard steps adopt nothing — this pin would be vacuous");
  for (const sobject of adopted) {
    assert.ok((STANDARD_CLEANUP_OBJECTS as readonly string[]).includes(sobject), `${sobject} is adopted but not listed`);
  }
});

// ══════════════════════════════════════════════════════════
// ── One cleanup: a lost ledger, a failed adoption, a recovery ──
// ══════════════════════════════════════════════════════════
//
// Three review findings, each reproduced before it was fixed: a create whose ledger line was lost went
// green and left the record; an adoption failure was logged and the trail finalized anyway; and the
// recovery path (`npm run cleanup`) never adopted at all, because the rules lived only in the run's memory.

const NOT_IN_FILE = /its ledger line could not be written, so its Id is in no ledger file — NOT deleted by this tool; remove it by hand/;

test("ledger lost — the create THROWS, the session stops creating, and the run's cleanup REPORTS the unrecorded Id and never deletes it", async () => {
  // A ledger that accepts the identity line at open and then refuses every created record — the disk filling
  // up mid-run. One that refuses from the start refuses the session at open, before anything exists.
  class FailingLedger extends RecoveryLedger {
    override append(): void {
      throw new LedgerWriteError(this.file, new Error("ENOSPC: no space left on device"));
    }
  }
  const lost = new FailingLedger(ledgerFor().file, "run-1", "demo");
  const { fetchFn, calls } = fakeOrg([
    createOk("Quote", "0Q0LOST"),
    ...ownedByMe([["Quote", "0Q0LOST"]]),
    deleteOk(/\/sobjects\/Quote\/0Q0LOST$/),
  ]);
  const { session } = await open(fetchFn, PROFILE, lost);

  await assert.rejects(() => session.create("Quote", { Name: "q" }), LedgerLostError);
  assert.deepEqual(session.unrecorded.map((u) => u.id), ["0Q0LOST"], "held in memory, not forgotten");
  await assert.rejects(() => session.create("Quote", { Name: "q2" }), /recovery ledger stopped accepting writes/);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1, "no second record was created");

  await assert.rejects(
    () => cleanupRun(session),
    (e: unknown) => {
      assert.ok(e instanceof CleanupIncompleteError);
      assert.deepEqual(e.summary.deleted, []);
      assert.deepEqual(e.summary.failed.map((f) => f.id), ["0Q0LOST"]);
      assert.match(e.summary.failed[0]!.error, NOT_IN_FILE);
      return true;
    },
  );
  assert.deepEqual(
    calls.filter((c) => c.method === "DELETE"),
    [],
    "no delete request of any kind is sent for an Id that is in no ledger file",
  );
});

test("ledger lost mid-run — the recorded Ids of the same run ARE still deleted, the unrecorded one is reported and never sent a DELETE", async () => {
  // Accepts the first line, then refuses.
  class FlakyLedger extends RecoveryLedger {
    broken = false;
    override append(sobject: string, id: string, fields?: Record<string, string>): void {
      if (this.broken) throw new LedgerWriteError(this.file, new Error("ENOSPC: no space left on device"));
      super.append(sobject, id, fields);
    }
  }
  const flaky = new FlakyLedger(ledgerFor().file, "run-1", "demo");
  const { fetchFn, calls } = fakeOrg([
    ...ownedByMe([["Quote", "0Q0KEPT"], ["Quote", "0Q0LOST"]]),
    deleteOk(/\/sobjects\/Quote\//),
  ]);
  const { session } = await open(fetchFn, PROFILE, flaky);
  session.own("Quote", "0Q0KEPT", { Name: "kept" });
  flaky.broken = true;
  assert.throws(() => session.own("Quote", "0Q0LOST", { Name: "lost" }), LedgerLostError);

  await assert.rejects(
    () => cleanupRun(session),
    (e: unknown) => {
      assert.ok(e instanceof CleanupIncompleteError);
      assert.deepEqual(e.summary.deleted.map((d) => d.id), ["0Q0KEPT"], "the recorded Id is deleted");
      assert.deepEqual(e.summary.failed.map((f) => f.id), ["0Q0LOST"]);
      assert.match(e.summary.failed[0]!.error, NOT_IN_FILE);
      return true;
    },
  );
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]), ["Quote/0Q0KEPT"], "no DELETE for 0Q0LOST");
});

test("adopted row whose ledger line cannot be appended — NOT deleted, reported in failed; the recorded Ids are still deleted", async () => {
  class FlakyLedger extends RecoveryLedger {
    broken = false;
    override append(sobject: string, id: string, fields?: Record<string, string>): void {
      if (this.broken) throw new LedgerWriteError(this.file, new Error("ENOSPC: no space left on device"));
      super.append(sobject, id, fields);
    }
  }
  const flaky = new FlakyLedger(ledgerFor("run-1").file, "run-1", "demo");
  const { fetchFn, calls } = fakeOrg([
    {
      match: /FROM%20DocGen%20WHERE%20Ref%20%3D%20'0Q0H'/,
      method: "GET",
      respond: () => json({ totalSize: 1, done: true, records: [{ Id: "DGHELD", Name: "doc" }] }),
    },
    createOk("Quote", "0Q0H"),
    ...ownedByMe([["Quote", "0Q0H"], ["DocGen", "DGHELD"]]),
    deleteOk(/\/sobjects\/(Quote|DocGen)\//),
  ]);
  const { session } = await open(fetchFn, PROFILE, flaky);
  await session.create("Quote", { Name: "q" });
  flaky.adoptLater({ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0H" });
  flaky.broken = true; // the adoption's own append is refused

  await assert.rejects(
    () => cleanupRun(session, undefined, { adoptions: [] }),
    (e: unknown) => {
      assert.ok(e instanceof CleanupIncompleteError);
      assert.deepEqual(e.summary.deleted.map((d) => d.id), ["0Q0H"], "the recorded Id is deleted");
      assert.deepEqual(e.summary.failed.map((f) => f.id), ["DGHELD"]);
      assert.match(e.summary.failed[0]!.error, NOT_IN_FILE);
      return true;
    },
  );
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]), ["Quote/0Q0H"], "no DELETE for the adopted row");
});

test("adoption lookup fails — cleanup is INCOMPLETE and the rule survives for a retry", async () => {
  const { file, ledger } = ledgerFor("run-1");
  const { fetchFn } = fakeOrg([
    { match: /\/sobjects\/DocGen\/describe$/, method: "GET", respond: () => json([{ errorCode: "UNKNOWN", message: "timeout" }], 500) },
    createOk("Quote", "0Q0B"),
    ...ownedByMe([["Quote", "0Q0B"]]),
    deleteOk(/\/sobjects\/Quote\/0Q0B$/),
  ]);
  const { session } = await open(fetchFn, PROFILE, ledger);
  await session.create("Quote", { Name: "q" });
  ledger.adoptLater({ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0B" });

  // `adoptions: []` is what says "this is the run cleaning up after itself" — the ledger's own rules are then looked up.
  await assert.rejects(
    () => cleanupRun(session, undefined, { adoptions: [] }),
    (e: unknown) => {
      assert.ok(e instanceof CleanupIncompleteError);
      assert.deepEqual(e.summary.deleted.map((d) => d.id), ["0Q0B"], "what could be deleted was");
      assert.equal(e.summary.notAdopted[0]?.sobject, "DocGen");
      assert.match(e.message, /could not look for DocGen under 0Q0B/);
      return true;
    },
  );
  assert.equal(adoptionsOf(file, "run-1").length, 1, "the rule is still in the trail for `npm run cleanup` to retry");
});

test("recovery — a fresh session over the ledger alone deletes the recorded Ids and looks up NOTHING, whatever rules the ledger holds", async () => {
  const { file, ledger } = ledgerFor("run-crashed");
  ledger.append("Quote", "0Q0C", { Name: "q" });
  ledger.adoptLater({ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0C" });
  const { fetchFn, calls } = fakeOrg([
    // A child row that exists under the parent. The tool must neither look for it nor delete it.
    {
      match: /FROM%20DocGen/,
      method: "GET",
      respond: () => json({ totalSize: 1, done: true, records: [{ Id: "DG1", Name: "doc" }] }),
    },
    ...ownedByMe([
      ["Quote", "0Q0C"],
      ["DocGen", "DG1"],
    ]),
    deleteOk(/\/sobjects\/(Quote|DocGen)\//),
  ]);
  // Like `npm run cleanup --run`: no flow, no steps, nothing in memory — only the file. No `adoptions` option.
  const { session } = await open(fetchFn, PROFILE, new RecoveryLedger(file, "run-crashed", "demo"));
  const summary = await cleanupRun(session);

  assert.deepEqual(summary.adopted, [], "nothing is adopted by a later cleanup");
  assert.deepEqual(summary.notAdopted, []);
  assert.deepEqual(summary.deleted.map((d) => d.id), ["0Q0C"]);
  const deletes = calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]);
  assert.deepEqual(deletes, ["Quote/0Q0C"], "only the recorded Id is deleted; the child row is left alone");
  assert.deepEqual(
    calls.filter((c) => /DocGen/.test(decodeURIComponent(c.url))).map((c) => c.url),
    [],
    "no request of any kind names the rule's child object — no describe, no query",
  );
  assert.equal(adoptionsOf(file, "run-crashed").length, 1, "the rule stays in the ledger file for a person to read");
});

test("in-run — a rule in the ledger with `adoptions: []` IS looked up, and what the lookup finds is adopted then deleted first", async () => {
  const { ledger } = ledgerFor("run-1");
  const { fetchFn, calls } = fakeOrg([
    {
      match: /FROM%20DocGen%20WHERE%20Ref%20%3D%20'0Q0E'/,
      method: "GET",
      respond: () => json({ totalSize: 1, done: true, records: [{ Id: "DG2", Name: "doc" }] }),
    },
    createOk("Quote", "0Q0E"),
    ...ownedByMe([
      ["Quote", "0Q0E"],
      ["DocGen", "DG2"],
    ]),
    deleteOk(/\/sobjects\/(Quote|DocGen)\//),
  ]);
  const { session } = await open(fetchFn, PROFILE, ledger);
  await session.create("Quote", { Name: "q" });
  ledger.adoptLater({ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0E" });
  const summary = await cleanupRun(session, undefined, { adoptions: [] });

  assert.deepEqual(summary.adopted, [{ sobject: "DocGen", ids: ["DG2"] }]);
  const deletes = calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/sobjects/")[1]);
  assert.deepEqual(deletes, ["DocGen/DG2", "Quote/0Q0E"], "the adopted child goes before its parent");
});

test("adoption of an object this org does not have — nothing to adopt, and the cleanup is complete", async () => {
  const { ledger } = ledgerFor("run-1");
  const { fetchFn } = fakeOrg([
    createOk("Quote", "0Q0D"),
    ...ownedByMe([["Quote", "0Q0D"]]),
    deleteOk(/\/sobjects\/Quote\/0Q0D$/),
  ]); // no handler for NotHere/describe → the fake answers 404 NOT_FOUND, as an org does
  const { session } = await open(fetchFn, PROFILE, ledger);
  await session.create("Quote", { Name: "q" });
  ledger.adoptLater({ sobject: "NotHere", foreignKey: "Ref", parentId: "0Q0D" });
  const summary = await cleanupRun(session);
  assert.deepEqual(summary.notAdopted, []);
  assert.deepEqual(summary.deleted.map((d) => d.id), ["0Q0D"]);
});

// ══ read / post — the session's only raw doors, and neither is a way around its rules ══
//
// They replaced a `request(path, { method })` that took anything: a POST to `/sobjects/X` created a record
// with no ledger line, a PATCH skipped `update`'s ownership check, a DELETE skipped the guard. Each negative
// below asserts on the fake org's `calls` — a refusal that still sent the request is no refusal.

/** The calls made AFTER the session was opened — the gate's own Organization read is not under test. */
const sentAfter = <C>(calls: C[], from: number): C[] => calls.slice(from);

test("read — sends a GET and is not paced", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/ui-api\/layout\/Opportunity/, method: "GET", respond: () => json({ sections: [] }) },
  ]);
  const { session, pace } = await open(fetchFn);
  const from = calls.length;
  assert.deepEqual(await session.read("/ui-api/layout/Opportunity?mode=Create"), { sections: [] });
  const sent = sentAfter(calls, from);
  assert.deepEqual(sent.map((c) => c.method), ["GET"]);
  assert.match(sent[0]!.url, /\/services\/data\/v62\.0\/ui-api\/layout\/Opportunity\?mode=Create$/);
  assert.deepEqual(pace.waited, [], "a read never waits at write speed");
});

test("read — NEGATIVE: the GET that runs anonymous Apex is refused by name, and nothing is sent", async () => {
  const { fetchFn, calls } = fakeOrg([]);
  const { session } = await open(fetchFn);
  const from = calls.length;
  await assert.rejects(() => session.read("/tooling/executeAnonymous?anonymousBody=delete%20x"), /use executeApex/);
  assert.deepEqual(sentAfter(calls, from), []);
});

test("post — /process/approvals/ goes out as a POST with its body, and paces", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/process\/approvals\/$/, method: "POST", respond: () => json([{ success: true, instanceStatus: "Approved" }]) },
  ]);
  const { session, pace } = await open(fetchFn);
  const from = calls.length;
  const body = { requests: [{ actionType: "Approve", contextId: "04iWORK", comments: "ok" }] };
  const res = await session.post("/process/approvals/", body, { purpose: "approve the run's own quote" });
  assert.deepEqual(res, [{ success: true, instanceStatus: "Approved" }]);
  const sent = sentAfter(calls, from);
  assert.deepEqual(sent.map((c) => c.method), ["POST"]);
  assert.deepEqual(sent[0]!.body, body);
  assert.equal(pace.waited.length, 1, "paced once, after the call");
});

test("post — the absolute, versioned form of an allowed resource is the same resource", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/connect\/cpq\/products$/, method: "POST", respond: () => json({ result: [] }) },
  ]);
  const { session } = await open(fetchFn);
  const from = calls.length;
  await session.post("/services/data/v62.0/connect/cpq/products", { contextMapping: "M" }, { purpose: "catalog read" });
  assert.deepEqual(sentAfter(calls, from).map((c) => c.method), ["POST"]);
});

test("post — NEGATIVE: /sobjects/Account is refused, names create(), and sends NOTHING", async () => {
  // Answered as a real create would be: if the refusal ever stops working, the create SUCCEEDS here and
  // the empty `sent` below is what fails — not a 404 that happens to look like a refusal.
  const { fetchFn, calls } = fakeOrg([createOk("Account", "001ORPHAN")]);
  const { session, ledger } = await open(fetchFn);
  const from = calls.length;
  await assert.rejects(
    () => session.post("/sobjects/Account", { Name: "x" }, { purpose: "would be an orphan" }),
    /post refuses \/sobjects\/Account: use create/,
  );
  assert.deepEqual(sentAfter(calls, from), [], "a refusal that still sent the request is no refusal");
  assert.equal(readAllRuns(ledger.file).size, 0);
});

test("post — NEGATIVE: every way around the allowlist is refused before anything is sent", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /./, method: "POST", respond: () => json({ id: "001ORPHAN", success: true }, 201) },
  ]);
  const { session } = await open(fetchFn);
  const from = calls.length;
  const refused: Array<[string, RegExp]> = [
    ["/services/data/v62.0/sobjects/Account", /use create/],
    ["/composite/sobjects", /use create one record at a time/],
    ["/composite", /use create one record at a time/],
    ["/tooling/executeAnonymous", /use executeApex/],
    ["/actions/standard/createOrderFromQuote", /use invokeAction/],
    // Not on any denylist — refused because it is not on the allowlist, which is the point of one.
    ["/services/apexrest/anything", /not a resource known to create nothing/],
    ["/ui-api/records", /not a resource known to create nothing/],
    // Tricks against a prefix match: traversal, a query string, a longer path under an allowed one.
    ["/process/approvals/../sobjects/Account", /use create/],
    ["/process/approvals/?x=1", /refuses/],
    ["/process/approvals/extra", /refuses/],
  ];
  for (const [path, why] of refused) {
    await assert.rejects(() => session.post(path, {}, { purpose: "probe" }), why, path);
  }
  assert.deepEqual(sentAfter(calls, from), []);
});

test("post — NEGATIVE: no purpose, no call", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/process\/approvals\/$/, method: "POST", respond: () => json([{ success: true }]) },
  ]);
  const { session } = await open(fetchFn);
  const from = calls.length;
  await assert.rejects(() => session.post("/process/approvals/", {}, { purpose: "   " }), /needs a stated purpose/);
  await assert.rejects(() => session.post("/process/approvals/", {}, undefined as never), /needs a stated purpose/);
  assert.deepEqual(sentAfter(calls, from), []);
});

test("read / post — NEGATIVE: no method gets through either, and the old open door is gone", async () => {
  const { fetchFn, calls } = fakeOrg([
    { match: /\/ui-api\/layout\/Account$/, respond: () => json({}) },
    { match: /\/process\/approvals\/$/, respond: () => json([{ success: true }]) },
  ]);
  const { session } = await open(fetchFn);
  const from = calls.length;
  // A caller that smuggles a method in anyway — the signatures have no place for one, so it is ignored.
  const loose = session as unknown as {
    read: (p: string, i: unknown) => Promise<unknown>;
    post: (p: string, b: unknown, o: unknown) => Promise<unknown>;
  };
  await loose.read("/ui-api/layout/Account", { method: "DELETE" });
  await loose.post("/process/approvals/", {}, { purpose: "probe", method: "PATCH" });
  assert.deepEqual(sentAfter(calls, from).map((c) => c.method), ["GET", "POST"]);
  assert.equal((session as unknown as Record<string, unknown>)["request"], undefined, "WriteSession.request no longer exists");
});
