// ══════════════════════════════════════════════════════════
// ── CSV — small, strict, and loud about a bad row ──────────
// ══════════════════════════════════════════════════════════
//
// Engagement fixtures arrive as CSV (location lists, seed data). Nothing in this repo parsed one,
// and nothing in the prior art did either — checked before writing it.
//
// Zero dependencies, like everything else here, and deliberately NOT a general CSV library:
//
//   · quoted fields ARE handled, because an address is the first thing that contains a comma —
//     `"100 Example Street, Suite 200"` must stay one field;
//   · a row whose column count differs from the header THROWS. This is the decision worth
//     stating: a tolerant parser pads or truncates, and the result is a row whose city ends up
//     in the postal-code field. It looks like data. It uploads. The failure appears three steps
//     later as an address that will not validate, and nothing points back to the file.
//   · a BOM is stripped — a CSV exported from Excel carries one, and a header called
//     `﻿Name` silently matches nothing.
//
// Values are returned as STRINGS, always. Inferring types is how a postal code becomes a number
// and `85004` turns into `85004` in one org and `8.5004e4` in another.

import { existsSync, readFileSync } from "node:fs";

/** One row, header-keyed. Every value is a string; empty cells are `""`. */
export type CsvRow = Record<string, string>;

/**
 * Split one CSV line, honouring `"quoted, fields"` and `""` as an escaped quote. Returns `null` when a quote
 * opened on this line never closes — this parser keeps one record per line, so an unclosed quote is either a
 * malformed file or a multi-line field it does not support, and either way the value it would return is wrong.
 */
function splitLine(line: string): string[] | null {
  const out: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      out.push(field);
      field = "";
    } else {
      field += c;
    }
  }
  if (inQuotes) return null;
  out.push(field);
  return out;
}

/**
 * Parse CSV text into header-keyed rows. `label` names the source in any error — a message
 * saying "row 7" is only actionable when it also says which file.
 */
export function parseCsv(text: string, label = "csv"): CsvRow[] {
  const clean = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  // Blank lines are skipped, and each kept line remembers its number IN THE FILE: a message that counts only
  // the kept lines sends the reader to the wrong line as soon as one blank line precedes the fault.
  const lines: string[] = [];
  const lineNo: number[] = [];
  clean.split("\n").forEach((l, n) => {
    if (l.trim().length === 0) return;
    lines.push(l);
    lineNo.push(n + 1);
  });
  if (!lines.length) return [];

  // An unclosed quote used to return its text as an ordinary value (`site,"unfinished` → ServiceStreet =
  // "unfinished"), and a repeated header let the later column overwrite the earlier one in the row object.
  // Both read as valid data; both are refused, naming the file and the line.
  const headerCells = splitLine(lines[0]!);
  if (!headerCells) throw new Error(`${label} header (line ${lineNo[0]}): a quote is opened and never closed`);
  const header = headerCells.map((h) => h.trim());
  const dup = header.find((h, i) => header.indexOf(h) !== i);
  if (dup !== undefined) {
    throw new Error(`${label} header: column "${dup}" appears more than once — the later one would silently overwrite the earlier`);
  }
  const rows: CsvRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitLine(lines[i]!);
    if (!cells) {
      throw new Error(
        `${label} row ${lineNo[i]}: a quote is opened and never closed — a malformed row, or a multi-line field this ` +
          "reader does not support. Refusing rather than reading a half-field as a value.",
      );
    }
    if (cells.length !== header.length) {
      throw new Error(
        `${label} row ${lineNo[i]}: ${cells.length} field(s) but the header has ${header.length} ` +
          `(${header.join(", ")}). Refusing to guess which column is missing — a padded row puts ` +
          "one field's value under another field's name, which reads as valid data.",
      );
    }
    const row: CsvRow = {};
    header.forEach((h, n) => (row[h] = cells[n]!.trim()));
    rows.push(row);
  }
  return rows;
}

/** Read and parse a CSV file. Missing file names the path — it is normally a fixture typo. */
export function readCsvFile(path: string): CsvRow[] {
  if (!existsSync(path)) throw new Error(`csv not found: ${path}`);
  return parseCsv(readFileSync(path, "utf-8"), path);
}
