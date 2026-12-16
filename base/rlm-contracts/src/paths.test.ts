import { strict as assert } from "node:assert";
import { test } from "node:test";
import { baselineArchiveStamp, engagementPaths, stampId } from "./paths";

// ══════════════════════════════════════════════════════════
// ── The archive stamp is READ, never re-derived ─────────────
// ══════════════════════════════════════════════════════════

test("baselineArchiveStamp — the recorded instant, verbatim, with no timezone reinterpretation", () => {
  // The failure this shape prevents: passing `frozenAt` through a `Date` and reading local components
  // would archive an etalon frozen at 02:00Z under the PREVIOUS day's date for anyone west of UTC. The
  // file name is provenance, so it must say what the file says.
  const iso = "2026-08-01T02:00:00.000Z";
  assert.equal(baselineArchiveStamp(iso), "20260801-020000");
  assert.equal(baselineArchiveStamp("2026-07-30T10:20:00Z"), "20260730-102000");

  // ── And the trap named explicitly, because the assertion above is only as strong as the machine ──
  //
  // On a UTC runner a `Date`-based implementation produces the SAME string, so the two lines above
  // would pass over the very defect they describe — the shape of false pass this project has already
  // been bitten by. So the contrast is asserted where it exists, and SKIPPED OUT LOUD where it cannot
  // be: never silently absent.
  const local = new Date(iso);
  const localStamp =
    `${local.getFullYear()}${String(local.getMonth() + 1).padStart(2, "0")}` +
    `${String(local.getDate()).padStart(2, "0")}-${String(local.getHours()).padStart(2, "0")}` +
    `${String(local.getMinutes()).padStart(2, "0")}${String(local.getSeconds()).padStart(2, "0")}`;
  if (localStamp === "20260801-020000") {
    console.log(
      "    ! this runner is at UTC+0, so the local-vs-recorded contrast is INERT here — " +
        "the regex assertion above still holds",
    );
  } else {
    assert.notEqual(
      baselineArchiveStamp(iso),
      localStamp,
      "the stamp must be the RECORDED instant, never the reader's local reading of it",
    );
  }
});

test("baselineArchiveStamp — anything unusable is null, so the caller REFUSES instead of guessing", () => {
  // Every one of these would otherwise produce a plausible-looking file name that misstates when the
  // etalon was frozen — worse than no archive, because a reader takes the name as provenance.
  for (const bad of ["", "2026-08-01", "not a date", "20260801-020000", null, undefined, 0, {}]) {
    assert.equal(baselineArchiveStamp(bad), null, `${JSON.stringify(bad)} must not yield a stamp`);
  }
});

test("stampId — sortable {yyyyMMdd}-{HHmmss}-{hash}, zero-padded", () => {
  const d = new Date(2026, 6, 28, 9, 5, 3); // local time on purpose — format, not zone
  assert.equal(stampId(d, "a3f9c1"), "20260728-090503-a3f9c1");
});

test("stampId — later moment sorts later as a plain string", () => {
  const a = stampId(new Date(2026, 6, 28, 9, 59, 59), "zzz");
  const b = stampId(new Date(2026, 6, 28, 10, 0, 0), "aaa");
  assert.ok(a < b);
});

test("engagementPaths — the DATA-LAYOUT lifecycle, one string each", () => {
  const p = engagementPaths("custom/_fixture");
  assert.equal(p.currentLink("demo"), "custom/_fixture/artifacts/demo/current");
  assert.equal(
    p.captureFile("demo", "20260728-101500-a3f9c1", "catalog.json"),
    "custom/_fixture/artifacts/demo/20260728-101500-a3f9c1/catalog.json",
  );
  // The KIND is a directory level. Both kinds asserted, because the whole point of naming the
  // level was that a reader can tell which is which from the path alone.
  assert.equal(
    p.baselineFile("demo", "catalog", "default"),
    "custom/_fixture/baselines/demo/catalog/default.json",
  );
  assert.equal(
    p.baselineFile("demo", "priced", "full-usd-sweep"),
    "custom/_fixture/baselines/demo/priced/full-usd-sweep.json",
  );
  assert.equal(p.baselinesRoot("demo"), "custom/_fixture/baselines/demo");
  assert.equal(p.baselinesDir("demo", "priced"), "custom/_fixture/baselines/demo/priced");
  assert.equal(
    p.reportFile("20260728-110200-b7e2d4", "report.html"),
    "custom/_fixture/reports/20260728-110200-b7e2d4/report.html",
  );
  assert.equal(p.traceDir("r1"), "custom/_fixture/reports/r1/trace");
  assert.equal(p.orgConfigFile("demo"), "custom/_fixture/org/demo.json");
});

test("engagementPaths — a trailing slash on the root does not double up", () => {
  const p = engagementPaths("custom/_fixture/");
  assert.equal(p.artifactsDir("demo"), "custom/_fixture/artifacts/demo");
});
