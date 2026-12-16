// ══════════════════════════════════════════════════════════
// ── The run-result store — `reports/{runId}/`, written ONE way, read ONE way ──
// ══════════════════════════════════════════════════════════
//
// A run's result is several files: `report.json` (the machine-readable record), `report.html` (the frozen
// report), the renderer's inputs (`step-results.json`, `checks.json`, `cart-prices.json`) and the evidence a
// UI run leaves while it runs (screenshots, the video, `server-calls.json`). Before this store, five places
// knew that format and each read it its own way: the flow writer, the sweep writer and reader, freeze, the
// priced comparison and the dashboard — with `null` meaning both "no such run" and "the file is torn".
//
// ── Publication: the result exists when `published.json` does ──
//
//   1. `beginRunResult(dir)` withdraws any earlier manifest, so a rewrite is never vouched for by an old one;
//   2. every file is written atomically (`writeFileAtomic`) — a reader sees a whole file or none;
//   3. `publish()` lists what is on disk and writes `published.json` LAST.
//
// A reader therefore sees one of: a published result, an unfinished one, or nothing. History, a freeze and a
// sweep reading its children could each arrive between two writes before; now that moment has a NAME.
//
// ── The states a reader gets, and who decides what they mean ──
//
//   ok                   published, every listed file on disk, `report.json` parsed and of a known version
//   legacy               `report.json` with NO `formatVersion` and no manifest — written before this store
//                        existed. See *Legacy* below.
//   incomplete           written by this store and never published (the writer died, or is still writing),
//                        or published and missing a file it lists
//   absent               no `report.json` and no manifest — nothing ran here, or nothing finished writing one
//   corrupt              `report.json` or the manifest is unreadable or not the shape it must be
//   unsupported-version  a `formatVersion` this build does not know — written by a NEWER build
//
// The store never decides what a state MEANS. A freeze refuses an unfinished sweep; History lists a corrupt
// run as corrupt; a sweep reading a child treats an unfinished one as unconfirmable. Each of those is a
// decision at the consumer, stated there, because each consumer is answering a different question.
//
// ── Legacy — the rule for every report written before 2026-10-14 ──
//
// Every report on disk today has `report.json` and no manifest. Making them unreadable would erase History
// and every sweep a priced etalon was frozen from, so they are READ, and flagged `legacy` — never silently
// promoted to `ok`. What a legacy file can be trusted for: its `report.json` is whole if it parses (a torn
// JSON write does not parse), so its own fields are the run's record. What it cannot show: that the REST of
// the result (the HTML, the evidence) finished writing. So:
//
//   History          lists it as the run it is (`publication: "legacy"`), with `hasHtml` from the directory
//   priced compare   compares it, and SAYS so in the comparison's notes — a read is not an approval
//   freeze           refuses it unless `--force`, and the etalon then records why in `forced` — freezing is
//                    the approved act, and an approval over a result nothing proves finished is a statement
//                    a person has to make, not one the tool makes for them
//   a sweep's child  accepted — its `report.json` is the child's own record either way
//
// A legacy file cannot be confused with an unfinished new one: this store stamps `formatVersion` into every
// `report.json` it writes, so a file WITH a version and WITHOUT a manifest is an unfinished publication.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type ArtifactRead,
  type EngagementPaths,
  type PublishedManifest,
  RUN_RESULT_FORMAT_VERSION,
  type RunPersona,
  type RunResultKind,
  type PriceContext,
  type PricedLine,
} from "@rlm/contracts";
import {
  listResultFiles,
  nextTestRunNumber,
  publishManifest,
  readJsonArtifact,
  readManifest,
  withdrawManifest,
  writeFileAtomic,
  writeJsonAtomic,
} from "@rlm/infra";

/** A run's `report.json`, as written — a bag of fields, because four kinds share the file. */
export type ReportJson = Record<string, unknown>;

/** The data files of a result, by name. A closed list: a new file is a change to this store, not a string at a call site. */
export type RunDataFile = "report.json" | "step-results.json" | "checks.json" | "cart-prices.json";

/**
 * Sidecars that live in a result's directory and are NOT part of it — the dashboard writes them AFTER the
 * run (DATA-LAYOUT §3 *Annotations*, *Recycle Bin*), so a manifest naming them would be claiming the run
 * wrote something it did not, and a later edit would make the published result read as changed.
 */
const SIDECARS = ["meta.json", "trash-meta.json"] as const;

const REPORT_JSON: RunDataFile = "report.json";
const REPORT_HTML = "report.html";

const supportedVersion = (v: unknown): boolean => v === RUN_RESULT_FORMAT_VERSION;

export type RunResultRead<T = ReportJson> =
  | { state: "ok"; value: T; manifest: PublishedManifest; files: readonly string[] }
  | { state: "legacy"; value: T; files: readonly string[] }
  | { state: "incomplete"; reason: string; value?: T }
  | { state: "absent" }
  | { state: "corrupt"; error: string }
  | { state: "unsupported-version"; version: unknown };

/** The record of a result that can be READ — published or legacy — or undefined. The consumer still sees which. */
export function readableReport<T>(r: RunResultRead<T>): T | undefined {
  return r.state === "ok" || r.state === "legacy" ? r.value : undefined;
}

/**
 * The record as PARSED, whatever its publication — an unfinished result's `report.json` included.
 *
 * For bookkeeping that must not lose track of a run (which children a sweep owns, so a delete moves them
 * too), never for a verdict or a measurement: those read `readableReport`, which an unfinished result fails.
 */
export function parsedRecord<T>(r: RunResultRead<T>): T | undefined {
  return readableReport(r) ?? (r.state === "incomplete" ? r.value : undefined);
}

/** One line for a person: what is wrong with a result that is not readable. Empty for ok and legacy. */
export function describeUnreadable(r: RunResultRead<unknown>): string {
  switch (r.state) {
    case "incomplete":
      return `the result was never published (${r.reason})`;
    case "absent":
      return "no report.json was written";
    case "corrupt":
      return `the result is corrupt — ${r.error}`;
    case "unsupported-version":
      return `the result is in format version ${JSON.stringify(r.version)}, which this build does not read (it reads ${RUN_RESULT_FORMAT_VERSION}) — written by a newer build`;
    default:
      return "";
  }
}

// ── Writing ──

export interface RunResultWriter {
  readonly dir: string;
  /**
   * Write the run's RECORD (`report.json`) atomically, with `formatVersion` stamped first — the store owns
   * both the format and the name, so no caller spells either.
   */
  record(value: Record<string, unknown>): string;
  /** Write one of the renderer's data files atomically. */
  json(name: Exclude<RunDataFile, "report.json">, value: unknown): string;
  /** Write the rendered report atomically. */
  html(text: string): string;
  /**
   * Declare the result finished: list every file now in the directory and write `published.json` LAST.
   * Refuses without a `report.json` — a result that has no record is not a result.
   */
  publish(meta: { kind: RunResultKind; runId: string; now?: Date }): PublishedManifest;
}

/**
 * Start writing a result into `dir`. Any earlier manifest is withdrawn FIRST, so a reader during a rewrite
 * sees an unfinished result rather than a manifest vouching for files that are being replaced under it.
 *
 * Evidence already in `dir` (a UI run's screenshots and video, written while it ran) is kept and becomes
 * part of the result at `publish()`.
 */
export function beginRunResult(dir: string): RunResultWriter {
  withdrawManifest(dir);
  return {
    dir,
    record(value) {
      const file = join(dir, REPORT_JSON);
      writeJsonAtomic(file, { formatVersion: RUN_RESULT_FORMAT_VERSION, ...value });
      return file;
    },
    json(name, value) {
      const file = join(dir, name);
      writeJsonAtomic(file, value);
      return file;
    },
    html(text) {
      const file = join(dir, REPORT_HTML);
      writeFileAtomic(file, text);
      return file;
    },
    publish({ kind, runId, now }) {
      const files = listResultFiles(dir, { exclude: SIDECARS });
      if (!files.includes(REPORT_JSON)) {
        throw new Error(`refusing to publish ${dir}: no report.json — a result without its record is not a result`);
      }
      return publishManifest(dir, {
        formatVersion: RUN_RESULT_FORMAT_VERSION,
        kind,
        runId,
        publishedAt: (now ?? new Date()).toISOString(),
        files,
      });
    },
  };
}

// ── Reading ──

/**
 * The result in `dir`, with its state. Takes a DIRECTORY rather than a run id because the Recycle Bin holds
 * results outside `reports/{runId}` — one reader for both, so the bin cannot come to read a run differently
 * from History.
 */
export function readRunResultAt(dir: string): RunResultRead {
  const manifest = readManifest(dir, supportedVersion);
  if (manifest.state === "corrupt") return { state: "corrupt", error: manifest.error };
  if (manifest.state === "unsupported-version") return manifest;

  const report = readJsonArtifact<ReportJson>(join(dir, REPORT_JSON), {
    // A missing `formatVersion` is not a refusal — it is how a legacy file is recognised, below.
    version: (v) => (v["formatVersion"] === undefined || supportedVersion(v["formatVersion"]) ? true : { found: v["formatVersion"] }),
  });
  if (report.state === "corrupt" || report.state === "unsupported-version") return report;

  if (manifest.state === "incomplete") {
    return { state: "incomplete", reason: manifest.reason, ...(report.state === "ok" ? { value: report.value } : {}) };
  }
  if (manifest.state === "ok") {
    if (report.state === "absent" || !manifest.value.files.includes(REPORT_JSON)) {
      return { state: "corrupt", error: "published.json names no report.json — a published result must carry its record" };
    }
    return { state: "ok", value: report.value, manifest: manifest.value, files: manifest.value.files };
  }

  // No manifest.
  if (report.state === "absent") return { state: "absent" };
  if (report.value["formatVersion"] !== undefined) {
    return {
      state: "incomplete",
      reason: "report.json was written but published.json never was — the writer did not finish (it crashed, or is still writing)",
      value: report.value,
    };
  }
  return { state: "legacy", value: report.value, files: listResultFiles(dir, { exclude: SIDECARS }) };
}

/** The result of `runId` under the engagement's `reports/`. */
export function readRunResult(paths: EngagementPaths, runId: string): RunResultRead {
  return readRunResultAt(paths.reportDir(runId));
}

/** Does the result carry its rendered report? Read from the manifest (or, for legacy, the directory) — never a separate stat. */
export function resultHasHtml(r: RunResultRead<unknown>): boolean {
  return (r.state === "ok" || r.state === "legacy") && r.files.includes(REPORT_HTML);
}

/**
 * One of a result's data files, typed. For a renderer input or the cart prices, whose meaning is the
 * caller's: an `absent` `cart-prices.json` is "pricing was never asked", which is coverage, not a zero.
 */
export function readRunFile<T>(dir: string, name: Exclude<RunDataFile, "report.json">): ArtifactRead<T> {
  return readJsonArtifact<T>(join(dir, name), { allowArray: true });
}

// ── The sweep — one reading of its `report.json` for freeze and the priced comparison ──

/**
 * A sweep's `report.json`, as freeze and the priced comparison read it. ONE declaration: the two used to
 * carry their own interface each, which is how a field one of them needs drifts out of the other.
 */
export interface SweepReportFile {
  kind?: string;
  /** The org that measured — written by sweeps from 2026-10-14; older reports carry none. */
  org?: string;
  runId?: string;
  because?: string;
  currency?: string;
  pricebook?: string;
  release?: string;
  fullWidth?: boolean;
  persona?: Partial<RunPersona> & { id?: string };
  accountingHolds?: boolean;
  stoppedEarly?: string;
  /** The tool build the sweep ran on — written from 2026-10-15; older sweeps carry none. */
  buildSha?: string;
  /** When the sweep started, ISO — what a comparison of it names as "run on". */
  startedAt?: string;
  outcomes?: Array<{
    code: string;
    verdict: string;
    runId?: string;
    /** How the product's own cleanup ended — `incomplete` means records may remain in the org. */
    cleanup?: { status: "cleaned" | "retained" | "incomplete"; openLines?: number; error?: string };
    expectedUnitPrice?: number;
    prices?: { lines?: PricedLine[]; subtotal?: number; grandTotal?: number; contexts?: Record<string, PriceContext> };
    failures?: Array<{ what: string; expected?: string; actual?: string }>;
  }>;
}

/**
 * A sweep's result — or, when the run is readable but is not a sweep, `not-a-sweep` with the kind it IS.
 * Both freeze and the priced comparison refuse a non-sweep with their own words; the test lives here once.
 */
export function readSweepResult(
  paths: EngagementPaths,
  runId: string,
): RunResultRead<SweepReportFile> | { state: "not-a-sweep"; kind: string } {
  const r = readRunResult(paths, runId);
  const value = readableReport(r);
  if (value && value["kind"] !== "bulk-sweep") {
    return { state: "not-a-sweep", kind: typeof value["kind"] === "string" ? value["kind"] : "flow" };
  }
  return r as RunResultRead<SweepReportFile>;
}

/**
 * The highest Test Run# any run under `reports/` — or in its Recycle Bin — records; 0 when none does. Read
 * through this store, for the counter's recovery (`nextTestRunNumber`'s `recover`): a counter file that broke
 * must resume AFTER every number already handed out, and the bin's runs were handed numbers too.
 */
export function highestTestRunNumber(paths: EngagementPaths): number {
  let max = 0;
  for (const dir of [join(paths.root, "reports"), paths.trashRoot()]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const r = parsedRecord(readRunResultAt(join(dir, name)));
      const m = typeof r?.["testRunNumber"] === "string" ? /^TR(\d+)$/.exec(r["testRunNumber"]) : null;
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return max;
}

/**
 * The engagement's next Test Run#, with recovery from the reports when the counter file is broken. `diagnose` is
 * how a run with no number SAYS so — every production caller passes its run log, so "no Test Run#" is never silent.
 */
export function mintTestRunNumber(paths: EngagementPaths, diagnose?: (message: string) => void): string | null {
  return nextTestRunNumber(paths, { recover: () => highestTestRunNumber(paths), ...(diagnose ? { diagnose } : {}) });
}
