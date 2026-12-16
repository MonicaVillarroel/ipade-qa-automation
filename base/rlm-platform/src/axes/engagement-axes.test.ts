import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { AxisDeclaration } from "@rlm/contracts";
import { AXES, axisById, engagementAxes, PLATFORM_AXES, probeObjects, registerEngagementAxes } from "./registry";

// The port that lets an engagement declare its own objects. Registration changes a process-wide list, so each
// test leaves it empty again.

const setting = (over: Partial<AxisDeclaration> = {}): AxisDeclaration => ({
  id: "clientSettings",
  object: "Client_Setting__mdt",
  keyFields: ["DeveloperName"],
  surface: "settings",
  scoped: false,
  ...over,
});

test("registerEngagementAxes — declared axes join every reader of the registry, and replace, never pile up", () => {
  try {
    registerEngagementAxes([setting()]);
    assert.equal(AXES.length, PLATFORM_AXES.length + 1);
    assert.equal(axisById.get("clientSettings")?.object, "Client_Setting__mdt");
    assert.ok(probeObjects().includes("Client_Setting__mdt"), "the probe asks about it");
    assert.deepEqual(engagementAxes().map((a) => a.id), ["clientSettings"]);

    // A door that loads the ports twice registers the same list twice.
    registerEngagementAxes([setting()]);
    assert.equal(AXES.length, PLATFORM_AXES.length + 1);
  } finally {
    registerEngagementAxes([]);
  }
  assert.equal(AXES.length, PLATFORM_AXES.length);
  assert.equal(axisById.get("clientSettings"), undefined);
});

test("registerEngagementAxes — refuses what would weaken the registry, and registers nothing then", () => {
  const refused = (d: AxisDeclaration, why: RegExp) => {
    assert.throws(() => registerEngagementAxes([d]), why);
    assert.equal(AXES.length, PLATFORM_AXES.length, "nothing registered from a refused list");
  };
  refused(setting({ id: "products" }), /already has an axis with this id/);
  refused(setting({ object: "Product2" }), /already reads this object/);
  refused(setting({ keyFields: [] }), /no key/);
  refused(setting({ keyFields: ["Owner__c.Id"] }), /is a record Id/);
  refused(setting({ keyFields: ["SetupOwnerId"] }), /is a record Id/);
  refused(setting({ scoped: true }), /names no product code/);
  assert.throws(() => registerEngagementAxes([setting(), setting()]), /declared twice/);
});
