// ══════════════════════════════════════════════════════════
// ── Severity → waivers → verdict (HARVEST #16, #40) ───────
// ══════════════════════════════════════════════════════════
//
// The pipeline tail: raw findings get a severity (policy), waivers suppress the
// known-and-accepted (without freezing them into the etalon), and the verdict
// aggregates what is left — with machine-readable reasons, because a verdict a
// client cannot interrogate is a mood, not a result.

import type { Coverage, Finding, SeverityPolicy, Verdict, WaiverSet } from "@rlm/contracts";
import { type ComparisonMode, EFFECTIVE_WINDOW_FIELD, type RawFinding } from "./compare";

/**
 * Dimensions where the spec rules that ANY declared change is behavioural, therefore CRITICAL:
 * *"product · pricing · structure · adjustments — any change is behavioural."* Taxonomy is added
 * on the same reasoning — a product falling out of its category changes what can be found and
 * sold, which is behaviour, not cosmetics.
 */
const BEHAVIOURAL: ReadonlySet<string> = new Set([
  "product",
  "pricing",
  "structure",
  "adjustments",
  "taxonomy",
  // Qualification belongs here too: *"`IsQualified` flipped inside an unchanged effective window
  // → FAIL"*. It is safe to rank the whole dimension behavioural because the DATE-DRIVEN case is
  // separated before this check ever runs — a lapsed window arrives as `effectiveWindow` and is
  // already INFO. Without that separation this line would soften the real flip; with it, the two
  // cases stay exactly as far apart as the spec puts them.
  "qualification",
]);

/**
 * The base severity table, transcribed from the regression spec's own table rather than invented.
 * The previous default was a plausible flat rule (`FIELD_MOVED → WARNING`) and it disagreed with
 * the spec on five dimensions of six, in the dangerous direction: understating.
 *
 * | Change | Severity | Why |
 * |---|---|---|
 * | price moved | CRITICAL | the regression this exists to catch |
 * | product / pricing / structure / adjustments / taxonomy changed | CRITICAL | behaviour changed |
 * | attribute changed AND price-impacting | CRITICAL | it can explain a price move |
 * | attribute changed, not price-impacting | INFO | a change, not a defect |
 * | qualification changed because a date passed | INFO | nobody edited anything |
 * | a row is gone | CRITICAL | say the test could not run, not that pricing broke |
 * | not comparable | INFO | reporting "we could not look" as a defect trains people to ignore defects |
 * | anything on an UNRANKED axis | WARNING | the spec does not rule on it; claiming CRITICAL devalues CRITICAL |
 *
 * An engagement overrides through the SeverityPolicy port — that is what the port is for.
 */
export const defaultSeverityPolicy: SeverityPolicy = {
  severityOf({ status, field, dimension, row }) {
    // "We could not compare" is never a defect — but it is never silent either; the report's
    // coverage line is what keeps it visible.
    if (status === "NOT_COMPARABLE") return "INFO";

    // A change driven purely by an effective date passing: expected, explained, not a defect.
    if (field === EFFECTIVE_WINDOW_FIELD) return "INFO";

    if (status === "PRICE_MOVED") return "CRITICAL";

    // Attributes are ranked by whether the change CAN explain a price move. `IsPriceImpacting`
    // is a value on the row, which is why the policy port receives the row.
    if (dimension === "attributes" && (status === "FIELD_MOVED" || status === "NEW")) {
      return row?.["IsPriceImpacting"] === true ? "CRITICAL" : "INFO";
    }

    // A row that is gone is CRITICAL whatever its dimension: at minimum the test that used it
    // can no longer run, and the spec insists the report say that rather than blame pricing.
    if (status === "MISSING") return "CRITICAL";

    // An axis that was LIVE and is now EMPTY still had both sides readable — the rows themselves
    // disappeared, which is a content regression rather than a coverage gap.
    if (status === "STATE_CHANGED") return "CRITICAL";

    if (status === "FIELD_MOVED" && dimension && BEHAVIOURAL.has(dimension)) return "CRITICAL";

    // NEW is never PASS — a row without an etalon is unverified, not verified.
    return "WARNING";
  },
};

/**
 * The words for the branch of `defaultSeverityPolicy` that ranked a finding — kept beside the rule, in the same
 * order, so the two cannot drift. A report prints this next to the severity: a rank is a RULE, and a reader must
 * be able to tell "CRITICAL by the standard rule for pricing records" from "proven to break a price".
 */
export function defaultSeverityBasis(input: Parameters<SeverityPolicy["severityOf"]>[0]): string {
  const { status, field, dimension, row } = input;
  if (status === "NOT_COMPARABLE") return "INFO: could not be compared — stated, never a defect";
  if (field === EFFECTIVE_WINDOW_FIELD) return "INFO: an effective date passed — nobody edited the record";
  if (status === "PRICE_MOVED") return "CRITICAL: a price moved — standard rule";
  if (dimension === "attributes" && (status === "FIELD_MOVED" || status === "NEW")) {
    return row?.["IsPriceImpacting"] === true
      ? "CRITICAL: a price-impacting attribute changed — standard rule"
      : "INFO: an attribute that is not price-impacting changed — standard rule";
  }
  if (status === "MISSING") return "CRITICAL: a record is gone — at least the tests that used it can no longer run";
  if (status === "STATE_CHANGED") return "CRITICAL: the records of this area disappeared or appeared as a whole";
  if (status === "FIELD_MOVED" && dimension && BEHAVIOURAL.has(dimension)) {
    return `CRITICAL: any field change on a ${dimension} record counts as a behaviour change — standard rule`;
  }
  if (status === "NEW") return "WARNING: a new record has nothing in the snapshot to be checked against";
  return "WARNING: the standard rules do not rank changes in this area — a change, its impact not judged";
}

/** Per-axis metadata the policy needs; supplied by the orchestrator, never asked for here. */
export type SeverityContext = (axis: string) => { dimension?: import("@rlm/contracts").Dimension };

export function applySeverity(
  raw: RawFinding[],
  policy: SeverityPolicy = defaultSeverityPolicy,
  context?: SeverityContext,
): Finding[] {
  return raw.map((raw0) => {
    // `row` is TRANSIT ONLY: the policy needs it to rank an attribute change, the report does not
    // need a copy of every changed row inside every finding. It is consumed here and dropped.
    const { row, ...finding } = raw0;
    const dimension = context?.(finding.axis).dimension;
    const asked = {
      axis: finding.axis,
      status: finding.status,
      ...(finding.field !== undefined ? { field: finding.field } : {}),
      ...(dimension !== undefined ? { dimension } : {}),
      ...(row !== undefined ? { row } : {}),
    };
    const severity = policy.severityOf(asked);
    return {
      ...finding,
      severity,
      // The default policy explains itself; an engagement's policy is named, not paraphrased — its reasons are its own.
      severityBasis: policy === defaultSeverityPolicy ? defaultSeverityBasis(asked) : `${severity}: set by the engagement's severity policy`,
    };
  });
}

/**
 * Mark findings covered by a waiver. A waiver with no `field` covers the whole row
 * (MISSING/NEW and every field finding on that key); with `field` it covers exactly
 * that field. Waived findings stay IN the report — suppressed from the verdict, never
 * from sight.
 */
export function applyWaivers(findings: Finding[], waivers: WaiverSet): Finding[] {
  if (!waivers.waivers.length) return findings;
  return findings.map((f) => {
    const waived = waivers.waivers.some(
      (w) => w.axis === f.axis && w.key === f.key && (w.field === undefined || w.field === f.field),
    );
    return waived ? { ...f, waived: true } : f;
  });
}

export interface VerdictResult {
  verdict: Verdict;
  /** Unwaived findings per severity — what the verdict was computed from. */
  counts: { critical: number; warning: number; info: number };
  waived: number;
  /** One line per axis with findings, worst first — the explainable "why". */
  reasons: string[];
}

/**
 * Any unwaived CRITICAL → REGRESSION (or DIFFERS against a peer org); else any unwaived
 * WARNING → ATTENTION; else PASS — but only when something was compared. With a `coverage` whose
 * `compared` list is empty the verdict is NOT_COMPARABLE whatever the findings say, because the
 * findings over zero coverage are the INFO rows explaining WHY nothing was compared, and INFO never
 * fails a verdict. That is how a comparison that measured nothing printed PASS in three places.
 *
 * `coverage` is optional for the one caller that genuinely has none — a unit test of the severity
 * table over a hand-built finding list. Every door that compared something passes its coverage.
 *
 * `mode` defaults to `"baseline"`: the frozen-file comparison is the older and stricter reading,
 * so a caller that forgets to pass it gets the word that claims MORE about this org, never less.
 */
export function computeVerdict(
  findings: Finding[],
  mode: ComparisonMode = "baseline",
  coverage?: Coverage,
): VerdictResult {
  const active = findings.filter((f) => !f.waived);
  const counts = {
    critical: active.filter((f) => f.severity === "CRITICAL").length,
    warning: active.filter((f) => f.severity === "WARNING").length,
    info: active.filter((f) => f.severity === "INFO").length,
  };

  const byAxis = new Map<string, Finding[]>();
  for (const f of active) byAxis.set(f.axis, [...(byAxis.get(f.axis) ?? []), f]);
  const reasons = [...byAxis.entries()]
    .map(([axis, fs]) => {
      const bySeverity = (s: Finding["severity"]) => fs.filter((f) => f.severity === s).length;
      const byStatus = new Map<string, number>();
      for (const f of fs) byStatus.set(f.status, (byStatus.get(f.status) ?? 0) + 1);
      const statuses = [...byStatus.entries()].map(([s, n]) => `${s}×${n}`).join(", ");
      return {
        axis,
        critical: bySeverity("CRITICAL"),
        line: `${axis}: ${fs.length} finding(s) — ${statuses}` + (bySeverity("CRITICAL") ? ` [${bySeverity("CRITICAL")} CRITICAL]` : ""),
      };
    })
    .sort((a, b) => b.critical - a.critical || a.axis.localeCompare(b.axis))
    .map((r) => r.line);

  const critical: Verdict = mode === "reference" ? "DIFFERS" : "REGRESSION";
  // Coverage decides WHETHER there is a verdict; the findings decide WHICH. A CRITICAL over zero
  // compared axes cannot happen by construction (rows are not compared on a skipped axis), so the
  // order of these two checks is not a ranking — it is the only order that is ever exercised.
  const verdict: Verdict =
    coverage && coverage.compared.length === 0
      ? "NOT_COMPARABLE"
      : counts.critical
        ? critical
        : counts.warning
          ? "ATTENTION"
          : "PASS";
  return { verdict, counts, waived: findings.length - active.length, reasons };
}
