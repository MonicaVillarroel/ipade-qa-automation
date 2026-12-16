// ══════════════════════════════════════════════════════════
// ── A custom step — the shape, with nothing org-specific ───
// ══════════════════════════════════════════════════════════
//
// **This step is a STUB. It reads, asserts nothing about a client build, and creates nothing.** It is
// here to be copied, and to answer the question that otherwise gets answered wrongly: *where does my
// client's Flow / Apex service / OmniScript / approval process go?*
//
// The answer is: a file like this one, in `custom/{client}/steps/`, spliced into a scenario by
// name. Never an `if` inside `base/`.
//
// ── Why never an `if` in base/ ──
//
// `base/` is Zone A: it must run against ANY authenticated Revenue Cloud org with no edits, and two
// gates enforce it (`npm run dep:check`, and the boundary check inside `npm test`). A client-specific branch in the engine
// breaks that in a way that is worse than merely being wrong — on every OTHER org the branch is dead
// code that reads as a feature. The repo has measured this: a product code pinned into a UI picker sat
// there for two days doing nothing on any other org.
//
// The engine therefore declares PORTS and the engagement supplies ADAPTERS. A step is one of those
// adapters, and `scenarios/index.ts` is where it gets spliced:
//
//   customSteps: [{ after: "2", step: stepCustomExample }]
//
// ── The five things a step declares, and why each is not optional in practice ──
//
//   id          the reference document's own step number, as a STRING. The people who built the org
//               speak about "step 4", so the shared vocabulary is worth more than a tidy enum.
//   tag         `custom` here, always. `standard` means "stock Revenue Cloud, runs anywhere" and
//               belongs to Zone A. The tag is what a report uses to say which half failed.
//   requires    context keys that must ALREADY exist. This is what makes an impossible selection get
//               refused as a PLAN, before anything is created in the org — rather than as a
//               half-built chain someone has to clean up by hand.
//   provides    context keys this step adds. `produced` is the ONLY channel between steps.
//   verify      this step's own assertions. Skipping the step skips exactly these, which is the
//               property that makes skipping honest instead of a silent loss of coverage.
//
// ── Two fields most custom steps eventually need ──
//
//   executor    which DOOR this step drives. Absent means API. A UI run REFUSES a custom step that
//               does not declare `executor: "UI"`, by name, before the browser opens — because the
//               alternative is three of thirteen steps driven by the wrong door under a report
//               labelled `method: "UI"`, which is a false statement rather than a bug.
//   adopts      records the PLATFORM creates that the ledger cannot see. A Flow, a trigger or an
//               Integration Procedure causes records nobody told us about; `adopts` names them so
//               cleanup can record their ids and then delete BY id. Measured on a real org: a
//               `DocumentGenerationProcess` relates to its Quote through a STRING field, so no
//               cascade is even possible and it outlives everything.
//   teardown    undo a STATE change so cleanup can delete afterwards. Also measured: activating an
//               Order makes its whole chain undeletable — OrderItem, Order, FulfillmentPlan and even
//               the Account all refuse — so one fulfilment run without a teardown leaves nine
//               records permanently in a client-facing org.
//
// See `base/rlm-runtime/src/steps/step.ts` for the full interface, and
// `base/rlm-runtime/src/steps/standard.ts` for eight real implementations.

import type { ChainCheck, FlowStep } from "@rlm/runtime";
import { required } from "@rlm/runtime";

/**
 * Step "4" — a placeholder for whatever a client's build does between the Quote and the products.
 *
 * `4` because that is the slot the reference flow leaves for a client-specific check, and a scenario
 * splices it with `{ after: "2", step: stepCustomExample }`. Renumber it to match your own process
 * document rather than keeping this number because it was here.
 *
 * **What a real version of this would do:** call the client's service — an Apex REST endpoint, an
 * Integration Procedure via `/connect/omni-global/integration-procedure/execute/{id}`, or a Flow —
 * then read back what it changed and assert it. `f.session` is the gated write handle; obtaining one
 * at all means the two-check write gate already passed.
 */
export const stepCustomExample: FlowStep = {
  id: "4",
  name: "Custom example (stub — asserts nothing about a build)",
  tag: "custom",

  // A quote must exist. Declared rather than assumed: with this line the runner refuses
  // "step 4 only" up front; without it, step 4 would run and fail somewhere inside, after
  // creating whatever came before it.
  requires: ["quoteId"],

  // Nothing is produced, because nothing is created. A real step lists the keys later steps read —
  // and only those keys, since `provides` is what the runner plans against.
  provides: [],

  /**
   * Is there anything to do, given the scenario?
   *
   * This stub returns `false`, so it is REPORTED AS SKIPPED wherever it is spliced and can never
   * make a run look like it exercised a client build that does not exist. Delete this once the step
   * does something; keep it if the step depends on a fixture the scenario may not supply, which is
   * how step 3 treats a missing locations file.
   */
  applicable: () => false,

  async run(f) {
    const quoteId = required<string>(f, "quoteId");
    // A real step calls the client's service here. This one only proves the wiring reached it, and
    // says so — a log line claiming more than it did is the same defect class as a false PASS.
    f.log?.(`custom-example: stub reached for quote ${quoteId}; no client service was called`);
  },

  /**
   * This step's assertions.
   *
   * `INFO`, not `PASS`. A stub that returned PASS would add a green row to the report for something
   * nobody checked, and inflating the pass count is exactly what makes a report stop being read.
   * INFO is the honest status for "this ran and had nothing to assert".
   */
  async verify(f): Promise<ChainCheck[]> {
    return [
      {
        // The literal, not `this.id` — every step in `standard.ts` writes it this way, and a method
        // that depends on its `this` binding breaks the moment a caller destructures the step.
        step: "4",
        what: "custom step is wired (stub — no client build asserted)",
        status: "INFO",
        actual: `quote ${required<string>(f, "quoteId")}`,
      },
    ];
  },
};
