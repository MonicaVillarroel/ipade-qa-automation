import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { OrgConnection } from "../connect";
import { assertApiHeadroom, EmergencyStopError, readApiHeadroom } from "../limits";
import { pace } from "../throttle";
import {
  DEFAULT_IN_BUDGET_BYTES,
  soqlEscape,
  soqlIn,
  soqlInChunks,
  tolerantQuery,
  tolerantQueryChunked,
} from "./index";

const PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: true,
  authMethod: "sf-cli",
};

const auth = { kind: "sf-cli" as const, resolve: async () => ({ accessToken: "t", instanceUrl: "https://i" }), invalidate() {} };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const connWith = (fetchFn: typeof fetch) => new OrgConnection(PROFILE, auth, undefined, fetchFn);

// ── tolerantQuery — absence is data, real errors still throw ──

test("tolerantQuery — a missing object degrades to an explicit absent state", async () => {
  const conn = connWith(async () => json([{ errorCode: "INVALID_TYPE", message: "sObject type 'ProductFulfillmentDecompRule' is not supported." }], 400));
  const r = await tolerantQuery(conn, "SELECT Id FROM ProductFulfillmentDecompRule");
  assert.equal(r.absent, true);
  assert.deepEqual(r.records, []);
  assert.match(r.reason ?? "", /not supported/);
});

test("tolerantQuery — a real error (auth, malformed) is NOT swallowed", async () => {
  const conn = connWith(async () => json([{ errorCode: "MALFORMED_QUERY", message: "unexpected token" }], 400));
  await assert.rejects(tolerantQuery(conn, "SELECT FROM"), /MALFORMED_QUERY|unexpected token/);
});

test("tolerantQuery — a clean result passes through with absent:false", async () => {
  const conn = connWith(async () => json({ records: [{ Id: "1" }], totalSize: 1, done: true }));
  const r = await tolerantQuery(conn, "SELECT Id FROM Product2");
  assert.equal(r.absent, false);
  assert.equal(r.records.length, 1);
});

// ── escaping ──

test("soqlEscape + soqlIn — quotes cannot break out of the literal", () => {
  assert.equal(soqlEscape("O'Brien"), "O\\'Brien");
  assert.equal(soqlIn("Family", ["A'B", "C"]), "Family IN ('A\\'B','C')");
  assert.equal(soqlIn("Family", []), "Family IN ('')"); // matches nothing, honestly
});

// ── limits guard ──

test("readApiHeadroom + assertApiHeadroom — stops below 10%, passes above", async () => {
  const at = (remaining: number) =>
    connWith(async () => json({ DailyApiRequests: { Max: 100_000, Remaining: remaining } }));
  const h = await readApiHeadroom(at(50_000));
  assert.equal(h.ratio, 0.5);
  await assert.rejects(assertApiHeadroom(at(9_999)), EmergencyStopError);
  assert.equal((await assertApiHeadroom(at(10_001))).remaining, 10_001);
});

test("readApiHeadroom — refuses to guess when the org reports no DailyApiRequests", async () => {
  await assert.rejects(readApiHeadroom(connWith(async () => json({}))), /refusing to guess/);
});

// ── throttle ──

test("pace — jittered inside the stated range, injectable for tests", async () => {
  const slept: number[] = [];
  const sleeper = async (ms: number) => void slept.push(ms);
  assert.equal(await pace("cpq", { sleeper, random: () => 0 }), 5_000);
  assert.equal(await pace("cpq", { sleeper, random: () => 1 }), 10_000);
  assert.deepEqual(slept, [5_000, 10_000]);
});

// ── long IN lists — the URI ceiling that killed discovery on a large catalog ──

/** Salesforce refuses a GET /query past roughly this much URI. The number the budget defends. */
const SALESFORCE_URI_LIMIT = 16_384;

test("soqlInChunks — the capped-catalog failure: one IN list is a 300 KB URI, chunks are not", () => {
  // The real shape: a scope cap of 20,000 codes, which is what `coversAllProducts:false` produces.
  const codes = Array.from({ length: 20_000 }, (_, i) => `A${10_000 + i * 3}`);

  // What the code used to send — this is the defect, stated as a measurement rather than a memory.
  const unchunked = encodeURIComponent(soqlIn("Product2.ProductCode", codes)).length;
  assert.ok(
    unchunked > 10 * SALESFORCE_URI_LIMIT,
    `expected the single IN list to be hopelessly over the limit, got ${unchunked} bytes`,
  );

  // What it sends now.
  const chunks = soqlInChunks("Product2.ProductCode", codes);
  assert.ok(chunks.length > 1, "a list this long must split");
  for (const c of chunks) {
    assert.ok(
      encodeURIComponent(c).length <= DEFAULT_IN_BUDGET_BYTES,
      `a chunk exceeded the budget: ${encodeURIComponent(c).length} bytes`,
    );
  }
  // Nothing may be lost or duplicated in the split — the scope is the point.
  const roundTrip = chunks.flatMap((c) => [...c.matchAll(/'([^']*)'/g)].map((m) => m[1]));
  assert.deepEqual(roundTrip, codes);
});

test("soqlInChunks — the budget is BYTES, so long codes chunk sooner than short ones", () => {
  // The reason a value count would have been the wrong unit: same number of values, different URI.
  const short = soqlInChunks("ProductCode", Array.from({ length: 600 }, (_, i) => `A${i}`));
  const long = soqlInChunks(
    "ProductCode",
    Array.from({ length: 600 }, (_, i) => `ADDON_premiumSupport_renewalNotification_${i}`),
  );
  assert.ok(
    long.length > short.length,
    `long codes must produce more chunks (short=${short.length}, long=${long.length})`,
  );
});

test("soqlInChunks — an empty list still yields one fragment, matching nothing", () => {
  assert.deepEqual(soqlInChunks("ProductCode", []), ["ProductCode IN ('')"]);
});

test("soqlInChunks — a single value over budget is emitted rather than dropped", () => {
  const huge = "X".repeat(50_000);
  const chunks = soqlInChunks("ProductCode", [huge]);
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0]!.includes(huge), "the value must survive — dropping it would shrink the scope silently");
});

test("tolerantQueryChunked — COUNT() sums across chunks, because chunks partition the list", async () => {
  const seen: string[] = [];
  const conn = connWith(async (url) => {
    seen.push(String(url));
    return json({ records: [], totalSize: 7, done: true });
  });
  const codes = Array.from({ length: 2_000 }, (_, i) => `CODE_${i}_${"x".repeat(20)}`);
  const r = await tolerantQueryChunked(
    conn,
    "Product2.ProductCode",
    codes,
    (frag) => `SELECT COUNT() FROM PricebookEntry WHERE ${frag}`,
  );
  assert.ok(seen.length > 1, "this list must have taken more than one request");
  assert.equal(r.totalSize, 7 * seen.length);
  assert.equal(r.absent, false);
});

test("tolerantQueryChunked — absent only when EVERY chunk is absent", async () => {
  const codes = Array.from({ length: 2_000 }, (_, i) => `CODE_${i}_${"x".repeat(20)}`);
  let call = 0;

  // One chunk answers, the rest report the object missing. The org clearly HAS the object.
  const mixed = connWith(async () =>
    ++call === 1
      ? json({ records: [{ Id: "1" }], totalSize: 1, done: true })
      : json([{ errorCode: "INVALID_TYPE", message: "is not supported" }], 400),
  );
  const r = await tolerantQueryChunked(mixed, "Product2.ProductCode", codes, (f) => `SELECT Id FROM X WHERE ${f}`);
  assert.equal(r.absent, false, "one answering chunk proves the object exists");
  assert.equal(r.records.length, 1);

  const allAbsent = connWith(async () => json([{ errorCode: "INVALID_TYPE", message: "is not supported" }], 400));
  const r2 = await tolerantQueryChunked(allAbsent, "Product2.ProductCode", codes, (f) => `SELECT Id FROM X WHERE ${f}`);
  assert.equal(r2.absent, true);
  assert.match(r2.reason ?? "", /not supported/);
});

test("tolerantQueryChunked — onChunk runs BETWEEN chunks, so a chunked read still paces", async () => {
  const conn = connWith(async () => json({ records: [], totalSize: 0, done: true }));
  const codes = Array.from({ length: 2_000 }, (_, i) => `CODE_${i}_${"x".repeat(20)}`);
  let paced = 0;
  const chunks = soqlInChunks("Product2.ProductCode", codes).length;
  await tolerantQueryChunked(conn, "Product2.ProductCode", codes, (f) => `SELECT Id FROM X WHERE ${f}`, {
    onChunk: async () => void paced++,
  });
  // Between, not before each: n chunks means n-1 gaps.
  assert.equal(paced, chunks - 1);
});
