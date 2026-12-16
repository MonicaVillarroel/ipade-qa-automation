import { test } from "node:test";
import assert from "node:assert/strict";
import type { OrgCheck, OrgProfile } from "@rlm/contracts";
import { InputRefusedError, MAX_CALLS_PER_CHECK, WORST_CASE_ATTEMPTS } from "@rlm/check";
import { OrgConnection, type AuthStrategy } from "@rlm/infra";
import type { CheckResult } from "@rlm/contracts";
import { InvalidCheckResultError } from "@rlm/check";
import { answerCheck, CHECK_EXIT, checkDocument, leastRemainingToStart, renderCheck, runOrgCheck } from "./check-run";

const MAX = 100_000;

const auth = (): AuthStrategy => ({
  kind: "sf-cli",
  resolve: async () => ({ accessToken: "tok", instanceUrl: "https://i" }),
  invalidate() {},
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface RigOptions {
  remaining?: number;
  /** Answer the Nth query attempt (1-based) of each query call with 401 first. */
  expireEveryCall?: boolean;
  limits?: "fail";
  /** The whole `DailyApiRequests` entry, as the org would send it. */
  daily?: unknown;
  pinVersion?: boolean;
  /** Pages every query answers with before `done`. */
  pages?: number;
}

/** A real OrgConnection over a fetch that counts HTTP attempts by what they were for. */
function rig(o: RigOptions = {}) {
  const attempts = { limits: 0, version: 0, query: 0 };
  const seen = new Set<string>();
  const waits: number[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/limits")) {
      attempts.limits += 1;
      if (o.limits === "fail") return json([{ errorCode: "SERVER_UNAVAILABLE", message: "try later" }], 503);
      return json({ DailyApiRequests: "daily" in o ? o.daily : { Max: MAX, Remaining: o.remaining ?? MAX } });
    }
    if (url.endsWith("/services/data")) {
      attempts.version += 1;
      return json([{ version: "61.0" }, { version: "62.0" }]);
    }
    attempts.query += 1;
    if (o.expireEveryCall && !seen.has(url)) {
      seen.add(url);
      return json([{ errorCode: "INVALID_SESSION_ID", message: "expired" }], 401);
    }
    const page = Number(/next-(\d+)$/.exec(url)?.[1] ?? 0);
    const last = page + 1 >= (o.pages ?? 1);
    return json({ records: [{ page }], done: last, ...(last ? {} : { nextRecordsUrl: `/services/data/v62.0/query/next-${page + 1}` }) });
  };
  const profile: OrgProfile = {
    org: "demo",
    alias: "demo",
    instanceUrl: "https://i",
    isSandbox: true,
    authMethod: "sf-cli",
    ...(o.pinVersion === false ? {} : { apiVersion: "62.0" }),
  };
  const conn = new OrgConnection(profile, auth(), undefined, fetchFn);
  const paceOptions = { sleeper: async (ms: number) => void waits.push(ms), random: () => 0 };
  return { conn, attempts, waits, paceOptions };
}

const counting: OrgCheck = {
  key: "test.count-rows",
  what: "counts the rows of one query",
  reads: [{ api: "data", object: "X" }],
  params: [{ name: "thing", type: "text", required: true, meaning: "the thing", shape: { is: "text" } }],
  async run(reader) {
    const rows = await reader.query("SELECT Id FROM X");
    return { verdict: "PASS", expected: "rows", actual: String(rows.length), notes: [] };
  },
};

test("runOrgCheck — the reserve boundary: one request short of the worst case is refused, with nothing read", async () => {
  const least = leastRemainingToStart(MAX);
  assert.equal(least, 10_000 + WORST_CASE_ATTEMPTS);
  assert.equal(least, 10_014);

  const enough = rig({ remaining: least });
  assert.equal((await runOrgCheck(enough.conn, counting, { thing: "x" }, enough)).verdict, "PASS");
  assert.equal(enough.attempts.query, 1);

  for (const remaining of [least - 1, 10_001, 0]) {
    const short = rig({ remaining });
    const result = await runOrgCheck(short.conn, counting, { thing: "x" }, short);
    assert.equal(result.verdict, "BLOCKED", `remaining=${remaining}`);
    assert.ok(result.verdict === "BLOCKED" && result.reason.includes("too close to the stop threshold"));
    assert.equal(short.attempts.query, 0, `remaining=${remaining}: a query was sent`);
    assert.equal(short.attempts.version, 0);
  }
});

test("runOrgCheck — limits that cannot be read are BLOCKED, never 'assume it is fine'", async () => {
  const r = rig({ limits: "fail" });
  const result = await runOrgCheck(r.conn, counting, { thing: "x" }, r);
  assert.ok(result.verdict === "BLOCKED" && result.reason.startsWith("could not read the API limits"));
  assert.equal(r.attempts.query, 0);
});

test("runOrgCheck — a limits answer without usable numbers is BLOCKED before any query, never 'enough'", async () => {
  const unusable: Array<[string, unknown]> = [
    ["Remaining missing", { Max: MAX }],
    ["Remaining a text", { Max: MAX, Remaining: "50000" }],
    ["Remaining null", { Max: MAX, Remaining: null }],
    ["Remaining negative", { Max: MAX, Remaining: -1 }],
    ["Max zero", { Max: 0, Remaining: 0 }],
    ["Max negative", { Max: -5, Remaining: 10 }],
  ];
  for (const [name, daily] of unusable) {
    const r = rig({ daily });
    const result = await runOrgCheck(r.conn, counting, { thing: "x" }, r);
    assert.equal(result.verdict, "BLOCKED", name);
    assert.ok(result.verdict === "BLOCKED" && /no usable numbers|could not read the API limits/.test(result.reason), `${name}: ${JSON.stringify(result)}`);
    assert.equal(r.attempts.query, 0, `${name}: a query was sent`);
  }
  // `Max` not a number is refused by the shared helper itself; the result is still BLOCKED with nothing read.
  const noMax = rig({ daily: { Remaining: 10 } });
  assert.equal((await runOrgCheck(noMax.conn, counting, { thing: "x" }, noMax)).verdict, "BLOCKED");
  assert.equal(noMax.attempts.query, 0);
});

test("runOrgCheck — wrong input is refused before ANY org call", async () => {
  const r = rig();
  await assert.rejects(runOrgCheck(r.conn, counting, { thng: "x" }, r), InputRefusedError);
  assert.deepEqual(r.attempts, { limits: 0, version: 0, query: 0 });
});

test("runOrgCheck — every call expiring once, version discovery included, stays inside the reserve", async () => {
  const r = rig({ expireEveryCall: true, pinVersion: false, pages: MAX_CALLS_PER_CHECK });
  const result = await runOrgCheck(r.conn, counting, { thing: "x" }, r);
  assert.equal(result.verdict, "PASS");
  assert.equal(r.attempts.query, MAX_CALLS_PER_CHECK * 2);
  assert.ok(
    r.attempts.query + r.attempts.version <= WORST_CASE_ATTEMPTS,
    `${r.attempts.query} query + ${r.attempts.version} version attempts exceed the reserve of ${WORST_CASE_ATTEMPTS}`,
  );
});

test("runOrgCheck — a 401 on the last permitted call is repeated once, and the next call sends nothing", async () => {
  const r = rig({ expireEveryCall: true, pages: MAX_CALLS_PER_CHECK + 3 });
  const result = await runOrgCheck(r.conn, counting, { thing: "x" }, r);
  assert.ok(result.verdict === "BLOCKED" && result.reason.includes("more requests than one check may make"));
  assert.equal(r.attempts.query, MAX_CALLS_PER_CHECK * 2, "an HTTP attempt was made beyond the call ceiling");
});

test("runOrgCheck — an org error on page two is BLOCKED, paced as an error, and nothing follows", async () => {
  const r = rig();
  const failing: OrgCheck = {
    ...counting,
    async run(reader) {
      await reader.query("SELECT Id FROM X");
      await reader.query("SELECT Nope FROM X WHERE broken");
      return { verdict: "PASS", expected: "", actual: "", notes: [] };
    },
  };
  let n = 0;
  const conn = new OrgConnection(
    { org: "demo", alias: "demo", instanceUrl: "https://i", apiVersion: "62.0", isSandbox: true, authMethod: "sf-cli" },
    auth(),
    undefined,
    async (input) => {
      const url = String(input);
      if (url.endsWith("/limits")) return json({ DailyApiRequests: { Max: MAX, Remaining: MAX } });
      n += 1;
      return n === 1 ? json({ records: [], done: true }) : json([{ errorCode: "INVALID_FIELD", message: "No such column 'Nope'" }], 400);
    },
  );
  const result = await runOrgCheck(conn, failing, { thing: "x" }, r);
  assert.ok(result.verdict === "BLOCKED" && result.reason.includes("INVALID_FIELD"));
  assert.equal(n, 2);
  assert.deepEqual(r.waits, [150, 150, 10_000]);
});

// ── what the command prints, and how it exits ──

const INPUT = { thing: "x" };
const PASS: CheckResult = { verdict: "PASS", expected: "active", actual: "active", notes: [] };
const FAIL: CheckResult = { verdict: "FAIL", expected: "active", actual: "inactive", notes: ["a newer draft exists"] };
const BLOCKED: CheckResult = { verdict: "BLOCKED", reason: "the flow Sample was not found", notes: [] };

test("check answer — exit codes: 0 PASS, 1 FAIL, 3 BLOCKED; a note never changes one", () => {
  assert.deepEqual(CHECK_EXIT, { PASS: 0, FAIL: 1, REFUSED_INPUT: 2, BLOCKED: 3, TOOL_FAILED: 4 });
  assert.equal(checkDocument(counting, "demo", INPUT, PASS).exit, 0);
  assert.equal(checkDocument(counting, "demo", INPUT, { ...PASS, notes: ["a note"] }).exit, 0);
  assert.equal(checkDocument(counting, "demo", INPUT, FAIL).exit, 1);
  assert.equal(checkDocument(counting, "demo", INPUT, BLOCKED).exit, 3);
});

test("check answer — BLOCKED is never printed as a pass, in text or in JSON", async () => {
  const text = await answerCheck(counting, INPUT, async () => ({ org: "demo", result: BLOCKED }), { json: false });
  assert.equal(text.exit, 3);
  assert.match(text.stdout ?? "", /BLOCKED — NOT JUDGED\. This is not a pass\./);
  assert.match(text.stdout ?? "", /the flow Sample was not found/);
  assert.ok(!/\bPASS\b/.test(text.stdout ?? ""), "the word PASS appears in a BLOCKED answer");
  assert.match((text.stdout ?? "").trimEnd().split("\n").at(-1) ?? "", /^NEXT: /);

  const json = await answerCheck(counting, INPUT, async () => ({ org: "demo", result: BLOCKED }), { json: true });
  const doc = JSON.parse(json.stdout ?? "");
  assert.equal(json.exit, 3);
  assert.deepEqual(
    { verdict: doc.verdict, reason: doc.reason, exit: doc.exit, notes: doc.notes, org: doc.org, key: doc.key },
    { verdict: "BLOCKED", reason: "the flow Sample was not found", exit: 3, notes: [], org: "demo", key: "test.count-rows" },
  );
  assert.ok(!("expected" in doc) && !("actual" in doc));
});

test("check answer — PASS and FAIL carry expected, actual and the notes; text and JSON say the same", async () => {
  for (const [result, exit] of [[PASS, 0], [FAIL, 1]] as const) {
    const doc = checkDocument(counting, "demo", INPUT, result);
    const text = renderCheck(doc, counting.what);
    assert.equal(doc.exit, exit);
    for (const part of [doc.verdict, `expected: ${doc.expected}`, `actual:   ${doc.actual}`, "--thing x", '"demo"', ...doc.notes.map((n) => `note: ${n}`)]) {
      assert.ok(text.includes(part), `the text lacks ${JSON.stringify(part)}`);
    }
    assert.equal(text.split("\n").at(-1), `NEXT: ${doc.next}`);
  }
});

test("check answer — the tool's own failure is exit 4, on stderr, with NOTHING on stdout (text and JSON)", async () => {
  const defective = async (): Promise<{ org: string; result: CheckResult }> => {
    throw new InvalidCheckResultError("test.count-rows", "BLOCKED without a reason");
  };
  for (const json of [false, true]) {
    const answer = await answerCheck(counting, INPUT, defective, { json });
    assert.equal(answer.exit, 4);
    assert.equal(answer.stdout, undefined);
    assert.match(answer.stderr ?? "", /this is NOT a verdict: check "test\.count-rows" returned something that is not a verdict/);
  }
});

test("runOrgCheck — a check that returns no verdict throws; it is never turned into BLOCKED", async () => {
  const r = rig();
  const defective: OrgCheck = { ...counting, run: async () => ({ verdict: "BLOCKED", notes: [] }) as unknown as CheckResult };
  await assert.rejects(runOrgCheck(r.conn, defective, { thing: "x" }, r), InvalidCheckResultError);
});

test("check answer — a check whose own code throws is exit 4 with nothing on stdout, before a read and after one", async () => {
  const bug = (when: "before" | "after"): OrgCheck => ({
    ...counting,
    async run(reader) {
      if (when === "after") await reader.query("SELECT Id FROM X");
      throw new TypeError("Cannot read properties of undefined (reading 'IsActive')");
    },
  });
  for (const when of ["before", "after"] as const) {
    for (const json of [false, true]) {
      const r = rig();
      const answer = await answerCheck(bug(when), INPUT, async () => ({ org: "demo", result: await runOrgCheck(r.conn, bug(when), INPUT, r) }), { json });
      assert.equal(answer.exit, 4, `${when}, json=${json}`);
      assert.equal(answer.stdout, undefined, `${when}, json=${json}: something was printed as an answer`);
      assert.match(answer.stderr ?? "", /this is NOT a verdict: Cannot read properties of undefined/);
      assert.equal(r.attempts.query, when === "after" ? 1 : 0);
    }
  }
});

test("check answer — a real read failure stays BLOCKED (exit 3), with an answer on stdout", async () => {
  const conn = new OrgConnection(
    { org: "demo", alias: "demo", instanceUrl: "https://i", apiVersion: "62.0", isSandbox: true, authMethod: "sf-cli" },
    auth(),
    undefined,
    async (input) =>
      String(input).endsWith("/limits")
        ? json({ DailyApiRequests: { Max: MAX, Remaining: MAX } })
        : json([{ errorCode: "INVALID_TYPE", message: "sObject type 'X' is not supported" }], 400),
  );
  const paceOptions = { sleeper: async () => {}, random: () => 0 };
  const answer = await answerCheck(counting, INPUT, async () => ({ org: "demo", result: await runOrgCheck(conn, counting, INPUT, { paceOptions }) }), { json: true });
  assert.equal(answer.exit, 3);
  const doc = JSON.parse(answer.stdout ?? "");
  assert.equal(doc.verdict, "BLOCKED");
  assert.match(doc.reason, /^the org refused the read: INVALID_TYPE/);
});

// ── no secret in any error path — exact outputs ──
//
// Three places quote an error's text: the reader's read failure (a BLOCKED reason), the limits read (a BLOCKED
// reason), and the tool's own failure (stderr). Each is fed an org error that carries a session id in the two
// forms the redactor once let through — after "Bearer", and percent-encoded — with a long body and a
// three-character one, and the WHOLE text is compared. Every sample is invented.

const SECRET_ORG_ID = "00D000000000001";
const SECRET_BODIES = ["AQEAQinventedBODYpart0123456789", "abc"] as const;
const leaks = (body: string): Array<[form: string, text: string, redacted: string]> => [
  ["after Bearer", `rejected header Authorization: Bearer ${SECRET_ORG_ID}!${body}`, "rejected header Authorization: Bearer [REDACTED]"],
  ["percent-encoded", `rejected url /x?next=${SECRET_ORG_ID}%21${body}&a=1`, "rejected url /x?next=[REDACTED]&a=1"],
];
const quiet = { sleeper: async () => {}, random: () => 0 };
const connAnswering = (limits: () => Response, query: () => Response) =>
  new OrgConnection(
    { org: "demo", alias: "demo", instanceUrl: "https://i", apiVersion: "62.0", isSandbox: true, authMethod: "sf-cli" },
    auth(),
    undefined,
    async (input) => (String(input).endsWith("/limits") ? limits() : query()),
  );
const orgError = (message: string) => json([{ errorCode: "INVALID_REQUEST", message }], 400);
const goodLimits = () => json({ DailyApiRequests: { Max: MAX, Remaining: MAX } });

for (const body of SECRET_BODIES) {
  for (const [form, text, redacted] of leaks(body)) {
    const title = `${form}, body of ${body.length} characters`;

    test(`no secret in an error path — a failed READ: the BLOCKED reason, text and JSON (${title})`, async () => {
      const conn = connAnswering(goodLimits, () => orgError(text));
      const result = await runOrgCheck(conn, counting, INPUT, { paceOptions: quiet });
      const reason = `the org refused the read: INVALID_REQUEST: ${redacted} (GET /query?q=${encodeURIComponent("SELECT Id FROM X")})`;
      assert.deepEqual(result, { verdict: "BLOCKED", reason, notes: [] });
      for (const jsonOut of [false, true]) {
        const answer = await answerCheck(counting, INPUT, async () => ({ org: "demo", result }), { json: jsonOut });
        assert.ok(!(answer.stdout ?? "").includes(body), `the body survived in the ${jsonOut ? "JSON" : "text"} answer`);
        assert.ok((answer.stdout ?? "").includes(jsonOut ? JSON.stringify(reason).slice(1, -1) : reason));
      }
    });

    test(`no secret in an error path — the LIMITS read: the BLOCKED reason (${title})`, async () => {
      const conn = connAnswering(() => orgError(text), () => json({ records: [], done: true }));
      const result = await runOrgCheck(conn, counting, INPUT, { paceOptions: quiet });
      assert.deepEqual(result, {
        verdict: "BLOCKED",
        reason: `could not read the API limits — nothing was read (INVALID_REQUEST: ${redacted} (GET /limits))`,
        notes: [],
      });
    });

    test(`no secret in an error path — the tool's own failure: stderr (${title})`, async () => {
      for (const jsonOut of [false, true]) {
        const answer = await answerCheck(counting, INPUT, async () => Promise.reject(new Error(text)), { json: jsonOut });
        assert.deepEqual(answer, { stderr: `tux check failed — this is NOT a verdict: ${redacted}`, exit: 4 });
      }
    });
  }
}
