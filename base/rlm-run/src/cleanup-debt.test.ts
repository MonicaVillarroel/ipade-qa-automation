import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionRefusedError } from "@rlm/contracts";
import { stepFulfillment, type AdoptionRule, type ChainCheck, type FlowContext, type FlowStep } from "@rlm/runtime";
import { FlowInterrupted, FlowStepFailed, FlowStopped, cleanupDebt, planFlow, runFlow, runTeardowns, type FlowOutcome } from "./flow";
import { runFlowWithCleanup, type RunFlowWithCleanupInput, type RunFlowWithCleanupResult } from "./flow-lifecycle";

// A run that ends in a throw still owes its cleanup. Everything here runs through the runner and through
// `runFlowWithCleanup` — the function `runQuoteFlow` calls — with stub steps and stand-in org operations,
// because the claim is about WHICH cleanup is owed and WHEN it is decided, and neither needs an org.

const pass = (step: string): ChainCheck => ({ step, what: "the thing", status: "PASS" });
const rule = (id: string): AdoptionRule => ({ sobject: `Child${id}`, foreignKey: "ParentId", parentKey: `made${id}` });

type Trouble = "run" | "verify" | "applicable" | "check" | "interrupt";

/** A step with a teardown and an adoption rule, which can be made to go wrong in one named way. */
function step(id: string, trouble?: Trouble): FlowStep {
  const boom = (): never => {
    throw new Error(`step ${id} broke in ${trouble}`);
  };
  return {
    id,
    name: `step ${id}`,
    tag: "standard",
    provides: [`made${id}`],
    adopts: [rule(id)],
    ...(trouble === "applicable" ? { applicable: () => boom() } : {}),
    run: async (f) => {
      f.produced[`made${id}`] = `id-${id}`;
      if (trouble === "run") boom();
      if (trouble === "interrupt") throw new SessionRefusedError("https://example.invalid/login");
    },
    verify: async () => {
      if (trouble === "verify") boom();
      return [trouble === "check" ? { ...pass(id), status: "FAIL" as const, expected: "x", actual: "y" } : pass(id)];
    },
    teardown: async () => {},
  };
}

const context = (produced: Record<string, unknown> = {}): FlowContext =>
  ({
    session: {} as never,
    ctx: {} as never,
    naming: {} as never,
    runShort: "aa11bb",
    now: new Date(2026, 6, 29),
    method: "API",
    scenario: {},
    produced,
  }) as FlowContext;

const ids = (steps: readonly FlowStep[]): string[] => steps.map((s) => s.id);
const children = (rules: readonly AdoptionRule[]): string[] => rules.map((r) => r.sobject);

/** The cleanup stand-in's result: nothing deleted, nothing adopted — the shape `cleanupRun` returns. */
const emptySummary = () => ({ runId: "run", deleted: [], alreadyGone: [], failed: [], adopted: [], notAdopted: [] });
/** What a stand-in `cleanup` was handed to adopt, as "Child1:id-1,…" — the rules resolved to parent Ids. */
const adoptedBy = (opts: { adoptions?: ReadonlyArray<{ sobject: string; foreignKey: string; parentId: string }> } | undefined): string =>
  (opts?.adoptions ?? []).map((a) => `${a.sobject}:${a.parentId}`).join(",");

/** Run a flow and hand back the runner's live outcome and whatever it threw. */
async function ran(steps: FlowStep[], opts: { stopBefore?: string } = {}): Promise<{ live: FlowOutcome; error: unknown }> {
  let live: FlowOutcome | undefined;
  let error: unknown;
  let seen = 0;
  await runFlow(planFlow(steps), context(), {
    onOutcome: (o) => (live = o),
    ...(opts.stopBefore ? { shouldStop: () => (steps[seen++]?.id === opts.stopBefore ? "asked to stop" : null) } : {}),
  }).catch((e) => {
    error = e;
  });
  assert.ok(live, "the runner handed over its outcome");
  return { live, error };
}

// ══ the debt, from the outcome alone ══

test("debt — an ordinary throw from `run` of step 3: steps 1 and 2 are owed, then step 3 itself", async () => {
  const { live, error } = await ran([step("1"), step("2"), step("3", "run"), step("4")]);
  assert.ok(error instanceof Error && !("outcome" in error), "the step's own error, carrying nothing");
  assert.equal((error as Error).message, "step 3 broke in run");

  const debt = cleanupDebt(live);
  assert.deepEqual(ids(debt.teardowns), ["1", "2", "3"], "in the order they ran, the unfinished one last");
  assert.deepEqual(children(debt.adoptions), ["Child1", "Child2", "Child3"]);
  assert.equal(live.inFlight?.id, "3");
  assert.deepEqual(ids(live.teardowns), ["1", "2"], "the outcome's own lists are not rewritten");
});

test("debt — an ordinary throw from `verify`: the step is owed exactly once", async () => {
  const { live } = await ran([step("1"), step("2", "verify")]);
  const debt = cleanupDebt(live);
  assert.deepEqual(ids(debt.teardowns), ["1", "2"]);
  assert.deepEqual(children(debt.adoptions), ["Child1", "Child2"]);
  assert.equal(live.inFlight, undefined, "its `run` returned — it is not in flight");
});

test("debt — an ordinary throw from `applicable`: that step did nothing and owes nothing", async () => {
  const { live, error } = await ran([step("1"), step("2", "applicable")]);
  assert.equal((error as Error).message, "step 2 broke in applicable");
  const debt = cleanupDebt(live);
  assert.deepEqual(ids(debt.teardowns), ["1"]);
  assert.deepEqual(children(debt.adoptions), ["Child1"]);
});

test("debt — a failed check and a stop owe exactly what the outcome lists, as before", async () => {
  const failed = await ran([step("1"), step("2", "check"), step("3")]);
  assert.ok(failed.error instanceof FlowStepFailed);
  assert.deepEqual(cleanupDebt(failed.live).teardowns, failed.live.teardowns);
  assert.deepEqual(cleanupDebt(failed.live).adoptions, failed.live.adoptions);
  assert.deepEqual(ids(failed.live.teardowns), ["1", "2"]);

  const stopped = await ran([step("1"), step("2"), step("3")], { stopBefore: "3" });
  assert.ok(stopped.error instanceof FlowStopped);
  assert.deepEqual(cleanupDebt(stopped.live).teardowns, stopped.live.teardowns);
  assert.deepEqual(cleanupDebt(stopped.live).adoptions, stopped.live.adoptions);
  assert.deepEqual(ids(stopped.live.teardowns), ["1", "2"]);
});

test("debt — an interruption inside `run` owes the interrupted step too (a change of behaviour)", async () => {
  const { live, error } = await ran([step("1"), step("2", "interrupt")]);
  assert.ok(error instanceof FlowInterrupted);
  assert.deepEqual(ids((error as FlowInterrupted).outcome.teardowns), ["1"], "the lists the error carries, as before");
  const debt = cleanupDebt(live);
  assert.deepEqual(ids(debt.teardowns), ["1", "2"]);
  assert.deepEqual(children(debt.adoptions), ["Child1", "Child2"]);
});

test("debt — a run that succeeds owes the outcome's lists, and nothing is left in flight", async () => {
  const { live, error } = await ran([step("1"), step("2")]);
  assert.equal(error, undefined);
  assert.equal(live.inFlight, undefined);
  assert.deepEqual(cleanupDebt(live).teardowns, live.teardowns);
  assert.deepEqual(cleanupDebt(live).adoptions, live.adoptions);
  assert.deepEqual(cleanupDebt(undefined), { teardowns: [], adoptions: [] }, "a runner that never started owes nothing");
});

test("debt — a step in flight with no teardown and no rules adds nothing", async () => {
  const bare: FlowStep = { id: "2", name: "bare", tag: "standard", run: async () => { throw new Error("x"); }, verify: async () => [] };
  const { live } = await ran([step("1"), bare]);
  assert.equal(live.inFlight?.id, "2");
  assert.deepEqual(ids(cleanupDebt(live).teardowns), ["1"]);
});

test("teardowns — the newest one throwing is reported, and every other still runs, newest first", async () => {
  const order: string[] = [];
  const undo = (id: string, broken = false): FlowStep => ({
    ...step(id),
    teardown: async () => {
      order.push(id);
      if (broken) throw new Error("stuck");
    },
  });
  const logged: string[] = [];
  await runTeardowns([undo("1"), undo("2"), undo("3", true)], context(), { log: (l) => logged.push(l) });
  assert.deepEqual(order, ["3", "2", "1"]);
  assert.match(logged.join("\n"), /teardown for step 3 failed: stuck/);
});

test("teardowns — a teardown that throws ANYTHING, with a logger that throws too, never stops the others", async () => {
  const revokedHere = Proxy.revocable({}, {});
  revokedHere.revoke();
  const unreadable = new Proxy({}, { getPrototypeOf: () => { throw new Error("prototype sentinel"); } });
  for (const thrown of [null, undefined, "a bare string", { message: 42 }, revokedHere.proxy, unreadable, 7]) {
    for (const brokenLogger of [false, true]) {
      const order: string[] = [];
      const undo = (id: string, broken = false): FlowStep => ({
        ...step(id),
        teardown: async () => {
          order.push(id);
          if (broken) throw thrown;
        },
      });
      const logged: string[] = [];
      await runTeardowns([undo("1"), undo("2", true), undo("3", true)], context(), {
        log: (l) => {
          if (brokenLogger) throw new Error("the logger sentinel");
          logged.push(l);
        },
      });
      assert.deepEqual(order, ["3", "2", "1"], "every teardown ran, newest first");
      if (!brokenLogger) assert.equal(logged.length, 2, "and each failure was said");
    }
  }
});

test("teardowns — a thrown STRING or object is never logged as it is; an Error's message is logged redacted", async () => {
  const sentinel = "teardown-credential-sentinel-91c2";
  // A real Salesforce-session shape, which the redactor knows; the sentinel above has no shape at all.
  const session = `00D000000000001!${"A".repeat(40)}`;
  const cases: Array<[string, unknown, RegExp]> = [
    ["a bare string", `access_token=${sentinel}`, /it threw a string, not an Error; its content is not logged/],
    ["an object", { access_token: sentinel, message: sentinel }, /it threw an object, not an Error/],
    ["a number", 7, /it threw a number, not an Error/],
    ["null", null, /it threw null, not an Error/],
    ["an Error quoting a session id", new Error(`unable to modify activated order (sid ${session})`), /unable to modify activated order/],
  ];
  for (const [label, thrown, expected] of cases) {
    for (const brokenLogger of [false, true]) {
      const order: string[] = [];
      const undo = (id: string, broken = false): FlowStep => ({
        ...step(id),
        teardown: async () => {
          order.push(id);
          if (broken) throw thrown;
        },
      });
      const logged: string[] = [];
      await runTeardowns([undo("1"), undo("2", true), undo("3")], context(), {
        log: (l) => {
          logged.push(l);
          if (brokenLogger) throw new Error("the logger sentinel");
        },
      });
      const all = logged.join("\n");
      assert.deepEqual(order, ["3", "2", "1"], `${label}: the other teardowns ran`);
      assert.match(all, /teardown for step 2 failed: /, `${label}: the failure is said`);
      assert.match(all, expected, `${label}: with the right wording`);
      assert.ok(!all.includes(sentinel), `${label}: the shapeless sentinel is not in the log`);
      assert.ok(!all.includes(session), `${label}: the session id is not in the log`);
    }
  }
});

// ══ the orchestration: teardown → adoption → deletion, on every way out ══

type Orchestrate = (input: RunFlowWithCleanupInput) => Promise<RunFlowWithCleanupResult>;

interface Driven {
  calls: string[];
  error: unknown;
  result: RunFlowWithCleanupResult | undefined;
}

const ledger = { retain: () => {}, finalize: () => {} } as never;

/** Drive an orchestration with stand-in operations that write down what they were handed, in order. */
async function drive(orchestrate: Orchestrate, steps: FlowStep[], opts: { keep?: boolean; stopBefore?: string } = {}): Promise<Driven> {
  const calls: string[] = [];
  let seen = 0;
  let error: unknown;
  const result = await orchestrate({
    ledger,
    plan: planFlow(steps),
    flow: context(),
    cleanupSession: { label: "cleanup" } as never,
    keep: !!opts.keep,
    log: () => {},
    ...(opts.stopBefore ? { runOptions: { shouldStop: () => (steps[seen++]?.id === opts.stopBefore ? "asked to stop" : null) } } : {}),
    operations: {
      teardowns: async (teardowns, flow) => {
        calls.push(`teardowns ${ids(teardowns).join(",") || "—"} via ${(flow.session as unknown as { label: string }).label}`);
      },
      // Adoption is the first phase of `cleanupRun`: what it is handed is what is adopted, before deleting.
      cleanup: async (session, _runId, opts) => {
        calls.push(`delete, adopting ${adoptedBy(opts)} via ${(session as unknown as { label: string }).label}`);
        return emptySummary();
      },
    },
  }).catch((e) => {
    error = e;
    return undefined;
  });
  return { calls, error, result };
}

/** Every claim about the orchestration, as one function — so it can be held against a wrong variant too. */
async function holds(orchestrate: Orchestrate): Promise<void> {
  // `owed` is the step ids; the adoption rules are Child<id> resolved to the parent `id-<id>` the step produced.
  const full = (owed: string, rules: string) => [
    `teardowns ${owed} via cleanup`,
    `delete, adopting ${rules.split(",").map((c) => `${c}:id-${c.slice(5)}`).join(",")} via cleanup`,
  ];

  const thrownInRun = await drive(orchestrate, [step("1"), step("2"), step("3", "run")]);
  assert.deepEqual(thrownInRun.calls, full("1,2,3", "Child1,Child2,Child3"), "ordinary throw from run");
  assert.equal((thrownInRun.error as Error).message, "step 3 broke in run", "the step's own error is what comes out");

  const thrownInVerify = await drive(orchestrate, [step("1"), step("2", "verify")]);
  assert.deepEqual(thrownInVerify.calls, full("1,2", "Child1,Child2"), "ordinary throw from verify");
  assert.equal((thrownInVerify.error as Error).message, "step 2 broke in verify");

  const failed = await drive(orchestrate, [step("1"), step("2", "check"), step("3")]);
  assert.deepEqual(failed.calls, full("1,2", "Child1,Child2"), "failed check");
  assert.ok(failed.error instanceof FlowStepFailed);

  const stopped = await drive(orchestrate, [step("1"), step("2"), step("3")], { stopBefore: "3" });
  assert.deepEqual(stopped.calls, full("1,2", "Child1,Child2"), "stop");
  assert.ok(stopped.error instanceof FlowStopped);

  const interrupted = await drive(orchestrate, [step("1"), step("2", "interrupt")]);
  assert.deepEqual(interrupted.calls, full("1,2", "Child1,Child2"), "interruption");
  assert.ok(interrupted.error instanceof FlowInterrupted);

  const ok = await drive(orchestrate, [step("1"), step("2")]);
  assert.deepEqual(ok.calls, full("1,2", "Child1,Child2"), "success");
  assert.equal(ok.error, undefined);
  assert.equal(ok.result?.cleanedUp, true);

  const keptOk = await drive(orchestrate, [step("1"), step("2")], { keep: true });
  assert.deepEqual(keptOk.calls, [], "keep on a success: nothing is torn down, adopted or deleted");
  assert.equal(keptOk.result?.retained, true);
  const keptThrow = await drive(orchestrate, [step("1"), step("2", "run")], { keep: true });
  assert.deepEqual(keptThrow.calls, [], "keep on a throw: the same");
  assert.equal((keptThrow.error as Error).message, "step 2 broke in run");
}

test("orchestration — teardown, then cleanup that adopts and deletes, in that order on every way out; `keep` skips all of it", async () => {
  await holds(runFlowWithCleanup);
});

// ── The caller's bookkeeping cannot replace what the flow threw ──

for (const trouble of ["run", "check", "interrupt", "stop"] as const) {
  test(`orchestration — \`onFlowError\` throwing does not replace the flow's error, and cleanup still runs (${trouble})`, async () => {
    const calls: string[] = [];
    const logged: string[] = [];
    let seen = 0;
    const steps = trouble === "stop" ? [step("1"), step("2")] : [step("1"), step("2", trouble)];
    let original: unknown;
    let out: unknown;
    await runFlowWithCleanup({
      ledger,
      plan: planFlow(steps),
      flow: context(),
      cleanupSession: {} as never,
      keep: false,
      log: (l) => logged.push(l),
      ...(trouble === "stop" ? { runOptions: { shouldStop: () => (steps[seen++]?.id === "2" ? "asked to stop" : null) } } : {}),
      onFlowError: (e) => {
        original = e;
        throw new Error("the bookkeeping sentinel");
      },
      operations: {
        teardowns: async (owed) => void calls.push(`teardowns ${ids(owed).join(",")}`),
        cleanup: async () => (calls.push("delete"), emptySummary()),
      },
    }).catch((e) => {
      out = e;
    });

    assert.ok(original, "the callback was called");
    assert.equal(out, original, "the very object the flow threw is what comes out");
    assert.notEqual((out as Error).message, "the bookkeeping sentinel");
    if (trouble === "stop") assert.ok(out instanceof FlowStopped);
    if (trouble === "interrupt") assert.ok(out instanceof FlowInterrupted);
    if (trouble === "check") assert.ok(out instanceof FlowStepFailed);
    assert.deepEqual(calls, [`teardowns ${trouble === "stop" ? "1" : "1,2"}`, "delete"], "cleanup ran in full");
    assert.match(logged.join("\n"), /bookkeeping threw an object and was ignored/);
    assert.ok(!logged.join("\n").includes("the bookkeeping sentinel"), "what it threw is not written to the log");
  });
}

// ── …whatever the bookkeeping throws, and even when the logger throws too ──

const circular: Record<string, unknown> = {};
circular["self"] = circular;
const revoked = Proxy.revocable({}, {});
revoked.revoke();
const refuse = (): never => {
  throw new Error("hostile sentinel");
};
const hostile = new Proxy(
  {},
  { get: refuse, has: refuse, getPrototypeOf: refuse, ownKeys: refuse, getOwnPropertyDescriptor: refuse, defineProperty: refuse },
);
const THROWN: Array<[string, unknown]> = [
  ["an Error", new Error("sentinel")],
  ["null", null],
  ["undefined", undefined],
  ["a string", "a bare string"],
  ["an object with no message", { code: 7 }],
  ["an object whose message is not a string", { message: 42 }],
  ["an object that cannot be serialised", circular],
  // Values that throw when they are merely LOOKED at: `instanceof`, a property read, a coercion.
  ["a revoked Proxy", revoked.proxy],
  ["a Proxy that refuses to give its prototype", new Proxy({}, { getPrototypeOf: () => { throw new Error("prototype sentinel"); } })],
  ["a Proxy that throws on every operation", hostile],
  ["a function", () => "a thrown function"],
  ["a symbol", Symbol("thrown")],
  ["a bigint", 10n],
];

for (const [label, thrown] of THROWN) {
  for (const brokenLogger of [false, true]) {
    test(`orchestration — bookkeeping throws ${label}${brokenLogger ? ", and the logger throws" : ""}: the flow's own error comes out, cleanup runs`, async () => {
      for (const trouble of ["run", "interrupt", "stop"] as const) {
        const calls: string[] = [];
        let seen = 0;
        const steps = trouble === "stop" ? [step("1"), step("2")] : [step("1"), step("2", trouble)];
        let original: unknown;
        let out: unknown;
        await runFlowWithCleanup({
          ledger,
          plan: planFlow(steps),
          flow: context(),
          cleanupSession: {} as never,
          keep: false,
          log: () => {
            if (brokenLogger) throw new Error("the logger sentinel");
          },
          ...(trouble === "stop" ? { runOptions: { shouldStop: () => (steps[seen++]?.id === "2" ? "asked to stop" : null) } } : {}),
          onFlowError: (e) => {
            original = e;
            throw thrown;
          },
          // Stand-ins that do not log, so a broken logger is met only on the diagnostic path under test.
          operations: {
            teardowns: async (owed) => void calls.push(`teardowns ${ids(owed).join(",")}`),
            cleanup: async (_s, _r, opts) => (calls.push(`delete, adopting ${adoptedBy(opts)}`), emptySummary()),
          },
        }).catch((e) => {
          out = e;
        });

        assert.ok(original !== undefined, `${trouble}: the callback was called`);
        // `===`, not `assert.equal` on the thrown value: nothing here may look INSIDE what was thrown.
        assert.ok(out === original, `${trouble}: the very object the flow threw comes out`);
        if (trouble === "stop") assert.ok(out instanceof FlowStopped);
        if (trouble === "interrupt") assert.ok(out instanceof FlowInterrupted);
        assert.deepEqual(calls, [`teardowns ${trouble === "stop" ? "1" : "1,2"}`, `delete, adopting ${trouble === "stop" ? "Child1:id-1" : "Child1:id-1,Child2:id-2"}`],
          `${trouble}: teardown, adoption and deletion all ran`);
      }
    });
  }
}

// ── …and nothing of what the bookkeeping threw reaches the log ──
//
// A thrown value can hold a credential, and this log is not promised to redact. The sentinels below have
// NO recognisable shape on purpose: a redactor that works by pattern would let them through, so only
// "the content is never logged" can pass this.

const SECRET = "credential-sentinel-7f3a";
const errorNamed = new Error(`request failed: token=${SECRET}`);
errorNamed.name = `Named${SECRET}`;
const LEAKY: Array<[string, unknown, string]> = [
  ["an object holding a token", { access_token: SECRET, nested: { password: SECRET } }, "an object"],
  ["a bare string", SECRET, "a string"],
  ["an Error whose message quotes it", new Error(`request failed: token=${SECRET}`), "an object"],
  ["an Error whose name carries it", errorNamed, "an object"],
  ["an object with a toString that returns it", { toString: () => SECRET, toJSON: () => SECRET }, "an object"],
];

for (const [label, thrown, kind] of LEAKY) {
  test(`orchestration — bookkeeping throws ${label}: the log names the kind and holds none of the content`, async () => {
    const logged: string[] = [];
    const calls: string[] = [];
    let original: unknown;
    let out: unknown;
    await runFlowWithCleanup({
      ledger,
      plan: planFlow([step("1"), step("2", "run")]),
      flow: context(),
      cleanupSession: {} as never,
      keep: false,
      log: (l) => logged.push(l),
      onFlowError: (e) => {
        original = e;
        throw thrown;
      },
      operations: {
        teardowns: async (owed) => void calls.push(`teardowns ${ids(owed).join(",")}`),
        cleanup: async (_s, _r, opts) => (calls.push(`delete, adopting ${adoptedBy(opts)}`), emptySummary()),
      },
    }).catch((e) => {
      out = e;
    });

    const all = logged.join("\n");
    assert.ok(all.includes(`bookkeeping threw ${kind} and was ignored`), `the line is there: ${all}`);
    assert.ok(!all.includes(SECRET), "the sentinel is nowhere in the log");
    assert.ok(!all.includes("credential"), "not even a fragment of it");
    assert.equal(out, original, "the flow's own error still comes out");
    assert.deepEqual(calls, ["teardowns 1,2", "delete, adopting Child1:id-1,Child2:id-2"], "and cleanup ran in full");
  });
}

// ── A teardown's scenario reads land in the run's ONE list, however the caller passed it ──

for (const how of ["neither", "runOptions.reads", "reads"] as const) {
  test(`orchestration — a field read only in a teardown is recorded in the run's list (caller passes: ${how})`, async () => {
    const tearsDown: FlowStep = {
      ...step("1"),
      key: "tears.down",
      params: [],
      teardown: async (f) => void f.scenario["readOnlyInTeardown"],
    };
    const reads: never[] = [];
    const result = await runFlowWithCleanup({
      ledger,
      plan: planFlow([tearsDown]),
      flow: context(),
      cleanupSession: {} as never,
      keep: false,
      log: () => {},
      ...(how === "reads" ? { reads } : {}),
      ...(how === "runOptions.reads" ? { runOptions: { reads } } : {}),
      // The REAL teardowns run; adoption and deletion are stood in.
      operations: { cleanup: async () => emptySummary() },
    });

    const recorded = result.result.undeclaredReads;
    assert.deepEqual(
      recorded.map((r) => `${r.key}:${r.name}:${r.during}`),
      ["tears.down:readOnlyInTeardown:teardown"],
    );
    if (how !== "neither") assert.equal(recorded, reads, "and it is the caller's own list");
  });
}

// ── The caller's `onCleanupSettled` is guarded: it cannot replace the flow's error ──

test("orchestration — `onCleanupSettled` throwing does not replace the flow's own error; one log line names the kind only", async () => {
  const logged: string[] = [];
  let flowError: unknown;
  let told = 0;
  try {
    await runFlowWithCleanup({
      ledger,
      plan: planFlow([step("1"), step("2", "run")]),
      flow: context(),
      cleanupSession: {} as never,
      keep: false,
      log: (l) => logged.push(l),
      onCleanupSettled: () => {
        told += 1;
        throw new Error("BOOKKEEPING-CONTENT-NOT-FOR-THE-LOG");
      },
      operations: { teardowns: async () => {}, cleanup: async () => emptySummary() },
    });
    assert.fail("the flow's error must come out");
  } catch (e) {
    flowError = e;
  }
  assert.equal(told, 1, "the callback was reached");
  assert.equal((flowError as Error).message, "step 2 broke in run", "the FLOW's error, not the callback's");
  const ours = logged.filter((l) => /cleanup bookkeeping threw/.test(l));
  assert.equal(ours.length, 1);
  assert.match(ours[0]!, /threw an object/);
  assert.ok(!logged.join("\n").includes("BOOKKEEPING-CONTENT-NOT-FOR-THE-LOG"));
});

test("orchestration — `onCleanupSettled` throwing after a flow that SUCCEEDED: the call still resolves, one log line, no content", async () => {
  const logged: string[] = [];
  const result = await runFlowWithCleanup({
    ledger,
    plan: planFlow([step("1")]),
    flow: context(),
    cleanupSession: {} as never,
    keep: false,
    log: (l) => logged.push(l),
    onCleanupSettled: () => {
      throw "BOOKKEEPING-CONTENT-NOT-FOR-THE-LOG";
    },
    operations: { teardowns: async () => {}, cleanup: async () => emptySummary() },
  });
  assert.equal(result.cleanedUp, true);
  const ours = logged.filter((l) => /cleanup bookkeeping threw/.test(l));
  assert.equal(ours.length, 1);
  assert.match(ours[0]!, /threw a string/);
  assert.ok(!logged.join("\n").includes("BOOKKEEPING-CONTENT-NOT-FOR-THE-LOG"));
});

// ── The same claims, held against two orchestrations that are wrong in the two ways this one could be ──
//
// Both wrap the real function and corrupt only WHERE the debt comes from, through the stand-in operations
// — a harness of this test, not a switch in the shipped code.

/** Wrong: the debt is known only when the flow returned (the defect this task removes). */
const debtOnSuccessOnly: Orchestrate = (input) => {
  let flowThrew = false;
  return runFlowWithCleanup({
    ...input,
    onFlowError: () => (flowThrew = true),
    operations: {
      ...input.operations,
      teardowns: (owed, flow, o) => input.operations!.teardowns!(flowThrew ? [] : owed, flow, o),
      cleanup: (session, runId, o) => input.operations!.cleanup!(session, runId, flowThrew ? { ...o, adoptions: [] } : o),
    },
  });
};

/** Wrong: the debt is not yet computed when cleanup uses it (computed after the cleanup). */
const debtAfterCleanup: Orchestrate = (input) =>
  runFlowWithCleanup({
    ...input,
    operations: {
      ...input.operations,
      teardowns: (_owed, flow, o) => input.operations!.teardowns!([], flow, o),
      cleanup: (session, runId, o) => input.operations!.cleanup!(session, runId, { ...o, adoptions: [] }),
    },
  });

test("orchestration — the same claims are RED for a debt known only on success, and for one computed after cleanup", async () => {
  await assert.rejects(holds(debtOnSuccessOnly), /ordinary throw from run/);
  await assert.rejects(holds(debtAfterCleanup), /ordinary throw from run/);
});

// ══ the base's one teardown, on the real step 12, with an Order that has a state ══

const ORDER = "801000000000001AAA";

/** One Order's status, and every call made to it — a session stand-in the step and the cleanup share. */
function orderOrg(opts: { refuseActivation?: boolean; submitThrows?: boolean } = {}) {
  const org = { status: "Draft" as string, calls: [] as string[] };
  const session = (label: string) =>
    ({
      update: async (sobject: string, id: string, fields: Record<string, unknown>) => {
        org.calls.push(`${label}.update ${sobject} ${id} ${JSON.stringify(fields)}`);
        if (fields["Status"] === "Activated" && opts.refuseActivation) throw new Error("activation refused by the org");
        if (id === ORDER && typeof fields["Status"] === "string") org.status = fields["Status"];
      },
      invokeAction: async (name: string) => {
        org.calls.push(`${label}.invokeAction ${name}`);
        if (opts.submitThrows) throw new Error("submit failed after the Order was activated");
        return [{ outputValues: { fulfillmentPlanId: "0fp000000000001AAA", submitStatus: "Submitted" } }];
      },
      // The step records the plan the platform made, in the ledger. Not a call to the Order.
      recordPlatformCreated: (sobject: string) => {
        org.calls.push(`${label}.recordPlatformCreated ${sobject}`);
      },
    }) as never;
  return { org, session };
}

/** The real step 12 `run` and `teardown`; `verify` is stood in, because it only reads and is not under test. */
const realStep12: FlowStep = { ...stepFulfillment, verify: async () => [] };
const givesOrder: FlowStep = {
  id: "11",
  name: "an order exists",
  tag: "standard",
  provides: ["orderId"],
  run: async (f) => {
    f.produced["orderId"] = ORDER;
  },
  verify: async () => [],
};

interface Step12Run {
  org: { status: string; calls: string[] };
  error: unknown;
  teardownCalls: string[];
}

async function runStep12(
  opts: { refuseActivation?: boolean; submitThrows?: boolean },
  tamper: Partial<Pick<RunFlowWithCleanupInput, "beforeCleanup" | "operations">> & { flow?: (f: FlowContext) => void } = {},
): Promise<Step12Run> {
  const { org, session } = orderOrg(opts);
  const flow = { ...context(), session: session("run") } as FlowContext;
  let error: unknown;
  await runFlowWithCleanup({
    ledger,
    plan: planFlow([givesOrder, realStep12]),
    flow,
    cleanupSession: session("cleanup"),
    keep: false,
    log: () => {},
    // The real teardowns run; adoption and deletion are stood in — they are not what this case is about.
    operations: {
      cleanup: async () => emptySummary(),
      ...tamper.operations,
    },
    ...(tamper.flow ? { beforeCleanup: async () => tamper.flow!(flow) } : {}),
  }).catch((e) => {
    error = e;
  });
  return { org, error, teardownCalls: org.calls.filter((c) => c.startsWith("cleanup.")) };
}

/** What must hold after cleanup, whatever happened in `run`. */
function assertOrderRestored(r: Step12Run): void {
  assert.deepEqual(
    r.teardownCalls,
    [`cleanup.update Order ${ORDER} {"Status":"Draft"}`],
    "the teardown made exactly one call: THIS Order back to Draft, through the cleanup session",
  );
  assert.equal(r.org.status, "Draft", "the Order ends in Draft");
}

test("step 12 — the activation is refused: the step was in flight, its teardown runs, the Order is in Draft", async () => {
  const r = await runStep12({ refuseActivation: true });
  assert.equal((r.error as Error).message, "activation refused by the org");
  assert.deepEqual(r.org.calls.filter((c) => c.startsWith("run.")), [`run.update Order ${ORDER} {"Status":"Activated"}`]);
  assertOrderRestored(r);
});

test("step 12 — activated, then the submit throws: the Order is put back to Draft (the case this exists for)", async () => {
  const r = await runStep12({ submitThrows: true });
  assert.equal((r.error as Error).message, "submit failed after the Order was activated");
  assert.deepEqual(r.org.calls.slice(0, 2), [`run.update Order ${ORDER} {"Status":"Activated"}`, "run.invokeAction submitSalesTransaction"]);
  assertOrderRestored(r);
});

test("step 12 — the step succeeds: the teardown is owed as before, and the Order ends in Draft", async () => {
  const r = await runStep12({});
  assert.equal(r.error, undefined);
  assertOrderRestored(r);
});

test("step 12 — the assertions can fail: a teardown aimed at another Order, and a debt without the step in flight", async () => {
  const otherId = await runStep12({ submitThrows: true }, { flow: (f) => (f.produced["orderId"] = "801000000000009ZZZ") });
  assert.throws(() => assertOrderRestored(otherId), /THIS Order back to Draft/);
  assert.equal(otherId.org.status, "Activated", "the real Order was left activated");

  // The debt as it was before this change: only steps whose `run` returned.
  const withoutInFlight = await runStep12(
    { submitThrows: true },
    { operations: { teardowns: (owed, flow, o) => runTeardowns(owed.filter((s) => s.id !== "12"), flow, o) } },
  );
  assert.throws(() => assertOrderRestored(withoutInFlight));
  assert.equal(withoutInFlight.org.status, "Activated");
});

// ══ the second line: nothing in `runQuoteFlow` collects the debt itself any more ══

const COLLECTS_DEBT = /\b(teardowns|adoptions)\s*(=(?!=)|\.push\()/;

test("source — `quote-run.ts` assigns no list of teardowns or adoption rules; the one function decides", () => {
  assert.ok(COLLECTS_DEBT.test("            teardowns = [...e.outcome.teardowns];"), "the old form is detected");
  assert.ok(COLLECTS_DEBT.test("        adoptions = [...result.adoptions];"));
  assert.ok(!COLLECTS_DEBT.test("      if (debt.adoptions.length) {"), "a read is not an assignment");

  const source = readFileSync(join(__dirname, "quote-run.ts"), "utf8");
  assert.ok(source.includes("runFlowWithCleanup("), "the run goes through the one function");
  const offending = source.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && COLLECTS_DEBT.test(l));
  assert.deepEqual(offending, []);
});
