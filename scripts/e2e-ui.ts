// ══════════════════════════════════════════════════════════
// ── e2e:ui — the same flow, driven through a browser ───────
// ══════════════════════════════════════════════════════════
//
//   npm run e2e:ui -- custom/<client>/org/<org>.json [--persona id] [--headed] [--keep] [--dry-run]
//
// A person's path, imitated: the browser opens Salesforce's own screens, fills the fields a person
// fills and clicks the buttons a person clicks. The rule — in a UI test EVERYTHING goes through the UI,
// imitating a person's actions in a browser — means there is no API setup here, not even to create the
// record a step is about.
//
// ── What this file owns, and what it deliberately does not ──
//
// The RUN is `runQuoteFlow`, the same function `e2e:quote` and the HTTP route call. This script owns
// only what a terminal owns: flags, console output, an exit code — and the browser's LIFETIME, which
// is the one thing a UI run adds. Everything else (write gate, ledger, cleanup, report, history) is
// inherited unchanged, which is the whole point of the port.
//
// ── Why the browser is closed by a callback rather than in a `finally` here ──
//
// Playwright finalises a video only when the browser closes, so a report written while it is still
// open can never carry one. `runQuoteFlow` therefore decides WHEN to close (after every path through
// the flow, before the report) and this script decides HOW. The `finally` below still closes, because
// a crash before that point must not leave a browser running.
//
// ── The session ──
//
// An access token IS the `sid` cookie — measured, no frontdoor, no `web` scope, and no login: the CLI
// already holds the token, and LoginHistory gains no row from a UI run. `openAuthenticatedSession` builds
// the cookie in memory, the driver lands on Lightning to PROVE the org honours it, and a refused token is
// re-issued once through the CLI. Nothing is written to disk (DATA-LAYOUT §3.6 is retired, and says why).
// Do NOT change this to a login per run or per worker: Salesforce caps concurrent logins per user, and
// every login is a row a client's security team reads.
//
// ── The persona ──
//
// `--persona <id>` picks WHO the browser is, through the same `openAs` (rlm-infra/connect/open-as.ts) the API door uses. The org
// is asked whose token it is before the browser opens, and asked again if the session re-issues it, so the
// cookie of the wrong user never reaches a page.

import { resolve } from "node:path";
import { engagementPaths, stampId } from "@rlm/contracts";
import {
  IdentityMismatchError,
  loadEnvFile,
  loadOrgProfile,
  openAs,
  gitSha,
  PersonaRefusedError,
  runPersona,
  runShortId,
} from "@rlm/infra";
import { CleanupOrgMismatchError, defaultNamingPolicy } from "@rlm/runtime";
import { compareOptionsFrom, executeRun, formatChecks, openNavigatorRun, RecipeRefusedError, scrub, type NavigatorRun } from "@rlm/run";
import { renderReportHtml } from "@rlm/report";
import { lightningSessionOpener } from "@rlm/ui-test";
import { guardedLoginAs, processLocks } from "./lib/process-locks";
import { loadEngagementPorts, loadScenarioModule, ScenarioRefusedError } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";
import { runCommandFromFlags } from "./lib/commands";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
const log = startLogging("e2e-ui");

// The spec IS the usage string now, which closes a gap of its own: `--steps` and `--skip` were read
// by this script and documented in neither its header nor its usage line, so the only way to learn
// they existed was to read the code. A flag a script accepts and never mentions is the same class of
// defect as one it mentions and never reads.
const SPEC = {
  usage:
    "npm run e2e:ui -- <org.json> [--persona id] [--scenario name] [--steps 1,2] [--skip 3] [--keep] [--dry-run] " +
    "[--headed] [--slow ms] [--stage <name>] [--forecast <name>] [--nav trip|replay] [--nav-wait seconds]",
  value: ["persona", "scenario", "steps", "skip", "slow", "stage", "forecast", "nav", "nav-wait"],
  boolean: ["keep", "dry-run", "headed"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
/** Watch it happen. A debugging affordance — it must never change what the run asserts. */
const headed = args.has("headed");

/**
 * How slowly to drive, in ms per action, so a person can follow.
 *
 * Defaults to a visible pace when `--headed` and to zero otherwise: the normal mode must stay fast, because
 * a suite that is slow by default is a suite people stop running. `--slow 0` turns it off even when headed,
 * `--slow 800` makes it easier to narrate.
 */
function slowMoMs(): number {
  return args.num("slow", { int: true, min: 0 }) ?? (headed ? 300 : 0);
}


/**
 * `--stage Discovery --forecast Pipeline` — values a UI step reads by name.
 *
 * Flags rather than a scenario file because both are wanted: a scenario is the durable way to express a
 * variation, a flag is the throwaway way. The same split `--steps` already uses.
 */
function uiOptions(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [flag, key] of [
    ["stage", "stage"],
    ["forecast", "forecastCategory"],
  ] as const) {
    // The guard against a flag-shaped value lived here, one of two places in the tree that had it.
    // It is the parser's job now, so a missing value is a refusal rather than a quietly dropped option.
    const v = args.str(flag);
    if (v) out[key] = v;
  }
  return out;
}

// What the flags MEAN is decided by the normalizer the HTTP door uses — `scripts/lib/commands.ts`.
const command = runCommandFromFlags(
  {
    persona: args.str("persona"),
    scenario: args.list("scenario")?.[0],
    steps: args.list("steps"),
    skip: args.list("skip"),
    keep: args.has("keep"),
    dryRun: args.has("dry-run"),
    headed,
    uiOptions: uiOptions(),
  },
  "UI",
);

/**
 * The engagement's SCENARIOS — the same ones the API door runs.
 *
 * ── Why the same list, and not a UI-only one ──
 *
 * The same scenarios are assembled for both doors, because they are parts of ONE end-to-end flow and a great
 * deal can therefore be reused. A scenario is DATA — which steps, which fixtures, which quote fields — and
 * the executor is orthogonal to it. `create-quote` means the same thing whether a browser or a REST call
 * performs it, which is exactly what makes two runs of it comparable.
 *
 * So this loads `custom/{client}/scenarios/index.ts`, the identical module `e2e:quote` loads. A UI-only
 * copy would be a second source of one truth, and the first divergence would make every comparison suspect.
 *
 * A scenario naming a step with no UI implementation is refused BY NAME by the planner rather than silently
 * served the API version — which would report a UI verdict over an API run.
 *
 * Loaded by the SAME function `e2e:quote` uses (`lib/engagement.ts`) and chosen by the same lifecycle
 * (`executeRun`), so the two doors cannot disagree about which scenario a name means: a broken module
 * refuses, a typo is refused with the list.
 */
async function loadScenarios(root: string) {
  const { scenarios } = await loadScenarioModule(root);
  return scenarios;
}

async function main(): Promise<void> {
  if (!configPath) {
    console.error("usage: npm run e2e:ui -- custom/<client>/org/<org>.json [--persona id] [--scenario NAME] [--headed] [--slow <ms>] [--stage X] [--forecast Y] [--keep]");
    process.exit(2);
  }

  const profile = loadOrgProfile(resolve(configPath));
  const locks = processLocks(profile);
  const paths = engagementPaths(resolve(configPath, "..", ".."));

  const now = new Date();
  const short = runShortId();
  const runId = stampId(now, short);

  // The engagement's ports — above all its NAMING policy. Not optional politeness: the first UI run
  // used the base default and produced `T_QA_U_…` while every API run on this engagement produced
  // `TAR_A_…`, so the two executors were writing records under different prefixes into a
  // client-facing org. The convention is one name with ONE letter swapped, and the prefix is the
  // engagement's fact (`NamingPolicy.testDataPrefix`), never the base's.
  const ports = await loadEngagementPorts(paths.root, (m) => console.log(`   (${m})`));
  const scenarios = await loadScenarios(paths.root);
  const available = scenarios.map((sc) => sc.name);
  console.log(`── ui flow · org "${profile.org}" · run ${runId} ──`);
  console.log(`   scenario   ${command.scenario ?? available[0] ?? "base default"}${available.length > 1 ? `   (--scenario ${available.join(" | ")})` : ""}`);
  if (slowMoMs() > 0) console.log(`   pace       ${slowMoMs()} ms per action (display only — no assertion reads it)`);

  // Ctrl-C is the CLI's Stop: finish the current step, then cleanup — and a run still waiting in line for the
  // org's ui slot is cancelled there, having opened nothing. (It could not be, before: the wait took no signal.)
  let stopReason: string | null = null;
  const queueAbort = new AbortController();
  const onSigint = (): void => {
    if (stopReason) process.exit(130);
    stopReason = "interrupted with Ctrl-C";
    queueAbort.abort(stopReason);
    console.error("\n■ stopping after the current step, then cleaning up. Ctrl-C again to leave immediately.");
  };
  process.on("SIGINT", onSigint);

  // ── Navigator mode — `docs/NAVIGATOR.md` ──
  //
  // `--nav trip`: a step whose check is about to fail WAITS for an answer (`npm run nav -- send`).
  // `--nav replay`: a recipe answers, nobody is asked. Without the flag nothing below exists for the run:
  // the browser is not wrapped and no step is ever asked anything.
  const navMode = args.str("nav");
  let nav: NavigatorRun | null = null;
  if (navMode !== undefined) {
    if (navMode !== "trip" && navMode !== "replay") {
      // Scrubbed: the value is whatever was typed, and it is about to be printed.
      console.error(scrub(`\n✗ --nav takes "trip" or "replay", got "${navMode.slice(0, 40)}"\n`));
      process.exit(2);
    }
    if (command.dryRun) {
      console.error("\n✗ --nav with --dry-run: a dry run opens no browser, so there is nothing to pause — nothing was opened.\n");
      process.exit(2);
    }
    if (!command.scenario) {
      console.error("\n✗ --nav needs --scenario <name>: a recipe is kept per scenario — nothing was opened.\n");
      process.exit(2);
    }
    try {
      nav = openNavigatorRun({
        mode: navMode,
        paths,
        org: profile.org,
        scenario: command.scenario,
        runId,
        runTokens: [short, runId],
        waitMs: (args.num("nav-wait", { int: true, min: 1 }) ?? 900) * 1000,
        stop: () => stopReason,
        log: (line) => console.log(line),
      });
    } catch (e) {
      if (!(e instanceof RecipeRefusedError)) throw e;
      console.error(scrub(`\n✗ refused — nothing was opened or created.\n   ${e.message}\n`));
      process.exit(2);
    }
    console.log(`   navigator  npm run nav -- status ${configPath} --run ${runId}`);
  }
  const opener = lightningSessionOpener({ slowMoMs: slowMoMs() });

  // ── The lifecycle is `executeRun`'s — the one the app's UI route runs ──
  //
  // Scenario → identity → the ui slot (shared with other processes, so a UI run in the app server or another
  // terminal holds it and this one WAITS rather than opening a second browser session on the org) → the
  // browser → the run → browser closed → slot released. A dry run ends after the identity: it proves the
  // setup — plan, live price book entries — and never opens a browser.
  const execution = await executeRun({
    command,
    profile,
    paths,
    scenarios,
    runId,
    now,
    runShort: short,
    // ONE identity for both doors: the API connection and the browser cookie come from one strategy.
    // ONE registry for the process: the run's slot and every Login-As switch go through it (`process-locks.ts`).
    open: (persona) => openAs(profile, ports, { loginAs: guardedLoginAs(locks, profile), ...(persona ? { requested: persona } : {}) }),
    locks,
    // In navigator mode the run drives the same browser through a recorder; the session is opened the same way.
    openBrowser: nav
      ? async (x) => {
          const session = await opener(x);
          return { ...session, browser: (nav as NavigatorRun).navigator.wrapDriver(session.browser) };
        }
      : opener,
    ...(nav ? { onStepFailure: nav.navigator.onStepFailure } : {}),
    stop: { reason: () => stopReason, signal: queueAbort.signal },
    events: {
      log: (line) => console.log(line),
      ...(nav ? { step: (event) => (nav as NavigatorRun).navigator.onStep(event) } : {}),
      queued: (position) => console.log(`   queued     #${position} for the ui plane`),
      identity: (opened) => {
        console.log(`0. identity   ${opened.line}`);
        // Cleanup is data-plane (REST deletes by recorded Id), so it needs no browser — only the right to delete.
        console.log(`0. cleanup    ${opened.cleanupLine}`);
      },
    },
    naming: ports?.naming ?? defaultNamingPolicy,
    compare: compareOptionsFrom(ports).options,
    ...(ports ? { ports } : {}),
    persona: (opened) => runPersona(opened, ports?.personas),
    auth: "SF CLI token as a session cookie",
    logger: log,
    renderHtml: renderReportHtml,
    buildSha: gitSha(),
  }).catch((e: unknown) => {
    // A throw out of the lifecycle still closes the navigator's state file — a run that died must not
    // go on reading as "waiting".
    try {
      nav?.finish("ERROR");
    } catch {
      // The run's own error is the one worth surfacing.
    }
    throw e;
  });
  process.off("SIGINT", onSigint);

  // Closed on every way out of the run, so `state.json` never claims a run is still waiting.
  const closeNav = (verdict: string): void => {
    if (!nav) return;
    try {
      for (const line of nav.finish(verdict)) console.log(`   ${line}`);
    } catch (e) {
      console.error(scrub(`   navigator  could not record this run: ${(e as Error).message}`));
    }
  };
  if (execution.outcome !== "ran") closeNav(execution.outcome === "refused" ? "REFUSED" : "STOPPED");
  else closeNav(execution.result.verdict);

  if (execution.outcome === "refused") {
    console.error(`\n✗ refused — nothing was opened or created.\n   ${execution.message}\n`);
    process.exit(2);
  }
  if (execution.outcome === "stopped-queued") {
    console.error(`\n■ stopped while queued: ${execution.reason} — nothing was opened or created.\n`);
    process.exit(130);
  }
  const result = execution.result;

  if (result.verdict === "PLANNED") {
    console.log(`   dry run — no browser opened, nothing created.`);
    return;
  }
  if (result.verdict === "FAILED" && result.checks.length) {
    console.error("");
    for (const line of formatChecks(result.checks)) console.error(`   ${line}`);
  }

  // The same three exit codes the API path uses — 0 passed, 1 failed or refused, 2 did not test what it
  // was asked. One vocabulary, so a caller does not have to know which executor ran.
  if (result.verdict === "REFUSED") {
    console.error(`\n✗ refused — nothing was created.\n   ${result.refusal ?? ""}\n`);
    process.exit(1);
  }
  if (result.verdict === "INTERRUPTED") {
    // Exit 2 — "did not test what it was asked" — never 1: the org ended the browser session, which is
    // infrastructure, and a 1 here would put a product FAIL into whatever reads this code.
    console.error(`\n‼ e2e:ui interrupted: ${result.interruptedReason ?? ""}\n   The org ended the session mid-run — not a product fault. Anything created was cleaned up.\n`);
    process.exit(2);
  }
  if (result.verdict === "STOPPED") {
    console.error(`\n■ stopped: ${result.stoppedReason ?? ""} — anything created was cleaned up.\n`);
    process.exit(130);
  }
  if (result.verdict === "FAILED") {
    console.error(`\n✗ e2e:ui failed: ${result.error ?? "see the checks above"}`);
    process.exit(1);
  }

  console.log(`\n✓ e2e:ui PASSED · steps ${result.ran.join(", ")} · report ${result.reportHtml ?? "—"}`);
  if (result.trailOpen) process.exit(1);
}

main().catch((e) => {
  if (e instanceof PersonaRefusedError || e instanceof IdentityMismatchError || e instanceof CleanupOrgMismatchError) {
    console.error(`\n✗ refused — nothing was opened or created.\n   ${e.message}\n`);
    process.exit(1);
  }
  if (e instanceof ScenarioRefusedError) {
    // Raised before any browser or connection opens — exit 2 like `e2e:quote`'s plan errors.
    console.error(`\n✗ scenario error — nothing was opened or created.\n   ${e.message}\n`);
    process.exit(2);
  }
  console.error(`\n✗ e2e:ui: ${(e as Error).message}`);
  process.exit(1);
});
