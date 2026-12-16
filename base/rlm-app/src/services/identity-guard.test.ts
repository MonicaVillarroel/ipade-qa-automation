// A sign-in re-points CLI aliases a run is reading its token through. Each case is one order of the race: an
// identity change while a run is on the org, and a run starting while an identity changes.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IdentityGuard, RUN_STARTS } from "./identity-guard";

const idle = { inFlight: [], active: [], queued: [] };

test("a run in flight on the org refuses an identity change — before any browser opens", () => {
  const g = new IdentityGuard();
  const r = g.beginChange("org-a", "salesRep", { ...idle, inFlight: [{ runId: "r1", org: "org-a" }] });
  assert.ok("refused" in r);
  assert.match(r.refused, /run r1 is using org-a's identities/);
});

test("a run QUEUED for its slot refuses it too — it will read the aliases the moment it starts", () => {
  const g = new IdentityGuard();
  const r = g.beginChange("org-a", "default", { ...idle, queued: [{ org: "org-a", type: "ui-run", position: 1 } as never] });
  assert.ok("refused" in r && /waiting for its slot/.test(r.refused));
});

test("an operation holding a slot — even another process's UI run — refuses it", () => {
  const g = new IdentityGuard();
  const r = g.beginChange("org-a", "admin", { ...idle, active: [{ org: "org-a", type: "e2e-ui", plane: "ui" } as never] });
  assert.ok("refused" in r && /e2e-ui is running on org-a/.test(r.refused));
});

test("another org's runs do not block this org's identity change", () => {
  const g = new IdentityGuard();
  const r = g.beginChange("org-a", "admin", { inFlight: [{ runId: "r9", org: "org-b" }], active: [{ org: "org-b", type: "x" } as never], queued: [] });
  assert.ok("done" in r);
});

test("a run STARTING (past the check, not yet registered) blocks an identity change — the window between them is closed", () => {
  const g = new IdentityGuard();
  const run = g.beginRun("org-a");
  assert.ok("done" in run);
  const r = g.beginChange("org-a", "admin", idle);
  assert.ok("refused" in r && /a run is starting on org-a/.test(r.refused));
  run.done();
  assert.ok("done" in g.beginChange("org-a", "admin", idle), "once it ended, the change may proceed");
});

test("the reverse race: while an identity changes, a run on that org is refused; on another org it is not", () => {
  const g = new IdentityGuard();
  const change = g.beginChange("org-a", "salesRep", idle);
  assert.ok("done" in change);
  const blocked = g.beginRun("org-a");
  assert.ok("refused" in blocked && /salesRep is being signed in on org-a/.test(blocked.refused));
  assert.ok("done" in g.beginRun("org-b"));
  change.done();
  assert.ok("done" in g.beginRun("org-a"));
});

test("one identity change at a time — the CLI listens on one callback port, and so does a person", () => {
  const g = new IdentityGuard();
  const first = g.beginChange("org-a", "admin", idle);
  assert.ok("done" in first);
  const second = g.beginChange("org-b", "salesRep", idle);
  assert.ok("refused" in second && /admin is already being signed in on org-a/.test(second.refused));
});

test("every door that starts a run is guarded", () => {
  for (const p of ["/api/core/run", "/api/ui/run", "/api/core/bulk", "/api/ui/bulk", "/api/core/discover", "/api/core/catalog/regression"]) {
    assert.ok(RUN_STARTS.has(p), p);
  }
});
