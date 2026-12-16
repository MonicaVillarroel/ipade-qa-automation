// ══════════════════════════════════════════════════════════
// ── nav — answer a run that is waiting at a step ──────────
// ══════════════════════════════════════════════════════════
//
//   npm run nav -- status  <org.json> [--run <runId>]          where a navigator run is, and why it waits
//   npm run nav -- send    <org.json> --run <runId> <look> …   look at the page the run is on
//   npm run nav -- send    <org.json> --run <runId> retry      make the step's check again
//   npm run nav -- send    <org.json> --run <runId> fail       let the step fail as it would have
//   npm run nav -- recipe  <org.json> --scenario <name>        the candidate, its replays, the accepted recipe
//   npm run nav -- promote <org.json> --scenario <name>        write an accepted candidate into the engagement
//
// The run itself is `npm run e2e:ui -- <org.json> --scenario <name> --nav trip|replay`. This script is
// the other side of it and touches no org: files in, files out. `docs/NAVIGATOR.md` has the whole road.
//
// Exit codes as everywhere in `scripts/`: 0 ok, 1 refused, 2 bad usage.
//
// Zone A: the engagement is an argument (the org config's path), never baked in.

import { navCli } from "./lib/nav-cli";

navCli(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
}).then(
  (code) => process.exit(code),
  (e) => {
    console.error(`✗ nav: ${(e as Error).message}`);
    process.exit(1);
  },
);
