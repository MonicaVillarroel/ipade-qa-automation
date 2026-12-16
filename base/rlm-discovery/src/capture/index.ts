// ══════════════════════════════════════════════════════════
// ── The capture writer — immutable, self-describing, atomic ──
// ══════════════════════════════════════════════════════════
//
// A capture is the tool's ENTIRE knowledge of an org (DATA-LAYOUT §0). Everything downstream
// reads these files; nothing else asks the org. That makes two properties non-negotiable:
//
//   IMMUTABLE   a capture is never edited. Re-running discovery makes a new one, so a baseline's
//               `fromCapture` keeps pointing at what was actually frozen.
//   ATOMIC      `current` advances only after every file is on disk. A crash mid-write leaves a
//               half-capture behind — harmless, because nothing points at it — instead of
//               repointing `current` at a directory that is missing its catalog.
//
// The failure this ordering prevents is specific: advance `current` first and a crash leaves the
// tool reading a capture whose `catalog.json` does not exist. Every axis then reads as absent,
// and the next comparison reports the whole catalog as deleted.

import { readdirSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeJsonAtomic } from "@rlm/infra";
import type {
  CaptureFileName,
  CaptureMeta,
  CatalogRows,
  EngagementPaths,
  FieldsFile,
  Fingerprint,
  IdentityFile,
  Log,
  PricingContext,
  ProbeFile,
  ScopeResult,
} from "@rlm/contracts";
import { axisById } from "@rlm/platform";
import type { AutomationFile } from "../automation";
import { CAPTURE_SCHEMA_VERSION } from "./version";

export * from "./version";

export interface CaptureInput {
  paths: EngagementPaths;
  org: string;
  captureId: string;
  /** Stamped by the caller — pure logic never reads the clock. */
  capturedAt: string;
  release: string;
  toolVersion: string;
  gitSha?: string;
  durationMs?: number;

  probe: ProbeFile;
  fields: FieldsFile;
  scope: ScopeResult;
  catalog: CatalogRows;
  identity: IdentityFile;
  context: PricingContext;
  /** Axes that could not be read → why. A named absence, never an empty array. */
  gaps?: Record<string, string>;
  /** The automation part, when it was read. Written as `automation.json`, kept out of every comparison. */
  automation?: AutomationFile;
  /** Why the automation part is absent, when the caller skipped it. */
  automationSkipped?: string;
}

/**
 * meta.json `parts`: what this capture holds beside the axes, and whether a comparison reads it. Stated so a
 * reader of a baseline report never assumes a part was compared because it was captured.
 */
/**
 * meta.json `scopeFallback`: present when the scope chain's first strategy yielded nothing and a later one
 * was used. The chain's fall-through was recorded in `scope.json` and printed once among other lines — easy to
 * miss, and a capture scoped by a 2,000-product `sample` then read like one scoped by the catalog. A top-level
 * entry in the capture's summary is where a reader (and the dashboard) looks first.
 */
export interface ScopeFallback {
  /** The strategy that produced the scope. */
  used: string;
  /** Each strategy tried before it, and why it yielded nothing. */
  fellThrough: Record<string, string>;
  /** True when what was used is the `sample` — a deliberate subset, not the catalog. */
  sample: boolean;
}

/** The fallback a scope result records, or `undefined` when the chain's first strategy produced it. */
export function scopeFallbackOf(scope: ScopeResult): ScopeFallback | undefined {
  const fellThrough = scope.fellThrough ?? {};
  if (!Object.keys(fellThrough).length) return undefined;
  return { used: scope.strategy, fellThrough, sample: scope.strategy === "sample" };
}

/** The line a command ends with when the scope fell back — in capitals, because it changes what the capture means. */
export function scopeFallbackLine(fallback: ScopeFallback): string {
  const skipped = Object.keys(fallback.fellThrough).map((k) => `"${k.toUpperCase()}"`).join(", ");
  return fallback.sample
    ? `SCOPE FELL BACK TO THE SAMPLE: ${skipped} YIELDED NOTHING — THIS CAPTURE COVERS A SAMPLE OF PRODUCTS, NOT THE CATALOG`
    : `SCOPE FELL BACK: ${skipped} YIELDED NOTHING — "${fallback.used.toUpperCase()}" WAS USED INSTEAD`;
}

export interface CaptureParts {
  automation: "captured — not compared" | `skipped — ${string}`;
}

/** What the writer produced — the paths a caller reports and the checks it ran. */
export interface CaptureWritten {
  dir: string;
  files: CaptureFileName[];
  /** Problems found while validating the capture against ITSELF, before `current` moved. */
  integrity: string[];
  /**
   * Whether `current` now points at this capture.
   *
   * Reported rather than inferred, because the two reasons it may not have moved are different and a
   * caller cannot tell them apart from the outside: integrity problems BLOCK the advance, and
   * `advance: false` declines it. The CLI printed `current → <id>` whenever integrity was clean, so
   * `discover --no-advance` told the operator that `current` pointed at the new capture while it still
   * pointed at the previous one — and `current` is how every later compare finds a capture.
   */
  advanced: boolean;
}

/** index.json — derived lookups. Disposable by contract: deleting it costs only a rebuild. */
interface DerivedIndex {
  schemaVersion: number;
  axisRowCounts: Record<string, number>;
  /** product code → the axes carrying a row for it. The lookup every later phase asks for. */
  productAxes: Record<string, string[]>;
}

/**
 * Each capture file is written WHOLE (`rlm-infra`'s atomic write). The capture-level guarantee is unchanged
 * and still the stronger one — `current` advances only after every file is on disk — but a capture is also
 * read directly by id (`--capture <id>`), and a reader of a capture still being written must find a file or
 * no file, never a prefix that parses as nothing.
 */
function writeJson(file: string, value: unknown): void {
  writeJsonAtomic(file, value);
}

/**
 * Cheap change-detector over the PBE axis — an accelerator and a report line, not a gate.
 *
 * The sum accumulates in integer CENTS. Floating-point addition is not associative and SOQL
 * does not guarantee row order, so summing prices as floats makes the same catalog fingerprint
 * differently between runs — a change detector that reports changes that did not happen is
 * worse than no change detector. (The first frozen baseline recorded `399322.95000000024`,
 * which is that bug showing its tail.)
 */
export function fingerprintOf(catalog: CatalogRows): Fingerprint {
  const pbes = catalog["pbes"] ?? [];
  let cents: number | null = null;
  let maxLastModified: string | null = null;

  for (const row of pbes) {
    const price = Number(row["UnitPrice"]);
    if (!Number.isNaN(price)) cents = (cents ?? 0) + Math.round(price * 100);
    const modified = row["LastModifiedDate"];
    if (typeof modified === "string" && (maxLastModified === null || modified > maxLastModified)) {
      maxLastModified = modified;
    }
  }
  return {
    pbeCount: pbes.length,
    maxLastModified,
    unitPriceSum: cents === null ? null : cents / 100,
  };
}

/**
 * The pricing context a capture was taken in — READ from the captured rows, never configured.
 * Which pricebooks, selling models and currencies a comparison covers is an org fact, and a
 * value typed into a config would be a fact about one org (hard rule #2).
 *
 * Named after the natural keys, not the Ids the field names suggest: the whole point of the key
 * decision is that a context of 18-character Ids means nothing to the person reading the report.
 */
export function pricingContextOf(catalog: CatalogRows): PricingContext {
  const distinct = (axis: string, field: string): string[] => {
    const out = new Set<string>();
    for (const row of catalog[axis] ?? []) {
      const value = row[field];
      if (typeof value === "string" && value) out.add(value);
    }
    return [...out].sort();
  };
  return {
    pricebookIds: distinct("pbes", "Pricebook2.Name"),
    sellingModelIds: distinct("pbes", "ProductSellingModel.Name"),
    currencies: distinct("pbes", "CurrencyIsoCode"),
  };
}

function buildIndex(catalog: CatalogRows): DerivedIndex {
  const axisRowCounts: Record<string, number> = {};
  const productAxes: Record<string, string[]> = {};

  for (const [axis, rows] of Object.entries(catalog)) {
    axisRowCounts[axis] = rows.length;
    for (const row of rows) {
      // Any confirmed product-code path identifies the product this row belongs to; the row is
      // flat, so the path IS the field name.
      for (const [field, value] of Object.entries(row)) {
        if (typeof value !== "string" || !value) continue;
        if (field !== "ProductCode" && !field.endsWith(".ProductCode")) continue;
        const list = (productAxes[value] ??= []);
        if (!list.includes(axis)) list.push(axis);
      }
    }
  }
  for (const list of Object.values(productAxes)) list.sort();
  return { schemaVersion: CAPTURE_SCHEMA_VERSION, axisRowCounts, productAxes };
}

/**
 * Validate the capture against ITSELF before anything points at it (HARVEST #51). Every check
 * here is a contradiction that would otherwise be discovered at compare time, when it looks
 * like a change in the org rather than a flaw in the collection.
 */
export function checkIntegrity(input: CaptureInput): string[] {
  const problems: string[] = [];
  const gaps = input.gaps ?? {};

  for (const [axis, p] of Object.entries(input.probe.axes)) {
    const hasRows = axis in input.catalog;
    const isGap = axis in gaps;

    if (p.state === "LIVE" && !hasRows && !isGap) {
      problems.push(`axis "${axis}" probed LIVE but no rows and no recorded gap`);
    }
    if (p.state === "EMPTY" && !hasRows && !isGap) {
      problems.push(`axis "${axis}" probed EMPTY but has no entry — absent and [] differ`);
    }
    // An ABSENT/UNKNOWN axis carrying rows means the probe and the read disagree about the org.
    if ((p.state === "ABSENT" || p.state === "UNKNOWN") && hasRows) {
      problems.push(`axis "${axis}" probed ${p.state} yet rows were captured for it`);
    }
    if (p.state === "LIVE" && hasRows && !isGap) {
      const read = input.catalog[axis]!.length;
      // ── Which count checks this read ──
      //
      // An axis read through the product filter is checked against the count taken with THAT filter
      // (`scope.axisCounts`) — in both directions, because the filter is the same on both sides. Before
      // it was recorded, every axis of a scoped capture skipped "read fewer" altogether, so a filtered
      // read that lost rows was invisible. An axis read whole is checked against the probe's count of
      // the whole object, whatever the scope — the scope never narrowed it.
      const scopedCount = input.scope.axisCounts?.[axis];
      const legacyScoped = input.scope.axisCounts === undefined && input.scope.coversAllProducts === false;
      if (scopedCount !== undefined) {
        if (read !== scopedCount) {
          problems.push(
            `axis "${axis}": read ${read} rows through the product filter, the same filter counted ${scopedCount}`,
          );
        }
      } else if (p.rowCount !== null) {
        // An object whose COUNT() is measured to under-count (`probeUndercounts`) is not contradicted by
        // reading more; reading fewer is still lost rows.
        if (read > p.rowCount && !axisById.get(axis)?.probeUndercounts) {
          problems.push(`axis "${axis}": read ${read} rows, probe counted ${p.rowCount}`);
        } else if (read < p.rowCount && !legacyScoped) {
          problems.push(
            `axis "${axis}": read ${read} of ${p.rowCount} rows${input.scope.coversAllProducts ? " with an unscoped capture" : " of an axis read whole"}`,
          );
        }
      }
    }
  }

  // A row referencing a key path that was never captured is the #51 check: it surfaces at write
  // time here instead of as a mystery empty key component later.
  for (const [axis, h] of Object.entries(input.identity.health)) {
    if (h.rows > 0 && h.fallbacks === h.rows) {
      problems.push(`axis "${axis}": EVERY row fell back to Id — the natural key resolved nothing`);
    }
  }

  if (input.scope.productCount === 0) {
    problems.push("scope covers zero products — this capture would compare clean against anything");
  }
  return problems;
}

/**
 * Point `current` at a capture. Written to a temp name and renamed, so the swap is atomic: a
 * reader either sees the old capture or the new one, never a missing link.
 *
 * ── Two mechanisms, because Windows refuses the first one ──
 *
 * A plain symlink needs a privilege on Windows: without Developer Mode or an elevated process,
 * `symlinkSync` answers EPERM. That failed `writeCapture` outright, so `npm run discover` — the
 * primary read-only command, and the first thing anyone runs — could not complete at all.
 *
 * A **junction** needs no privilege. It works only for directories and only with an ABSOLUTE target,
 * which is why the relative symlink stays the first attempt rather than being replaced: a relative
 * target keeps the artifacts tree movable between machines and checkouts, and that property is worth
 * keeping wherever it is available.
 *
 * Either way the reader resolves the same id: `resolveCaptureId` takes `basename(readlinkSync(link))`,
 * so an absolute junction target still ends in the capture id — and it already falls back to a plain
 * directory for a tree that was copied rather than linked.
 */
export type SymlinkFn = (
  target: string,
  path: string,
  type?: "dir" | "file" | "junction" | null,
) => void;

/**
 * `symlink` is a SEAM, and it exists because the fallback below could not otherwise be reached by a
 * test. Measured: the branch runs only where the platform genuinely refuses a symlink, and that is
 * nowhere a test runs — not on macOS or Linux, and not on `windows-latest` either, whose default user
 * is an administrator and so succeeds at the FIRST attempt. So the branch reported green for as long
 * as it existed while never once executing, which is the same shape as a leak-gate pattern that
 * matches nothing: confidence without a check behind it.
 *
 * Exported for that test alone. `writeCapture` calls it with the default, so no runtime behaviour
 * changes — a default-parameter seam is observable only to a caller that passes something.
 */
export function advanceCurrent(
  paths: EngagementPaths,
  org: string,
  captureId: string,
  symlink: SymlinkFn = symlinkSync,
  rename: (from: string, to: string) => void = renameSync,
): void {
  const link = paths.currentLink(org);
  const staging = `${link}.swap`;
  rmSync(staging, { force: true, recursive: true });
  try {
    // Relative target keeps the artifacts tree movable between machines and checkouts.
    symlink(captureId, staging);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // Only the privilege refusals fall back. Anything else — a missing parent, a name collision — is
    // a real failure, and swallowing it would leave `current` silently unadvanced.
    if (code !== "EPERM" && code !== "EACCES") throw e;
    symlink(resolve(paths.captureDir(org, captureId)), staging, "junction");
  }

  // ── The swap, and why it has two rungs for the same reason the link does ──
  //
  // `rename` onto an existing name is ATOMIC on POSIX: a reader sees the old capture or the new one, never
  // a missing `current`. That property is worth keeping wherever the platform provides it, so it stays the
  // first attempt.
  //
  // Windows refuses it. Measured in CI: `EPERM: operation not permitted, rename '…current.swap' ->
  // '…current'` — renaming over an existing junction is not allowed there, and the failure landed on
  // `writeCapture`, which is the `npm run discover` path and the first command anyone runs.
  //
  // So the fallback removes the old link and renames into the gap. That gives up atomicity, and the cost
  // is stated rather than hidden: for the few milliseconds between the two calls `current` does not exist,
  // and a concurrent reader would see it absent rather than stale. Acceptable because a capture write is
  // already serialised per org by the run lock, and because the alternative on Windows is not "atomic" but
  // "impossible".
  try {
    rename(staging, link);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // Only the refusals that mean "the target is in the way". ENOENT on the SOURCE is a real failure and
    // must not be papered over by deleting the destination.
    if (code !== "EPERM" && code !== "EACCES" && code !== "EEXIST" && code !== "ENOTEMPTY") throw e;
    // The same call the staging name is cleared with above, and it has to handle all three shapes
    // `current` can take: a POSIX symlink, a Windows junction, or a plain directory left by a copied tree.
    rmSync(link, { force: true, recursive: true });
    rename(staging, link);
  }
}

/**
 * Write a capture and, only if everything landed, advance `current`.
 *
 * Integrity problems do NOT block the write — the capture is evidence and suppressing it would
 * lose the evidence. They DO block `current` unless the caller overrides: a capture that
 * contradicts itself must not silently become the one every later phase reads.
 */
export function writeCapture(
  input: CaptureInput,
  opts: { log?: Log; advance?: boolean; allowIntegrityProblems?: boolean } = {},
): CaptureWritten {
  const { paths, org, captureId } = input;
  const dir = paths.captureDir(org, captureId);

  if (dirExists(dir)) {
    // Immutability is the contract: re-running discovery makes a NEW capture, so a baseline's
    // `fromCapture` keeps pointing at what was actually frozen.
    throw new Error(`capture ${captureId} already exists at ${dir} — captures are immutable`);
  }

  const integrity = checkIntegrity(input);

  const parts: CaptureParts = {
    automation: input.automation
      ? "captured — not compared"
      : `skipped — ${input.automationSkipped ?? "not read by this caller"}`,
  };
  const fallback = scopeFallbackOf(input.scope);
  const meta: CaptureMeta & {
    schemaVersion: number;
    integrity: string[];
    parts: CaptureParts;
    scopeFallback?: ScopeFallback;
  } = {
    schemaVersion: CAPTURE_SCHEMA_VERSION,
    captureId,
    capturedAt: input.capturedAt,
    org,
    release: input.release,
    toolVersion: input.toolVersion,
    ...(input.gitSha ? { gitSha: input.gitSha } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    integrity,
    parts,
    ...(fallback ? { scopeFallback: fallback } : {}),
  };

  const written: CaptureFileName[] = [];
  const put = (name: CaptureFileName, value: unknown) => {
    writeJson(paths.captureFile(org, captureId, name), value);
    written.push(name);
  };

  put("meta.json", meta);
  // The state map is DERIVED from `axes` (`axisStates`), so it is not stored beside it. Two
  // representations of one fact eventually disagree, and then nothing says which one is right.
  put("probe.json", input.probe);
  put("fields.json", input.fields);
  put("scope.json", input.scope);
  put("catalog.json", { rows: input.catalog, ...(input.gaps ? { gaps: input.gaps } : {}) });
  put("identity.json", input.identity);
  put("index.json", { ...buildIndex(input.catalog), fingerprint: fingerprintOf(input.catalog) });
  if (input.automation) put("automation.json", input.automation);

  if (integrity.length) {
    opts.log?.warn("capture has integrity problems", { captureId, problems: integrity });
  }
  if (fallback) opts.log?.warn(scopeFallbackLine(fallback), { captureId, used: fallback.used });

  const advance = opts.advance !== false;
  let advanced = false;
  if (advance && integrity.length && !opts.allowIntegrityProblems) {
    opts.log?.warn("current NOT advanced — the capture contradicts itself", {
      captureId,
      problems: integrity.length,
    });
  } else if (advance) {
    advanceCurrent(paths, org, captureId);
    advanced = true;
  }

  return { dir, files: written, integrity, advanced };
}

function dirExists(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Capture ids present for an org, newest first (`captureId` sorts chronologically). */
export function listCaptures(paths: EngagementPaths, org: string): string[] {
  try {
    return readdirSync(paths.artifactsDir(org), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .filter((name) => name !== "current")
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Absolute path of a file inside whatever `current` points at. */
export function currentCaptureFile(
  paths: EngagementPaths,
  org: string,
  name: CaptureFileName,
): string {
  return join(paths.currentLink(org), name);
}

export * from "./read";
