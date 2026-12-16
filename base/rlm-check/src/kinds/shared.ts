// What the check kinds share. Like every file under `kinds/`, it may import only `kinds/`, `../soql-text`
// and `@rlm/contracts` — so a helper cannot become a route to an org either.

import type { CheckInput, CheckParam, CheckResult } from "@rlm/contracts";
import { soqlEscape } from "../soql-text";

/** A SOQL string literal, quoted and escaped. The only way a kind puts a value into a statement. */
export const lit = (value: string): string => `'${soqlEscape(value)}'`;

/** A text parameter that `readInput` already guaranteed. */
export function textOf(input: CheckInput, name: string): string {
  return String(input[name]);
}

// ── The namespace filter: three states, and "no namespace" is the SOQL null, not a text ──
//
// A component of a package does NOT carry the namespace in its name (measured: a flow's `ApiName`, a
// validation rule's `ValidationName`). So a name alone may match two components, and the caller needs a way
// to choose EITHER side — including the one that has no namespace, which no text value could express: any
// word might be somebody's namespace.

export const NAMESPACE_PARAMS: readonly CheckParam[] = [
  {
    name: "namespace",
    type: "text",
    required: false,
    meaning: "The package namespace of the component, when the name alone matches more than one.",
    shape: { is: "text" },
  },
  {
    name: "local-only",
    type: "true or false",
    required: false,
    meaning: "true: only the component that has no namespace. Cannot be combined with namespace.",
    shape: { is: "boolean" },
  },
];

export function namespaceProblems(input: CheckInput): readonly string[] {
  return input["namespace"] !== undefined && input["local-only"] === true
    ? ['"namespace" and "local-only" true cannot be given together — they choose different components']
    : [];
}

/** The WHERE fragment for the namespace filter. Empty when neither parameter was given. */
export function namespaceClause(input: CheckInput): string {
  if (input["local-only"] === true) return " AND NamespacePrefix = null";
  if (input["namespace"] !== undefined) return ` AND NamespacePrefix = ${lit(textOf(input, "namespace"))}`;
  return "";
}

/** The two fields that say where a component comes from. Both are nullable on every object that has them. */
export interface Origin {
  NamespacePrefix?: string | null;
  ManageableState?: string | null;
}

/**
 * A NEUTRAL note that repeats the org's own values and claims nothing about what they mean.
 *
 * The platform declares eight manageable states; this tool has seen two. Calling everything that is not
 * `unmanaged` "an installed package" would state, about some other org, a fact nobody measured.
 */
export function originNote(row: Origin): string | null {
  const state = row.ManageableState ?? null;
  const namespace = row.NamespacePrefix ?? null;
  if (state === "unmanaged" && namespace === null) return null;
  return `ManageableState: ${state ?? "not reported"}; namespace: ${namespace ?? "none"}`;
}

/**
 * Exactly one row, or the BLOCKED that says why not.
 *
 * Zero rows cannot tell "does not exist" from "this user may not see it" — the org answers both the same way
 * — so the reason says both rather than pick one.
 */
export function onlyRow<T extends Origin>(rows: readonly T[], what: string, absentAlso = ""): T | CheckResult {
  if (rows.length === 0) {
    return {
      verdict: "BLOCKED",
      reason: `${what} was not found — it does not exist${absentAlso}, or the running user may not see it`,
      notes: [],
    };
  }
  if (rows.length > 1) {
    const found = rows.map((r) => (r.NamespacePrefix ? `namespace ${r.NamespacePrefix}` : "no namespace")).join("; ");
    return {
      verdict: "BLOCKED",
      reason: `${rows.length} components match ${what} (${found}) — choose one with --namespace <name> or --local-only true`,
      notes: [],
    };
  }
  return rows[0] as T;
}

export const isResult = (v: unknown): v is CheckResult => typeof v === "object" && v !== null && "verdict" in v;

/** PASS or FAIL from a boolean state, in words a tester reads. */
export function activeVerdict(expectActive: boolean, isActive: boolean, notes: readonly string[]): CheckResult {
  const word = (b: boolean) => (b ? "active" : "inactive");
  return { verdict: isActive === expectActive ? "PASS" : "FAIL", expected: word(expectActive), actual: word(isActive), notes };
}
