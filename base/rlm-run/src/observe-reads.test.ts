import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionRefusedError } from "@rlm/contracts";
import type { ChainCheck, FlowContext, FlowStep, StepParam, UndeclaredRead } from "@rlm/runtime";
import { FlowInterrupted, FlowStepFailed, planFlow, runFlow, runTeardowns, type FlowOutcome } from "./flow";
import { writeFlowReport } from "./flow-report";

// A step's scenario reads are OBSERVED: recorded when undeclared, never refused. Everything here goes
// through the runner's own paths — `runFlow` for applicable / run / verify, `runTeardowns` for the cleanup —
// with stub steps and no org, because the claim under test is about the runner, not about any one step.

const param = (name: string): StepParam => ({ name, type: "text", required: false, meaning: "a test field" });
const pass = (step: string): ChainCheck => ({ step, what: "the thing", status: "PASS" });

/** What a step did with the scenario, so a test can compare values and not only records. */
interface Seen {
  values: unknown[];
  sentToOrg: unknown[];
}

interface StubOptions {
  key?: string;
  declares?: string[];
  /** Field names read in each method. */
  inApplicable?: string[];
  inRun?: string[];
  inVerify?: string[];
  inTeardown?: string[];
  failing?: boolean;
  provides?: string[];
  seen?: Seen;
  order?: string[];
}

/** A stand-in for an org write: it only remembers what it was handed. */
const orgWrite = (seen: Seen | undefined, value: unknown): void => {
  seen?.sentToOrg.push(value);
};

function stub(id: string, o: StubOptions = {}): FlowStep {
  const read = (f: FlowContext, names: string[] | undefined): void => {
    for (const n of names ?? []) {
      const v = f.scenario[n];
      o.seen?.values.push(v);
      orgWrite(o.seen, v);
    }
  };
  return {
    id,
    name: `step ${id}`,
    tag: "standard",
    key: o.key ?? `stub${id}.do`,
    what: "a stub",
    params: (o.declares ?? []).map(param),
    effects: [],
    ...(o.provides ? { provides: o.provides } : {}),
    ...(o.inApplicable
      ? {
          applicable: (f: FlowContext) => {
            read(f, o.inApplicable);
            return true;
          },
        }
      : {}),
    run: async (f) => {
      o.order?.push(`run ${id}`);
      read(f, o.inRun);
    },
    verify: async (f) => {
      read(f, o.inVerify);
      return [o.failing ? { ...pass(id), status: "FAIL" as const, expected: "x", actual: "y" } : pass(id)];
    },
    ...(o.inTeardown
      ? {
          teardown: async (f: FlowContext) => {
            o.order?.push(`teardown ${id}`);
            read(f, o.inTeardown);
          },
        }
      : {}),
  };
}

const sites = [{ name: "one" }];
const context = (scenario: Record<string, unknown> = { alpha: "A", beta: "B", sites }): FlowContext =>
  ({
    session: {} as never,
    ctx: {} as never,
    naming: {} as never,
    runShort: "aa11bb",
    now: new Date(2026, 6, 29),
    method: "API",
    scenario,
    produced: {},
  }) as FlowContext;

const names = (o: FlowOutcome): string[] => o.undeclaredReads.map((r) => `${r.key}:${r.name}:${r.during}`);

// ══ a. attribution, and the value is the real one ══

test("observe — a read of ANOTHER step's param is recorded against the step that made it, and both return the real value", async () => {
  const one: Seen = { values: [], sentToOrg: [] };
  const two: Seen = { values: [], sentToOrg: [] };
  const steps = [
    stub("1", { declares: ["alpha"], inRun: ["alpha", "beta"], seen: one }),
    stub("2", { declares: ["beta"], inRun: ["beta", "alpha"], seen: two }),
  ];
  const outcome = await runFlow(planFlow(steps), context());

  assert.deepEqual(names(outcome), ["stub1.do:beta:run", "stub2.do:alpha:run"]);
  assert.deepEqual(one.values, ["A", "B"], "the undeclared read still returned the scenario's value");
  assert.deepEqual(two.values, ["B", "A"]);
  assert.equal(outcome.undeclaredReads[0]!.door, "API", "the door is the run's");
});

test("observe — a declared read records nothing, and an absent optional field is still a read", async () => {
  const outcome = await runFlow(
    planFlow([stub("1", { declares: ["alpha"], inRun: ["alpha", "neverSet"] })]),
    context(),
  );
  assert.deepEqual(names(outcome), ["stub1.do:neverSet:run"]);
});

test("observe — one read is recorded once, however many times it is made", async () => {
  const outcome = await runFlow(
    planFlow([stub("1", { inRun: ["alpha", "alpha"], inVerify: ["alpha"] })]),
    context(),
  );
  assert.deepEqual(names(outcome), ["stub1.do:alpha:run"], "the first method that read it is the one named");
});

// ══ b. every method of a step, including a teardown after a later failure ══

test("observe — reads in applicable, verify and teardown are recorded against their step", async () => {
  const steps = [stub("1", { inApplicable: ["alpha"], inVerify: ["beta"], inTeardown: ["sites"] })];
  const f = context();
  const outcome = await runFlow(planFlow(steps), f);
  await runTeardowns(outcome.teardowns, { ...f, session: {} as never }, { reads: outcome.undeclaredReads });

  assert.deepEqual(names(outcome), ["stub1.do:alpha:applicable", "stub1.do:beta:verify", "stub1.do:sites:teardown"]);
});

test("observe — a teardown that runs in reverse after a LATER step failed is still recorded, against its own step", async () => {
  const order: string[] = [];
  const steps = [
    stub("1", { inTeardown: ["alpha"], order }),
    stub("2", { inTeardown: ["beta"], order }),
    stub("3", { failing: true, order }),
  ];
  const f = context();
  let failure: FlowStepFailed | undefined;
  await runFlow(planFlow(steps), f).catch((e) => {
    failure = e as FlowStepFailed;
  });
  assert.ok(failure instanceof FlowStepFailed, "the third step's check failed the run");
  const outcome = failure.outcome;
  await runTeardowns(outcome.teardowns, { ...f, session: {} as never }, { reads: outcome.undeclaredReads });

  assert.deepEqual(order.filter((l) => l.startsWith("teardown")), ["teardown 2", "teardown 1"]);
  assert.deepEqual(names(outcome), ["stub2.do:beta:teardown", "stub1.do:alpha:teardown"]);
});

test("observe — a teardown that throws does not stop the others, and both reads are kept", async () => {
  const boom: FlowStep = {
    ...stub("2", {}),
    teardown: async (f) => {
      void f.scenario["beta"];
      throw new Error("stuck");
    },
  };
  const steps = [stub("1", { inTeardown: ["alpha"] }), boom];
  const f = context();
  const outcome = await runFlow(planFlow(steps), f);
  const logged: string[] = [];
  await runTeardowns(outcome.teardowns, f, { reads: outcome.undeclaredReads, log: (l) => logged.push(l) });

  assert.match(logged.join("\n"), /teardown for step 2 failed: stuck/);
  assert.deepEqual(names(outcome), ["stub2.do:beta:teardown", "stub1.do:alpha:teardown"]);
});

// ══ c. a step that calls another implementation with its own context ══

test("observe — a step calling another implementation is charged with the part's reads, unless it composes the part's params", async () => {
  const part = stub("9", { key: "part.do", declares: ["alpha"], inRun: ["alpha"] });
  const calling = (declares: StepParam[]): FlowStep => ({
    ...stub("1", { key: "whole.do" }),
    params: declares,
    run: async (f) => {
      await part.run(f);
    },
  });

  const bare = await runFlow(planFlow([calling([])]), context());
  assert.deepEqual(names(bare), ["whole.do:alpha:run"], "recorded against the CALLING step, not the part");

  const composed = await runFlow(planFlow([calling([...(part.params ?? [])])]), context());
  assert.deepEqual(names(composed), [], "composing the part's declaration is how the whole declares it");
});

// ══ d. every form of read reaches the view ══

test("observe — index, typed accessor, alias and destructuring are each recorded", async () => {
  interface Typed {
    alpha?: string;
    beta?: string;
    sites?: unknown[];
    gamma?: string;
  }
  const typed = (f: FlowContext): Typed => f.scenario as Typed;
  const form = (id: string, run: (f: FlowContext) => void): FlowStep => ({
    ...stub(id),
    run: async (f) => run(f),
  });
  const steps = [
    form("1", (f) => void f.scenario["alpha"]), // form A
    form("2", (f) => void typed(f).beta), // form B
    form("3", (f) => {
      const s = typed(f); // form C
      void s.sites;
    }),
    form("4", (f) => {
      const { gamma } = typed(f);
      void gamma;
    }),
  ];
  const outcome = await runFlow(planFlow(steps), context());
  assert.deepEqual(names(outcome), ["stub1.do:alpha:run", "stub2.do:beta:run", "stub3.do:sites:run", "stub4.do:gamma:run"]);
});

test("observe — what the LANGUAGE reads off an object is not a scenario field", async () => {
  const step: FlowStep = {
    ...stub("1"),
    run: async (f) => {
      JSON.stringify(f.scenario); // probes `toJSON`
      await Promise.resolve(f.scenario); // probes `then`
      void String(f.scenario); // reaches Object.prototype
    },
  };
  const outcome = await runFlow(planFlow([step]), context({}));
  assert.deepEqual(names(outcome), []);
});

test("observe — a scenario field that shares a name with a language probe is still a field", async () => {
  const step: FlowStep = {
    ...stub("1"),
    run: async (f) => {
      void f.scenario["constructor"];
      void f.scenario["toJSON"];
      void f.scenario["then"];
      void f.scenario["hasOwnProperty"]; // NOT a field of this scenario — the inherited method
    },
  };
  const scenario = { constructor: "a value", toJSON: "another", then: "a third" };
  const outcome = await runFlow(planFlow([step]), context(scenario));
  assert.deepEqual(names(outcome), ["stub1.do:constructor:run", "stub1.do:toJSON:run", "stub1.do:then:run"]);
});

// ══ the observations survive every way out of a run ══

for (const method of ["applicable", "run", "verify"] as const) {
  test(`observe — an ordinary throw from \`${method}\` loses nothing: the caller's list keeps every read made before it`, async () => {
    const boom = (f: FlowContext): never => {
      void f.scenario["readJustBefore"];
      throw new Error("an ordinary failure, carrying no outcome");
    };
    const thrower: FlowStep = {
      ...stub("2"),
      ...(method === "applicable" ? { applicable: (f: FlowContext) => boom(f) } : {}),
      ...(method === "run" ? { run: async (f: FlowContext) => boom(f) } : {}),
      ...(method === "verify" ? { verify: async (f: FlowContext) => boom(f) } : {}),
    };
    const reads: UndeclaredRead[] = [];
    let thrown: unknown;
    await runFlow(planFlow([stub("1", { inRun: ["earlier"] }), thrower]), context(), { reads }).catch((e) => {
      thrown = e;
    });

    assert.ok(thrown instanceof Error && !("outcome" in thrown), "the error is the step's own, untouched");
    assert.equal((thrown as Error).message, "an ordinary failure, carrying no outcome");
    assert.deepEqual(
      reads.map((r) => `${r.key}:${r.name}:${r.during}`),
      ["stub1.do:earlier:run", `stub2.do:readJustBefore:${method}`],
    );
  });
}

test("observe — the outcome's list IS the caller's list", async () => {
  const reads: UndeclaredRead[] = [];
  const outcome = await runFlow(planFlow([stub("1", { inRun: ["alpha"] })]), context(), { reads });
  assert.equal(outcome.undeclaredReads, reads);
  assert.equal(reads.length, 1);
});

test("observe — a step interrupted after an undeclared read: the read is in the report's files though the step has no row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-observe-"));
  try {
    const interrupted: FlowStep = {
      ...stub("2"),
      run: async (f) => {
        void f.scenario["readBeforeTheSessionWent"];
        throw new SessionRefusedError("https://example.invalid/login");
      },
    };
    let caught: FlowInterrupted | undefined;
    await runFlow(planFlow([stub("1"), interrupted]), context()).catch((e) => {
      caught = e as FlowInterrupted;
    });
    assert.ok(caught instanceof FlowInterrupted);

    let rendered: Array<{ status: string; field: string }> = [];
    const written = writeFlowReport(
      { runId: "run-1", reportDir: dir, outcome: caught.outcome, method: "API", org: "an-org", startedAt: 0, durationMs: 1, interrupted: true },
      (_result, _steps, _prices, _video, checks) => {
        rendered = checks as typeof rendered;
        return "<html></html>";
      },
    );

    const rows = JSON.parse(readFileSync(join(dir, "step-results.json"), "utf8")) as Array<{
      step: string;
      status: string;
      undeclaredReads?: string[];
    }>;
    assert.deepEqual(rows.map((r) => `${r.step}:${r.status}`), ["1:passed", "2:running"]);
    assert.deepEqual(rows[1]!.undeclaredReads, ["readBeforeTheSessionWent"], "the read is on the step's own row");

    const all = JSON.parse(readFileSync(join(dir, "undeclared-reads.json"), "utf8")) as UndeclaredRead[];
    assert.deepEqual(all, [{ key: "stub2.do", id: "2", door: "API", name: "readBeforeTheSessionWent", during: "run" }]);
    assert.equal(rendered.filter((r) => r.status === "INFO" && /readBeforeTheSessionWent/.test(r.field)).length, 1);
    assert.deepEqual([written.passed, written.failed, written.skipped], [1, 0, 0], "and it moves no count");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── An ordinary throw, through the path the orchestration takes: the live outcome, then the report ──
//
// `runQuoteFlow` cannot run without an org, so this drives the two things it does on that exit, in its
// order: it took the outcome through `onOutcome` before any step ran, and it hands that outcome to
// `writeFlowReport` with the error. What is asserted is what is on disk.
for (const method of ["applicable", "run", "verify"] as const) {
  test(`observe — an ordinary throw from \`${method}\`: the report is written and carries the reads, with the counts of the steps that finished`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rlm-observe-"));
    try {
      const boom = (f: FlowContext): never => {
        void f.scenario["readJustBefore"];
        throw new Error("an ordinary failure, carrying no outcome");
      };
      const thrower: FlowStep = {
        ...stub("2"),
        ...(method === "applicable" ? { applicable: (f: FlowContext) => boom(f) } : {}),
        ...(method === "run" ? { run: async (f: FlowContext) => boom(f) } : {}),
        ...(method === "verify" ? { verify: async (f: FlowContext) => boom(f) } : {}),
      };
      const steps = [stub("1", { inRun: ["earlier"] }), thrower];

      // A throw from `run` or `verify` books ONE FAIL row for the step into the live outcome (the step began
      // and measured nothing); a throw from `applicable` began nothing, so the step stays unfinished.
      const thrown = method !== "applicable";
      let live: FlowOutcome | undefined;
      let message = "";
      await runFlow(planFlow(steps), context(), { onOutcome: (o) => (live = o) }).catch((e) => {
        message = (e as Error).message;
      });
      assert.ok(live, "the outcome was handed over before the throw");
      assert.equal(message, "an ordinary failure, carrying no outcome");

      let rendered: Array<{ status: string; field: string }> = [];
      const written = writeFlowReport(
        { runId: "run-1", reportDir: dir, outcome: live, method: "API", org: "an-org", startedAt: 0, durationMs: 1, error: message },
        (_result, _steps, _prices, _video, checks) => {
          rendered = checks as typeof rendered;
          return "<html></html>";
        },
      );

      const all = JSON.parse(readFileSync(join(dir, "undeclared-reads.json"), "utf8")) as UndeclaredRead[];
      assert.deepEqual(all.map((r) => `${r.key}:${r.name}:${r.during}`), ["stub1.do:earlier:run", `stub2.do:readJustBefore:${method}`]);

      const rows = JSON.parse(readFileSync(join(dir, "step-results.json"), "utf8")) as Array<{
        step: string;
        status: string;
        undeclaredReads?: string[];
      }>;
      assert.deepEqual(rows.map((r) => `${r.step}:${r.status}`), ["1:passed", `2:${thrown ? "failed" : "running"}`]);
      assert.deepEqual(rows[0]!.undeclaredReads, ["earlier"]);
      assert.deepEqual(rows[1]!.undeclaredReads, ["readJustBefore"]);

      const info = rendered.filter((r) => r.status === "INFO").map((r) => r.field);
      assert.equal(info.length, 2);
      assert.match(info[1]!, new RegExp(`stub2\\.do \\(API\\) read scenario field "readJustBefore" in ${method}`));

      assert.deepEqual([written.passed, written.failed, written.skipped],
        [1, thrown ? 1 : 0, 0],
        thrown ? "the step that threw is counted as failed" : "the unfinished step is in none of the three counts",
      );
      const result = JSON.parse(readFileSync(written.json, "utf8")) as { status: string };
      assert.equal(result.status, "failed", "the run's own error still decides the verdict");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("observe — a report with no undeclared read still says so: the file exists and holds an empty list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-observe-"));
  try {
    const outcome = await runFlow(planFlow([stub("1")]), context());
    writeFlowReport(
      { runId: "run-1", reportDir: dir, outcome, method: "API", org: "an-org", startedAt: 0, durationMs: 1 },
      () => "<html></html>",
    );
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "undeclared-reads.json"), "utf8")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ══ e. nothing changes for the run ══

test("observe — with and without the view the run is the same run", async () => {
  const build = () => {
    const order: string[] = [];
    const steps = [
      { ...stub("1", { provides: ["made"], inTeardown: [], order }), adopts: [{ sobject: "Thing", foreignKey: "ParentId", parentKey: "made" }] },
      stub("2", { inApplicable: ["undeclared"], inRun: ["alpha"], order }),
    ];
    return { steps, order };
  };

  const watched = build();
  const a = await runFlow(planFlow(watched.steps), context());
  const bare = build();
  const b = await runFlow(planFlow(bare.steps), context(), { observeReads: false });

  assert.deepEqual(names(a), ["stub2.do:undeclared:applicable", "stub2.do:alpha:run"]);
  assert.deepEqual(b.undeclaredReads, [], "the switch really is off — otherwise this comparison proves nothing");

  assert.deepEqual(a.ran, b.ran);
  assert.deepEqual(a.skipped, b.skipped);
  assert.deepEqual(a.checks, b.checks);
  assert.equal(a.failed, b.failed);
  assert.deepEqual(a.adoptions, b.adoptions, "the first step's adoption still happened");
  assert.deepEqual(a.teardowns.map((s) => s.id), b.teardowns.map((s) => s.id), "and its teardown is still owed");
  assert.deepEqual(watched.order, bare.order);
  assert.deepEqual(planFlow(watched.steps).willRun, planFlow(bare.steps).willRun);
});

test("observe — a failing run fails the same way with and without the view", async () => {
  const steps = () => [stub("1", { inRun: ["undeclared"] }), stub("2", { failing: true, inVerify: ["other"] })];
  const messages: string[] = [];
  for (const observeReads of [true, false]) {
    await runFlow(planFlow(steps()), context(), { observeReads }).catch((e) => {
      const failed = e as FlowStepFailed;
      messages.push(`${failed.name}|${failed.message}|${failed.outcome.failed}|${failed.outcome.ran.join(",")}`);
    });
  }
  assert.equal(messages.length, 2);
  assert.equal(messages[0], messages[1]);
});

// ══ f. identity ══

test("observe — a step receives the very object the run holds, and passes it on unchanged", async () => {
  const seen: Seen = { values: [], sentToOrg: [] };
  const scenario = { sites, nested: { deep: [1, 2] } };
  await runFlow(planFlow([stub("1", { inRun: ["sites", "nested"], seen })]), context(scenario));

  assert.equal(seen.values[0], sites, "same array, not a copy and not a wrapper");
  assert.equal(seen.values[1], scenario.nested);
  assert.equal(seen.sentToOrg[0], sites, "what reaches an org operation is the run's own object");
});

test("observe — everything except `scenario` is the LIVE context: the runner's assignments are visible to the step", async () => {
  const f = context();
  let attached = false;
  const step: FlowStep = {
    ...stub("1"),
    run: async (seenContext) => {
      // `attachScreenshot` is assigned onto the run's context by the runner just before `run`.
      attached = typeof seenContext.attachScreenshot === "function";
      seenContext.produced["made"] = "x";
      seenContext.attachScreenshot?.("shot.png");
    },
  };
  const outcome = await runFlow(planFlow([step]), f);
  assert.equal(attached, true);
  assert.equal(f.produced["made"], "x", "a write through the view lands on the run's context");
  assert.equal(outcome.timings[0]!.screenshot, "shot.png");
});

// ══ g. the record reaches the result file, and the report shows it as INFO ══

test("observe — an undeclared read is in step-results.json and is an INFO row of the report, and moves no count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-observe-"));
  try {
    const steps = [stub("1", { inRun: ["undeclared"] }), stub("2", { inApplicable: ["early"] })];
    const outcome = await runFlow(planFlow(steps), context());
    const clean = await runFlow(planFlow(steps), context(), { observeReads: false });

    let rendered: Array<{ status: string; field: string }> = [];
    const write = (o: FlowOutcome, sub: string) =>
      writeFlowReport(
        { runId: "run-1", reportDir: join(dir, sub), outcome: o, method: "API", org: "an-org", startedAt: 0, durationMs: 1 },
        (_result, _steps, _prices, _video, checks) => {
          rendered = checks as typeof rendered;
          return "<html></html>";
        },
      );
    const withReads = write(outcome, "a");
    const info = rendered.filter((r) => r.status === "INFO");
    const without = write(clean, "b");

    const rows = JSON.parse(readFileSync(join(dir, "a", "step-results.json"), "utf8")) as Array<{
      step: string;
      status: string;
      undeclaredReads?: string[];
    }>;
    assert.deepEqual(rows.find((r) => r.step === "1")!.undeclaredReads, ["undeclared"]);
    assert.deepEqual(rows.find((r) => r.step === "2")!.undeclaredReads, ["early"]);
    assert.ok(rows.every((r) => r.status === "passed"), "an observation never changes a step's status");

    assert.equal(info.length, 2);
    assert.match(info[0]!.field, /stub1\.do \(API\) read scenario field "undeclared" in run, which it does not declare/);

    const checksFile = JSON.parse(readFileSync(join(dir, "a", "checks.json"), "utf8")) as Array<{ status: string }>;
    assert.equal(checksFile.filter((r) => r.status === "INFO").length, 2);
    assert.equal(checksFile.filter((r) => r.status !== "INFO").length, outcome.checks.length);

    const counts = (w: { passed: number; failed: number; skipped: number }) => [w.passed, w.failed, w.skipped];
    assert.deepEqual(counts(withReads), [2, 0, 0], "the report's own counts, stated — two steps passed");
    assert.deepEqual(counts(withReads), counts(without), "and they are the same with and without the reads");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
