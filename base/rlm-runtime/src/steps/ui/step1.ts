// ══════════════════════════════════════════════════════════
// ── Step 1 through the UI — Account AND Opportunity ────────
// ══════════════════════════════════════════════════════════
//
// ── Why this file exists: the NUMBERS have to mean the same thing for both executors ──
//
// The reference flow's step 1 is **"Account + Opportunity"** and step 2 is **"Quote creation"** — that is
// what `STANDARD_STEPS` implements and what every report, scenario and `--steps` flag already refers to.
//
// The first UI attempt numbered them differently: Account as step 1, Opportunity as step 2. Nothing failed,
// and that is exactly why it mattered — `method: "UI" | "API"` is supposed to swap LABELS only, so a report
// comparing "step 2" across executors would have compared an Opportunity against a Quote, and the two runs
// would have looked comparable while measuring different things. Caught by reading the existing step list
// rather than by anything going red.
//
// So the two acts stay as they were written — they are genuinely separate pages and separate assertions —
// and this file composes them under the ONE number the flow already uses.

import type { ChainCheck } from "../../quote-chain";
import { uiCreateAccount } from "./account";
import { uiCreateOpportunity } from "./opportunity";
import { composeParams } from "../contract";
import { LOGICAL } from "../declared";
import type { FlowContext, FlowStep } from "../step";

/**
 * Both records, under step 1, with the same keys the API step provides.
 *
 * `provides` matches `STANDARD_STEPS`' step 1 exactly, so a downstream step cannot tell which executor made
 * its inputs — which is the property that lets a scenario mix them.
 */
export const uiStep1AccountAndOpportunity: FlowStep = {
  id: "1",
  name: "Account + Opportunity",
  creates: ["Account", "Opportunity"],
  createsFormPrerequisites: true,
  tag: "standard",
  provides: ["accountId", "accountName", "opportunityId", "opportunityName"],
  ...LOGICAL.accountOpportunity,
  // Composed, never restated: this step IS its two parts run with one context, so it reads what they
  // read and does what they do — and stays right when a part changes.
  params: composeParams(uiCreateAccount.params, uiCreateOpportunity.params),
  effects: [...(uiCreateAccount.effects ?? []), ...(uiCreateOpportunity.effects ?? [])],

  async run(f: FlowContext): Promise<void> {
    await uiCreateAccount.run(f);
    await uiCreateOpportunity.run(f);
  },

  async verify(f: FlowContext): Promise<ChainCheck[]> {
    // Both halves' checks, renumbered onto step 1 — the report groups by step, and a check claiming a step
    // that is not in the plan would render under a heading nobody ran.
    const checks = [...(await uiCreateAccount.verify(f)), ...(await uiCreateOpportunity.verify(f))];
    return checks.map((c) => ({ ...c, step: "1" }));
  },
};
