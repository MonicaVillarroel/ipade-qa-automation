// The atomic write keeps the original on every failure, and an unreadable record is never taken for an empty one.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SetupRecordUnreadableError, readSetupRecord, setAsideSetupRecord, updateSetupRecord, writeFileAtomic, writeJsonAtomic } from "./setup-record.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "setup-record-"));
/** A file system that fails at one call. */
const failing = (call, partial = false) => ({
  ...nodeFs,
  [call]: (...a) => {
    if (call === "writeSync" && partial) nodeFs.writeSync(a[0], String(a[1]).slice(0, 5));
    throw Object.assign(new Error(`(test) ${call} failed`), { code: "EIO" });
  },
});

test("a write that succeeds replaces the file and leaves no temporary file", () => {
  const d = dir();
  const f = join(d, "a.json");
  writeFileSync(f, '{"old":true}\n');
  writeJsonAtomic(f, { new: true });
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { new: true });
  assert.deepEqual(readdirSync(d), ["a.json"]);
});

for (const [call, partial] of [["openSync", false], ["writeSync", true], ["fsyncSync", false], ["renameSync", false]]) {
  test(`a write that fails at ${call}${partial ? " after part of the text" : ""} leaves the original whole and no temporary file`, () => {
    const d = dir();
    const f = join(d, "a.json");
    writeFileSync(f, '{"old":true}\n');
    assert.throws(() => writeFileAtomic(f, '{"new":true,"long":"text that would be cut"}\n', failing(call, partial)), /\(test\)/);
    assert.equal(readFileSync(f, "utf8"), '{"old":true}\n');
    assert.deepEqual(readdirSync(d), ["a.json"]);
  });
}

test("the record is absent, readable or UNREADABLE: a truncated, empty or wrong-shaped file is never an empty record", () => {
  const d = dir();
  const f = join(d, "setup.json");
  assert.equal(readSetupRecord(f).status, "absent");
  writeFileSync(f, '{"orgs":{"qa":{"road":"read-only"}}}');
  assert.equal(readSetupRecord(f).status, "ok");
  for (const damaged of ['{"orgs":{"qa":{"road":"read-on', "", "[]", '{"orgs":[]}', "null"]) {
    writeFileSync(f, damaged);
    const r = readSetupRecord(f);
    assert.equal(r.status, "unreadable", damaged);
    assert.ok(r.problem);
  }
});

test("an unreadable record is not written over; set aside, it is kept under another name", () => {
  const d = dir();
  const f = join(d, "setup.json");
  writeFileSync(f, '{"orgs":{"qa":{"road":"read-on');
  assert.throws(() => updateSetupRecord(f, "qa", { class: { isSandbox: true } }), SetupRecordUnreadableError);
  assert.equal(readFileSync(f, "utf8"), '{"orgs":{"qa":{"road":"read-on');
  const aside = setAsideSetupRecord(f);
  assert.equal(readFileSync(aside, "utf8"), '{"orgs":{"qa":{"road":"read-on');
  assert.equal(readSetupRecord(f).status, "absent");
});

test("an update merges one org's part, keeps the others, and removes a key set to undefined", () => {
  const d = dir();
  const f = join(d, "state", "setup.json");
  updateSetupRecord(f, "qa", { road: "read-only", adoption: { startedAt: "2026-12-09T10:00:00Z" } });
  updateSetupRecord(f, "dev", { road: "write" });
  updateSetupRecord(f, "qa", { adoption: undefined, writeVerifiedAt: "2026-12-09T11:00:00Z" });
  assert.deepEqual(readSetupRecord(f).doc.orgs, { qa: { road: "read-only", writeVerifiedAt: "2026-12-09T11:00:00Z" }, dev: { road: "write" } });
});

test("set-up's own writers go through this file: none of them writes its state in place", () => {
  const here = new URL("..", import.meta.url);
  const state = readFileSync(new URL("setup-state.mjs", here), "utf8");
  assert.doesNotMatch(state, /\bwriteFileSync\(/);
  assert.match(state, /updateSetupRecord\(/);
  const verify = readFileSync(new URL("write-verify.ts", here), "utf8");
  const body = verify.slice(verify.indexOf("function recordWriteVerified"), verify.indexOf("async function main"));
  assert.match(body, /updateSetupRecord\(/);
  assert.doesNotMatch(body, /writeFileSync\(/);
});

// ── Round 4: the whole buffer, and a record with a shape ───────────────────────────────────────────────────────

test("a short write that returns without throwing is finished by further writes: the file is whole", () => {
  const d = dir();
  const f = join(d, "a.json");
  writeFileSync(f, '{"old":true}\n');
  let calls = 0;
  // The disk takes five bytes a call and reports it, as write(2) may.
  const fs = { ...nodeFs, writeSync: (fd, buf, off = 0, len = buf.length - off, pos) => (calls++, nodeFs.writeSync(fd, buf, off, Math.min(5, len), pos)) };
  const doc = { defaultOrg: "zzco-qa", clientWords: ["zzco"], long: "x".repeat(200) };
  writeJsonAtomic(f, doc, fs);
  assert.ok(calls > 10, "it took many writes");
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), doc);
});

test("a write that reports success and wrote nothing or too little is not published: the original stays", () => {
  const d = dir();
  const f = join(d, "a.json");
  writeFileSync(f, '{"old":true}\n');
  // A disk that claims every byte and stores five.
  const lying = { ...nodeFs, writeSync: (fd, buf, off = 0, len = buf.length - off) => (nodeFs.writeSync(fd, buf, off, Math.min(5, len)), len) };
  assert.throws(() => writeJsonAtomic(f, { defaultOrg: "zzco-qa" }, lying), /not whole|length/);
  assert.equal(readFileSync(f, "utf8"), '{"old":true}\n');
  // A disk that makes no progress at all.
  const stuck = { ...nodeFs, writeSync: () => 0 };
  assert.throws(() => writeJsonAtomic(f, { defaultOrg: "zzco-qa" }, stuck), /no progress|not whole/);
  assert.equal(readFileSync(f, "utf8"), '{"old":true}\n');
  assert.deepEqual(readdirSync(d), ["a.json"]);
});

test("the record has a shape: a road that is not one, a date that is not one, a milestone of the wrong type are UNREADABLE, never ok", () => {
  const d = dir();
  const f = join(d, "setup.json");
  const bad = [
    { orgs: { qa: { road: "nonsense" } } },
    { orgs: { qa: { road: true } } },
    { orgs: { qa: "read-only" } },
    { orgs: { qa: { road: "write", roadAt: 20261209 } } },
    { orgs: { qa: { writeVerifiedAt: "yesterday" } } },
    { orgs: { qa: { writeVerifiedAt: true } } },
    { orgs: { qa: { adoption: "done" } } },
    { orgs: { qa: { adoption: { completedAt: "2026-12-09T10:00:00Z" } } } },
    { orgs: { qa: { adoption: { startedAt: "soon" } } } },
    { orgs: { qa: { class: { isSandbox: "true" } } } },
    { orgs: { qa: { class: { isSandbox: true, at: "x" } } } },
    { orgs: { qa: { class: [] } } },
  ];
  for (const doc of bad) {
    writeFileSync(f, JSON.stringify(doc));
    const r = readSetupRecord(f);
    assert.equal(r.status, "unreadable", JSON.stringify(doc));
    assert.match(r.problem, /qa/);
    assert.throws(() => updateSetupRecord(f, "qa", { road: "write" }), SetupRecordUnreadableError);
  }
  const good = { orgs: { qa: { road: "pending", roadAt: "2026-12-09T10:00:00.000Z", writeVerifiedAt: "2026-12-09T10:00:00Z", adoption: { startedAt: "2026-12-09T10:00:00Z", completedAt: "2026-12-09T10:00:05Z" }, class: { orgId: "00Dxx0000001gPLEAY", isSandbox: true, organizationType: "Enterprise Edition", trialExpirationDate: null, at: "2026-12-09T10:00:00Z" } }, dev: { road: "read-only" }, other: {} } };
  writeFileSync(f, JSON.stringify(good));
  assert.equal(readSetupRecord(f).status, "ok");
  // And nothing of a wrong shape is ever written.
  assert.throws(() => updateSetupRecord(f, "qa", { road: "maybe" }), /road/);
  assert.equal(readSetupRecord(f).doc.orgs.qa.road, "pending");
});
