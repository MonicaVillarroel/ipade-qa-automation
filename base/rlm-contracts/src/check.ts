// ══════════════════════════════════════════════════════════
// ── A read-only check — one question about an org ──────────
// ══════════════════════════════════════════════════════════
//
// Types only. The module that runs checks is `rlm-check` (tier 2); these live here so that tier 3 and the
// catalogue can describe a check without reaching into it.
//
// ── Why a check is not a `FlowStep` ──
//
// A step needs a `WriteSession`, and opening one runs the write gate. A check must run on an org where
// writes are NOT allowed — that is the org it is for — so it is handed something much smaller.

/** One scenario field or command-line parameter, described for a person. */
export interface StepParam {
  /** The key on `FlowContext.scenario`, or the parameter's name on the command line. */
  name: string;
  /** A reader's type, not a compiler's: "text", "list of rows", "map of field → value". */
  type: string;
  /** `true` when the implementation cannot do its work without it. */
  required: boolean;
  /** One line a tester understands. */
  meaning: string;
}

/**
 * How a check parameter's TEXT is read and refused — the machine half.
 *
 * `StepParam.type` is prose for a person and stays prose. A command line delivers every value as text, so
 * a check states here what text it accepts; anything else is refused before an org is asked anything.
 */
export type CheckParamShape = { is: "text" } | { is: "boolean" } | { is: "one-of"; values: readonly string[] };

export interface CheckParam extends StepParam {
  shape: CheckParamShape;
}

/**
 * What a check answers.
 *
 * A verdict is one of three, and there is no fourth "informational" one: a note never replaces a
 * judgement. `BLOCKED` means NOT JUDGED — the thing to judge is absent, or the read did not happen — and
 * it is never a pass. Its `reason` is required by the type, because "not judged" with no reason is
 * indistinguishable from "did not run".
 *
 * `notes` say what is worth knowing BESIDE the verdict ("a newer draft exists"). They cannot change it.
 */
export type CheckResult =
  | { verdict: "PASS" | "FAIL"; expected: string; actual: string; notes: readonly string[] }
  | { verdict: "BLOCKED"; reason: string; notes: readonly string[] };

/** The whole of what a check may do to an org: ask it a SELECT. */
export interface OrgReader {
  query<T = Record<string, unknown>>(soql: string, opts?: { tooling?: boolean }): Promise<T[]>;
}

/** A parameter value after it was read from text. */
export type CheckInput = Readonly<Record<string, string | boolean>>;

export interface OrgCheck {
  /** Stable and readable: `config.field-type`. */
  key: string;
  /** One sentence a tester understands — including how the comparison is made. */
  what: string;
  params: readonly CheckParam[];
  /** What it reads. Information for a person and a chat, like a step's `effects` — never a permission. */
  reads: readonly { api: "data" | "tooling"; object: string }[];
  /**
   * Rules BETWEEN parameters, which a shape cannot express ("not both of these"). Called after every
   * shape passed; a non-empty answer refuses the input, before an org is asked anything.
   */
  inputProblems?(input: CheckInput): readonly string[];
  run(reader: OrgReader, input: CheckInput): Promise<CheckResult>;
}
