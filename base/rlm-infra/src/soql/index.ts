// ══════════════════════════════════════════════════════════
// ── SOQL helpers — tolerant reads for org-dependent schema ──
// ══════════════════════════════════════════════════════════
//
// RLM object availability is org-dependent (HARVEST #1): a missing OPTIONAL object must
// degrade the run, not abort it. The improvement over the origin: absence is returned
// as an EXPLICIT STATE, not a silent [] — the Phase-0 probe records it into the
// capture, where "we skipped it" and "it has no rows" stop being the same thing.

import type { Log } from "@rlm/contracts";
import { SalesforceRestError, type OrgConnection, type QueryOptions } from "../connect";
// The escape lives in a leaf module so `connect` can use it without importing this one (which imports `connect`).
import { soqlEscape } from "./escape";

/** Error shapes that mean "this org does not expose that" — an answer, not a failure. */
const ORG_LACKS_IT =
  /INVALID_TYPE|is not supported|No such column|Didn't understand relationship|INVALID_FIELD|NOT_FOUND/i;

export interface TolerantResult<T = Record<string, unknown>> {
  records: T[];
  totalSize: number;
  truncated: boolean;
  /** True when the org lacks the object/field/relationship the query names. */
  absent: boolean;
  /** The org's own message when absent — recorded, not swallowed. */
  reason?: string;
}

/**
 * Query that treats a missing object/field/relationship as data. Auth, network and
 * malformed-query errors still throw — a swallowed real error must never masquerade
 * as an empty axis.
 */
export async function tolerantQuery<T = Record<string, unknown>>(
  conn: OrgConnection,
  soql: string,
  opts: QueryOptions & { log?: Log } = {},
): Promise<TolerantResult<T>> {
  try {
    const r = await conn.query<T>(soql, opts);
    return { ...r, absent: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof SalesforceRestError && ORG_LACKS_IT.test(message)) {
      opts.log?.debug("org lacks it — axis degraded, not failed", {
        reason: message.slice(0, 120),
      });
      return { records: [], totalSize: 0, truncated: false, absent: true, reason: message };
    }
    throw err;
  }
}

export { soqlEscape };

/** `field IN ('a','b')` — escaped, and honest about an empty list (matches nothing). */
export function soqlIn(field: string, values: readonly string[]): string {
  if (!values.length) return `${field} IN ('')`;
  return `${field} IN (${values.map((v) => `'${soqlEscape(v)}'`).join(",")})`;
}

// ── Long IN lists: the URI limit is a real ceiling, not a guideline ──
//
// A REST query travels as `GET /query?q=<the whole SOQL, URL-encoded>`, and Salesforce refuses the
// request with **HTTP 414** past roughly 16 KB of URI. An `IN` list built from a discovered scope
// crosses that long before anything else in a query does, so the ceiling belongs here rather than in
// each caller.
//
// Measured, not assumed: discovery against an org with tens of thousands of products built a single
// `WHERE Product2.ProductCode IN (…)` over the scope cap of 20,000 codes — a 300 KB URI — and every
// run died on 414 before reading a row. The failure is DETERMINISTIC, not occasional: once a catalog
// exceeds `maxPbes`, `coversAllProducts` goes false, the `IN` list is built, and it is always too
// long. The cap that exists for very large orgs is exactly what triggers it.
//
// ── Why the budget counts ENCODED bytes and not values ──
//
// Counting values is the obvious version and it is wrong in the direction that matters. The limit is
// on the URI, and encoding inflates unevenly: every separating comma becomes `%2C` and every quote
// `%27`, so three bytes where the source has one. A code of 6 characters costs ~12 encoded bytes; one
// like `ADDON_premiumSupport_renewalNotification` costs ~50. A "safe" count of 1,000 is therefore
// 12 KB for one catalog and 50 KB for another, and the org with the longer codes is the one that
// fails. So the chunker measures what the server measures.
//
// The default leaves room for the rest of the statement — SELECT list, other predicates, ORDER BY —
// because this fragment is never the whole query.

/** Encoded-byte budget for ONE `IN` fragment. Half the ~16 KB URI ceiling, leaving the rest of the SOQL room. */
export const DEFAULT_IN_BUDGET_BYTES = 8_000;

/**
 * Split `values` into as few `field IN (...)` fragments as each fitting the encoded-byte budget.
 *
 * Always returns at least one fragment, so a caller can loop without special-casing empty — an empty
 * list yields the same `IN ('')` that {@link soqlIn} produces, which matches nothing rather than
 * everything. A single value that cannot fit the budget alone is still emitted, in its own fragment:
 * refusing it would drop data silently, and a 414 naming one absurd value is a better failure than a
 * scope that quietly lost a product.
 */
export function soqlInChunks(
  field: string,
  values: readonly string[],
  opts: { budgetBytes?: number } = {},
): string[] {
  const budget = Math.max(1, opts.budgetBytes ?? DEFAULT_IN_BUDGET_BYTES);
  if (!values.length) return [soqlIn(field, [])];

  // The fixed cost of the fragment itself — `field IN ()` — charged once per chunk so the budget is
  // about the whole fragment rather than only its contents.
  const overhead = encodeURIComponent(`${field} IN ()`).length;

  const chunks: string[] = [];
  let current: string[] = [];
  let used = overhead;

  for (const value of values) {
    // `'escaped',` — the literal plus its separator, measured the way the URI will carry it.
    const cost = encodeURIComponent(`'${soqlEscape(value)}',`).length;
    if (current.length && used + cost > budget) {
      chunks.push(soqlIn(field, current));
      current = [];
      used = overhead;
    }
    current.push(value);
    used += cost;
  }
  if (current.length) chunks.push(soqlIn(field, current));
  return chunks;
}

/**
 * Run one query per `IN` chunk and merge the results into a single {@link TolerantResult}.
 *
 * `build` receives one complete `field IN (...)` fragment and returns the whole SOQL statement, so
 * the caller keeps control of its SELECT list and any other predicates.
 *
 * Merge rules, each chosen because the obvious alternative lies:
 *
 * - `totalSize` SUMS. Chunks partition the value list, so the record sets are disjoint and the sum is
 *   the true total. This is what makes `SELECT COUNT()` correct across chunks.
 * - `absent` is true only when EVERY chunk came back absent. One chunk answering proves the org has
 *   the object, so reporting the axis as absent because a later chunk degraded would turn a partial
 *   read into "this org does not have it".
 * - `truncated` is true when ANY chunk truncated — the read is incomplete if any part of it was.
 *
 * `onChunk` is called between chunks so a caller can throttle; discovery paces its reads and a
 * chunked query must not become a burst that ignores it.
 */
export async function tolerantQueryChunked<T = Record<string, unknown>>(
  conn: OrgConnection,
  field: string,
  values: readonly string[],
  build: (inFragment: string) => string,
  opts: QueryOptions & { log?: Log; budgetBytes?: number; onChunk?: () => Promise<void> } = {},
): Promise<TolerantResult<T>> {
  const fragments = soqlInChunks(field, values, {
    ...(opts.budgetBytes !== undefined ? { budgetBytes: opts.budgetBytes } : {}),
  });

  if (fragments.length > 1) {
    opts.log?.debug("IN list split to stay under the URI limit", {
      values: values.length,
      chunks: fragments.length,
    });
  }

  const merged: TolerantResult<T> = {
    records: [],
    totalSize: 0,
    truncated: false,
    absent: true,
  };
  let firstReason: string | undefined;

  for (let i = 0; i < fragments.length; i++) {
    if (i > 0 && opts.onChunk) await opts.onChunk();
    const r = await tolerantQuery<T>(conn, build(fragments[i]!), opts);
    merged.records.push(...r.records);
    merged.totalSize += r.totalSize;
    merged.truncated ||= r.truncated;
    merged.absent &&= r.absent;
    if (r.reason && !firstReason) firstReason = r.reason;
  }

  if (merged.absent && firstReason) merged.reason = firstReason;
  return merged;
}
