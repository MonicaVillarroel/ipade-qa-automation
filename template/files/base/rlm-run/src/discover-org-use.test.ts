// Discovery refuses an org that may not be used IN THE OPERATION ITSELF: the command line, the dashboard and any
// later caller go through `runDiscovery`, and none of them reads production. A synthetic production connection
// used to reach the list of objects here; now nothing but the one classification query is asked of it.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { OrgUseRefusedError, type OrgConnection } from "@rlm/infra";
import { runDiscovery, type DiscoverRunInput } from "./discover";

const profile: OrgProfile = { org: "unit-org", alias: "unit-org", instanceUrl: "https://example.invalid", isSandbox: true, authMethod: "sf-cli", orgId: "00Dxx0000001gPLEAY" };

/** A connection that answers the classification query and records every other thing asked of it. */
function connection(row: Record<string, unknown> | Error): { conn: OrgConnection; asked: string[] } {
  const asked: string[] = [];
  const conn = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === "then") return undefined;
        if (name === "query") {
          return async (soql: string) => {
            if (!/FROM Organization/.test(soql)) {
              asked.push(`query: ${soql.slice(0, 40)}`);
              throw new Error("(test) a second query");
            }
            if (row instanceof Error) throw row;
            return { records: [row] };
          };
        }
        return (..._a: unknown[]) => {
          asked.push(String(name));
          throw new Error(`(test) reached ${String(name)}`);
        };
      },
    },
  ) as unknown as OrgConnection;
  return { conn, asked };
}
const input = (conn: OrgConnection, over: Partial<OrgProfile> = {}): DiscoverRunInput => ({ conn, profile: { ...profile, ...over }, paths: {}, log: {} }) as unknown as DiscoverRunInput;
const ORG = { Id: "00Dxx0000001gPLEAY", Name: "Unit Co", OrganizationType: "Enterprise Edition" };

test("production is not read: runDiscovery refuses on the org's own answer, and asks nothing else of it", async () => {
  const prod = connection({ ...ORG, IsSandbox: false, TrialExpirationDate: null });
  // The config's own word "isSandbox: true" changes nothing: the org is asked.
  await assert.rejects(runDiscovery(input(prod.conn)), (e: Error) => e instanceof OrgUseRefusedError && /PRODUCTION/.test(e.message));
  assert.deepEqual(prod.asked, [], "no object list, no limits, no metadata");
});

test("a trial nobody allowed, another org than the config names, and an org that cannot be asked are refused the same way", async () => {
  const trial = connection({ ...ORG, IsSandbox: false, TrialExpirationDate: "2999-01-31" });
  await assert.rejects(runDiscovery(input(trial.conn)), /nonSandboxTrial/);
  const other = connection({ ...ORG, Id: "00Dxx0000009zzzEAA", IsSandbox: true, TrialExpirationDate: null });
  await assert.rejects(runDiscovery(input(other.conn)), /ANOTHER org/);
  const silent = connection(new Error("INVALID_SESSION_ID"));
  await assert.rejects(runDiscovery(input(silent.conn)), (e: Error) => e instanceof OrgUseRefusedError && /could not be measured/.test(e.message));
  assert.deepEqual([...trial.asked, ...other.asked, ...silent.asked], []);
});

test("a sandbox passes the rule and discovery goes on to its next step", async () => {
  const sandbox = connection({ ...ORG, IsSandbox: true, TrialExpirationDate: null });
  // The stand-in connection stops at the first real call, which shows the rule was passed, not that it was skipped.
  await assert.rejects(runDiscovery(input(sandbox.conn)), /\(test\) reached/);
  assert.equal(sandbox.asked.length, 1);
});
