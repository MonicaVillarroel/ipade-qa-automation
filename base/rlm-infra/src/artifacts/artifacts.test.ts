import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PUBLISHED_MANIFEST } from "@rlm/contracts";
import {
  isArtifactTempFile,
  listResultFiles,
  publishManifest,
  readJsonArtifact,
  readManifest,
  withdrawManifest,
  writeFileAtomic,
  writeJsonAtomic,
} from "./index";

const scratch = () => mkdtempSync(join(tmpdir(), "rlm-artifacts-"));

test("readJsonArtifact — absent, corrupt and ok are three answers; a missing file is never `corrupt`", () => {
  const dir = scratch();
  writeFileSync(join(dir, "torn.json"), '{ "verdict": "PA'); // what a crash mid-write leaves
  writeFileSync(join(dir, "good.json"), JSON.stringify({ verdict: "PASS" }));
  writeFileSync(join(dir, "number.json"), "7");
  writeFileSync(join(dir, "list.json"), "[1,2]");

  assert.deepEqual(readJsonArtifact(join(dir, "missing.json")), { state: "absent" });
  const torn = readJsonArtifact(join(dir, "torn.json"));
  assert.equal(torn.state, "corrupt");
  assert.match((torn as { error: string }).error, /torn\.json is not valid JSON/);
  assert.deepEqual(readJsonArtifact(join(dir, "good.json")), { state: "ok", value: { verdict: "PASS" } });
  // Valid JSON of the wrong shape is corrupt: indexing into `7` reads every field as absent.
  assert.equal(readJsonArtifact(join(dir, "number.json")).state, "corrupt");
  assert.equal(readJsonArtifact(join(dir, "list.json")).state, "corrupt", "an array where an object belongs");
  assert.equal(readJsonArtifact(join(dir, "list.json"), { allowArray: true }).state, "ok");
  // A directory where a file should be: something is there and cannot be read — not "nothing ran".
  mkdirSync(join(dir, "adir.json"));
  assert.equal(readJsonArtifact(join(dir, "adir.json")).state, "corrupt");
});

test("readJsonArtifact — a version the caller does not understand is `unsupported-version`, naming it", () => {
  const dir = scratch();
  writeFileSync(join(dir, "v9.json"), JSON.stringify({ version: 9 }));
  const read = readJsonArtifact(join(dir, "v9.json"), { version: (v) => (v["version"] === 1 ? true : { found: v["version"] }) });
  assert.deepEqual(read, { state: "unsupported-version", version: 9 });
});

test("writeFileAtomic — replaces whole, leaves no temp file behind, and creates the directory", () => {
  const dir = join(scratch(), "nested", "deeper");
  const file = join(dir, "report.html");
  writeFileAtomic(file, "<html>one</html>");
  writeFileAtomic(file, "<html>two</html>");
  assert.equal(readFileSync(file, "utf-8"), "<html>two</html>");
  assert.deepEqual(readdirSync(dir), ["report.html"], "the temp file was renamed, not copied");
});

test("writeFileAtomic — a failed write leaves the previous content and no debris", () => {
  const dir = scratch();
  const file = join(dir, "x.json");
  writeJsonAtomic(file, { n: 1 });
  // A BigInt cannot be serialised: the failure happens before anything reaches the disk.
  assert.throws(() => writeJsonAtomic(file, { n: BigInt(2) }));
  // A rename onto a directory fails AFTER the temp file is written — the case the cleanup exists for.
  mkdirSync(join(dir, "occupied"));
  writeFileSync(join(dir, "occupied", "child"), "");
  assert.throws(() => writeFileAtomic(join(dir, "occupied"), "data"));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf-8")), { n: 1 });
  assert.deepEqual(readdirSync(dir).filter(isArtifactTempFile), [], "no temp file survives a failed write");
});

test("publishManifest — lists only files that exist; a manifest naming a missing file is refused", () => {
  const dir = scratch();
  writeFileSync(join(dir, "report.json"), "{}");
  assert.throws(
    () => publishManifest(dir, { formatVersion: 1, kind: "flow", runId: "r", publishedAt: "t", files: ["report.json", "report.html"] }),
    /report\.html not on disk/,
  );
  assert.equal(existsSync(join(dir, PUBLISHED_MANIFEST)), false, "a refused publication writes nothing");
});

test("listResultFiles — recursive, sorted, `/`-separated, without the manifest, temp files or excluded sidecars", () => {
  const dir = scratch();
  writeFileSync(join(dir, "report.json"), "{}");
  writeFileSync(join(dir, "meta.json"), "{}");
  writeFileSync(join(dir, PUBLISHED_MANIFEST), "{}");
  writeFileSync(join(dir, ".report.html.123.abcd.rlm-tmp"), "half");
  mkdirSync(join(dir, "trace"));
  writeFileSync(join(dir, "trace", "server-calls.json"), "[]");
  assert.deepEqual(listResultFiles(dir, { exclude: ["meta.json"] }), ["report.json", "trace/server-calls.json"]);
});

test("readManifest — absent, ok, and INCOMPLETE when it names a file that is not on disk", () => {
  const dir = scratch();
  const supported = (v: unknown) => v === 1;
  assert.deepEqual(readManifest(dir, supported), { state: "absent" });

  writeFileSync(join(dir, "report.json"), "{}");
  writeFileSync(join(dir, "report.html"), "<html>");
  publishManifest(dir, { formatVersion: 1, kind: "flow", runId: "r", publishedAt: "t", files: ["report.html", "report.json"] });
  assert.equal(readManifest(dir, supported).state, "ok");

  // The evidence went missing AFTER publication — the manifest's claim is tested, not trusted.
  rmSync(join(dir, "report.html"));
  const read = readManifest(dir, supported);
  assert.equal(read.state, "incomplete");
  assert.match((read as { reason: string }).reason, /report\.html/);

  assert.equal(readManifest(dir, (v) => v === 2).state, "unsupported-version");
  withdrawManifest(dir);
  assert.deepEqual(readManifest(dir, supported), { state: "absent" });

  writeFileSync(join(dir, PUBLISHED_MANIFEST), JSON.stringify({ formatVersion: 1 }));
  assert.equal(readManifest(dir, supported).state, "corrupt", "a manifest without files[] is not a manifest");
});
