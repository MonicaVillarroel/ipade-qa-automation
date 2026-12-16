import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type OrgProfile, stampId } from "@rlm/contracts";
import { OperationLocks } from "@rlm/infra";
import type { FlowScenario } from "@rlm/run";
import { type ApiRunContext, postApiRun } from "./api-run";
import type { InFlightRun } from "./in-flight";

// The normalizer's own cases are proven in rlm-run's commands.test.ts. What is proven here is the route's
// refusal path: every frame it sends, in order, and that the Stop registry is left clean — without ever
// opening a persona, because nothing is created on a refusal.

function context(frames: object[], scenarios?: readonly FlowScenario[]): ApiRunContext & { opened: number } {
  const ctx = {
    opened: 0,
    profile: { org: "demo", alias: "demo", instanceUrl: "https://example.my.salesforce.com" } as unknown as OrgProfile,
    paths: engagementPaths(mkdtempSync(join(tmpdir(), "rlm-api-run-"))),
    openRunAs: () => {
      ctx.opened += 1;
      return Promise.reject(new Error("must not be reached on a refusal"));
    },
    locks: new OperationLocks(),
    ...(scenarios ? { scenarios } : {}),
    inFlight: new Map<string, InFlightRun>(),
    buildSha: null,
    staleWarning: () => "⚠ stale",
    send: (e: object) => void frames.push(e),
    now: new Date("2026-07-28T12:00:00.000Z"),
    runShort: "abc123",
  };
  return ctx;
}

/** The id the route stamps — computed the way the route computes it, because the stamp is in local time. */
const RUN_ID = stampId(new Date("2026-07-28T12:00:00.000Z"), "abc123");

test("postApiRun — a set carrying a per-line quantity is refused BEFORE it is registered: one error, nothing opened", async () => {
  const frames: object[] = [];
  const ctx = context(frames);
  await postApiRun(ctx, { lines: [{ pricebookEntryId: "a", quantity: 2 }, { pricebookEntryId: "b" }] });
  // It used to be registered and announced first ("start"), then refused — a run that never ran showed
  // up as one that started. The request is normalized before anything is registered now.
  assert.deepEqual(
    frames.map((f) => (f as { type: string }).type),
    ["error"],
  );
  assert.match((frames[0] as { message: string }).message, /cannot carry a per-line quantity/);
  assert.equal(ctx.opened, 0);
  assert.equal(ctx.inFlight.size, 0, "the registry must not keep a run that never started");
});

test("postApiRun — a scenario the engagement does not declare is refused by name, not substituted", async () => {
  const frames: object[] = [];
  const ctx = context(frames, [{ name: "real" } as unknown as FlowScenario]);
  await postApiRun(ctx, { scenario: "imaginary" });
  const error = frames.find((f) => (f as { type: string }).type === "error") as { message: string } | undefined;
  assert.ok(error, "an error frame is expected");
  assert.match(error.message, /imaginary/);
  assert.equal(ctx.opened, 0);
  assert.equal(ctx.inFlight.size, 0);
});

test("postApiRun — the runId is in the registry WHILE the run is reachable, keyed by the stamped id", async () => {
  const frames: object[] = [];
  const ctx = context(frames);
  let seen: string[] = [];
  ctx.staleWarning = () => {
    seen = [...ctx.inFlight.keys()];
    return null;
  };
  await postApiRun(ctx, { scenario: "imaginary" });
  assert.deepEqual(seen, [RUN_ID]);
  assert.equal(frames.some((f) => (f as { type: string }).type === "log"), false, "no warning frame when there is nothing to warn about");
});

test("postApiRun — an unknown field is refused by name, before anything is registered", async () => {
  const frames: object[] = [];
  const ctx = context(frames);
  // The API form sent `locationsFile` for months and no route read it: a control that configured nothing.
  await postApiRun(ctx, { locationsFile: "data/locations/sites-3.csv" });
  assert.deepEqual(frames.map((f) => (f as { type: string }).type), ["error"]);
  assert.match((frames[0] as { message: string }).message, /unknown field "locationsFile"/);
  assert.equal(ctx.inFlight.size, 0);
});
