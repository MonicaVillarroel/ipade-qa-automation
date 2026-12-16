// EXAMPLE of a client's composition root (a made-up client). Copy the shape: which ports a client sets, and why.
// The real one is custom/<client>/index.ts; the template's own is ../../template-client/index.ts.
//
// Only `naming` is set here, as on most clients' first weeks. Personas, scope and the client's own settings
// objects are added when a test needs them, each with the measurement that justified it written beside it
// (base/rlm-contracts/src/ports/policies.ts documents every port; docs/HOW-IT-WORKS.md section 4.5 lists them).

import type { EngagementPorts } from "@rlm/contracts";
import { naming } from "./policy/naming";

export const ports: EngagementPorts = {
  naming,
};
