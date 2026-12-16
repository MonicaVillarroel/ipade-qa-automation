// ══════════════════════════════════════════════════════════
// ── write:verify — the whole safety chain, on ONE record ───
// ══════════════════════════════════════════════════════════
//
//   npm run write:verify -- custom/<client>/org/<org>.json [--persona id] [--dry-run]
//
// The FIRST outward-visible action this tool takes against an org, and deliberately the
// smallest one that exercises every link:
//
//   write gate (both halves) → create ONE Account → ledger append → read it back
//   → delete BY RECORDED ID → prove it is gone → prove the trail finalised
//
// ── Why one record and not the 13-step E2E flow ──
//
// If any link in that chain is wrong, this breaks on a single row whose Id is printed on
// screen, in an org someone runs client demos on. The same mistake inside a six-object chain
// breaks halfway through, with partial data whose provenance is exactly what the broken link
// was supposed to record. The cheap proof comes first.
//
// ── Why this is a GATE, not a one-off script ──
//
// It sits with `keys:verify` and `auth:verify`: org-connected, read-mostly, not part of
// `npm run verify` (which is offline), and the thing to run against EVERY new org before any
// test writes to it. It answers a question no offline test can — that this org accepts a
// create, reports an Id we can delete by, and actually deletes.
//
// The deletion is driven by the LEDGER FILE, not by the id held in a variable. That is the
// point: reading the id back off disk is what a post-crash sweep does, so proving it here
// proves the recovery path and not merely a happy-path round trip.
//
// ── As whom ──
//
// The chain a run uses: the record is created as the persona (`--persona`, else the policy's default
// role) and read back, the gate and the delete go through the cleanup identity — the policy's cleanup
// persona when one is declared, otherwise the org's own user. So a pass here proves the exact split a test
// run relies on — including that the two identities answer for one org.

import { updateSetupRecord } from "./lib/setup-record.mjs";
import { dirname, join } from "node:path";
import { engagementPaths, stampId, type EngagementPorts } from "@rlm/contracts";
import {
  evaluateWriteGate,
  IdentityMismatchError,
  loadEnvFile,
  loadOrgProfile,
  openAs,
  prefixSweepAllowed,
  readApiHeadroom,
  readDeleteReadiness,
  readOrgClassification,
  readOpenRuns,
  RunLease,
  RecoveryLedger,
  retainedRuns,
  assertApiHeadroom,
  PersonaRefusedError,
  gitSha,
  runShortId,
  sameUsername,
} from "@rlm/infra";
// Login As, for an org whose personas are reached that way — the browser half lives in rlm-ui-test.
import { guardedLoginAs, processLocks } from "./lib/process-locks";
import { cleanupRun, CleanupOrgMismatchError, defaultNamingPolicy, STANDARD_CLEANUP_OBJECTS, WriteSession } from "@rlm/runtime";
import { runWithCleanup } from "@rlm/run";
import { loadEngagementPorts } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("write-verify");

/**
 * The engagement's naming policy, through the ONE loader.
 *
 * A base script that names one client works for exactly that client, so the root arrives as a path —
 * but the LOADING of it was a third hand-written copy of `scripts/lib/engagement.ts`, including its
 * Windows `pathToFileURL` note verbatim. That module exists because the copies had already reached
 * four. Here it matters more than in a read-only gate: this script WRITES, and a silent fall back to
 * the base prefix puts records into a client org under a name the engagement did not choose.
 *
 * Falling back is still correct when the engagement simply declares no naming policy — adapters
 * override defaults, they do not fill blanks. What must not be silent is failing to LOAD one, and the
 * shared loader says so through `notify`.
 */
function namingFor(ports: EngagementPorts | undefined) {
  if (ports?.naming) return { naming: ports.naming, source: "engagement policy" };
  return { naming: defaultNamingPolicy, source: "base default" };
}

// Declared, not sniffed. This is the script where an unrecognised flag cost the most: `--dryrun`
// was ignored, so the flag whose entire purpose is to write nothing created an Account in a
// client-facing org. `scripts/lib/args.ts` refuses what it cannot name.
const SPEC = {
  usage: "npm run write:verify -- custom/<client>/org/<org>.json [--persona id] [--dry-run]",
  value: ["persona"],
  boolean: ["dry-run"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const dryRun = args.has("dry-run");

/** The object this proves the chain on: the root of every E2E chain, and the cheapest row. */
const SUBJECT = "Account";

/**
 * The run's short id — RANDOM, not the git sha.
 *
 * It was the git sha, and that was wrong for the one job this token has: two runs started
 * together on the same commit produced the SAME token, so the same `{prefix}_{kind}_{MMDD_HHMM}`
 * name — precisely the concurrent-run collision `runShort` exists to prevent (DATA-LAYOUT §5).
 * A build identifier cannot distinguish two runs of that build.
 *
 * The commit still matters for provenance; it is printed and logged, not folded into an id.
 */
/**
 * That this command PASSED on this org, written where `npm run setup:state` reads it: the engagement's
 * `state/setup.json` (not in git). `writesAllowed` in a config says a person allowed writes; only this says the
 * safety chain was then proven on a record.
 */
function recordWriteVerified(config: string, org: string): void {
  try {
    // Atomic, and never over a record that cannot be read (scripts/lib/setup-record.mjs).
    updateSetupRecord(join(dirname(dirname(config)), "state", "setup.json"), org, { writeVerifiedAt: new Date().toISOString() });
  } catch (e) {
    // The verification itself stands; that it could not be recorded is said, because set-up will ask for it again.
    console.log(`   (this success could not be recorded for set-up: ${(e as Error).message.split("\n")[0]})`);
  }
}

async function main() {
  const profile = loadOrgProfile(configPath!);
  const paths = engagementPaths(dirname(dirname(configPath!)));
  const ports = await loadEngagementPorts(paths.root, (m) => console.log(`   (${m})`));
  const persona = args.str("persona");
  // ONE registry for the process: the data lock below and every Login-As switch go through it (`process-locks.ts`).
  const locks = processLocks(profile);
  const { conn, line, cleanup, cleanupLine, identity } = await openAs(profile, ports, { loginAs: guardedLoginAs(locks, profile), ...(persona ? { requested: persona } : {}) });
  // Every step that answers the gate or removes the record goes through this one.
  const cleanupConn = cleanup?.conn ?? conn;

  const now = new Date();
  // One token in BOTH the runId and the record name, so a record found in the org can be traced
  // back to the run that made it without consulting anything.
  const short = runShortId();
  const runId = stampId(now, short);
  const sha = gitSha();
  const { naming, source: namingSource } = namingFor(ports);
  // `method: "API"` is a fact here rather than a default: this gate drives the org over REST, and
  // the name is what a human sees on the one Account it creates and deletes.
  const plannedName = naming.testDataName({
    kind: SUBJECT,
    method: "API",
    scenario: "write-verify",
    now,
    runShort: short,
  });

  console.log(
    `\n── write:verify · org "${profile.org}" · run ${runId}` +
      `${sha ? ` · build ${sha.slice(0, 7)}` : ""} ──\n`,
  );
  console.log(`0. identity   ${line}`);
  console.log(`0. cleanup    ${cleanupLine}`);

  // ── 1. the org, and the budget ──
  const version = await conn.apiVersion();
  const before = await assertApiHeadroom(conn);
  console.log(
    `1. org        api v${version} · API headroom ${before.remaining}/${before.max} ` +
      `(${Math.round(before.ratio * 100)}%)`,
  );

  // ── 2. the write gate, both halves, BEFORE anything is created ──
  const classification = await readOrgClassification(cleanupConn);
  const verdict = evaluateWriteGate(profile, classification);
  console.log(
    `2. org facts  "${classification.name}" · IsSandbox ${classification.isSandbox} · ` +
      `${classification.organizationType} · trial expires ${classification.trialExpirationDate ?? "never"}`,
  );
  if (!verdict.allowed) {
    console.error(`\n✗ write gate REFUSED — nothing was created.\n   ${verdict.refusal}\n`);
    process.exit(1);
  }
  console.log(`   write gate PASSED — ${verdict.because}`);
  console.log(
    `   clientFacing ${profile.clientFacing === true} → prefix sweeps ` +
      `${prefixSweepAllowed(profile) ? "ALLOWED" : "BANNED (deletion by recorded Id only)"}`,
  );

  // ── 2b. can this user DELETE what a run will create? — before anything exists ──
  //
  // The gate says writing is allowed; it does not say the records can be removed again. An object this
  // user cannot delete would be left in the org by every run, so it refuses here, before the first create.
  // A before-delete trigger may refuse and may not — it is named, and the Account step below proves the
  // one object this command can prove. Read-only, so it runs under --dry-run too.
  // As the CLEANUP identity — the user that will delete — not the persona that creates: a seller who cannot
  // delete a Quote is the ordinary case, and an admin cleaning up after them is the design.
  const readiness = await readDeleteReadiness(cleanupConn, STANDARD_CLEANUP_OBJECTS);
  const mark = (o: (typeof readiness.objects)[number]) =>
    o.deletable === null ? `${o.sobject} (absent)` : `${o.sobject} ${o.deletable ? "✓" : "✗"}`;
  console.log(`   delete      ${readiness.objects.map(mark).join(" · ")}`);
  console.log("               (the standard chain's objects; an engagement's custom steps may write more)");
  for (const o of readiness.objects.filter((x) => x.beforeDeleteTriggers.length)) {
    console.log(`   ⚠ trigger   ${o.sobject}: ${o.beforeDeleteTriggers.join(", ")} runs before delete — it may refuse`);
  }
  if (readiness.triggersUnread) {
    console.log(`   ⚠ triggers  could not be read (${readiness.triggersUnread}) — before-delete guards are UNKNOWN`);
  }
  if (readiness.notDeletable.length) {
    console.error(
      `\n✗ REFUSED — this user cannot delete: ${readiness.notDeletable.join(", ")}. Nothing was created.\n` +
        "   Every run would leave those records in the org. Grant Delete on them to the user the org is\n" +
        "   logged in as (profile or permission set), then run this again.\n",
    );
    process.exit(1);
  }

  // ── 3. exactly what would be written ──
  const fields: Record<string, unknown> = { Name: plannedName };
  console.log(`3. payload    POST /sobjects/${SUBJECT}  ${JSON.stringify(fields)}`);
  console.log(`   naming      "${naming.testDataPrefix}" prefix, from the ${namingSource}`);
  console.log(`   ledger      ${paths.ledgerFile(profile.org)}`);

  if (dryRun) {
    console.log("\n--dry-run: the gate was evaluated and NOTHING was written.\n");
    return;
  }

  // ── 4. the run: create → verify → delete by recorded Id ──
  const ledger = new RecoveryLedger(paths.ledgerFile(profile.org), runId, profile.org);
  const session = await WriteSession.open({ conn, ...(cleanup ? { cleanupConn } : {}), ledger });
  const lock = locks.acquire({ org: profile.org, plane: "data", type: "write-verify" });
  // The same cross-process marker a real run holds, so `npm run cleanup --all` elsewhere skips this one.
  const lease = RunLease.acquire(ledger.file, runId);

  let ledgerHeldItDuringTheRun = false;
  let summaryLine = "";

  try {
    const outcome = await runWithCleanup({
      ledger,
      create: async () => {
        const id = await session.create(SUBJECT, fields, { Name: plannedName });
        console.log(`4. created    ${SUBJECT} ${id}  "${plannedName}"`);
        return { id };
      },

      test: async ({ id }: { id: string }) => {
        // (a) the append-on-create invariant, checked ON DISK while the record still exists.
        // A crash at this exact point is the case the ledger exists for, so this is the only
        // place the guarantee can honestly be tested against a live org.
        const recorded = readOpenRuns(ledger.file).get(runId) ?? [];
        ledgerHeldItDuringTheRun = recorded.some((r) => r.id === id && r.sobject === SUBJECT);
        console.log(
          `5. ledger     ${ledgerHeldItDuringTheRun ? "holds" : "DOES NOT HOLD"} ${SUBJECT} ${id}` +
            ` — a crash here would be recoverable: ${ledgerHeldItDuringTheRun}`,
        );

        // (b) the org agrees the record is there, and carries the name we chose.
        const row = await session.readBack<{ Id: string; Name: string; CreatedById: string }>(SUBJECT, id, ["Name", "CreatedById"]);
        console.log(`6. read back  ${row ? `Name "${row.Name}"` : "NOT FOUND"}`);
        if (!row || row.Name !== plannedName) {
          throw new Error(`read-back mismatch: expected "${plannedName}", got ${JSON.stringify({ Name: row?.Name })}`);
        }

        // (c) WHO the org says created it — before it is deleted, because afterwards nobody can ask. A create that
        // succeeded proves the write path; only CreatedById proves it ran as the identity the run claims (a persona
        // reached with Login As, for one), not as whoever happened to hold a token.
        const author = (await session.queryRows<{ Username: string }>(`SELECT Username FROM User WHERE Id = '${row.CreatedById}'`))[0]?.Username;
        const authorOk = identity.verified ? !!author && sameUsername(author, identity.username) : undefined;
        console.log(
          `6b. author    ${author ?? row.CreatedById}` +
            (authorOk === undefined ? " — the acting identity is not verified, so this is not compared" : authorOk ? " — the acting identity ✓" : " — NOT the acting identity"),
        );
        if (authorOk === false) {
          throw new Error(`the record was created by ${author ?? row.CreatedById}, not by the acting identity ${identity.verified ? identity.username : "?"}`);
        }
        return id;
      },

      cleanup: async () => {
        // Driven by the FILE, not by the id above — this is the sweep's own code path.
        const summary = await cleanupRun(session.cleanup);
        summaryLine =
          `deleted ${summary.deleted.map((d) => `${d.sobject} ${d.id} ("${d.name ?? "?"}")`).join(", ")}` +
          (summary.alreadyGone.length ? ` · already gone ${summary.alreadyGone.length}` : "");
        console.log(`7. cleanup    ${summaryLine}`);
      },

      shouldCleanup: () => true,
    });

    // ── 5. the assertions that make this a gate rather than a demo ──
    //
    // `presence`, not `readBack`: a REST DELETE is a SOFT delete, and a row in the Recycle Bin
    // answers 404 exactly like one that never existed. Asserting through readBack would let
    // this gate print "gone" for a record still recoverable and still visible to anyone who
    // opens the Recycle Bin — true enough to pass, and larger than the fact.
    const presence = await session.cleanup.presence(SUBJECT, outcome.result);
    const gone = presence !== "present";
    const openRuns = readOpenRuns(ledger.file).get(runId);
    const retained = retainedRuns(ledger.file).get(runId);

    console.log(
      `8. gone?      ${
        presence === "recycle-bin"
          ? "not visible to any query — soft-deleted, in the Recycle Bin (recoverable ~15 days)"
          : presence === "absent"
            ? "absent — not even in the Recycle Bin"
            : "NO — the record survived"
      }`,
    );
    console.log(
      `9. trail      ${openRuns ? `${openRuns.length} line(s) STILL OPEN` : "finalised"}` +
        (retained ? ` · retained: ${retained}` : ""),
    );

    // The platform's own reason, printed. It was not, and the first real run on an org with a delete guard
    // (a trigger refusing Account deletes to anyone without one permission set) said only "cleanup did not
    // report success" — the cause had to be dug out through `npm run cleanup`.
    if (!outcome.cleanedUp) console.log(`7. cleanup    FAILED — ${outcome.cleanupError ?? "no reason returned"}`);

    const problems: string[] = [];
    if (!ledgerHeldItDuringTheRun) problems.push("the ledger did not hold the id during the run");
    if (!outcome.cleanedUp) problems.push(`cleanup did not succeed: ${outcome.cleanupError ?? "no reason returned"}`);
    if (!gone) problems.push("the record is still live in the org");
    if (openRuns) problems.push("the ledger trail was not finalised");

    if (problems.length) {
      console.error(`\n✗ write:verify FAILED\n${problems.map((p) => `   · ${p}`).join("\n")}\n`);
      process.exit(1);
    }

    const after = await readApiHeadroom(conn);
    recordWriteVerified(configPath!, profile.org);
    console.log(
      `\n✓ write:verify PASSED — the full chain works on this org:\n` +
        `   gate (both halves) → create → append-on-create → read back → delete by recorded Id\n` +
        `   → ${presence === "absent" ? "record absent" : "record soft-deleted"} → trail finalised.\n` +
        `   Nothing live remains${presence === "recycle-bin" ? "; the row is in the Recycle Bin" : ""}.\n` +
        `   API headroom now ${after.remaining}/${after.max}\n`,
    );
  } finally {
    lease.release();
    lock.release();
  }
}

main().catch((e) => {
  if (e instanceof PersonaRefusedError || e instanceof IdentityMismatchError || e instanceof CleanupOrgMismatchError) {
    // Raised before the gate opens: there is nothing to recover, and saying otherwise sends someone hunting.
    console.error(`\n✗ refused — nothing was created.\n   ${e.message}\n`);
    process.exit(1);
  }
  // A failure here may have left a record. Say so, and say where its Id is written down —
  // "it failed" without the recovery path is how an orphan becomes permanent.
  console.error(`\nwrite:verify failed: ${(e as Error).message}`);
  console.error(
    "If a record was created, its Id is in the recovery ledger for this org " +
      "(custom/<client>/recovery/<org>/ledger.jsonl) and is deletable by Id.\n",
  );
  process.exit(1);
});
