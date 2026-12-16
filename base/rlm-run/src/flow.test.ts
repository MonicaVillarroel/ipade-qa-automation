import { strict as assert } from "node:assert";
import { test } from "node:test";
import { SessionRefusedError } from "@rlm/contracts";
import { resolveAdoptions, type ChainCheck, type FlowContext, type FlowStep } from "@rlm/runtime";
import { FlowInterrupted, FlowPlanError, FlowStepFailed, cleanupDebt, planFlow, runFlow, type FlowOutcome } from "./flow";

// The runner is pure orchestration, so these need no org at all — which is the point of splitting
// plan from run: a selection can be judged before anything is created.

const pass = (step: string, what: string): ChainCheck => ({ step, what, status: "PASS" });
const fail = (step: string, what: string): ChainCheck => ({
  step,
  what,
  status: "FAIL",
  expected: "x",
  actual: "y",
});

/** A step that records that it ran, and optionally fails its own check. */
function fakeStep(
  id: string,
  opts: {
    requires?: string[];
    provides?: string[];
    applicable?: boolean;
    failing?: boolean;
    ran?: string[];
  } = {},
): FlowStep {
  return {
    id,
    name: `step ${id}`,
    tag: "standard",
    ...(opts.requires ? { requires: opts.requires } : {}),
    ...(opts.provides ? { provides: opts.provides } : {}),
    ...(opts.applicable === false ? { applicable: () => false } : {}),
    run: async (f) => {
      opts.ran?.push(id);
      for (const k of opts.provides ?? []) f.produced[k] = `${k}-from-${id}`;
    },
    verify: async () => [opts.failing ? fail(id, "the thing") : pass(id, "the thing")],
  };
}

/** The adoption rules a run wrote to its ledger, as the stub session received them. */
type AdoptCall = { sobject: string; foreignKey: string; parentId: string };

const context = (written: AdoptCall[] = [], opts: { ledgerRefuses?: boolean } = {}): FlowContext =>
  ({
    session: {
      ledger: {
        adoptLater: (rule: AdoptCall) => {
          if (opts.ledgerRefuses) throw new Error("disk full");
          written.push(rule);
        },
      },
    } as never,
    ctx: {} as never,
    naming: {} as never,
    runShort: "aa11bb",
    now: new Date(2026, 6, 29),
    method: "API",
    scenario: {},
    produced: {},
  }) as FlowContext;

// ══ plan — a broken selection costs nothing ══

test("plan — every step runs when nothing is selected away", () => {
  const plan = planFlow([fakeStep("1"), fakeStep("2")]);
  assert.deepEqual(plan.willRun, ["1", "2"]);
  assert.equal(plan.planned.filter((p) => p.skipped).length, 0);
});

test("plan — `only` keeps the flow's order, not the argument's", () => {
  const plan = planFlow([fakeStep("1"), fakeStep("2"), fakeStep("3")], { only: ["3", "1"] });
  assert.deepEqual(plan.willRun, ["1", "3"], "the flow is a sequence; the selection is a filter");
  assert.match(plan.planned[1]!.skipped!, /not selected/);
});

test("plan — `skip` removes a step and says so", () => {
  const plan = planFlow([fakeStep("1"), fakeStep("2")], { skip: ["2"] });
  assert.deepEqual(plan.willRun, ["1"]);
  assert.match(plan.planned[1]!.skipped!, /excluded/);
});

test("plan — an unknown step id names what the flow offers", () => {
  assert.throws(
    () => planFlow([fakeStep("1"), fakeStep("2")], { only: ["9"] }),
    (e: Error) => {
      assert.equal(e.name, "FlowPlanError");
      assert.match(e.message, /no step "9" in this flow. Available: 1, 2/);
      return true;
    },
  );
});

// THE REASON plan AND run ARE SEPARATE: this must fail with nothing created in a client's org.
test("plan — a step whose prerequisite was deselected is REFUSED, naming the provider", () => {
  const steps = [
    fakeStep("1", { provides: ["accountId"] }),
    fakeStep("2", { requires: ["accountId"], provides: ["quoteId"] }),
    fakeStep("3", { requires: ["quoteId"] }),
  ];
  assert.throws(
    () => planFlow(steps, { only: ["3"] }),
    (e: Error) => {
      assert.equal(e.name, "FlowPlanError");
      assert.match(e.message, /step 3 \(step 3\) needs "quoteId"/);
      assert.match(e.message, /Provided by: step 2 \(step 2\)/);
      assert.match(e.message, /Nothing was created/);
      return true;
    },
  );
});

// Order matters: a provider that comes LATER does not satisfy an earlier consumer.
test("plan — a provider later in the flow does not satisfy an earlier step", () => {
  const steps = [fakeStep("1", { requires: ["quoteId"] }), fakeStep("2", { provides: ["quoteId"] })];
  assert.throws(() => planFlow(steps), FlowPlanError);
});

test("plan — nothing in the flow provides it: the message says that instead of a provider", () => {
  assert.throws(
    () => planFlow([fakeStep("1", { requires: ["orderId"] })]),
    /Nothing in this flow provides it/,
  );
});

// ══ run — in order, checked step by step ══

test("run — steps run in order and every check is collected", async () => {
  const ran: string[] = [];
  const plan = planFlow([
    fakeStep("1", { provides: ["accountId"], ran }),
    fakeStep("2", { requires: ["accountId"], ran }),
  ]);
  const out = await runFlow(plan, context());

  assert.deepEqual(ran, ["1", "2"]);
  assert.deepEqual(out.ran, ["1", "2"]);
  assert.equal(out.checks.length, 2);
  assert.equal(out.failed, 0);
});

test("run — `produced` is how one step reaches the next", async () => {
  const f = context();
  const plan = planFlow([
    fakeStep("1", { provides: ["quoteId"] }),
    fakeStep("2", { requires: ["quoteId"] }),
  ]);
  await runFlow(plan, f);
  assert.equal(f.produced["quoteId"], "quoteId-from-1");
});

// A deselected step and a step with nothing to do are DIFFERENT, and neither may read as a pass.
test("run — a step that is not applicable is skipped with a reason, not run and not passed", async () => {
  const ran: string[] = [];
  const plan = planFlow([fakeStep("1", { ran }), fakeStep("2", { applicable: false, ran })]);
  const out = await runFlow(plan, context());

  assert.deepEqual(ran, ["1"], "it did not run");
  assert.deepEqual(out.ran, ["1"]);
  assert.match(out.skipped["2"]!, /nothing to do for this scenario/);
  assert.equal(out.checks.length, 1, "and it contributed no checks — skipping does not fake coverage");
});

test("run — a deselected step keeps its own reason in the outcome", async () => {
  const plan = planFlow([fakeStep("1"), fakeStep("2")], { skip: ["2"] });
  const out = await runFlow(plan, context());
  assert.match(out.skipped["2"]!, /excluded/);
});

// Verify runs right after its own step, so a failure is attributed where it happened and nothing
// is built on top of a broken foundation.
test("run — a failed check throws at THAT step, and later steps never run", async () => {
  const ran: string[] = [];
  const plan = planFlow([
    fakeStep("1", { provides: ["accountId"], ran }),
    fakeStep("2", { requires: ["accountId"], failing: true, ran }),
    fakeStep("3", { ran }),
  ]);

  await assert.rejects(
    () => runFlow(plan, context()),
    (e: Error) => {
      assert.equal(e.name, "FlowStepFailed");
      const failed = e as FlowStepFailed;
      assert.equal(failed.step.id, "2");
      assert.equal(failed.checks.length, 1, "it carries the step's checks, not just a message");
      // The adoption rules of the steps that ran travel with the error: a failed run is exactly
      // when platform-created records get stranded.
      assert.deepEqual(failed.outcome.ran, ["1", "2"]);
      assert.match(e.message, /step 2 \(step 2\): 1 check\(s\) FAILED — the thing: expected x, got y/);
      return true;
    },
  );
  assert.deepEqual(ran, ["1", "2"], "step 3 was never reached");
});

// Adoption rules come only from steps that RAN. A skipped step caused nothing, so querying on its
// behalf would look for records that cannot exist.
test("run — adoption rules come from the steps that ran, resolved, and are WRITTEN to the ledger", async () => {
  const withAdopts = (id: string, sobject: string): FlowStep => ({
    ...fakeStep(id, { provides: ["quoteId"] }),
    adopts: [{ sobject, foreignKey: "RefId", parentKey: "quoteId" }],
  });
  const written: AdoptCall[] = [];
  const f = context(written);
  const plan = planFlow([withAdopts("1", "Made1"), withAdopts("2", "Made2")], { skip: ["2"] });
  const out = await runFlow(plan, f);

  // The outcome holds the RULES (unresolved); the ledger holds them resolved to the parent Id the run produced.
  assert.deepEqual(out.adoptions, [{ sobject: "Made1", foreignKey: "RefId", parentKey: "quoteId" }]);
  assert.deepEqual(resolveAdoptions(out.adoptions, f.produced), [{ sobject: "Made1", foreignKey: "RefId", parentId: "quoteId-from-1" }]);
  assert.deepEqual(
    written,
    [{ sobject: "Made1", foreignKey: "RefId", parentId: "quoteId-from-1" }],
    "a recovery after a crash reads these from the ledger, not from memory",
  );
});

// ══ a step that THROWS — review finding: the state cleanup needs used to be lost ══

/** Run a plan, and hand back the live outcome (from `onOutcome`) and whatever `runFlow` threw. */
async function runAndCatch(plan: ReturnType<typeof planFlow>, f: FlowContext): Promise<{ live: FlowOutcome; error: unknown }> {
  let live: FlowOutcome | undefined;
  let error: unknown;
  await runFlow(plan, f, { onOutcome: (o) => (live = o) }).catch((e) => {
    error = e;
  });
  assert.ok(live, "the runner handed over its outcome");
  return { live, error };
}

test("run — a step that throws carries the outcome, its own adoption and its teardown", async () => {
  // The template's lifecycle: the step's own error comes out RAW, and what cleanup needs is read from the
  // LIVE outcome — `cleanupDebt(live)` names the step that was in flight, with its teardown and its rules.
  const written: AdoptCall[] = [];
  const f = context(written);
  const crashing: FlowStep = {
    ...fakeStep("2"),
    adopts: [{ sobject: "DocGen", foreignKey: "Ref", parentKey: "quoteId" }],
    teardown: async () => {},
    run: async (ctx) => {
      ctx.produced["quoteId"] = "0Q0PARTIAL"; // the step made something…
      throw new Error("no Save button"); // …and then fell over
    },
  };
  const plan = planFlow([fakeStep("1", { provides: ["accountId"] }), crashing, fakeStep("3")]);

  const { live, error } = await runAndCatch(plan, f);
  assert.ok(error instanceof Error && !("outcome" in error), "a plain Error is rethrown raw, carrying nothing");
  assert.equal((error as Error).message, "no Save button", "the message is the step's own");
  assert.deepEqual(live.ran, ["1"], "the crashed step did not finish");
  assert.equal(live.inFlight?.id, "2", "the runner knows which step the run ended inside");
  const debt = cleanupDebt(live);
  assert.deepEqual(debt.teardowns.map((s) => s.id), ["2"], "owed through `inFlight`, so it is not lost");
  assert.deepEqual(debt.adoptions, [{ sobject: "DocGen", foreignKey: "Ref", parentKey: "quoteId" }]);
  assert.deepEqual(resolveAdoptions(debt.adoptions, f.produced), [{ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0PARTIAL" }]);
  assert.equal(live.timings.at(-1)?.step, "2", "the report still shows how long the broken step took");
  assert.deepEqual(written, [{ sobject: "DocGen", foreignKey: "Ref", parentId: "0Q0PARTIAL" }], "and the rule was written to the ledger");
});

test("run — a step that throws leaves ONE FAIL row of its own, so no reader can fold it into a pass", async () => {
  // The defect: a step that threw had a timing and no checks, and every reader folds a step's status from its
  // checks — the card said ✓ PASSED, checks.json had no row, the header said 100 % under TEST FAILED.
  const crashing: FlowStep = {
    ...fakeStep("5"),
    run: async () => {
      throw new Error("the catalog browser did not open");
    },
  };
  const { live, error } = await runAndCatch(planFlow([fakeStep("1"), crashing, fakeStep("7")]), context());
  assert.equal((error as Error).message, "the catalog browser did not open", "the error itself is rethrown untouched");
  const rows = live.checks.filter((c) => c.step === "5");
  assert.equal(rows.length, 1, "exactly one row — the throw, not a guess at what verify would have said");
  assert.equal(rows[0]!.status, "FAIL");
  assert.equal(rows[0]!.actual, "the catalog browser did not open", "the step's own message is the evidence");
  assert.equal(live.failed, 1);
  assert.deepEqual(live.checks.map((c) => c.step), ["1", "5"], "step 1's own checks are kept beside it");
});

test("run — a ledger that refuses the adoption line does not mask the step; the rule stays in memory", async () => {
  const step: FlowStep = {
    ...fakeStep("1", { provides: ["quoteId"] }),
    adopts: [{ sobject: "DocGen", foreignKey: "Ref", parentKey: "quoteId" }],
  };
  const f = context([], { ledgerRefuses: true });
  const logged: string[] = [];
  f.log = (l: string) => void logged.push(l);
  const out = await runFlow(planFlow([step]), f);
  assert.deepEqual(out.ran, ["1"]);
  assert.deepEqual(out.adoptions, [{ sobject: "DocGen", foreignKey: "Ref", parentKey: "quoteId" }], "the rule is still in memory");
  assert.deepEqual(resolveAdoptions(out.adoptions, f.produced).map((a) => a.parentId), ["quoteId-from-1"], "and resolves for the run's own cleanup");
  assert.match(logged.join("\n"), /adoption rules of step 1 were not written to the ledger: disk full/, "the refusal is said, not swallowed");
});

// ══════════════════════════════════════════════════════════
// ── onStep — a live view must number a run the way the REPORT does ──
// ══════════════════════════════════════════════════════════

test("onStep — index is a running counter over steps that RAN, with no hole for a bow-out", async () => {
  // The defect this closes, and it was introduced by the field meant to prevent it: `index` was
  // `willRun.indexOf(id) + 1`. `willRun` is the SELECTION, so a step whose `applicable` finds nothing to
  // do is IN it, emits nothing, and leaves a gap — the browser counted `1 · 2 · 4` while the report of
  // the same run said `1 · 2 · 3`.
  const events: Array<{ step: string; phase: string; index: number }> = [];
  const plan = planFlow([
    fakeStep("1"),
    fakeStep("2"),
    fakeStep("7", { applicable: false }),
    fakeStep("11"),
  ]);
  await runFlow(plan, context(), {
    onStep: (e) => events.push({ step: e.step, phase: e.phase, index: e.index }),
  });

  assert.deepEqual(
    events.filter((e) => e.phase === "start").map((e) => [e.step, e.index]),
    [
      ["1", 1],
      ["2", 2],
      ["11", 3],
    ],
    "the step that bowed out neither emits nor consumes a number",
  );
  // Both boundaries, and the finished one carries the same index as its start — a live view replaces a
  // row rather than appending a second one for the same step.
  assert.deepEqual(
    events.map((e) => e.phase),
    ["start", "passed", "start", "passed", "start", "passed"],
  );
});

test("run — a step that throws an object with no prototype: the SAME object comes out, one FAIL row names the kind and holds none of its content", async () => {
  const thrown = Object.create(null) as Record<string, unknown>;
  thrown["secretContent"] = "PAYLOAD-NOT-FOR-THE-REPORT";
  const crashing: FlowStep = {
    ...fakeStep("5"),
    run: async () => {
      throw thrown;
    },
  };
  const { live, error } = await runAndCatch(planFlow([fakeStep("1"), crashing]), context());
  assert.equal(error, thrown, "the caller gets the step's own value back, not a TypeError from building the text");
  const rows = live.checks.filter((c) => c.step === "5");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "FAIL");
  assert.match(String(rows[0]!.actual), /threw an object, not an Error/);
  assert.doesNotMatch(String(rows[0]!.actual), /PAYLOAD-NOT-FOR-THE-REPORT/);
});

test("run — a step that throws an Error carrying a session id: the FAIL row's text is redacted", async () => {
  const sid = "00D000000000062AAA!AQ4AQDabcdefghijklmnop";
  const crashing: FlowStep = {
    ...fakeStep("5"),
    run: async () => {
      throw new Error(`redirected to https://x.example/secur/frontdoor.jsp?sid=${sid}`);
    },
  };
  const { live } = await runAndCatch(planFlow([crashing]), context());
  const actual = String(live.checks.find((c) => c.step === "5")!.actual);
  assert.ok(actual.includes("frontdoor.jsp"), "the rest of the message is kept for the reader");
  assert.ok(!actual.includes("AQ4AQDabcdefghij"), "the session id never reaches the row");
});

test("run — an onStep listener that throws on the FAILED event cannot replace the step's own error, and the FAIL row is still booked", async () => {
  const crashing: FlowStep = {
    ...fakeStep("5"),
    run: async () => {
      throw new Error("the step's own error");
    },
  };
  let live: FlowOutcome | undefined;
  await assert.rejects(
    () =>
      runFlow(planFlow([crashing]), context(), {
        onOutcome: (o) => (live = o),
        onStep: (e) => {
          if (e.phase === "failed") throw new Error("the progress line broke");
        },
      }),
    (e: Error) => e.message === "the step's own error",
  );
  assert.equal(live!.checks.filter((c) => c.step === "5" && c.status === "FAIL").length, 1);
});

test("onStep — a FAILED step is announced before the throw, so a live view does not read as a hang", async () => {
  const events: string[] = [];
  const plan = planFlow([fakeStep("1"), fakeStep("2", { failing: true })]);
  await assert.rejects(() =>
    runFlow(plan, context(), { onStep: (e) => events.push(`${e.step}:${e.phase}`) }),
  );
  assert.deepEqual(
    events,
    ["1:start", "1:passed", "2:start", "2:failed"],
    "a progress list frozen at the previous step's tick reads as a hang, not as a failure",
  );
});

test("onStep — `planned` is the selection's size, an upper bound and never a denominator", async () => {
  // Kept as real information; not rendered as "step 2 of 4", because the true total is unknowable until
  // every `applicable` has been evaluated — as this very run shows.
  const events: Array<{ index: number; planned: number }> = [];
  const plan = planFlow([fakeStep("1"), fakeStep("2", { applicable: false })]);
  await runFlow(plan, context(), {
    onStep: (e) => events.push({ index: e.index, planned: e.planned }),
  });
  assert.equal(events[0]!.planned, 2, "the selection planned two");
  assert.equal(events.at(-1)!.index, 1, "and exactly one ran — so 'of 2' would have been a false claim");
});

test("onStep — absent is absent: a run with no listener behaves identically", async () => {
  // The seam must be optional in fact and not merely in the type: every CLI path passes nothing.
  const ran: string[] = [];
  const plan = planFlow([fakeStep("1", { ran }), fakeStep("2", { ran })]);
  const out = await runFlow(plan, context());
  assert.deepEqual(ran, ["1", "2"]);
  assert.equal(out.failed, 0);
});

// ══════════════════════════════════════════════════════════
// ── A lost session is not a step failure ──────────────────
// ══════════════════════════════════════════════════════════
//
// The org can end a browser session mid-run. Left to the step, that surfaces as whatever the step was
// about to do — `no "Save" button` — and paints a product FAIL over an infrastructure event, which is
// how a regression report comes to be discounted. The driver throws `SessionRefusedError` by type and
// the runner has to route it under its own name, carrying the outcome so cleanup still runs.

test("run — a session refusal inside a step becomes FlowInterrupted, never FlowStepFailed", async () => {
  const ran: string[] = [];
  const dying: FlowStep = {
    ...fakeStep("2", { ran }),
    run: async () => {
      ran.push("2");
      throw new SessionRefusedError("https://example-org.my.salesforce.com/?ec=302");
    },
  };
  const plan = planFlow([fakeStep("1", { provides: ["accountId"], ran }), dying, fakeStep("3", { ran })]);

  await assert.rejects(
    () => runFlow(plan, context()),
    (e: Error) => {
      assert.equal(e.name, "FlowInterrupted", "not FlowStepFailed — nothing about the product failed");
      const stopped = e as FlowInterrupted;
      assert.equal(stopped.step.id, "2");
      assert.equal(stopped.refusal.kind, "session-refused");
      // The outcome travels, for the same reason it does on a failure: cleanup needs the adoption rules
      // of the steps that ran, and an interrupted run is as likely as a failed one to have stranded a record.
      assert.deepEqual(stopped.outcome.ran, ["1"], "step 2 never completed, so it is not in `ran`");
      assert.match(e.message, /interrupted at step 2/);
      // The other side of the crash row: the org ended the session, nothing about the product was measured,
      // so no FAIL is booked against it — the report stays neutral.
      assert.equal(stopped.outcome.checks.some((c) => c.status === "FAIL"), false, "an interruption books no FAIL");
      return true;
    },
  );
  assert.deepEqual(ran, ["1", "2"], "the step after the interruption never runs");
});

test("run — a step's ORDINARY throw is still an ordinary throw, not an interruption", async () => {
  // The negative half. Without it, `isSessionRefused` could start returning true for everything and
  // every failed run would quietly report as infrastructure — the most flattering way for this to break.
  const broken: FlowStep = {
    ...fakeStep("1"),
    run: async () => {
      throw new Error("the org rejected the record: REQUIRED_FIELD_MISSING");
    },
  };
  await assert.rejects(
    () => runFlow(planFlow([broken]), context()),
    (e: Error) => {
      assert.notEqual(e.name, "FlowInterrupted");
      assert.match(e.message, /REQUIRED_FIELD_MISSING/);
      return true;
    },
  );
});

test("run — a step whose CHECK fails is still FlowStepFailed, with the session untouched", async () => {
  // The other neighbour: an interruption and a failed check both end the run, and only one of them is
  // about the product. Pinned so the new branch cannot swallow the old one.
  await assert.rejects(
    () => runFlow(planFlow([fakeStep("1", { failing: true })]), context()),
    (e: Error) => {
      assert.equal(e.name, "FlowStepFailed");
      return true;
    },
  );
});

// ══ onStepFailure — a failing step is offered first, and only its CHECK can be made again ══
//
// Every case below is red on the runner as it was before the hook existed: with no question asked, a
// step that fails once has failed.

import { FlowStopped, type StepFailure } from "./flow";

/** A step whose `verify` returns what the script says, call by call; the last answer repeats. */
function scripted(
  id: string,
  script: Array<"pass" | "fail" | "throw">,
  seen: { run: number; verify: number },
  extra: Partial<FlowStep> = {},
): FlowStep {
  return {
    id,
    name: `step ${id}`,
    tag: "standard",
    run: async () => {
      seen.run += 1;
    },
    verify: async () => {
      const answer = script[Math.min(seen.verify, script.length - 1)];
      seen.verify += 1;
      if (answer === "throw") throw new Error("the page could not be read");
      return [answer === "fail" ? fail(id, "the thing") : pass(id, "the thing")];
    },
    ...extra,
  };
}

test("hook — absent, a failing check fails exactly as before", async () => {
  const seen = { run: 0, verify: 0 };
  await assert.rejects(
    () => runFlow(planFlow([scripted("1", ["fail", "pass"], seen)]), context()),
    (e: Error) => e.name === "FlowStepFailed",
  );
  assert.deepEqual(seen, { run: 1, verify: 1 }, "nobody was asked, so nothing was made again");
});

test("hook — `retry` to a failed check makes the CHECK again and never the run", async () => {
  const seen = { run: 0, verify: 0 };
  const asked: StepFailure[] = [];
  const written: AdoptCall[] = [];
  let torn = 0;
  const f = context(written);
  f.produced["accountId"] = "001A";
  const step = scripted("1", ["fail", "fail", "pass"], seen, {
    key: "probe.check",
    adopts: [{ sobject: "DocGen", foreignKey: "Ref", parentKey: "accountId" }],
    teardown: async () => {
      torn += 1;
    },
  });
  const outcome = await runFlow(planFlow([step]), f, {
    onStepFailure: async (failure) => {
      asked.push(failure);
      return "retry";
    },
  });

  assert.deepEqual(seen, { run: 1, verify: 3 }, "the run happened once however many times the check was made");
  assert.deepEqual(asked.map((a) => [a.phase, a.retryable, a.attempt]), [["verify", true, 1], ["verify", true, 2]]);
  assert.equal(asked[0]!.step.key, "probe.check");
  assert.equal(asked[0]!.failedChecks?.[0]?.status, "FAIL", "the FAIL rows are handed over, not yet booked");
  assert.equal(outcome.failed, 0);
  assert.deepEqual(outcome.ran, ["1"], "booked once");
  assert.equal(outcome.adoptions.length, 1, "the step's adoption rules are collected once");
  assert.equal(written.length, 1, "and written to the ledger once");
  assert.equal(outcome.teardowns.length, 1, "and its teardown is owed once");
  assert.equal(torn, 0);
  const info = outcome.checks.filter((c) => c.status === "INFO");
  assert.equal(info.length, 1, "a pass that was helped says so");
  assert.equal(info[0]!.actual, "attempt 1 (verify): check again; attempt 2 (verify): check again");
  assert.equal(outcome.checks.filter((c) => c.status === "FAIL").length, 0, "a FAIL that was retried is not booked");
});

test("hook — a check that THROWS is offered too, and `retry` makes it again", async () => {
  const seen = { run: 0, verify: 0 };
  const asked: StepFailure[] = [];
  const outcome = await runFlow(planFlow([scripted("1", ["throw", "pass"], seen)]), context(), {
    onStepFailure: async (failure) => {
      asked.push(failure);
      return "retry";
    },
  });
  assert.deepEqual(seen, { run: 1, verify: 2 });
  assert.equal(asked[0]!.phase, "verify");
  assert.match(asked[0]!.error ?? "", /could not be read/);
  assert.equal(outcome.failed, 0);
});

test("hook — a failure of the RUN is offered as not retryable, and `retry` to it is a fail", async () => {
  let ran = 0;
  const asked: StepFailure[] = [];
  const logged: string[] = [];
  const f = context();
  f.log = (m: string) => logged.push(m);
  const step: FlowStep = {
    id: "1",
    name: "step 1",
    tag: "standard",
    run: async () => {
      ran += 1;
      throw new Error("the form did not save");
    },
    verify: async () => [pass("1", "x")],
  };
  let live: FlowOutcome | undefined;
  await assert.rejects(
    () =>
      runFlow(planFlow([step]), f, {
        onOutcome: (o) => {
          live = o;
        },
        onStepFailure: async (failure) => {
          asked.push(failure);
          return "retry";
        },
      }),
    (e: Error) => e.message === "the form did not save",
  );
  assert.equal(ran, 1, "a run is never repeated, whatever is answered");
  assert.deepEqual(asked.map((a) => [a.phase, a.retryable]), [["run", false]]);
  assert.ok(logged.some((l) => /a run is never repeated/.test(l)), "and the ignored answer is said out loud");
  assert.equal(live!.failed, 1, "the FAIL row is booked as it always was");
  assert.equal(cleanupDebt(live).teardowns.length, 0);
  assert.equal(live!.inFlight?.id, "1", "the step in flight is still owed to cleanup");
});

test("hook — `fail` leaves the step's own failure exactly as it is", async () => {
  const seen = { run: 0, verify: 0 };
  await assert.rejects(
    () => runFlow(planFlow([scripted("1", ["fail"], seen)]), context(), { onStepFailure: async () => "fail" }),
    (e: Error) => {
      assert.equal(e.name, "FlowStepFailed");
      assert.equal((e as FlowStepFailed).outcome.failed, 1);
      return true;
    },
  );
  assert.equal(seen.verify, 1);
});

test("hook — `{ stop }` ends the run STOPPED, after the step's failure is booked", async () => {
  const seen = { run: 0, verify: 0 };
  const step = scripted("1", ["fail"], seen, { teardown: async () => {} });
  await assert.rejects(
    () => runFlow(planFlow([step, fakeStep("2")]), context(), { onStepFailure: async () => ({ stop: "budget too low" }) }),
    (e: Error) => {
      assert.ok(e instanceof FlowStopped, "the same road as a stop between steps");
      const stopped = e as FlowStopped;
      assert.match(stopped.message, /budget too low/);
      assert.equal(stopped.outcome.failed, 1, "what stopped it is in the outcome, not lost");
      assert.equal(stopped.outcome.checks.filter((c) => c.status === "FAIL").length, 1);
      assert.deepEqual(cleanupDebt(stopped.outcome).teardowns.map((s) => s.id), ["1"], "cleanup debt travels with it");
      assert.deepEqual(stopped.outcome.ran, ["1"], "and the next step did not run");
      return true;
    },
  );
});

test("hook — `{ stop }` to a failed RUN keeps the step in flight for cleanup", async () => {
  const step: FlowStep = {
    id: "1",
    name: "step 1",
    tag: "standard",
    teardown: async () => {},
    run: async () => {
      throw new Error("the form did not save");
    },
    verify: async () => [],
  };
  await assert.rejects(
    () => runFlow(planFlow([step]), context(), { onStepFailure: async () => ({ stop: "asked to stop" }) }),
    (e: Error) => {
      assert.ok(e instanceof FlowStopped);
      const outcome = (e as FlowStopped).outcome;
      assert.equal(outcome.inFlight?.id, "1");
      assert.deepEqual(cleanupDebt(outcome).teardowns.map((s) => s.id), ["1"]);
      assert.match(outcome.checks[0]!.actual ?? "", /did not save/, "the original diagnosis is kept");
      return true;
    },
  );
});

test("hook — a lost session while answering is an INTERRUPTED run, not a failed step", async () => {
  const seen = { run: 0, verify: 0 };
  await assert.rejects(
    () =>
      runFlow(planFlow([scripted("1", ["fail"], seen)]), context(), {
        onStepFailure: async () => {
          throw new SessionRefusedError("/somewhere");
        },
      }),
    (e: Error) => {
      assert.ok(e instanceof FlowInterrupted);
      assert.equal((e as FlowInterrupted).outcome.failed, 1, "the failure that was being answered is still booked");
      return true;
    },
  );
});

test("hook — any other throw from whoever answers leaves the step's own failure standing", async () => {
  const seen = { run: 0, verify: 0 };
  const logged: string[] = [];
  const f = context();
  f.log = (m: string) => logged.push(m);
  await assert.rejects(
    () =>
      runFlow(planFlow([scripted("1", ["throw"], seen)]), f, {
        onStepFailure: async () => {
          throw new Error("the helper crashed");
        },
      }),
    (e: Error) => e.message === "the page could not be read",
  );
  assert.ok(logged.some((l) => /was not answered: the helper crashed/.test(l)));
});

test("hook — a session refused by the STEP is never offered", async () => {
  let asked = 0;
  const step: FlowStep = {
    id: "1",
    name: "step 1",
    tag: "standard",
    run: async () => {},
    verify: async () => {
      throw new SessionRefusedError("/somewhere");
    },
  };
  await assert.rejects(
    () =>
      runFlow(planFlow([step]), context(), {
        onStepFailure: async () => {
          asked += 1;
          return "retry";
        },
      }),
    (e: Error) => e.name === "FlowInterrupted",
  );
  assert.equal(asked, 0, "the org ending the session is not a step failing");
});

test("hook — evidence filed while answering lands in this step's own frames, after the step's, in order", async () => {
  const seen = { run: 0, verify: 0 };
  const step = scripted("1", ["fail", "pass"], seen, {
    run: async (f) => {
      f.recordAction?.("the step's own frame", "/r/step.png");
    },
  });
  const outcome = await runFlow(planFlow([step, fakeStep("2")]), context(), {
    onStepFailure: async (failure) => {
      failure.evidence("when the step failed", "/r/pause-1-a.png");
      failure.evidence("when the check was made again", "/r/pause-1-b.png");
      return "retry";
    },
  });
  const row = outcome.timings.find((t) => t.step === "1");
  assert.deepEqual(
    row?.screenshots?.map((s) => s.file),
    ["/r/step.png", "/r/pause-1-a.png", "/r/pause-1-b.png"],
  );
  assert.equal(outcome.timings.find((t) => t.step === "2")?.screenshots, undefined, "and in no other step's");
});

/** The INFO row saying what was answered, from an outcome — or undefined when the step was never asked. */
const answeredRow = (o: FlowOutcome | undefined): string | undefined =>
  o?.checks.find((c) => c.status === "INFO" && /what was answered/.test(c.what))?.actual;

test("hook — every way an answer ends is written into the step's report, with the reason it was given", async () => {
  const run = async (script: Array<"pass" | "fail" | "throw">, answers: unknown[]) => {
    const seen = { run: 0, verify: 0 };
    let live: FlowOutcome | undefined;
    let i = 0;
    const error = await runFlow(planFlow([scripted("1", script, seen)]), context(), {
      onOutcome: (o) => {
        live = o;
      },
      onStepFailure: async () => {
        const next = answers[Math.min(i++, answers.length - 1)]!;
        return (typeof next === "function" ? await (next as () => Promise<never>)() : next) as never;
      },
    }).then(
      () => null,
      (e: Error) => e,
    );
    return { live, error, row: answeredRow(live) };
  };

  const failed = await run(["fail"], [{ fail: "the total is really wrong" }]);
  assert.equal(failed.error?.name, "FlowStepFailed");
  assert.equal(failed.row, "attempt 1 (verify): fail — the total is really wrong", "the reason travels into the report");

  const plain = await run(["fail"], ["fail"]);
  assert.equal(plain.row, "attempt 1 (verify): fail");

  const stopped = await run(["fail"], [{ stop: "interrupted with Ctrl-C" }]);
  assert.equal(stopped.error?.name, "FlowStopped");
  assert.equal(stopped.row, "attempt 1 (verify): the run was stopped — interrupted with Ctrl-C");

  const lost = await run(["fail"], [async () => { throw new SessionRefusedError("/landing"); }]);
  assert.equal(lost.error?.name, "FlowInterrupted");
  assert.equal(lost.row, "attempt 1 (verify): the org ended the session before an answer came");

  const crashed = await run(["fail"], [async () => { throw new Error("the helper crashed"); }]);
  assert.equal(crashed.row, "attempt 1 (verify): not answered — the helper crashed");

  // A retry, and THEN the check throws: the row is on the throw path too, with both answers.
  const thenThrew = await run(["fail", "throw"], ["retry", { fail: "nobody answered in 900 s" }]);
  assert.equal(thenThrew.error?.message, "the page could not be read", "the step's own error still surfaces");
  assert.equal(thenThrew.row, "attempt 1 (verify): check again; attempt 2 (verify): fail — nobody answered in 900 s");
  assert.equal(thenThrew.live?.checks.filter((c) => c.status === "FAIL").length, 1);

  const never = await run(["pass"], ["retry"]);
  assert.equal(never.row, undefined, "a step that was never asked carries no such row");
});

test("hook — a reason that carries a session id is redacted in the report row", async () => {
  const seen = { run: 0, verify: 0 };
  let live: FlowOutcome | undefined;
  const sessionId = `00D${"a1B2c3D4e5F6g7H"}!${"AQ0AQ.FakeSessionValueForTests_0123456789"}`;
  await runFlow(planFlow([scripted("1", ["fail"], seen)]), context(), {
    onOutcome: (o) => {
      live = o;
    },
    onStepFailure: async () => ({ fail: `saw ${sessionId} on the page` }),
  }).catch(() => {});
  assert.equal(JSON.stringify(live?.checks).includes(sessionId), false);
});

test("hook — a reason that travels an authentication path loses the PATH, not only its token, everywhere it lands", async () => {
  const secret = `00D${"a1B2c3D4e5F6g7H"}!${"AQ0AQ.FakeSessionValueForTests_0123456789"}`;
  const path = `/secur/${"front"}door.jsp?${"sid"}=${secret}&retURL=%2Fhome`;
  const forms = { plain: path, encoded: encodeURIComponent(path), "encoded twice": encodeURIComponent(encodeURIComponent(path)) };
  for (const [name, p] of Object.entries(forms)) {
    for (const answer of [
      async () => ({ fail: `gave up at ${p}` }),
      async () => ({ stop: `budget read failed at ${p}` }),
      async () => {
        throw new Error(`the helper crashed at ${p}`);
      },
    ]) {
      const seen = { run: 0, verify: 0 };
      const logged: string[] = [];
      const f = context();
      f.log = (m: string) => logged.push(m);
      let live: FlowOutcome | undefined;
      const error = await runFlow(planFlow([scripted("1", ["fail"], seen)]), f, {
        onOutcome: (o) => {
          live = o;
        },
        onStepFailure: answer as never,
      }).then(
        () => null,
        (e: Error) => e,
      );
      const everywhere = JSON.stringify(live?.checks) + logged.join("\n") + (error?.message ?? "");
      for (const forbidden of [secret, "front", "secur", "retURL"]) {
        assert.equal(everywhere.includes(forbidden), false, `${name}: "${forbidden}" reached the report, the log or the stop reason`);
      }
      assert.match(answeredRow(live) ?? "", /\[path removed\]/, `${name}: and the row shows something was there`);
    }
  }
});

test("hook — FAIL, retry, then the org ends the session during the check: INTERRUPTED, and the answer and its frames are kept", async () => {
  let ran = 0;
  let verified = 0;
  const step: FlowStep = {
    id: "1",
    name: "step 1",
    tag: "standard",
    teardown: async () => {},
    run: async (f) => {
      ran += 1;
      f.recordAction?.("the step's own frame", "/r/own.png");
    },
    verify: async () => {
      if (++verified === 1) return [fail("1", "the thing")];
      throw new SessionRefusedError("/landing");
    },
  };
  await assert.rejects(
    () =>
      runFlow(planFlow([step]), context(), {
        onStepFailure: async (failure) => {
          failure.evidence("the page when the step failed", "/r/pause-a.png");
          failure.evidence("the page when the check was made again", "/r/pause-b.png");
          return "retry";
        },
      }),
    (e: Error) => {
      assert.ok(e instanceof FlowInterrupted, "the org ending the session is not a product failure");
      const o = (e as FlowInterrupted).outcome;
      assert.equal(o.failed, 0, "no FAIL was booked: the FAIL that was retried was never the step's last word");
      assert.equal(o.checks.filter((c) => c.status === "FAIL").length, 0);
      assert.equal(answeredRow(o), "attempt 1 (verify): check again", "what was answered before the session was lost is kept");
      assert.deepEqual(
        o.timings.find((t) => t.step === "1")?.screenshots?.map((s) => s.file),
        ["/r/own.png", "/r/pause-a.png", "/r/pause-b.png"],
      );
      assert.deepEqual(cleanupDebt(o).teardowns.map((s) => s.id), ["1"], "and cleanup debt travels with it");
      assert.equal(o.timings.find((t) => t.step === "1")?.unfinished, true, "its row is marked as a step that did not finish");
      return true;
    },
  );
  assert.equal(ran, 1);
});
