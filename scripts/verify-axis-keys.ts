// ══════════════════════════════════════════════════════════
// ── verify-axis-keys — do the registry's keys exist? ──────
// ══════════════════════════════════════════════════════════
//
// Read-only. Walks every axis and checks, against this org's `describe`, that every
// canonical-key and companion dot path resolves. Also reports REQUIRED lookups an axis
// compares with neither.
//
//   npm run keys:verify -- custom/<client>/org/<org>.json [--dump out.json]
//
// Why this is a gate and not a one-off: a dot path is written against a RELATIONSHIP name,
// which is not derivable from the field name — `ProductClassificationAttributeId` traverses as
// `ProductClassificationAttribute`, `ExternalDataSourceId` traverses as nothing at all. A wrong
// path does not fail loudly: `keyOf` renders the missing component as "" and the key silently
// becomes weaker than designed, which is the one failure mode a green run hides.
//
// The checking itself lives in `@rlm/discovery/fields` — Phase 1 records the same result into
// every capture, and one check implemented twice would eventually disagree with itself.
//
// ABSENT objects are an ANSWER, not a failure: some axes are registered precisely so the probe
// records ABSENT. Only paths on objects that EXIST can fail.

import { writeFileSync } from "node:fs";
import { Schema, uncomparedLookups, validateAxisPaths } from "@rlm/discovery";
import { ConnectionFactory, loadEnvFile, loadOrgProfile } from "@rlm/infra";
import { AXES, PROBE_ONLY_OBJECTS, selectPaths } from "@rlm/platform";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("keys-verify");

// `--dump --something` wrote a file called `--something`. One parser, one rule.
const SPEC = {
  usage: "npm run keys:verify -- custom/<client>/org/<org>.json [--dump out.json]",
  value: ["dump"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const dumpFile = args.str("dump");

async function main() {
  const profile = loadOrgProfile(configPath!);
  const conn = new ConnectionFactory().get(profile).conn;
  const schema = new Schema(conn);
  console.log(
    `verifying ${AXES.length} axes against "${profile.org}" (api v${await conn.apiVersion()})\n`,
  );

  const release = await conn.apiVersion();
  const problems: Array<{ axis: string; path: string; reason: string }> = [];
  const expected: Array<{ axis: string; path: string; reason: string }> = [];
  const gaps: Array<{ axis: string; field: string; points: string }> = [];
  const absent: string[] = [];
  let pathsChecked = 0;

  for (const axis of AXES) {
    const fields = await schema.of(axis.object);
    if (fields === "ABSENT") {
      absent.push(axis.object);
      console.log(
        `· ${axis.id.padEnd(30)} ${axis.object.padEnd(34)} ABSENT — registered on purpose`,
      );
      continue;
    }

    const found = await validateAxisPaths(schema, axis, release);
    // Two lists, never one. A path the registry DECLARED absent on this release is a known weakening
    // (the key really is shorter here) and not a defect — folding it into BROKEN makes the gate red on
    // every upgraded org, and a gate that is red by construction gets skipped as surely as a green one.
    for (const p of found) (p.expected ? expected : problems).push({ axis: axis.id, path: p.path, reason: p.reason });
    pathsChecked += selectPaths(axis).length;

    for (const l of await uncomparedLookups(schema, axis)) gaps.push({ axis: axis.id, ...l });

    const broken = found.filter((p) => !p.expected).length;
    const known = found.length - broken;
    console.log(
      `${broken ? "✗" : known ? "·" : "✓"} ${axis.id.padEnd(30)} ${axis.object.padEnd(34)} ` +
        `${selectPaths(axis).length} paths${broken ? `, ${broken} BROKEN` : ""}` +
        `${known ? `, ${known} not on this release` : ""}`,
    );
  }

  console.log(`\n${pathsChecked} paths checked at api v${release} · ${absent.length} axes ABSENT here`);

  if (expected.length) {
    // Reported, never hidden: the key IS weaker on this release, and a reader about to freeze a baseline
    // needs to know which component is missing from it — the same reason `keyHealth` keeps unresolved
    // paths rather than dropping them.
    console.log(`\n── ${expected.length} path(s) the registry declares ABSENT on api v${release} ──`);
    console.log("   (not a defect — the key is shorter here, and a baseline frozen now records that)");
    for (const p of expected) console.log(`  ${p.axis} · ${p.path}\n    └─ ${p.reason}`);
  }

  if (problems.length) {
    console.log(`\n── ${problems.length} BROKEN path(s) — the key is weaker than it reads ──`);
    for (const p of problems) console.log(`  ${p.axis} · ${p.path}\n    └─ ${p.reason}`);
  }

  if (gaps.length) {
    console.log(`\n── ${gaps.length} required lookup(s) compared by nothing ──`);
    console.log("   (declare a naturalFields dot path, or accept that a re-point is invisible)");
    for (const g of gaps) console.log(`  ${g.axis} · ${g.field} → ${g.points}`);
  }

  if (dumpFile) {
    writeFileSync(dumpFile, JSON.stringify({ org: profile.org, release, problems, expected, gaps, absent }, null, 2));
    console.log(`\ndumped → ${dumpFile}`);
  }

  console.log(
    `\n${PROBE_ONLY_OBJECTS.length} objects remain probe-only (state captured, rows not).`,
  );

  // Broken paths fail the gate; coverage gaps are reported for a decision, not enforced.
  process.exit(problems.length ? 1 : 0);
}

main().catch((e) => {
  console.error("verify-axis-keys failed:", (e as Error).message);
  process.exit(1);
});
