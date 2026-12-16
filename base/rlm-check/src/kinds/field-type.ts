// config.field-type — does this field exist with this data type?
//
// Measured (one org): `FieldDefinition.DataType` is DISPLAY text, with parameters where the type has them —
// `Text(40)`, `Currency(18, 0)`, `Lookup(Account)`, `Date/Time`. An absent field and an absent OBJECT both
// answer with zero rows and no error, so this check cannot tell them apart and says so.

import type { OrgCheck } from "@rlm/contracts";
import { isResult, lit, onlyRow, textOf, type Origin } from "./shared";

interface FieldRow extends Origin {
  DataType: string | null;
}

/** Trim, lower-case, drop every space: `Currency(18, 0)` → `currency(18,0)`. */
const normal = (text: string): string => text.toLowerCase().replace(/\s+/g, "");

/**
 * An expectation WITHOUT parentheses names the type alone and is compared with the org's text before its
 * first `(`. An expectation WITH parentheses is compared with the whole.
 */
export function typeMatches(expected: string, actual: string): boolean {
  const want = normal(expected);
  const got = normal(actual);
  return want.includes("(") ? want === got : want === (got.split("(")[0] ?? got);
}

export const fieldType: OrgCheck = {
  key: "config.field-type",
  what:
    "Does the field exist on the object with the expected data type? The type is compared as the org displays it, " +
    "ignoring case and spaces: `text` matches any text field, `text(40)` only a 40-character one; `lookup` matches " +
    "a lookup to anything, `lookup(account)` only a lookup to Account.",
  reads: [{ api: "data", object: "FieldDefinition" }],
  params: [
    { name: "object", type: "text", required: true, meaning: "The object's API name.", shape: { is: "text" } },
    { name: "field", type: "text", required: true, meaning: "The field's API name.", shape: { is: "text" } },
    {
      name: "expect-type",
      type: "text",
      required: true,
      meaning: "The data type expected, as the org displays it: text, text(40), currency(18,0), lookup(account), date/time.",
      shape: { is: "text" },
    },
  ],
  async run(reader, input) {
    const object = textOf(input, "object");
    const field = textOf(input, "field");
    const rows = await reader.query<FieldRow>(
      `SELECT QualifiedApiName, DataType FROM FieldDefinition ` +
        `WHERE EntityDefinition.QualifiedApiName = ${lit(object)} AND QualifiedApiName = ${lit(field)}`,
    );
    const row = onlyRow(rows, `the field ${object}.${field}`, ", or the object does not");
    if (isResult(row)) return row;
    const expected = textOf(input, "expect-type");
    const actual = row.DataType ?? "";
    if (actual === "") {
      return { verdict: "BLOCKED", reason: `the org returned no data type for ${object}.${field}`, notes: [] };
    }
    return { verdict: typeMatches(expected, actual) ? "PASS" : "FAIL", expected, actual, notes: [] };
  },
};
