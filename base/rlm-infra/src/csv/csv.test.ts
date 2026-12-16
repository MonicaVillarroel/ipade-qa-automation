import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseCsv } from "./index";

test("csv — header-keyed rows, values always strings", () => {
  const rows = parseCsv("Name,ServicePostalCode\nExample HQ,00000");
  assert.deepEqual(rows, [{ Name: "Example HQ", ServicePostalCode: "00000" }]);
  // A postal code is not a number. Inferring types is how 85004 stops being 85004.
  assert.equal(typeof rows[0]!["ServicePostalCode"], "string");
});

// The first thing a real address does is contain a comma.
test("csv — a quoted field keeps its commas, and \"\" is an escaped quote", () => {
  const rows = parseCsv('Name,ServiceStreet\n"HQ, main","100 Example Street, Suite 200"');
  assert.equal(rows[0]!["Name"], "HQ, main");
  assert.equal(rows[0]!["ServiceStreet"], "100 Example Street, Suite 200");
  assert.equal(parseCsv('A\n"say ""hi"""')[0]!["A"], 'say "hi"');
});

// THE DECISION WORTH TESTING. A tolerant parser pads the row and the city lands under
// ServicePostalCode — data that looks valid, uploads, and fails three steps later.
test("csv — a row with the wrong column count THROWS, naming the row and the header", () => {
  assert.throws(
    () => parseCsv("Name,City,Zip\nHQ,Tempe", "locations_3.csv"),
    /locations_3\.csv row 2: 2 field\(s\) but the header has 3 \(Name, City, Zip\)/,
  );
  assert.throws(() => parseCsv("Name,City\nHQ,Tempe,AZ"), /3 field\(s\) but the header has 2/);
});

test("csv — CRLF, blank lines and a trailing newline are all tolerated", () => {
  const rows = parseCsv("Name,City\r\nHQ,Tempe\r\n\r\nOffice,Phoenix\r\n");
  assert.deepEqual(rows.map((r) => r["City"]), ["Tempe", "Phoenix"]);
});

// A CSV exported from Excel carries a BOM, and `﻿Name` matches no field name at all.
test("csv — a BOM is stripped so the first header is usable", () => {
  const rows = parseCsv("﻿Name,City\nHQ,Tempe");
  assert.equal(rows[0]!["Name"], "HQ");
  assert.equal(Object.keys(rows[0]!)[0], "Name");
});

test("csv — empty input is no rows, not an error", () => {
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv("\n \n"), []);
});

test("csv — a header-only file yields no rows", () => {
  assert.deepEqual(parseCsv("Name,City"), []);
});

// An unclosed quote returned its text as a value, and a repeated header overwrote a column — both
// read as valid data.
test("parseCsv — an unclosed quote is refused, naming the row", () => {
  assert.throws(() => parseCsv('Name,ServiceStreet\nsite,"unfinished\n', "fixture.csv"), /fixture\.csv row 2: a quote is opened and never closed/);
});

test("parseCsv — a refusal names the line IN THE FILE, blank lines and CRLF included", () => {
  // Blank lines are skipped; the number in the message must not be.
  assert.throws(() => parseCsv('Name\n\n"unfinished', "f.csv"), /f\.csv row 3: a quote is opened/);
  assert.throws(() => parseCsv('\n\nName\nok\n\n\n"unfinished\n', "f.csv"), /f\.csv row 7: a quote is opened/);
  assert.throws(() => parseCsv('Name\r\n\r\nok\r\n"unfinished\r\n', "f.csv"), /f\.csv row 4: a quote is opened/);
  assert.throws(() => parseCsv('\n"Name\n', "f.csv"), /f\.csv header \(line 2\): a quote is opened/);
  assert.throws(() => parseCsv("A,B\n\n1\n", "f.csv"), /f\.csv row 3: 1 field\(s\) but the header has 2/);
  // The control: with no blank line the number is what it always was.
  assert.throws(() => parseCsv('Name\nok\n"unfinished', "f.csv"), /f\.csv row 3: a quote is opened/);
});

test("parseCsv — a repeated header is refused instead of overwriting a column", () => {
  assert.throws(() => parseCsv("Name,City,Name\na,b,c\n", "fixture.csv"), /column "Name" appears more than once/);
});

test("parseCsv — a properly quoted comma still parses (the positive control)", () => {
  assert.deepEqual(parseCsv('Name,Street\nsite,"1 Way, Suite 2"\n'), [{ Name: "site", Street: "1 Way, Suite 2" }]);
});
