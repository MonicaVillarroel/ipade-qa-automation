// ══════════════════════════════════════════════════════════
// ── The bulk pricing sweep — one quote PER PRODUCT, by default ──
// ══════════════════════════════════════════════════════════
//
// N products, each priced on its OWN quote, in batches, and one summary over the lot. The one exception
// is opt-in and per pick: `groups` names specific hand-picked products that share a quote
// (`buildSweepUnits`) — the caller states it, nothing here infers it.
//
// ── Why per-product isolation, after building the opposite first ──
//
// The first version put all N products on ONE quote, because native RLM prices a whole quote in a
// single `PlaceSalesTransaction` call and that looked like a free win over the prior art's quote pool.
// It cost two properties, and the owner caught it:
//
// 1. **Failure isolation.** One quote is one pricing call, so one bad line loses every result. That
//    is not hypothetical — the first 10-product sweep ever run was refused on a single
//    foreign-currency line and returned nothing for the other nine. `HARVEST` #43 records the rule it
//    broke ("`Promise.allSettled`, not `Promise.all` — one failed product must not abort the batch"),
//    and the code was written after quoting it.
// 2. **Price isolation.** On a shared quote a product's price can depend on its neighbours — bundle
//    rules, tiered adjustments, thresholds on quote totals. Then the sweep measures the price of a
//    COMBINATION, and a baseline built from it is a baseline of that combination. Measured on this
//    engagement's org the two agreed (every product matched its captured price either way, and the
//    org has 3 adjustment schedules with 0 tiers), but "no tiers on this org today" is not a property
//    to build a portable base on.
//
// So the prior art was right and for a reason deeper than its cart API: isolation is a property of
// the TEST, not a side effect of parallelism.
//
// ── Why this file does not implement a run ──
//
// Each product goes through `runQuoteFlow` — the same procedure the single test and the browser use.
// A sweep that grew its own create-quote-place-price path would be the second copy of the one
// procedure whose every trap is encoded in its ORDER, and only one copy ever gets the next fix.
// What is left here is genuinely orchestration: choose the set, batch it, settle it, account for it.

import type { RunCleanupStatus } from "./flow-report";
import type {
  BulkReportRenderFn,
  EngagementPaths,
  Log,
  NamingPolicy,
  OrgProfile,
  ReportRenderFn,
  RequiredFieldSet,
  RunPersona,
} from "@rlm/contracts";
import { OperationLocks, OrgConnection, readCsvFile, type CsvRow } from "@rlm/infra";
import { statSync } from "node:fs";
import { readCapture } from "@rlm/discovery";
import {
  resolveHandPickedProducts,
  resolveTransactionContext,
  selectProducts,
  type FlowStep,
  type ProductChoice,
} from "@rlm/runtime";
import type { CatalogRows } from "@rlm/contracts";
import type { StepEvent } from "./flow";
import type { CompareOptions } from "./compare";
import { planeFor, runQuoteFlow, type FlowScenario, type QuoteRunRequest, type QuoteRunResult } from "./quote-run";
import { chosenRefusal, poolRefusal, quoteFieldsRefusal, runCurrencyOf } from "./run-currency";
import { newPreflightCache } from "./preflight";
import { beginRunResult, mintTestRunNumber, readableReport, readRunFile, readRunResultAt } from "./run-result-store";

export interface BulkSweepRequest {
  profile: OrgProfile;
  paths: EngagementPaths;
  conn: OrgConnection;
  /** Handed to every product run — see `QuoteRunRequest.cleanupConn`. Absent → `conn` cleans up. */
  cleanupConn?: OrgConnection;
  naming: NamingPolicy;
  /** Handed to every product run — see `QuoteRunRequest.compare`. */
  compare?: CompareOptions;
  scenario?: FlowScenario;
  standardSteps: readonly FlowStep[];
  method: "API" | "UI";
  now: Date;
  /**
   * WHO every product run acts as. One per sweep: a sweep under two users would be two questions in one
   * report. Recorded on the sweep so a priced etalon frozen from it carries it.
   */
  persona?: RunPersona;
  /**
   * Run the units one at a time, whatever the plane's cap — with the reason. A UI sweep as a Login-As persona holds
   * the browser plane exclusively for its whole length (the route takes the hold), and its units share that hold.
   */
  solo?: string;
  /** The SWEEP's id. Each product's own run gets its own, derived from it. */
  runId: string;
  runShort: string;
  /**
   * Mints the SWEEP's own Test Run# (`TR0001`, …) — one per sweep, never per product: a bulk run of 200
   * products would otherwise consume 200 numbers for what is, from an operator's point of view, one run.
   *
   * Default: the engagement's one sequence (`nextTestRunNumber`). Called HERE, once every refusal has been
   * passed and before the first unit starts — so a refused sweep burns no number, and every door gets one:
   * the browser's route minted its own before calling, and `npm run bulk` minted none at all.
   */
  mintTestRunNumber?: () => string | null | undefined;
  /**
   * How each unit's quote is priced. Default: `runQuoteFlow`, the API executor. A UI sweep passes
   * `browserUnitExecutor` (execution.ts), which runs the SAME request in its own browser — the one place the
   * two doors' sweeps differ.
   */
  execute?: (unit: QuoteRunRequest) => Promise<QuoteRunResult>;
  /** Handed to every unit's preflight — see `QuoteRunRequest.requiredFields`. */
  requiredFields?: RequiredFieldSet;
  /** How the units authenticated, in the report's words — see `QuoteRunRequest.auth`. */
  auth?: string;
  /** The user every unit acts as, for the reports' Environment card — see `QuoteRunRequest.author`. */
  author?: string;
  /**
   * How many products to sweep. The selector decides WHICH, by role, from the capture.
   *
   * Ignored when `pricebookEntryIds` is given — the two are alternative ways to answer the same
   * question, and honouring both would let a caller ask for 5 and get 12.
   */
  products?: number;
  /**
   * The exact entries to sweep, chosen by a HUMAN rather than by role.
   *
   * This exists because the browser has a checkbox picker, and it is a different act from role
   * selection rather than a shortcut for it: role selection answers *"sweep a representative N"*,
   * a hand-picked set answers *"sweep THESE"*. `resolveProductEntry` already existed for exactly
   * this on the single-run path, so the two entry points resolve a chosen entry through one rule.
   *
   * Consequences that are NOT optional, both enforced below:
   *   · an id absent from the capture REFUSES the sweep instead of being dropped — a silently
   *     dropped product makes the summary claim a width it never ran
   *   · a set spanning two currencies REFUSES — this org carries 324 product+book combos with two
   *     ACTIVE entries in different currencies, a sweep reports ONE currency, and an etalon is
   *     currency-scoped, so a mixed set produces a comparison nobody can read
   *   · `fullWidth` is always false — see where it is assembled
   */
  pricebookEntryIds?: readonly string[];
  /**
   * Which of `pricebookEntryIds` share a quote — the opt-in exception to this file's own per-product
   * isolation rule (see the file header). Keyed by pbeId, valued by an arbitrary group name; entries
   * sharing a name become ONE `runQuoteFlow` call carrying `pricebookEntryIds` (plural, the multi-line
   * mechanism `quote-run.ts` already has) instead of each getting its own quote. An id present in
   * `pricebookEntryIds` but absent here keeps today's default: its own quote, alone.
   *
   * Deliberately still per-PICK, not per-sweep: the isolation this file exists to provide is the
   * DEFAULT, and grouping is something a caller states for the SPECIFIC products they chose to combine
   * — never inferred, never applied to a role-selected (`products: N`) sweep, where nothing named which
   * products they even are.
   */
  groups?: Readonly<Record<string, string>>;
  /**
   * Attribute values picked BY HAND for this sweep's product(s) — the browser's manual attribute
   * picker, threaded straight to each child `runQuoteFlow` call. Keyed exactly like
   * `QuoteRunRequest.attributeValues` (`{productCode}|{attributeCode}`), so a pick applies to any
   * unit whose product carries that code, the same way `provided` already resolves for a single run.
   *
   * Same caveat as the single API run: this changes what the CAPTURE-side resolution decides a line
   * "should" carry, and it is recorded in the child's own log — nothing writes it onto the record,
   * because the API door has no mechanism to do that at all today (only the UI door's Configure panel
   * does). Meaningless without a hand-picked set, same as `groups` above.
   */
  attributeValues?: Readonly<Record<string, string>>;
  /**
   * The price book to price in. Omitted → the org's standard book, which is the behaviour every sweep
   * had before this existed.
   *
   * Threaded rather than invented: `TransactionContextInput` already accepts a `pricebookId` and
   * `resolveTransactionContext` already prefers it over resolving the standard one — this only stops the
   * sweep from being the one caller that could not say which book it meant.
   *
   * Why it matters for a baseline: an etalon covers ONE book and ONE currency, so a second book needs its
   * own collection under its own label. An org can sell through several, and a run priced in one currency
   * measured against an etalon frozen in another is not a regression — it is a different question. The
   * comparator already refuses that pairing; this is what lets the right etalon exist in the first place.
   */
  pricebookId?: string;
  /**
   * Which revenue kind to sweep. STATED, never defaulted — the do-not-undo rule this module lives by.
   *
   * A flow scenario says `recurring` because steps 6 and 8 measure MRR and a margin band, and a
   * One-Time line makes both vacuous. **A pricing sweep measures neither.** It runs steps 1·2·5, so
   * the filter that protects the margin checks only narrows coverage here — measured on this org:
   * 400 sellable entries → 146 recurring → 75 distinct products, out of 325 products in the catalog.
   * `"any"` is what a price sweep actually wants, and it is the caller's word, not this file's default.
   */
  revenueKind?: "recurring" | "one-time" | "any";
  /**
   * Address pool(s) for the sweep, relative to the engagement root — one address per run, round-robin.
   * Comma-separated for several files, because this engagement's four location fixtures are INDEPENDENT
   * sets rather than nested ones: all four give 160 distinct addresses where the largest single file
   * gives 100. Overrides the scenario's `addressFrom`, which is also what a SINGLE run binds — widening
   * it there would change unrelated behaviour.
   */
  addressesFrom?: string;
  /**
   * Location rows for EVERY product's quote — the same sites on each, deliberately.
   *
   * A sweep varies one thing: the product. Giving each run different locations would vary two, and a
   * price difference could then belong to either. Distinct ADDRESSES are a different matter — those
   * exist to dodge the account duplicate rule, which is a property of the account and not of the test.
   *
   * `[]` means zero locations and is NOT the same as omitting the field, which lets each run fall back
   * to the scenario's own fixture.
   */
  sites?: readonly CsvRow[];
  /**
   * How many products to price CONCURRENTLY.
   *
   * Defaults to 5 because that is the org's data-plane cap in `OperationLocks` — a batch wider than
   * the cap does not go faster, it queues, and a number that silently means something else is worse
   * than the honest one. Cleanup is data-plane too, which is why the prior art parallelises it at the
   * same figure while its UI path stays serial.
   */
  batchSize?: number;
  log: (line: string) => void;
  /**
   * The structured record — see `QuoteRunRequest.logger` for why it is separate from `log` above.
   *
   * Handed to every child run, so a sweep of 200 products produces one file in which each product's
   * run is reachable by its own `runId` while all of them share the sweep's `org`. That is the case
   * a directory-per-org layout answers worst: 200 runs, one org, one afternoon.
   */
  logger?: Log;
  /**
   * Each unit's own step boundaries — `QuoteRunRequest.onStep` (see `StepEvent`), threaded through per
   * unit rather than reinvented: the single-run door already turns this into a live "Account +
   * Opportunity… Quote creation… Products on the quote…" list, and a sweep is the same steps run many
   * times, not a different kind of progress. Keyed by the unit's OWN label (its product code(s)) because
   * `batchSize` runs several units concurrently — one flat step stream would interleave them into noise.
   */
  onStep?: (unitLabel: string, event: StepEvent) => void;
  /**
   * How many units have SETTLED (passed, failed, or crashed), out of the whole sweep — fired once per
   * batch, which is the only granularity `Promise.allSettled` naturally offers (HARVEST #43: batching
   * exists so one quote's failure cannot abort the others, and that same isolation is what makes
   * per-unit timing invisible until its batch finishes). A caller wanting a bar under "N of M done"
   * reads this; nothing here computes a percentage, because a fraction is the caller's presentation,
   * not this module's business.
   */
  onProgress?: (done: number, total: number) => void;
  shouldStop?: () => string | null;
  /**
   * Forwarded to every child run — see `QuoteRunRequest.stopSignal`. A child that is still waiting for
   * its data-plane slot when the operator stops the sweep is cancelled rather than started, and lands
   * in the `stopped` bucket with nothing created.
   */
  stopSignal?: AbortSignal;
  keep?: boolean;
  renderHtml: ReportRenderFn;
  /**
   * Renders the sweep's own file: summary + index + one full report per quote.
   *
   * Required, not optional. An optional renderer with a summary-only fallback would mean two possible
   * reports for one run, and the thin one is exactly what this replaced — a reader who got it would
   * have no way to tell whether the detail was missing or the run never produced it.
   */
  renderBulkHtml: BulkReportRenderFn;
  locks?: OperationLocks;
  buildSha?: string | null;
}

/** One product's place in the sweep — its choice, and what its own run concluded. */
export interface BulkProductOutcome {
  /**
   * What to CALL this row — a product code when the unit is one product, and a composite label when it
   * is not.
   *
   * Both doors price one product per quote by default, and both can group several ticked products into
   * ONE multi-line quote (`groups` here; the picker's own field in UI Bulk). Such a unit's row is labelled
   * with its codes joined by `GROUP_LABEL_SEPARATOR` — `"CODE-A + CODE-B"` — which is not a code and
   * cannot be looked up as one.
   *
   * Stated because the field's NAME stopped describing its contents the moment grouping existed. Two
   * consumers are display-only (`sections[].code`, and the check table's `field`); the third,
   * `freezePricedFromRun`, reads the separator back to keep a grouped row OUT of the per-product etalon.
   * A caller that ever needs to resolve this back to a product must read the run's own report instead.
   */
  code: string;
  /**
   * The price comparison this product's run made, lifted out of its checks.
   *
   * Carried so the SWEEP's summary can show expected beside actual per product without re-reading 207
   * report files — and so a sweep of the whole catalog is one table instead of a directory listing.
   */
  price?: { expected?: string; actual?: string; status: "PASS" | "FAIL" | "INFO" };
  /** From the capture: what the price book says this product costs. */
  expectedUnitPrice?: number;
  /**
   * The prices AS COMPUTED for this product, carried through unrendered.
   *
   * `price` above is the sweep's *display* pair and its values are formatted strings. These are the
   * numbers, and they are what a priced baseline freezes — freezing the rendered pair would make
   * the etalon depend on the report's formatting.
   */
  prices?: QuoteRunResult["prices"];
  verdict: QuoteRunResult["verdict"] | "CRASHED";
  runId: string;
  /**
   * The Quote this unit's own run created, when one exists to link to — absent on a crash, and absent
   * once cleanup has deleted it (the caller is what knows whether cleanup ran; this is just whatever
   * the run itself returned).
   */
  quoteId?: string;
  /** Present when the product's own run wrote a report. */
  reportHtml?: string;
  /** The failing checks, if any — so a summary can name what broke without opening 75 reports. */
  failures: Array<{ what: string; expected?: string; actual?: string }>;
  error?: string;
  /**
   * How this unit's cleanup ended — its own run's account. A sweep that dropped it reported every product
   * and never said that some of them left records in the org.
   */
  cleanup?: RunCleanupStatus;
}

export interface BulkSweepResult {
  runId: string;
  /** The sweep's own Test Run# — see `BulkSweepRequest.testRunNumber`. */
  testRunNumber?: string;
  /** Which products the sweep chose, and the rule that chose them — stated, never inferred. */
  because: string;
  currency: string;
  /** The resolved price book by NAME. Recorded because a price is meaningless without its book. */
  pricebook: string;
  /**
   * The API version that SERVED this sweep — read from the connection, not from the capture.
   *
   * These prices were computed by the live org, so the version that computed them is the fact worth
   * recording. Taking it from the capture would date the catalog read instead, which is a different
   * question and would quietly be wrong the moment a capture outlived a release.
   */
  release: string;
  /**
   * True when the sweep covered EVERY product the selection rule made available, not a slice of them.
   *
   * A comparison cannot reconstruct this and the difference decides a verdict: against a 207-product
   * etalon, a 25-product sweep is missing 182 products because nobody ASKED about them, while a
   * full-width sweep missing 182 means they left the catalog. Reporting the first as MISSING produced
   * 182 CRITICAL findings and a REGRESSION verdict while all 25 compared products were clean.
   */
  fullWidth: boolean;
  outcomes: BulkProductOutcome[];
  /**
   * The accounting invariant, from `HARVEST` #44: every product the sweep ATTEMPTED lands in exactly
   * one bucket, and the buckets sum to `attempted`. A summary whose parts do not add up is how a
   * sweep comes to report 60 passes out of 75 while nobody notices the other 15.
   */
  counts: {
    attempted: number;
    passed: number;
    failed: number;
    stopped: number;
    /** The org ended the browser session mid-run — infrastructure, never a product fault. */
    interrupted: number;
    refused: number;
    crashed: number;
  };
  /** True when the counts add up. False is a defect in this file, and the caller should say so. */
  accountingHolds: boolean;
  stoppedEarly?: string;
}

/**
 * Does this scenario actually PRICE anything?
 *
 * Asked of the step model rather than assumed: the step that puts lines on a quote declares
 * `provides: ["lineIds"]`, so "does this scenario reach pricing" is a question about the steps and
 * not a hardcoded id. `undefined`/empty `steps` means EVERY step (a do-not-undo row), so it prices.
 *
 * This exists because a sweep whose scenario stops before step 5 completes with every product
 * PASSED, writes a summary that looks healthy, and produces **no priced line at all** — so the run
 * cannot be frozen and cannot be compared. Measured: both browser-launched sweeps had prices on 0 of
 * their products while three CLI sweeps had 100%, because the two entry points defaulted their
 * scenario DIFFERENTLY — the CLI by name (`product-to-cart`, which runs 1·2·5) and the route by
 * POSITION (`scenarios[0]`, which was `create-quote` and runs 1·2). The refusal lives here rather
 * than in either caller, because the requirement belongs to the sweep: `--scenario create-quote` on
 * the CLI was equally broken and was only ever safe by the accident of its default.
 */
export function scenarioPrices(
  scenario: FlowScenario | undefined,
  steps: readonly FlowStep[],
): boolean {
  const wanted = scenario?.steps;
  if (!wanted?.length) return true;
  const pricingIds = steps.filter((s) => s.provides?.includes("lineIds")).map((s) => s.id);
  return pricingIds.some((id) => wanted.includes(id));
}

/**
 * What the sweep needs to know about its set, from EITHER way of choosing one.
 *
 * `available` is nullable on purpose rather than a `handPicked: boolean` beside a number: the
 * question *"what width would a full sweep have"* has no answer for a hand-picked set, and a null
 * cannot be accidentally compared to `outcomes.length` the way a 0 or a copy of the count can.
 */
export interface SweepSelection {
  chosen: ProductChoice[];
  because: string;
  currency: string;
  pricebook: string;
  /** The width a FULL sweep would have — `null` when the set was hand-picked and makes no claim. */
  available: number | null;
}

/**
 * Resolve a hand-picked set of price-book entries into a sweep selection.
 *
 * Every failure here REFUSES the sweep rather than narrowing it, and the reason is the same one in
 * three forms: a sweep's value is that its coverage is a stated fact. A set quietly reduced from 12
 * to 9 reports 9 of 9 passing, which reads as complete.
 *
 * A thin adapter over `resolveHandPickedProducts` (`@rlm/runtime`), which does the actual resolution
 * and its three set-level checks (capture membership, one price book, one currency) — moved there so
 * the single-quote multi-product path could use the identical rule instead of a second copy that
 * drifts. This function's own name, signature and `SweepSelection` shape stay as they were so nothing
 * else in this module has to change; only `available: null` is added back, since a hand-picked set
 * makes no width claim (a fact specific to a SWEEP, not to picking in general).
 */
export function handPickedSelection(
  rows: CatalogRows,
  ids: readonly string[],
  resolvedPricebookId: string,
): SweepSelection | { refused: string } {
  const result = resolveHandPickedProducts(rows, ids, resolvedPricebookId);
  if ("refused" in result) return result;
  return { ...result, available: null };
}

/** Split a list into fixed-size batches, preserving order. */
export function batches<T>(items: readonly T[], size: number): T[][] {
  // A non-finite size made `step` NaN, the loop ran once with `slice(0, NaN)` and the whole set vanished into
  // one empty batch. A caller that passes one has a bug; it is thrown, never absorbed.
  if (!Number.isFinite(size)) throw new Error(`batch size must be a finite number, got ${size}`);
  const out: T[][] = [];
  const step = Math.max(1, Math.floor(size));
  for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step));
  return out;
}

/** One quote this sweep will create — the isolated default (one product) or an opted-in group. */
export interface SweepUnit {
  /** `null` for the default, isolated shape. Named only when `groups` put two or more products here. */
  group: string | null;
  products: ProductChoice[];
}

/**
 * Partition a chosen set into the QUOTES the sweep will actually run — one unit per quote.
 *
 * A product with no entry in `groups` is its own unit, exactly the per-product isolation this file's
 * header argues for and keeps by default. Products sharing a group name become ONE unit, run as ONE
 * multi-line quote — the opt-in exception, made by whoever named the group, never inferred here.
 *
 * Order is preserved for ungrouped products; a group's unit is inserted at the position its FIRST
 * member appears, so a sweep's batches stay deterministic run to run for the same picks and the same
 * groups — required for `--pbe` to reproduce a specific failure from a report.
 */
export function buildSweepUnits(
  chosen: readonly ProductChoice[],
  groups: Readonly<Record<string, string>> = {},
): SweepUnit[] {
  const units: SweepUnit[] = [];
  const byGroup = new Map<string, SweepUnit>();
  for (const choice of chosen) {
    const g = groups[choice.pricebookEntryId];
    if (!g) {
      units.push({ group: null, products: [choice] });
      continue;
    }
    let unit = byGroup.get(g);
    if (!unit) {
      unit = { group: g, products: [] };
      byGroup.set(g, unit);
      units.push(unit);
    }
    unit.products.push(choice);
  }
  return units;
}

/**
 * How a grouped unit's row is LABELLED — its codes joined by this. A single product's label is its code,
 * so the two coincide exactly when the field named `code` still holds one (see `BulkProductOutcome.code`).
 * Both doors' sweeps label their units through this one function, so their rows read alike — and
 * `freezePricedFromRun` reads the separator back to keep a grouped row
 * out of a per-product etalon. A product code carrying ` + ` would be indistinguishable from a group;
 * none has been seen, and a caller that must resolve a row to a product reads the run's own report.
 */
export const GROUP_LABEL_SEPARATOR = " + ";

/** What a unit's row and its log lines are called — one code, or the group's codes joined. */
export function unitLabel(unit: SweepUnit): string {
  return unit.products.map((p) => p.code).join(GROUP_LABEL_SEPARATOR);
}

// ── The `--group` flag's wire form — composed and parsed HERE, so the two cannot drift ──
//
// `id=name,id=name`. The browser's CLI-equivalent line composes it (`cliEquivalent`) and
// `scripts/bulk-quote.ts` parses it. A group name is free text an operator typed — the picker's one-click
// default is "Quote 1", with a space — so pairs cannot be split on a plain ",": a name may carry one. They
// are split only where the next segment is an Id-shaped token followed by "=", which is what an entry
// starts with and what a name does not.

/** `groups` narrowed to the PICKED ids, in `--group` form. Empty when nothing is grouped. */
export function formatGroupFlag(
  groups: Readonly<Record<string, string>> | undefined,
  pbeIds: readonly string[] | undefined,
): string {
  const picked = new Set(pbeIds ?? []);
  return Object.entries(groups ?? {})
    .filter(([id, g]) => picked.has(id) && g)
    .map(([id, g]) => `${id}=${g}`)
    .join(",");
}

/** The inverse. Throws on a pair that is not `id=name`, naming the pair — a CLI turns that into exit 2. */
export function parseGroupFlag(raw: string): Record<string, string> {
  const groups: Record<string, string> = {};
  for (const pair of raw.split(/,(?=[A-Za-z0-9]{15,18}=)/).map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf("=");
    if (eq < 1 || eq === pair.length - 1) throw new Error(`--group entry "${pair}" is not "id=name"`);
    groups[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return groups;
}

/**
 * Fold one QUOTE's run into an outcome. A THROW becomes `CRASHED` rather than propagating: one
 * quote's crash must not end the sweep, which is the whole point of settling each batch.
 *
 * `unit.products` is one entry for the default, isolated shape and several for an opted-in group —
 * see `buildSweepUnits`. `code` and `expectedUnitPrice`/`price` genuinely mean something different for
 * the two: a single product's own code and its own etalon comparison, or — for a group — the joined
 * codes and NO single price, because "the" price of a multi-line quote is not one number. The full
 * per-line breakdown is not lost, only absent from this ONE summary row: it is still on the quote's
 * own linked report section, built from the SAME `r.checks` every isolated quote's row already reads.
 */
function outcomeOf(
  unit: SweepUnit,
  settled: PromiseSettledResult<QuoteRunResult>,
  fallbackRunId: string,
): BulkProductOutcome {
  const code = unitLabel(unit);
  const single = unit.products.length === 1 ? unit.products[0] : undefined;
  if (settled.status === "rejected") {
    return {
      code,
      ...(single?.expectedUnitPrice !== undefined ? { expectedUnitPrice: single.expectedUnitPrice } : {}),
      verdict: "CRASHED",
      runId: fallbackRunId,
      failures: [],
      error: String((settled.reason as Error)?.message ?? settled.reason).slice(0, 300),
    };
  }
  const r = settled.value;
  // The ETALON comparison is the one a sweep is FOR — computed now against computed then. It replaced
  // a match against the price book, which was moved out of the quote flow entirely: comparing to the
  // book is a CATALOG test, and on anything but a clean cart it is a false-failure generator.
  //
  // Matched on a substring because the row's label carries the etalon's own name and, when the two
  // disagree, the book's figure as well. Read ONLY for a single-product unit: a group's quote can
  // carry one such check per line, and `.find()` grabbing the first would show one line's price as if
  // it spoke for the whole quote — a summary that looks precise and is quietly wrong.
  const priceCheck = single ? r.checks.find((c) => c.what.includes("price matches the etalon")) : undefined;
  return {
    code,
    ...(priceCheck
      ? {
          price: {
            ...(priceCheck.expected !== undefined ? { expected: priceCheck.expected } : {}),
            ...(priceCheck.actual !== undefined ? { actual: priceCheck.actual } : {}),
            status: priceCheck.status,
          },
        }
      : {}),
    ...(single?.expectedUnitPrice !== undefined ? { expectedUnitPrice: single.expectedUnitPrice } : {}),
    ...(r.prices ? { prices: r.prices } : {}),
    verdict: r.verdict,
    runId: r.runId,
    ...(r.quoteId ? { quoteId: r.quoteId } : {}),
    ...(r.reportHtml ? { reportHtml: r.reportHtml } : {}),
    failures: r.checks
      .filter((c) => c.status === "FAIL")
      .map((c) => ({
        what: c.what,
        ...(c.expected !== undefined ? { expected: c.expected } : {}),
        ...(c.actual !== undefined ? { actual: c.actual } : {}),
      })),
    ...(r.error ? { error: r.error } : {}),
    ...(r.cleanup ? { cleanup: r.cleanup } : {}),
  };
}

/**
 * How wide a sweep runs: what was asked (unasked → 5, or the cap when it is lower — a clamp warning nobody's
 * number caused would be noise) and what runs, never more than the cap. ONE function, because the route's
 * header announces the width before the sweep starts and must say the number the sweep then actually uses.
 */
export function sweepWidth(batchSize: number | undefined, cap: number): { asked: number; size: number } {
  const asked = batchSize ?? Math.min(5, cap);
  return { asked, size: Math.min(asked, cap) };
}

/**
 * Sweep N products, each on its own quote.
 *
 * Never throws for a product's sake: a product that crashes is an outcome. It DOES return early when
 * asked to stop — checked between batches, the same granularity `runFlow` uses between steps, because
 * a stop that lands mid-batch would leave that batch's cleanup to chance.
 */
/**
 * The address pool of a sweep: the union of the named files, each address once, in file order.
 *
 * A file NAMED for the pool — by the caller or by the scenario — that cannot be read refuses the sweep, and
 * the sweep calls this before it creates anything. It used to be swallowed: a malformed or missing fixture
 * left the pool empty or half-read, and the sweep ran on different test data than it was told to, with
 * nothing said. One bad file refuses the whole pool, wherever it stands in the list — the rows already read
 * from the files before it are not a pool anybody asked for.
 */
export function readAddressPool(root: string, files: readonly string[]): CsvRow[] {
  const pool: CsvRow[] = [];
  try {
    const seen = new Set<string>();
    for (const f of files) {
      for (const row of readCsvFile(`${root}/${f}`)) {
        const key = JSON.stringify([row["ServiceStreet"], row["ServiceCity"], row["ServicePostalCode"]]);
        if (seen.has(key)) continue;
        seen.add(key);
        pool.push(row);
      }
    }
  } catch (e) {
    throw new Error(
      `the address pool named for this sweep could not be read (${(e as Error).message}) — nothing was created. ` +
        "Fix the fixture, or run without naming one.",
    );
  }
  return pool;
}

export async function runBulkSweep(req: BulkSweepRequest): Promise<BulkSweepResult> {
  const { log } = req;
  const capture = readCapture(req.paths, req.profile.org);

  // ── Refuse a scenario that cannot price, BEFORE touching the org ──
  //
  // A sweep of a non-pricing scenario is not a slower sweep, it is a different act: every product
  // passes, nothing is priced, and the result is unfreezable and uncomparable. Refusing costs nothing
  // here and saves N quote creations that answer no question.
  if (!scenarioPrices(req.scenario, req.standardSteps)) {
    const why =
      `scenario "${req.scenario?.name ?? "(unnamed)"}" does not reach the step that puts lines on a ` +
      `quote (steps ${(req.scenario?.steps ?? []).join(", ") || "none"}), so no product would be ` +
      `priced. A sweep of it completes with every product PASSED and produces nothing to freeze or ` +
      `compare. Pick a scenario whose steps include pricing.`;
    log(`✗ REFUSED — ${why}`);
    return {
      runId: req.runId,
      because: why,
      currency: "",
      pricebook: "",
      release: "",
      fullWidth: false,
      outcomes: [],
      counts: { attempted: 0, passed: 0, failed: 0, stopped: 0, interrupted: 0, refused: 0, crashed: 0 },
      accountingHolds: true,
    };
  }

  // The price book is READ from the org, not taken from the capture's metadata — the same source the
  // individual runs use, so the sweep prices in the book they price in. A sweep that selected against
  // a different book would compare against prices from a book nobody sells through.
  // ── A NAMED currency: everything knowable before a unit starts is checked HERE ──
  //
  // A sweep has no currency of its own to be asked for; the scenario may name one. When it does, the selection
  // below is restricted to it, and a contradiction refuses the whole sweep with no unit started. When it does
  // not, nothing here runs and the sweep is the sweep it always was (`run-currency.ts`).
  const namedCurrency = runCurrencyOf({}, req.scenario?.context).named;
  const refuseSweep = (why: string, release = ""): BulkSweepResult => {
    log(`✗ REFUSED — ${why}`);
    return {
      runId: req.runId,
      because: why,
      currency: "",
      pricebook: "",
      release,
      fullWidth: false,
      outcomes: [],
      counts: { attempted: 0, passed: 0, failed: 0, stopped: 0, interrupted: 0, refused: 0, crashed: 0 },
      accountingHolds: true,
    };
  };
  if (namedCurrency) {
    const conflict = quoteFieldsRefusal(namedCurrency, req.scenario?.quoteFields);
    if (conflict) return refuseSweep(conflict);
  }

  const ctx = await resolveTransactionContext(req.conn, {
    ...(req.scenario?.context ?? {}),
    ...(namedCurrency ? { currencyOrigin: "scenario" as const } : {}),
    // AFTER the scenario spread, so an explicit request wins over a scenario default: the caller asking
    // for a specific book is the more specific statement of intent.
    ...(req.pricebookId ? { pricebookId: req.pricebookId } : {}),
    now: req.now,
  });
  // Read before anything can return: an empty selection still produced a result, and a result that
  // cannot say which API served it is not promotable.
  const release = await req.conn.apiVersion();

  // ── The set is chosen ONCE, up front, by exactly one of two rules ──
  //
  // Stated rather than rediscovered per run, so the sweep's coverage is a fact and two sweeps of the
  // same width cover the same products. Hand-picked WINS when present: it is the more specific of the
  // two answers, and honouring both would let a caller ask for 5 products and get 12.
  const picked = req.pricebookEntryIds?.length
    ? handPickedSelection(capture.catalog as CatalogRows, req.pricebookEntryIds, ctx.pricebookId)
    : selectProducts(capture.catalog as CatalogRows, {
        pricebookId: ctx.pricebookId,
        // A NAMED currency restricts the choice to its entries. Unnamed → the selection's own rule, as before.
        ...(namedCurrency ? { currency: namedCurrency.currency } : {}),
        revenueKind: req.revenueKind ?? req.scenario?.revenueKind ?? "recurring",
        count: req.products ?? 1,
        // An API sweep's width is catalog coverage, so it is not narrowed. A UI sweep adds each product through
        // the catalog browser, which finds a product by NAME only — so it chooses from the pool a single UI run
        // chooses from (catalogued, uniquely named). Measured on a live capture: unrestricted, the first
        // recurring products by role were all name-shared twins, and a unit would add whichever twin the search
        // listed first.
        ...(req.method === "UI" ? { requireCatalogued: true, requireUniqueName: true } : {}),
      });

  // A refused pick returns before anything is created. Same shape as the scenario refusal above:
  // `accountingHolds` true because zero attempted and zero in every bucket does add up.
  if ("refused" in picked) {
    log(`✗ REFUSED — ${picked.refused}`);
    return {
      runId: req.runId,
      because: picked.refused,
      currency: "",
      pricebook: "",
      release,
      fullWidth: false,
      outcomes: [],
      counts: { attempted: 0, passed: 0, failed: 0, stopped: 0, interrupted: 0, refused: 0, crashed: 0 },
      accountingHolds: true,
    };
  }
  const selection: SweepSelection = picked;

  // The named currency against what was selected — still before any unit. A hand-picked set states ONE
  // currency for itself (`handPickedSelection` refuses a mixed one), so it is judged as that one answer.
  if (namedCurrency) {
    const handPicked = Boolean(req.pricebookEntryIds?.length);
    const why = handPicked
      ? chosenRefusal({
          named: namedCurrency,
          placesProducts: true,
          chosen: selection.chosen.map((c) => ({ code: c.code, ...(selection.currency ? { currency: selection.currency } : {}) })),
        })
      : poolRefusal({
          named: namedCurrency,
          placesProducts: true,
          captureRead: true,
          poolCurrencies: (picked as { poolCurrencies?: Record<string, number> }).poolCurrencies,
          ...(ctx.pricebookName ? { pricebook: ctx.pricebookName } : {}),
        });
    if (why) return refuseSweep(why, release);
  }

  log(`0. sweep      ${selection.chosen.length} product(s) · ${selection.because}`);
  if (!selection.chosen.length) {
    // An empty choice is not a pass. It means the rule matched nothing, which is a finding about the
    // catalog, and running zero products while reporting success is the defect this refuses.
    log("✗ REFUSED — the selection rule matched no product; nothing to sweep");
    return {
      runId: req.runId,
      because: selection.because,
      currency: selection.currency,
      pricebook: selection.pricebook,
      release,
      fullWidth: false,
      outcomes: [],
      counts: { attempted: 0, passed: 0, failed: 0, stopped: 0, interrupted: 0, refused: 0, crashed: 0 },
      accountingHolds: true,
    };
  }

  // ── The batch cannot exceed the plane's cap ──
  //
  // A wider batch does not go faster; the surplus runs are REFUSED by the lock and arrive as crashes.
  // Measured: `--batch 10` against a data cap of 5 returned 5 passed and 5 "at capacity" crashes, and
  // the products were never tested. Clamping is the honest behaviour, and it says what it did — a
  // silently narrowed batch would make a sweep look slower than the number the operator chose.
  //
  // On the plane the units contend on: `data` for the API, `ui` for a browser per quote — whose cap is the
  // ORG's (1 unless its profile declares `caps.ui`), so a UI sweep is as wide as the number that keeps single
  // UI runs from overloading one session pool.
  const plane = planeFor(req.method);
  // `solo`: the units run one at a time whatever the plane's cap — a Login-As sweep, whose units share one hold.
  const cap = req.solo ? 1 : (req.locks?.capFor(plane, req.profile.org) ?? (plane === "ui" ? 1 : 5));
  const { asked, size } = sweepWidth(req.batchSize, cap);

  // ── A DISTINCT address per run ──
  //
  // Every run used to bind the same one: the scenario's `addressFrom` resolves to the FIRST row of the
  // pool, for all of them. That is how a parallel sweep came to create N Accounts with identical
  // billing addresses, and the standard Account matching rule matches on name TOGETHER WITH billing
  // city or street — the best explanation for the `DUPLICATES_DETECTED` that stopped the first sweep.
  //
  // Round-robin over the pool, by index, so it stays deterministic: the same sweep binds the same
  // address to the same product every time, which is what lets a failure be reproduced from a report.
  // Beyond the pool's size addresses repeat, and that is stated rather than hidden — the pool here
  // holds 160 distinct addresses, so a sweep wider than that reuses them by design.
  // Several files, comma-separated, DEDUPED — because the engagement's location fixtures are
  // INDEPENDENT sets rather than nested ones (measured: 3 + 10 + 50 + 100 rows, 160 distinct, the
  // 100-file overlapping the others on nothing). Reading them all is how a sweep gets every address
  // the engagement has instead of the largest single file's worth.
  let addressPool: CsvRow[] = [];
  const poolFiles = (req.addressesFrom ?? req.scenario?.addressFrom ?? "")
    .split(",")
    .map((f: string) => f.trim())
    .filter(Boolean);
  if (poolFiles.length) addressPool = readAddressPool(req.paths.root, poolFiles);
  if (addressPool.length) {
    log(
      `   addresses   ${addressPool.length} in the pool · one per run, round-robin` +
        (selection.chosen.length > addressPool.length
          ? ` · ${selection.chosen.length - addressPool.length} run(s) reuse an address`
          : " · all distinct"),
    );
  }
  if (size < asked) {
    log(
      `   ⚠ batch ${asked} clamped to ${size} — the ${plane} plane admits ${cap} concurrent operations ` +
        `on this org. Raise the cap deliberately to go wider.`,
    );
  }
  // Every refusal is behind us, so this sweep is a numbered run from here — see `mintTestRunNumber`.
  const testRunNumber = (req.mintTestRunNumber ?? (() => mintTestRunNumber(req.paths, (m) => {
    log(`   ⚠ ${m}`);
    req.logger?.warn(m);
  })))() ?? undefined;
  const execute = req.execute ?? runQuoteFlow;
  // One preflight cache for THIS sweep: its units share the sweep's identities, so the org is asked once per
  // identity — and the next sweep asks again (see `PreflightCache`).
  const preflightCache = newPreflightCache();
  // One unit = one quote: the default, isolated shape (one product) unless `req.groups` opted specific
  // hand-picked products into sharing a quote — see `buildSweepUnits`. Batched exactly like the flat
  // product list used to be, because the cap this guards is concurrent `runQuoteFlow` calls, i.e.
  // concurrent quotes, which is what a unit IS regardless of how many products ride on it.
  const unitList = buildSweepUnits(selection.chosen, req.groups ?? {});
  const unitBatches = batches(unitList, size);
  const outcomes: BulkProductOutcome[] = [];
  let stoppedEarly: string | undefined;

  for (const [i, group] of unitBatches.entries()) {
    const stop = req.shouldStop?.();
    if (stop) {
      stoppedEarly = stop;
      log(`⏹ stopped between batches — ${stop}. ${outcomes.length} of ${unitList.length} done`);
      break;
    }
    log(`── batch ${i + 1}/${unitBatches.length} · ${group.map(unitLabel).join(", ")}`);

    // allSettled, not all: one quote's failure must not abort the batch (HARVEST #43). Each quote
    // gets its OWN runId derived from the sweep's, so a report is traceable back to the sweep that
    // asked for it without a lookup table.
    const settled = await Promise.allSettled(
      group.map((unit, j) => {
        const idx = i * size + j + 1;
        const childId = `${req.runId}_p${String(idx).padStart(3, "0")}`;
        const ids = unit.products.map((p) => p.pricebookEntryId);
        return execute({
          profile: req.profile,
          paths: req.paths,
          conn: req.conn,
          ...(req.cleanupConn ? { cleanupConn: req.cleanupConn } : {}),
          naming: req.naming,
          ...(req.compare ? { compare: req.compare } : {}),
          ...(req.scenario ? { scenario: req.scenario } : {}),
          standardSteps: req.standardSteps,
          method: req.method,
          now: req.now,
          ...(req.persona ? { persona: req.persona } : {}),
          ...(req.auth ? { auth: req.auth } : {}),
          ...(req.requiredFields ? { requiredFields: req.requiredFields } : {}),
          preflightCache,
          // A browser unit replaces it with the user its session proved — see `runInBrowser`.
          ...(req.author ? { author: req.author } : {}),
          runShort: `${req.runShort}${String(idx).padStart(3, "0")}`.slice(-6),
          runId: childId,
          // ONE product per quote by default — the isolation this sweep exists to provide. Several
          // only when `req.groups` named this specific unit as an opt-in exception (see the field's
          // own doc): `pricebookEntryIds` (plural) is the multi-line mechanism `quote-run.ts` already
          // has, reused per QUOTE UNIT rather than once for the whole sweep.
          ...(ids.length > 1 ? { pricebookEntryIds: ids } : { pricebookEntryId: ids[0]! }),
          // The currency of the SET, computed once by the selection and identical for every child by
          // construction: a set spanning two currencies is refused before any quote is created. Without
          // it an entry in a non-default currency lands on a Quote carrying the org's default and the
          // platform refuses the line — measured, every product in the sweep, at the line step, after
          // the earlier steps had passed.
          //
          // MARKED when nobody named a currency: then this is the sweep's own arithmetic being passed on, not
          // an intent, and the unit must not treat it as one — it would start refusing things an unnamed sweep
          // never refused. A named currency travels unmarked and the unit holds it to the same checks.
          ...(selection.currency
            ? { currency: selection.currency, ...(namedCurrency ? {} : { currencyOrigin: "sweep-selection" as const }) }
            : {}),
          // The BOOK the entries came from, for the same reason as the currency: a child run resolves its
          // own context, so without this it prices into the org's standard book while holding an entry
          // from another one. `ctx.pricebookId` is what the selection itself was made against.
          ...(ctx.pricebookId ? { pricebookId: ctx.pricebookId } : {}),
          ...(req.attributeValues && Object.keys(req.attributeValues).length
            ? { attributeValues: req.attributeValues }
            : {}),
          // One HTML for the sweep, not one per quote. The JSON stays — see `skipHtml`.
          skipHtml: true,
          // This run's OWN address — see the block above. One per QUOTE, not per product on it.
          ...(addressPool.length ? { quoteAddress: addressPool[(idx - 1) % addressPool.length]! } : {}),
          // The SAME locations on every quote, and `Array.isArray` rather than `.length`: an empty
          // array is the caller saying zero, which is a different request from saying nothing. Omitted
          // → each run falls back to the scenario's own fixture, exactly as a CLI run does.
          ...(Array.isArray(req.sites) ? { sites: req.sites } : {}),
          ...(req.keep ? { keep: true } : {}),
          ...(req.shouldStop ? { shouldStop: req.shouldStop } : {}),
          ...(req.stopSignal ? { stopSignal: req.stopSignal } : {}),
          // Each quote's own run narrates under its code(s), or 75 runs interleave into noise.
          log: (line) => log(`   [${unitLabel(unit)}] ${line}`),
          ...(req.onStep ? { onStep: (event: StepEvent) => req.onStep!(unitLabel(unit), event) } : {}),
          // Passed through UNDECORATED, and the temptation resisted here is worth naming: binding
          // `productCode: choice.code` would make each child's records self-describing, and a
          // product code is exactly what the shared log file may not hold — catalog data, named in
          // the invariant beside prices and addresses. The child binds its own `runId`, which is
          // the identifier, and the sweep's report already maps a runId to its product(s).
          ...(req.logger ? { logger: req.logger } : {}),
          renderHtml: req.renderHtml,
          ...(req.locks ? { locks: req.locks } : {}),
          ...(req.buildSha !== undefined ? { buildSha: req.buildSha } : {}),
        });
      }),
    );

    settled.forEach((s, j) => {
      const unit = group[j]!;
      const idx = i * size + j + 1;
      outcomes.push(outcomeOf(unit, s, `${req.runId}_p${String(idx).padStart(3, "0")}`));
    });
    req.onProgress?.(outcomes.length, unitList.length);
  }

  return writeBulkSweepReport({
    runId: req.runId,
    ...(testRunNumber ? { testRunNumber } : {}),
    paths: req.paths,
    profile: req.profile,
    method: req.method,
    now: req.now,
    renderBulkHtml: req.renderBulkHtml,
    ...(req.buildSha ? { buildSha: req.buildSha } : {}),
    ...(req.scenario?.name ? { scenarioName: req.scenario.name } : {}),
    ...(req.persona ? { persona: req.persona } : {}),
    outcomes,
    currency: selection.currency,
    pricebook: selection.pricebook,
    release,
    because: selection.because,
    // Every product the rule offered, not a slice of them — and NOT "the caller asked for >= what
    // exists", because a stop can end a sweep short of what it selected.
    //
    // A HAND-PICKED set is never full width, whatever its size: `available` is null there because the
    // question has no answer, and 12 boxes ticked out of 325 says nothing about the catalog even when
    // the 12 all pass. Claiming otherwise would tell a later comparison that 195 absent products LEFT
    // the catalog rather than that nobody asked about them — the exact inversion that produced 182
    // CRITICAL findings on a clean org.
    fullWidth: selection.available !== null && outcomes.length === selection.available,
    ...(stoppedEarly ? { stoppedEarly } : {}),
    log,
  });
}

/** What `writeBulkSweepReport` needs — everything `runBulkSweep`'s own tail used to close over. */
export interface WriteBulkSweepReportInput {
  runId: string;
  /** The sweep's own Test Run# — see `BulkSweepRequest.testRunNumber`. */
  testRunNumber?: string;
  paths: EngagementPaths;
  profile: OrgProfile;
  method: "API" | "UI";
  now: Date;
  renderBulkHtml: BulkReportRenderFn;
  /** The build the sweep ran on — recorded so a priced etalon frozen from it can say which code priced it. */
  buildSha?: string;
  /** Recorded because a run is not identifiable without it — see the note beside its use below. */
  scenarioName?: string;
  /** WHO the products ran as — written into the sweep's `report.json`, where a priced freeze reads it. */
  persona?: RunPersona;
  outcomes: BulkProductOutcome[];
  currency: string;
  pricebook: string;
  release: string;
  because: string;
  fullWidth: boolean;
  stoppedEarly?: string;
  log: (line: string) => void;
}

/**
 * Fold a finished set of product outcomes into ONE sweep report — `report.json` (`kind: "bulk-sweep"`,
 * which is what makes `/api/history` group the children under one row and label it "Bulk"),
 * `checks.json`, and `report.html`.
 *
 * `runBulkSweep`'s tail, kept as its own function because it is a separate act: the units have run, and
 * every one already wrote its own `report.json` (and skipped its own `report.html` — hundreds of report files are
 * not a report). What is left is folding them into one file.
 */
export function writeBulkSweepReport(input: WriteBulkSweepReportInput): BulkSweepResult {
  const { outcomes, log } = input;
  const counts = {
    attempted: outcomes.length,
    passed: outcomes.filter((o) => o.verdict === "PASSED").length,
    failed: outcomes.filter((o) => o.verdict === "FAILED").length,
    stopped: outcomes.filter((o) => o.verdict === "STOPPED").length,
    interrupted: outcomes.filter((o) => o.verdict === "INTERRUPTED").length,
    refused: outcomes.filter((o) => o.verdict === "REFUSED").length,
    crashed: outcomes.filter((o) => o.verdict === "CRASHED").length,
  };
  // PLANNED is possible from a dry run and would break the sum; it is counted nowhere on purpose, so
  // the invariant catches it rather than absorbing it silently.
  const accountingHolds =
    counts.passed + counts.failed + counts.stopped + counts.interrupted + counts.refused + counts.crashed ===
    counts.attempted;

  const result: BulkSweepResult = {
    runId: input.runId,
    ...(input.testRunNumber ? { testRunNumber: input.testRunNumber } : {}),
    because: input.because,
    currency: input.currency,
    pricebook: input.pricebook,
    release: input.release,
    fullWidth: input.fullWidth,
    outcomes,
    counts,
    accountingHolds,
    ...(input.stoppedEarly ? { stoppedEarly: input.stoppedEarly } : {}),
  };

  // ── The SWEEP's own report ──
  //
  // Each product already writes its own, and for 207 products that is 207 HTML files and nowhere to
  // look. The summary is one table: a row per product, expected price beside actual. Same frozen
  // renderer as everything else, so a sweep and a single run read alike — `method` swaps labels only.
  try {
    const dir = input.paths.reportDir(input.runId);
    const out = beginRunResult(dir);

    // ── Every quote's own full report, read back from its artifacts ──
    //
    // Built BEFORE the check rows, because the rows link into these sections and a row may only link
    // to a section that exists. Each product's run wrote its JSON and deliberately skipped its HTML
    // (`skipHtml`) — 207 report files is not a report — so everything needed is on disk and the sweep
    // renders it through the SAME renderer a single test uses.
    //
    // Read through the run-result store: a child whose result was never PUBLISHED (its writer died between
    // two files) gets no section, exactly like a child that wrote nothing — a section rendered from half a
    // result would show a report the run never finished. A legacy child (written before publication
    // existed) is its own complete record and is shown.
    const sections = outcomes.map((o, i) => {
      // An outcome with NO runId is a run that crashed before it had one. It still gets a row and
      // still counts, but there is no child directory to read — asking for one would resolve to the
      // reports ROOT and read whatever happens to sit there, which is worse than reading nothing. The
      // path is built only AFTER that test: the builder refuses an empty run id by throwing, and one
      // runId-less outcome used to take the whole sweep report down with it.
      const childDir = o.runId ? input.paths.reportDir(o.runId) : undefined;
      const childResult = childDir ? readableReport(readRunResultAt(childDir)) : undefined;
      const read = <T>(file: "step-results.json" | "cart-prices.json" | "checks.json"): T | null => {
        const r = childDir ? readRunFile<T>(childDir, file) : undefined;
        return r?.state === "ok" ? r.value : null;
      };
      return {
        index: i + 1,
        code: o.code,
        ...(childResult
          ? {
              // `artifactsDir` is re-stated: the recorded one is an absolute path from the machine that
              // ran it, and a report rendered elsewhere must read the files that are actually here.
              result: { ...childResult, artifactsDir: childDir },
              steps: read<unknown[]>("step-results.json") ?? [],
              prices: read<unknown>("cart-prices.json"),
              checks: read<unknown[]>("checks.json") ?? [],
              // Passed through by FILENAME, exactly as recorded — `bulk-report.ts` resolves it against
              // `artifactsDir` above the same way it already resolves that run's screenshots.
              video: childResult["video"] as string | undefined,
            }
          : {}),
      };
    });

    // One CheckRow per product. The check table groups by `group`, and the group here is the whole
    // sweep rather than a step: a sweep has no steps of its own, and inventing per-product groups
    // would put 207 headings above 207 single-row tables.
    //
    // ── `INFO` only where a price comparison genuinely could have happened ──
    //
    // The API door prices every product against an etalon, and "PASSED but no etalon frozen" is
    // reported as `INFO` on purpose — a green row must not overclaim a price match nobody checked.
    // A UI sweep's row is its VERDICT: whatever a unit's own report says about the etalon, it says in that
    // unit's section, and its verdict already carries any failed check. Reporting its rows as `INFO`
    // did something worse than understate the row — with every row `INFO`, `PASS + FAIL` across the
    // whole sweep is zero, and the summary banner's own pass/fail rule (`render.ts`) reads a zero
    // denominator as FAILED. A 3-for-3 UI Bulk sweep therefore rendered a red "TEST FAILED" banner
    // over a page that said PASSED everywhere else on it.
    const isUi = input.method === "UI";
    const rows = outcomes.map((o, i) => ({
      group: isUi ? "UI Bulk sweep" : `Pricing sweep · ${input.currency}`,
      field: o.code,
      // ── The row IS the index ──
      //
      // Each one links to that product's own full report further down this same file. There was a
      // separate index table above these rows for one commit and it was a duplicate — same codes, same
      // expected, same actual, same status, twice in a row. The owner caught it immediately, and the
      // fix is the smaller thing: this table already existed and already had a `link` field.
      //
      // In-page (`#pNNN`), so it scrolls rather than opening a second copy of an 18 MB document. Set
      // ONLY when that section exists: a product whose run crashed before writing anything has no
      // report to jump to, and a link that silently does nothing is worse than a plain row.
      ...(sections[i]?.result ? { link: `#p${String(i + 1).padStart(3, "0")}` } : {}),
      ...(o.price?.expected !== undefined ? { expected: o.price.expected } : {}),
      ...(o.price?.actual !== undefined
        ? { actual: o.price.actual }
        : o.error
          ? { actual: o.error.slice(0, 120) }
          : {}),
      // A product whose run never got to the price check is not a passing product. Its verdict IS the
      // status, so a crash or a refusal reads as a failure here rather than as a missing row.
      status: o.verdict === "PASSED" ? (isUi ? "PASS" : (o.price?.status ?? "INFO")) : "FAIL",
    }));
    out.json("checks.json", rows);
    out.record(
      // `scenario` and `method` are recorded because a run is not identifiable without them: the
      // History list showed "—" in its Scenario column for every bulk run, so a sweep of
      // `product-to-cart` and one of `discounted-quote` were indistinguishable a day later. They are
      // written beside the result rather than into `BulkSweepResult`, which is what the CALLER gets
      // back and already knows both.
      {
        ...result,
        kind: "bulk-sweep",
        // WHICH ORG measured these prices. The reports directory is engagement-wide, so a sweep's own
        // file is the only place its org can be read back — and a priced etalon frozen from it records
        // an org, which must be the one that measured, not the one typed at freeze time.
        org: input.profile.org,
        ...(input.profile.instanceUrl ? { instanceUrl: input.profile.instanceUrl } : {}),
        method: input.method,
        ...(input.buildSha ? { buildSha: input.buildSha } : {}),
        ...(input.scenarioName ? { scenario: input.scenarioName } : {}),
        ...(input.persona ? { persona: input.persona } : {}),
        startedAt: input.now.toISOString(),
        // WALL time, not the sum of the products' — they ran in parallel, so a sum would report
        // several minutes for a run that took seconds. A flow report records its own the same
        // way, which is what lets one History column serve both kinds.
        durationMs: Date.now() - input.now.getTime(),
      },
    );

    const render = input.renderBulkHtml;
    let htmlFile: string;
    try {
      htmlFile = out.html(
        render(
          {
            runId: input.runId,
            ...(input.testRunNumber ? { testRunNumber: input.testRunNumber } : {}),
            artifactsDir: dir,
            sandbox: input.profile.label ?? input.profile.org,
            method: input.method,
            status: counts.failed || counts.crashed ? "failed" : "completed",
            startedAt: input.now.getTime(),
            durationMs: Date.now() - input.now.getTime(),
            ...(input.profile.instanceUrl ? { instanceUrl: input.profile.instanceUrl } : {}),
            transport:
              input.method === "UI"
                ? "Playwright · one browser session PER PRODUCT"
                : "REST + anonymous Apex · one quote PER PRODUCT",
            // A sweep's rows are QUOTES, one per product — so the banner reads ALL QUOTES PASSED and the
            // first stat "Quotes Passed 3/3". Called "Checks" it reported a count of assertions, which is
            // not what a reader of a sweep is counting. §2 of the report contract.
            checkUnit: "Quotes",
            summary:
              `${counts.attempted} product(s) ${input.method === "UI" ? "run through the UI" : "priced on their own quote"} — ` +
              `${counts.passed} passed, ${counts.failed} failed, ${counts.crashed} crashed. ` +
              (accountingHolds ? "" : "⚠ the counts do not add up, which is a defect in the sweep. ") +
              input.because,
          },
          // The summary's own check table — one row per product, expected beside actual. The sweep has
          // no steps of its own: its products ARE its result, and a synthetic step per batch would be a
          // plan rather than something that happened.
          rows,
          sections,
        ),
      );
    } finally {
      // Published even when rendering throws, as a single run's is: the sweep's `report.json` is what a
      // priced freeze reads, and a rendering bug must not cost the sweep its record.
      out.publish({ kind: "bulk-sweep", runId: input.runId });
    }
    // ── The size is LOGGED, because this file grows with the sweep ──
    //
    // Measured on this engagement for an API sweep: the summary is ~90 KB and each quote's full report
    // adds ~87 KB, so 3 products is ~350 KB and the whole 207-product catalog projects to ~18 MB. That
    // is one file a browser will open slowly rather than a file it refuses, and the trade was
    // deliberate — the alternative was 207 files.
    //
    // ── A UI sweep is a different order of magnitude, and that arithmetic does NOT carry ──
    //
    // §5 of the report contract puts the screen recording in a UI run's report, and §8 rule 1 says a
    // bulk section is the frozen renderer's own output unmodified — so a UI sweep's sections carry
    // video, embedded like everything else. Measured on this engagement: recordings run 3.7–7.8 MB
    // each, ~+33% as base64. That is 5–10 MB per product rather than 87 KB, and it is the SPEC's
    // consequence, not an accident to engineer away.
    //
    // So the number below is the whole warning system for the UI door. If a wide UI sweep ever has to
    // be readable, the lever already exists in the contract — the `print` render mode suppresses
    // `.video-wrap` — and that is the answer, not dropping the recording or splitting the file.
    const bytes = statSync(htmlFile).size;
    const size = bytes > 1_000_000 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
    log(
      `   report      ${htmlFile} · ${size} · ` +
        `${sections.filter((s) => s.result).length} of ${sections.length} quote(s) included in full`,
    );
  } catch (e) {
    // A report failure must never mask the sweep's own result — the same rule the single run follows.
    log(`   ⚠ sweep report not written: ${(e as Error).message.slice(0, 120)}`);
  }

  return result;
}
