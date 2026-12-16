import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { baseSteps, type FlowStep } from "@rlm/runtime";
import { planFlow, type FlowSelection } from "./flow";
import { spliceCustomSteps } from "./quote-run";

// The steps gained declarations (`key`, `what`, `params`, `effects`) and the runner gained a watched
// context. Neither may change WHAT RUNS. This holds that line where it is cheapest to hold: the planner,
// which decides the steps, their order and every refusal from in-memory inputs alone.
//
// The expected plans in the fixture beside this file were produced by this same summary on the commit
// BEFORE any step file was touched, and are reproduced here. Do not regenerate the fixture to make this
// test pass — a difference is the finding.

interface Case {
  name: string;
  door: "API" | "UI";
  selection: FlowSelection;
  custom?: boolean;
  plan?: unknown;
  refused?: { name: string; message: string };
}

// `__dirname`, not `import.meta`: this tsconfig is `module: commonjs`.
const fixture = JSON.parse(readFileSync(join(__dirname, "plan-unchanged.fixture.json"), "utf8")) as {
  cases: Case[];
};

/** The same in-memory custom step the fixture was recorded with. */
const custom: FlowStep = {
  id: "4",
  name: "In-memory custom step",
  tag: "custom",
  requires: ["quoteId"],
  provides: ["customDone"],
  run: async () => {},
  verify: async () => [],
};

/** Everything about a plan that decides what a run does — and nothing a declaration could add. */
function summarise(c: Case): { plan?: unknown; refused?: unknown } {
  try {
    const steps = spliceCustomSteps(baseSteps(c.door), c.custom ? [{ after: "2", step: custom }] : []);
    const plan = planFlow(steps, c.selection);
    return {
      plan: {
        willRun: plan.willRun,
        planned: plan.planned.map((p) => ({
          id: p.step.id,
          name: p.step.name,
          tag: p.step.tag,
          executor: p.step.executor ?? null,
          requires: [...(p.step.requires ?? [])],
          provides: [...(p.step.provides ?? [])],
          hasApplicable: !!p.step.applicable,
          hasTeardown: !!p.step.teardown,
          adopts: p.step.adopts ?? [],
          skipped: p.skipped ?? null,
        })),
      },
    };
  } catch (e) {
    return { refused: { name: (e as Error).name, message: (e as Error).message } };
  }
}

test("the fixture covers both doors, the example selections, every step and the refusals", () => {
  const has = (door: string, part: string) => fixture.cases.some((c) => c.door === door && c.name.includes(part));
  for (const door of ["API", "UI"]) {
    assert.ok(has(door, "every step"), `${door}: every step`);
    assert.ok(has(door, "example"), `${door}: an example selection`);
    assert.ok(has(door, "refused"), `${door}: a refusal`);
  }
  assert.ok(fixture.cases.some((c) => c.refused), "at least one recorded refusal, or the refusal half proves nothing");
  assert.ok(fixture.cases.some((c) => c.custom), "a custom step spliced in");
});

test("the comparison can fail — a flow with one step taken out no longer matches what was recorded", () => {
  const recorded = fixture.cases.find((c) => c.door === "API" && c.name === "skip the tail")!;
  const changed = planFlow(baseSteps("API").filter((s) => s.id !== "7"), recorded.selection).willRun;
  assert.notDeepEqual(changed, (recorded.plan as { willRun: string[] }).willRun);
});

for (const c of fixture.cases) {
  test(`plan unchanged — ${c.door} · ${c.name}`, async () => {
    // No connection is opened to plan. Held, not assumed: any network call during planning fails the test.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error("the planner reached for the network");
    }) as typeof fetch;
    try {
      const now = summarise(c);
      assert.deepEqual(now.plan, c.plan);
      assert.deepEqual(now.refused, c.refused);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}
