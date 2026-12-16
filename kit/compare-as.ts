// How a value is compared when the org and the capture word it differently (2026-12-04, after the first universal
// scenario): an attribute of data type Number, Currency or Percent is a number kept as text ("1.50" in the capture,
// "1.5" on the line). The plan, the stage checks and the required assertions' evidence convert alike, through this one
// function, so that a row judged as a number can also be required as one.
//
// The conversion never invents a value: text that is not a number stays the text it was (and then differs from a
// number, which is the honest FAIL); null stays null.

/** How a value is compared: as a number, or as text. */
export type CompareAs = "number" | "text";
export const COMPARE_AS: readonly CompareAs[] = ["number", "text"];

/** Attribute data types (AttributeDefinition.DataType) whose values are numbers kept as text. */
export const NUMERIC_DATA_TYPES: readonly string[] = ["Number", "Currency", "Percent", "Decimal", "Double", "Integer"];

/** How a value of this data type is compared: number for the numeric types, text for any other (and for none). */
export const compareAsOf = (dataType: string | null | undefined): CompareAs => (dataType && NUMERIC_DATA_TYPES.includes(dataType) ? "number" : "text");

/**
 * The value as it is compared. `number`: a number stays; text that reads as a finite number becomes it; anything
 * else is returned unchanged. `text`: a number or a boolean becomes its text; text stays. `null` and `undefined` stay.
 */
export function typedValue(v: unknown, as: CompareAs): unknown {
  if (v === null || v === undefined) return v;
  if (as === "number") {
    if (typeof v === "number") return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
    return v;
  }
  return typeof v === "number" || typeof v === "boolean" ? String(v) : v;
}
