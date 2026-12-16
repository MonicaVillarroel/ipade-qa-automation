// ══════════════════════════════════════════════════════════
// ── Anonymous Apex — the widest write in the tool ──────────
// ══════════════════════════════════════════════════════════
//
// Some of the flow's custom steps have no headless entry point. Measured on the engagement org:
// the address-validation screen flow is a `Flow`, not an `AutoLaunchedFlow`, so it cannot run
// without a browser, and the Apex service behind it exposes `@AuraEnabled` methods — reachable
// from a Lightning component, not from a REST call. `executeAnonymous` is how an API test invokes
// exactly the logic the button invokes.
//
// ── The danger, stated plainly ──
//
// This runs arbitrary code as the connected user. It is the ONE write in this tool that the
// recovery ledger cannot see: anything Apex creates is an orphan by construction, because
// "delete only what we recorded creating" has nothing to delete from. So:
//
//   USE IT TO INVOKE LOGIC over records the ledger already tracks.
//   NEVER USE IT TO CREATE RECORDS.
//
// That is not a style preference. A run that creates data through Apex and then crashes leaves
// records nobody can find, in a client's org, with no trail — which is precisely the failure the
// whole append-on-create design exists to prevent. Creating goes through `session.create`.
//
// It sits behind the write gate for the same reason every other write does: it is on
// `WriteSession`, whose constructor is private.
//
// ── Why the result is read from the ORG, not from the call ──
//
// `executeAnonymous` returns whether the code compiled and ran — not what it returned. That is a
// feature here rather than a limitation: the assertion worth making is what the org now holds, and
// a step that invokes a service then READS the records it wrote is testing the effect rather than
// the return value. Debug-log scraping would be the alternative, and a test that parses logs
// breaks when someone changes a log level.

/** What the org says about one anonymous-Apex execution. */
export interface ApexResult {
  compiled: boolean;
  success: boolean;
  /** Compile error text, with `line`/`column` pointing into the snippet. */
  compileProblem: string | null;
  line: number;
  column: number;
  /** Runtime failure — a thrown exception, a DML error, an assertion. */
  exceptionMessage: string | null;
  exceptionStackTrace: string | null;
}

/** Apex that did not compile or threw. Carries the org's own text — never a paraphrase. */
export class ApexFailedError extends Error {
  constructor(
    readonly purpose: string,
    readonly result: ApexResult,
    readonly code: string,
  ) {
    const detail = !result.compiled
      ? `did not compile at line ${result.line}, column ${result.column}: ${result.compileProblem}`
      : `threw: ${result.exceptionMessage}`;
    super(`apex (${purpose}) ${detail}`);
    this.name = "ApexFailedError";
  }
}

/** Turn the raw endpoint payload into `ApexResult`, defaulting nothing to "fine". */
export function toApexResult(raw: unknown): ApexResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    // Absent flags read as FAILURE, not success: a response shape we do not recognise must not
    // report that arbitrary code ran cleanly.
    compiled: r["compiled"] === true,
    success: r["success"] === true,
    compileProblem: (r["compileProblem"] as string | null) ?? null,
    line: typeof r["line"] === "number" ? r["line"] : -1,
    column: typeof r["column"] === "number" ? r["column"] : -1,
    exceptionMessage: (r["exceptionMessage"] as string | null) ?? null,
    exceptionStackTrace: (r["exceptionStackTrace"] as string | null) ?? null,
  };
}

/**
 * Escape a value for a single-quoted Apex string literal.
 *
 * Callers pass record ids, which are safe by shape — but the moment one passes a name or an
 * address, an unescaped quote becomes a syntax error at best and injected code at worst. There is
 * no "this input is trusted" in a helper that runs arbitrary code.
 */
export function apexString(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}
