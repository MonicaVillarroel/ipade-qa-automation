// ══════════════════════════════════════════════════════════
// ── Scenarios — variations of one flow, as data ────────────
// ══════════════════════════════════════════════════════════
//
// These are the quote scenarios of the fixed flow (`base/rlm-run`), used by the dashboard's
// Catalog & Scenarios page and by `npm run e2e:quote` / `e2e:ui` / `bulk`. Tests written on the kit
// (`tests/<kind>/<id>/run.ts`) do not need them.
//
// A scenario is a NAMED selection of steps plus the inputs those steps need. Adding "just create a quote"
// or "quote with 50 sites" is a row here, not a code path, which is the reason steps are values
// (`base/rlm-runtime/src/steps/step.ts`).
//
// The module contract every script reads, through ONE loader (`loadScenarioModule` and `resolveScenario`
// in `scripts/lib/engagement.ts`):
//
//   export const scenarios: readonly FlowScenario[]
//   export function scenarioByName(name: string): FlowScenario     ← optional, read by no script
//
// A module that fails to import stops the run; it never becomes defaults.
//
// What a client usually has to add here, each only after it was measured on the client's org and with the
// measurement written beside it:
//
//   context.opportunityRecordType   when the running user's default record type is not the plain sale
//   context.pricebook               when deals do not go through the org's standard price book
//   fieldValues                     values for fields the org's own forms or validation rules require
//   productWhere                    a filter that keeps products the org refuses to sell out of the selection

import type { FlowScenario } from "@rlm/run";

/**
 * The cheapest real check there is: Account → Opportunity → Quote, and nothing else.
 *
 * `steps: ["1", "2"]` stops before step 5, so no product is placed and no pricing runs. It answers "can
 * this org create a quote at all": a new org, a fresh permission set, a path never driven here. When it
 * fails, the failure is about records and relationships and nothing else.
 */
export const quoteOnly: FlowScenario = {
  name: "quote-only",
  // What goes into RECORD names, where the full name would spend a length budget set outside the platform.
  code: "QO",
  what: "Account → Opportunity → Quote, no product and no pricing",
  steps: ["1", "2"],
  because: {
    scope:
      "the smallest end-to-end that still proves something: three records and the two relationships " +
      "between them. Everything the catalog or the pricing engine could break is out of scope by construction",
    inputs:
      "no revenueKind, no productCount, no fixture. Each belongs to a step this scenario does not run",
  },
};

/**
 * Account → Opportunity → Quote → one priced line.
 *
 * `steps` is explicit: a scenario declaring no `steps` runs every step the flow offers, the Order, the
 * fulfilment submission and assetisation included.
 *
 * No `pricingProcedure`: the platform resolves the procedure from the transaction. That was measured on
 * one org only; if it does not hold on yours, name the procedure here and write down how you know.
 *
 * `revenueKind: "recurring"` is stated because leaving it unstated is how a pricing check comes to measure
 * nothing: selection would take the first sellable entry, which on many orgs is One-Time (MRR 0).
 */
export const quoteWithOneLine: FlowScenario = {
  name: "quote-with-one-line",
  code: "Q1L",
  what: "Account → Opportunity → Quote → one priced recurring line, no sites",
  steps: ["1", "2", "5"],
  revenueKind: "recurring",
  productCount: 1,
  because: {
    portability: "no custom steps, no fixtures and no client field: a first check on an org nothing was configured for",
    locations: "none. Locations are optional in this flow; step 3 reports itself as skipped",
    pricing: "no procedure named; a pricing failure is reported as a finding, it does not crash the run",
    revenueKind: "recurring: a One-Time line makes MRR 0",
  },
};

export const scenarios: readonly FlowScenario[] = [quoteOnly, quoteWithOneLine];

/** Look up by name, refusing with the list rather than silently running something else. */
export function scenarioByName(name: string): FlowScenario {
  const found = scenarios.find((s) => s.name === name);
  if (!found) {
    throw new Error(`no scenario "${name}" in this engagement. Available: ${scenarios.map((s) => s.name).join(", ")}`);
  }
  return found;
}
