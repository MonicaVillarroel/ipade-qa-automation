import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CallCeilingError,
  CursorOutsideRouteError,
  IncompleteReadError,
  MAX_CALLS_PER_CHECK,
  NotASelectError,
  openReader,
  ReadBlockedError,
  ReadFailedError,
  WORST_CASE_ATTEMPTS,
} from "./reader";

/** A transport that records every path and answers from a queue; a sleeper that records every wait. */
function rig(answers: Array<unknown | Error>) {
  const paths: string[] = [];
  const waits: number[] = [];
  const transport = {
    async request(path: string): Promise<unknown> {
      paths.push(path);
      // An empty queue answers with an empty, complete page; a queued `null` is a real (malformed) answer.
      if (answers.length === 0) return { records: [], done: true };
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const reader = openReader(transport, { paceOptions: { sleeper: async (ms) => void waits.push(ms), random: () => 0 } });
  return { reader, paths, waits };
}

const READ_MS = 150; // PACE_RANGES.read[0] with random() = 0
const AFTER_ERROR_MS = 10_000; // PACE_RANGES.afterError[0]

test("reader — the data route and the Tooling route are chosen by the flag", async () => {
  const { reader, paths } = rig([{ records: [{ a: 1 }], done: true }, { records: [], done: true }]);
  assert.deepEqual(await reader.query("SELECT a FROM X"), [{ a: 1 }]);
  await reader.query("SELECT a FROM Y", { tooling: true });
  assert.equal(paths[0], `/query?q=${encodeURIComponent("SELECT a FROM X")}`);
  assert.equal(paths[1], `/tooling/query?q=${encodeURIComponent("SELECT a FROM Y")}`);
});

test("reader — a statement that is not a SELECT is refused before anything is sent", async () => {
  const { reader, paths, waits } = rig([]);
  for (const bad of ["DELETE FROM X", "", "  update X", "SELECTED"]) {
    await assert.rejects(reader.query(bad), NotASelectError, bad);
  }
  assert.equal(paths.length, 0);
  assert.equal(waits.length, 0);
});

test("reader — pages are followed, and every call is paced, the first included", async () => {
  const { reader, paths, waits } = rig([
    { records: [{ n: 1 }], done: false, nextRecordsUrl: "/services/data/v1.0/query/next-1" },
    { records: [{ n: 2 }], done: true },
  ]);
  assert.deepEqual(await reader.query("select n from X"), [{ n: 1 }, { n: 2 }]);
  assert.equal(paths[1], "/services/data/v1.0/query/next-1");
  assert.deepEqual(waits, [READ_MS, READ_MS]);
});

test("reader — the call after the ceiling is never sent", async () => {
  const page = (i: number) => ({ records: [{ i }], done: false, nextRecordsUrl: `/services/data/v1.0/query/next-${i}` });
  const { reader, paths } = rig(Array.from({ length: 20 }, (_, i) => page(i)));
  await assert.rejects(reader.query("SELECT i FROM X"), CallCeilingError);
  assert.equal(paths.length, MAX_CALLS_PER_CHECK);
  // The ceiling belongs to the reader, not to one query: a second query gets nothing either.
  await assert.rejects(reader.query("SELECT i FROM X"), CallCeilingError);
  assert.equal(paths.length, MAX_CALLS_PER_CHECK);
});

test("reader — a failed call is paced as an error and reported as a read failure; nothing is repeated", async () => {
  const boom = new Error("INVALID_FIELD: no such column");
  const { reader, paths, waits } = rig([{ records: [], done: false, nextRecordsUrl: "/services/data/v1.0/query/next-1" }, boom]);
  await assert.rejects(
    reader.query("SELECT a FROM X"),
    (e) => e instanceof ReadFailedError && e instanceof ReadBlockedError && e.message === "the org refused the read: INVALID_FIELD: no such column",
  );
  assert.equal(paths.length, 2);
  assert.deepEqual(waits, [READ_MS, READ_MS, AFTER_ERROR_MS]);
});

test("reader — a thrown value that is not an Error is named by kind, never quoted", async () => {
  const transport = { request: async (): Promise<unknown> => Promise.reject("secret-string-thrown") };
  const reader = openReader(transport, { paceOptions: { sleeper: async () => {}, random: () => 0 } });
  await assert.rejects(reader.query("SELECT a FROM X"), (e) => e instanceof ReadFailedError && e.message === "the org refused the read: a string was thrown");
});

// ── a result is judged only when the org SAID it is complete ──

test("reader — an answer that does not show a complete result is refused, on both routes, first page and next", async () => {
  const malformed: Array<[string, unknown]> = [
    ["null", null],
    ["a text", "OK"],
    ["no records", { done: true }],
    ["records not a list", { records: {}, done: true }],
    ["done missing", { records: [{ a: 1 }] }],
    ["done not a boolean", { records: [{ a: 1 }], done: "true" }],
    ["not done and no next page", { records: [{ a: 1 }], done: false }],
    ["not done and a next page that is not text", { records: [{ a: 1 }], done: false, nextRecordsUrl: 7 }],
  ];
  for (const tooling of [false, true]) {
    for (const [name, answer] of malformed) {
      const first = rig([answer]);
      await assert.rejects(first.reader.query("SELECT a FROM X", { tooling }), IncompleteReadError, `first page, ${name}, tooling=${tooling}`);
      const next = rig([{ records: [{ a: 0 }], done: false, nextRecordsUrl: `/services/data/v1.0/${tooling ? "tooling/" : ""}query/abc-2000` }, answer]);
      await assert.rejects(next.reader.query("SELECT a FROM X", { tooling }), IncompleteReadError, `next page, ${name}, tooling=${tooling}`);
      assert.equal(next.paths.length, 2);
    }
  }
});

test("reader — a next page is followed only on the route the query went to; anything else sends NOTHING", async () => {
  const outside = [
    "/services/apexrest/example",
    "/services/data/v1.0/sobjects/Account",
    "https://elsewhere.invalid/services/data/v1.0/query/abc-2000",
    "/services/data/v1.0/query/abc-2000?x=1",
    "/services/data/v1.0/query/../sobjects/Account",
    "/services/data/v1.0/query/",
    "query/abc-2000",
  ];
  // A dot-segment AS the locator: a URL is normalised before it is sent, so `…/query/..` would be requested as
  // the parent path. Per route, because each has its own pattern.
  const dotSegments = (tooling: boolean) =>
    [".", "..", "...", "abc.def", "%2e%2e"].map((l) => `/services/data/v62.0/${tooling ? "tooling/" : ""}query/${l}`);
  for (const tooling of [false, true]) {
    const wrongRoute = `/services/data/v1.0/${tooling ? "" : "tooling/"}query/abc-2000`; // the OTHER api's locator
    for (const cursor of [...outside, wrongRoute, ...dotSegments(tooling)]) {
      const { reader, paths } = rig([{ records: [{ a: 1 }], done: false, nextRecordsUrl: cursor }]);
      await assert.rejects(reader.query("SELECT a FROM X", { tooling }), CursorOutsideRouteError, `${cursor}, tooling=${tooling}`);
      assert.equal(paths.length, 1, `a request was sent to ${cursor}`);
    }
    const good = `/services/data/v62.0/${tooling ? "tooling/" : ""}query/01gXX0000000001-2000`;
    const ok = rig([{ records: [{ a: 1 }], done: false, nextRecordsUrl: good }, { records: [{ a: 2 }], done: true }]);
    assert.deepEqual(await ok.reader.query("SELECT a FROM X", { tooling }), [{ a: 1 }, { a: 2 }]);
    assert.equal(ok.paths[1], good);
  }
});

test("reader — the worst case is the arithmetic the budget guard relies on", () => {
  assert.equal(MAX_CALLS_PER_CHECK, 6);
  assert.equal(WORST_CASE_ATTEMPTS, 14);
});
