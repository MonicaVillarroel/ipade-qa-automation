// ══════════════════════════════════════════════════════════
// ── Freezing a catalog etalon — ONE implementation, two doors ──
// ══════════════════════════════════════════════════════════
//
// ── Why this is not left in the CLI script ──
//
// Freezing REFUSES for measured reasons: a capture that recorded integrity problems, an axis that could
// not be read, a key that fell back to a record Id, and an etalon that already exists under this label.
// While that logic lived only in `scripts/freeze.ts`, a browser button could not have it — and the way
// that button gets built under pressure is a five-line route that writes the file. Then two doors
// disagree about what is safe to freeze, and the disagreement shows up as a bad etalon, which nothing
// downstream can question: every later run measures against it and reports the difference as the org's
// fault.
//
// So the decision lives here and both doors call it. What each door still owns is presentation and its
// own exit convention — a CLI exits with a code, a route answers with JSON.
//
// ── Refusals are values, never thrown ──
//
// Each refusal is a legitimate answer a caller must show a person, not an exceptional condition: "you
// already have an etalon under this label" is information. Throwing would push every caller into a
// try/catch that has to re-derive which refusal it caught from a message string.
//
// ── The clock is injected ──
//
// `frozenAt` is stamped from `now`, which the caller supplies. Reading the clock in here would make the
// function untestable in the one dimension that matters — that the recorded instant is the one written
// into the file and into the archive name of whatever it replaces.

import {
  type BaselineKind,
  baselineArchiveStamp,
  type EngagementPaths,
} from "@rlm/contracts";
import {
  promoteBaseline,
  promotePricedBaseline,
  type PricedProductInput,
} from "@rlm/baseline";
import { fingerprintOf, keyHealthWarnings, pricingContextOf, readCapture } from "@rlm/discovery";
import { GROUP_LABEL_SEPARATOR } from "./bulk";
import { archiveBaselineFile, baselineFileOf, readBaselineHeader, writeBaseline } from "./baseline-store";
import { describeUnreadable, readSweepResult, type SweepReportFile } from "./run-result-store";

export interface FreezeCatalogInput {
  paths: EngagementPaths;
  org: string;
  /** No default anywhere: the label is what says whether this is an etalon or a snapshot. */
  label: string;
  frozenBy: string;
  /** Omitted → the capture `current` points at. */
  captureId?: string;
  /** Replace an existing etalon under this label. Without it, an existing label is a refusal. */
  replace?: boolean;
  /** Freeze despite blockers. The blockers are then reported as part of the etalon, never dropped. */
  force?: boolean;
  /** The instant recorded as `frozenAt`. Injected so a test can assert what was written. */
  now?: Date;
}

// `no-run` and `not-a-sweep` belong to the PRICED door and are named here rather than in a second
// union: both doors answer a caller that has to render a refusal, and two unions would let one door
// grow a refusal the other cannot describe.
export type FreezeRefusal =
  | "no-capture"
  | "label-taken"
  | "blockers"
  | "archive-unstampable"
  | "no-run"
  | "not-a-sweep"
  | "wrong-org"
  // An approved priced etalon is replaced only by a person's explicit act — never by a freeze, forced or not.
  | "approved-etalon";

export interface FrozenCatalog {
  ok: true;
  file: string;
  label: string;
  fromCapture: string;
  frozenAt: string;
  axes: number;
  rows: number;
  fingerprint: unknown;
  /** Path of the etalon this one replaced, when there was one. */
  archived?: string;
  /** Blockers that were overridden by `force`. Empty on a clean freeze — never omitted. */
  forced: readonly string[];
}

export interface RefusedFreeze {
  ok: false;
  refusal: FreezeRefusal;
  /** Written for a person, because both doors show it to one. */
  message: string;
  blockers?: readonly string[];
}

export type FreezeCatalogResult = FrozenCatalog | RefusedFreeze;

/**
 * Copy the etalon being replaced into `archive/`, stamped with the date IT was frozen (DATA-LAYOUT §2c).
 *
 * Returns the archive path, `null` when there was nothing to replace, or a refusal when the file being
 * replaced carries no usable `frozenAt` — an archive entry whose name misstates when it was frozen is
 * worse than no archive, because it will be read as provenance.
 */
export function archiveBaseline(
  paths: EngagementPaths,
  org: string,
  kind: BaselineKind,
  label: string,
): { archived: string | null } | RefusedFreeze {
  const file = baselineFileOf(paths, org, kind, label);
  const current = readBaselineHeader(paths, org, kind, label);
  if (current.state === "absent") return { archived: null };
  // Corrupt, or of a version this build does not read: either way its `frozenAt` cannot be trusted, and a
  // file written by a NEWER build must not be replaced by an older format without a person deciding so.
  if (current.state !== "ok") {
    return {
      ok: false,
      refusal: "archive-unstampable",
      message:
        `refusing to replace ${file}: ` +
        (current.state === "corrupt"
          ? `it could not be parsed (${current.error}).`
          : `it carries baseline version ${JSON.stringify(current.version)}, which this build does not read.`),
    };
  }
  const frozenAt = current.value["frozenAt"];
  const stamp = baselineArchiveStamp(frozenAt);
  if (!stamp) {
    return {
      ok: false,
      refusal: "archive-unstampable",
      message:
        `refusing to replace ${file}: it carries no usable "frozenAt", so the archive copy could only ` +
        "be named with a date that is not the one it was frozen on. Fix or remove the file by hand.",
    };
  }
  return { archived: archiveBaselineFile(paths, org, kind, label, stamp) };
}

/**
 * Everything about this capture that would become the etalon if it were frozen.
 *
 * Pure and exported so it can be exercised in both directions offline — the same reason
 * `decideRunVerdict` is a function rather than an `if` at its call site. A blocker is not a refusal by
 * itself: `--force` exists, and a forced freeze RECORDS what it overrode. What a blocker guarantees is
 * that nobody freezes one of these without saying so.
 *
 * ── The three scope blockers, and why reading the scope was missing ──
 *
 * The first three checks ask whether the capture is internally sound. They cannot ask whether it is a
 * capture of the RIGHT THING, and that gap is reachable: `ScopeResult` already documents that a capture
 * silently scoped by a fallback *looks exactly like* one scoped by `all`, and nothing acted on it.
 *
 * Measured on a real org: an engagement whose chain is `catalog → sample` on an org with no category
 * hierarchy falls through to `sample`, which takes an alphabetical prefix of a stock catalog nobody
 * intends to test — a few thousand products out of tens of thousands, every price zero. Freezing that produced no blocker, and
 * every later comparison would have been green against the wrong catalog forever.
 */
export function catalogFreezeBlockers(capture: ReturnType<typeof readCapture>): string[] {
  const blockers: string[] = [];
  if (capture.meta.integrity.length) {
    blockers.push(
      `the capture records ${capture.meta.integrity.length} integrity problem(s): ` +
        capture.meta.integrity.join("; "),
    );
  }
  if (Object.keys(capture.gaps).length) {
    blockers.push(
      `${Object.keys(capture.gaps).length} axis/axes could not be read: ` +
        Object.entries(capture.gaps)
          .map(([axis, why]) => `${axis} (${why})`)
          .join("; "),
    );
  }
  const keyWarnings = keyHealthWarnings(capture.identity);
  if (keyWarnings.length) blockers.push(`key health: ${keyWarnings.join("; ")}`);

  // The engagement's FIRST-choice strategy did not run. The chain is an ordered statement of intent,
  // so a later one winning means the capture holds a different set of products than the policy asks
  // for — and the narrower the fallback, the more it looks like a clean small catalog.
  const fellThrough = Object.entries(capture.scope.fellThrough ?? {});
  if (fellThrough.length) {
    blockers.push(
      `the scope fell through to "${capture.scope.strategy}": ` +
        fellThrough.map(([kind, why]) => `${kind} — ${why}`).join("; ") +
        `. The etalon would describe ${capture.scope.productCount} product(s) the policy did not ask for`,
    );
  }

  // A cap cut the scope short. `truncated` means the capture was TRYING to be complete and failed, so
  // every product past the cap reads as deleted the first time anything compares against it.
  if (capture.scope.truncated) {
    blockers.push(
      `the scope was truncated at ${capture.scope.productCount} product(s) — the capture tried to be ` +
        "complete and was cut short, so everything past the cap compares as MISSING",
    );
  }

  // Every captured price is zero. Not a defect of the tool and not always wrong — an org can be
  // genuinely unpriced — but a pricing etalon over it compares zeros to zeros and is green forever,
  // which is the `green over an empty set` the regression spec refuses by name.
  const fingerprint = fingerprintOf(capture.catalog);
  if (fingerprint.pbeCount > 0 && fingerprint.unitPriceSum === 0) {
    blockers.push(
      `all ${fingerprint.pbeCount} captured price entries are 0.00 — a baseline frozen from this ` +
        "measures nothing about pricing, whatever changes later",
    );
  }
  return blockers;
}
/**
 * Freeze the whole captured catalog as the etalon under `label`.
 *
 * The order of the checks is deliberate: the label is checked BEFORE the blockers are judged, because
 * "you already have one of these" is the cheaper answer and the one a caller can act on without reading
 * a list. `--force` never overrides the label — replacing an approved artifact is a separate intent
 * from freezing over a flawed capture, and one flag must not carry both.
 */
export function freezeCatalog(input: FreezeCatalogInput): FreezeCatalogResult {
  const { paths, org, label } = input;
  const now = input.now ?? new Date();

  let capture: ReturnType<typeof readCapture>;
  try {
    capture = readCapture(paths, org, input.captureId);
  } catch (e) {
    return {
      ok: false,
      refusal: "no-capture",
      message: `no capture to freeze: ${(e as Error).message}`,
    };
  }

  const file = baselineFileOf(paths, org, "catalog", label);
  if (readBaselineHeader(paths, org, "catalog", label).state !== "absent" && !input.replace) {
    return {
      ok: false,
      refusal: "label-taken",
      message:
        `refusing to overwrite the existing baseline at ${file}. An etalon is an approved artifact — ` +
        "replacing it has to be the stated intent.",
    };
  }

  const blockers = catalogFreezeBlockers(capture);

  if (blockers.length && !input.force) {
    return {
      ok: false,
      refusal: "blockers",
      message:
        "refusing to freeze. Whatever is wrong here becomes the etalon, and every later run measures " +
        "against it. Fix the capture, or force it with a reason you can defend.",
      blockers,
    };
  }

  const frozenAt = now.toISOString();
  const baseline = promoteBaseline({
    label,
    org,
    release: capture.meta.release,
    fromCapture: capture.captureId,
    frozenAt,
    frozenBy: input.frozenBy,
    axes: capture.states,
    fieldMap: capture.fields.objects,
    context: pricingContextOf(capture.catalog),
    scope: capture.scope,
    fingerprint: fingerprintOf(capture.catalog),
    // What was overridden travels INTO the file, not just into this call's result. A console line is
    // gone by the time anyone opens the etalon, and the etalon is what every later run measures against.
    forced: input.force ? blockers : [],
    // The gaps as DATA too: a sentence in `forced` cannot stop a later comparison reading a row this
    // capture never saw as NEW. Forcing a partial capture through must not make it a complete one.
    ...(Object.keys(capture.gaps ?? {}).length ? { gaps: capture.gaps } : {}),
    rows: capture.catalog,
  });

  // Archived BEFORE the write, and a refusal here stops the write: losing the previous etalon is the
  // one outcome this whole convention exists to prevent, so it is not a warning to carry on past.
  const archive = archiveBaseline(paths, org, "catalog", label);
  if ("ok" in archive) return archive;
  writeBaseline(paths, org, "catalog", label, baseline);

  return {
    ok: true,
    file,
    label,
    fromCapture: baseline.fromCapture,
    frozenAt,
    axes: Object.keys(baseline.rows).length,
    rows: Object.values(baseline.rows).reduce((n, r) => n + r.length, 0),
    fingerprint: baseline.fingerprint,
    ...(archive.archived ? { archived: archive.archived } : {}),
    // Present even when empty, so a reader never has to tell "no blockers" from "the field is missing".
    forced: blockers,
  };
}

// ══════════════════════════════════════════════════════════
// ── Freezing a PRICED etalon — the same split, one door lower ──
// ══════════════════════════════════════════════════════════
//
// The catalog kind above freezes what the org SAYS; this one freezes what the engine COMPUTED, and a
// computed price only exists once something priced a real cart. So its source is a sweep's `report.json`
// rather than a capture, and its provenance is `fromRun` rather than `fromCapture`.
//
// ── Why this moved out of `scripts/freeze.ts` ──
//
// It was a local function there, which meant the browser's "Collect baseline" had no way to reach it and
// would have been built as a route that promotes by hand. Then two doors disagree about what counts as
// baseline material — and the disagreement is invisible, because a thinner etalon still compares GREEN
// against itself. Every refusal below is the CLI's, unchanged; what stayed behind is printing and exit
// codes.
//
// ── What is deliberately NOT here ──
//
// Running the sweep. Promotion reads files and writes one; the run that produced them is a separate act
// with its own write gate, its own ledger and its own cleanup. Folding the two together would make a
// freeze capable of touching an org, which is the property that lets this function be called from a
// button at all.

export interface FreezePricedInput {
  paths: EngagementPaths;
  org: string;
  /** No default, for the same reason the catalog kind has none. */
  label: string;
  frozenBy: string;
  /** The sweep to promote. A priced etalon without one is not a priced etalon. */
  fromRun: string;
  replace?: boolean;
  force?: boolean;
  now?: Date;
}

/**
 * Every freeze writes a CANDIDATE — a snapshot of what pricing returned. Approving one (a person confirming
 * these are the business's prices) is a separate act; a freeze has no way to state it, on purpose.
 */
const FREEZE_STATUS = "candidate" as const;

export interface FrozenPriced {
  ok: true;
  file: string;
  label: string;
  fromRun: string;
  frozenAt: string;
  /** Products that produced at least one priced line — the etalon's actual coverage. */
  products: number;
  /** Priced lines across all of them. */
  lines: number;
  currency: string;
  pricebook: string;
  epsilon: number;
  archived?: string;
  /** Blockers overridden by `force`. Empty on a clean freeze — never omitted. */
  forced: readonly string[];
  /** Always `candidate` from a freeze — said in the result so no door can present it as approved. */
  status: "candidate";
  /**
   * The build the SWEEP ran on, as it recorded it. Absent for a sweep written before builds were recorded —
   * every door says "unrecorded" then, and never the freezer's own build: that one priced nothing.
   */
  build?: string;
}

export type FreezePricedResult = FrozenPriced | RefusedFreeze;

/**
 * Promote a sweep's computed prices to the priced etalon under `label`.
 *
 * The order of the checks mirrors `freezeCatalog` on purpose: source, then label, then blockers. "There
 * is no such run" and "you already have one of these" are both cheaper answers than a blocker list, and
 * both are actionable without reading one.
 */
export function freezePricedFromRun(input: FreezePricedInput): FreezePricedResult {
  const { paths, org, label } = input;
  const now = input.now ?? new Date();

  const sweepDir = paths.reportDir(input.fromRun);
  const read = readSweepResult(paths, input.fromRun);
  if (read.state === "absent") {
    return {
      ok: false,
      refusal: "no-run",
      message:
        `no run found at ${sweepDir}. A priced etalon is promoted from a SWEEP's result, so the run ` +
        "has to have written one.",
    };
  }

  // A single flow run prices ONE product. Freezing that under a catalog-wide label would be a false
  // statement about scope, and every later sweep would report the rest of the catalog as newly missing.
  if (read.state === "not-a-sweep") {
    return {
      ok: false,
      refusal: "not-a-sweep",
      message:
        `${sweepDir} is a "${read.kind}" run, not a sweep. A single flow run prices one ` +
        "product; a priced etalon is the catalog's prices.",
    };
  }

  // ── A sweep whose result is not readable AS A RESULT is not a source, and --force does not change that ──
  //
  // Unpublished means its writer never finished: the `report.json` may be whole and still describe a sweep
  // whose report the process died writing. Corrupt and unsupported-version cannot be read at all. Freezing
  // any of them would make an etalon from something nobody can show was finished — the same reason an
  // empty etalon is not forceable below. `no-run`: the refusal a door already maps to "fix the source".
  if (read.state !== "ok" && read.state !== "legacy") {
    return {
      ok: false,
      refusal: "no-run",
      message: `run ${input.fromRun} cannot be frozen: ${describeUnreadable(read)}. Re-run the sweep.`,
    };
  }
  const sweep: SweepReportFile = read.value;

  // ── Provenance before anything else is decided: whose prices are these? ──
  //
  // The reports directory is engagement-wide, so a sweep of one org could be frozen as another org's etalon
  // and the baseline would record a false `org` — every later comparison of that org would then measure it
  // against prices it never computed. A mismatch is refused, always: using another org's prices on purpose
  // is a reference comparison, not a freeze. An older sweep that recorded no org needs --force.
  if (sweep.org && sweep.org !== org) {
    return {
      ok: false,
      refusal: "wrong-org",
      message: `run ${input.fromRun} measured org "${sweep.org}", not "${org}" — a priced etalon records the org that computed its prices.`,
    };
  }
  if (!sweep.org && !input.force) {
    return {
      ok: false,
      refusal: "wrong-org",
      message:
        `run ${input.fromRun} records no org (written before sweeps recorded one), so it cannot be shown to be "${org}". ` +
        "Re-run the sweep, or pass --force if you know it measured this org.",
    };
  }

  const file = baselineFileOf(paths, org, "priced", label);
  const existing = readBaselineHeader(paths, org, "priced", label);
  // ── An approved etalon is never replaced by a freeze — neither `replace` nor `force` reaches past this ──
  //
  // A freeze writes what pricing RETURNED; an approved etalon is what a person said is RIGHT. Replacing the second
  // with the first silently turns a confirmed truth into an unconfirmed snapshot, and nothing downstream can see
  // it happened. A file that records no status predates statuses: nobody can say it was not approved, so it is
  // protected the same way. An unreadable one is left to the replace rule below, which archives nothing it
  // cannot stamp.
  if (existing.state === "ok" && existing.value["status"] !== "candidate") {
    return {
      ok: false,
      refusal: "approved-etalon",
      message:
        `refusing to replace the priced baseline "${label}" at ${file}: it is ` +
        (existing.value["status"] === "approved" ? "APPROVED" : "of unrecorded status (frozen before statuses existed)") +
        ". A freeze writes a candidate and never replaces an approved etalon — freeze under a new label.",
    };
  }
  if (existing.state !== "absent" && !input.replace) {
    return {
      ok: false,
      refusal: "label-taken",
      message:
        `refusing to overwrite the existing priced baseline at ${file}. An etalon is an approved ` +
        "artifact — replacing it has to be the stated intent.",
    };
  }

  // ── Baseline material is a product whose prices we actually READ ──
  //
  // A crashed or refused product has NO prices, and admitting it would freeze `priced: false` —
  // indistinguishable from a product that genuinely cannot be priced. That is the
  // UNKNOWN-collapsed-into-ABSENT mistake this project already paid for once: "we were blocked from
  // asking" is not "the answer is no". So they are excluded, and NAMED, because an etalon that silently
  // drops coverage makes every later run report those products as newly missing.
  const usable: PricedProductInput[] = [];
  const unusable: string[] = [];
  // Priced AND failed: the lines are real, but the run itself judged them wrong. Frozen silently, a price
  // the run's own check rejected (expected 10, got 999) becomes the etalon every later sweep must match.
  const failedPriced: string[] = [];
  // Priced, but the unit recorded no CONDITIONS (swept before runs recorded them): frozen as is, every later
  // comparison against it is UNKNOWN — an etalon nobody can ever compare to, which is a decision to state.
  const noContext: string[] = [];
  // Cleanup that did not finish: records may remain in the org. An earlier collector refused to save on exactly this,
  // and the reason holds here — a collection that left debris is not a finished collection, whatever it priced.
  const leftBehind: string[] = [];
  for (const out of sweep.outcomes ?? []) {
    if (out.cleanup?.status === "incomplete") {
      leftBehind.push(`${out.code}${out.cleanup.openLines ? ` (${out.cleanup.openLines} ledger line(s) open)` : ""}`);
    }
    const lines = out.prices?.lines ?? [];
    // A GROUPED unit — several products priced on ONE quote — carries a composite label, not a code, and
    // its lines are the prices of a COMBINATION (the header of `bulk.ts` says why that is not a product's
    // price). A per-product etalon has no row for it, so it is excluded and NAMED, like a crashed product:
    // keyed as "A + B" it would freeze a row no later sweep can ever match, under a name nothing sells.
    if (out.code.includes(GROUP_LABEL_SEPARATOR)) {
      unusable.push(`${out.code} (multi-product quote — a priced etalon is per product)`);
      continue;
    }
    if (lines.length) {
      const failed = (out.failures?.length ?? 0) > 0 || out.verdict !== "PASSED";
      if (failed) {
        const first = out.failures?.[0];
        failedPriced.push(
          `${out.code} (${out.verdict}${first ? `: ${first.what}${first.actual !== undefined ? ` — got ${first.actual}` : ""}${first.expected !== undefined ? `, expected ${first.expected}` : ""}` : ""})`,
        );
      }
      usable.push({
        code: out.code,
        ...(out.expectedUnitPrice !== undefined ? { expectedUnitPrice: out.expectedUnitPrice } : {}),
        lines: lines as NonNullable<PricedProductInput["lines"]>,
        ...(out.prices?.subtotal !== undefined ? { subtotal: out.prices.subtotal } : {}),
        ...(out.prices?.grandTotal !== undefined ? { grandTotal: out.prices.grandTotal } : {}),
        ...(out.prices?.contexts?.[out.code] ? { context: out.prices.contexts[out.code] } : {}),
        ...(out.runId ? { run: out.runId } : {}),
      });
      if (!out.prices?.contexts?.[out.code]) noContext.push(out.code);
    } else {
      unusable.push(`${out.code} (${out.verdict})`);
    }
  }

  const blockers: string[] = [];
  // Legacy: written before results were published, so nothing shows the sweep's writer FINISHED. Its
  // `report.json` parsed, so the record itself is whole — which is why --force may accept it — but a freeze
  // is the approved act, and accepting a result nothing proves complete is a decision a person states. The
  // rule for every legacy reader is in `run-result-store.ts`.
  if (read.state === "legacy") {
    blockers.push(
      `run ${input.fromRun} was written before results were published (no published.json), so nothing shows ` +
        "its sweep finished writing — re-run it, or --force if you know it did",
    );
  }
  if (sweep.accountingHolds === false) {
    blockers.push(
      "the sweep's own accounting does not add up — its buckets do not sum to what it attempted, " +
        "so the coverage this baseline would claim is not the coverage it has",
    );
  }
  if (sweep.stoppedEarly) {
    blockers.push(
      `the sweep stopped early (${sweep.stoppedEarly}) — every product it never reached would read ` +
        "as MISSING against this baseline forever",
    );
  }
  if (failedPriced.length) {
    blockers.push(
      `${failedPriced.length} product(s) were priced but FAILED the run's own checks — freezing makes those ` +
        `prices the etalon: ${failedPriced.slice(0, 12).join(", ")}${failedPriced.length > 12 ? ", …" : ""}`,
    );
  }
  if (leftBehind.length) {
    blockers.push(
      `${leftBehind.length} product(s) whose cleanup did not finish — records may remain in the org; finish them ` +
        `with \`npm run cleanup\` and re-run the sweep: ${leftBehind.slice(0, 12).join(", ")}${leftBehind.length > 12 ? ", …" : ""}`,
    );
  }
  if (noContext.length) {
    blockers.push(
      `${noContext.length} product(s) carry no pricing context (swept before runs recorded one), so every later ` +
        `comparison against them would be UNKNOWN — re-run the sweep: ${noContext.slice(0, 12).join(", ")}` +
        `${noContext.length > 12 ? ", …" : ""}`,
    );
  }
  if (unusable.length) {
    blockers.push(
      `${unusable.length} row(s) would be excluded from the etalon, each with its reason: ` +
        `${unusable.slice(0, 12).join(", ")}${unusable.length > 12 ? ", …" : ""}`,
    );
  }
  // Provenance is mandatory for a priced etalon, and the promotion throws without it — so it is refused HERE,
  // as a refusal a person can read, rather than escaping as an exception from deep inside the promotion.
  if (!sweep.release) {
    return {
      ok: false,
      refusal: "blockers",
      message: `run ${input.fromRun} records no API release, and a priced etalon must say which version computed its prices. Re-run the sweep.`,
      blockers: ["the sweep records no API release"],
    };
  }

  // Not a blocker --force can override: an etalon of ZERO products is not a judgement call, it is an empty
  // file every later sweep would be measured against (every product NEW, nothing ever compared). Measured:
  // a UI Bulk sweep whose outcomes carried no prices, forced, wrote exactly that.
  if (!usable.length) {
    return {
      ok: false,
      refusal: "blockers",
      message: "refusing to freeze: no product produced a priced line, so there is nothing to freeze — and --force cannot make an empty etalon useful.",
      blockers: ["no product produced a priced line — there is nothing to freeze", ...blockers],
    };
  }

  if (blockers.length && !input.force) {
    return {
      ok: false,
      refusal: "blockers",
      message:
        "refusing to freeze. These prices become the etalon, and every later sweep measures against " +
        "them. Re-run the sweep, or force it with a reason you can defend.",
      blockers,
    };
  }

  const frozenAt = now.toISOString();
  const baseline = promotePricedBaseline({
    label,
    org,
    // The version that SERVED the sweep, recorded by the sweep itself. Not read from a connection here:
    // promotion is a file-only act, and asking the org now would date the freeze rather than the prices.
    release: sweep.release ?? "unknown",
    fromRun: sweep.runId ?? input.fromRun,
    frozenAt,
    frozenBy: input.frozenBy,
    currency: sweep.currency ?? "",
    pricebook: sweep.pricebook ?? "",
    because: sweep.because ?? "",
    // Carried from the sweep, never inferred: an etalon whose sweep recorded no persona stays unknown.
    ...(sweep.persona?.id ? { persona: sweep.persona.id } : {}),
    forced: input.force ? blockers : [],
    status: FREEZE_STATUS,
    ...(sweep.buildSha ? { build: sweep.buildSha } : {}),
    products: usable,
  });

  const archive = archiveBaseline(paths, org, "priced", label);
  if ("ok" in archive) return archive;
  writeBaseline(paths, org, "priced", label, baseline);

  return {
    ok: true,
    file,
    label,
    fromRun: baseline.fromRun,
    frozenAt,
    products: baseline.products.length,
    lines: baseline.products.reduce((n, p) => n + p.lines.length, 0),
    currency: baseline.currency,
    pricebook: baseline.pricebook,
    epsilon: baseline.epsilon,
    ...(archive.archived ? { archived: archive.archived } : {}),
    forced: blockers,
    status: FREEZE_STATUS,
    ...(baseline.build ? { build: baseline.build } : {}),
  };
}
