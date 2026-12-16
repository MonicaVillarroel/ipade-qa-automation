import { test } from "node:test";
import assert from "node:assert/strict";
import type { CheckResult, OrgCheck, OrgReader } from "@rlm/contracts";
import { CallCeilingError, CursorOutsideRouteError, IncompleteReadError, ReadFailedError } from "./reader";
import { InputRefusedError, InvalidCheckResultError, readInput, runCheck, whyNotAVerdict } from "./run";

const noReader: OrgReader = {
  query: async () => {
    throw new Error("the reader was called");
  },
};

function check(run: OrgCheck["run"]): OrgCheck {
  return {
    key: "test.sample",
    what: "a sample",
    reads: [],
    params: [
      { name: "thing", type: "text", required: true, meaning: "the thing", shape: { is: "text" } },
      { name: "expect-active", type: "true or false", required: true, meaning: "expected", shape: { is: "boolean" } },
      { name: "mode", type: "one of", required: false, meaning: "mode", shape: { is: "one-of", values: ["a", "b"] } },
    ],
    run,
  };
}
const sample = check(async () => ({ verdict: "PASS", expected: "x", actual: "x", notes: [] }));

function refused(raw: Record<string, string>): readonly string[] {
  try {
    readInput(sample, raw);
  } catch (err) {
    assert.ok(err instanceof InputRefusedError);
    return err.problems;
  }
  return assert.fail("the input was accepted");
}

test("readInput — text is read into the shapes the check declared", () => {
  assert.deepEqual(readInput(sample, { thing: "Account", "expect-active": "true", mode: "b" }), {
    thing: "Account",
    "expect-active": true,
    mode: "b",
  });
  assert.deepEqual(readInput(sample, { thing: "It's", "expect-active": "false" }), { thing: "It's", "expect-active": false });
});

test("readInput — every problem is named at once, and nothing is guessed", () => {
  assert.deepEqual(refused({}), ['"thing" is required', '"expect-active" is required']);
  assert.deepEqual(refused({ thing: "  ", "expect-active": "true" }), ['"thing" is empty']);
  for (const notBoolean of ["yes", "TRUE", "1", ""]) {
    assert.deepEqual(refused({ thing: "x", "expect-active": notBoolean }), ['"expect-active" must be exactly true or false']);
  }
  assert.deepEqual(refused({ thing: "x", "expect-active": "true", mode: "c" }), ['"mode" must be one of: a, b']);
  // A typo in a NAME must not become a check that judges something else.
  assert.deepEqual(refused({ thing: "x", "expect-active": "true", "expect-actve": "false" }), [
    'unknown parameter "expect-actve"',
  ]);
});

test("readInput — a rule between two parameters refuses, after the shapes passed", () => {
  const exclusive: typeof sample = {
    ...sample,
    inputProblems: (input) => (input["mode"] === "a" && input["expect-active"] === true ? ["mode a cannot expect active"] : []),
  };
  assert.throws(
    () => readInput(exclusive, { thing: "x", "expect-active": "true", mode: "a" }),
    (e) => e instanceof InputRefusedError && e.problems[0] === "mode a cannot expect active",
  );
  assert.deepEqual(readInput(exclusive, { thing: "x", "expect-active": "false", mode: "a" }), {
    thing: "x",
    "expect-active": false,
    mode: "a",
  });
});

test("whyNotAVerdict — only the three shapes of the contract pass", () => {
  assert.equal(whyNotAVerdict({ verdict: "PASS", expected: "a", actual: "a", notes: [] }), null);
  assert.equal(whyNotAVerdict({ verdict: "FAIL", expected: "a", actual: "b", notes: ["n"] }), null);
  assert.equal(whyNotAVerdict({ verdict: "BLOCKED", reason: "absent", notes: [] }), null);
  assert.equal(whyNotAVerdict({ verdict: "BLOCKED", reason: " ", notes: [] }), "BLOCKED without a reason");
  assert.equal(whyNotAVerdict({ verdict: "BLOCKED", notes: [] }), "BLOCKED without a reason");
  assert.equal(whyNotAVerdict({ verdict: "PASS", notes: [] }), "PASS without expected and actual");
  assert.equal(whyNotAVerdict({ verdict: "INFO", notes: [] }), "the verdict is not PASS, FAIL or BLOCKED");
  assert.equal(whyNotAVerdict({ verdict: "PASS", expected: "a", actual: "a" }), "notes is not a list of text");
  assert.equal(whyNotAVerdict(null), "not an object");
});

test("runCheck — a verdict comes back as it is, notes included", async () => {
  const withNote: CheckResult = { verdict: "FAIL", expected: "active", actual: "inactive", notes: ["a newer draft exists"] };
  assert.deepEqual(await runCheck(check(async () => withNote), noReader, {}), withNote);
});

test("runCheck — a failure to READ is BLOCKED, with the reader's own reason", async () => {
  const cases: Array<[Error, RegExp]> = [
    [new ReadFailedError(new Error("INVALID_SESSION_ID: session 00D000000000001!AQEAQabcdefghijklmnopqrstuvwxyz0123456789 expired")), /^the org refused the read: INVALID_SESSION_ID: session \[REDACTED\] expired$/],
    [new ReadFailedError("secret-string-thrown"), /^the org refused the read: a string was thrown$/],
    [new CallCeilingError(), /more requests than one check may make/],
    [new IncompleteReadError("it does not say whether the result is done"), /does not show a complete result/],
    [new CursorOutsideRouteError(), /outside the query route/],
  ];
  for (const [thrown, reason] of cases) {
    const result = await runCheck(check(async () => Promise.reject(thrown)), noReader, {});
    assert.equal(result.verdict, "BLOCKED", thrown.name);
    assert.ok(result.verdict === "BLOCKED" && reason.test(result.reason), `${thrown.name}: ${JSON.stringify(result)}`);
    assert.deepEqual(result.notes, []);
  }
});

test("runCheck — an exception of the check's OWN code is rethrown, before a read and after one; never BLOCKED", async () => {
  const bug = new TypeError("Cannot read properties of undefined (reading 'IsActive')");
  const before = check(async () => {
    throw bug;
  });
  await assert.rejects(runCheck(before, noReader, {}), (e) => e === bug);

  let asked = 0;
  const answering: OrgReader = {
    query: async <T>() => {
      asked += 1;
      return [] as T[];
    },
  };
  const after = check(async (reader) => {
    await reader.query("SELECT a FROM X");
    throw bug;
  });
  await assert.rejects(runCheck(after, answering, {}), (e) => e === bug);
  assert.equal(asked, 1);

  // A thrown value that is not an Error is not a read failure either.
  await assert.rejects(runCheck(check(async () => Promise.reject("a string")), noReader, {}), (e) => e === "a string");
});

test("runCheck — a result that is not a verdict is the check's defect, never BLOCKED", async () => {
  const cases: unknown[] = [
    { verdict: "INFO", notes: [] },
    { verdict: "BLOCKED", notes: [] },
    { verdict: "PASS", notes: [] },
    undefined,
  ];
  for (const bad of cases) {
    await assert.rejects(
      runCheck(check(async () => bad as CheckResult), noReader, {}),
      (e) => e instanceof InvalidCheckResultError && e.message.includes('"test.sample"'),
    );
  }
});
