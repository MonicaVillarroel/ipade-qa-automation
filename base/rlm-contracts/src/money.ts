// ══════════════════════════════════════════════════════════
// ── Money — one rule for "these two amounts are the same" ──
// ══════════════════════════════════════════════════════════
//
// In contracts (tier 0) because every tier that compares money needs it and two of them may not import
// each other: the runtime's order and sync checks, the run's inline etalon, the baseline's comparator. It
// lived in rlm-baseline, so the runtime carried its own `Math.round((n ?? 0) * 100)` — twice — and that
// copy made a MISSING Order total equal a zero Quote total: "no value" passed as "zero".

/** Money tolerance. Stated, recorded, and used by every price compare. */
export const EPSILON = 0.005;

/**
 * Numeric equality with tolerance. `null`/`undefined`/`""` are NOT equal to 0 — "no value" and "zero" are
 * different facts, and conflating them is how a missing price passes. Two absent values are equal (nothing
 * was stated on either side). A non-numeric value compares as text.
 */
export function moneyEqual(a: unknown, b: unknown, epsilon = EPSILON): boolean {
  const emptyA = a === null || a === undefined || a === "";
  const emptyB = b === null || b === undefined || b === "";
  if (emptyA || emptyB) return emptyA && emptyB;
  const x = Number(a);
  const y = Number(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return String(a) === String(b);
  return Math.abs(x - y) <= epsilon;
}
