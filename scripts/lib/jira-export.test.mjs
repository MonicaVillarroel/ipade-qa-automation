// The Jira export reader, on a small synthetic export: line breaks and quotes inside a field, a column that
// repeats, links, a byte-order mark. No real issue stands here.

import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as nodeFs from "node:fs";
import { commentParts, diffText, exportsIn, issuesOf, listText, newestDownload, parseCsv, publishExport, storyText, takeExport } from "./jira-export.mjs";

const HEADER = "Summary,Issue key,Issue Type,Status,Assignee,Description,Custom field (Acceptance Criteria),Comment,Comment,Inward issue link (Blocks),Outward issue link (Relates)";
const q = (s) => `"${s.replace(/"/g, '""')}"`;
const row = (cells) => cells.map((c) => (/[",\n]/.test(c) ? q(c) : c)).join(",");
const EXPORT = (over = {}) =>
  "﻿" +
  [
    HEADER,
    row(["A seller finds a product, by its name", "ABC-12", "Story", over.status ?? "In Progress", "Person One", 'Line one.\nLine two says "quoted", with a comma.', "AC1: the product is found.\nAC2: an inactive product is not offered.", "09/Dec/26 10:15 AM;person.two;First comment,\nwith a second line", over.second ?? '10/Dec/26 9:00 AM;person.one;He said "yes"', "ABC-7", "ABC-30"]),
    row(["Another story", "ABC-7", "Story", "Done", "", "Short.", "", "", "", "", ""]),
    ...(over.extra ? [row(["A new one", "ABC-31", "Bug", "To Do", "", "", "", "", "", "", ""])] : []),
  ].join("\r\n") +
  "\r\n";

test("a field with line breaks, commas and doubled quotes is one field; the byte-order mark is not part of the header", () => {
  const rows = parseCsv(EXPORT());
  assert.equal(rows.length, 3);
  assert.equal(rows[0][0], "Summary");
  assert.equal(rows[1][5], 'Line one.\nLine two says "quoted", with a comma.');
  assert.equal(rows[1].length, 11);
  assert.throws(() => parseCsv('a,b\n"cut off'), /cut off/);
});

test("one story: its fields, both comments with their dates, both links", () => {
  const issue = issuesOf(EXPORT()).get("ABC-12");
  assert.equal(issue.summary, "A seller finds a product, by its name");
  assert.equal(issue.status, "In Progress");
  assert.equal(issue.acceptance, "AC1: the product is found.\nAC2: an inactive product is not offered.");
  assert.deepEqual(issue.comments, [
    { at: "09/Dec/26 10:15 AM", by: "person.two", text: "First comment,\nwith a second line" },
    { at: "10/Dec/26 9:00 AM", by: "person.one", text: 'He said "yes"' },
  ]);
  assert.deepEqual(issue.links, [{ direction: "inward", kind: "Blocks", key: "ABC-7" }, { direction: "outward", kind: "Relates", key: "ABC-30" }]);
  const text = storyText("ABC-12", issue, { name: "2026-12-10-jira-1.csv", date: "2026-12-10" });
  for (const part of ["# ABC-12 — A seller finds", "the Jira export 2026-12-10-jira-1.csv (of 2026-12-10)", "Status: In Progress", "## Acceptance criteria\nAC1:", "- Blocks (inward): ABC-7", "## Comments (2)", "### 09/Dec/26 10:15 AM — person.two"]) assert.ok(text.includes(part), part);
  // An issue with nothing in a repeated column has an empty list, and an empty assignee is said.
  assert.deepEqual(issuesOf(EXPORT()).get("ABC-7").comments, []);
  assert.deepEqual(listText(issuesOf(EXPORT())), ["ABC-7 | Story | Done | unassigned | Another story", "ABC-12 | Story | In Progress | Person One | A seller finds a product, by its name"]);
  assert.deepEqual(commentParts("no semicolons here"), { at: "", by: "", text: "no semicolons here" });
});

test("a file that is not a Jira export is refused by name", () => {
  assert.throws(() => issuesOf("Name,Amount\nx,1\n"), /not a Jira export: no "Issue key" column/);
});

test("what changed between two exports: a status, an edited comment, a new issue, a gone one", () => {
  const older = issuesOf(EXPORT());
  const newer = issuesOf(EXPORT({ status: "Done", second: "10/Dec/26 9:00 AM;person.one;He said no", extra: true }).replace(/^.*ABC-7,Story.*\r\n/m, ""));
  assert.deepEqual(diffText(older, newer), ["~ ABC-12 | status: In Progress → Done; a comment was edited", "+ ABC-31 is new: To Do | A new one", "- ABC-7 is gone from the export: Another story"]);
  assert.deepEqual(diffText(older, issuesOf(EXPORT())), []);
});

test("the newest export of a folder is the one with the latest date in its name, then the highest number", () => {
  const dir = mkdtempSync(join(tmpdir(), "jira-dir-"));
  try {
    for (const n of ["2026-12-01-jira-1.csv", "2026-12-09-jira-2.csv", "2026-12-09-jira-10.csv", "notes.txt"]) writeFileSync(join(dir, n), EXPORT());
    assert.deepEqual(exportsIn(dir).map((e) => e.name), ["2026-12-01-jira-1.csv", "2026-12-09-jira-2.csv", "2026-12-09-jira-10.csv"]);
    assert.equal(exportsIn(dir).at(-1).date, "2026-12-09");
    assert.deepEqual(exportsIn(join(dir, "none")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("take: the newest download is copied under a dated name, the download stays, the same bytes are not taken twice", () => {
  const root = mkdtempSync(join(tmpdir(), "jira-take-"));
  try {
    const from = join(root, "Downloads");
    const into = join(root, "project", "jira");
    mkdirSync(from);
    writeFileSync(join(from, "Project Jira (3).csv"), EXPORT());
    writeFileSync(join(from, "Project Jira (4).csv"), EXPORT({ status: "Done" }));
    writeFileSync(join(from, "prices.csv"), "Name,Amount\nx,1\n");
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(from, "Project Jira (3).csv"), old, old);
    assert.equal(newestDownload(from).name, "Project Jira (4).csv");
    const first = takeExport({ from, into, today: "2026-12-09" });
    assert.equal(first.name, "2026-12-09-jira-1.csv");
    assert.equal(first.previous, null);
    assert.ok(existsSync(join(from, "Project Jira (4).csv")), "the download is never moved or deleted");
    assert.equal(readFileSync(join(into, first.name), "utf8"), EXPORT({ status: "Done" }));
    assert.throws(() => takeExport({ from, into, today: "2026-12-09" }), /already here as 2026-12-09-jira-1\.csv/);
    // A newer download on the same day gets the next number.
    writeFileSync(join(from, "Project Jira (5).csv"), EXPORT({ extra: true }));
    const second = takeExport({ from, into, today: "2026-12-09" });
    assert.equal(second.name, "2026-12-09-jira-2.csv");
    assert.equal(second.previous.name, "2026-12-09-jira-1.csv");
    // A CSV whose name says jira and whose content is not an export is refused, and nothing is written.
    writeFileSync(join(from, "jira-notes.csv"), "Name,Amount\nx,1\n");
    assert.throws(() => takeExport({ from, into, today: "2026-12-10" }), /not a Jira export/);
    assert.equal(exportsIn(into).length, 2);
    assert.throws(() => takeExport({ from: join(root, "nowhere"), into }), /no Jira export in/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── An import never writes over an export that is here ─────────────────────────────────────────────────────────

function takeDirs() {
  const root = mkdtempSync(join(tmpdir(), "jira-take-"));
  const from = join(root, "Downloads");
  const into = join(root, "jira");
  mkdirSync(from);
  mkdirSync(into);
  return { root, from, into };
}

test("take with numbered gaps: the new export gets an unused number, the file numbered 3 is left as it was, and 'previous' is another file", () => {
  const { root, from, into } = takeDirs();
  writeFileSync(join(into, "2026-12-09-jira-1.csv"), EXPORT({ status: "To Do" }));
  writeFileSync(join(into, "2026-12-09-jira-3.csv"), EXPORT({ status: "In Progress" }));
  const third = readFileSync(join(into, "2026-12-09-jira-3.csv"), "utf8");
  writeFileSync(join(from, "Jira export.csv"), EXPORT({ status: "Done" }));
  const r = takeExport({ from, into, today: "2026-12-09" });
  assert.equal(r.name, "2026-12-09-jira-4.csv");
  assert.equal(readFileSync(join(into, "2026-12-09-jira-3.csv"), "utf8"), third, "the export numbered 3 was not replaced");
  assert.equal(r.previous.name, "2026-12-09-jira-3.csv");
  assert.notEqual(r.previous.name, r.name);
  // The newest of the folder is now the new one, so the comparison is new against previous.
  assert.equal(exportsIn(into).at(-1).name, r.name);
  rmSync(root, { recursive: true, force: true });
});

test("take while another import lands on the same name: published exclusively, so the other's file stays and this one takes the next number", () => {
  const { root, from, into } = takeDirs();
  writeFileSync(join(from, "Jira export.csv"), EXPORT({ status: "Done" }));
  let rival = true;
  const fs = {
    ...nodeFs,
    linkSync: (tmp, path) => {
      if (rival) {
        rival = false;
        writeFileSync(path, "the other import's file"); // lands between the choice of the name and the publication
      }
      nodeFs.linkSync(tmp, path);
    },
  };
  const r = takeExport({ from, into, today: "2026-12-09", fs });
  assert.equal(r.name, "2026-12-09-jira-2.csv");
  assert.equal(readFileSync(join(into, "2026-12-09-jira-1.csv"), "utf8"), "the other import's file");
  assert.equal(readFileSync(join(into, r.name), "utf8"), EXPORT({ status: "Done" }));
  assert.deepEqual(nodeFs.readdirSync(into).filter((f) => !f.endsWith(".csv") && f !== "README.md"), [], "no unfinished file is left");
  rmSync(root, { recursive: true, force: true });
});

test("an import that fails half-way (disk full) leaves no selectable export and no unfinished file", () => {
  const { root, from, into } = takeDirs();
  writeFileSync(join(into, "2026-12-08-jira-1.csv"), EXPORT({ status: "To Do" }));
  writeFileSync(join(from, "Jira export.csv"), EXPORT({ status: "Done" }));
  let wrote = 0;
  const full = { ...nodeFs, writeSync: (fd, buf, off = 0, len = buf.length - off) => (wrote++ ? (() => { throw Object.assign(new Error("(test) ENOSPC"), { code: "ENOSPC" }); })() : nodeFs.writeSync(fd, buf, off, Math.min(9, len))) };
  assert.throws(() => takeExport({ from, into, today: "2026-12-09", fs: full }), /ENOSPC/);
  assert.deepEqual(exportsIn(into).map((e) => e.name), ["2026-12-08-jira-1.csv"], "the newest export is still yesterday's");
  assert.deepEqual(nodeFs.readdirSync(into), ["2026-12-08-jira-1.csv"]);
  rmSync(root, { recursive: true, force: true });
});

test("a reader that looks while an import is being written sees the earlier exports only, never a part of the new one", () => {
  const { root, from, into } = takeDirs();
  writeFileSync(join(into, "2026-12-08-jira-1.csv"), EXPORT({ status: "To Do" }));
  writeFileSync(join(from, "Jira export.csv"), EXPORT({ status: "Done" }));
  const seen = [];
  const look = () => seen.push(exportsIn(into).map((e) => `${e.name}:${readFileSync(e.path, "utf8").length}`).join(","));
  const fs = { ...nodeFs, writeSync: (...a) => (look(), nodeFs.writeSync(...a)), fsyncSync: (fd) => (look(), nodeFs.fsyncSync(fd)) };
  const r = takeExport({ from, into, today: "2026-12-09", fs });
  assert.ok(seen.length >= 2);
  for (const s of seen) assert.equal(s, `2026-12-08-jira-1.csv:${EXPORT({ status: "To Do" }).length}`);
  // Published whole, in one step.
  assert.equal(readFileSync(join(into, r.name), "utf8"), EXPORT({ status: "Done" }));
  rmSync(root, { recursive: true, force: true });
});

test("a file with a header and no issue is not an export: refused, nothing is copied", () => {
  const { root, from, into } = takeDirs();
  writeFileSync(join(from, "Jira empty.csv"), "Issue key,Summary,Status\n");
  assert.throws(() => takeExport({ from, into, today: "2026-12-09" }), /holds no issue/);
  writeFileSync(join(from, "Jira empty.csv"), "Issue key\n");
  assert.throws(() => takeExport({ from, into, today: "2026-12-09" }), /holds no issue/);
  assert.deepEqual(nodeFs.readdirSync(into), []);
  rmSync(root, { recursive: true, force: true });
});

// ── A malformed file is refused whole, and the row is named ────────────────────────────────────────────────────

test("strict CSV: text after a closing quote, a quote inside a bare field, a short row, a long row are errors that name the row", () => {
  assert.throws(() => parseCsv('a,b\n"first"second,x\n'), /row 2[\s\S]*after a closing quote/);
  assert.throws(() => parseCsv('a,b\nx,se"cond\n'), /row 2[\s\S]*quote/);
  const H = "Issue key,Summary,Status";
  assert.throws(() => issuesOf(`${H}\nABC-1,one,To Do,extra\n`), /row 2 has 4 fields[\s\S]*header has 3/);
  assert.throws(() => issuesOf(`${H}\nABC-1,one,To Do\nonly,two\n`), /row 3 has 2 fields/);
  // A properly quoted multi-line field still counts as one row.
  assert.doesNotThrow(() => issuesOf(EXPORT()));
  assert.equal(issuesOf(`${H}\nABC-1,"line one\nline two",To Do\n`).get("ABC-1").summary, "line one\nline two");
});

test("strict CSV: a column that must stand once and stands twice is refused, by name", () => {
  assert.throws(() => issuesOf("Issue key,Summary,Status,Summary\nABC-1,one,To Do,another\n"), /"Summary" stands 2 times/);
  // Columns that may repeat (comments) still do.
  assert.equal(issuesOf("Issue key,Comment,Comment\nABC-1,a,b\n").get("ABC-1").comments.length, 2);
});

test("nothing is imported from a file that fails", () => {
  const { root, from, into } = takeDirs();
  writeFileSync(join(from, "Jira bad.csv"), 'Issue key,Summary\nABC-1,"first"second\n');
  assert.throws(() => takeExport({ from, into, today: "2026-12-09" }), /row 2/);
  assert.deepEqual(exportsIn(into), []);
  rmSync(root, { recursive: true, force: true });
});

test("the tracker back in an older state: its bytes are published again as the newest export, only the current one is a duplicate", () => {
  const dir = mkdtempSync(join(tmpdir(), "jira-back-"));
  const into = join(dir, "exports");
  const A = Buffer.from(EXPORT({ status: "Open" }));
  const B = Buffer.from(EXPORT({ status: "Done" }));
  try {
    assert.equal(publishExport({ bytes: A, into, today: "2026-12-10" }).name, "2026-12-10-jira-1.csv");
    assert.equal(publishExport({ bytes: B, into, today: "2026-12-11" }).name, "2026-12-11-jira-1.csv");
    assert.throws(() => publishExport({ bytes: B, into, today: "2026-12-12" }), /already here as 2026-12-11-jira-1\.csv/);
    // Jira returns exactly to A: it must become the current export, or readers keep reporting B
    const back = publishExport({ bytes: A, into, today: "2026-12-12" });
    assert.equal(back.name, "2026-12-12-jira-1.csv");
    assert.equal(back.previous.name, "2026-12-11-jira-1.csv");
    assert.equal(exportsIn(into).at(-1).name, "2026-12-12-jira-1.csv");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
