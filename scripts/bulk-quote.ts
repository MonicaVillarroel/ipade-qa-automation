// ══════════════════════════════════════════════════════════
// ── bulk — CLI over runBulkSweep ───────────────────────────
// ══════════════════════════════════════════════════════════
//
//   npm run bulk -- <org.json> --scenario <name> --products 10 [--batch 5] [--cap N] [--keep]
//                  (--scenario is required whenever the engagement defines scenarios)
//   npm run bulk -- <org.json> --pbe 01u...,01u...   # the exact entries, as the browser picker sends
//   npm run bulk -- <org.json> --pbe 01u...,01u...,01u... --group "01u...=A,01u...=A"   # two on one quote
//                                                          (quoted: a group name may hold a space)
//
// N products, each priced on its OWN quote. Thin by design: flags, console output, exit code — the
// sweep itself is `@rlm/run`, so the browser can drive the same thing without a second copy.
//
// `--persona <id>` as the doors take it (`openAs` (rlm-infra/connect/open-as.ts)): every product runs as that persona, cleanup
// runs as the policy's cleanup persona, and the sweep records WHO — so a priced etalon frozen from it
// carries the persona it was priced under.

import { engagementPaths, stampId } from "@rlm/contracts";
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
import { CleanupOrgMismatchError, defaultNamingPolicy, STANDARD_STEPS, type FlowStep } from "@rlm/runtime";
import { compareOptionsFrom, parseGroupFlag, runBulkSweep, type FlowScenario } from "@rlm/run";
import { renderBulkReportHtml, renderReportHtml } from "@rlm/report";
import { loadEngagementPorts, loadScenarioModule, resolveScenario, ScenarioRefusedError } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";
import { bulkCommandFromFlags } from "./lib/commands";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
const log = startLogging("bulk");

// `--products abc` returned the DEFAULT here, silently, so a sweep ran at a width nobody typed — on
// the write path, against a client org. The shared parser refuses it, and refuses an unknown flag.
const SPEC = {
  usage:
    "npm run bulk -- <org.json> --scenario <name> (--products N | --pbe id,id) [--group a+b] " +
    "[--kind recurring|one-time|any] [--batch N] [--cap N] [--addresses <file>] [--book <pricebookId>] [--persona id] [--keep]",
  value: ["scenario", "products", "pbe", "group", "kind", "batch", "cap", "addresses", "book", "persona"],
  boolean: ["keep"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const num = (flag: string, dflt?: number): number | undefined => args.num(flag, { int: true, min: 1 }) ?? dflt;
const str = (flag: string): string | undefined => args.str(flag);

if (!configPath) {
  console.error(
    "usage: bulk-quote.ts <org.json> (--products N | --pbe id,id,…) [--batch 5] [--cap N]\n" +
      "                     [--kind any|recurring|one-time] [--scenario name]\n" +
      '                     [--addresses data/locations/....csv] [--group "id=name,id=name"] [--keep]\n' +
      "  --products N   sweep N products chosen BY ROLE from the capture\n" +
      "  --pbe id,id    sweep exactly these price-book entries — the form of the browser's picker\n" +
      '  --group "id=name,id=name"   put entries from --pbe on ONE quote instead of one each — same name = same\n' +
      "                 quote. Quote the value: a group name may hold a space\n" +
      "  exit 0 = all tested and passed · 1 = products failed/crashed · 2 = the sweep did not test what it was asked to",
  );
  process.exit(2);
}
// ── The set: by role, or by hand. Exactly one ──
//
// `--pbe` exists so the command the browser's Bulk form HANDS OVER for a wide sweep runs the set the
// operator ticked. Composing a `--products N` line for a hand-picked set would print a command that
// sweeps different products while looking like the same run.
// The flags are parsed by `args.ts`; what they MEAN — a width or a pick (never both, never neither), a kind
// that exists, a group only over picked entries — by the normalizer the HTTP sweep uses. `--kind recuring`
// used to fall through to the OTHER revenue kind and sweep it; it is refused by name now, on every door.
let groups: Record<string, string> = {};
try {
  groups = parseGroupFlag(str("group") ?? "");
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
const command = bulkCommandFromFlags({
  persona: str("persona"),
  scenario: str("scenario"),
  products: num("products"),
  pbeIds: (str("pbe") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  groups,
  kind: str("kind"),
  batch: num("batch"),
  addresses: str("addresses"),
  pricebookId: str("book"),
  keep: args.has("keep"),
});
const selection = command.selection;
const pbeIds = selection.kind === "picked" ? selection.pbeIds : [];

async function main() {
  const profile = loadOrgProfile(configPath!);
  const paths = engagementPaths(require("node:path").dirname(require("node:path").dirname(configPath!)));

  // ── The engagement, loaded by the entry point — the base never imports one ──
  //
  // Two defects lived in the previous shape of this block, and both read as working.
  //
  // `--scenario` defaulted to `"product-to-cart"`, a name NO engagement in this repository
  // defines. So the documented-optional flag was mandatory in practice, and omitting it refused by
  // naming a scenario the operator had never typed. It is not defaulted by POSITION either — the bulk
  // route records measuring that exact defect, where `scenarios[0]` silently ran a flow that priced
  // nothing. When the engagement offers more than one scenario, one of them has to be named; a single
  // scenario is not a choice by position, so it is taken.
  //
  // And the whole block sat in a bare `catch`, so a failure to load the engagement fell through to the
  // base defaults SILENTLY — on a WRITE path, meaning records landing in a client org under the base
  // naming prefix instead of the engagement's. That is the defect `scripts/lib/engagement.ts` exists to
  // prevent, and its header says why: "continuing SILENTLY is what makes it dangerous — the operator
  // believes a policy is in force while the engine uses another." This is the fifth copy of that loader
  // and the last one without a notification; the shared one is used now.
  const ports = await loadEngagementPorts(paths.root, (m) => console.log(`   (${m})`));

  // The scenarios module the same way, through `lib/engagement.ts` — it used to sit in its own bare
  // `catch`, so a module with a syntax error swept on the base's standard steps exactly as an absent one
  // does. Absent is still a real path (the standard steps sweep); broken refuses. Resolved BEFORE the
  // connection opens, because a refusal here needs nothing from the org.
  //
  // `whenUnnamed: "required"` is this door's rule: more than one scenario and none named is refused.
  let scenario: FlowScenario | undefined;
  try {
    const { scenarios } = await loadScenarioModule(paths.root);
    scenario = resolveScenario(scenarios, command.scenario, { whenUnnamed: "required" });
  } catch (e) {
    if (!(e instanceof ScenarioRefusedError)) throw e;
    console.error(`\n  ${e.message}\n`);
    process.exit(2);
  }

  const DEFAULT_CAP = 5;
  const cap = num("cap") ?? Math.max(DEFAULT_CAP, command.batch ?? DEFAULT_CAP);
  // ONE registry for the process: the sweep's slots and every Login-As switch go through it (`process-locks.ts`).
  const locks = processLocks(profile, { ui: 1, data: cap });
  const opened = await openAs(profile, ports, { loginAs: guardedLoginAs(locks, profile), ...(command.persona ? { requested: command.persona } : {}) });
  const { conn, cleanup } = opened;
  console.log(`0. identity   ${opened.line}`);
  console.log(`0. cleanup    ${opened.cleanupLine}`);

  const now = new Date();
  const runShort = runShortId();
  const runId = stampId(now, runShort);

  // Printed, not merely computed: raising a safety cap silently is how "we ran 100 concurrent" turns
  // into a fact nobody remembers deciding. `--cap` overrides it independently of the batch, so a wide
  // batch against a deliberately narrow cap is expressible — and then `runBulkSweep`'s clamp DOES fire
  // and says so, which is the only way to exercise that path from here. (`cap` itself is computed above the
  // identity: the process's one registry, which the Login-As switch goes through, is built with it.)
  if (cap > DEFAULT_CAP) {
    console.log(
      `   data-plane cap raised ${DEFAULT_CAP} → ${cap} for this run` +
        `${num("cap") !== undefined ? " (--cap)" : " (sized from --batch)"}`,
    );
  }

  // Registering a listener SUPPRESSES Node's default terminate, so without a second-interrupt branch
  // a sweep could not be Ctrl-C'd out of at all — and a sweep is the longest thing this tool runs.
  // Both twins have the escape; this was the one that trapped the operator in it.
  let stopping: string | null = null;
  const onSigint = (): void => {
    if (stopping) {
      console.error("\n■ leaving now. Anything already created is in the recovery ledger and deletable by Id:");
      console.error(`   ${paths.ledgerFile(profile.org)}\n`);
      process.exit(130);
    }
    stopping = "Ctrl-C";
    console.log("\n⏹ stopping after this batch — cleanup still runs for every product. Ctrl-C again to leave immediately.");
  };
  process.on("SIGINT", onSigint);

  const result = await runBulkSweep({
    profile,
    paths,
    conn,
    ...(cleanup ? { cleanupConn: cleanup.conn } : {}),
    naming: ports?.naming ?? defaultNamingPolicy,
    compare: compareOptionsFrom(ports).options,
    ...(ports?.requiredFields ? { requiredFields: ports.requiredFields } : {}),
    ...(scenario ? { scenario } : {}),
    standardSteps: STANDARD_STEPS as readonly FlowStep[],
    method: "API",
    now,
    persona: runPersona(opened, ports?.personas),
    // The same two Environment-card facts the single-run CLI supplies; the sweep mints its own Test Run #.
    auth: "SF CLI (OAuth token)",
    ...(opened.identity.verified ? { author: opened.identity.username } : {}),
    runId,
    runShort,
    products: selection.kind === "picked" ? selection.pbeIds.length : selection.products,
    ...(pbeIds.length ? { pricebookEntryIds: pbeIds } : {}),
    ...(selection.kind === "picked" && selection.groups ? { groups: selection.groups } : {}),
    // `--kind any` is what a PRICE sweep wants: the revenue kind exists to protect the margin checks in
    // steps 6 and 8, and a sweep runs neither. Stated by the operator rather than defaulted here.
    ...(command.revenueKind ? { revenueKind: command.revenueKind } : {}),
    ...(command.addresses ? { addressesFrom: command.addresses } : {}),
    ...(command.batch !== undefined ? { batchSize: command.batch } : {}),
    // `--book`: the browser has handed this flag over for a chosen-book sweep all along; the CLI refused it.
    ...(command.pricebookId ? { pricebookId: command.pricebookId } : {}),
    keep: command.keep,
    log: (line) => console.log(line),
    logger: log,
    shouldStop: () => stopping,
    // Two renderers: the first is what each product's own run would use, the second builds the
    // sweep's single file — summary, index, and every quote's full report.
    renderHtml: renderReportHtml,
    renderBulkHtml: renderBulkReportHtml,
    // ── The cap is RAISED here, and the CLI is the only entry point allowed to do it ──
    //
    // Sized from `--batch` because that number is the OPERATOR's decision, and the default 5 was
    // chosen when nothing in this repo wrote to an org at all — it is a ceiling on a capability
    // rather than a measured safety limit. What is NOT measured is where the ORG starts refusing:
    // Salesforce caps concurrent LONG-RUNNING requests (>20s) at ~25 and these creates are
    // milliseconds, so the real ceiling is unknown and higher. Stated, not assumed.
    //
    // The consequence, which was implicit and is now printed: `runBulkSweep`'s clamp can never fire
    // from this entry point, because the cap arrives already equal to the batch. **The server path
    // must NOT copy this.** There the locks are server-owned and shared by concurrent requests, so
    // one request raising the cap would widen every other request's — the clamp is the whole
    // protection. The two entry points therefore differ on purpose, and the difference is the
    // ownership of the lock, not a disagreement about the flag.
    locks,
    buildSha: gitSha(),
  });

  const c = result.counts;
  console.log("");
  console.log(`── sweep ${result.runId} · ${result.currency}`);
  console.log(
    `   attempted ${c.attempted} · passed ${c.passed} · failed ${c.failed} · ` +
      `stopped ${c.stopped} · interrupted ${c.interrupted} · refused ${c.refused} · crashed ${c.crashed}`,
  );
  if (!result.accountingHolds) {
    // Stated loudly: a summary whose parts do not add up is a summary nobody can trust, and the defect
    // is in this tool rather than in the org.
    console.log("   ⚠ ACCOUNTING DOES NOT ADD UP — this is a defect in the sweep, not in the org");
  }
  for (const o of result.outcomes.filter((x) => x.verdict !== "PASSED")) {
    console.log(`   ✗ ${o.code} — ${o.verdict}${o.error ? `: ${o.error.slice(0, 80)}` : ""}`);
    for (const f of o.failures.slice(0, 3)) {
      console.log(`       ${f.what}: expected ${f.expected ?? "—"}, got ${f.actual ?? "—"}`);
    }
  }
  if (result.stoppedEarly) console.log(`   ⏹ stopped early — ${result.stoppedEarly}`);

  // ── Three outcomes, three codes, because CI can only read this number ──
  //
  // 1 — the org disagreed with the etalon: products failed or crashed. A test result.
  // 2 — the SWEEP is broken, or it never tested what it was asked to test. NOT a test result, and it
  //     used to exit 0: a run whose accounting does not add up printed "defect in the sweep" and then
  //     reported success, and a run where half the products were REFUSED (never tested at all) did
  //     the same. Both are silent to CI, which is the one reader that cannot see the warning above.
  // 0 — every attempted product was tested and passed.
  //
  // `stopped` is deliberately NOT here: a stop is an operator's decision, and `stoppedEarly` already
  // says so on the line above. Exiting non-zero for it would make Ctrl-C indistinguishable from a
  // regression.
  // `attempted === 0` is in here, and it was NOT at first: a sweep REFUSED before it began (a
  // non-pricing scenario, a selection rule that matched nothing) has zero refused products and
  // accounting that trivially adds up, so both other tests pass and it exited 0. A run that tested
  // nothing at all reporting success to CI is the same defect as the two beside it — found by running
  // the refusal, not by reading the condition.
  const testedNothing = c.attempted === 0;
  const toolDefect = !result.accountingHolds || c.refused > 0 || testedNothing;
  if (toolDefect) {
    console.log(
      `   ⚠ exit 2 — ${
        !result.accountingHolds
          ? "the accounting does not add up"
          : testedNothing
            ? "not one product was attempted"
            : `${c.refused} product(s) REFUSED`
      }: this run did not test what it was asked to test`,
    );
  }
  process.exit(toolDefect ? 2 : c.failed || c.crashed ? 1 : 0);
}

main().catch((e) => {
  if (e instanceof PersonaRefusedError || e instanceof IdentityMismatchError || e instanceof CleanupOrgMismatchError) {
    console.error(`\n✗ refused — nothing was created.\n   ${e.message}\n`);
    process.exit(1);
  }
  console.error("bulk failed:", (e as Error).message);
  process.exit(1);
});
