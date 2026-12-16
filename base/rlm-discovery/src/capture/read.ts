// ══════════════════════════════════════════════════════════
// ── The capture reader — the ONLY way anything reads an org ──
// ══════════════════════════════════════════════════════════
//
// DATA-LAYOUT §0: a capture is the tool's entire knowledge of an org. Everything downstream
// reads through here; nothing else asks the org. That makes this the counterpart of the writer,
// and it belongs beside it — one module owning one artifact's whole lifecycle.
//
// Three refusals, each for a failure that would otherwise be discovered as a fake regression:
//
//   • A `current` that points nowhere. Reading "the org" then silently yields nothing, and the
//     next comparison reports the whole catalog as deleted.
//   • A schemaVersion mismatch, in EITHER direction and with different messages (HARVEST #62).
//     Too old means fields this reader needs may be absent; too new means fields it ignores may
//     be load-bearing. Guessing in either direction produces confident nonsense.
//   • A missing required file. `catalog.json` absent is not "an org with no catalog".
//
// And one resolution that matters more than it looks: reading through `current` resolves it to
// the REAL captureId, because a baseline whose provenance says "current" has no provenance.

import { existsSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  AxisId,
  CaptureFileName,
  CaptureMeta,
  CatalogRows,
  EngagementPaths,
  FieldsFile,
  IdentityFile,
  ProbeFile,
  ProbeResult,
  ScopeResult,
} from "@rlm/contracts";
import { axisStates } from "@rlm/contracts";
import { CAPTURE_SCHEMA_VERSION } from "./version";
import type { AutomationFile } from "../automation";

/** meta.json as the writer stores it — the base type plus what the writer adds. */
export type StoredCaptureMeta = CaptureMeta & {
  schemaVersion: number;
  integrity: string[];
  /** What the capture holds beside the axes. Absent on captures written before it was recorded. */
  parts?: { automation: string };
  /** Present when the scope chain fell through to a later strategy — see `scopeFallbackOf`. */
  scopeFallback?: { used: string; fellThrough: Record<string, string>; sample: boolean };
};

export interface LoadedCapture {
  captureId: string;
  dir: string;
  meta: StoredCaptureMeta;
  probe: ProbeFile;
  /** Derived on read, never stored: one fact, one representation. */
  states: ProbeResult;
  fields: FieldsFile;
  scope: ScopeResult;
  catalog: CatalogRows;
  /** Axes that could not be read → why. Empty when the capture is complete. */
  gaps: Record<AxisId, string>;
  identity: IdentityFile;
}

const REQUIRED: CaptureFileName[] = [
  "meta.json",
  "probe.json",
  "fields.json",
  "scope.json",
  "catalog.json",
  "identity.json",
];

function readJson<T>(file: string, what: string): T {
  if (!existsSync(file)) {
    throw new Error(
      `capture is incomplete: ${what} is missing at ${file}. A capture missing a file is not ` +
        "an org missing that data — refusing to read it as one.",
    );
  }
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as T;
  } catch (e) {
    throw new Error(`capture file ${what} is not valid JSON (${file}): ${(e as Error).message}`);
  }
}

/**
 * Resolve which capture to read. Omitting `captureId` reads through `current`, which is the
 * supported way to reach a capture for normal work — and it is resolved to the real id so
 * provenance recorded downstream names an immutable directory, not a moving pointer.
 */
export function resolveCaptureId(
  paths: EngagementPaths,
  org: string,
  captureId?: string,
): string {
  if (captureId) return captureId;

  const link = paths.currentLink(org);
  if (!existsSync(link)) {
    throw new Error(
      `no capture selected for org "${org}": ${link} does not exist. Run discovery first — ` +
        "reading nothing would report the whole catalog as deleted.",
    );
  }
  try {
    // A relative symlink target IS the capture id; an absolute one still ends with it.
    return basename(readlinkSync(link));
  } catch {
    // Not a symlink (a copied tree, or a platform without them): fall back to the directory it
    // resolves to, and still name a concrete id rather than "current".
    if (statSync(link).isDirectory()) return basename(link);
    throw new Error(`${link} is neither a symlink nor a directory — cannot resolve a capture id`);
  }
}

function assertSchema(meta: StoredCaptureMeta, captureId: string): void {
  const found = meta.schemaVersion;
  if (found === CAPTURE_SCHEMA_VERSION) return;
  if (typeof found !== "number") {
    throw new Error(`capture ${captureId} records no schemaVersion — it predates the contract`);
  }
  // The two directions are different problems and deserve different instructions.
  if (found < CAPTURE_SCHEMA_VERSION) {
    throw new Error(
      `capture ${captureId} is schema v${found}, this tool reads v${CAPTURE_SCHEMA_VERSION}. ` +
        "Re-run discovery: fields this reader needs may not be in it.",
    );
  }
  throw new Error(
    `capture ${captureId} is schema v${found}, NEWER than this tool's v${CAPTURE_SCHEMA_VERSION}. ` +
      "Update the tool: fields it would ignore may be load-bearing.",
  );
}

/**
 * The automation part of a capture, or `null` when the capture holds none (taken before it existed, or with
 * the part skipped — `meta.parts` says which). Its own reader because nothing that compares reads it.
 */
export function readCaptureAutomation(
  paths: EngagementPaths,
  org: string,
  captureId?: string,
): AutomationFile | null {
  const id = resolveCaptureId(paths, org, captureId);
  const file = join(paths.captureDir(org, id), "automation.json");
  return existsSync(file) ? readJson<AutomationFile>(file, "automation.json") : null;
}

/** Read a capture. Omit `captureId` to read through `current`. */
export function readCapture(
  paths: EngagementPaths,
  org: string,
  captureId?: string,
): LoadedCapture {
  const id = resolveCaptureId(paths, org, captureId);
  const dir = paths.captureDir(org, id);

  const missing = REQUIRED.filter((name) => !existsSync(join(dir, name)));
  if (missing.length) {
    throw new Error(
      `capture ${id} is incomplete — missing ${missing.join(", ")}. A half-written capture must ` +
        "never be read as data; re-run discovery.",
    );
  }

  const meta = readJson<StoredCaptureMeta>(join(dir, "meta.json"), "meta.json");
  assertSchema(meta, id);

  const probe = readJson<ProbeFile>(join(dir, "probe.json"), "probe.json");
  const catalogFile = readJson<{ rows: CatalogRows; gaps?: Record<AxisId, string> }>(
    join(dir, "catalog.json"),
    "catalog.json",
  );

  return {
    captureId: id,
    dir,
    meta,
    probe,
    states: axisStates(probe),
    fields: readJson<FieldsFile>(join(dir, "fields.json"), "fields.json"),
    scope: readJson<ScopeResult>(join(dir, "scope.json"), "scope.json"),
    catalog: catalogFile.rows,
    gaps: catalogFile.gaps ?? {},
    identity: readJson<IdentityFile>(join(dir, "identity.json"), "identity.json"),
  };
}
