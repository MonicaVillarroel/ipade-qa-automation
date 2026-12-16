// ══════════════════════════════════════════════════════════
// ── cleanup — remove what a run left behind, by recorded Id ─
// ══════════════════════════════════════════════════════════
//
//   npm run cleanup -- custom/<client>/org/<org>.json            # list what is outstanding
//   npm run cleanup -- …/org.json --run 20260729-132143-fce40b        # remove that run
//   npm run cleanup -- …/org.json --all                              # remove every open run
//
// ONE run id per `--run`, and a session per run: a run's ledger is scoped to its id, so `cleanupRun` acts on
// exactly the records that run recorded and cannot reach another run's. Selecting several runs at once, or a
// sweep's kept children by the sweep's id, is not offered: a cleanup door that selects records by anything but
// "the run a person named" or "every OPEN run" is a decision this tool has not taken yet.
//
// This existed as a gap until a run actually crashed: a failed verification left six records with a
// perfect ledger trail and no command able to act on it. Recovery that requires hand-written SOQL is
// recovery nobody performs.
//
// ── It deletes ONLY what the ledger recorded creating ──
//
// No prefix, no name matching, no inference (HARVEST #33). On a `clientFacing` org a prefix sweep is
// banned outright, so this is the only cleanup path there is — which is the position to be in.
//
// ── Listing is the default; deleting takes a flag ──
//
// An open ledger entry can mean two very different things: a crashed run, or a run that is still
// executing in another process. Deleting by default would let one command take out a live run's
// records. So bare invocation REPORTS, `--run`/`--all` acts. That asymmetry is the origin's rule
// too: an open-ended delete says so out loud.
//
// And the two are no longer told apart by guesswork: a running run holds a LEASE beside the ledger
// (`RunLease`), and a run whose lease names a live process is listed as `running` and refused by both
// `--run` and `--all`. A lease whose process is dead is a crash, and the run is cleanable.
//
// ── The same cleanup the run itself performs ──
//
// `cleanupRun` adopts what the platform created (from the rules each step wrote to the ledger), then
// deletes by recorded Id. So a recovery after a crash finds the DocumentGenerationProcess a Quote left
// behind exactly as the run's own cleanup would have.
//
// Retained runs (`--keep`) are listed separately and are NOT touched by `--all`: they were kept on
// purpose, and "clean everything" must not mean "discard the thing someone deliberately preserved".
// Removing one is `--run <id>` — explicit, by name.
//
// ── As whom ──
//
// The policy's cleanup persona — the role allowed to delete — or the org's own alias when the engagement
// declares none, which is how this ran before personas existed. Never the policy's DEFAULT role: that is
// the persona under test, and it is typically the one that cannot delete what a run created.

import { dirname } from "node:path";
import { engagementPaths } from "@rlm/contracts";
import {
  cleanupOrder,
  cleanupRequestError,
  confirmLeasedTargets,
  DEFAULT_PERSONA_ID,
  IdentityMismatchError,
  liveLeases,
  loadEnvFile,
  loadOrgProfile,
  openAs,
  PersonaRefusedError,
  readOpenRuns,
  RecoveryLedger,
  retainedRuns,
  RunLease,
  selectCleanupTargets,
  transientOf,
  TransportTimeoutError,
  TRANSIENT_RETRY_DELAYS_MS,
} from "@rlm/infra";
import { CleanupIncompleteError, cleanupRun, WriteSession } from "@rlm/runtime";
import { loadEngagementPorts } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("cleanup");

// `cleanup --run` with no id silently became report-only and told the operator about a default they
// had not taken — on the one command whose job is deleting records. A value-flag without a value is
// a refusal now.
const SPEC = {
  usage:
    "npm run cleanup -- custom/<client>/org/<org>.json [--run <runId> | --all]",
  value: ["run"],
  boolean: ["all", "keep"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const wantedRuns = args.list("run");
if (wantedRuns && wantedRuns.length > 1) {
  console.error(`\n✗ --run takes ONE run id (${wantedRuns.length} were given). Nothing was deleted.\n   ${SPEC.usage}\n`);
  process.exit(2);
}
const request = {
  all: args.has("all"),
  ...(wantedRuns ? { runs: wantedRuns } : {}),
};

/**
 * Opening the cleanup identity failed for a reason a second try can fix — the network, the CLI's own token read
 * timing out. Measured: one run was refused on the first open and cleaned on the next. An identity that does not
 * match, an org that is not this one, a missing sign-in: never retried, those are answers.
 */
function transientOpen(e: unknown): boolean {
  if (e instanceof PersonaRefusedError || e instanceof IdentityMismatchError) return false;
  if (transientOf(e) || e instanceof TransportTimeoutError) return true;
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed/i.test((e as Error)?.message ?? "");
}

async function openWithRetry<T>(open: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await open();
    } catch (e) {
      if (!transientOpen(e) || attempt > TRANSIENT_RETRY_DELAYS_MS.length) throw e;
      const wait = TRANSIENT_RETRY_DELAYS_MS[attempt - 1]!;
      console.log(`   opening the cleanup identity failed (${(e as Error).message.split("\n")[0]}) — retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

async function main() {
  const invalid = cleanupRequestError(request);
  if (invalid) {
    console.error(`\n✗ ${invalid}. Nothing was deleted.\n   ${SPEC.usage}\n`);
    process.exit(2);
  }
  const profile = loadOrgProfile(configPath!);
  const paths = engagementPaths(dirname(dirname(configPath!)));
  const file = paths.ledgerFile(profile.org);

  const open = readOpenRuns(file);
  const retained = retainedRuns(file);
  const running = liveLeases(file);
  const acting = request.all || request.runs;

  console.log(`\n── cleanup · org "${profile.org}" · ledger ${file} ──\n`);

  if (!open.size && !retained.size) {
    console.log("nothing outstanding — every run finished and cleaned up after itself.\n");
    return;
  }

  // The full listing when only listing; one summary line when acting — a sweep of hundreds of runs is not a screen.
  if (!acting) {
    for (const [runId, records] of open) {
      const live = running.get(runId);
      console.log(
        live
          ? `running ${runId}  ${records.length} record(s) — process ${live.pid} on ${live.host} since ${live.startedAt}`
          : `open   ${runId}  ${records.length} record(s)`,
      );
      for (const r of records) console.log(`         ${r.sobject.padEnd(24)} ${r.id}  ${r.fields["Name"] ?? ""}`);
    }
    for (const [runId, reason] of retained) console.log(`kept   ${runId}  on purpose — ${reason}`);
    console.log(
      "\nnothing deleted. This command REPORTS by default: an open entry can also be a run that is " +
        "still executing in another process.\n  --run <runId> to remove one · --all (every open run, never a kept one)\n",
    );
    return;
  }
  console.log(`outstanding  ${open.size} open · ${retained.size} kept · ${running.size} running in another process`);

  const selected = selectCleanupTargets({ open, retained, live: running }, request);
  for (const runId of selected.unknown) {
    console.error(`${runId}: nothing recorded under that id — run without flags to list what is outstanding.`);
    process.exitCode = 1;
  }
  for (const runId of selected.running) {
    console.error(`${runId}: skipped — still executing (process ${running.get(runId)!.pid} on ${running.get(runId)!.host}).`);
    process.exitCode = 1;
  }
  if (!selected.targets.length) {
    console.log("\nnothing to clean.\n");
    return;
  }

  // Leases FIRST, before anything opens or writes: a run that started under one of these ids meanwhile is
  // refused, and two cleanups of one run cannot interleave. Then the selection is asked again under the lease —
  // a run another cleanup finished between the read above and now is not acted on.
  const leases = new Map<string, RunLease>();
  try {
    for (const runId of selected.targets) {
      try {
        leases.set(runId, RunLease.acquire(file, runId));
      } catch (e) {
        console.error(`${runId}: skipped — ${(e as Error).message}`);
        process.exitCode = 1;
      }
    }
    // The mode's own rules again, against the ledger as it is under the lease: `--all` must not take a run
    // another process kept meanwhile, a sweep child already finalized has nothing left.
    const confirmed = new Set(
      confirmLeasedTargets({ open: readOpenRuns(file), retained: retainedRuns(file), live: liveLeases(file) }, request, leases.keys()),
    );
    const targets = [...leases.keys()].filter((runId) => {
      const ok = confirmed.has(runId) && cleanupOrder(file, runId).length > 0;
      if (!ok) console.log(`${runId}: not cleaned — its state changed before the lease (finished, or kept on purpose meanwhile).`);
      return ok;
    });
    if (!targets.length) return;

    const ports = await loadEngagementPorts(paths.root, (m) => console.log(`   (${m})`));
    const { conn, line } = await openWithRetry(() => openAs(profile, ports, { requested: ports?.personas?.cleanup ?? DEFAULT_PERSONA_ID }));
    console.log(`as     ${line}`);
    console.log(`clean  ${targets.length} run(s)\n`);

    const started = Date.now();
    let finalised = 0;
    let deleted = 0;
    let gone = 0;
    let left = 0;
    for (const runId of targets) {
      // A session per run: its ledger is scoped to that runId, so `cleanupRun` acts on exactly the records
      // that run recorded and cannot reach another run's. No `adoptions` option: a later cleanup looks
      // nothing up — it deletes the Ids the trail holds.
      const session = await openWithRetry(() => WriteSession.open({ conn, ledger: new RecoveryLedger(file, runId, profile.org) }));
      try {
        const summary = await cleanupRun(session, runId);
        deleted += summary.deleted.length;
        gone += summary.alreadyGone.length;
        console.log(`${runId}: deleted ${summary.deleted.length}${summary.alreadyGone.length ? ` · already gone ${summary.alreadyGone.length}` : ""} · finalised`);
        for (const d of summary.deleted) console.log(`   ✓ ${d.sobject.padEnd(24)} ${d.id}  ${d.name ?? ""}`);
        // The trail is dropped only now that the records are actually gone. `evenIfRetained`: a kept run keeps
        // its marker by design, and this is the caller that knows the data behind it no longer exists.
        new RecoveryLedger(file, runId, profile.org).finalize({ evenIfRetained: true });
        finalised++;
      } catch (e) {
        process.exitCode = 1;
        if (e instanceof CleanupIncompleteError) {
          const summary = e.summary;
          deleted += summary.deleted.length;
          gone += summary.alreadyGone.length;
          left += summary.failed.length;
          console.log(`${runId}: deleted ${summary.deleted.length} · ${summary.failed.length} LEFT — trail kept`);
          for (const f of summary.failed) console.log(`   ✗ ${f.sobject.padEnd(24)} ${f.id}  ${f.error}`);
        } else {
          console.error(`${runId}: ${(e as Error).message}`);
          console.error("   the ledger trail is KEPT so the remaining records stay deletable.");
        }
      }
    }
    console.log(
      `\ntotal  ${targets.length} run(s) · ${finalised} finalised · ${targets.length - finalised} kept with records left · ` +
        `deleted ${deleted} · already gone ${gone} · left ${left} · ${Math.round((Date.now() - started) / 1000)}s\n`,
    );
  } finally {
    for (const lease of leases.values()) lease.release();
  }
}

main().catch((e) => {
  if (e instanceof PersonaRefusedError || e instanceof IdentityMismatchError) {
    // Raised before any delete: the ledger is untouched and every outstanding run is still listed above.
    console.error(`\n✗ refused — nothing was deleted.\n   ${e.message}\n`);
    process.exit(1);
  }
  console.error(`\ncleanup failed: ${(e as Error).message}\n`);
  process.exit(1);
});
