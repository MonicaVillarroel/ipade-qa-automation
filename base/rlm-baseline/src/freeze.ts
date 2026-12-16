// ══════════════════════════════════════════════════════════
// ── Freeze — promote a capture to a baseline (DATA-LAYOUT §2) ──
// ══════════════════════════════════════════════════════════
//
// Pure: takes capture pieces + provenance, returns the CatalogBaseline object.
// The orchestrator does the file I/O (through contracts paths) and the human does
// the approving — promotion is an explicit act, never a side effect of a run.

import type {
  AxisId,
  AxisState,
  CatalogBaseline,
  FieldMap,
  Fingerprint,
  PriceContext,
  PricedBaseline,
  PricedLine,
  PricedProduct,
  PricingContext,
  Row,
  ScopeResult,
} from "@rlm/contracts";
import { EPSILON, isAddressField } from "./normalize";

/** Deterministic order before writing — SOQL row order is not guaranteed (HARVEST #4). */
export function sortRowsByKey(rows: Row[]): Row[] {
  return [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Drop record Ids from a row on its way into a baseline.
 *
 * A capture keeps them — they are how a report links to a record and how cleanup names one. A
 * BASELINE must not, for three reasons that all point the same way:
 *
 *   • they are never compared (`isAddressField` excludes them), so they are dead weight
 *   • they go STALE. A baseline Id from a re-seeded org points at nothing, or worse at a
 *     different record — a link that quietly lies is worse than no link
 *   • baselines live in git, so org-local ids turn every data re-seed into an enormous diff
 *     that says nothing about the catalog
 *
 * A baseline describes what the catalog SAYS, not where its records live. Note the row's `key`
 * is untouched: a row whose natural key fell back to an Id keeps that identity, because the key
 * is stored in its own right.
 */
export function stripAddresses(row: Row): Row {
  const out: Row = { key: row.key };
  for (const [field, value] of Object.entries(row)) {
    if (field === "key" || isAddressField(field)) continue;
    out[field] = value;
  }
  return out;
}

export interface PromoteInput {
  label: string;
  org: string;
  release: string;
  /** Provenance — mandatory. A baseline without it is not a baseline. */
  fromCapture: string;
  frozenAt: string;
  frozenBy: string;
  /** Money tolerance to record. Defaults to the base EPSILON; never left unstated. */
  epsilon?: number;
  axes: Record<AxisId, AxisState>;
  fieldMap: FieldMap;
  context: PricingContext;
  /** What the capture failed to read — present only on a forced freeze over a partial capture. */
  gaps?: Record<AxisId, string>;
  scope: ScopeResult;
  fingerprint: Fingerprint;
  rows: Record<AxisId, Row[]>;
  /** Blockers overridden by a forced freeze. Written into the etalon — see `CatalogBaseline.forced`. */
  forced?: readonly string[];
}

export function promoteBaseline(input: PromoteInput): CatalogBaseline {
  for (const field of ["label", "org", "release", "fromCapture", "frozenAt", "frozenBy"] as const) {
    if (!input[field]) throw new Error(`baseline promotion refused: "${field}" is missing — provenance is mandatory`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.label)) {
    throw new Error(`baseline label "${input.label}" must be kebab-case (DATA-LAYOUT §5)`);
  }
  const rows: Record<AxisId, Row[]> = {};
  for (const axis of Object.keys(input.rows).sort()) {
    rows[axis] = sortRowsByKey((input.rows[axis] ?? []).map(stripAddresses));
  }
  // Recorded unconditionally: a baseline that does not state its tolerance cannot be compared
  // against honestly later, because "equal" would mean whatever the reading tool happens to use.
  //
  // `forced` likewise, and for the same reason one step further on: a reader who cannot tell an etalon
  // that was forced from one that was clean is comparing against an unknown standard.
  return { version: 1, ...input, epsilon: input.epsilon ?? EPSILON, forced: input.forced ?? [], rows };
}

// ══════════════════════════════════════════════════════════
// ── Freeze a PRICED baseline — promoted from a RUN ────────
// ══════════════════════════════════════════════════════════

/** One product as the SWEEP saw it, before promotion decides what is baseline material. */
export interface PricedProductInput {
  code: string;
  expectedUnitPrice?: number;
  lines?: readonly PricedLine[];
  subtotal?: number;
  grandTotal?: number;
  /** The conditions it was priced under, as its unit recorded them — frozen with the prices. */
  context?: PriceContext;
  /** The product's own run inside the sweep — see `PricedProduct.run`. */
  run?: string;
}

export interface PromotePricedInput {
  label: string;
  org: string;
  release: string;
  /** Provenance — the sweep's `runId`. Mandatory, and never a captureId. */
  fromRun: string;
  frozenAt: string;
  frozenBy: string;
  epsilon?: number;
  /** As the selector resolved them. Either may be empty when the capture carries neither. */
  currency: string;
  pricebook: string;
  because: string;
  /** The persona the sweep ran as, when it recorded one. */
  persona?: string;
  /** Blockers overridden by a forced freeze — see `CatalogBaseline.forced`. */
  forced?: readonly string[];
  /** `PricedBaseline.status`. Stated by the caller — a promotion does not decide whether prices are approved. */
  status: "candidate" | "approved";
  /** The build the sweep ran on, when it recorded one. */
  build?: string;
  products: readonly PricedProductInput[];
}

/** A line carrying an Id where a code belongs is not baseline material — see `PricedLine.productId`. */
export function unattributedLines(products: readonly PricedProductInput[]): string[] {
  const out: string[] = [];
  for (const p of products) {
    const n = (p.lines ?? []).filter((l) => !l.productCode).length;
    if (n) out.push(`${p.code}: ${n} line(s)`);
  }
  return out;
}

/** Drop the carried-only fields, exactly as `stripAddresses` does for a catalog row. */
function stripLine(line: PricedLine): PricedLine {
  const { productId: _dropped, ...rest } = line;
  return rest;
}

/**
 * Promote a sweep's result to a priced baseline.
 *
 * Refuses on the same grounds `promoteBaseline` does, plus one of its own: a line that could not be
 * attributed to a product code. Left in, it would freeze a record Id into the etalon's identity
 * field, and the next org — or the next re-seed of this one — would compare against a row nothing
 * can name. `currency` and `pricebook` are NOT refused when empty: a capture legitimately carries
 * neither on its entries, and an empty string reads as unknown, which is the honest record. What
 * they cannot do is silently differ at compare time — that is the comparator's currency guard.
 */
export function promotePricedBaseline(input: PromotePricedInput): PricedBaseline {
  for (const field of ["label", "org", "release", "fromRun", "frozenAt", "frozenBy"] as const) {
    if (!input[field]) {
      throw new Error(`priced baseline promotion refused: "${field}" is missing — provenance is mandatory`);
    }
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.label)) {
    throw new Error(`baseline label "${input.label}" must be kebab-case (DATA-LAYOUT §5)`);
  }
  const unattributed = unattributedLines(input.products);
  if (unattributed.length) {
    throw new Error(
      `priced baseline promotion refused: ${unattributed.length} product(s) carry lines with no ` +
        `product code — ${unattributed.join("; ")}. A line that cannot be named cannot be an etalon.`,
    );
  }
  // Sorted by code, for the reason catalog rows are sorted by key: the collection order is not
  // guaranteed — a sweep settles batches concurrently — and an unsorted etalon diffs as noise.
  const products: PricedProduct[] = [...input.products]
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map((p) => ({
      code: p.code,
      ...(p.expectedUnitPrice !== undefined ? { expectedUnitPrice: p.expectedUnitPrice } : {}),
      // A fact, not a verdict: a product that stops pricing must read as changed, not as absent.
      priced: (p.lines ?? []).length > 0,
      lines: (p.lines ?? []).map(stripLine),
      ...(p.subtotal !== undefined ? { subtotal: p.subtotal } : {}),
      ...(p.grandTotal !== undefined ? { grandTotal: p.grandTotal } : {}),
      ...(p.context ? { context: p.context } : {}),
      ...(p.run ? { run: p.run } : {}),
    }));
  return {
    version: 1,
    label: input.label,
    org: input.org,
    release: input.release,
    fromRun: input.fromRun,
    frozenAt: input.frozenAt,
    frozenBy: input.frozenBy,
    epsilon: input.epsilon ?? EPSILON,
    forced: input.forced ?? [],
    currency: input.currency,
    pricebook: input.pricebook,
    because: input.because,
    ...(input.persona ? { persona: input.persona } : {}),
    status: input.status,
    ...(input.build ? { build: input.build } : {}),
    products,
  };
}
