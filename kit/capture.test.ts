// Unit tests of kit/capture.ts (2026-12-04): the run's capture reader and the proof's pin (§11.4 rule 6), on a
// temporary engagement folder. No org.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import { CAPTURE_PIN_ENV, captureToPin, pinnedCapture, readRunCapture } from "./capture";

function engagement(): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "kit-capture-"));
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("capture NEGATIVE — a pinned id the org's captures do not hold is refused, never replaced by `current`", () => {
  const e = engagement();
  try {
    const paths = engagementPaths(e.root);
    mkdirSync(join(e.root, "artifacts", "o", "20261204-000000-aaaaaa"), { recursive: true });
    symlinkSync("20261204-000000-aaaaaa", paths.currentLink("o"));
    assert.throws(() => readRunCapture({ enginePaths: paths, profile: { org: "o" } }, { [CAPTURE_PIN_ENV]: "20261201-000000-gone00" }), /capture 20261201-000000-gone00 is incomplete/);
    // No capture at all: refused by the reader, with what to do.
    const none = engagementPaths(join(e.root, "other"));
    assert.throws(() => readRunCapture({ enginePaths: none, profile: { org: "o" } }, {}), /no capture selected for org "o"/);
  } finally {
    e.done();
  }
});

test("capture — the pin: read from the environment (empty is none); the proof pins `current` resolved to its real id, once", () => {
  assert.equal(pinnedCapture({}), undefined);
  assert.equal(pinnedCapture({ [CAPTURE_PIN_ENV]: "  " }), undefined);
  assert.equal(pinnedCapture({ [CAPTURE_PIN_ENV]: "20261204-045316-b1c57c" }), "20261204-045316-b1c57c");
  const e = engagement();
  try {
    const paths = engagementPaths(e.root);
    mkdirSync(join(e.root, "artifacts", "o", "20261204-045316-b1c57c"), { recursive: true });
    symlinkSync("20261204-045316-b1c57c", paths.currentLink("o"));
    assert.equal(captureToPin(paths, "o", {}), "20261204-045316-b1c57c");
    // Already pinned by whoever started the proof: not pinned again.
    assert.equal(captureToPin(paths, "o", { [CAPTURE_PIN_ENV]: "20261203-000000-bbbbbb" }), null);
    // An org with no capture: no pin; the replay's own plan then refuses, as any run would.
    assert.equal(captureToPin(paths, "none", {}), null);
  } finally {
    e.done();
  }
});
