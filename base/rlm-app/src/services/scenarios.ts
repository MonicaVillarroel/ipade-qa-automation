// ══════════════════════════════════════════════════════════
// ── The scenarios this engagement actually declares — as the forms need to see them ──
// ══════════════════════════════════════════════════════════
//
// The form's Scenario select was once STATIC markup carrying one hardcoded name inherited from the
// harvested UI — a name not in the engagement at all, so every run started from the browser would
// have been refused for naming a scenario that does not exist. Same defect as a dead address field: a
// control offering a choice nothing behind it can honour. So the list comes from what was passed in,
// with what each scenario will DO served beside its name.

import { type FlowScenario, scenarioPrices } from "@rlm/run";
import { type FlowStep, STANDARD_STEPS } from "@rlm/runtime";

/** No step list means every standard step; otherwise at least one listed step must be a standard one. */
export function isSaleScenario(s: FlowScenario): boolean {
  if (!s.steps) return true;
  const standard = new Set((STANDARD_STEPS as readonly FlowStep[]).map((st) => st.id));
  return s.steps.some((id) => standard.has(id));
}

export function describeScenarios(scenarios: readonly FlowScenario[] | undefined): Record<string, unknown> {
  return {
    scenarios: (scenarios ?? []).map((s) => ({
      name: s.name,
      ...(s.what ? { what: s.what } : {}),
      ...(s.steps ? { steps: [...s.steps] } : {}),
      ...(s.locationsFile ? { locationsFile: s.locationsFile } : {}),
      // The single UI-run form reads this to decide whether to show a manual MULTI-product picker
      // instead of the single one — a scenario asking for more than one product by role is exactly
      // the scenario a person may want to choose those products for by hand instead.
      ...(s.productCount && s.productCount > 1 ? { productCount: s.productCount } : {}),
      // ── Whether this scenario PRICES, answered by the step model rather than by the form ──
      //
      // The Bulk form must not offer a scenario the sweep will refuse — that is the same defect as the
      // Scenario select that named a scenario this engagement does not have. The form cannot compute
      // this: "which step provides lineIds" is knowledge of `STANDARD_STEPS`, which lives here. A
      // boolean on the wire keeps the rule in one place instead of growing a second copy in JavaScript
      // that drifts the first time a step id changes.
      prices: scenarioPrices(s, STANDARD_STEPS as readonly FlowStep[]),
      // Whether the scenario puts its own address on the quote (`addressFrom`). The bulk form's address-reuse
      // warning needs it: with no file chosen, a scenario that binds no address reuses nothing.
      bindsAddress: Boolean(s.addressFrom),
      // Whether it is a SALE scenario: it runs at least one of the base's standard steps (account, quote,
      // products…). A scenario made only of custom steps — a probe of the tool, such as a navigator probe — creates
      // no quote, so the run form does not offer it. Read from the step model, never from a name.
      sale: isSaleScenario(s),
    })),
    // Stated rather than implied: with none loaded a run still works, on the base's standard steps and
    // with no client custom step — which is a different run from the same name on the CLI.
    because: scenarios?.length
      ? "loaded from the engagement's scenarios/index.ts"
      : "no engagement scenarios loaded — runs use the base's standard steps only",
  };
}
