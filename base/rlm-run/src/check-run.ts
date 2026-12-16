// ══════════════════════════════════════════════════════════
// ── One read-only check against one org, inside the budget ─
// ══════════════════════════════════════════════════════════
//
// `rlm-check` knows how to ask and judge. This module owns the RUN, and with it the API budget — as it
// does for every other run (MODULE-MAP, `rlm-run`).
//
// ── The guard: a check may START only if its whole worst case fits above the stop threshold ──
//
// Asserting "we are above 10 % right now" is not enough: with 100 000 a day and 10 001 left that passes,
// and the check's own requests then cross the line. So the check is refused unless
// `remaining − WORST_CASE_ATTEMPTS` is still at or above the threshold. What one check can spend is a
// constant (`rlm-check/reader.ts`), which is what makes one read of the limits a complete guard — re-reading
// between requests would itself spend requests.
//
// Not covered, and said so: requests made by OTHER consumers of the same org while the check runs.

import type { CheckResult, OrgCheck } from "@rlm/contracts";
import { openReader, readInput, runCheck, WORST_CASE_ATTEMPTS } from "@rlm/check";
import { EMERGENCY_STOP_RATIO, readApiHeadroom, redactText, type OrgConnection, type PaceOptions } from "@rlm/infra";

export interface OrgCheckOptions {
  paceOptions?: PaceOptions;
}

/** The least `remaining` at which a check may start, for an org with this daily maximum. */
export function leastRemainingToStart(max: number): number {
  return Math.ceil(max * EMERGENCY_STOP_RATIO) + WORST_CASE_ATTEMPTS;
}

/**
 * Read the input, guard the budget, run the check.
 *
 * Throws `InputRefusedError` before any org call when the input is wrong, and `InvalidCheckResultError`
 * when the check itself is defective. Everything about the ORG comes back as a result.
 */
export async function runOrgCheck(
  conn: OrgConnection,
  check: OrgCheck,
  rawInput: Readonly<Record<string, string>>,
  opts: OrgCheckOptions = {},
): Promise<CheckResult> {
  const input = readInput(check, rawInput);

  let headroom;
  try {
    headroom = await readApiHeadroom(conn);
  } catch (err) {
    // "Could not read the limits" is never "assume it is fine".
    const said = err instanceof Error ? redactText(err.message) : "no readable answer";
    return { verdict: "BLOCKED", reason: `could not read the API limits — nothing was read (${said})`, notes: [] };
  }
  // The shared helper checks that `Max` is a number and nothing about `Remaining`. A comparison with a
  // missing or non-numeric value is `false`, which here would read as "there is enough" — so both numbers are
  // required to be usable before anything is compared.
  const usable =
    Number.isFinite(headroom.max) && headroom.max > 0 && Number.isFinite(headroom.remaining) && headroom.remaining >= 0;
  if (!usable) {
    return {
      verdict: "BLOCKED",
      reason: "the org's API limits answer holds no usable numbers (Max, Remaining) — nothing was read",
      notes: [],
    };
  }
  const least = leastRemainingToStart(headroom.max);
  if (headroom.remaining < least) {
    return {
      verdict: "BLOCKED",
      reason:
        `API budget too close to the stop threshold — nothing was read ` +
        `(${headroom.remaining} of ${headroom.max} daily requests remain; a check needs at least ${least})`,
      notes: [],
    };
  }

  return runCheck(check, openReader(conn, opts.paceOptions ? { paceOptions: opts.paceOptions } : {}), input);
}

// ── What `tux check` prints ────────────────────────────────

/**
 * 0 PASS · 1 FAIL · 3 BLOCKED. (2 is refused input, 4 is the tool's own failure — both are decided by the
 * caller, before or outside a verdict.) Notes never change it.
 */
export const CHECK_EXIT = { PASS: 0, FAIL: 1, REFUSED_INPUT: 2, BLOCKED: 3, TOOL_FAILED: 4 } as const;

export interface CheckDocument {
  command: "check";
  key: string;
  /** The org config's own name for the org. */
  org: string;
  input: Readonly<Record<string, string>>;
  verdict: "PASS" | "FAIL" | "BLOCKED";
  /** Present for PASS and FAIL. */
  expected?: string;
  actual?: string;
  /** Present for BLOCKED. */
  reason?: string;
  notes: readonly string[];
  exit: number;
  next: string;
}

export function checkDocument(
  check: OrgCheck,
  org: string,
  input: Readonly<Record<string, string>>,
  result: CheckResult,
): CheckDocument {
  const base = { command: "check" as const, key: check.key, org, input };
  const tail = { notes: result.notes, exit: CHECK_EXIT[result.verdict], next: "npm run -s tux -- catalog" };
  return result.verdict === "BLOCKED"
    ? { ...base, verdict: result.verdict, reason: result.reason, ...tail }
    : { ...base, verdict: result.verdict, expected: result.expected, actual: result.actual, ...tail };
}

/** The answer for a person. Ends with `NEXT:`, always the last line. */
export function renderCheck(doc: CheckDocument, what: string): string {
  const asked = Object.entries(doc.input).map(([k, v]) => `--${k} ${v}`).join(" ");
  const lines = [`${doc.key} on "${doc.org}"`, `  ${what}`, `  asked: ${asked}`, ""];
  if (doc.verdict === "BLOCKED") {
    lines.push("  BLOCKED — NOT JUDGED. This is not a pass.", `    ${doc.reason}`);
  } else {
    lines.push(`  ${doc.verdict}`, `    expected: ${doc.expected}`, `    actual:   ${doc.actual}`);
  }
  for (const n of doc.notes) lines.push(`    note: ${n}`);
  lines.push("", `NEXT: ${doc.next}`);
  return lines.join("\n");
}

/** What the command writes and how it exits. Exactly one of `stdout` / `stderr` is set. */
export interface CheckAnswer {
  stdout?: string;
  stderr?: string;
  exit: number;
}

/**
 * Turn a check's run into the command's answer.
 *
 * A throw here is NOT a verdict about the org — the check is defective, the config is broken, there is no
 * authentication. It goes to stderr with exit 4 and nothing on stdout, so that a program reading `--json`
 * can never mistake the tool's failure for a judgement.
 */
export async function answerCheck(
  check: OrgCheck,
  input: Readonly<Record<string, string>>,
  /** Opens the org and runs the check. The org's name comes back with the result: it is known only once the config was read. */
  run: () => Promise<{ org: string; result: CheckResult }>,
  opts: { json: boolean },
): Promise<CheckAnswer> {
  try {
    const { org, result } = await run();
    const doc = checkDocument(check, org, input, result);
    return { stdout: opts.json ? JSON.stringify(doc, null, 2) : renderCheck(doc, check.what), exit: doc.exit };
  } catch (err) {
    const said = err instanceof Error ? redactText(err.message) : "no readable error";
    return { stderr: `tux check failed — this is NOT a verdict: ${said}`, exit: CHECK_EXIT.TOOL_FAILED };
  }
}
