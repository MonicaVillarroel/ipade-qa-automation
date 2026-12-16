// ══════════════════════════════════════════════════════════
// ── Running one check: read the input, judge, refuse junk ──
// ══════════════════════════════════════════════════════════
//
// Three outcomes must never be confused, so each has its own shape:
//   · the INPUT is wrong            → `InputRefusedError`, thrown BEFORE an org is asked anything
//   · the ORG could not be judged   → a `BLOCKED` result, with a reason
//   · the CHECK itself is defective → a throw: `InvalidCheckResultError` (it returned something that is not a
//     verdict), or whatever its own code threw
// A refused input is a statement about what was typed; BLOCKED is a statement about the org.

import type { CheckInput, CheckParam, CheckResult, OrgCheck, OrgReader } from "@rlm/contracts";
import { ReadBlockedError } from "./reader";

export class InputRefusedError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`input refused: ${problems.join("; ")}`);
    this.name = "InputRefusedError";
  }
}

export class InvalidCheckResultError extends Error {
  constructor(checkKey: string, why: string) {
    super(`check "${checkKey}" returned something that is not a verdict: ${why}`);
    this.name = "InvalidCheckResultError";
  }
}

function readOne(param: CheckParam, text: string): string | boolean | Error {
  switch (param.shape.is) {
    case "text":
      return text.trim() === "" ? new Error(`"${param.name}" is empty`) : text;
    case "boolean":
      if (text === "true") return true;
      if (text === "false") return false;
      return new Error(`"${param.name}" must be exactly true or false`);
    case "one-of":
      return param.shape.values.includes(text)
        ? text
        : new Error(`"${param.name}" must be one of: ${param.shape.values.join(", ")}`);
  }
}

/**
 * Turn the text a person typed into the check's input, or refuse — naming EVERY problem at once.
 *
 * An unknown parameter is refused rather than ignored: a typo in a name would otherwise produce a check that
 * runs, judges something else, and reports a verdict nobody asked for.
 */
export function readInput(check: OrgCheck, raw: Readonly<Record<string, string>>): CheckInput {
  const problems: string[] = [];
  const input: Record<string, string | boolean> = {};
  const known = new Map(check.params.map((p) => [p.name, p]));

  for (const name of Object.keys(raw)) {
    if (!known.has(name)) problems.push(`unknown parameter "${name}"`);
  }
  for (const param of check.params) {
    const text = raw[param.name];
    if (text === undefined) {
      if (param.required) problems.push(`"${param.name}" is required`);
      continue;
    }
    const value = readOne(param, text);
    if (value instanceof Error) problems.push(value.message);
    else input[param.name] = value;
  }
  if (problems.length) throw new InputRefusedError(problems);
  const between = check.inputProblems?.(input) ?? [];
  if (between.length) throw new InputRefusedError(between);
  return input;
}

const isText = (v: unknown): v is string => typeof v === "string";
const isNotes = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);

/** Is this a verdict the contract allows? Returns the reason it is not, or `null`. */
export function whyNotAVerdict(result: unknown): string | null {
  if (result === null || typeof result !== "object") return "not an object";
  const r = result as Record<string, unknown>;
  if (!isNotes(r["notes"])) return "notes is not a list of text";
  if (r["verdict"] === "BLOCKED") {
    return isText(r["reason"]) && r["reason"].trim() !== "" ? null : "BLOCKED without a reason";
  }
  if (r["verdict"] === "PASS" || r["verdict"] === "FAIL") {
    return isText(r["expected"]) && isText(r["actual"]) ? null : `${r["verdict"]} without expected and actual`;
  }
  return "the verdict is not PASS, FAIL or BLOCKED";
}

/**
 * Run one check on input that was already read (`readInput`).
 *
 * Only a failure to READ becomes BLOCKED — the reader marks those (`ReadBlockedError`). Every other throw is
 * the check's own code failing, before or after a read, and it is rethrown: that is a defect of the tool
 * (exit 4), and calling it "the org refused the read" would hide a bug behind a statement about the org.
 * A result that is not a verdict throws for the same reason.
 */
export async function runCheck(check: OrgCheck, reader: OrgReader, input: CheckInput): Promise<CheckResult> {
  let result: CheckResult;
  try {
    result = await check.run(reader, input);
  } catch (err) {
    if (err instanceof ReadBlockedError) return { verdict: "BLOCKED", reason: err.message, notes: [] };
    throw err;
  }
  const why = whyNotAVerdict(result);
  if (why !== null) throw new InvalidCheckResultError(check.key, why);
  return result;
}
