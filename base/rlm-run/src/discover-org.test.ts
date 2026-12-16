// Discovery through a connection whose token is ANOTHER org's: refused before the first read, and nothing is
// written — no capture directory, no `current`. Before the transport proved its org, this read org B and filed
// it as org A's capture.

import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type OrgProfile } from "@rlm/contracts";
import { ConnectionFactory, type AuthStrategy } from "@rlm/infra";
import { runDiscovery } from "./discover";

test("runDiscovery — a profile of org A holding org B's token reads nothing and writes no capture", async () => {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-discover-org-")));
  const profile = {
    org: "org-a",
    alias: "org-a",
    instanceUrl: "https://org-a.my.salesforce.com",
    orgId: "00D000000000001AAA",
    isSandbox: true,
    authMethod: "sf-cli",
    apiVersion: "68.0",
  } as OrgProfile;
  const working: string[] = [];
  const fetchFn = (async (url: string) => {
    if (url.endsWith("/services/oauth2/userinfo")) {
      return new Response(JSON.stringify({ preferred_username: "x@example.invalid", organization_id: "00D000000000002AAA" }), { status: 200 });
    }
    working.push(url);
    return new Response(JSON.stringify({ DailyApiRequests: { Max: 100000, Remaining: 99000 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const strategy = { kind: "sf-cli", resolve: async () => ({ accessToken: "tok-b", instanceUrl: profile.instanceUrl }), invalidate() {} } as unknown as AuthStrategy;
  const conn = new ConnectionFactory(undefined, { build: () => strategy, fetchFn }).get(profile).conn;
  await assert.rejects(
    () => runDiscovery({ conn, profile, paths, now: new Date(), shortHash: "abc123", toolVersion: "0.0.0" }),
    /Organization 00D000000000002AAA, not to this org's Organization 00D000000000001AAA/,
  );
  assert.deepEqual(working, [], "not even the limits check reached the org");
  assert.equal(existsSync(paths.artifactsDir("org-a")), false, "no capture, no current");
});
