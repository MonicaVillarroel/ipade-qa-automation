import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { FlowScenario } from "@rlm/run";
import { STANDARD_STEPS } from "@rlm/runtime";
import { describeScenarios, isSaleScenario } from "./scenarios";

// The run form offers sale scenarios only. A probe of the tool made of custom steps creates no quote, so it is
// left out — decided by the step model, never by the scenario's name.
test("describeScenarios — sale is true when a standard step runs, false for a scenario of custom steps only", () => {
  const first = STANDARD_STEPS[0]!.id;
  assert.equal(isSaleScenario({ name: "all" } as FlowScenario), true, "no step list runs every standard step");
  assert.equal(isSaleScenario({ name: "q", steps: [first] } as unknown as FlowScenario), true);
  assert.equal(isSaleScenario({ name: "probe", steps: ["NP"] } as unknown as FlowScenario), false);
  const out = describeScenarios([{ name: "probe", steps: ["NP"] }] as unknown as readonly FlowScenario[]);
  assert.equal((out["scenarios"] as Array<Record<string, unknown>>)[0]!["sale"], false);
});

test("describeScenarios — none loaded is said out loud, because such a run differs from the CLI's", () => {
  assert.deepEqual(describeScenarios(undefined), {
    scenarios: [],
    because: "no engagement scenarios loaded — runs use the base's standard steps only",
  });
});

test("describeScenarios — optional fields appear only when set; productCount only above one; prices from the step model", () => {
  const pricingStep = STANDARD_STEPS.find((s) => s.provides?.includes("lineIds"))!.id;
  const scenarios = [
    { name: "full", what: "everything", steps: [pricingStep], locationsFile: "data/locations/sites-3.csv", productCount: 2, addressFrom: "data/addresses.csv" },
    { name: "single", productCount: 1 },
    { name: "no-pricing", steps: ["create-account"] },
  ] as unknown as readonly FlowScenario[];
  const out = describeScenarios(scenarios);
  assert.equal(out["because"], "loaded from the engagement's scenarios/index.ts");
  assert.deepEqual(out["scenarios"], [
    { name: "full", what: "everything", steps: [pricingStep], locationsFile: "data/locations/sites-3.csv", productCount: 2, prices: true, bindsAddress: true, sale: true },
    { name: "single", prices: true, bindsAddress: false, sale: true },
    { name: "no-pricing", steps: ["create-account"], prices: false, bindsAddress: false, sale: false },
  ]);
});

// The bulk form warned "every run gets the scenario's single address" for a scenario that binds none, and
// told the operator to pick a larger file. Whether a scenario binds an address is the scenario's fact, so it
// is stated here — `false` said out loud, as `prices` is, because a missing key reads as "unknown".
test("describeScenarios — bindsAddress says whether the scenario puts an address on the quote", () => {
  const out = describeScenarios([{ name: "a", addressFrom: "x.csv" }, { name: "b" }] as unknown as readonly FlowScenario[]);
  assert.deepEqual(
    (out["scenarios"] as Array<Record<string, unknown>>).map((s) => s["bindsAddress"]),
    [true, false],
  );
});
