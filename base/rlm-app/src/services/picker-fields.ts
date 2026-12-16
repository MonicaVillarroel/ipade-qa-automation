// ══════════════════════════════════════════════════════════
// ── The engagement's extra picker fields — which org fields the product picker shows and filters on ──
// ══════════════════════════════════════════════════════════
//
// A product picker that serves only the platform's own fields misses what a client's sellers actually
// choose by: a sell-lifecycle flag, a price type, a cost, a floor price on the entry. Those are CUSTOM
// fields, named with the client's prefix, so the base must not name them. The engagement names them in
// `picker-fields.json` at its root; the base serves whichever fields that file lists, with the label it
// gives, and nothing when the file is absent or empty. The picker then works on the platform's fields
// alone.
//
// File shape (every key optional):
//   { "product":        [{ "field": "<Product2 field>",       "label": "<shown>", "filter": true }],
//     "pricebookEntry": [{ "field": "<PricebookEntry field>", "label": "<shown>" }] }
//
// `filter: true` makes the picker offer the field's distinct values as a quick filter; without it the field
// is a column only. A field the capture does not hold is served as null, the same rule as everywhere else.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PickerField {
  field: string;
  label: string;
  filter: boolean;
}

export interface PickerFields {
  product: PickerField[];
  pricebookEntry: PickerField[];
  /** Entries refused, each with why — said rather than dropped silently. */
  problems: string[];
  /** Where the list was read from, or why there is none. */
  source: string;
}

export const PICKER_FIELDS_FILE = "picker-fields.json";

/** An API field name, optionally one relationship hop (`Parent.Field`): nothing that could reach a path or markup. */
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)?$/;

/** Pure: the parsed file's content into the two lists, refusing a malformed entry by name. */
export function parsePickerFields(raw: unknown, source = PICKER_FIELDS_FILE): PickerFields {
  const out: PickerFields = { product: [], pricebookEntry: [], problems: [], source };
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    out.problems.push(`${source} must hold an object with "product" and/or "pricebookEntry" lists`);
    return out;
  }
  const obj = raw as Record<string, unknown>;
  for (const side of ["product", "pricebookEntry"] as const) {
    const list = obj[side];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      out.problems.push(`"${side}" must be a list`);
      continue;
    }
    const seen = new Set<string>();
    list.forEach((entry, i) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const field = typeof e["field"] === "string" ? e["field"].trim() : "";
      if (!FIELD_NAME.test(field)) {
        out.problems.push(`"${side}"[${i}]: "field" must be an API field name, not ${JSON.stringify(e["field"])}`);
        return;
      }
      if (seen.has(field)) {
        out.problems.push(`"${side}"[${i}]: ${field} is listed twice`);
        return;
      }
      seen.add(field);
      const label = typeof e["label"] === "string" && e["label"].trim() ? e["label"].trim() : field;
      out[side].push({ field, label, filter: e["filter"] === true });
    });
  }
  return out;
}

/** The engagement's list, read from its root. Absent file → empty lists; a broken file → empty lists and the reason. */
export function readPickerFields(engagementRoot: string): PickerFields {
  const file = join(engagementRoot, PICKER_FIELDS_FILE);
  if (!existsSync(file)) {
    return { product: [], pricebookEntry: [], problems: [], source: `no ${PICKER_FIELDS_FILE} in the engagement` };
  }
  try {
    return parsePickerFields(JSON.parse(readFileSync(file, "utf-8")), PICKER_FIELDS_FILE);
  } catch (e) {
    return { product: [], pricebookEntry: [], problems: [`${PICKER_FIELDS_FILE}: ${(e as Error).message}`], source: PICKER_FIELDS_FILE };
  }
}
