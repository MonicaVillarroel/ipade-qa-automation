// ══════════════════════════════════════════════════════════
// ── discover — CLI over runDiscovery ───────────────────────
// ══════════════════════════════════════════════════════════
//
//   npm run discover -- custom/<client>/org/<org>.json [--probe-only] [--no-advance]
//
// Read-only from end to end. This file is deliberately thin: argument parsing, connection setup
// and PRINTING. Everything it would otherwise decide lives in `@rlm/run`, so the same run is
// available to the Express UI and to a test without going through a shell.

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { engagementPaths } from "@rlm/contracts";
import {
  ConnectionFactory,
  loadEnvFile,
  loadOrgProfile,
  OperationLocks,
  readApiHeadroom,
  gitSha,
} from "@rlm/infra";
import { discoveryPolicies, loadEngagementPorts } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { automationSummary, probeOrg, probeSummary, scopeFallbackLine, scopeFallbackOf } from "@rlm/discovery";
import { engagementAxes } from "@rlm/platform";
import { runDiscovery } from "@rlm/run";
import { parseArgs, required } from "./lib/args";
import { OrgUseRefusedError, assertOrgUsable } from "@rlm/infra";

loadEnvFile();

// As early as the entry point allows, because this installs the crash handlers too: an argument
// that refuses, or an org config that will not parse, are exactly the failures worth a line on disk.
const log = startLogging("discover");

// `--probeonly` used to be ignored, so a read-only probe silently became a full capture that
// advanced `current`. Both flags are declared now and anything else is refused.
const SPEC = {
  usage: "npm run discover -- custom/<client>/org/<org>.json [--probe-only] [--no-advance] [--no-automation]",
  boolean: ["probe-only", "no-advance", "no-automation"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const probeOnly = args.has("probe-only");

function toolVersion(): string {
  try {
    return (JSON.parse(readFileSync("package.json", "utf-8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

async function main() {
  const profile = loadOrgProfile(configPath!);
  const paths = engagementPaths(dirname(dirname(configPath!)));
  // `org` bound once here rather than passed per call: it is what makes one shared log file
  // answer "this org" without a directory per org.
  const orgLog = log.withFields({ org: profile.org });
  const conn = new ConnectionFactory(orgLog).get(profile).conn;

  // Before anything is read: what kind of org is this, by its own answer? Production is excluded entirely,
  // read-only work included; a trial org needs the person's own key in its config (base/rlm-infra/src/rules/org-use.mjs).
  // The org's Id is held against the config's first. A measurement that fails is a refusal, never a pass.
  let orgNo: string | null = null;
  try {
    await assertOrgUsable(conn, profile);
  } catch (e) {
    if (!(e instanceof OrgUseRefusedError)) throw e;
    orgNo = e.message;
  }
  if (orgNo) {
    console.error(`\n✗ discover REFUSED, nothing was read: ${orgNo}\n`);
    process.exit(1);
  }

  const version = await conn.apiVersion();
  const before = await readApiHeadroom(conn);
  console.log(
    `org "${profile.org}" · api v${version} · API headroom ` +
      `${before.remaining}/${before.max} (${Math.round((before.remaining / before.max) * 100)}%)\n`,
  );

  // The engagement's policies, or the base defaults with the fallback SAID rather than assumed.
  // Until this was wired, a ScopePolicy in `custom/{engagement}/index.ts` was loaded by nothing on
  // this path: discovery ran the base default and printed the strategy it had actually used, which
  // reads as agreement with a policy it never saw. Loaded before the probe, so `--probe-only` asks
  // about the engagement's own objects too (loading the ports registers them).
  const ports = await loadEngagementPorts(paths.root, (m) => console.log(`  (${m})`));
  const ownAxes = engagementAxes();
  if (ownAxes.length) console.log(`engagement axes: ${ownAxes.length} (${ownAxes.map((a) => a.object).join(", ")})`);

  // --probe-only stops before Phase 1 and writes nothing: a look at what the org has, with no
  // capture and no change to what anything else reads.
  if (probeOnly) {
    const probe = await probeOrg(conn, { skipHeadroomCheck: true });
    const tally = probeSummary(probe);
    console.log(
      `probe: LIVE ${tally.LIVE} · EMPTY ${tally.EMPTY} · ABSENT ${tally.ABSENT} · ` +
        `UNKNOWN ${tally.UNKNOWN} · ${tally.rows} rows\n`,
    );
    const rows = Object.entries(probe.axes).sort(
      (a, b) => (b[1].rowCount ?? -1) - (a[1].rowCount ?? -1) || a[0].localeCompare(b[0]),
    );
    for (const [axis, p] of rows) {
      const count = p.rowCount === null ? "" : String(p.rowCount);
      console.log(
        `  ${p.state.padEnd(7)} ${axis.padEnd(30)} ${p.object.padEnd(32)} ${count.padStart(6)}` +
          (p.state === "UNKNOWN" ? `\n     └─ ${p.reason}` : ""),
      );
    }
    const liveProbeOnly = Object.entries(probe.probeOnly).filter(([, p]) => p.state === "LIVE");
    if (liveProbeOnly.length) {
      console.log("\nprobe-only objects LIVE — functionality no axis covers yet:");
      for (const [object, p] of liveProbeOnly) console.log(`  ${object} (${p.rowCount} rows)`);
    }
    console.log("\n--probe-only: nothing written.");
    return;
  }

  const sha = gitSha();

  const policies = discoveryPolicies(ports);
  if (policies.scopePolicy) {
    const kinds = policies.scopePolicy.chain.map((s) => s.kind).join(" → ");
    console.log(`scope policy: engagement (${kinds || "empty chain"})`);
  }

  const run = await runDiscovery({
    profile,
    paths,
    conn,
    ...policies,
    now: new Date(),
    shortHash: (sha ?? "nogit").slice(0, 6),
    toolVersion: toolVersion(),
    ...(sha ? { gitSha: sha } : {}),
    locks: new OperationLocks(),
    advanceCurrent: !args.has("no-advance"),
    automation: !args.has("no-automation"),
    log: orgLog,
  });

  const tally = probeSummary(run.probe);
  console.log(
    `probe:   LIVE ${tally.LIVE} · EMPTY ${tally.EMPTY} · ABSENT ${tally.ABSENT} · UNKNOWN ${tally.UNKNOWN}`,
  );

  const objectCount = Object.keys(run.fields.objects).length;
  const fieldCount = Object.values(run.fields.objects).reduce(
    (n, o) => n + o.std.length + o.custom.length,
    0,
  );
  console.log(`fields:  ${objectCount} objects · ${fieldCount} fields captured`);
  for (const [axis, problems] of Object.entries(run.fields.unresolvedPaths)) {
    // A path the registry declared absent on this release is expected here: printed, never as a warning.
    const expected = new Set(run.fields.expectedAbsentPaths?.[axis] ?? []);
    const broken = problems.filter((p) => !expected.has(p.split(" — ")[0]!));
    const declared = problems.filter((p) => expected.has(p.split(" — ")[0]!));
    if (broken.length) {
      console.log(`  ⚠ ${axis}: ${broken.length} unresolved key path(s)`);
      for (const p of broken) console.log(`     └─ ${p}`);
    }
    if (declared.length) {
      console.log(`  · ${axis}: ${declared.length} key path(s) absent on this release, as declared`);
      for (const p of declared) console.log(`     └─ ${p}`);
    }
  }
  for (const [axis, lookups] of Object.entries(run.fields.uncomparedLookups)) {
    console.log(`  · ${axis}: required lookup compared by nothing — ${lookups.join(", ")}`);
  }

  console.log(
    `scope:   "${run.scope.strategy}" · ${run.scope.productCount} products · ` +
      `${run.scope.pbeCount} PBEs · covers all: ${run.scope.coversAllProducts}` +
      (run.scope.truncated ? " · TRUNCATED" : ""),
  );
  for (const [kind, why] of Object.entries(run.scope.fellThrough ?? {})) {
    console.log(`  · fell through ${kind}: ${why}`);
  }
  if (run.scope.missingCodes?.length) {
    console.log(`  ⚠ codes the policy named but this org lacks: ${run.scope.missingCodes.join(", ")}`);
  }

  const rowTotal = Object.values(run.catalog).reduce((n, r) => n + r.length, 0);
  console.log(`catalog: ${Object.keys(run.catalog).length} axes · ${rowTotal} rows`);
  for (const [axis, reason] of Object.entries(run.gaps)) console.log(`  ⚠ GAP ${axis}: ${reason}`);

  console.log(
    run.automation
      ? `automation: ${automationSummary(run.automation)} — captured, not compared`
      : "automation: skipped (--no-automation)",
  );

  if (run.keyWarnings.length) {
    console.log("\nkey health — settle these BEFORE freezing a baseline:");
    for (const w of run.keyWarnings) console.log(`  ⚠ ${w}`);
  } else {
    console.log("key health: every key resolved on every row, no collisions.");
  }

  console.log(`\ncapture ${run.captureId} → ${run.dir}  (${Math.round(run.durationMs / 1000)}s)`);
  // Reported from what the writer DID, not from the one condition the CLI could see. Branching on
  // integrity alone printed `current → <id>` under `--no-advance` as well, and `current` is how every
  // later compare finds a capture: the next comparison would have measured the previous one.
  if (run.integrity.length) {
    console.log(`  ⚠ ${run.integrity.length} integrity problem(s) — "current" NOT advanced:`);
    for (const p of run.integrity) console.log(`     └─ ${p}`);
  } else if (run.advanced) {
    console.log(`  current → ${run.captureId}`);
  } else {
    console.log(`  "current" NOT advanced (--no-advance) — it still points where it did before`);
  }

  // A per-ORG counter: other jobs move it, and it can rise mid-run. Reported as headroom, never
  // as a subtraction dressed up as "calls this run" — that arithmetic once printed a negative.
  const after = await readApiHeadroom(conn);
  console.log(`\nAPI headroom (shared org counter): ${after.remaining}/${after.max} left`);

  // The exit line. A capture whose scope fell back covers something else than the chain's first strategy
  // promised; said last and in capitals so it is the line a reader sees.
  const fallback = scopeFallbackOf(run.scope);
  if (fallback) console.log(`\n⚠ ${scopeFallbackLine(fallback)}`);
}

main().catch((e) => {
  console.error("discover failed:", (e as Error).message);
  process.exit(1);
});
