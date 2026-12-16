// The org check of `npm run test:smoke` (kit/smoke.ts), started by it after each writing stage; not a test of the
// library and not for running by hand. It asks the org, read-only, whether anything carrying the writing run's unique
// name and created since the stage began is still there, so that a cleanup sentence is not taken on trust (2026-12-03).
//
// It is an ordinary run of the kit on a `read` door: the operator's connection, a slot of its own, the queries kept as
// evidence in a report folder marked `smoke` like the stages'. What to look for comes from the writing test itself
// (`QA_KIT_SMOKE_CHECK`, `OrgCheckRequest`), so this file names no client's object or naming rule.
//
//   node … kit/smoke-check/run.ts --org <name>      exit 0: nothing left · 1: records left · 2: could not run
import { parseArgs } from "node:util";
import type { TestManifest } from "../manifest";
import { drive, Run } from "../run";
import { takeSlot } from "../slots";
import { ORG_CHECK_CLOCK_SLACK_MS, ORG_CHECK_ENV, ORG_CHECK_ID, ORG_CHECK_NAME, orgCheckQueries, parseOrgCheckRequest } from "../smoke";

const main = async (): Promise<number> => {
  const { values } = parseArgs({ options: { org: { type: "string" } }, strict: true });
  if (!values.org) throw new Error("--org <name> is required");
  const org = values.org;
  // Read and checked before the org is touched: a bad request is "could not run", not a pass.
  const request = parseOrgCheckRequest(process.env[ORG_CHECK_ENV]);
  const manifest: TestManifest = {
    id: ORG_CHECK_ID,
    kind: "org",
    title: "Kit smoke: nothing of the writing run is left in the org",
    source: `the kit's rule: a run deletes every record it made (kit/smoke.ts); asked of the org, not of the cleanup sentence`,
    orgs: [org],
    door: "read",
    writes: [],
    covers: ["kit smoke", "cleanup by ledger"],
    status: "draft",
  };
  const slot = takeSlot(org, { test: manifest.id, kind: "run" });
  const run = new Run(manifest, __dirname, { org, keep: false, headed: false, params: {} });
  return drive(
    run,
    async () => {
      await run.open();
      await run.step("Look for the writing run's records by its unique name", async () => {
        let left = 0;
        for (const q of orgCheckQueries(request)) left += (await run.snap(q.name, q.query)).length;
        run.data("Looked for", `${request.lookFor.map((l) => `${l.sobject}.${l.field} ${l.equals !== undefined ? `= ${l.equals}` : `starts with ${l.startsWith}`}`).join(" · ")}; created since ${request.since} (the stage's start less ${ORG_CHECK_CLOCK_SLACK_MS / 1000} s)${request.by ? ` by ${request.by}` : ", by anyone"}`);
        run.check(ORG_CHECK_NAME, { expected: 0, actual: left, source: "the kit deletes by ledger Id every record a run made; the queries above are the org's answer" });
      });
    },
    { release: () => slot.release() },
  );
};

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`\n✗ ${(e as Error).message}\n`);
    process.exit(2);
  },
);
