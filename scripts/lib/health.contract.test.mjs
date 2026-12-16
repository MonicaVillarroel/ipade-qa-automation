import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { projectId } from "../../base/rlm-app/src/services/build.ts";
import { isTheStartedServer, projectIdOf } from "./health.mjs";

// `lib/health.mjs` and the server compute the checkout's identity separately — the scripts run before
// `npm install` and cannot import TypeScript, and `base/` may not import `scripts/`. A drift would make every
// launch read its own server as foreign, so the two are pinned here, the same arrangement as `cli.mjs`.

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

test("health — the scripts' projectId is byte-identical to the server's", () => {
  assert.equal(projectIdOf(REPO), projectId());
});

test("health — only THE STARTED server counts: this checkout, this org, supervised, and not the old pid", () => {
  const ours = { who: "ours", org: "org-a", pid: 200, supervised: true, inFlight: 0 };
  assert.equal(isTheStartedServer(ours, { org: "org-a", previousPid: 100 }), true);
  assert.equal(isTheStartedServer({ who: "foreign" }, { org: "org-a" }), false, "another checkout");
  assert.equal(isTheStartedServer({ ...ours, org: "org-b" }, { org: "org-a" }), false, "this checkout, another sandbox");
  assert.equal(isTheStartedServer({ ...ours, supervised: false }, { org: "org-a" }), false, "not started by the launcher");
  assert.equal(isTheStartedServer(ours, { org: "org-a", previousPid: 200 }), false, "the server that held the port BEFORE — mid-takeover");
  assert.equal(isTheStartedServer({ ...ours, pid: null }, { org: "org-a" }), false, "a server that cannot say which process it is");
});
