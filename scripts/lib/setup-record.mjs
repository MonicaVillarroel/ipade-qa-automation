// ══════════════════════════════════════════════════════════════════════
// ── Atomic writes, and the set-up record that depends on them ─────────
// ══════════════════════════════════════════════════════════════════════
//
// Set-up is resumed from files: the client's `engagement.json`, and `custom/<client>/state/setup.json`, which
// holds what was MEASURED of the org, the person's answer about test records, that write:verify passed, and
// whether an adoption was started and finished. A file written in place and cut off half-way is a truncated
// file: the next run then either fails on it or, worse, reads "nothing recorded" and asks a person again what
// they already declined.
//
// So every such file is written through ONE function: the text goes to a temporary file in the same folder,
// ALL of it (a write may take fewer bytes than it was given and say so; the loop goes on until none are left),
// the temporary file is read back and compared (its length, its bytes, and for JSON that it parses), it is
// flushed to the disk, and only then takes the real name by a rename. Whatever fails, the original is still
// there, whole. The record also has a SHAPE (`recordProblem`): a road that is not one of the three, a date that
// is not a date, a milestone of the wrong type make it unreadable, on reading and before writing alike.
// And the record is read through ONE function that tells three cases apart: absent, readable, UNREADABLE. An
// unreadable record is reported and nothing is decided from it; it is never taken for an empty one.
//
// Plain ESM with no dependency: it runs before `npm ci`. `setup-record.d.mts` gives the types.

import * as nodeFs from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Write `text` to `file` so that the file is either the old one or the new one, never a part of either.
 * `fs` is the test's own door (a file system that fails at a chosen call).
 */
export function writeFileAtomic(file, text, fs = nodeFs, { json = false } = {}) {
  const dir = dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`);
  let fd;
  try {
    const bytes = Buffer.from(String(text), "utf8");
    fd = fs.openSync(tmp, "wx");
    // The whole buffer: a write returns how many bytes it took, which may be fewer than it was given.
    for (let done = 0; done < bytes.length; ) {
      const n = fs.writeSync(fd, bytes, done, bytes.length - done);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`the write to ${basename(tmp)} made no progress at byte ${done} of ${bytes.length}`);
      done += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // Read back what is on the disk before it takes the real name: its length, its bytes, and that JSON parses.
    const back = nodeFs.readFileSync(tmp);
    if (back.length !== bytes.length || !back.equals(bytes)) throw new Error(`the temporary file is not whole (length ${back.length}, expected ${bytes.length}): ${basename(file)} was left as it was`);
    if (json) JSON.parse(back.toString("utf8"));
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } catch {
      /* the first failure is the one reported */
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* a left-over temporary file harms nothing: it is never read */
    }
    throw e;
  }
}

/** The same, for a JSON document. */
export function writeJsonAtomic(file, doc, fs = nodeFs) {
  writeFileAtomic(file, JSON.stringify(doc, null, 2) + "\n", fs, { json: true });
}

/** The person's answer about test records: yes, no, or not answered yet (asked again; never inferred from a config). */
export const ROADS = ["write", "read-only", "pending"];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})$/;
const isDate = (v) => typeof v === "string" && ISO.test(v) && Number.isFinite(Date.parse(v));
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** Why one org's part of the record is not usable, or null. Unknown keys are left alone; known ones have a shape. */
export function orgRecordProblem(name, r) {
  if (!isObject(r)) return `the record of "${name}" is not an object`;
  if (r.road !== undefined && !ROADS.includes(r.road)) return `the record of "${name}" has a road that is none of ${ROADS.join(", ")}`;
  for (const k of ["roadAt", "writeVerifiedAt"]) if (r[k] !== undefined && r[k] !== null && !isDate(r[k])) return `the record of "${name}" has "${k}" that is not a date and time`;
  if (r.adoption !== undefined && r.adoption !== null) {
    if (!isObject(r.adoption) || !isDate(r.adoption.startedAt)) return `the record of "${name}" has an adoption without the time it was started`;
    if (r.adoption.completedAt !== undefined && !isDate(r.adoption.completedAt)) return `the record of "${name}" has an adoption whose completion is not a date and time`;
  }
  if (r.class !== undefined && r.class !== null) {
    const c = r.class;
    if (!isObject(c) || typeof c.isSandbox !== "boolean") return `the record of "${name}" has a class that does not say whether the org is a sandbox`;
    if (c.at !== undefined && !isDate(c.at)) return `the record of "${name}" has a class measured at something that is not a date and time`;
    if (c.orgId !== undefined && typeof c.orgId !== "string") return `the record of "${name}" has a class whose org Id is not text`;
    if (c.organizationType !== undefined && typeof c.organizationType !== "string") return `the record of "${name}" has a class whose organization type is not text`;
    if (c.trialExpirationDate !== undefined && c.trialExpirationDate !== null && typeof c.trialExpirationDate !== "string") return `the record of "${name}" has a class whose trial expiry is not text`;
  }
  return null;
}

/** Why a whole record document is not usable, or null. */
export function recordProblem(doc) {
  if (!isObject(doc)) return "it does not hold a JSON object";
  if (doc.orgs === undefined) return null;
  if (!isObject(doc.orgs)) return 'its "orgs" is not an object';
  for (const [name, r] of Object.entries(doc.orgs)) {
    const no = orgRecordProblem(name, r);
    if (no) return no;
  }
  return null;
}

/** Where a client's set-up record is. */
export function setupRecordFile(root, client) {
  return join(root, "custom", client, "state", "setup.json");
}

/**
 * Read a set-up record: `{ status: "absent" | "ok" | "unreadable", doc, problem? }`. `doc` is `{}` unless the
 * status is "ok". An empty file, a truncated one and one that is not an object are all "unreadable".
 */
export function readSetupRecord(file, fs = nodeFs) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { status: "absent", doc: {} };
    return { status: "unreadable", doc: {}, problem: `it could not be read (${e?.code ?? "error"})` };
  }
  try {
    const doc = JSON.parse(text);
    const problem = recordProblem(doc);
    return problem ? { status: "unreadable", doc: {}, problem } : { status: "ok", doc };
  } catch {
    return { status: "unreadable", doc: {}, problem: text.trim() === "" ? "it is empty" : "it is not whole JSON (truncated, or edited by hand)" };
  }
}

export class SetupRecordUnreadableError extends Error {
  constructor(file, problem) {
    super(`the set-up record ${file} cannot be used: ${problem}. Nothing was written over it. See  npm run setup:state`);
    this.name = "SetupRecordUnreadableError";
  }
}

/**
 * Merge `patch` into one org's part of the record, atomically. A key whose value is `undefined` is removed.
 * An unreadable record is never written over: that would turn "unknown" into "nothing was ever recorded".
 */
export function updateSetupRecord(file, org, patch, fs = nodeFs) {
  const r = readSetupRecord(file, fs);
  if (r.status === "unreadable") throw new SetupRecordUnreadableError(file, r.problem);
  const doc = r.doc;
  const next = { ...doc.orgs?.[org], ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  // Nothing of a wrong shape is written either: the writer and the reader hold the same rule.
  const no = orgRecordProblem(org, next);
  if (no) throw new Error(`not recorded: ${no}`);
  doc.orgs = { ...doc.orgs, [org]: next };
  writeJsonAtomic(file, doc, fs);
  return doc;
}

/** Put an unreadable record aside under a dated name, so that set-up can measure and ask again. Returns the new name. */
export function setAsideSetupRecord(file, fs = nodeFs, now = new Date()) {
  const aside = `${file}.unreadable-${now.toISOString().replace(/[:.]/g, "-")}`;
  fs.renameSync(file, aside);
  return aside;
}
