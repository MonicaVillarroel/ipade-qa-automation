// ══════════════════════════════════════════════════════════
// ── /api/core/bulk — the sweep, from the browser ───────────
// ══════════════════════════════════════════════════════════
//
// The FIRST tenant of `routes/`. `server.ts` is 1282 lines and is not being cut in the same move
// that adds to it — refactoring a file while extending it is two risks at once. It migrates by
// accretion; this route starts the pile.
//
// ── Why this route WRITES, when a refusal was the conservative option ──
//
// The decisive argument is not symmetry, it is capability: **the browser can already perform every
// write a small sweep performs**, by clicking `/api/core/run` N times. Refusing POST here removes not
// the capability but its ACCOUNTED version — the one with an accounting invariant, one summary, a
// stop between batches, and one coherent cleanup per child instead of N independent ones. Forbidding
// the orchestrator while permitting each of its parts protects a shape, not a property.
//
// The property "the browser does not write" fell on 2026-07-29, deliberately and with the reason
// recorded in `server.ts` where the refusal used to be. The invariants that DO hold are mechanisms,
// and a sweep through this route keeps all four:
//
//   1. the two-check write gate, on every write path — it lives inside `runQuoteFlow`, so the entry
//      point is irrelevant to it
//   2. the recovery ledger, per child run, appended before the next call
//   3. stop, and the restart refusal — this sweep registers in the SAME `inFlight` registry, so
//      `POST /api/restart` already answers 409 while it runs, and `/api/core/run/stop` reaches it
//   4. the server NEVER raises the data-plane cap
//
// ── (4) is the one that changes what this route can do, and it is deliberate ──
//
// The CLI sizes the lock cap from `--batch`, because its locks are process-owned and die with the
// process. The server's are SHARED between concurrent requests, so one request widening the cap
// widens everyone's — the clamp is the whole protection. There is therefore **no `cap` parameter
// here**, and a batch wider than the cap is clamped and SAID so.
//
// The consequence is honest self-limitation rather than a ban: a full-width sweep stays a CLI act by
// ECONOMICS, not by prohibition. At a cap of 5 a 207-product sweep is ~40 batches of ~25 s — about
// 17 minutes against the CLI's measured 73-90 s at batch 100. So the route STATES that arithmetic
// before it starts, and the wide case has a command composer instead of a refusal.

import type { EngagementPaths, EngagementPorts, OrgProfile } from "@rlm/contracts";
import { stampId } from "@rlm/contracts";
import { LOGIN_AS_EXCLUSIVE, logger, reachesWithLoginAs, runPersona, type OperationLocks } from "@rlm/infra";
import {
  browserUnitExecutor,
  formatGroupFlag,
  freezePricedFromRun,
  runBulkSweep,
  sweepWidth,
  type BrowserFactory,
  scenarioPrices,
  type BulkSweepResult,
  resolveScenario,
  ScenarioRefusedError,
  type FlowScenario,
  type FreezePricedResult,
  type PricedCompareRun,
  compareOptionsFrom,
  normalizeBulkCommand,
  type BulkCommand,
  listBaselines,
  pricedBaselineStatus,
  pricedCoverage,
  readBaselineHeader,
  readPricedBaseline,
  runPricedCompare,
  writePricedCompareResult,
} from "@rlm/run";
import { defaultNamingPolicy, STANDARD_STEPS, UI_STEPS, type FlowStep } from "@rlm/runtime";
import { renderBulkReportHtml, renderRegressionReport, renderReportHtml } from "@rlm/report";
import { lightningSessionOpener } from "@rlm/ui-test";
import { newInFlightRun, type InFlightRun } from "./in-flight";
import { announceRunAs, runErrorMessage, type OpenRunAs } from "./run-as";

/** What a sweep needs from the server, passed in rather than reached for. */
export interface BulkRouteContext {
  profile: OrgProfile;
  paths: EngagementPaths;
  /** Opens the persona the request names, with its cleanup identity — see `run-as.ts`. */
  openRunAs: OpenRunAs;
  locks: OperationLocks;
  /** The UI door's browser per quote. Absent → the Lightning session the single UI run opens. */
  openBrowser?: BrowserFactory;
  ports?: EngagementPorts;
  scenarios?: readonly FlowScenario[];
  /** The SAME map `/api/core/run` uses — that is what makes stop and the restart 409 work here. */
  inFlight: Map<string, InFlightRun>;
  buildSha: string | null;
  /** SSE frame sender, already headered by the caller. */
  send: (event: object) => void;
  now: Date;
  runShort: string;
}


/**
 * How long one batch of quote-flow runs takes — measured, not guessed.
 *
 * Exported because the Bulk FORM has to state the arithmetic before a run starts, and this is the
 * only part of it that can drift. The multiplication itself is safe to repeat in the browser; the
 * measured constant is not, and two copies of it would disagree the first time one is re-measured.
 */
export const SECONDS_PER_BATCH = 25;

/**
 * This BROWSER door's own ceiling on concurrent quotes — separate from, and never wider than, the
 * org's data-plane cap (`ctx.locks.capFor("data")` below). Enforced HERE, and SERVED to the dashboard
 * through `/api/operations` (`browserParallelMax`) the same way `secondsPerBatch` is — so the browser
 * reads the number rather than carrying a second copy of it. A hand-built request, or a stale page
 * still holding an old script, must not reach a wider concurrency than this door intends just because
 * the org's own cap happens to be higher. The CLI is NOT bound by this — its locks are process-owned
 * and it is the documented escape hatch for a wider sweep (see the file header's "wider or faster?"
 * argument), and that escape hatch is exactly what a 20-concurrent ceiling on the BROWSER is supposed
 * to preserve rather than quietly re-cap.
 */
export const BROWSER_PARALLEL_MAX = 20;

/**
 * The width arithmetic, stated before the run rather than discovered during it.
 *
 * A browser sweep is bounded by the plane cap, and a number that surprises someone 12 minutes in is
 * worse than one that reads badly up front.
 */
export function widthEstimate(products: number, batch: number): string {
  const batches = Math.ceil(products / Math.max(1, batch));
  const seconds = batches * SECONDS_PER_BATCH;
  const pretty = seconds < 120 ? `~${seconds} s` : `~${Math.round(seconds / 60)} min`;
  return `${products} product(s) in ${batches} batch(es) of ${batch} → ${pretty} at ~${SECONDS_PER_BATCH} s per batch`;
}

/**
 * One argument as a POSIX shell (and PowerShell, for the plain cases) reads it back WHOLE. Left bare when
 * it is a token no shell splits or expands; double-quoted with the four shell-special characters escaped
 * otherwise.
 *
 * Exists because the composed line is meant to be PASTED, and `bulk-quote.ts`'s parser takes exactly one
 * argv token per flag. Measured on the picker's one-click default group name, "Quote 1": unquoted it
 * arrived as `--group 01u…=Quote` plus a stray `1` — a single-member group on ONE id, which runs isolated.
 * So the pasted command ran every product on its own quote while looking like the grouped sweep the
 * operator built. The doc on `cliEquivalent` names that failure as worse than printing nothing.
 */
export function shellArg(value: string): string {
  if (/^[A-Za-z0-9_.,=:@%+\/\\-]+$/.test(value)) return value;
  return `"${value.replace(/[\\"$`]/g, (c) => `\\${c}`)}"`;
}

/**
 * The CLI command that does the same thing without the cap ceiling — the escape hatch for width.
 *
 * A hand-picked set is expressed as `--pbe`, NOT as `--products N`: the two select different
 * products, so printing the width form of a ticked set would hand over a command that sweeps
 * something else while looking like the same run. That is worse than printing nothing.
 */
export function cliEquivalent(orgConfig: string, command: BulkCommand, batch = command.batch): string {
  const parts = [`npm run bulk --`, shellArg(orgConfig)];
  const sel = command.selection;
  if (sel.kind === "picked") parts.push(`--pbe ${sel.pbeIds.join(",")}`);
  else parts.push(`--products ${sel.products}`);
  // Same reasoning as `--book` below: a grouped pick handed over without its grouping runs a DIFFERENT
  // sweep — N isolated quotes instead of the multi-line ones the operator built — while looking like
  // the same command. Composed by the same pair the CLI parses with (`formatGroupFlag`), and quoted,
  // because a group name is free text and the shell would otherwise split it — see `shellArg`.
  const group = sel.kind === "picked" ? formatGroupFlag(sel.groups, sel.pbeIds) : undefined;
  if (group) parts.push(`--group ${shellArg(group)}`);
  if (command.revenueKind) parts.push(`--kind ${command.revenueKind}`);
  if (batch) parts.push(`--batch ${batch}`);
  if (command.addresses) parts.push(`--addresses ${shellArg(command.addresses)}`);
  if (command.scenario) parts.push(`--scenario ${shellArg(command.scenario)}`);
  if (command.persona) parts.push(`--persona ${shellArg(command.persona)}`);
  // Included or the handed-over command runs a DIFFERENT sweep than the browser asked for — silently, in
  // the org's standard book instead of the chosen one. The CLI did not ACCEPT `--book` until the commands
  // were normalized: the line this printed was refused as an unknown flag when pasted.
  if (command.pricebookId) parts.push(`--book ${command.pricebookId}`);
  if (command.keep) parts.push("--keep");
  // What a flag cannot carry is SAID, as a shell comment the paste ignores — a composer that drops a
  // parameter silently is worse than none.
  const lost = [
    ...(sel.kind === "picked" && sel.attributeValues ? ["attribute picks"] : []),
    ...(command.sites ? ["explicit sites"] : []),
    ...(command.compareWith ? [`the comparison with "${command.compareWith}" (run npm run compare -- <org.json> --priced ${command.compareWith} --from-run <runId> afterwards)`] : []),
    ...(command.freezeAs ? [`the freeze as "${command.freezeAs}" (run npm run freeze --from-run afterwards)`] : []),
  ];
  if (lost.length) parts.push(`# not expressible as flags: ${lost.join(", ")}`);
  return parts.join(" ");
}

/**
 * Run a sweep, streaming progress.
 *
 * Mirrors `/api/core/run` deliberately, down to the order of the first two statements: the runId is
 * registered and sent BEFORE any work, because a run that cannot be stopped until it has already
 * started is a stop button that lies.
 *
 * ── Both doors, one route ──
 *
 * `door: "UI"` is `/api/ui/bulk`: the same sweep — selection, book, currency, address per quote, stop between
 * units, one report, one Test Run # — with each unit priced in its own browser (`browserUnitExecutor`). It
 * used to be a loop in the BROWSER over `/api/ui/run` plus a second route to fold the children into a report:
 * closing the tab ended the sweep halfway with no report, the set was never checked for one book and one
 * currency, and the fold had to re-derive every child's verdict from disk because the browser's word could
 * not be trusted. Here there is no word to trust — the server ran every unit.
 */
export async function postBulk(
  ctx: BulkRouteContext,
  body: unknown,
  orgConfigPath: string,
  door: "API" | "UI" = "API",
): Promise<void> {
  // ── Normalized first, by the normalizer `npm run bulk` reads its flags through ──
  //
  // The set (a pick wins over a stale width; neither is refused — a sweep's set is its cost and its
  // coverage, so it is never guessed), the batch, the kind, the strict booleans: `normalizeBulkCommand`.
  const normalized = normalizeBulkCommand(body, door);
  if (!normalized.ok) {
    ctx.send({ type: "error", message: `${normalized.errors.join("; ")} — nothing was started.` });
    return;
  }
  const command = normalized.command;
  const sel = command.selection;
  const pbeIds = sel.kind === "picked" ? sel.pbeIds : [];
  const products = sel.kind === "picked" ? sel.pbeIds.length : sel.products;

  // ── The default scenario is chosen by CAPABILITY, never by position ──
  //
  // `scenarios[0]` was the default and it was `create-quote`, whose steps stop at 2 — so every sweep
  // this route ever launched produced ZERO priced lines while reporting every product PASSED. The CLI
  // was unaffected only because it defaults by NAME to one that prices, which is two entry points
  // disagreeing about the same default. Measured: 0 of 2 and 0 of 6 products priced from the browser,
  // against 207 of 207 from the CLI.
  //
  // Asked of the step model rather than pinned to a name: a scenario prices when its steps include one
  // that provides `lineIds`. `runBulkSweep` refuses a non-pricing scenario anyway — this picks a good
  // default so the refusal is not the normal path.
  // A named scenario that does not exist is refused rather than replaced by the first one: running
  // something the caller did not ask for and reporting it under the name they DID ask for is the
  // trap the run route already names.
  const standardSteps = (door === "UI" ? UI_STEPS : STANDARD_STEPS) as readonly FlowStep[];
  let scenario: FlowScenario | undefined;
  try {
    scenario = resolveScenario(ctx.scenarios ?? [], command.scenario, {
      whenUnnamed: "first",
      prefer: (s) => scenarioPrices(s, standardSteps),
    });
  } catch (e) {
    if (!(e instanceof ScenarioRefusedError)) throw e;
    ctx.send({ type: "error", message: e.message });
    return;
  }

  // ── The etalons this sweep will use, checked BEFORE a single quote is created ──
  //
  // Both are file questions with immediate answers, and asked after the sweep they cost every quote it created:
  // a comparison with a label that does not exist, or a freeze onto an approved etalon (which the freeze refuses).
  if (command.compareWith) {
    const read = readPricedBaseline(ctx.paths, ctx.profile.org, command.compareWith);
    if (read.state !== "ok") {
      const have = listBaselines(ctx.paths, ctx.profile.org, "priced").map((b) => b.label);
      ctx.send({
        type: "error",
        message:
          `no readable priced baseline "${command.compareWith}" to compare with (${read.state}) — nothing was started.` +
          (have.length ? ` Frozen here: ${have.join(", ")}.` : " No priced baseline is frozen for this org yet."),
      });
      return;
    }
  }
  if (command.freezeAs) {
    const head = readBaselineHeader(ctx.paths, ctx.profile.org, "priced", command.freezeAs);
    // Only two states let the sweep start: no baseline under that label, or a readable CANDIDATE. Anything else
    // — unreadable, another org's file, a newer format — is a file the freeze will refuse to replace, so it is
    // refused now, before the first quote, rather than after every quote was created.
    if (head.state !== "absent" && head.state !== "ok") {
      ctx.send({
        type: "error",
        message:
          `a file already sits under "${command.freezeAs}" and cannot be replaced: ` +
          (head.state === "corrupt" ? head.error : `baseline version ${JSON.stringify(head.version)} is not one this build reads`) +
          " — pick a new label. Nothing was started.",
      });
      return;
    }
    if (head.state === "ok" && head.value["status"] !== "candidate") {
      ctx.send({
        type: "error",
        message:
          `"${command.freezeAs}" is an ${head.value["status"] === "approved" ? "APPROVED" : "unrecorded-status"} priced baseline, and a ` +
          "sweep saves only candidates — it would refuse to replace it after every quote was created. Pick a new " +
          "label — nothing was started.",
      });
      return;
    }
  }

  // Every refusal above comes BEFORE the run is registered: a run entered in `inFlight` and refused afterwards
  // was never started and never finished, so it stayed "running" and blocked a restart.
  const runId = stampId(ctx.now, ctx.runShort);
  const entry = newInFlightRun(runId, ctx.profile.org, ctx.now.toISOString());
  ctx.inFlight.set(runId, entry);
  ctx.send({ type: "start", runId, org: ctx.profile.org });

  // ── The cap, clamped and SAID ──
  //
  // Never silently narrowed: an operator who asked for 100 and silently got 5 reads the wall time as
  // the tool being slow rather than as their own number having been ignored.
  //
  // A UI sweep is clamped by the ENGINE, on the ui plane (cap 1 — one browser session per org), and has
  // no terminal twin to hand over: the width arithmetic and the CLI line below are the API door's.
  const orgCap = ctx.locks.capFor("data");
  const cap = Math.min(orgCap, BROWSER_PARALLEL_MAX);
  const asked = command.batch ?? cap;
  const batch = Math.min(asked, cap);
  // A UI sweep as a Login-As persona runs ONE unit at a time inside one exclusive hold — see the sweep below.
  const soloLoginAs = door === "UI" && reachesWithLoginAs(ctx.profile, command.persona);
  if (door === "UI") {
    // The width the ENGINE will use, computed by the engine's own function from the same inputs it receives —
    // the org's ui cap (`caps.ui`, default 1) and the batch passed below — so this line can never announce a
    // number the sweep does not run at.
    const uiCap = soloLoginAs ? 1 : ctx.locks.capFor("ui", ctx.profile.org);
    const { size: uiWidth } = sweepWidth(command.batch || undefined, uiCap); // `||`: the same truthiness the batch is passed with below
    ctx.send({
      type: "log",
      message:
        `${products} product(s), each quote in its own browser session, ${uiWidth} at a time — ` +
        (soloLoginAs
          ? `persona "${command.persona}" is reached with Login As, and ${LOGIN_AS_EXCLUSIVE}`
          : uiWidth < uiCap
            ? `the batch asked for; the ui plane's cap on "${ctx.profile.org}" is ${uiCap}`
            : `the ui plane's cap on "${ctx.profile.org}"`),
    });
  } else if (asked > cap) {
    const reason =
      cap === BROWSER_PARALLEL_MAX && BROWSER_PARALLEL_MAX < orgCap
        ? `${cap} — this browser door's own concurrency ceiling`
        : `${cap} — the data-plane cap`;
    ctx.send({
      type: "log",
      message:
        `batch ${asked} clamped to ${reason}. A server may not raise the data-plane cap: these locks ` +
        `are shared between concurrent requests, so widening it here would widen every other request's ` +
        `too. For a wider batch use the CLI: ${cliEquivalent(orgConfigPath, command, asked)}`,
    });
  }
  if (door === "API") {
    ctx.send({ type: "log", message: widthEstimate(products, batch) });

    // ── The terminal command, in the LOG rather than in a card ──
    //
    // It had a card of its own; the owner removed it from the UI on 2026-07-30. Deleting it outright
    // would have hidden the escape hatch, because the only other place it appeared was the clamp
    // message — and with the batch field gone the clamp can no longer fire from a browser, so that
    // message never prints. Here it lands beside the wall-time estimate, which is exactly where someone
    // deciding "this is too slow" is already reading, and it costs one line instead of a card.
    ctx.send({
      type: "log",
      message:
        `wider or faster? a terminal sizes its own concurrency — this browser is capped at ${cap}:\n` +
        `   ${cliEquivalent(orgConfigPath, command, 100)}`,
    });
  }

  // The sweep itself — run as it is, or inside a Login-As sweep's exclusive hold (below).
  const sweep = async (): Promise<void> => {
    try {
      const opened = await ctx.openRunAs(command.persona, ctx.profile);
      announceRunAs(ctx.send, opened);
      const stop = { reason: () => entry.stopReason, signal: entry.queueAbort.signal };
      const result = await runBulkSweep({
        profile: ctx.profile,
        paths: ctx.paths,
        conn: opened.conn,
        ...(opened.cleanup ? { cleanupConn: opened.cleanup.conn } : {}),
        persona: runPersona(opened, ctx.ports?.personas),
        naming: ctx.ports?.naming ?? defaultNamingPolicy,
        compare: compareOptionsFrom(ctx.ports).options,
        ...(ctx.ports?.requiredFields ? { requiredFields: ctx.ports.requiredFields } : {}),
        ...(scenario ? { scenario } : {}),
        standardSteps,
        method: door,
        ...(soloLoginAs ? { solo: LOGIN_AS_EXCLUSIVE } : {}),
        now: ctx.now,
        runId,
        runShort: ctx.runShort,
        // One Test Run# for the WHOLE sweep, minted by the sweep once nothing can refuse it any more — see
        // `BulkSweepRequest.mintTestRunNumber`.
        ...(opened.identity.verified ? { author: opened.identity.username } : {}),
        ...(door === "UI"
          ? {
              auth: "SF CLI token as a session cookie",
              execute: browserUnitExecutor({
                locks: ctx.locks,
                opened,
                openBrowser: ctx.openBrowser ?? lightningSessionOpener(),
                headed: command.ui?.headed ?? false,
                ...(command.ui?.uiOptions ? { uiOptions: command.ui.uiOptions } : {}),
                stop,
                events: { queued: (position) => ctx.send({ type: "queued", runId, position }) },
              }),
            }
          : {}),
        products,
        // Only when boxes were actually ticked: an empty array would read as "sweep nothing by hand"
        // and refuse, where the caller meant "select by role".
        ...(pbeIds.length ? { pricebookEntryIds: pbeIds } : {}),
        // Same "only when boxes were ticked" guard as `pricebookEntryIds` above — grouping is meaningless
        // without a hand-picked set, and `runBulkSweep` treats an empty object the same as absent anyway.
        ...(sel.kind === "picked" && sel.groups ? { groups: sel.groups } : {}),
        // Same guard: attributes picked by hand mean nothing for a role-selected sweep, where nothing
        // named which products they even are.
        ...(sel.kind === "picked" && sel.attributeValues ? { attributeValues: sel.attributeValues } : {}),
        ...(command.revenueKind ? { revenueKind: command.revenueKind } : {}),
        ...(command.addresses ? { addressesFrom: command.addresses } : {}),
        // `Array.isArray`, NOT `.length` — an EMPTY array is a caller saying "zero locations", and
        // dropping it here would turn that into "no opinion", which the scenario then answers with its
        // fixture. The single-run route carries the identical comment for the identical measured reason.
        ...(command.sites ? { sites: command.sites } : {}),
        // The UI door's batch is the engine's to clamp, on the ui plane — and to say so if one was asked.
        ...(door === "API" ? { batchSize: batch } : command.batch ? { batchSize: command.batch } : {}),
        // The book the etalon will describe. Threaded from the control bar beside the button rather than
        // defaulted here: a collect that quietly priced a different book would still save under the label
        // it was given, which is the one thing a label must never do.
        ...(command.pricebookId ? { pricebookId: command.pricebookId } : {}),
        // Cleanup defaults ON — `!== false` rather than `=== true`, so a body omitting the field gets
        // the safe behaviour. This writes to an org a client is shown.
        keep: command.keep,
        // Checked between batches, which is the granularity the sweep already stops at: a stop landing
        // mid-batch would leave that batch's cleanup to chance.
        shouldStop: stop.reason,
        // And the other moment a Stop can land: a child still waiting for its slot is cancelled, not started.
        stopSignal: stop.signal,
        log: (message) => ctx.send({ type: "log", message }),
        // The same structured step events the single-run door already turns into a live progress list —
        // threaded through per unit (see `BulkSweepRequest.onStep`) rather than reinvented, and keyed by
        // the unit's own label since several units run at once under `batchSize`.
        onStep: (unit, event) => ctx.send({ type: "step", unit, ...event }),
        // How many units have settled, out of the whole sweep — the browser's progress bar reads this;
        // see `BulkSweepRequest.onProgress` for why it only ever fires per BATCH.
        onProgress: (done, total) => ctx.send({ type: "progress", done, total }),
        // File only — the browser pane is fed by `log` above. Each child run binds its own `runId`,
        // so a 200-product sweep is readable per product without a directory per anything.
        logger: logger(door === "UI" ? "ui-bulk" : "bulk"),
        // Two renderers: the first is what each product's own run would use, the second builds the
        // sweep's single file — summary, index, and every quote's full report.
        renderHtml: renderReportHtml,
        renderBulkHtml: renderBulkReportHtml,
        locks: ctx.locks,
        buildSha: ctx.buildSha,
      });

      // ── The comparison, when one was asked for — BEFORE any freeze, so a sweep that is compared with a candidate
      // and saved as the next one is measured against the old one, not against itself ──
      //
      // `runPricedCompare` and the shared writer: the CLI's `compare --priced`, the same decision and the same
      // report. Stated per product, because a sweep-level PASS hides a product that was excluded or never measured.
      let compared: Record<string, unknown> | undefined;
      if (command.compareWith) {
        const startedAt = Date.now();
        ctx.send({ type: "log", message: `comparing the swept prices with priced baseline "${command.compareWith}"…` });
        const run = runPricedCompare({
          paths: ctx.paths,
          org: ctx.profile.org,
          label: command.compareWith,
          fromRun: result.runId,
          ...compareOptionsFrom(ctx.ports).options,
        });
        if (!run.ok) {
          ctx.send({ type: "log", message: `  ✗ not compared: ${run.message}` });
          compared = { ok: false, baseline: command.compareWith, refusal: run.refusal, message: run.message };
        } else {
          const written = writePricedCompareResult({
            paths: ctx.paths,
            profile: ctx.profile,
            run,
            fromRun: result.runId,
            startedAt,
            renderHtml: renderRegressionReport,
          });
          const status = pricedBaselineStatus(run.baseline);
          ctx.send({
            type: "log",
            message:
              `  ${run.verdict.verdict} against a ${status.toUpperCase()} etalon — ` +
              `${run.verdict.counts.critical} critical · ${run.verdict.counts.warning} warning · ${run.verdict.counts.info} info` +
              (pricedCoverage(run.comparison).note ? ` · ⚠ ${pricedCoverage(run.comparison).note}` : "") +
              (status === "approved" ? "" : " (a match says the computed prices did not change, not that they are right)"),
          });
          for (const p of run.comparison.products) {
            ctx.send({ type: "log", message: `    ${p.code}: ${p.status}${p.reasons?.length ? ` — ${p.reasons.join("; ")}` : ""}` });
          }
          compared = comparedSummary(command.compareWith, run, `/reports/${written.runId}/report.html`);
        }
      }

      // ── The promotion, when this run WAS a collection ──
      //
      // After the sweep, so it reads the report the sweep just wrote — the same file the CLI reads, through
      // the same `freezePricedFromRun`, with every refusal it owns: a sweep whose accounting does not add
      // up, one that stopped early, products that produced no priced line, a cleanup that did not finish.
      // A collection that quietly froze less coverage than it claims is the failure this guards.
      //
      // `replace: true` reaches a CANDIDATE only: the freeze refuses an approved etalon, or one with no
      // status, whatever this says. The candidate it replaces is archived under its own frozen date.
      let froze: FreezePricedResult | undefined;
      if (command.freezeAs) {
        ctx.send({ type: "log", message: `saving the swept prices as "${command.freezeAs}"…` });
        froze = freezePricedFromRun({
          paths: ctx.paths,
          org: ctx.profile.org,
          label: command.freezeAs,
          // WHO froze it. The server cannot know which person is at the keyboard, and inventing a name
          // would put a false author on an approved artifact — the same rule that forbids a test record
          // naming the wrong executor. "browser" says what is true: the act came through the UI.
          frozenBy: "browser",
          fromRun: result.runId,
          replace: true,
        });
        if (!froze.ok && froze.blockers?.length) {
          for (const b of froze.blockers) ctx.send({ type: "log", message: `  ⚠ ${b}` });
        }
        if (froze.ok && froze.archived) {
          ctx.send({ type: "log", message: `  previous etalon archived → ${froze.archived}` });
        }
        ctx.send({
          type: "log",
          message: froze.ok
            ? `  ✓ saved as a CANDIDATE — ${froze.products} product(s) · ${froze.lines} priced line(s). A candidate ` +
              "detects a change in computed prices; it is not a statement that they are right"
            : // Said as two halves on purpose: the run happened and the etalon did NOT move, and a reader
              // who only sees "collect finished" would believe the opposite.
              `  ✗ the sweep ran and cleaned up, but the etalon was NOT saved: ${froze.message}`,
        });
      }

      ctx.send({
        type: "done",
        result: summarise(result),
        reportUrl: `/reports/${result.runId}/report.html`,
        ...(froze
          ? {
              froze: {
                frozen: froze.ok,
                label: command.freezeAs,
                ...(froze.ok ? { status: froze.status, products: froze.products, lines: froze.lines, build: froze.build ?? null } : { refusal: froze.refusal, message: froze.message, blockers: froze.blockers ?? [] }),
              },
            }
          : {}),
        ...(compared ? { compared } : {}),
        // The freeze command, composed — kept for an ordinary sweep, where promotion is still a separate
        // decision made later. A priced etalon is promoted from a SWEEP, and the runId it needs is only
        // known here.
        ...(command.freezeAs
          ? {}
          : {
              freezeWith: `npm run freeze -- ${orgConfigPath} --label <kebab-case> --from-run ${result.runId}`,
            }),
      });
    } catch (e) {
      // `runBulkSweep` turns a product's failure into an outcome, so reaching here means something
      // outside the sweep broke — auth, a bad scenario splice, a missing fixture, a refused persona.
      ctx.send({ type: "error", message: runErrorMessage(e) });
    } finally {
      // Removed whatever happened: a registry holding finished runs would let a later Stop "succeed"
      // against a sweep that ended minutes ago, and would keep the restart button refusing forever.
      ctx.inFlight.delete(runId);
    }
  };

  if (soloLoginAs) {
    // A UI sweep as a Login-As persona holds the org's browser plane ALONE from BEFORE its identity is opened —
    // opening it IS the first switch — to its last unit, which then reuse the hold one at a time.
    try {
      await ctx.locks.withExclusive(
        { org: ctx.profile.org, plane: "ui", type: "UI sweep", detail: `as ${command.persona}`, exclusive: LOGIN_AS_EXCLUSIVE },
        sweep,
        {
          onQueued: (position) => ctx.send({ type: "queued", runId, position }),
          signal: entry.queueAbort.signal,
        },
      );
    } catch (e) {
      // Only the wait can land here — the sweep reports its own failures. Nothing was opened or created.
      ctx.send({ type: "error", message: runErrorMessage(e) });
      ctx.inFlight.delete(runId);
    }
  } else {
    await sweep();
  }
}

/**
 * A priced comparison slimmed to what `renderEtalonOutcome` (app-bulk.js) reads.
 *
 * Per product, the answer a reader asks for: which of its fields moved. A finding's key IS the product code,
 * and the findings list is capped at 25, so the browser cannot count them itself. `changed` is filled only for
 * a `compared` product — an excluded or unmeasured one carries its reasons instead, and its empty list is not a
 * match.
 */
export function comparedSummary(label: string, run: PricedCompareRun, reportUrl: string) {
  return {
    ok: true as const,
    baseline: label,
    baselineStatus: pricedBaselineStatus(run.baseline),
    verdict: run.verdict.verdict,
    counts: run.verdict.counts,
    products: run.comparison.products.map((p) => {
      const own = run.findings.filter((f) => f.key === p.code);
      if (p.status === "compared") return { ...p, changed: own.map((f) => f.field ?? f.status) };
      // Not compared: nothing "changed", and the reason is said — when the comparison gave none of its own, the
      // finding that marks the product carries it ("attempted and could not be measured…").
      const why = p.reasons?.length ? p.reasons : own.flatMap((f) => (f.note ? [f.note] : []));
      return { ...p, changed: [], ...(why.length ? { reasons: why } : {}) };
    }),
    marks: run.comparison.marks,
    coverage: pricedCoverage(run.comparison),
    findings: run.findings.slice(0, 25),
    reportUrl,
  };
}

/** The fields a browser needs; the full result stays in `report.json` beside the summary. */
/**
 * `BulkSweepResult` slimmed to what the browser reads — `renderBulkResult` (app-bulk.js) consumes
 * this exact shape for EITHER sweep kind, so both routes call THIS rather than each projecting its
 * own. A second projection drifts the moment a field is added here, and the tab that loses it is
 * whichever one the reader is not looking at — the same reason `listSweeps` below was deleted.
 */
export function summarise(r: BulkSweepResult) {
  return {
    runId: r.runId,
    because: r.because,
    currency: r.currency,
    pricebook: r.pricebook,
    release: r.release,
    counts: r.counts,
    accountingHolds: r.accountingHolds,
    fullWidth: r.fullWidth,
    ...(r.stoppedEarly ? { stoppedEarly: r.stoppedEarly } : {}),
    // Units whose cleanup did not finish — the one outcome where records remain in the org, so it is
    // carried even for products that PASSED. Absent when every unit cleaned up.
    ...(() => {
      const remaining = r.outcomes.filter((o) => o.cleanup?.status === "incomplete");
      return remaining.length
        ? { recordsRemain: remaining.map((o) => ({ code: o.code, runId: o.runId, openLines: o.cleanup?.openLines ?? 0 })) }
        : {};
    })(),
    // Only what failed. 207 passing rows belong in the summary report, not in an SSE frame.
    failures: r.outcomes
      .filter((o) => o.verdict !== "PASSED")
      .map((o) => ({ code: o.code, verdict: o.verdict, ...(o.error ? { error: o.error } : {}) })),
    // A sweep that produced exactly ONE quote is, at this point, no different from a single run — the
    // same "Open Salesforce" convenience belongs here too. Never sent for a wider sweep: two conflicting
    // "the" record for one button would be a lie about which quote it opens.
    ...(r.outcomes.length === 1 && r.outcomes[0]!.quoteId
      ? { singleQuoteId: r.outcomes[0]!.quoteId }
      : {}),
  };
}

// ── `listSweeps` was here and is DELETED, not deprecated ──
//
// It read past bulk runs off disk into its own shape. `/api/history` answers the same question for
// every kind of run, and the owner put bulk runs in the History tab on 2026-07-30 — at which point
// this was a second implementation of one question. Kept as a comment rather than as code because
// two listings of the same directory drift, and the stale one is whichever a reader happens to open.
