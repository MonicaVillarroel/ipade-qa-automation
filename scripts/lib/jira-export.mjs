// ══════════════════════════════════════════════════════════════════════
// ── A Jira CSV export, read: one story, the list, what changed ────────
// ══════════════════════════════════════════════════════════════════════
//
// A project without a connection to its tracker still has the tracker's own export: Jira → Filters → the
// project's issues → Export → CSV (all fields). The file is put into `custom/<client>/project/jira/` (not in
// git: an export holds people's names and their comments) and the NEWEST one there is the source of stories.
//
// The CSV's shape, as Jira writes it: one row per issue; a field with several values repeats its column
// (`Comment`, `Comment`, …; `Inward issue link (Blocks)`, …); a value may hold line breaks and quotes, quoted
// the CSV way; the file may start with a byte-order mark. A comment is `date;author;text`.
//
// An export is a snapshot. Whoever quotes a status says the export's date.
//
// Plain ESM with no dependency: it is read before `npm ci`.

import * as nodeFs from "node:fs";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * RFC 4180, as Jira writes it: quoted fields, doubled quotes, line breaks inside a field, an optional BOM.
 * Strict: a quote may only open a field, and after the quote that closes it comes a comma or the end of the
 * row. Anything else is an error that names the row (the header is row 1); a lenient reader would join or drop
 * text there, and a story would be read with words it does not have.
 */
export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let closed = false; // the field was quoted and its closing quote was read
  const where = () => `row ${rows.length + 1}, field ${row.length + 1}`;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else field += c;
    } else if (c === ",") {
      row.push(field);
      field = "";
      closed = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      closed = false;
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else if (closed) throw new Error(`${where()}: text after a closing quote. The file is not a whole CSV export; nothing was read from it`);
    else if (c === '"') {
      if (field !== "") throw new Error(`${where()}: a quote inside a field that is not quoted. The file is not a whole CSV export; nothing was read from it`);
      quoted = true;
    } else field += c;
  }
  if (quoted) throw new Error("the export ends inside a quoted field: the file is cut off");
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const ONE = { key: "Issue key", type: "Issue Type", status: "Status", assignee: "Assignee", reporter: "Reporter", created: "Created", updated: "Updated", summary: "Summary", description: "Description", parent: "Parent summary" };
const AC = /^Custom field \(Acceptance Criteria\)$/i;
const LINK = /^(Inward|Outward) issue link \((.+)\)$/;

/** `date;author;text` → its parts; a comment in another shape is kept whole as text. */
export function commentParts(raw) {
  const m = /^([^;]{6,40});([^;]*);([\s\S]*)$/.exec(raw);
  return m ? { at: m[1].trim(), by: m[2].trim(), text: m[3].trim() } : { at: "", by: "", text: raw.trim() };
}

/** Every issue of an export, by key. A column that repeats gives a list; an empty value is left out. */
export function issuesOf(text) {
  const rows = parseCsv(text);
  const header = rows.shift();
  if (!header || !header.includes(ONE.key)) throw new Error(`this is not a Jira export: no "${ONE.key}" column. Export from Jira as CSV with all fields`);
  // A column that must stand once and stands twice would be read from its first place only: refused.
  for (const column of Object.values(ONE)) {
    const times = header.filter((h) => h === column).length;
    if (times > 1) throw new Error(`the column "${column}" stands ${times} times in the header: which one holds the value cannot be told. Export again from Jira as CSV with all fields`);
  }
  // Every row has the header's number of fields; a shorter or longer one has lost or gained a field somewhere.
  rows.forEach((r, i) => {
    if (r.length !== header.length) throw new Error(`row ${i + 2} has ${r.length} fields and the header has ${header.length}: the file is damaged or was edited; nothing was read from it`);
  });
  const at = (name) => header.indexOf(name);
  const all = (test) => header.map((h, i) => (test(h) ? i : -1)).filter((i) => i >= 0);
  const issues = new Map();
  for (const r of rows) {
    const key = (r[at(ONE.key)] ?? "").trim();
    if (!key) continue;
    const issue = {};
    for (const [field, column] of Object.entries(ONE)) issue[field] = at(column) >= 0 ? (r[at(column)] ?? "").trim() : "";
    issue.acceptance = all((h) => AC.test(h)).map((i) => (r[i] ?? "").trim()).filter(Boolean).join("\n\n");
    issue.comments = all((h) => h === "Comment").map((i) => r[i] ?? "").filter((c) => c.trim()).map(commentParts);
    issue.links = all((h) => LINK.test(h)).filter((i) => (r[i] ?? "").trim()).map((i) => ({ direction: LINK.exec(header[i])[1].toLowerCase(), kind: LINK.exec(header[i])[2], key: r[i].trim() }));
    issues.set(key, issue);
  }
  return issues;
}

/** Sort key of an export's file name: the date in front (`YYYY-MM-DD-…`), then a trailing number, then the name. */
function order(name) {
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(name);
  const n = /-(\d+)\.csv$/i.exec(name);
  return [d ? Number(d[1] + d[2] + d[3]) : 0, n ? Number(n[1]) : 0];
}

/** The exports of a folder, oldest first: by the date in the name, else by the file's own time. */
export function exportsIn(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.csv$/i.test(f))
    .map((name) => ({ name, path: join(dir, name), date: (/^(\d{4}-\d{2}-\d{2})/.exec(name) ?? [])[1] ?? new Date(statSync(join(dir, name)).mtimeMs).toISOString().slice(0, 10), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => order(a.name)[0] - order(b.name)[0] || order(a.name)[1] - order(b.name)[1] || a.mtime - b.mtime || a.name.localeCompare(b.name));
}

/** Whole days between an export's date and now. */
export const ageDays = (exp, now = Date.now()) => Math.max(0, Math.floor((now - Date.parse(`${exp.date}T00:00:00Z`)) / 86_400_000));

const numberOf = (key) => Number((/(\d+)$/.exec(key) ?? [0, 0])[1]);
const byKey = (a, b) => a.replace(/\d+$/, "").localeCompare(b.replace(/\d+$/, "")) || numberOf(a) - numberOf(b);

/** One story as text: what a test task reads. */
export function storyText(key, issue, exp) {
  const out = [`# ${key} — ${issue.summary}`, "", `Source: the Jira export ${exp.name} (of ${exp.date}). A snapshot: say its date when quoting a status.`, ""];
  for (const [label, v] of [["Type", issue.type], ["Status", issue.status], ["Assignee", issue.assignee || "unassigned"], ["Reporter", issue.reporter], ["Created", issue.created], ["Updated", issue.updated], ["Parent", issue.parent]]) if (v) out.push(`${label}: ${v}`);
  out.push("", "## Description", issue.description || "(empty)", "", "## Acceptance criteria", issue.acceptance || "(empty in the export)");
  if (issue.links.length) out.push("", "## Linked issues", ...issue.links.map((l) => `- ${l.kind} (${l.direction}): ${l.key}`));
  if (issue.comments.length) out.push("", `## Comments (${issue.comments.length})`, ...issue.comments.flatMap((c) => ["", c.at || c.by ? `### ${c.at}${c.by ? ` — ${c.by}` : ""}` : "### (no date in the export)", c.text]));
  return out.join("\n");
}

/** The list: key, type, status, assignee, summary; in the order of the keys. */
export function listText(issues) {
  return [...issues.keys()].sort(byKey).map((k) => {
    const i = issues.get(k);
    return [k, i.type, i.status, i.assignee || "unassigned", i.summary].join(" | ");
  });
}

/** What changed between two exports, as lines: new and gone issues, and per issue the fields that differ. */
export function diffText(older, newer) {
  const lines = [];
  for (const k of [...newer.keys()].sort(byKey)) {
    const a = older.get(k);
    const b = newer.get(k);
    if (!a) {
      lines.push(`+ ${k} is new: ${b.status} | ${b.summary}`);
      continue;
    }
    const changes = [];
    for (const f of ["status", "assignee", "summary"]) if (a[f] !== b[f]) changes.push(`${f}: ${a[f] || "(none)"} → ${b[f] || "(none)"}`);
    for (const [f, label] of [["description", "the description changed"], ["acceptance", "the acceptance criteria changed"]]) if (a[f] !== b[f]) changes.push(label);
    if (b.comments.length !== a.comments.length) changes.push(`comments: ${a.comments.length} → ${b.comments.length}`);
    else if (JSON.stringify(a.comments) !== JSON.stringify(b.comments)) changes.push("a comment was edited");
    if (JSON.stringify(a.links) !== JSON.stringify(b.links)) changes.push("the links changed");
    if (changes.length) lines.push(`~ ${k} | ${changes.join("; ")}`);
  }
  for (const k of [...older.keys()].sort(byKey)) if (!newer.has(k)) lines.push(`- ${k} is gone from the export: ${older.get(k).summary}`);
  return lines;
}

/** The folder a person's browser downloads into: `JIRA_DOWNLOADS`, else Downloads in the home folder. */
export const downloadsDir = (env = process.env, home = homedir()) => env.JIRA_DOWNLOADS || join(home, "Downloads");

/** The newest file in `from` that looks like a Jira export (its name holds "jira" and ends in .csv), or null. */
export function newestDownload(from) {
  if (!existsSync(from)) return null;
  const found = readdirSync(from)
    .filter((f) => /jira/i.test(f) && /\.csv$/i.test(f))
    .map((name) => ({ name, path: join(from, name), mtime: statSync(join(from, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return found[0] ?? null;
}

/**
 * Copy the newest download into the project's folder under a dated name (`YYYY-MM-DD-jira-<n>.csv`). The
 * download itself is never moved or deleted. A file that is not a whole Jira export, one that holds no issue,
 * or one whose bytes are already there, is refused before anything is written. The writing is publishExport's.
 * `fs` is the test's own door.
 */
export function takeExport({ from, into, today = new Date().toISOString().slice(0, 10), fs = nodeFs }) {
  const file = newestDownload(from);
  if (!file) throw new Error(`no Jira export in ${from}: export the project's issues from Jira as CSV (all fields); the file's name must hold "jira" and end in .csv. Another folder: JIRA_DOWNLOADS=<folder>`);
  const bytes = readFileSync(file.path);
  // Refuses a file that is not a whole export, before anything is written; and one with a header and no issue.
  if (issuesOf(bytes.toString("utf8")).size === 0) throw new Error(`${file.name} holds no issue (a header and nothing under it): it is not an export of the project. Nothing was copied`);
  const r = publishExport({ bytes, into, today, fs, what: file.name });
  return { name: r.name, from: file.path, previous: r.previous };
}

/**
 * Write the bytes of an export into the folder under a dated name (`YYYY-MM-DD-<label>-<n>.csv`), the way
 * takeExport does (below), and return its name and the newest export that was here before. Bytes equal to the
 * newest export are refused; bytes equal to an older one are published again, as the state the tracker is back in. Used by `take` (a browser download) and by `pull` (an export built from the tracker's API).
 *
 * Only a FINISHED file ever has an export's name. The bytes go to a temporary file in the same folder whose
 * name the readers do not take (it starts with a dot and does not end in .csv), all of them, and are flushed to
 * the disk and read back. Then the file is PUBLISHED by a hard link to the final name, which fails when the
 * name exists: so an export that is here is never written over, a reader never sees a part of one, and an
 * import that fails or is cut off leaves no export behind. The number is one past the highest of the day (a gap
 * is not filled, and the new file is the newest of the folder); when the name was taken in the meantime, the
 * next number is tried.
 */
export function publishExport({ bytes, into, today = new Date().toISOString().slice(0, 10), fs = nodeFs, label = "jira", what = "the export" }) {
  const have = exportsIn(into);
  // Only the CURRENT export is a duplicate. Bytes that equal an older one mean the tracker went back to that state:
  // they are published again, or the readers would go on taking the newer, now stale, export for the truth.
  const current = have[have.length - 1];
  if (current && readFileSync(current.path).equals(bytes)) throw new Error(`${what} is already here as ${current.name}: nothing was copied`);
  mkdirSync(into, { recursive: true });
  const tmp = join(into, `.jira-import-${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.part`);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx");
    for (let done = 0; done < bytes.length; ) {
      const n = fs.writeSync(fd, bytes, done, bytes.length - done);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`the write made no progress at byte ${done} of ${bytes.length}`);
      done += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (!readFileSync(tmp).equals(bytes)) throw new Error("the copy is not whole: nothing was published");
    const numbered = new RegExp(`^${today}-.*?-(\\d+)\\.csv$`, "i");
    let n = Math.max(0, ...have.map((e) => Number((numbered.exec(e.name) ?? [0, 0])[1]))) + 1;
    for (let tries = 0; tries < 1000; tries++, n++) {
      const name = `${today}-${label}-${n}.csv`;
      try {
        fs.linkSync(tmp, join(into, name)); // exclusive: fails when the name exists, and the file appears whole
      } catch (e) {
        if (e?.code === "EEXIST") continue;
        throw e;
      }
      return { name, previous: have[have.length - 1] ?? null };
    }
    throw new Error(`no free name for today's export in ${into}: nothing was copied`);
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {
      /* the first failure is the one reported */
    }
    nodeFs.rmSync(tmp, { force: true });
  }
}
