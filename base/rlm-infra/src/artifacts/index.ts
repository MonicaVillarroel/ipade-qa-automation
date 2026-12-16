// ══════════════════════════════════════════════════════════
// ── Artifact primitives — write whole, read typed, publish last ──
// ══════════════════════════════════════════════════════════
//
// Generic, and deliberately ignorant of what a report or a baseline IS: that knowledge lives in one
// store per artifact kind (`rlm-run`), built on these three things.
//
//   writeFileAtomic   a reader sees the old file or the new one, never a torn half. Written to a temp name
//                     in the SAME directory (a rename is atomic only within one filesystem), then renamed.
//   readJsonArtifact  absent, corrupt and unsupported-version are three answers, not one `null`.
//   publish/readManifest
//                     a result of several files is a result only once ALL of them are on disk. The manifest
//                     is written last, atomically, and lists every file — so a reader that finds it can
//                     check the claim, and a reader that does not find it knows the result is unfinished.
//
// ── Why per-file atomicity is not enough on its own ──
//
// Measured shape of the defect: a flow report wrote `report.json`, then `report.html`; a sweep wrote
// `checks.json`, `report.json`, `report.html`. Each write is whole with a rename, but History, a freeze or a
// sweep reading its children could still arrive BETWEEN two of them — a `report.json` with no HTML yet, or
// (on a crash) forever. A torn file is one failure; a half-written SET of whole files is the other, and
// only an end marker written after the set can tell a reader which it is looking at.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { type ArtifactRead, PUBLISHED_MANIFEST, type PublishedManifest } from "@rlm/contracts";

/** The suffix every in-flight temp file carries — so a listing can leave them out of a manifest. */
const TEMP_SUFFIX = ".rlm-tmp";

/** True for a temp file this module writes on the way to a rename. Never part of a result. */
export function isArtifactTempFile(name: string): boolean {
  return basename(name).startsWith(".") && name.endsWith(TEMP_SUFFIX);
}

/**
 * Write `data` to `file` so a concurrent reader sees the previous content or the new one — never a prefix.
 *
 * The temp name carries pid and a random token: two writers of one file (two processes, or two writes in
 * one process) must not share a temp file, or the second would truncate what the first is about to rename.
 * The temp file is removed on failure so a crashed write does not leave debris a listing would publish.
 */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomUUID().slice(0, 8)}${TEMP_SUFFIX}`);
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The JSON form every store writes: two-space indent, trailing newline — diffable and stable. */
export function writeJsonAtomic(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export interface ReadJsonOptions {
  /**
   * Is the parsed value a version this reader understands? Return `true` to accept, or the version found
   * to refuse it as `unsupported-version`. Absent → every parse is accepted.
   *
   * A callback rather than a field name: a report records `formatVersion`, a baseline `version`, and a
   * value too OLD to have a version at all is a decision only the store can make (see the run store's
   * legacy rule).
   */
  version?: (value: Record<string, unknown>) => true | { found: unknown };
  /** Accept a top-level array as well as an object (a `checks.json` is a list). Default: object only. */
  allowArray?: boolean;
}

/**
 * Read one JSON artifact and say WHICH of four things is true of it.
 *
 * `absent` only for ENOENT — a permission error or a directory where a file should be is `corrupt`, with
 * the reason: something is there and it cannot be read, which is not the same claim as "nothing ran".
 * Valid JSON of the wrong shape (a number, `null`, an array where an object belongs) is `corrupt` too: a
 * consumer that indexes into it would otherwise read every field as absent and call that a result.
 */
export function readJsonArtifact<T>(file: string, opts: ReadJsonOptions = {}): ArtifactRead<T> {
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    return { state: "corrupt", error: `${basename(file)} could not be read: ${(e as Error).message}` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { state: "corrupt", error: `${basename(file)} is not valid JSON: ${(e as Error).message}` };
  }
  const isObject = value !== null && typeof value === "object";
  if (!isObject || (Array.isArray(value) && !opts.allowArray)) {
    return { state: "corrupt", error: `${basename(file)} holds ${Array.isArray(value) ? "an array" : JSON.stringify(value)?.slice(0, 40) ?? "nothing"}, not a JSON object` };
  }
  if (opts.version && !Array.isArray(value)) {
    const verdict = opts.version(value as Record<string, unknown>);
    if (verdict !== true) return { state: "unsupported-version", version: verdict.found };
  }
  return { state: "ok", value: value as T };
}

// ── Publication ──

/** Files that live in a result's directory and are never part of the result itself. */
export interface ListResultOptions {
  /** Names (relative paths) to leave out — sidecars another actor writes, e.g. an operator's annotation. */
  exclude?: readonly string[];
}

/**
 * Every file under `dir`, relative and `/`-separated, sorted — minus the manifest, temp files and `exclude`.
 * Recursive: evidence may sit in a subdirectory, and a manifest that silently skipped it would claim less
 * than the result holds.
 */
export function listResultFiles(dir: string, opts: ListResultOptions = {}): string[] {
  if (!existsSync(dir)) return [];
  const skip = new Set([PUBLISHED_MANIFEST, ...(opts.exclude ?? [])]);
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    // `relative`, never a slice of the string: `dir` may be given with a trailing separator or as `./x`.
    .map((d) => relative(dir, join(d.parentPath, d.name)).split(sep).join("/"))
    .filter((rel) => !skip.has(rel) && !isArtifactTempFile(rel))
    .sort();
}

/**
 * Declare `dir` a finished result: write its manifest LAST, atomically, listing the files given.
 *
 * Refuses (throws) when a listed file is not on disk — a manifest that names a file which is not there is
 * the half-written state it exists to rule out, published under a label that says the opposite.
 */
export function publishManifest(dir: string, manifest: PublishedManifest): PublishedManifest {
  const missing = manifest.files.filter((f) => !existsSync(join(dir, f)));
  if (missing.length) {
    throw new Error(`refusing to publish ${dir}: ${missing.join(", ")} not on disk — a manifest may only name files that exist`);
  }
  writeJsonAtomic(join(dir, PUBLISHED_MANIFEST), manifest);
  return manifest;
}

/**
 * Take back a publication before a result directory is rewritten, so a reader DURING the rewrite sees an
 * unfinished result rather than an old manifest vouching for new, half-written files.
 */
export function withdrawManifest(dir: string): void {
  rmSync(join(dir, PUBLISHED_MANIFEST), { force: true });
}

/**
 * The manifest of `dir`, read and CHECKED: `incomplete` when it names a file that is not on disk.
 *
 * `supported` decides the manifest's own format version, for the reason `readJsonArtifact` takes one.
 */
export function readManifest(
  dir: string,
  supported: (formatVersion: unknown) => boolean,
): ArtifactRead<PublishedManifest> | { state: "incomplete"; reason: string; manifest: PublishedManifest } {
  const read = readJsonArtifact<PublishedManifest>(join(dir, PUBLISHED_MANIFEST), {
    version: (v) => (supported(v["formatVersion"]) ? true : { found: v["formatVersion"] }),
  });
  if (read.state !== "ok") return read;
  const m = read.value;
  if (!Array.isArray(m.files) || m.files.some((f) => typeof f !== "string") || typeof m.kind !== "string") {
    return { state: "corrupt", error: `${PUBLISHED_MANIFEST} does not have the manifest's shape (kind, files[])` };
  }
  const missing = m.files.filter((f) => !existsSync(join(dir, f)));
  if (missing.length) {
    return { state: "incomplete", reason: `${PUBLISHED_MANIFEST} lists ${missing.join(", ")}, which ${missing.length === 1 ? "is" : "are"} not on disk`, manifest: m };
  }
  return { state: "ok", value: m };
}
