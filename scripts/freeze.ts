// ══════════════════════════════════════════════════════════
// ── freeze — promote a capture to a baseline ───────────────
// ══════════════════════════════════════════════════════════
//
//   npm run freeze -- <org.json> --label <kebab-case> [--capture <id>] [--by <name>]
//                     [--replace] [--force]
//   npm run freeze -- <org.json> --label <kebab-case> --from-run <sweep runId> [--by …] [--replace] [--force]
//
// Two KINDS of baseline, one door each, and the flag that picks the door is the flag that names the
// SOURCE — `--from-run` means priced. The kind is DERIVED rather than declared: a `--kind` flag
// could be made to contradict the data it was pointed at, and then the path would say one thing
// while the file said another.
//
//   catalog  ← a capture. Discovery only reads.               `fromCapture`
//   priced   ← a sweep.   It created quotes and priced them.  `fromRun`
//
// Promotion is an explicit approved act, never a side effect of a run (DATA-LAYOUT §2). This
// script exists so that act has one door, with the refusals attached to it:
//
//   • a capture that contradicts ITSELF is not frozen — the contradiction becomes the etalon,
//     and every later run then measures against a known-wrong truth
//   • a capture whose KEYS are weak is not frozen — Id fallbacks bake in an identity no data
//     re-seed survives, and a key collision silently merges two rows into one forever
//   • an existing baseline is not overwritten — an etalon is an approved artifact, and losing
//     it silently means losing the only thing a comparison was ever measured against
//
// Every refusal is overridable, deliberately and by name. The point is that overriding is a
// decision someone made, not something that happened.

import { dirname } from "node:path";
import { engagementPaths } from "@rlm/contracts";
import { loadOrgProfile, gitSha } from "@rlm/infra";
// One archive implementation and one freeze decision PER KIND, all three in `rlm-run`, so the browser
// door cannot drift from this one. What is left here is presentation and exit codes.
import { freezeCatalog, freezePricedFromRun } from "@rlm/run";
import { parseArgs, required } from "./lib/args";
import { startLogging } from "./lib/logging";

// Every other `.ts` entry point opens with this and says why: a refusal and a bad config are exactly
// the failures worth a line on disk, and it installs the crash handlers too. This file was the only
// one without it — on the one command the header calls an explicit approved act.
startLogging("freeze");

// `freeze --label --replace` wrote a baseline literally named `--replace`, with `replace` still
// true: the local reader took the next token whatever it was. The shared parser refuses a value
// that is another flag, which is the whole of that defect.
const SPEC = {
  usage:
    "npm run freeze -- <org.json> --label <kebab-case> [--capture <id>] [--from-run <runId>] " +
    "[--kind catalog|priced] [--by <name>] [--replace] [--force]",
  value: ["label", "capture", "from-run", "kind", "by"],
  boolean: ["replace", "force"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const flag = (name: string): string | undefined => args.str(name);
const has = (name: string) => args.has(name);

function main() {
  const profile = loadOrgProfile(configPath!);
  const paths = engagementPaths(dirname(dirname(configPath!)));
  const label = flag("label");
  if (!label) {
    console.error(
      "--label <kebab-case> is required. There is deliberately no default: the LABEL is what says\n" +
        "whether a baseline is an etalon or a snapshot of an unfinished catalog, and a baseline\n" +
        "called \"default\" invites everyone after you to treat it as the truth.",
    );
    process.exit(2);
  }
  const frozenBy = flag("by") ?? process.env["USER"] ?? "unknown";
  const force = has("force");

  const fromRun = flag("from-run");
  if (fromRun) return freezePriced({ profile, paths, label, frozenBy, force, fromRun });

  // ── The DECISION is `freezeCatalog` in `rlm-run`; this script owns only presentation ──
  //
  // Every refusal below comes back as a value from one implementation, which is the point: the browser
  // door calls the same function, so the two cannot come to disagree about what is safe to freeze. What
  // stays here is the printing and the exit codes — a CLI's own contract with whoever runs it.
  const result = freezeCatalog({
    paths,
    org: profile.org,
    label,
    frozenBy,
    ...(flag("capture") ? { captureId: flag("capture")! } : {}),
    replace: has("replace"),
    force,
  });

  if (!result.ok) {
    if (result.blockers?.length) {
      console.log("\n── freeze blockers ──");
      for (const b of result.blockers) console.log(`  ⚠ ${b}`);
      console.error(`\n${result.message} Pass --force with a reason you can defend.`);
    } else {
      console.error(
        `\n${result.message}` +
          (result.refusal === "label-taken" ? " Pass --replace if replacing it is the intent." : ""),
      );
    }
    // The same split the priced door below uses, and the comment there always claimed this one already
    // did: 2 for "you pointed me at the wrong thing", 1 for "I refuse to do this". A bad `--capture` id
    // exited 1 here while a bad `--from-run` exited 2 there, for the same class of mistake.
    process.exit(result.refusal === "no-capture" ? 2 : 1);
  }

  if (result.forced.length) {
    console.log("\n── freeze blockers, OVERRIDDEN by --force ──");
    for (const b of result.forced) console.log(`  ⚠ ${b}`);
    console.log("\nThe blockers above are now part of the etalon.");
  }
  if (result.archived) console.log(`   archived the previous etalon → ${result.archived}`);
  console.log(`\nfrozen "${result.label}" → ${result.file}`);
  console.log(`  from capture ${result.fromCapture} · by ${frozenBy} · at ${result.frozenAt}`);
  console.log(`  ${result.axes} axes · ${result.rows} rows (sorted by key)`);
  console.log(`  fingerprint: ${JSON.stringify(result.fingerprint)}`);
  console.log(`  git ${gitSha()?.slice(0, 7) ?? "n/a"}`);
}

// ══════════════════════════════════════════════════════════
// ── The priced door ───────────────────────────────────────
// ══════════════════════════════════════════════════════════
//
// The DECISION is `freezePricedFromRun` in `rlm-run`, for the reason the catalog door already gives:
// while it lived here as a local function, the browser's "Collect baseline" had no way to reach it, and
// a button built without it would promote by hand. A thinner etalon still compares GREEN against
// itself, so that disagreement would never surface as a failure — only as coverage nobody notices is
// gone. What stays in this script is printing and exit codes.

function freezePriced(o: {
  profile: { org: string };
  paths: ReturnType<typeof engagementPaths>;
  label: string;
  frozenBy: string;
  force: boolean;
  fromRun: string;
}) {
  const result = freezePricedFromRun({
    paths: o.paths,
    org: o.profile.org,
    label: o.label,
    frozenBy: o.frozenBy,
    fromRun: o.fromRun,
    replace: has("replace"),
    force: o.force,
  });

  if (!result.ok) {
    if (result.blockers?.length) {
      console.log("\n── freeze blockers ──");
      for (const b of result.blockers) console.log(`  ⚠ ${b}`);
      console.error(`\n${result.message} Pass --force with a reason you can defend.`);
    } else {
      console.error(
        `\n${result.message}` +
          (result.refusal === "label-taken" ? " Pass --replace if replacing it is the intent." : ""),
      );
    }
    // 2 for "you pointed me at the wrong thing", 1 for "I refuse to do this" — the same split the
    // catalog door and the argument parser already use.
    process.exit(result.refusal === "no-run" || result.refusal === "not-a-sweep" ? 2 : 1);
  }

  if (result.forced.length) {
    console.log("\n── freeze blockers, OVERRIDDEN by --force ──");
    for (const b of result.forced) console.log(`  ⚠ ${b}`);
    console.log("\nThe blockers above are now part of the etalon.");
  }
  if (result.archived) console.log(`   archived the previous etalon → ${result.archived}`);
  console.log(`\nfrozen "${result.label}" → ${result.file}`);
  console.log(`  from run ${result.fromRun} · by ${o.frozenBy} · status ${result.status.toUpperCase()}`);
  // The build the SWEEP priced on — not this script's, which priced nothing. Said even when absent.
  console.log(`  build of the sweep: ${result.build ?? "unrecorded (the sweep predates build recording)"}`);
  console.log(`  ${result.products} product(s) · ${result.lines} priced line(s) (sorted by code)`);
  console.log(`  ${result.currency || "currency unknown"} · book ${result.pricebook || "unknown"}`);
  console.log(`  epsilon ${result.epsilon} · freeze ran on git ${gitSha()?.slice(0, 7) ?? "n/a"}`);
  console.log("  A CANDIDATE detects a change in computed prices; it does not say they are right.");
}

try {
  main();
} catch (e) {
  console.error("freeze failed:", (e as Error).message);
  process.exit(1);
}
