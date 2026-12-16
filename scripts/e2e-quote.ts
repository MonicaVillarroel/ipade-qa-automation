// ══════════════════════════════════════════════════════════
// ── e2e:quote — the standard path, steps 1..N, for real ────
// ══════════════════════════════════════════════════════════
//
//   npm run e2e:quote -- custom/<client>/org/<org>.json [--persona id] [--keep] [--dry-run]
//
// Account → Opportunity → Quote → location recipients, created in the org, verified by reading it
// back, then removed by recorded Id. It comes AFTER the single-record proof
// (`npm run write:verify`) on purpose: that one established that the safety chain holds; this one
// adds relationships on top of a foundation already tested.
//
// How far it goes depends on the SCENARIO, not on this file: declaring a `locationsFile` adds
// step 3. The closing line reports the steps that actually ran rather than a number typed into a
// string — a script that claims "steps 1–2" while doing three is the same kind of small
// dishonesty as a green PASS over axes nobody compared.
//
// `--keep` runs without cleanup and leaves the records in the org for inspection. That path is
// not a shortcut — it writes `retain(reason)` to the ledger, so the records stay precisely
// deletable later and the startup sweep will not mistake them for crash debris.
//
// `--dry-run` resolves everything from the org and prints exactly what WOULD be created,
// writing nothing. Every org fact it prints was read, not assumed — that is the output worth
// reading before a first run against a new org.
//
// `--persona <id>` runs as a role the engagement declares and the org config binds (no flag → the policy's
// default role); the run first asks the org whose token it holds and prints the answer as `0. identity`.
// Cleanup runs as the policy's cleanup persona, printed as `0. cleanup` — `openAs` (rlm-infra/connect/open-as.ts) says why.

import { dirname } from "node:path";
import { engagementPaths, stampId, type EngagementPorts } from "@rlm/contracts";
import {
  IdentityMismatchError,
  loadEnvFile,
  loadOrgProfile,
  openAs,
  PersonaRefusedError,
  runPersona,
  gitSha,
  runShortId,
} from "@rlm/infra";
// Login As, for an org whose personas are reached that way — the browser half lives in rlm-ui-test.
import { guardedLoginAs, processLocks } from "./lib/process-locks";
import { CleanupOrgMismatchError, defaultNamingPolicy } from "@rlm/runtime";
import { compareOptionsFrom, executeRun, formatChecks, ScenarioSpliceError } from "@rlm/run";
import { renderReportHtml } from "@rlm/report";
import { loadEngagementPorts, loadScenarioModule, ScenarioRefusedError } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";
import { runCommandFromFlags } from "./lib/commands";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
const log = startLogging("e2e-quote");

// `--products abc` used to return undefined SILENTLY, so the run used the scenario's own width
// rather than the one the operator typed. The shared parser refuses it, and refuses an unknown flag
// — `--dryrun` on a write path is the same hazard `write:verify` carried.
const SPEC = {
  usage:
    "npm run e2e:quote -- <org.json> [--persona id] [--scenario name] [--products N] [--steps 1,2] [--skip 3] " +
    "[--keep] [--dry-run]",
  value: ["persona", "scenario", "products", "steps", "skip"],
  boolean: ["keep", "dry-run"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
// What the flags MEAN is decided by the normalizer the HTTP door uses — `scripts/lib/commands.ts`.
const command = runCommandFromFlags(
  {
    persona: args.str("persona"),
    scenario: args.list("scenario")?.[0],
    steps: args.list("steps"),
    skip: args.list("skip"),
    products: args.num("products", { int: true, min: 1 }),
    keep: args.has("keep"),
    dryRun: args.has("dry-run"),
  },
  "API",
);

/** Random per run: a name must be unique across CONCURRENT runs (DATA-LAYOUT §5). */

/**
 * The engagement's ports and its scenarios, both found through the CONFIG PATH — a base script
 * that imports one client by name works for exactly that client.
 */
async function loadEngagement(root: string) {
  // Both loaders live in `lib/engagement.ts`: this script, `e2e-ui` and `serve` each carried an
  // identical copy of the ports loader, and five scripts carried diverging copies of the scenarios one.
  const ports: EngagementPorts | undefined = await loadEngagementPorts(root, (m) => console.log(`  (${m})`));
  // A broken scenarios module throws here rather than running base defaults; an absent one is the base's
  // standard steps, which are a complete scenario. Which one RUNS is `executeRun`'s to decide.
  const { scenarios } = await loadScenarioModule(root);
  return { ports, scenarios };
}

async function main() {
  const profile = loadOrgProfile(configPath!);
  const locks = processLocks(profile);
  const paths = engagementPaths(dirname(dirname(configPath!)));

  const now = new Date();
  const short = runShortId();
  const runId = stampId(now, short);

  const { ports, scenarios } = await loadEngagement(paths.root);
  if (scenarios.length > 1) {
    console.log(`   available   ${scenarios.map((sc) => sc.name).join(" · ")}   (--scenario <name>)`);
  }

  // ── Everything below is the CLI's whole job now ──
  //
  // The lifecycle — scenario, identity, the run — is `executeRun`'s, the same one the browser's API door
  // runs. What stays here is what a terminal owns and a route does not: reading flags, printing to a
  // console, and choosing an exit code.
  //
  // Ctrl-C is the CLI's stop button, so the stop control is wired to a SIGINT handler rather than being
  // left to the default kill. The default would abandon the run with records in the org; this way it
  // takes the same road a browser Stop takes — finish the current step, then teardown and cleanup — and a
  // run still waiting in line for the org's slot is cancelled there, having created nothing.
  let stopReason: string | null = null;
  const queueAbort = new AbortController();
  const onSigint = () => {
    if (stopReason) {
      // A second Ctrl-C means the user is done waiting. Say what that costs before obeying it.
      console.error("\n■ second interrupt — leaving now. Records created so far stay in the ledger " +
        `and are deletable by Id: ${paths.ledgerFile(profile.org)}`);
      process.exit(130);
    }
    stopReason = "interrupted with Ctrl-C";
    queueAbort.abort(stopReason);
    console.error("\n■ stopping after the current step, then cleaning up. Ctrl-C again to leave immediately.");
  };
  process.on("SIGINT", onSigint);

  const execution = await executeRun({
    command,
    profile,
    paths,
    scenarios,
    runId,
    now,
    runShort: short,
    // WHO, proven before anything else touches the org: the policy that declares the roles comes with the
    // engagement's ports, which is why they are loaded first.
    // ONE registry for the process: the run's slot and every Login-As switch go through it (`process-locks.ts`).
    open: (persona) => openAs(profile, ports, { loginAs: guardedLoginAs(locks, profile), ...(persona ? { requested: persona } : {}) }),
    locks,
    stop: { reason: () => stopReason, signal: queueAbort.signal },
    events: {
      log: (line) => console.log(line),
      identity: (opened) => {
        console.log(`0. identity   ${opened.line}`);
        console.log(`0. cleanup    ${opened.cleanupLine}`);
      },
    },
    naming: ports?.naming ?? defaultNamingPolicy,
    compare: compareOptionsFrom(ports).options,
    ...(ports ? { ports } : {}),
    persona: (opened) => runPersona(opened, ports?.personas),
    // Same two facts the UI door supplies: an empty Author and a guessed Auth phrase were defects on both.
    auth: "SF CLI (OAuth token)",
    logger: log,
    renderHtml: renderReportHtml,
    buildSha: gitSha(),
  });
  if (execution.outcome === "refused") {
    console.error(`\n✗ scenario error — nothing was created.\n   ${execution.message}\n`);
    process.exit(2);
  }
  if (execution.outcome === "stopped-queued") {
    console.error(`\n■ stopped while queued: ${execution.reason} — nothing was created.\n`);
    process.exit(130);
  }
  const result = execution.result;

  process.off("SIGINT", onSigint);

  // A failed run prints its checks as a table rather than only as one long error line.
  if (result.verdict === "FAILED" && result.checks.length) {
    console.error("");
    for (const line of formatChecks(result.checks)) console.error(`   ${line}`);
  }

  // ── Exit codes, which are the one thing only a CLI can decide ──
  //
  // The runner never calls `process.exit` — a route doing that would take the server down for every
  // user — so translating a verdict into a code happens here, once.
  if (result.verdict === "REFUSED") {
    console.error(`\n✗ refused — nothing was created.\n   ${result.refusal ?? ""}\n`);
    process.exit(1);
  }
  if (result.verdict === "INTERRUPTED") {
    // Exit 2 — "did not test what it was asked" — never 1: the org ended the browser session, which is
    // infrastructure, and a 1 here would put a product FAIL into whatever reads this code.
    console.error(`\n‼ e2e:quote interrupted: ${result.interruptedReason ?? ""}\n   The org ended the session mid-run — not a product fault. Anything created was cleaned up.\n`);
    process.exit(2);
  }
  if (result.verdict === "STOPPED") {
    console.error(`\n■ stopped: ${result.stoppedReason ?? ""} — anything created was cleaned up.\n`);
    process.exit(130); // the conventional code for "terminated by SIGINT"
  }
  if (result.verdict === "FAILED") {
    console.error(`\n✗ e2e:quote failed: ${result.error ?? "see the checks above"}`);
    console.error(
      "Anything created is recorded in the org's recovery ledger and is deletable by Id " +
        "(custom/<client>/recovery/<org>/ledger.jsonl).\n",
    );
    process.exit(1);
  }
  // `trailOpen` is not a failed flow — the steps passed and the trail did not close, which means
  // records may remain. It was `exit(1)` before and stays one: someone has to look.
  if (result.trailOpen) process.exit(1);
}

main().catch((e) => {
  if (e instanceof PersonaRefusedError || e instanceof IdentityMismatchError || e instanceof CleanupOrgMismatchError) {
    // Raised before the write gate opens, like a plan error: nothing exists to recover.
    console.error(`\n✗ refused — nothing was created.\n   ${e.message}\n`);
    process.exit(1);
  }
  if (e instanceof ScenarioSpliceError || e instanceof ScenarioRefusedError) {
    // A plan error costs nothing: it is raised before the write gate opens.
    console.error(`\n✗ scenario error — nothing was created.\n   ${e.message}\n`);
    process.exit(2);
  }
  console.error(`\ne2e:quote failed: ${(e as Error).message}`);
  console.error(
    "Anything created is recorded in the org's recovery ledger and is deletable by Id " +
      "(custom/<client>/recovery/<org>/ledger.jsonl).\n",
  );
  process.exit(1);
});
