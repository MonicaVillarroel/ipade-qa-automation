// ══════════════════════════════════════════════════════════
// ── executeRun — ONE lifecycle for a single quote run ──────
// ══════════════════════════════════════════════════════════
//
// `runQuoteFlow` is the run. What surrounds it — which scenario, whose identity, the org's ui slot, the
// browser, the order they are taken in and the order they are given back — was written four times, once
// per door (`e2e:quote`, `e2e:ui`, `/api/core/run`, `/api/ui/run`), and the copies had drifted. Measured
// when this was written:
//
//   · the UI route took the ui slot and THEN opened the identity; the UI CLI opened the identity and THEN
//     took the slot — one order per door for the same resource;
//   · the UI CLI's wait for the slot ignored Ctrl-C (no signal), so a queued terminal run could only be
//     killed; the route's wait was cancellable from the Stop button;
//   · the UI CLI's `--dry-run` printed a step list of its own, while every other door's dry run planned,
//     re-read the chosen price book entries live and could REFUSE.
//
// So the order is decided here, once:
//
//   scenario → identity → [dry run ends here] → the ui slot (UI) → the browser (UI) → runQuoteFlow
//   → browser closed → slot released
//
// Identity before the slot: a bad persona or a dead token is answered in a second, not after a wait in
// line. The slot before the browser: the browser IS what the ui cap guards (`ui-run.ts` header has the
// measurement). The API door's data slot is still taken inside `runQuoteFlow`, with this run's stop
// signal and queue report, because nothing scarce is opened before it.
//
// What stays at the door: how a request ARRIVES (argv, a body — both normalized by `commands.ts`), how a
// run is registered so something can stop it (the server's in-flight map, a terminal's SIGINT), how the
// browser is built (`rlm-ui-test` is a sibling tier this module may not import — the door passes a
// factory), and how the outcome is SHOWN (frames, lines, exit codes).

import type {
  BrowserDriver,
  EngagementPaths,
  Log,
  EngagementPorts,
  NamingPolicy,
  OrgProfile,
  ReportRenderFn,
  RunPersona,
} from "@rlm/contracts";
import {
  LOGIN_AS_EXCLUSIVE,
  OperationCancelledError,
  QueueFullError,
  reachesWithLoginAs,
  type AuthStrategy,
  type OpenedAs,
  type OperationLease,
  type OperationLocks,
} from "@rlm/infra";
import { STANDARD_STEPS, UI_STEPS, type FlowStep } from "@rlm/runtime";
import { mkdirSync } from "node:fs";
import type { CompareOptions } from "./compare";
import { runArgsOf, type RunCommand } from "./commands";
import type { StepEvent } from "./flow";
import { planeFor, runQuoteFlow, type FlowScenario, type QuoteRunRequest, type QuoteRunResult } from "./quote-run";
import { resolveScenario, ScenarioRefusedError } from "./scenario";
import { mintTestRunNumber } from "./run-result-store";

/** The browser a UI run drives, opened by the door's factory and PROVEN to land on the org. */
export interface OpenedBrowser {
  browser: BrowserDriver;
  /** Who the org says the session is, when it was asked — the report's author. */
  author?: string;
  /** One line for the run's log: how the session was established and whose it is. */
  note: string;
}

export interface BrowserFactory {
  (o: {
    auth: AuthStrategy;
    identity: { personaId: string; username: string } | undefined;
    artifactsDir: string;
    headed: boolean;
  }): Promise<OpenedBrowser>;
}

/** What a run tells its door while it happens. Every member optional but `log`. */
export interface RunEvents {
  log(message: string): void;
  /** Waiting in line for an org's slot — `holder` names what holds it, when known. */
  queued?(position: number): void;
  /** Structured step boundaries — what a progress view is built from. */
  step?(event: StepEvent): void;
  /** The identity was opened and proven — the door prints its two lines. */
  identity?(opened: OpenedAs): void;
}

/** How a door asks a running (or waiting) run to stop. */
export interface StopControl {
  reason(): string | null;
  /** Aborts a wait in line for a slot. */
  signal?: AbortSignal;
}

export interface RunExecutionInput {
  command: RunCommand;
  profile: OrgProfile;
  paths: EngagementPaths;
  scenarios: readonly FlowScenario[];
  runId: string;
  now: Date;
  runShort: string;
  /** Opens the persona the command names (the org's own account when none) — proven by the org. */
  open(persona: string | undefined): Promise<OpenedAs>;
  locks: OperationLocks;
  /** Required for a UI run that is not a dry run. */
  openBrowser?: BrowserFactory;
  /** A door in navigator mode answers a failing step through this — `QuoteRunRequest.onStepFailure`. */
  onStepFailure?: QuoteRunRequest["onStepFailure"];
  stop: StopControl;
  events: RunEvents;
  naming: NamingPolicy;
  compare: CompareOptions;
  persona(opened: OpenedAs): RunPersona | undefined;
  /**
   * Mints the run's Test Run #. Default: the engagement's one sequence (`nextTestRunNumber`) — which the
   * module documents as "shared across every door", and which only the HTTP doors ever called: a terminal
   * run carried none. Called only once the run is about to start, so a run stopped while it waited in line
   * burns no number; never for a dry run. A sweep's units never come through here — the sweep mints one
   * number for itself (`BulkSweepRequest.mintTestRunNumber`).
   */
  mintTestRunNumber?: () => string | null | undefined;
  /** How the run authenticated, in the report's words. */
  auth?: string;
  logger?: Log;
  renderHtml: ReportRenderFn;
  buildSha?: string | null;
  ports?: EngagementPorts;
}

export type RunExecution =
  /** Refused before anything was opened or created — a scenario the engagement lacks, a full queue. */
  | { outcome: "refused"; message: string }
  /** Stopped while waiting in line for the slot — nothing was opened or created. */
  | { outcome: "stopped-queued"; reason: string }
  | { outcome: "ran"; result: QuoteRunResult };

export async function executeRun(x: RunExecutionInput): Promise<RunExecution> {
  const { command, profile } = x;
  const door = command.door;

  // ── 1. scenario — a name the engagement lacks is refused, never substituted ──
  let scenario: FlowScenario | undefined;
  try {
    scenario = resolveScenario(x.scenarios, command.scenario, { whenUnnamed: "first" });
  } catch (e) {
    if (e instanceof ScenarioRefusedError) return { outcome: "refused", message: e.message };
    throw e;
  }

  // ── A UI run through Login As holds the org's browser plane ALONE, from BEFORE its identity is opened ──
  //
  // Opening a Login-As persona IS the first switch (`LoginAsAuth.resolve` → the minter), so a lease taken later, by
  // `runInBrowser`, left that switch unguarded: a second persona run could switch while the first held the plane.
  // Taken here, the lease covers the switch, the browser's own switch and the run; everything inside sees it as
  // held (`withExclusive` is re-entrant), so nothing in the run waits for itself.
  if (door === "UI" && !command.dryRun && reachesWithLoginAs(profile, command.persona)) {
    const plane = planeFor("UI");
    try {
      return await x.locks.withExclusive(
        { org: profile.org, plane, type: "quote flow", detail: scenario?.name ?? "base standard steps", exclusive: LOGIN_AS_EXCLUSIVE },
        () => openAndRun(x, scenario),
        {
          onQueued: (position) => {
            x.events.log(
              `⏳ queued · position ${position} — the ${plane} plane on "${profile.org}" is held; a Login-As run waits ` +
                "for it before switching users, and nothing is created while waiting",
            );
            x.events.queued?.(position);
          },
          ...(x.stop.signal ? { signal: x.stop.signal } : {}),
        },
      );
    } catch (e) {
      if (e instanceof OperationCancelledError) return { outcome: "stopped-queued", reason: e.reason ?? "stopped while queued" };
      if (e instanceof QueueFullError) return { outcome: "refused", message: e.message };
      throw e;
    }
  }
  return openAndRun(x, scenario);
}

/** Steps 2..5 of `executeRun` — identity, then the door's run. Inside a Login-As run's exclusive lease when it has one. */
async function openAndRun(x: RunExecutionInput, scenario: FlowScenario | undefined): Promise<RunExecution> {
  const { command, profile, paths } = x;
  const door = command.door;

  // ── 2. identity — proven by the org before anything waits or opens ──
  const opened = await x.open(command.persona);
  x.events.identity?.(opened);

  const common = {
    profile,
    paths,
    conn: opened.conn,
    ...(opened.cleanup ? { cleanupConn: opened.cleanup.conn } : {}),
    naming: x.naming,
    compare: x.compare,
    ...(scenario ? { scenario } : {}),
    standardSteps: (door === "UI" ? UI_STEPS : STANDARD_STEPS) as readonly FlowStep[],
    method: door,
    ...(() => {
      const persona = x.persona(opened);
      return persona ? { persona } : {};
    })(),
    now: x.now,
    runShort: x.runShort,
    runId: x.runId,
    // Product, quote fields, sites, steps, cleanup, dry run, the UI options — the one mapping of a command.
    ...runArgsOf(command),
    shouldStop: x.stop.reason,
    ...(x.stop.signal ? { stopSignal: x.stop.signal } : {}),
    onQueued: ({ position }: { position: number }) => x.events.queued?.(position),
    onStep: (event: StepEvent) => x.events.step?.(event),
    ...(x.onStepFailure ? { onStepFailure: x.onStepFailure } : {}),
    log: (message: string) => x.events.log(message),
    ...(x.logger ? { logger: x.logger } : {}),
    renderHtml: x.renderHtml,
    locks: x.locks,
    ...(x.buildSha ? { buildSha: x.buildSha } : {}),
    ...(x.auth ? { auth: x.auth } : {}),
    // Checked by preflight as the acting user — see `QuoteRunRequest.requiredFields`.
    ...(x.ports?.requiredFields ? { requiredFields: x.ports.requiredFields } : {}),
  };

  // The API door, and any dry run: nothing scarce is opened here, so `runQuoteFlow` takes (or, dry, skips)
  // the data slot itself. A dry run never opens a browser: it proves the setup, not the session.
  const testRunNumber = (): { testRunNumber?: string } => {
    if (command.dryRun) return {};
    const n = (x.mintTestRunNumber ?? (() => mintTestRunNumber(paths, (m) => {
      x.events.log(`⚠ ${m}`);
      x.logger?.warn(m);
    })))();
    return n ? { testRunNumber: n } : {};
  };
  if (door === "API" || command.dryRun) {
    const author = opened.identity.verified ? opened.identity.username : undefined;
    return { outcome: "ran", result: await runQuoteFlow({ ...common, ...testRunNumber(), ...(author ? { author } : {}) }) };
  }

  // ── 3..5. the ui slot, the browser, the run — `runInBrowser`, shared with a UI sweep's every unit ──
  if (!x.openBrowser) throw new Error("a UI run needs a browser factory — the door supplied none");
  return runInBrowser(
    {
      profile,
      paths,
      runId: x.runId,
      detail: scenario?.name ?? "base standard steps",
      locks: x.locks,
      opened,
      openBrowser: x.openBrowser,
      headed: command.ui?.headed ?? false,
      stop: x.stop,
      events: x.events,
    },
    // Minted inside, once the slot is held: a run stopped while it waited in line burns no number.
    (session) => runQuoteFlow({ ...common, ...testRunNumber(), ...session }),
  );
}

/** What `runInBrowser` needs — the scarce half of a UI run, and nothing about which products it prices. */
export interface BrowserRunInput {
  profile: OrgProfile;
  paths: EngagementPaths;
  /** The run the browser serves — its artifacts (screenshots, the video) land in its report directory. */
  runId: string;
  /** What the status strip shows while the slot is held. */
  detail: string;
  locks: OperationLocks;
  opened: OpenedAs;
  openBrowser: BrowserFactory;
  headed: boolean;
  stop: StopControl;
  events: Pick<RunEvents, "log" | "queued">;
}

/** What `runInBrowser` hands the run — everything `runQuoteFlow` needs to drive the browser it did not open. */
export interface BrowserSessionArgs {
  browser: BrowserDriver;
  finishBrowser: () => ReturnType<BrowserDriver["close"]>;
  lease: OperationLease;
  author?: string;
}

/**
 * The ui slot, BEFORE the browser; the browser; the run; the browser closed; the slot released — in that
 * order, on every path. ONE copy, used by a single UI run (`executeRun`) and by every unit of a UI sweep
 * (`browserUnitExecutor`): the browser is what the `ui: 1` cap guards (`ui-run.ts` header has the
 * measurement), so a second copy of this order is a second chance to open one while waiting in line.
 */
export async function runInBrowser(
  s: BrowserRunInput,
  run: (session: BrowserSessionArgs) => Promise<QuoteRunResult>,
): Promise<RunExecution> {
  const plane = planeFor("UI");
  let lease: OperationLease;
  // Inside a Login-As run's (or sweep's) exclusive hold: the plane is already this run's — taking a second lease
  // would wait for itself. The holder releases it; this stub does not.
  const inherited = s.locks.holdsExclusive(s.profile.org, plane);
  try {
    lease = inherited ? { id: 0, release: () => {} } : await s.locks.acquireOrWait(
      {
        org: s.profile.org,
        plane,
        type: "quote flow",
        detail: s.detail,
        // A run that switches into its user with Login As runs ALONE on the org's browser plane, whatever the org's
        // `caps.ui`: several concurrent switches into one persona have never been measured, and a persona session
        // handed to a second browser was measured to END. The org's width covers its own user's runs only.
        ...(s.opened.strategy.kind === "login-as" ? { exclusive: LOGIN_AS_EXCLUSIVE } : {}),
      },
      {
        onQueued: (position) => {
          s.events.log(
            `⏳ queued · position ${position} — the ${plane} plane on "${s.profile.org}" is held; nothing is created while waiting`,
          );
          s.events.queued?.(position);
        },
        ...(s.stop.signal ? { signal: s.stop.signal } : {}),
      },
    );
  } catch (e) {
    if (e instanceof OperationCancelledError) return { outcome: "stopped-queued", reason: e.reason ?? "stopped while queued" };
    if (e instanceof QueueFullError) return { outcome: "refused", message: e.message };
    throw e;
  }

  try {
    // Artifacts land in the RUN's own report directory, so a screenshot and the video sit beside the report.
    const artifactsDir = s.paths.reportDir(s.runId);
    mkdirSync(artifactsDir, { recursive: true });
    const identity = s.opened.identity.verified
      ? { personaId: s.opened.identity.personaId, username: s.opened.identity.username }
      : undefined;
    const session = await s.openBrowser({ auth: s.opened.strategy, identity, artifactsDir, headed: s.headed });
    s.events.log(`0. session    ${session.note} · scenario ${s.detail}`);

    // Closed exactly once, by whoever gets there first: `runQuoteFlow` before the report (the video is final
    // only after close), or the `finally` below if something threw earlier.
    let closed = false;
    const finishBrowser = async (): ReturnType<BrowserDriver["close"]> => {
      if (closed) return { video: null };
      closed = true;
      return session.browser.close();
    };
    try {
      const result = await run({
        browser: session.browser,
        finishBrowser,
        // Already held — taken above, before the browser opened. The run asks the registry for nothing.
        lease,
        ...(session.author ? { author: session.author } : {}),
      });
      return { outcome: "ran", result };
    } finally {
      await finishBrowser().catch(() => ({ video: null }));
    }
  } finally {
    // After the browser is closed, so the slot outlives the driver it guards.
    lease.release();
  }
}

/**
 * A UI sweep's unit executor: each unit is one quote in its OWN browser, through `runInBrowser`.
 *
 * `runBulkSweep` builds each unit's request — product, address, sites, the sweep's book and currency — and
 * hands it here instead of to `runQuoteFlow` directly. That is the whole difference between an API sweep and
 * a UI one; the selection, the batching, the accounting and the one report are the sweep's either way. It
 * used to be the BROWSER's: a client-side loop over `/api/ui/run` that ended when the tab closed, chose no
 * book or currency for the set, and needed a second route to fold its children into a report.
 *
 * A unit stopped while it waited for the slot ends STOPPED with nothing created; a full queue REFUSES it —
 * the same two verdicts `runQuoteFlow` gives when it takes its own slot, so the sweep's buckets read alike.
 */
export function browserUnitExecutor(o: {
  locks: OperationLocks;
  opened: OpenedAs;
  openBrowser: BrowserFactory;
  headed: boolean;
  /** Values a UI step reads by name — the same for every unit, as the sweep's command states them. */
  uiOptions?: Record<string, unknown>;
  stop: StopControl;
  events: Pick<RunEvents, "queued">;
}): (unit: QuoteRunRequest) => Promise<QuoteRunResult> {
  return async (unit) => {
    const empty = { checks: [], ran: [], skipped: {} };
    const out = await runInBrowser(
      {
        profile: unit.profile,
        paths: unit.paths,
        runId: unit.runId,
        detail: unit.scenario?.name ?? "base standard steps",
        locks: o.locks,
        opened: o.opened,
        openBrowser: o.openBrowser,
        headed: o.headed,
        stop: o.stop,
        events: { log: unit.log, ...(o.events.queued ? { queued: o.events.queued } : {}) },
      },
      (session) => runQuoteFlow({ ...unit, ...(o.uiOptions ? { uiOptions: o.uiOptions } : {}), ...session }),
    );
    if (out.outcome === "ran") return out.result;
    if (out.outcome === "stopped-queued") {
      unit.log(`■ stopped while queued — ${out.reason}. Nothing was created.`);
      return { verdict: "STOPPED", runId: unit.runId, ...empty, stoppedReason: out.reason };
    }
    unit.log(`✗ REFUSED — ${out.message} Nothing was created.`);
    return { verdict: "REFUSED", runId: unit.runId, ...empty, refusal: out.message };
  };
}
