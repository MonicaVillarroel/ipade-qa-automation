// ══════════════════════════════════════════════════════════
// ── The quote flow as a RUN, callable by any entry point ───
// ══════════════════════════════════════════════════════════
//
// This is `scripts/e2e-quote.ts`'s `main()`, lifted out of the script.
//
// ── Why it had to move ──
//
// The flow was 470 lines inside a CLI script, so an HTTP route could not run it. The two honest
// options were to give the route its own copy or to move the logic where both can reach it, and a
// second copy of this particular procedure is the worst place in the codebase to have one: every
// trap it survived is encoded in its ORDER. Re-pricing before step 11 because steps 6 and 8 stale
// the prices; teardown before cleanup because an activated Order refuses deletion of its own
// Account; adopt before delete because a platform-created record has no lookup to cascade through;
// the report in `finally` because a failed run is the one someone needs a report for. A copy starts
// identical and then only one of them gets the next fix.
//
// ── Two rules this module follows that the script did not have to ──
//
// 1. **It never exits the process.** The script called `process.exit(1)` on a refused write gate
//    and on an unfinalised ledger. A route calling that would kill the server for every user. So a
//    refusal RETURNS a verdict and a failure THROWS; deciding what to do with either belongs to
//    the caller.
// 2. **All narration goes through `log`.** Not for tidiness — it is what lets the CLI print to a
//    console and the HTTP route stream the same lines to a browser without either owning the
//    wording. `runDiscovery` already takes `log` for the same reason, so this is the established
//    shape rather than a new one.
//
// ── What stays with the caller, and why it is not laziness ──
//
// The engagement's ports, its scenario module and its custom steps are Zone B, loaded by whoever
// composes the run — `custom/{client}/` is reachable from a script and from the server, and
// never from `base/`. This module takes the RESULT of that loading. It also takes the HTML
// renderer as a parameter: `rlm-run` may not import `rlm-report` (MODULE-MAP), and that edge is
// what keeps the report format swappable.

import type {
  BrowserDriver,
  CatalogRows,
  EngagementPaths,
  Log,
  NamingPolicy,
  OrgProfile,
  PricedLine,
  ReportRenderFn,
  RequiredFieldSet,
  RunPersona,
  ServerCallSummary,
  TraceSink,
} from "@rlm/contracts";
import {
  assertApiHeadroom,
  evaluateWriteGate,
  OperationCancelledError,
  OperationLocks,
  OrgConnection,
  QueueFullError,
  type OperationLease,
  type Plane,
  prefixSweepAllowed,
  readOpenRuns,
  readOrgClassification,
  readCsvFile,
  RecoveryLedger,
  retainedRuns,
  RunLease,
  type CsvRow,
} from "@rlm/infra";
import { readCapture } from "@rlm/discovery";
import {
  describeUndeclaredRead,
  resolveHandPickedProducts,
  resolveProductEntry,
  resolveTransactionContext,
  staleChoices,
  selectProducts,
  WriteSession,
  type ChainCheck,
  type FlowContext,
  type FlowStep,
  type ProductChoice,
  type RevenueKind,
  type UndeclaredRead,
  addressFromRow,
  addressLine,
  type TestAddress,
} from "@rlm/runtime";
import { FlowInterrupted, FlowStepFailed, FlowStopped, planFlow, type FlowOutcome, type StepEvent, type StepFailure } from "./flow";
import type { BudgetedStepFailure, StepAnswer } from "./navigator/navigator";
import { runFlowWithCleanup } from "./flow-lifecycle";
import { pricesOf, writeFlowReport, type CartPricesFile, type RunCleanupStatus } from "./flow-report";
import { etalonChecks, priceContextsOf } from "./etalon";
import { preflight, type PreflightCache } from "./preflight";
import type { CompareOptions } from "./compare";
import { chosenRefusal, poolRefusal, quoteFieldsRefusal, runCurrencyOf, type CurrencyOrigin } from "./run-currency";

/**
 * The shape a flow scenario must have for this runner to consume it.
 *
 * Named `FlowScenario`, NOT `Scenario`, and the collision is real rather than pedantic: `Scenario`
 * in `@rlm/contracts` is a *pricing* scenario (a product with a quantity and a term, for the
 * `ScenarioSource` port, removed 2026-09-22). Two different things under one word is how a call site
 * comes to import the wrong type and still compile — the same reason `FlowContext.scenarioCode`
 * exists beside `FlowContext.scenario`.
 */
export interface FlowScenario {
  name: string;
  /**
   * The short form that goes into RECORD NAMES, e.g. `Q1L` for `quote-with-one-line`. Absent → the
   * full `name` is used, which is the old behaviour and still correct for an org with no downstream
   * length limit.
   *
   * Two fields rather than one short name, because the two are read in different places and only one
   * of them is length-constrained: `name` is what a person types on the CLI and reads in the report,
   * where nothing truncates it; `code` is what survives a billing or provisioning integration that
   * caps the field. Collapsing them would make every CLI invocation cryptic to save characters in a
   * place the CLI never reaches.
   */
  code?: string;
  what?: string;
  steps?: readonly string[];
  /**
   * Custom steps to splice in, keyed by the step they follow — with an optional UI twin.
   *
   * ONE scenario, two doors: a scenario is DATA and the executor is orthogonal to it, so the same entry carries
   * both implementations rather than the engagement declaring two scenarios that drift apart. The runner picks
   * `uiStep` for a UI run and `step` otherwise; an entry with no twin makes a UI run refuse BY NAME, which is
   * the honest state while a step has only one door.
   */
  customSteps?: readonly { after: string; step: FlowStep; uiStep?: FlowStep }[];
  context?: Record<string, unknown>;
  /**
   * Screen facts this engagement's pages show, which the base asserts but does not KNOW.
   *
   * A tab caption and a banner's wording are facts about one org until proven standard, so a step that checks
   * them must be HANDED them (CLAUDE.md hard rule #2). Separate from `context`, which answers a different
   * question — what the ORG's own defaults are.
   */
  screenFacts?: Record<string, unknown>;
  quoteFields?: Record<string, unknown>;
  /**
   * Values for fields a record's CREATE FORM requires, by object then API name — the DECLARED source of the
   * create-form plan (rlm-runtime `create-form.ts`). Both doors read it, so a value named here reaches the
   * record whichever door creates it. A value the form does not offer is refused by name before anything
   * is created.
   */
  fieldValues?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  locationsFile?: string;
  /**
   * Fixture whose FIRST row is this scenario's default quote address. Separate from
   * `locationsFile` on purpose: a scenario can bind an address without running the locations step at
   * all, which is the whole point of a no-locations scenario. A caller-supplied address wins.
   */
  addressFrom?: string;
  pricingProcedure?: string;
  /**
   * Which kind of revenue step 5's product must produce. Defaulted to `recurring` HERE, not in
   * `selectProducts`: the module refuses to guess, and this flow's own answer is recurring because
   * every step after 5 measures MRR or a margin band.
   */
  revenueKind?: RevenueKind;
  productCount?: number;
  discountPercent?: number;
  /**
   * Values for required product attributes the capture cannot resolve on its own — no `DefaultValue`,
   * no picklist value flagged `IsDefault`. Keyed exactly like the capture's own `attributes` rows,
   * `{productCode}|{attributeCode}`, so filling this in means reading `catalog.json` and copying the
   * same key back. See `requiredAttributesFor` (select-products.ts).
   *
   * This is the ONE place an attribute VALUE that cannot be derived belongs — the attribute's NAME and
   * whether it is required are still read from the capture, never pinned here.
   */
  attributeValues?: Record<string, string>;
  /**
   * Whether this scenario's product choice must be reachable through EITHER door — true by default,
   * because the owner's goal is that one scenario with one set of data gives one result regardless of
   * executor. Opting out (`false`) asks the API's widest-pool question instead, and then the two doors
   * may legitimately choose differently; the UI door keeps the restriction regardless (mechanics).
   */
  doorPortable?: boolean;
  /** Product fields a selected product must match (field → allowed values); see `SelectProductsInput.productWhere`. */
  productWhere?: Readonly<Record<string, readonly string[]>>;
  because?: Record<string, string>;
}

export interface QuoteRunRequest {
  profile: OrgProfile;
  paths: EngagementPaths;
  /** The identity the run ACTS as — the persona under test. */
  conn: OrgConnection;
  /**
   * The identity that answers the write gate and does teardown, adoption and cleanup — the policy's
   * cleanup persona. Absent → `conn` does both, as before personas existed. `WriteSession` says why
   * the two are separate and what it checks before accepting them.
   */
  cleanupConn?: OrgConnection;
  naming: NamingPolicy;
  /** Loaded by the caller from Zone B. Absent → the base's standard steps with no client inputs. */
  scenario?: FlowScenario;
  /** The base's standard step list. The caller has already spliced nothing; splicing happens here. */
  standardSteps: readonly FlowStep[];
  /** Which executor is driving. Part of every record name and of the report. */
  method: "API" | "UI";
  /**
   * The browser, for a UI run — the `BrowserDriver` PORT, so this module never learns Playwright exists.
   *
   * **Its lifetime is the caller's, deliberately.** This function returns after the report is written, and
   * the video is only finalised when the browser closes — so a `runQuoteFlow` that closed it would either
   * finish before its own evidence existed, or have to own the report's video slot. The caller opens it,
   * hands it over, and closes it in a `finally`.
   *
   * Absent on an API run. A UI step supplied no browser refuses BY NAME (`requireBrowser`) rather than
   * dying on an undefined property halfway through a chain.
   */
  browser?: BrowserDriver;
  /**
   * Close the browser and hand back its video — called ONCE, after the flow and BEFORE the report.
   *
   * This exists because of an ordering the report forced: Playwright finalises a video only when the
   * browser closes, so a report written while the browser is still open can never carry one. Rather than
   * move browser ownership in here (its lifetime would then have to span cleanup and the report, which is
   * exactly what makes ownership unclear), the caller supplies a closer and this function decides WHEN.
   *
   * Idempotent from the caller's side: it is also safe for the caller's own `finally` to close again.
   */
  finishBrowser?: () => Promise<{ video: string | null; serverCalls?: ServerCallSummary }>;
  /**
   * Extra scenario inputs a UI step reads by name — a stage, a forecast category, a renamed caption.
   *
   * ── Why this exists: without it the options were UNREACHABLE ──
   *
   * UI steps read `f.scenario["stage"]` and friends, and this function used to build `flow.scenario` from a
   * fixed set of keys — so every one of those options had a default and no way to supply anything else. A
   * control that cannot be set is a control that configures nothing, which this project has shipped once
   * before and does not intend to again.
   *
   * Merged FIRST so the typed fields below still win: an option bag must not be able to overwrite the sites
   * or products a caller resolved deliberately.
   */
  uiOptions?: Record<string, unknown>;
  /**
   * How this run authenticated, in one phrase, for the report's Environment card.
   *
   * Supplied rather than inferred because the renderer used to GUESS it from `method` and printed
   * "SF CLI frontdoor" for every UI run — which became false the day the session moved to a `sid` cookie.
   * A client-facing report stating how it reached the org must not be guessing.
   */
  auth?: string;
  /**
   * The Salesforce user this run acts as, for the report's Environment card.
   *
   * Supplied by the caller because the caller already has it: the auth strategy resolves a username while
   * resolving credentials, so querying the org again for something already in hand would be a second source
   * of one truth. Empty in every report until the owner asked for it — a client-facing report that does not
   * name the acting user leaves a reader unable to find the records or to know whose permissions applied.
   */
  author?: string;
  /**
   * WHO this run acted as and who cleaned up, as the caller proved it. Recorded in `report.json`, and
   * compared against the persona a priced etalon was frozen under. Absent → not recorded, and a
   * comparison says it could not check.
   */
  persona?: RunPersona;
  now: Date;
  runShort: string;
  runId: string;
  /** Step selection overrides. Absent → the scenario's own `steps`. */
  only?: readonly string[];
  skip?: readonly string[];
  /**
   * Site rows supplied by the caller, REPLACING the scenario's fixture file.
   *
   * This is how the browser form drives locations: it resolves its own rows (a count from the
   * fixture pool, one named site, or a typed address) and hands them over already chosen. The
   * alternative — passing a count and letting this module pick — would put the choice somewhere the
   * user cannot see it, and an unseen choice cannot be reproduced from a report.
   */
  sites?: readonly CsvRow[];
  /**
   * The postal address this run's quote is bound to, as one row. Same shape as a site row, because it
   * comes from the same fixture pool — `addressFromRow` maps whichever column names it carries.
   *
   * Independent of `sites`: a run with NO locations still binds an address, and that is the case this
   * exists for. Absent → the scenario's `addressFrom` decides; absent there too → no address, which
   * the report states rather than leaving blank.
   */
  quoteAddress?: CsvRow;
  /**
   * A price-book entry chosen BY HAND, overriding the scenario's role-based selection.
   *
   * The form has a product picker; a picker whose choice the run ignores is a control that
   * configures nothing, and this UI already shipped one of those once. When the entry is not in the
   * capture the run REFUSES rather than falling back to a role-based choice — "we ran something else
   * instead" is the answer nobody wants to find in a report.
   */
  pricebookEntryId?: string;
  /**
   * MULTIPLE hand-picked price-book entries, for one quote carrying more than one line — the manual
   * twin of `productCount` (which picks N by role instead). Resolved through the same
   * `resolveHandPickedProducts` (`@rlm/runtime`) the bulk sweep's own hand-pick uses, which is what
   * proves the whole set lives in the resolved price book and shares one currency before anything is
   * created — a mixed-book or mixed-currency pick is refused rather than silently narrowed.
   *
   * Mutually exclusive with `pricebookEntryId` and `productCount`: each is a different answer to "which
   * products", and preferring one silently would run something the caller did not ask for.
   */
  pricebookEntryIds?: readonly string[];
  /**
   * Attribute values chosen BY HAND for this run's product(s) — the browser's manual attribute
   * picker, as opposed to the scenario's own `FlowScenario.attributeValues` (an engagement-level
   * default). Keyed exactly like the capture's own `attributes` rows and like the scenario field it
   * sits beside: `{productCode}|{attributeCode}`. Merged over the scenario's own map with THIS one
   * winning per key — request wins over scenario, the same precedence `productCount` already has —
   * so a person picking a value for one attribute does not have to repeat the engagement's other
   * defaults just to be heard on the one they touched.
   *
   * Reaches `requiredAttributesFor` as its `provided` argument, so a manual pick that the picklist
   * does not actually offer REFUSES the same way an engagement's bad default would, rather than
   * being typed onto the record.
   */
  attributeValues?: Record<string, string>;
  /**
   * The fields the engagement declares its steps depend on (`EngagementPorts.requiredFields`), checked by
   * preflight as the ACTING user before anything is created. Absent → that half of preflight is INERT, said.
   */
  requiredFields?: RequiredFieldSet;
  /** What this run's sweep has already asked the org — see `PreflightCache`. Absent → this run asks afresh. */
  preflightCache?: PreflightCache;
  /**
   * ISO currency for the records this run creates. Omitted → the org default, which is every run's
   * behaviour up to now.
   *
   * Supplied by the caller because the currency is a property of the SELECTION, not of the book: a
   * price book can carry entries in more than one currency for the same product, so only the chosen
   * entries answer it. A sweep computes it once and hands the same answer to every child.
   */
  currency?: string;
  /**
   * Set ONLY by a sweep, on the currency it hands a unit when nobody named one: `"sweep-selection"`. Such a
   * currency is a hand-off, not an intent — the unit creates its records in it exactly as before and applies
   * none of the named-currency checks (`run-currency.ts`). No entry point accepts it from outside.
   */
  currencyOrigin?: CurrencyOrigin;
  /**
   * The price book to price in. Omitted → the org's standard book, read live.
   *
   * Needed alongside `currency` and not implied by it: a run resolves its OWN context, so a child that
   * is handed an entry from another book would still price into the standard one. The platform said this
   * plainly — once the currency was fixed, the same products failed again, this time because the entry
   * belonged to a book the Quote was not on.
   */
  pricebookId?: string;
  quantity?: number;
  /**
   * How many products to place, chosen BY ROLE from the capture — the bulk pricing sweep.
   *
   * A per-run override of the scenario's own `productCount`, so a sweep needs no scenario edit: the
   * scenario says WHAT KIND of run this is, the request says how wide. Every product gets its own
   * checks inside step 5, including "unit price matches the capture", so a sweep of 50 products is
   * 50 independent price comparisons and one pricing call — see `priceQuote`.
   *
   * Mutually exclusive with `pricebookEntryId`, and the run REFUSES when both are given: one names a
   * single entry by hand and the other asks for N by role. Silently preferring either would run
   * something the caller did not ask for.
   */
  productCount?: number;
  /**
   * Skip this run's HTML report, keep its JSON.
   *
   * Set by a bulk sweep: one summary HTML instead of one per product — the owner's call, and the
   * reason 207 report files is not a report. The data files stay, because they are the evidence and
   * the material a priced baseline is frozen from.
   */
  skipHtml?: boolean;
  /**
   * This run's own Test Run# (`TR0001`, …), assigned by the route layer for a genuine top-level run.
   * Absent for a bulk sweep's per-product calls — the sweep's own summary carries the number instead.
   */
  testRunNumber?: string;
  /**
   * Asked between steps; a returned string stops the run with that reason.
   *
   * A stop is routed through the same `finally` as a failure, so teardown and cleanup still happen.
   * Anything else would leave an Account, an Opportunity and a Quote behind in a client-facing org —
   * and a stop button that strands records is worse than none, because it implies the opposite.
   */
  shouldStop?: () => string | null;
  /**
   * Structured step boundaries, forwarded to `runFlow` — see `StepEvent` there for why they exist
   * instead of a regex over the log.
   *
   * Threaded through the REQUEST rather than subscribed to elsewhere, because both doors already build
   * one of these and neither should have to know how a flow is run to watch it.
   */
  onStep?: (event: StepEvent) => void;
  /**
   * Asked when a step is about to fail — `RunFlowOptions.onStepFailure`, with the run's own budget check
   * added, because only the run holds the connection the budget is read through. Set by a door running
   * in navigator mode and by nothing else; absent, a failing step fails as it always has.
   */
  onStepFailure?: (failure: BudgetedStepFailure) => Promise<StepAnswer>;
  /** Leave the records in the org, with the ledger trail retained so they stay deletable. */
  keep?: boolean;
  /** Resolve and plan everything, write NOTHING. */
  dryRun?: boolean;
  log: (line: string) => void;
  /**
   * The structured log, separate from `log` above — and the two names are unfortunate but the
   * rename is not free, so the distinction is stated here instead.
   *
   * `log` is PROGRESS: a curated, aligned, numbered narrative composed for a person watching a run
   * happen, on a terminal or in the browser. It is a display.
   *
   * `logger` is the RECORD: what the tool believed, kept on disk with `org` and `runId` on every
   * line so a failure can be read back days later, across runs, without opening a report.
   *
   * They are deliberately NOT fed from one another. Progress lines interpolate product codes, an
   * address and expected-against-actual prices — piping them into a record's `msg` would put client
   * payload in a file that is shared across engagements, which is the one invariant that lets a
   * single log file exist at all.
   */
  logger?: Log;
  /**
   * The run's trace sink, when tracing is on. Absent → nothing is traced, which is the default.
   *
   * Threaded through the request for the same reason `onStep` is: both doors already build one of
   * these and neither should have to know how a flow is run. The RUNNER is what stamps `step` onto
   * it (see the `onStep` wrapper below), because only the runner knows where a step begins — the
   * driver and the connection making the requests do not.
   *
   * One instance per run, created against `traceDir(runId)`. That is what makes `setStep` mutation
   * safe: a bulk sweep's children hold different sinks and cannot see each other's step.
   */
  trace?: TraceSink;
  /**
   * `renderReportHtml` from `rlm-report`, injected because `rlm-run` may not import it.
   * Typed loosely for the same reason — the contract is enforced at the composition root.
   */
  /**
   * Which priced etalon this run compares its computed prices against.
   *
   * Absent → resolved from disk when exactly ONE exists for the org. Several and unnamed is REFUSED
   * rather than guessed: comparing against an etalon nobody chose would report its verdict as if it
   * had been chosen. None is the normal state of a new org, and the report says so as INFO.
   */
  pricedBaseline?: string;
  /**
   * The engagement's severity policy and waivers, for the etalon rows — `compareOptionsFrom(ports)`, the
   * same options the offline compare is given, so a waived deviation does not fail the run and pass the
   * compare. Absent → base defaults, as for a compare with no engagement.
   */
  compare?: CompareOptions;
  renderHtml: ReportRenderFn;
  /**
   * Locks registry. Omitted → the run takes no lock, which is only right for a one-off script.
   *
   * The run takes ONE slot, on the plane its executor contends on: `ui` for a UI run, `data` for an
   * API run — see `planeFor`. It WAITS for it (`acquireOrWait`): a second run launched while one holds
   * the slot queues and starts when the first releases, rather than being refused. Nothing is read
   * from or written to the org while queued.
   */
  locks?: OperationLocks;
  /**
   * A slot the caller ALREADY holds for this run — the run then asks `locks` for nothing and releases
   * nothing; the holder's own `finally` does.
   *
   * Exists for the UI door, where the scarce resource is the browser session itself: the route opens
   * the browser BEFORE it can call this function (the driver is a parameter), so a run that only took
   * its slot in here would already be a second driver on the org's session pool while it waited —
   * the exact thing the ui cap exists to prevent. The route therefore takes the ui slot first, then
   * opens the browser, then passes the lease in.
   */
  lease?: OperationLease;
  /**
   * Fires when the operator stops the run while it is still QUEUED — the one moment `shouldStop`
   * cannot reach, because no step boundary exists yet to read it at. The ticket is cancelled and the
   * run ends STOPPED with nothing created. Ignored once the slot is held: from then on `shouldStop`
   * is the mechanism, and it cleans up.
   */
  stopSignal?: AbortSignal;
  /**
   * The run did not fit and is waiting, at this position (1 = next) — called on enqueue and again as
   * it moves up. Threaded through the request for the reason `onStep` is: both doors build a frame
   * sender and neither should have to know how a slot is taken to show "Queued · #2". The progress
   * `log` says the same thing in words regardless.
   */
  onQueued?: (info: { position: number }) => void;
  buildSha?: string | null;
}

/**
 * Which plane a run contends on — the measured fix for a cap that was inert.
 *
 * Every run took `data`, UI and API alike, so the documented `ui: 1` never had an acquirer: two UI runs
 * on one org ran together on one browser session, which is the case the cap was measured for. A UI run
 * holds the `ui` slot ONLY. It does write through the API as well, but a handful of records against a
 * plane measured at 100 concurrent sweeps is not contention, and a second slot would make the strip
 * count one run twice and the release order a question. One run, one slot, on the plane it is scarce on.
 */
export function planeFor(method: "UI" | "API"): Plane {
  return method === "UI" ? "ui" : "data";
}

/**
 * `STOPPED` is its own verdict, separate from `FAILED`, because nothing was found to be wrong. A
 * stopped run that reported FAILED would put a red row in the history for a decision someone made
 * deliberately — and the next reader would go looking for the defect.
 *
 * `INTERRUPTED` is the same argument for a cause nobody chose: the org ended the browser session
 * mid-run. Infrastructure, not a finding — and the distinction is not cosmetic, because a flaky
 * session that can paint a regression report red is a report people learn to discount
 * (ARCHITECTURE — Reliability, item 3). It exits 2, the code the doors already use for *did not test
 * what it was asked*, never 1.
 */
export type QuoteRunVerdict = "PASSED" | "FAILED" | "STOPPED" | "INTERRUPTED" | "REFUSED" | "PLANNED";

/**
 * What the CHECKS say about a verdict the control flow reached. This is the gate, not a helper.
 *
 * ── The defect it closes ──
 *
 * `PASSED` used to be a statement about control flow alone: the flow returned, cleanup ran, nothing
 * threw. But a run's checks do not all come from the flow. The priced-etalon comparison is appended
 * AFTER `runFlow` returned (see the call site), and its FAIL row landed in a report that correctly read
 * `failed` — `stepResultsOf` derives a step's status from its checks — beside a console line saying
 * `✓ PASSED` and an exit code of 0. The report and the verdict told two stories about one run, and the
 * verdict is the half every caller acts on: the CLI's exit code, `bulk`'s per-product row, and the
 * browser route's `ok`.
 *
 * ── Why an aggregation, and not an `if` beside the append ──
 *
 * An `if` at the etalon call site would fix today's instance and leave the mechanism: the next thing
 * appended after the flow — a post-run integrity read, a cleanup assertion — would be invisible in
 * exactly the same way. Stated here, `PASSED` MEANS "no check failed", so a later post-flow check is
 * covered by construction instead of by whoever adds it remembering this.
 *
 * ── The three rules, and where each comes from ──
 *
 * `INFO` never fails a run. The etalon's own NOT COMPARABLE row is INFO, and a run that could not
 * compare has not found a defect. Prior art reached the same rule independently: its verdict
 * aggregation keeps EXCLUDED rows out of the assessment rather than counting them as findings.
 *
 * Only `PASSED` is overturned. `FAILED` and `REFUSED` already carry their own reason and are already
 * non-green; `STOPPED` is a decision somebody made, and it exits 130; `INTERRUPTED` is the org ending
 * the session, and its checks are the partial evidence of a run that did not finish — overturning it
 * to FAILED would report a product defect for an infrastructure event. A false PASS is the only verdict
 * a reader mistakes for a clean run, so it is the only one the checks may overrule.
 *
 * An in-flow failure never arrives here: `runFlow` throws `FlowStepFailed` on the first FAIL check, so
 * a FAIL that survives to a PASSED verdict can only have been appended after the flow. The message says
 * that rather than guessing at it.
 */
export function decideRunVerdict(
  reached: QuoteRunVerdict,
  checks: readonly ChainCheck[],
): { verdict: QuoteRunVerdict; error?: string } {
  if (reached !== "PASSED") return { verdict: reached };
  const failed = checks.filter((c) => c.status === "FAIL");
  if (!failed.length) return { verdict: "PASSED" };
  return {
    verdict: "FAILED",
    error:
      `${failed.length} check(s) FAILED after the flow completed — ` +
      failed
        .map(
          (c) => `step ${c.step}: ${c.what} (expected ${c.expected ?? "—"}, got ${c.actual ?? "—"})`,
        )
        .join("; "),
  };
}

export interface QuoteRunResult {
  verdict: QuoteRunVerdict;
  runId: string;
  checks: readonly ChainCheck[];
  ran: readonly string[];
  skipped: Record<string, string>;
  /**
   * Scenario fields a step read without declaring them — on EVERY verdict, including a run that wrote no
   * report. Information about the steps' declarations; it never moves `verdict`. Absent on a run that was
   * refused or only planned: no step's method was called, so there was nothing to observe.
   */
  undeclaredReads?: readonly UndeclaredRead[];
  /** Absolute path to the written report, when one was written. */
  reportHtml?: string;
  reportCounts?: { passed: number; failed: number; skipped: number };
  quoteId?: string;
  quoteName?: string;
  /** Set when the write gate refused: the reason, verbatim. */
  refusal?: string;
  /** Set when the run was stopped on request. Not an error — nothing was found to be wrong. */
  stoppedReason?: string;
  /** Set when the org ended the session mid-run. Infrastructure — nothing was found to be wrong. */
  interruptedReason?: string;
  /** Set when the run threw. */
  error?: string;
  /** True when `keep` left the records in place. Same fact as `cleanup.status === "retained"`. */
  retained?: boolean;
  /** True when the ledger still had open lines at the end — records may remain. Same as `cleanup.status === "incomplete"`. */
  trailOpen?: boolean;
  /**
   * How cleanup ended, on EVERY path that opened a write session — a FAILED or STOPPED run included, which
   * used to report nothing, so the browser said "anything created was cleaned up" without having checked.
   */
  cleanup?: RunCleanupStatus;
  /** Set when the report could not be written — the run's result stands, but there is no file to open. */
  reportError?: string;
  /**
   * The prices AS THE ENGINE COMPUTED THEM, per line, with the quote's own totals.
   *
   * Returned rather than only written into the report, because a priced baseline is promoted from
   * a sweep's RESULT: while these numbers existed solely inside `report.html` the only way to
   * freeze them was to re-parse 207 rendered files, which is not a source of truth. The report
   * still receives the same object — one read, two consumers.
   */
  prices?: { lines: readonly PricedLine[]; subtotal?: number; grandTotal?: number };
}

/** A scenario whose custom step names an anchor that is not in the flow. Costs nothing — pre-gate. */
export class ScenarioSpliceError extends Error {
  constructor(
    readonly unplaceable: readonly { id: string; name: string; after: string }[],
    readonly anchors: readonly string[],
  ) {
    super(
      unplaceable
        .map((p) => `step ${p.id} ("${p.name}") wants to follow step "${p.after}", which is not in this flow`)
        .join("; ") + `. Available anchors: ${anchors.join(", ")}`,
    );
    this.name = "ScenarioSpliceError";
  }
}

/**
 * Splice an engagement's custom steps into the standard list.
 *
 * A custom step may follow ANOTHER CUSTOM STEP, which the first version did not allow: it only
 * considered standard ids as anchors, so `{after: "6"}` — where 6 is itself custom — matched nothing
 * and the step **silently vanished**. The run then passed, reporting 32 checks over the steps that
 * did run, with no mention of the one that never did. It was found by counting step numbers in a
 * green report, which is not a way to find things.
 *
 * So: insert repeatedly while any insertion is possible, then REFUSE whatever is left by name.
 */
export function spliceCustomSteps(
  standardSteps: readonly FlowStep[],
  customSteps: readonly { after: string; step: FlowStep }[] = [],
): FlowStep[] {
  const steps: FlowStep[] = [...standardSteps];
  const pending = [...customSteps];
  for (let placed = true; placed && pending.length; ) {
    placed = false;
    for (let i = 0; i < pending.length; i++) {
      const at = steps.findIndex((s) => s.id === pending[i]!.after);
      if (at < 0) continue;
      steps.splice(at + 1, 0, pending[i]!.step);
      pending.splice(i, 1);
      placed = true;
      break;
    }
  }
  if (pending.length) {
    throw new ScenarioSpliceError(
      pending.map((p) => ({ id: p.step.id, name: p.step.name, after: p.after })),
      steps.map((s) => s.id),
    );
  }
  return steps;
}

/** Render a check list as aligned lines. Shared so the console and the browser read identically. */
export function formatChecks(checks: readonly ChainCheck[]): string[] {
  const mark = (s: string) => (s === "PASS" ? "✓" : s === "FAIL" ? "✗" : "·");
  return checks.map((c) => {
    const detail =
      c.status === "FAIL"
        ? `   expected ${c.expected} · actual ${c.actual}`
        : c.status === "INFO"
          ? `   ${c.actual}`
          : "";
    return `${mark(c.status)} step ${c.step}  ${c.what.padEnd(44)}${detail}`;
  });
}

/** One live price book entry, as `staleChoices` reads it. */
export type LiveEntryRow = { Id: string; IsActive: boolean; Product2Id: string; Pricebook2Id: string; UnitPrice: number | null };

/** The step that puts the chosen entries on a quote. Without it in the plan the entries are never used. */
const PLACES_ENTRIES = "5";

/**
 * The decision `runQuoteFlow` takes before anything is written: do the chosen entries still stand in the org?
 *
 * Apart from the flow so it can be driven without an org. It reads only when a step that places the entries
 * will run — a quote-only run over a stale capture is still a valid run. A failed read is NOT answered here:
 * it rejects, and the caller has written nothing yet. `refusal` is the whole sentence the run ends with.
 */
export async function confirmChoicesLive(
  read: (soql: string) => Promise<LiveEntryRow[]>,
  products: readonly ProductChoice[],
  pricebookId: string,
  willRun: readonly string[],
): Promise<{ refusal?: string; confirmed?: number }> {
  if (!products.length || !willRun.includes(PLACES_ENTRIES)) return {};
  const stale = await staleChoices(read, products, pricebookId);
  if (stale.length) {
    return {
      refusal:
        `the capture this run chose products from no longer matches the org — ${stale.join("; ")}. ` +
        `The catalog changed after it was taken; run \`npm run discover\` and run again. Nothing was created.`,
    };
  }
  return { confirmed: products.length };
}

/**
 * The run, in two layers: THIS one takes the org's slot and holds it for the whole run; the one below
 * it does the work. Split so the slot is released on every exit — a refusal, a plan error, a throw from
 * auth — without wrapping a thousand lines in a `try`, and so a queued run holds nothing but its ticket.
 *
 * ── The slot, before the org is touched at all ──
 *
 * Taken here, ahead of the budget and the gate, rather than beside the session as it used to be: a
 * queued run then holds NOTHING — no session, no ledger, no context it could have read an hour before it
 * starts — and the status strip shows it from its first second. Reads take no lock, so a dry run takes
 * no slot either: it writes nothing and must not wait behind runs that do.
 *
 * A run that is cancelled while waiting ends STOPPED, like a Ctrl-C between steps, with the one
 * difference said out loud: nothing was created, so there is nothing to clean up. A queue that is full
 * is a REFUSAL — the same shape as the write gate's, for the same reason: the tool declined to start,
 * and a verdict that reads as a test outcome would be a false one.
 */
export async function runQuoteFlow(req: QuoteRunRequest): Promise<QuoteRunResult> {
  const { profile, scenario, method, runId, log } = req;
  const empty = { checks: [] as ChainCheck[], ran: [] as string[], skipped: {} as Record<string, string> };
  const rec = req.logger?.withFields({ org: profile.org, runId, method });

  // "quote flow", not "e2e:quote" — the latter is the npm script's name, and this line is read by
  // people. `e2e` needed explaining, which is the test a label fails. Printed BEFORE the wait, so a
  // queued line has a run to belong to.
  log(
    `── quote flow · org "${profile.org}" · run ${runId}` +
      `${req.buildSha ? ` · build ${req.buildSha.slice(0, 7)}` : ""} ──`,
  );

  // A lease passed in is the caller's — it was taken before the browser opened, and the caller's own
  // `finally` releases it after the browser closes. Only a slot taken HERE is released here.
  let own: OperationLease | undefined;
  if (!req.lease && req.locks && !req.dryRun) {
    const plane = planeFor(method);
    try {
      own = await req.locks.acquireOrWait(
        {
          org: profile.org,
          plane,
          type: "quote flow",
          // The scenario NAME is what the status strip shows, so it always has one. Without an engagement
          // scenario the run is the base's standard steps, and saying so beats falling back to the
          // operation type — which used to render as the npm script name, `e2e:quote`.
          detail: scenario?.name ?? "base standard steps",
        },
        {
          onQueued: (position) => {
            log(
              `⏳ queued · position ${position} — the ${plane} plane on "${profile.org}" is held; ` +
                `nothing is created while waiting`,
            );
            req.onQueued?.({ position });
          },
          ...(req.stopSignal ? { signal: req.stopSignal } : {}),
        },
      );
    } catch (e) {
      if (e instanceof OperationCancelledError) {
        const stoppedReason = e.reason ?? "stopped while queued";
        log(`■ stopped while queued — ${stoppedReason}. Nothing was created.`);
        rec?.warn("quote flow finished", { verdict: "STOPPED", checks: 0, failed: 0, stoppedReason });
        return { verdict: "STOPPED", runId, ...empty, stoppedReason };
      }
      if (e instanceof QueueFullError) {
        log(`✗ REFUSED — ${e.message} Nothing was created.`);
        rec?.warn("quote flow finished", { verdict: "REFUSED", checks: 0, failed: 0, error: e.message });
        return { verdict: "REFUSED", runId, ...empty, refusal: e.message };
      }
      throw e;
    }
  }

  try {
    return await runQuoteFlowInSlot(req);
  } finally {
    own?.release();
  }
}

/**
 * What goes into RECORD names for a scenario — its short code, falling back to its full name for a scenario
 * that declares none. One rule for the run and for anything that shows a name before the run: the dashboard
 * derived its own (the full name) and showed a name no record carried.
 */
export function recordCodeOf(scenario: Pick<FlowScenario, "name" | "code"> | undefined): string | undefined {
  return scenario?.code ?? scenario?.name;
}

async function runQuoteFlowInSlot(req: QuoteRunRequest): Promise<QuoteRunResult> {
  const { profile, paths, conn, naming, scenario, method, now, runShort, runId, log } = req;
  const empty = { checks: [] as ChainCheck[], ran: [] as string[], skipped: {} as Record<string, string> };
  // Resolved once here so the log line below states the same value the records will carry.
  const scenarioCode = recordCodeOf(scenario);

  // Bound ONCE, and this binding is the whole segregation mechanism: `org` and `runId` on every
  // record are what let one shared file answer "this run", "this org", and "every warning for this
  // org across all runs". Directories can answer only the middle one.
  const rec = req.logger?.withFields({ org: profile.org, runId, method });
  rec?.info("quote flow started", {
    scenario: scenario?.name ?? "base default",
    ...(scenarioCode ? { scenarioCode } : {}),
    ...(req.buildSha ? { buildSha: req.buildSha.slice(0, 7) } : {}),
    ...(req.dryRun ? { dryRun: true } : {}),
    ...(req.keep ? { keep: true } : {}),
  });

  log(
    `0. scenario   ${scenario?.name ?? "base default"}` +
      (scenario?.what ? ` — ${scenario.what}` : "") +
      ` · naming prefix "${naming.testDataPrefix}"` +
      // Stated because the code is what a reader will actually see in the org, and a scenario with no
      // code of its own spends its whole name there — which is the thing worth noticing in the log.
      (scenarioCode ? ` · records "${scenarioCode}"${scenario?.code ? "" : " (no code — full name)"}` : ""),
  );

  // ── 1. budget and the gate, before anything is created ──
  const before = await assertApiHeadroom(conn);
  // Through the cleanup identity when there is one — the same connection `WriteSession.open` will read
  // the gate through, so a dry run and a real run cannot answer the gate differently.
  const classification = await readOrgClassification(req.cleanupConn ?? conn);
  const verdict = evaluateWriteGate(profile, classification);
  log(
    `1. org        api v${await conn.apiVersion()} · "${classification.name}" · ` +
      `IsSandbox ${classification.isSandbox} · headroom ${before.remaining}/${before.max}`,
  );
  if (!verdict.allowed) {
    // RETURNED, not exited. The script could `process.exit(1)`; a route doing that takes the server
    // down for everyone, and a refusal is a legitimate answer rather than a crash.
    log(`✗ write gate REFUSED — nothing was created. ${verdict.refusal}`);
    return {
      verdict: "REFUSED",
      runId,
      ...empty,
      ...(verdict.refusal ? { refusal: verdict.refusal } : {}),
    };
  }
  log(`   gate PASSED · ${verdict.because}`);
  log(
    `   clientFacing ${profile.clientFacing === true} → prefix sweeps ` +
      `${prefixSweepAllowed(profile) ? "ALLOWED" : "BANNED (deletion by recorded Id only)"}`,
  );

  // ── 2. every org fact this run depends on, READ ──
  // The currency is not one of them: it is named (by the caller, else by the scenario) or handed down by a
  // sweep, and `run-currency.ts` says which. A named one restricts the selection and is checked below, after
  // the plan and before the first record.
  const runCurrency = runCurrencyOf(req, scenario?.context);
  const namedCurrency = runCurrency.named;
  const ctx = await resolveTransactionContext(conn, {
    ...(scenario?.context ?? {}),
    // AFTER the scenario spread: the caller naming a currency or a book is the more specific statement
    // of intent, and a scenario default that overrode it would let the records disagree with the entries
    // that were actually selected — which is the failure both fields exist to prevent.
    ...(runCurrency.currency ? { currency: runCurrency.currency, currencyOrigin: runCurrency.origin! } : {}),
    ...(req.pricebookId ? { pricebookId: req.pricebookId } : {}),
    now,
  });
  log("2. resolved   every value below was read from this org, not assumed:");
  for (const [what, from] of Object.entries(ctx.resolvedFrom)) {
    // The close date's rule and its resulting value on one line — the rule alone ("now + 30d") is
    // not checkable against the org afterwards, and the value alone hides how it was chosen.
    const value = what === "Opportunity.CloseDate" ? ` → ${ctx.closeDate}` : "";
    log(`   ${what.padEnd(30)} ${from}${value}`);
  }
  if (scenario?.because) {
    log("   engagement decisions:");
    for (const [what, why] of Object.entries(scenario.because)) log(`     · ${what}: ${why}`);
  }

  const quoteFields = scenario?.quoteFields ?? {};

  // Sites are resolved BEFORE the gate is opened. A malformed CSV must fail with nothing created —
  // parsing it after the Account exists would leave a record behind for a mistake that had nothing
  // to do with the org.
  //
  // Caller-supplied rows WIN over the scenario's fixture, and are stated as such: a run whose sites
  // came from a form must not read as though it used the engagement's file.
  let sites: CsvRow[] = [];
  let sitesSource: string | undefined;
  // The CSV on disk, for the door that uploads a FILE rather than inserting rows. Set only in the fixture
  // branch, and that asymmetry is the honest one: caller-supplied rows have no file, so a UI run given them
  // must refuse by name instead of silently uploading a fixture whose row count contradicts what it will
  // then assert. See `StandardScenario.sitesFile`.
  let sitesFile: string | undefined;
  // Named `runVerdict`, not `verdict`: the write gate above already owns that word in this scope.
  let runVerdict: QuoteRunVerdict = "FAILED";
  // `req.sites` DEFINED is an answer, even when it is empty. It used to be tested with `?.length`,
  // which made "zero sites, deliberately" indistinguishable from "no opinion" — so a form reading
  // "0 — no locations" fell through to the scenario's fixture and created THREE. Measured 2026-07-30.
  if (req.sites) {
    sites = [...req.sites];
    sitesSource = "supplied by the caller";
    log(
      sites.length
        ? `   locations   ${sites.length} site(s) ${sitesSource} · columns ${Object.keys(sites[0] ?? {}).join(", ")}`
        : `   locations   none — zero sites requested by the caller (the scenario's fixture is NOT used)`,
    );
  } else if (scenario?.locationsFile) {
    sitesFile = `${paths.root}/${scenario.locationsFile}`;
    sites = readCsvFile(sitesFile);
    sitesSource = scenario.locationsFile;
    log(`   locations   ${sites.length} site(s) from ${sitesSource} · columns ${Object.keys(sites[0] ?? {}).join(", ")}`);
  }

  // ── The address the QUOTE is bound to — a different question from the sites ──
  //
  // Sites say where service is delivered; this says which postal address the quote belongs to, and it
  // applies to a run with no locations at all. Resolution order, and it mirrors the sites' exactly:
  // what the caller sent wins; otherwise the FIRST row of the scenario's fixture, deterministically,
  // so a CLI run and a form run of the same scenario bind the same address rather than one binding
  // none. No address at all is still a valid run — the report then says so in as many words.
  let quoteAddress: TestAddress | undefined;
  let quoteAddressSource: string | undefined;
  if (req.quoteAddress) {
    quoteAddress = addressFromRow(req.quoteAddress as Record<string, unknown>);
    quoteAddressSource = "supplied by the caller";
  } else if (scenario?.addressFrom) {
    const pool = readCsvFile(`${paths.root}/${scenario.addressFrom}`);
    quoteAddress = addressFromRow(pool[0]);
    quoteAddressSource = `first row of ${scenario.addressFrom}`;
  }
  if (quoteAddress) {
    log(`   quote addr  ${addressLine(quoteAddress)} · ${quoteAddressSource}`);
  }

  // ── the product, chosen BY ROLE from the capture (hard rule #2) ──
  //
  // The rule lives in `selectProducts`, not here: it was four lines in the script and they chose a
  // One-Time product, which made MRR zero and every margin assertion downstream vacuous.
  let products: ProductChoice[] = [];
  // What the named-currency check needs to know about HOW the products were chosen (see below, after the plan).
  let captureRead = false;
  let poolCurrencies: Record<string, number> | undefined;
  const entries = new Map<string, { currency?: string; pricebook?: string }>();
  const revenueKind = scenario?.revenueKind ?? "recurring";

  // One entry by hand, N by role, or a hand-picked SET — never more than one of the three. Preferring
  // any of them silently would run something the caller did not ask for and report it under the name
  // they did ask for, which is the same defect a named-but-missing scenario is refused for.
  if (req.pricebookEntryId && (req.productCount ?? 0) > 1) {
    log(
      `✗ REFUSED — a hand-picked price-book entry and a ${req.productCount}-product sweep are ` +
        `alternatives: one names a single entry, the other asks for many by role. Pick one.`,
    );
    return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {} };
  }
  // A quantity applies to ONE chosen entry. With a role-based selection or a hand-picked set it was simply
  // ignored, so a run asked for 3 of something built a quote of 1 and said nothing.
  if (req.quantity != null && req.quantity !== 1 && !req.pricebookEntryId) {
    log("✗ REFUSED — a quantity applies to one chosen price-book entry; this run chose its products another way. Nothing was created.");
    return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal: "a quantity needs a single chosen price-book entry" };
  }
  if (req.pricebookEntryIds?.length && req.pricebookEntryId) {
    log(
      `✗ REFUSED — a hand-picked LIST of ${req.pricebookEntryIds.length} entries and a single ` +
        `hand-picked entry are two different answers to "which products". Pick one.`,
    );
    return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {} };
  }
  if (req.pricebookEntryIds?.length && (req.productCount ?? 0) > 0) {
    log(
      `✗ REFUSED — a hand-picked LIST of ${req.pricebookEntryIds.length} entries and a ` +
        `${req.productCount}-product sweep by role are alternatives: one names the products, the ` +
        `other asks for that many chosen automatically. Pick one.`,
    );
    return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {} };
  }

  // Request wins over scenario, key by key — the same precedence `productCount` already has.
  const attributeValues =
    scenario?.attributeValues || req.attributeValues
      ? { ...(scenario?.attributeValues ?? {}), ...(req.attributeValues ?? {}) }
      : undefined;

  // ── The API door records a manual pick; it does not WRITE one ──
  //
  // `req.attributeValues` reaches `resolveProductEntry`/`selectProducts` exactly like an engagement's
  // own `scenario.attributeValues` — it changes what the CAPTURE-side resolution decides the line
  // "should" carry. But nothing in the API door's own step (`stepProducts`/`placeProducts`) ever writes
  // an attribute field onto a `QuoteLineItem` — only the UI door's Configure panel does that, by
  // clicking through the browser. So a manual pick sent through THIS field on an API run is truthfully
  // a request the platform's own automatic resolution is free to ignore, and the run says so up front
  // rather than letting a report imply the value landed on the record.
  if (method === "API" && req.attributeValues && Object.keys(req.attributeValues).length) {
    log(
      `   ⚠ ${Object.keys(req.attributeValues).length} attribute value(s) were picked manually, but ` +
        `the API door has no mechanism to write them onto a QuoteLineItem — only the UI door's ` +
        `Configure panel does. What the line actually carries is whatever this org resolves on its own.`,
    );
  }

  try {
    const capture = readCapture(paths, profile.org);
    captureRead = true;

    // A hand-picked SET wins the same way a single hand-picked entry does — see `pricebookEntryIds`.
    if (req.pricebookEntryIds?.length) {
      const picked = resolveHandPickedProducts(
        capture.catalog as CatalogRows,
        req.pricebookEntryIds,
        ctx.pricebookId,
        attributeValues ?? {},
      );
      if ("refused" in picked) {
        log(`✗ REFUSED — ${picked.refused}`);
        return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal: picked.refused };
      }
      products = picked.chosen;
      log(`   product     ${picked.because}`);
    } else if (req.pricebookEntryId) {
      const picked = resolveProductEntry(capture.catalog as CatalogRows, req.pricebookEntryId, {
        ...(req.quantity != null ? { quantity: req.quantity } : {}),
        ...(scenario?.discountPercent != null ? { discountPercent: scenario.discountPercent } : {}),
        ...(attributeValues ? { attributeValues } : {}),
      });
      if (!picked) {
        log(
          `✗ the chosen price-book entry ${req.pricebookEntryId} is not in this org's capture — ` +
            "nothing was created. Re-run discovery, or pick again from the current catalog.",
        );
        return {
          verdict: "REFUSED",
          runId,
          ...empty,
          refusal: `price-book entry ${req.pricebookEntryId} is not in the capture for ${profile.org}`,
        };
      }
      products = [picked.chosen];
      log(`   product     ${picked.because}`);
    } else {
    const selection = selectProducts(capture.catalog as CatalogRows, {
      pricebookId: ctx.pricebookId,
      // A NAMED currency restricts the choice to its entries. Unnamed → the selection's own rule, as before.
      ...(namedCurrency ? { currency: namedCurrency.currency } : {}),
      revenueKind,
      // Request wins over scenario — the same precedence as `sites` and `quoteAddress`.
      ...(() => {
        const count = req.productCount ?? scenario?.productCount;
        return count ? { count } : {};
      })(),
      ...(scenario?.discountPercent != null ? { discountPercent: scenario.discountPercent } : {}),
      ...(attributeValues ? { attributeValues } : {}),
      ...(scenario?.productWhere ? { productWhere: scenario.productWhere } : {}),
      // ── ONE pool for both doors, plus one limitation that belongs to only one of them ──
      //
      // `requireCatalogued` is unconditional, and the ruling behind it is that the API must observe the SAME
      // logic as the UI. Being offered by a catalog is a business fact — measured, 9 products on this org
      // are priced and in no category, so the API could sell what no salesperson can reach. One definition of
      // sellable means a scenario means the same thing through either door.
      //
      // `requireUniqueName` was the UI's alone at first — the catalog browser searches by NAME only, and
      // 65 names here are shared; the API addresses by Id and does not care. That reasoning held until the
      // goal above it was set (2026-07-31): one and the same scenario, with one and the same data, must give
      // the same result regardless of the door it is tested through. Two doors choosing two different
      // products IS a different result, measured: the parity audit found the API asserting one code and the
      // UI another, with per-product comparability lost.
      //
      // So the rule now comes from the SCENARIO, not from the door: a flow scenario is door-portable by
      // default and both doors restrict to the pool BOTH can reach. A scenario that deliberately wants the
      // API's widest pool opts out (`doorPortable: false`) — and then it is asking a coverage question, not a
      // parity one, and its two doors may legitimately differ. The UI door keeps the restriction regardless:
      // for it this is mechanics, not policy. An API bulk sweep is untouched — its width is catalog coverage;
      // a UI sweep keeps the same mechanics restriction (bulk.ts).
      requireCatalogued: true,
      ...(method === "UI" || scenario?.doorPortable !== false ? { requireUniqueName: true } : {}),
    });
    products = selection.chosen;
    poolCurrencies = selection.poolCurrencies;
    if (products.length) {
      log(
        `   product     ${products
          .map(
            (p) =>
              `${p.code} @ ${p.expectedUnitPrice} (${p.sellingModel?.name})` +
              (p.discountPercent != null ? ` −${p.discountPercent}%` : ""),
          )
          .join(" · ")}`,
      );
      log(`               by role — ${selection.because}`);
    } else {
      log(
        `   product     NOTHING matches "${revenueKind}" — ${selection.because}. Step 5 will skip ` +
          "rather than fall back to a product of the wrong kind.",
      );
    }
    }
    // Each chosen entry's currency and book, from the capture it was chosen from — what the run's pricing
    // context states (`priceContextsOf`), never read off the priced lines.
    const pbeRows = (capture.catalog as CatalogRows)["pbes"] ?? [];
    for (const p of products) {
      const row = pbeRows.find((r) => r["Id"] === p.pricebookEntryId);
      const ccy = row?.["CurrencyIsoCode"];
      const book = row?.["Pricebook2.Name"];
      entries.set(p.code, {
        ...(typeof ccy === "string" && ccy ? { currency: ccy } : {}),
        ...(typeof book === "string" && book ? { pricebook: book } : {}),
      });
    }
  } catch (e) {
    log(`   product     no capture to choose from (${(e as Error).message}) — step 5 will skip`);
  }

  // The plan is decided BEFORE the gate opens. A selection that cannot work — "step 3 only", when
  // recipients need a quote — is a plan error, and a plan error must cost nothing.
  const skip = req.skip;
  // ── A UI run refuses a custom step that drives the other door ──
  //
  // Custom steps are Zone B and are spliced by the scenario, which knows nothing about the executor. Without
  // this, `--scenario flow-end-to-end` through the browser would have run steps 4, 6 and 8 through the API and
  // labelled the whole report `method: "UI"`. Refused BY NAME and BEFORE anything is created, exactly as a
  // missing standard UI step is — a plan error must cost nothing. See `FlowStep.executor`.
  // Resolve each custom step to the twin that drives THIS door, before anything is checked or spliced.
  const custom = (scenario?.customSteps ?? []).map((c) => ({
    after: c.after,
    step: method === "UI" ? (c.uiStep ?? c.step) : c.step,
  }));
  // Only steps this run will actually EXECUTE. A scenario may carry a custom step the selection excludes, and
  // refusing over a step nobody asked for would block a legitimate partial run — measured immediately: asking
  // for steps 1-7 was refused because step 8 had no UI twin yet.
  const selectedIds = req.only ?? scenario?.steps;
  const wrongDoor = custom.filter(
    (c) =>
      method === "UI" &&
      (c.step.executor ?? "API") !== "UI" &&
      (!selectedIds || selectedIds.includes(c.step.id)) &&
      !(req.skip ?? []).includes(c.step.id),
  );
  if (wrongDoor.length) {
    throw new Error(
      `this scenario's custom step(s) ${wrongDoor.map((c) => `${c.step.id} (${c.step.name})`).join(", ")} ` +
        `drive the API, and this is a UI run. A UI test acts only through the browser, so they would have ` +
        `reported a UI verdict over an API act. Give each a UI implementation declaring executor: "UI", or ` +
        `run a scenario without them. Nothing was created.`,
    );
  }

  // ── The MIRROR rule: an API run cannot execute a UI-only custom step ──
  //
  // Step 10 exists only through the browser — its Integration Procedure carries
  // `IsWebCompEnabled = false`, so no API path exists on the org (measured three ways). An API run
  // therefore DROPS such a step and says so; asked for it BY NAME, it refuses instead — a silent skip
  // and a silent execution are the same defect in opposite directions. The UI door's refusal above is
  // this rule's twin; both exist so `method` can never claim more than what actually ran.
  const uiOnly = custom.filter((c) => method !== "UI" && (c.step.executor ?? "API") === "UI");
  const uiOnlyAsked = uiOnly.filter((c) => req.only?.includes(c.step.id));
  if (uiOnlyAsked.length) {
    throw new Error(
      `step(s) ${uiOnlyAsked.map((c) => `${c.step.id} (${c.step.name})`).join(", ")} have only a UI ` +
        `implementation — no API path exists on this org. Run them through the UI door. Nothing was created.`,
    );
  }
  for (const c of uiOnly) {
    log(`   step ${c.step.id} (${c.step.name}) is UI-only on this org — not part of an API run`);
  }

  // A scenario-derived `only` (never an explicit `req.only` — that path already threw above if it
  // named a dropped step) must drop the same ids `uiOnly` just dropped from `custom`, or `planFlow`
  // is asked to run a step that `spliceCustomSteps` was never given: "no step 10 in this flow" from a
  // scenario that never claimed step 10 needed asking for, only inherited it as its own default.
  const only = req.only ?? scenario?.steps?.filter((id) => !uiOnly.some((c) => c.step.id === id));

  const steps = spliceCustomSteps(req.standardSteps, custom.filter((c) => !uiOnly.includes(c)));
  const plan = planFlow(steps, {
    ...(only ? { only } : {}),
    ...(skip ? { skip } : {}),
  });
  log(`3. plan       ${only ? `steps ${only.join(",")} from the scenario` : "every step"}`);
  for (const p of plan.planned) {
    log(
      `   ${p.skipped ? "○" : "●"} step ${p.step.id.padEnd(2)} ${p.step.name.padEnd(24)} ${p.step.tag}` +
        (p.skipped ? `  — ${p.skipped}` : ""),
    );
  }
  log(`   ledger      ${paths.ledgerFile(profile.org)}`);

  // ── A NAMED currency, checked against everything this run would do with it ──
  //
  // After the plan, because only what will be PLACED is judged: a scenario that stops before the product step
  // creates its records in the named currency whatever the catalog holds. Before `--dry-run` returns and before
  // the first record, because each of these ends as a platform error several steps in, with records already made.
  if (namedCurrency) {
    const placesProducts = plan.willRun.includes(PLACES_ENTRIES);
    const currencyRefusal =
      quoteFieldsRefusal(namedCurrency, quoteFields) ??
      poolRefusal({
        named: namedCurrency,
        placesProducts,
        captureRead,
        poolCurrencies,
        ...(ctx.pricebookName ? { pricebook: ctx.pricebookName } : {}),
      }) ??
      chosenRefusal({
        named: namedCurrency,
        placesProducts,
        chosen: products.map((p) => {
          const ccy = entries.get(p.code)?.currency;
          return { code: p.code, ...(ccy ? { currency: ccy } : {}) };
        }),
      });
    if (currencyRefusal) {
      log(`✗ REFUSED — ${currencyRefusal}`);
      return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal: currencyRefusal };
    }
  }

  // ── The chosen entries, read LIVE — a stale capture refuses before anything exists ──
  //
  // Only when a step that places them will run: a quote-only run on a stale capture is still a valid run.
  // Before `--dry-run` returns, because a dry run that says "ready" over entries the org deleted is the
  // tick that means nothing. See `staleChoices` for the measured failure.
  const live = await confirmChoicesLive(
    async (q) => (await conn.query<LiveEntryRow>(q)).records,
    products,
    ctx.pricebookId,
    plan.willRun,
  );
  if (live.refusal) {
    log(`✗ REFUSED — ${live.refusal}`);
    return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal: live.refusal };
  }
  if (live.confirmed) {
    log(`   entries     ${live.confirmed} chosen price book entr${live.confirmed === 1 ? "y" : "ies"} confirmed live`);
  }

  // ── Preflight — may THESE identities do what THIS plan asks? ──
  //
  // Asked of the org as the acting user and as the cleanup user, after the plan is final and before
  // `--dry-run` returns — a dry run that says "ready" for a persona who cannot create a Quote is the tick that
  // means nothing. Every blocker at once; see `preflight.ts` for what was measured without it.
  const pre = await preflight({
    conn,
    ...(req.cleanupConn ? { cleanupConn: req.cleanupConn } : {}),
    steps: plan.planned.filter((p) => !p.skipped).map((p) => p.step),
    keep: !!req.keep,
    ...(req.requiredFields ? { requiredFields: req.requiredFields } : {}),
    ...(req.preflightCache ? { cache: req.preflightCache } : {}),
  });
  for (const line of pre.lines) log(line);
  if (pre.blockers.length) {
    const refusal = `preflight found ${pre.blockers.length} blocker(s): ${pre.blockers.join("; ")}. Nothing was created.`;
    log(`✗ REFUSED — preflight found ${pre.blockers.length} blocker(s); nothing was created`);
    for (const b of pre.blockers) log(`   ✗ ${b}`);
    return { runId, verdict: "REFUSED", checks: [], ran: [], skipped: {}, refusal };
  }

  if (req.dryRun) {
    log("--dry-run: everything resolved and NOTHING written.");
    return { verdict: "PLANNED", runId, ...empty, ran: plan.willRun };
  }

  // ── 3. the run ──
  const ledger = new RecoveryLedger(paths.ledgerFile(profile.org), runId, profile.org);
  const session = await WriteSession.open({ conn, ...(req.cleanupConn ? { cleanupConn: req.cleanupConn } : {}), ledger });
  // "This run is executing" for every OTHER process: `npm run cleanup` refuses a run whose lease is live, so
  // an explicit cleanup in a second terminal cannot delete records this run is about to use. Taken after the
  // gate (nothing exists before it) and released right after the run's own cleanup, below.
  const lease = RunLease.acquire(ledger.file, runId);
  // The org's slot is already held — `runQuoteFlow` took it before step 1, so nothing above this line
  // ran while another run held the plane, and nothing below can start a second driver on it.

  let ranChecks: readonly ChainCheck[] = [];
  // Scenario fields a step read without declaring them. Held HERE, outside every try, and handed to the
  // runner and to the teardowns: an ordinary throw from a step carries no outcome, and a list owned by the
  // run is the only one that survives it.
  const undeclaredReads: UndeclaredRead[] = [];
  // The runner's own outcome, held from the moment it exists. It is what a report is written from when a
  // step throws outright: that throw carries no outcome, and without this the run left no report at all.
  let liveOutcome: FlowOutcome | undefined;
  // What cleanup OWES — the teardowns and the adoption rules — is no longer collected here. It is decided
  // in one place, `runFlowWithCleanup`, from the runner's outcome and on every way out of the steps.
  // Kept OUTSIDE the try so a failed run still produces a report; `runWithCleanup` rethrows past it.
  let outcomeForReport: FlowOutcome | undefined;
  let runError: string | undefined;
  const flowProduced: Record<string, unknown> = {};
  let reportPrices: CartPricesFile | undefined;
  const priceContexts = () =>
    priceContextsOf({
      products,
      method,
      entryOf: entries,
      ...(ctx.currency ? { currency: ctx.currency } : {}),
      ...(ctx.pricebookName ? { pricebook: ctx.pricebookName } : {}),
      ...(scenario?.discountPercent != null ? { discountPercent: scenario.discountPercent } : {}),
      ...(scenario?.name ? { scenario: scenario.name } : {}),
      ...(req.persona ? { persona: req.persona.id } : {}),
    });
  /**
   * Locations AS THE ORG HAS THEM at the end of the run — including whether their addresses were
   * validated. Read rather than echoed back from the fixture, which is the whole point: the fixture
   * says what we asked for, the org says what happened.
   */
  let reportLocations: Array<{ name?: string; address: string; validated?: string }> | undefined;

  /**
   * Close the browser and keep its video — ONCE, whoever asks first.
   *
   * Two callers, deliberately: the cleanup hook closes it the moment the last UI step is done (so the
   * recording ends on the run's last real frame rather than on 36 seconds of a static page — measured,
   * see the call site), and the post-flow path closes it for every exit that never reached cleanup.
   * Idempotent because "the caller's own `finally` may close again" is part of `finishBrowser`'s
   * contract, and a second close must not produce a second log line or lose the video path.
   */
  let runVideo: string | null = null;
  let browserClosed = false;
  const closeBrowserOnce = async (): Promise<void> => {
    if (browserClosed || !req.finishBrowser) return;
    browserClosed = true;
    try {
      const closed = await req.finishBrowser();
      runVideo = closed.video;
      if (runVideo) log(`   video      ${runVideo}`);
      // The page's server calls — the place to look when a step failed on what the screen showed.
      const sc = closed.serverCalls;
      if (sc) {
        log(`   server     ${sc.total} call(s) recorded · ${sc.failed.length} failed${sc.path ? ` → ${sc.path}` : ""}`);
        for (const line of sc.failed.slice(0, 10)) log(`              ✗ ${line}`);
        if (sc.failed.length > 10) log(`              … ${sc.failed.length - 10} more in the file`);
      }
    } catch (e) {
      // Swallowed: a browser that fails to close is a teardown problem, and reporting it as the run's
      // error would blame the wrong thing for a run that may well have passed.
      log(`   ⚠ the browser did not close cleanly: ${(e as Error).message}`);
    }
  };

  let stoppedReason: string | undefined;
  let interruptedReason: string | undefined;
  /** How `runWithCleanup` said cleanup ended — on the rethrow path too (`onCleanupSettled`). */
  let cleanupSettled: { cleanedUp: boolean; retained: boolean; cleanupError?: string } | undefined;

  try {
    const flow: FlowContext = {
      session,
      ctx,
      naming,
      runShort,
      now,
      method,
      // The browser, when one is driving. `runQuoteFlow` neither opens nor closes it: its lifetime spans
      // the whole run including the report, and a function that returns before the report is written
      // cannot own it. The caller opens it, passes it here, and closes it in its own `finally`.
      ...(req.browser ? { browser: req.browser } : {}),
      // The CODE when the scenario declares one, the name only as a fallback: record names have a
      // length budget the downstream systems impose, and the report carries the readable name anyway.
      ...(scenarioCode ? { scenarioCode } : {}),
      scenario: {
        // First, so the deliberate values below cannot be overwritten by a loose bag.
        ...(req.uiOptions ?? {}),
        // The engagement's own screen facts — captions and banner wording the base asserts without knowing.
        ...(scenario?.screenFacts ?? {}),
        // The app a UI run drives, from the ORG config rather than the scenario: which app renders a
        // record is a fact about the org, and it must not vary between two scenarios on one org. Placed
        // after the screen facts so a scenario cannot quietly point one run at a different app.
        ...(profile.lightningApp ? { lightningApp: profile.lightningApp } : {}),
        ...(Object.keys(quoteFields).length ? { quoteFields } : {}),
        ...(scenario?.fieldValues ? { fieldValues: scenario.fieldValues } : {}),
        ...(sites.length ? { sites } : {}),
        ...(sitesSource ? { sitesSource } : {}),
        ...(sitesFile ? { sitesFile } : {}),
        ...(quoteAddress ? { address: quoteAddress } : {}),
        ...(products.length ? { products } : {}),
        ...(scenario?.pricingProcedure ? { pricingProcedure: scenario.pricingProcedure } : {}),
      },
      produced: flowProduced,
      log: (line) => log(`   ${line}`),
    };

    // The steps, then the cleanup debt — `runFlowWithCleanup` owns both, and decides what cleanup owes from
    // the runner's outcome alone, on every way out. This function keeps what is its own: the log lines, the
    // reasons, and what it reads from the org for the report while the records still exist.
    log("4. running");
    const outcome = await runFlowWithCleanup({
      ledger,
      plan,
      flow,
      cleanupSession: session.cleanup,
      keep: !!req.keep,
      reads: undeclaredReads,
      log,
      runOptions: {
        onOutcome: (o) => {
          liveOutcome = o;
        },
        ...(req.shouldStop ? { shouldStop: req.shouldStop } : {}),
        ...(req.onStepFailure
          ? {
              onStepFailure: (failure: StepFailure) =>
                (req.onStepFailure as NonNullable<QuoteRunRequest["onStepFailure"]>)({
                  ...failure,
                  // The same guard the run applies before and after the flow, asked again before a retry.
                  checkBudget: () => assertApiHeadroom(conn),
                }),
            }
          : {}),
        // Forwarded, never re-derived: the runner is the only thing that knows where a step begins.
        // The step boundaries feed BOTH the live display and the record, from one subscription.
        // This is the join that makes a failure readable downward: progress says a step broke,
        // the record says which step and how long it took, and the trace (when it exists) says
        // what went over the wire — all three keyed by the same `runId` and step id.
        //
        // Timing and check counts only. A step's NAME is the tool's own vocabulary and safe; the
        // values a step compared are not, and they stay in the report where they belong.
        onStep: (event) => {
          req.onStep?.(event);
          // The runner is the only thing that knows where a step begins, so it is the only
          // thing that can stamp one onto a trace record. Set on entry, cleared on exit — a
          // request made between steps is genuinely stepless and must not borrow the last one.
          req.trace?.setStep(event.phase === "start" ? event.step : null);
          if (event.phase === "start") rec?.debug("step started", { step: event.step, index: event.index });
          else {
            const fields = {
              step: event.step,
              name: event.name,
              ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
              ...(event.checks === undefined ? {} : { checks: event.checks }),
            };
            if (event.phase === "failed") rec?.warn("step failed", fields);
            else rec?.info("step passed", fields);
          }
        },
      },
      onFlowError: (e) => {
        // A STOP takes the same road as a failure — that is the point of it being an error — but it
        // is not one, so its verdict differs.
        if (e instanceof FlowStopped) {
          outcomeForReport = e.outcome;
          stoppedReason = e.reason;
          ranChecks = e.outcome.checks;
          log(`■ ${e.message} — cleaning up what was created`);
          return;
        }
        // An interruption takes the same road for the same reason — cleanup must run — and, like a
        // stop, it is not a failure: the org ended the session, so the checks collected so far are a
        // partial record of a run that did not finish, not evidence about the product.
        if (e instanceof FlowInterrupted) {
          outcomeForReport = e.outcome;
          interruptedReason = e.refusal.message;
          ranChecks = e.outcome.checks;
          log(`‼ ${e.message} — cleaning up what was created`);
          return;
        }
        if (e instanceof FlowStepFailed) {
          outcomeForReport = e.outcome;
          // The checks too, on EVERY early end. Only a stop and an interruption handed them over, so a failed
          // run returned `checks: []`: the CLI's failure listing and a sweep's `failures` came back empty for
          // exactly the runs they exist to explain.
          ranChecks = e.outcome.checks;
        }
        // An ordinary throw: no outcome came with it. The report is still owed — a run that crashed in a
        // step is one somebody has to read — so it is written from the runner's live outcome.
        outcomeForReport ??= liveOutcome;
        // The runner booked a FAIL row for the step that threw, into this same live outcome (`runFlow`), so
        // the throw is among the checks the result carries rather than missing from them.
        if (liveOutcome) ranChecks = liveOutcome.checks;
        runError = (e as Error).message;
      },
      afterFlow: async (result) => {
        log(`5. checks     ${result.checks.length} across step(s) ${result.ran.join(", ")}`);
        for (const line of formatChecks(result.checks)) log(`   ${line}`);
        ranChecks = result.checks;
        outcomeForReport = result;
        for (const [id, why] of Object.entries(result.skipped)) log(`   ○ step ${id} skipped — ${why}`);

        // Prices for the report, read HERE and not in `finally`: by then cleanup has deleted the
        // lines. Read rather than derived from the scenario's intent — on a discounted run the list
        // price and the net price are different numbers, and a report showing one as the other is
        // worse than a report showing neither.
        const quoteId = flowProduced["quoteId"];
        if (typeof quoteId === "string") {
          try {
            // `Product2Id` is read so each line can be labelled with ITS OWN product. Without it every
            // line took `products[0].code`: correct for a one-product run and a lie for a sweep, where
            // a 10-product cart wrote ten rows all labelled with the first product while carrying ten
            // different prices. Measured on the first 10-product sweep — and it is the reason the
            // priced data could not have been frozen as a baseline: the rows were unattributable.
            //
            // A flat id, not the `Product2.ProductCode` dot path: a nested field's shape on the way
            // back through this transport is one more thing to be wrong about, and the run already
            // knows every id it chose.
            const lines = await session.queryChildren<{
              Product2Id: string | null;
              Quantity: number | null;
              UnitPrice: number | null;
              ListPrice: number | null;
              NetUnitPrice: number | null;
              TotalPrice: number | null;
              CurrencyIsoCode: string | null;
            }>(
              "QuoteLineItem",
              [
                "Product2Id",
                "Quantity",
                "UnitPrice",
                "ListPrice",
                "NetUnitPrice",
                "TotalPrice",
                "CurrencyIsoCode",
              ],
              "QuoteId",
              quoteId,
            );
            const codeById = new Map(products.map((p) => [p.productId, p.code]));
            const q = await session.readBack<{ Subtotal: number | null; GrandTotal: number | null }>(
              "Quote",
              quoteId,
              ["Subtotal", "GrandTotal"],
            );
            // ── Assigned even for ZERO lines, and that is the contract ──
            //
            // `prices` PRESENT means "the pricing step ran and we read the result"; `prices` ABSENT
            // means "nobody asked". An empty `lineItems` is therefore a real answer — the step ran and
            // produced no priced line — and it must be distinguishable from the step never running.
            // The report is unaffected: its `validations()` returns "" for an empty line list.
            //
            // Guarded by `lineIds`, which step 5 sets itself: without that guard a run that SKIPPED
            // step 5 still reaches this read, gets zero rows, and would report "asked, nothing priced"
            // for a question nobody put — a false price regression on every product.
            if (Array.isArray(flowProduced["lineIds"])) {
              reportPrices = {
                lineItems: lines.map((l) => ({
                  // The line's OWN product. Falls back to the id rather than to another product's
                  // code: an unknown row should read as unknown, not as something else.
                  // The line's OWN product. An unresolved line carries its Id in `productId`, NOT in
                  // `productCode`: putting the Id there made the report readable and made a priced
                  // baseline unfreezable, because a record Id would land in the etalon's key field.
                  // A bundle's child lines point at products the sweep never chose, so this happens.
                  ...(() => {
                    const code = l.Product2Id ? codeById.get(l.Product2Id) : undefined;
                    return code
                      ? { productCode: code }
                      : l.Product2Id
                        ? { productId: l.Product2Id }
                        : {};
                  })(),
                  ...(l.Quantity != null ? { quantity: l.Quantity } : {}),
                  ...(l.UnitPrice != null ? { unitPrice: l.UnitPrice } : {}),
                  ...(l.ListPrice != null ? { listPrice: l.ListPrice } : {}),
                  ...(l.NetUnitPrice != null ? { netUnitPrice: l.NetUnitPrice } : {}),
                  ...(l.TotalPrice != null ? { totalPrice: l.TotalPrice } : {}),
                  ...(l.CurrencyIsoCode ? { currencyIsoCode: l.CurrencyIsoCode } : {}),
                })),
                ...(q?.Subtotal != null ? { subtotal: q.Subtotal } : {}),
                ...(q?.GrandTotal != null ? { grandTotal: q.GrandTotal, quoteTotal: q.GrandTotal } : {}),
                // Beside the prices, so every reader of them — the etalon below, a sweep, a freeze — judges
                // them under the conditions this run actually priced in.
                ...(products.length ? { contexts: priceContexts() } : {}),
              };
            }
          } catch (e) {
            log(`   ⚠ prices not captured for the report: ${(e as Error).message.slice(0, 90)}`);
          }

          // ── The ETALON comparison, in THIS run's report ──
          //
          // It used to live only in a separate command, so a run went green while the etalon
          // disagreed and nothing on the page said so. One row per product, three numbers, and the
          // book beside the etalon because only the book distinguishes "the catalog was edited and the
          // engine followed" from "the engine broke". No etalon → one INFO row: NEW is not PASS.
          if (reportPrices?.lineItems?.length) {
            try {
              const etalon = etalonChecks({
                paths,
                org: profile.org,
                ...(req.pricedBaseline ? { label: req.pricedBaseline } : {}),
                ...(req.compare ? { compare: req.compare } : {}),
                lines: reportPrices.lineItems,
                // The book's figure per product, from the SELECTION — the same number step 5 asserted
                // against, so the two halves of the row cannot disagree about what the book says.
                book: new Map(
                  products
                    .filter((p) => p.expectedUnitPrice !== undefined)
                    .map((p) => [p.code, p.expectedUnitPrice!] as const),
                ),
                epsilon: 0.005,
                // Discount, currency, quantity, attributes, persona — judged by the comparison itself against
                // the etalon's own contexts, the same decision the offline compare makes.
                ...(reportPrices.contexts ? { context: reportPrices.contexts } : {}),
                // The projection the offline compare uses: which products the quote is FOR, its totals,
                // and the book it priced from (the etalon's book must match).
                chosen: products.map((p) => p.code),
                quoteTotals: {
                  ...(reportPrices.subtotal != null ? { subtotal: reportPrices.subtotal } : {}),
                  ...(reportPrices.grandTotal != null ? { grandTotal: reportPrices.grandTotal } : {}),
                },
                ...(ctx.pricebookName ? { pricebook: ctx.pricebookName } : {}),
              });
              // Into BOTH: `ranChecks` is what the RESULT carries and the log prints, and
              // `outcomeForReport.checks` is what the report file is built from. Appending to only the
              // first put the comparison in the console and left it out of `checks.json` — the log
              // looked correct and the artifact was missing it, which is the failure mode this project
              // has already learned to test for by reading the artifact rather than the output.
              //
              // Nothing is folded here any more: the book check that used to duplicate this row does
              // not exist in the quote flow at all. One yardstick, one row.
              ranChecks = [...ranChecks, ...etalon];
              if (outcomeForReport) {
                outcomeForReport = { ...outcomeForReport, checks: [...outcomeForReport.checks, ...etalon] };
              }
              for (const line of formatChecks(etalon)) log(`   ${line}`);
            } catch (e) {
              // Never lets a comparison failure mask the run: the org priced fine either way.
              log(`   ⚠ etalon comparison skipped: ${(e as Error).message.slice(0, 90)}`);
            }
          }

          // ── Locations, read in the same place and for the same reason as the prices ──
          //
          // AFTER the last step, so a validation step has already run, and BEFORE cleanup, which
          // deletes the recipients. That ordering is the entire reason this read exists separately:
          // step 3's own verify happens BEFORE step 4 validates the addresses, so at the only moment
          // it looks, the answer is "not yet" for every row. A Validated column filled from there
          // would be permanently empty and would read as "nothing was validated".
          //
          // The validation fields are STANDARD on this object (`custom: false`), so reading them here
          // is not client knowledge leaking into the base — see ENGAGEMENT for the describe.
          if (sites.length) {
            try {
              const recipients = await session.queryChildren<Record<string, string | null>>(
                "QuoteLineItemRecipient",
                [
                  "Name",
                  "ServiceStreet",
                  "ServiceCity",
                  "ServiceState",
                  "ServicePostalCode",
                  "ServiceCountry",
                  "ServiceAddrValidationDate",
                  "ServiceAddrValidationResult",
                ],
                "QuoteId",
                quoteId,
              );
              if (recipients.length) {
                reportLocations = recipients.map((r) => {
                  // The DATE is what proves validation ran — the result picklist already reads
                  // "Success" on a freshly inserted recipient (a do-not-undo row). So the date leads,
                  // and the result rides along as evidence beside it rather than instead of it.
                  const when = r["ServiceAddrValidationDate"];
                  const outcome = r["ServiceAddrValidationResult"];
                  const validated = when
                    ? `${String(when).slice(0, 10)}${outcome ? ` · ${outcome}` : ""}`
                    : "";
                  const name = (r["Name"] ?? "").trim();
                  return {
                    ...(name ? { name } : {}),
                    address: addressLine(addressFromRow(r)),
                    ...(validated ? { validated } : {}),
                  };
                });
              }
            } catch (e) {
              log(`   ⚠ locations not captured for the report: ${(e as Error).message.slice(0, 90)}`);
            }
          }
        }
      },

      beforeCleanup: async () => {
        // ── The BROWSER closes here, before teardown and cleanup, and the video is why ──
        //
        // Playwright records until the browser closes, so every second between the last UI step and the
        // close lands in the recording as a frozen frame. Measured on a UI run of steps 1-11: video
        // 4:55 against 258.7 s of steps — **36 seconds of a static page**, spent deleting 16 records
        // over REST and writing the report. Worse than dead air: the last frame on this org carried a
        // Canvas app's own *"your browsing session has ended or is invalid"* dialog, so a client-facing
        // recording ended on what reads as a failure, half a minute after the run had passed.
        //
        // Safe here, and checked rather than assumed: teardown and cleanup are both data-plane
        // (`revertOrderToDraft` and `cleanupRun` take a session), so nothing below needs a page. A
        // teardown that ever DOES need the browser must close it itself instead — which is why this is
        // idempotent and the post-flow call remains as the fallback for every other exit path.
        await closeBrowserOnce();
      },
      // Told how cleanup ended on EVERY path, including the one that rethrows the flow's error: the cleanup
      // status written to the report is judged from the ledger, with this for the reason.
      onCleanupSettled: (state) => {
        cleanupSettled = state;
      },
    });

    // ── 4. what remains — the trail itself is judged below, on every path ──
    const retainedTrail = retainedRuns(ledger.file).get(runId);
    if (outcome.retained) {
      log(`6. cleanup    SKIPPED (keep) · trail retained: ${retainedTrail}`);
      log(
        `7. left in org ${Object.entries(flow.produced)
          .filter(([k]) => k.endsWith("Id"))
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(" · ")}`,
      );
      log(`              removable later by recorded Id from ${paths.ledgerFile(profile.org)}`);
    } else {
      const quoteId = flow.produced["quoteId"];
      if (typeof quoteId === "string") {
        // The cleanup identity asks: it deleted the Quote, and a seller may not see the Recycle Bin.
        const gone = await session.cleanup.presence("Quote", quoteId);
        log(`7. quote now  ${gone === "recycle-bin" ? "soft-deleted (Recycle Bin)" : gone}`);
      }
    }

    const after = await assertApiHeadroom(conn);
    const ran = outcome.result.ran;
    // States what RAN, and deliberately does not call it PASSED. Whether the run passed is decided
    // after the `try`, over the checks, because some of them are appended once the flow has already
    // returned. A `✓ PASSED` printed here was the false-green half of that — see `decideRunVerdict`.
    log(
      `   step${ran.length > 1 ? "s" : ""} ${ran.join(", ")} of the reference ` +
        `flow ran on this org (${ranChecks.length} checks). API headroom now ${after.remaining}/${after.max}`,
    );
    runVerdict = "PASSED";
  } catch (e) {
    // ── Caught rather than rethrown, and this is the load-bearing decision of the whole module ──
    //
    // The report must be written for a run that FAILED — that is the run someone actually needs one
    // for — and `runWithCleanup` rethrows past the success path. The script did it in a `finally`;
    // here the result is a value, so the honest shape is to convert the throw into a verdict and let
    // the single report writer below run on every path.
    //
    // The first version of this file put `writeReport()` after the `try` instead, which silently
    // dropped the report for exactly the failed and stopped runs it exists to serve.
    runVerdict = e instanceof FlowStopped ? "STOPPED" : e instanceof FlowInterrupted ? "INTERRUPTED" : "FAILED";
    runError = (e as Error).message;
    if (!(e instanceof FlowStopped) && !(e instanceof FlowInterrupted)) log(`✗ ${runError}`);
  }
  // No `finally { release }` here any more: the slot is `runQuoteFlow`'s, released when THIS function
  // returns — after the browser below is closed, which for a UI run is the resource the slot guards.
  //
  // The RUN lease, though, ends here: the `catch` above converts every throw into a verdict, so this line
  // is reached on every path, and the run's own cleanup is over. A lease outliving its run in the
  // long-lived app server would block `npm run cleanup` for that run until the server restarted.
  lease.release();

  // ── How cleanup ended — judged HERE, on every path ──
  //
  // It used to be judged only on the success path, after `runWithCleanup` returned; a failed or stopped run
  // rethrows past that, so exactly the runs most likely to have left records reported no trail at all, and
  // the browser told the operator everything was cleaned up. The ledger is the authority: what is still
  // open is what remains, whatever any hook said.
  const cleanup = cleanupStatusOf(ledger.file, runId, cleanupSettled);
  if (cleanup.status === "incomplete") {
    log(`8. trail      ${cleanup.openLines ?? 0} line(s) STILL OPEN`);
    // Reported, not exited: an unfinalised trail means records may remain, which the caller must surface.
    log("✗ the ledger trail was not finalised — records may remain");
  } else if (cleanup.status === "cleaned") {
    log("8. trail      finalised");
  }

  // ── The FALLBACK close: every exit path that never reached the cleanup hook ──
  //
  // Playwright finalises a video only on close, so a run that skipped cleanup entirely — a refused write
  // gate, a plan error, a crash before `create` — would otherwise carry no recording at all. It sits
  // outside the `try` deliberately: a failed or stopped run is exactly the run whose recording someone
  // needs. When cleanup DID run, this is a no-op and the video path it captured is already in hand.
  await closeBrowserOnce();

  // ── The verdict is decided HERE, over the checks, and this is the ONLY place it is decided ──
  //
  // Every append to `ranChecks` has happened by now, including the priced-etalon comparison that runs
  // after the flow returned. Deciding earlier is what let a FAIL row coexist with `✓ PASSED` and exit 0.
  //
  // BEFORE `writeReport`, deliberately: the report then carries the same `error`, so the file and the
  // exit code cannot tell a reader two different stories about one run — which is the specific way this
  // defect presented, since the report's own step status was honest the whole time.
  const decided = decideRunVerdict(runVerdict, ranChecks);
  runVerdict = decided.verdict;
  if (decided.error) runError = runError ?? decided.error;

  const report = writeReport(runVideo, cleanup);

  // The verdict is PRINTED after the report line, not where it is decided: the console reads as a
  // numbered sequence and a verdict wedged between two steps reads as one of them. It is the conclusion,
  // so it comes last — and the report it refers to is already on disk by then.
  if (decided.error) log(`✗ FAILED — ${decided.error}`);
  else if (runVerdict === "PASSED") log(`✓ PASSED — ${ranChecks.length} checks, none failed`);

  // The one line that has to survive: a run's own account of how it ended. `error` is the tool's
  // own message about what went wrong, not a value the org compared — those stay in the report.
  // Recorded at `warn` when it is not PASSED, so the shared file's default console floor surfaces
  // it and `--level warn` finds every bad run for an org in one pass.
  // Said on EVERY exit, including the one that writes no report (a step that threw outright): the log is
  // then the only place the observation survives. Information — it never moves the verdict above.
  for (const r of undeclaredReads) log(`   · ${describeUndeclaredRead(r)}`);
  const closing = {
    verdict: runVerdict,
    ...(undeclaredReads.length ? { undeclaredReads: undeclaredReads.map(describeUndeclaredRead) } : {}),
    checks: ranChecks.length,
    failed: ranChecks.filter((c) => c.status === "FAIL").length,
    ...(runError ? { error: runError } : {}),
    ...(stoppedReason ? { stoppedReason } : {}),
    ...(interruptedReason ? { interruptedReason } : {}),
  };
  if (runVerdict === "PASSED") rec?.info("quote flow finished", closing);
  else rec?.warn("quote flow finished", closing);

  return {
    verdict: runVerdict,
    runId,
    ...(runError ? { error: runError } : {}),
    ...(stoppedReason ? { stoppedReason } : {}),
    ...(interruptedReason ? { interruptedReason } : {}),
    checks: ranChecks,
    ran: outcomeForReport?.ran ?? [],
    skipped: outcomeForReport?.skipped ?? {},
    undeclaredReads,
    ...report,
    ...(typeof flowProduced["quoteId"] === "string" ? { quoteId: flowProduced["quoteId"] } : {}),
    ...(typeof flowProduced["quoteName"] === "string" ? { quoteName: flowProduced["quoteName"] } : {}),
    ...(cleanup.status === "retained" ? { retained: true } : {}),
    ...(cleanup.status === "incomplete" ? { trailOpen: true } : {}),
    cleanup,
    // PRESENCE is the signal, not length. `prices` present = the pricing step ran and its result was
    // read; absent = nobody asked. An empty `lines` is a real answer and must reach the caller, because
    // a comparison has to tell "asked, nothing priced" (a regression) from "never asked" (coverage).
    // Reading it off a run's VERDICT instead was the fragile version: a product that failed BEFORE the
    // pricing step counts as tested by any verdict test, and its absent prices then read as
    // `priced: false` — a false flip for a question that was never put.
    ...(reportPrices ? { prices: pricesOf(reportPrices) } : {}),
  };

  // Declared as a closure so the success path above and the failure path in the caller's catch can
  // both reach it with the same captured state. It is invoked exactly once per run.
  function writeReport(
    video: string | null,
    cleanupStatus: RunCleanupStatus,
  ): { reportHtml?: string; reportCounts?: { passed: number; failed: number; skipped: number }; reportError?: string } {
    // Nothing is written when the flow never started (a plan error, a refused gate): an empty report
    // would appear in the history as a run that produced no findings, which is a different claim.
    if (!outcomeForReport) return {};
    try {
      const written = writeFlowReport(
        {
          runId,
          reportDir: paths.reportDir(runId),
          cleanup: cleanupStatus,
          outcome: outcomeForReport,
          method,
          ...(video ? { video } : {}),
          org: profile.org,
          ...(req.buildSha ? { buildSha: req.buildSha } : {}),
          ...(profile.instanceUrl ? { instanceUrl: profile.instanceUrl } : {}),
          // WHO acted. Asked for by the owner: a client-facing report that does not name the user leaves a
          // reader unable to find the records or to know whose permissions applied. Read from the org's own
          // answer, not from a config — the same rule as every other fact in this report.
          ...(req.author ? { author: req.author } : {}),
          ...(req.persona ? { persona: req.persona } : {}),
          ...(req.auth ? { auth: req.auth } : {}),
          // Set by the catch above when the org ended the session. It is what turns the report's banner
          // neutral: without it an interrupted run carries an `error` and renders as a red TEST FAILED,
          // reporting a product defect for an infrastructure event.
          ...(interruptedReason ? { interrupted: true } : {}),
          ...(req.testRunNumber ? { testRunNumber: req.testRunNumber } : {}),
          ...(scenario?.name ? { scenario: scenario.name } : {}),
          ...(typeof flowProduced["quoteId"] === "string" ? { quoteId: flowProduced["quoteId"] } : {}),
          ...(typeof flowProduced["quoteName"] === "string" ? { quoteName: flowProduced["quoteName"] } : {}),
          ...(products[0]?.code ? { productCode: products[0].code } : {}),
          startedAt: now.getTime(),
          durationMs: Date.now() - now.getTime(),
          // The org's OWN classification, from the write gate that already read it. The report used
          // to print "<NAME> Sandbox" unconditionally, which on this org is false.
          environmentKind: classification.isSandbox
            ? "Sandbox"
            : classification.trialExpirationDate
              ? "Demo / trial (not a sandbox)"
              : "not a sandbox",
          transport:
            method === "UI"
              ? "browser session (UI executor)"
              : "REST + anonymous Apex (PlaceSalesTransaction for pricing)",
          summary:
            `${outcomeForReport.ran.length} step(s) of the reference flow ran against this org. ` +
            "No baseline comparison is part of this run — see the catalog regression report for that.",
          // The address the quote ENDED UP with, read from what step 2 produced rather than from what
          // this module asked for — the two differ when the platform inherits it, and the report must
          // state the outcome, not the intent.
          // The ADDRESS only. How it arrived was appended here as "· set by the tool" and it is gone:
          // that is an implementation detail, and step 2 already records it as its own INFO check
          // ("Quote address arrived by"). A fact stated in two places drifts in one of them.
          ...(() => {
            const bound = flowProduced["quoteAddress"] as
              | { value: TestAddress; how: "inherited" | "set" | "entered" }
              | undefined;
            return bound ? { quoteAddress: addressLine(bound.value) } : {};
          })(),
          // What the ORG has, when the read succeeded — it carries the validation state. The fixture
          // rows are the fallback: if the read failed, the report still says which locations this run
          // asked for rather than dropping the section and looking like a run with none.
          ...(reportLocations?.length
            ? { locations: reportLocations }
            : sites.length
              ? {
                  locations: sites.map((r) => ({
                    ...(typeof r["Name"] === "string" && r["Name"].trim()
                      ? { name: r["Name"].trim() }
                      : {}),
                    address: addressLine(addressFromRow(r)),
                  })),
                }
              : {}),
          ...(runError ? { error: runError } : {}),
          ...(reportPrices ? { prices: reportPrices } : {}),
          ...(req.skipHtml ? { skipHtml: true } : {}),
        },
        req.renderHtml,
      );
      // The path only when there IS one. Under `skipHtml` there is not, and interpolating it printed
      // the literal word "undefined" once per product — 207 lines of it in a full sweep, each reading
      // like a failed write rather than a deliberate skip.
      log(
        `9. report      ${written.passed} passed · ${written.failed} failed · ` +
          `${written.skipped} skipped${written.html ? ` · ${written.html}` : " · json only"}`,
      );
      return {
        ...(written.html ? { reportHtml: written.html } : {}),
        reportCounts: { passed: written.passed, failed: written.failed, skipped: written.skipped },
      };
    } catch (e) {
      // A report failure must never mask the run's own result — and must not vanish either: returned, so a
      // caller does not offer a link to a file that was never written.
      const message = (e as Error).message;
      log(`   ⚠ report not written: ${message}`);
      return { reportError: message };
    }
  }
}

/**
 * How a run's cleanup ended, from the LEDGER — the authority on what remains — with the lifecycle's own
 * account for the reason. Retained beats open (kept on purpose is a decision, not a failure).
 */
export function cleanupStatusOf(
  ledgerFile: string,
  runId: string,
  settled?: { cleanedUp: boolean; retained: boolean; cleanupError?: string },
): RunCleanupStatus {
  if (retainedRuns(ledgerFile).has(runId)) return { status: "retained" };
  const open = readOpenRuns(ledgerFile).get(runId);
  if (open?.length) {
    return {
      status: "incomplete",
      openLines: open.length,
      ...(settled?.cleanupError ? { error: settled.cleanupError } : {}),
    };
  }
  // The ledger shows nothing open — but the lifecycle says cleanup neither finished nor was skipped on purpose.
  // That happens when a record was held only in the session's memory (its ledger line was refused) and its
  // delete then failed: the file has no line to show for it. The lifecycle's account wins; "cleaned" is not said.
  if (settled && !settled.cleanedUp && !settled.retained) {
    return { status: "incomplete", openLines: 0, ...(settled.cleanupError ? { error: settled.cleanupError } : {}) };
  }
  return { status: "cleaned" };
}
