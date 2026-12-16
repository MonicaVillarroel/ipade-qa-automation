// UI-driven steps — the same `FlowStep` interface as the standard ones, driving a browser through the
// `BrowserDriver` port instead of the REST transport.
//
// They live in `rlm-runtime` and not in `rlm-ui-test` because a step needs BOTH halves: its `run` drives
// the browser (a port, so no import of the driver) and its `verify` reads the org through the write
// session. `rlm-ui-test` may not import runtime, so a step over there could only ever check the page —
// which is the thing this project refuses to trust.
//
// ── The numbers are the reference flow's, not this list's ──
//
// `uiStep1AccountAndOpportunity` composes two acts because the flow's step 1 IS both records. Numbering
// them separately would make `method: "UI" | "API"` swap more than labels: a report comparing "step 2"
// would compare an Opportunity against a Quote. The acts stay separate files because they are separate
// pages with separate assertions; only the NUMBER is shared.

import type { FlowStep } from "../step";
import { uiStep1AccountAndOpportunity } from "./step1";
import { uiStep2CreateQuote } from "./quote";
import { uiStep3Locations } from "./locations";
import { uiStep5Products } from "./products";
import { uiStep7Sync } from "./sync";
import { uiStep11Order } from "./order";

export { objectPath, recordPath, requireBrowser } from "./browser";
export { action, shoot, waitForByName, waitForChildCount, waitForText, waitForTextGone } from "./evidence";
export { saveAndConfirm } from "./forms";
export { uiCreateAccount } from "./account";
export { uiCreateOpportunity } from "./opportunity";
export {
  uiStep1AccountAndOpportunity,
  uiStep2CreateQuote,
  uiStep3Locations,
  uiStep5Products,
  uiStep7Sync,
  uiStep11Order,
};

/**
 * Every UI step there is, in flow order.
 *
 * ONE list, exported, so an entry point never assembles its own. A caller picking steps by hand is how a
 * run comes to drive two steps of thirteen and still report PASS — the false-PASS family this project keeps
 * finding. As a step gains a UI implementation it joins this list and every door gets it at once.
 *
 * The gap between this list and the thirteen-step reference flow is deliberate and visible: a scenario
 * asking for a step that is not here is refused BY NAME by the planner, never silently served the API
 * version, because that would report a UI verdict over an API run.
 */
export const UI_STEPS: readonly FlowStep[] = [
  uiStep1AccountAndOpportunity,
  uiStep2CreateQuote,
  uiStep3Locations,
  uiStep5Products,
  uiStep7Sync,
  // Registered 2026-07-31, after its blocker fell. The chooser was measured waiting on the CONTRACT
  // (`S9 → S10 → S11` in the reference doc; anomaly 12 withdrawn over it) — step 10 now exists as the
  // engagement's UI-only custom step, spliced after 8 by the scenario, so a UI flow reaches this step
  // with `Quote.ContractId` set. The ordering lives in the SCENARIO's splice, not here: this list is
  // standard steps only, and 10 is a client build.
  uiStep11Order,
];
