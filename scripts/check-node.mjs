#!/usr/bin/env node
// preinstall guard — a Node older than the floor stops `npm install` / `npm ci` with ONE readable line and
// the command that fixes it, instead of a page of engine warnings followed by a syntax error somewhere in
// a dependency. The floor is `lib/machine.mjs`'s, which a test pins to `engines.node`.
//
// Deliberately lenient: a version it cannot parse is let through, so this guard can never block a valid
// install on a build that formats its version unusually.

import { NODE_FLOOR, SETUP_COMMAND } from "./lib/machine.mjs";

const raw = process.versions.node;
const major = Number.parseInt(String(raw).replace(/^v/, "").split(".")[0], 10);

if (!Number.isNaN(major) && major < NODE_FLOOR) {
  console.error(`\n  Node.js ${raw} is too old for this project — it needs ${NODE_FLOOR} or newer.`);
  console.error(`  Run ${SETUP_COMMAND} — it installs a new enough Node (no administrator password),`);
  console.error(`  or install the LTS from https://nodejs.org, then run the install again.\n`);
  process.exit(1);
}
