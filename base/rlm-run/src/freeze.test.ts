import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type PricedBaseline, type ProbeFile } from "@rlm/contracts";
import { type CaptureInput, writeCapture } from "@rlm/discovery";
import { archiveBaseline, freezeCatalog, freezePricedFromRun } from "./freeze";
import { beginRunResult } from "./run-result-store";

// ══════════════════════════════════════════════════════════
// ── One freeze implementation, both doors, offline ─────────
// ══════════════════════════════════════════════════════════
//
// The whole reason this logic left `scripts/freeze.ts` is that a browser button could not have its
// refusals, and the cheap version of that button is a route that writes the file. So the refusals are
// tested here, at the level both doors call — a CLI-only test would prove nothing about the route.
//
// No org: freezing reads a capture off disk and writes a baseline beside it. Everything below is real
// files in a temp directory, which is what makes the archive assertions meaningful.

const probeOf = (states: Record<string, [string, number | null]>): ProbeFile =>
  ({
    axes: Object.fromEntries(
      Object.entries(states).map(([axis, [state, rowCount]]) => [
        axis,
        { object: `Obj_${axis}`, state, rowCount },
      ]),
    ),
    probeOnly: {},
  }) as unknown as ProbeFile;

/** A capture on disk, with `current` pointing at it. `over` breaks one thing at a time. */
function scaffold(over: Partial<CaptureInput> = {}) {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-freeze-")));
  const input: CaptureInput = {
    paths,
    org: "demo",
    captureId: "20260728-120000-abc123",
    capturedAt: "2026-07-28T12:00:00.000Z",
    release: "67.0",
    toolVersion: "0.1.0",
    probe: probeOf({ products: ["LIVE", 2] }),
    fields: { objects: {}, unresolvedPaths: {}, uncomparedLookups: {} },
    scope: { strategy: "all", productCount: 2, pbeCount: 0, truncated: false, coversAllProducts: true },
    catalog: {
      products: [
        { key: "A", Id: "01t1", ProductCode: "A" },
        { key: "B", Id: "01t2", ProductCode: "B" },
      ],
    },
    identity: {
      index: { "01t1": { axis: "products", object: "Product2", key: "A" } },
      health: { products: { rows: 2, fallbacks: 0, collisions: 0, collidingKeys: [] } },
    },
    context: { pricebookIds: [], sellingModelIds: [], currencies: [] },
    ...over,
  } as CaptureInput;
  writeCapture(input);
  return { paths, org: "demo" as const };
}

const FROZEN_AT = new Date("2026-07-30T10:20:00.000Z");

test("freezeCatalog — a clean capture freezes, and the file carries its provenance", () => {
  const { paths, org } = scaffold();
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.rows, 2);
  assert.equal(out.fromCapture, "20260728-120000-abc123", "a baseline without provenance is not one");
  assert.equal(out.frozenAt, FROZEN_AT.toISOString(), "the injected clock is what was recorded");
  assert.deepEqual(out.forced, [], "present and empty — never omitted, or a reader cannot tell which");
  const onDisk = JSON.parse(readFileSync(out.file, "utf-8")) as Record<string, unknown>;
  assert.equal(onDisk["frozenAt"], FROZEN_AT.toISOString(), "and the file agrees with the result");
  assert.equal(onDisk["frozenBy"], "a-test");
});

test("freezeCatalog — an existing label is REFUSED, not overwritten", () => {
  // An etalon is an approved artifact, and losing it silently means losing the only thing a comparison
  // was ever measured against.
  const { paths, org } = scaffold();
  const first = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(first.ok, true);
  const again = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(again.ok, false);
  if (again.ok) return;
  assert.equal(again.refusal, "label-taken");
  assert.match(again.message, /approved artifact/);
});

test("freezeCatalog — `force` does NOT override an existing label, only blockers", () => {
  // Two different intents, and one flag must not carry both: freezing over a flawed capture is a
  // judgement about the DATA, replacing an approved etalon is a judgement about the ARTIFACT.
  const { paths, org } = scaffold();
  freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  const forced = freezeCatalog({
    paths,
    org,
    label: "raw-catalog",
    frozenBy: "a-test",
    force: true,
    now: FROZEN_AT,
  });
  assert.equal(forced.ok, false);
  if (!forced.ok) assert.equal(forced.refusal, "label-taken");
});

test("freezeCatalog — a capture that could not read an axis is a blocker, and it is NAMED", () => {
  // Whatever is wrong here becomes the etalon, and every later run then measures against a known-wrong
  // truth. The gap's own reason travels into the message so the fix does not need a hunt.
  const { paths, org } = scaffold({ gaps: { pbes: "no permission to read PricebookEntry" } });
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "blockers");
  assert.equal(out.blockers?.length, 1);
  assert.match(out.blockers![0]!, /pbes \(no permission to read PricebookEntry\)/);
});

test("freezeCatalog — forcing past a blocker records it, rather than dropping it", () => {
  // The override is a decision someone made, so it is part of the result: a forced etalon that looked
  // identical to a clean one would make the decision unfindable afterwards.
  const { paths, org } = scaffold({ gaps: { pbes: "no permission" } });
  const out = freezeCatalog({
    paths,
    org,
    label: "raw-catalog",
    frozenBy: "a-test",
    force: true,
    now: FROZEN_AT,
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.forced.length, 1, "the blocker is reported as part of the etalon");
  assert.ok(existsSync(out.file));
  // And the gap as DATA, so a later comparison does not read what this capture never saw as NEW.
  const written = JSON.parse(readFileSync(out.file, "utf-8")) as { gaps?: Record<string, string> };
  assert.deepEqual(written.gaps, { pbes: "no permission" });
});

test("freezeCatalog — a weak KEY blocks the freeze, because an Id identity outlives no re-seed", () => {
  // ONE of two rows, deliberately, not both: a capture where EVERY row fell back to an Id is a capture
  // that contradicts itself, so `writeCapture` refuses to advance `current` and the freeze would then
  // refuse for the unrelated reason that there is no capture at all. Getting that wrong is how a test
  // ends up proving a different refusal than the one it names — measured while writing this file.
  const { paths, org } = scaffold({
    identity: {
      index: { "01t1": { axis: "products", object: "Product2", key: "A" } },
      health: { products: { rows: 2, fallbacks: 1, collisions: 0, collidingKeys: [] } },
    },
  } as Partial<CaptureInput>);
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "blockers");
  assert.match(out.blockers!.join(" "), /key health/);
});

test("freezeCatalog — with no capture at all it refuses, and says that is what happened", () => {
  // Distinct from every other refusal: nothing is wrong with the data, there is none.
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-freeze-empty-")));
  const out = freezeCatalog({ paths, org: "demo", label: "raw-catalog", frozenBy: "a-test" });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.refusal, "no-capture");
});

// ══════════════════════════════════════════════════════════
// ── The archive — DATA-LAYOUT §2c, at the moment of replacement ──
// ══════════════════════════════════════════════════════════

test("freezeCatalog — replacing an etalon archives it under the date IT was frozen", () => {
  const { paths, org } = scaffold();
  const first = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "first", now: FROZEN_AT });
  assert.equal(first.ok, true);

  const later = new Date("2026-08-05T18:42:06.000Z");
  const second = freezeCatalog({
    paths,
    org,
    label: "raw-catalog",
    frozenBy: "second",
    replace: true,
    now: later,
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;

  // The stamp is the REPLACED file's own frozenAt, not "now" — a name saying when the file was archived
  // would describe the filing rather than the data.
  assert.ok(second.archived, "the replaced etalon is kept, not lost to git history alone");
  assert.match(second.archived!, /raw-catalog-20260730-102000\.json$/);
  const archived = JSON.parse(readFileSync(second.archived!, "utf-8")) as Record<string, unknown>;
  assert.equal(archived["frozenBy"], "first", "the archive holds the OLD etalon, byte for byte");

  // `{label}.json` is still THE etalon, so every reader keeps its path.
  const live = JSON.parse(readFileSync(second.file, "utf-8")) as Record<string, unknown>;
  assert.equal(live["frozenBy"], "second");
  assert.equal(
    readdirSync(paths.baselinesDir(org, "catalog")).filter((f) => f.endsWith(".json")).length,
    1,
    "exactly one file competes for 'current', and it is the label — the archive is a directory",
  );
});

test("archiveBaseline — nothing to replace is not an error, it is `null`", () => {
  const { paths, org } = scaffold();
  const out = archiveBaseline(paths, org, "catalog", "never-frozen");
  assert.equal("ok" in out, false, "a first freeze must not be treated as a failed replacement");
  if ("archived" in out) assert.equal(out.archived, null);
});

test("freezeCatalog — an etalon with no usable frozenAt REFUSES, and the old file survives", () => {
  // An archive entry whose name misstates when it was frozen is worse than no archive, because it will
  // be read as provenance. And the refusal must happen BEFORE the write: the whole convention exists to
  // stop the previous etalon disappearing.
  const { paths, org } = scaffold();
  const file = paths.baselineFile(org, "catalog", "hand-written");
  freezeCatalog({ paths, org, label: "hand-written", frozenBy: "a-test", now: FROZEN_AT });
  writeFileSync(file, JSON.stringify({ label: "hand-written", frozenBy: "someone" }));

  const out = freezeCatalog({
    paths,
    org,
    label: "hand-written",
    frozenBy: "a-test",
    replace: true,
    now: FROZEN_AT,
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "archive-unstampable");
  const survived = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
  assert.equal(survived["frozenBy"], "someone", "the file that could not be archived was NOT replaced");
});

// ══════════════════════════════════════════════════════════
// ── The PRICED door — same split, and the same reason for it ──
// ══════════════════════════════════════════════════════════
//
// `freezePricedFromRun` left `scripts/freeze.ts` for the reason the catalog kind did: while it was a
// local function there, the browser's "Collect baseline" had no way to reach it, and the cheap version
// of that button promotes by hand. The refusals are what make the difference invisible — a thinner
// etalon still compares GREEN against itself — so they are tested here, at the level both doors call.

/**
 * A sweep's result on disk, under a runId. `over` breaks one thing at a time; `as` says how it was written —
 * PUBLISHED through the run-result store (what a sweep writes now), `legacy` (a bare `report.json`, as every
 * sweep before publication existed), or `unpublished` (the store wrote the record and the writer died).
 */
function sweepOnDisk(
  paths: ReturnType<typeof engagementPaths>,
  runId: string,
  over: Record<string, unknown> = {},
  as: "published" | "legacy" | "unpublished" = "published",
) {
  const dir = paths.reportDir(runId);
  mkdirSync(dir, { recursive: true });
  const write = (record: Record<string, unknown>) => {
    if (as === "legacy") return writeFileSync(join(dir, "report.json"), JSON.stringify(record));
    const out = beginRunResult(dir);
    out.record(record);
    if (as === "published") out.publish({ kind: "bulk-sweep", runId });
  };
  write(
    {
      kind: "bulk-sweep",
      runId,
      // The org that measured — what a priced freeze checks its target against.
      org: "demo",
      release: "67.0",
      currency: "USD",
      pricebook: "Standard Price Book",
      because: "every sellable product in the resolved book",
      accountingHolds: true,
      outcomes: [
        {
          code: "A",
          verdict: "PASSED",
          prices: {
            lines: [{ productCode: "A", unitPrice: 10 }],
            subtotal: 10,
            grandTotal: 10,
            // The conditions the unit priced under — recorded by every run since contexts exist.
            contexts: { A: { currency: "USD", pricebook: "Standard Price Book", quantity: 1, discountPercent: 0, attributes: {}, productsOnQuote: 1 } },
          },
        },
      ],
      ...over,
    },
  );
}

test("freezePricedFromRun — a clean sweep freezes, and the file records the RUN as its provenance", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-run001");
  const out = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run001",
    now: FROZEN_AT,
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.fromRun, "20260730-090000-run001");
  assert.equal(out.products, 1);
  assert.equal(out.lines, 1);
  assert.equal(out.currency, "USD");
  const written = JSON.parse(readFileSync(out.file, "utf-8")) as Record<string, unknown>;
  // `fromRun` and never `fromCapture`: the two kinds are told apart by the source they name, and a
  // priced etalon claiming a capture would make the pair unauditable.
  assert.equal(written["fromRun"], "20260730-090000-run001");
  assert.equal(written["fromCapture"], undefined);
});

test("freezePricedFromRun — the sweep's persona reaches the etalon; a sweep with none leaves it UNKNOWN", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-run002", { persona: { id: "seller", verified: true } });
  sweepOnDisk(paths, "20260730-090000-run003");
  const withPersona = freezePricedFromRun({
    paths, org, label: "as-seller", frozenBy: "a-test", fromRun: "20260730-090000-run002", now: FROZEN_AT,
  });
  const without = freezePricedFromRun({
    paths, org, label: "unrecorded", frozenBy: "a-test", fromRun: "20260730-090000-run003", now: FROZEN_AT,
  });
  assert.ok(withPersona.ok && without.ok);
  if (!withPersona.ok || !without.ok) return;
  assert.equal((JSON.parse(readFileSync(withPersona.file, "utf-8")) as Record<string, unknown>)["persona"], "seller");
  // Absent, not "default": a sweep that recorded nothing is unknown, and the comparator says so.
  assert.equal("persona" in (JSON.parse(readFileSync(without.file, "utf-8")) as Record<string, unknown>), false);
});

test("freezePricedFromRun — a run that was never written is `no-run`, not a crash", () => {
  const { paths, org } = scaffold();
  const out = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-missing",
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "no-run");
});

test("freezePricedFromRun — a single FLOW run is refused: one price is not a catalog's prices", () => {
  // Freezing one product under a catalog-wide label is a false statement about scope, and every later
  // sweep would then report the rest of the catalog as newly missing.
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-flow01", { kind: "flow" });
  const out = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-flow01",
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "not-a-sweep");
});

test("freezePricedFromRun — a product with NO priced line is a blocker, and it is NAMED", () => {
  // Excluded rather than frozen as `priced: false`, which is indistinguishable from a product that
  // genuinely cannot be priced — "we were blocked from asking" is not "the answer is no". Named,
  // because an etalon that silently drops coverage makes every later run report those as missing.
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-run002", {
    outcomes: [
      {
        code: "A",
        verdict: "PASSED",
        prices: { lines: [{ productCode: "A", unitPrice: 10 }], subtotal: 10, grandTotal: 10 },
      },
      { code: "B", verdict: "FAILED", prices: { lines: [] } },
    ],
  });
  const out = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run002",
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "blockers");
  assert.ok(
    out.blockers?.some((b) => b.includes("B (FAILED)")),
    `the excluded product must be named, got: ${out.blockers?.join(" | ")}`,
  );
});

test("freezePricedFromRun — --force freezes anyway, and the blockers become part of the etalon", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-run003", { stoppedEarly: "operator stopped it" });
  const out = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run003",
    force: true,
    now: FROZEN_AT,
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  // Reported, never dropped: a forced etalon that read like a clean one would make the decision
  // unfindable afterwards.
  assert.ok(out.forced.some((b) => b.includes("stopped early")));
});

test("freezePricedFromRun — an existing label is refused, and `replace` archives before it writes", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-run004");
  const first = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run004",
    now: FROZEN_AT,
  });
  assert.equal(first.ok, true);

  const refused = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run004",
  });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.refusal, "label-taken");

  const replaced = freezePricedFromRun({
    paths,
    org,
    label: "standard-price-book",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run004",
    replace: true,
    now: new Date("2026-08-01T10:00:00.000Z"),
  });
  assert.equal(replaced.ok, true);
  if (!replaced.ok) return;
  // Stamped with the instant the REPLACED file was frozen (`20260730-102000`), not today's — the
  // archive name is provenance, so a name carrying the replacement's date would misstate it.
  assert.ok(replaced.archived?.includes("20260730-102000"), `archived under ${replaced.archived}`);
  assert.ok(!replaced.archived?.includes("20260801"), "the archive must not be named for today");
  assert.ok(existsSync(replaced.archived!));
});

test("freezePricedFromRun — a GROUPED quote is kept out of the per-product etalon, and NAMED", () => {
  // Several products priced on ONE quote carry a composite label, not a code, and their lines are the
  // prices of a combination. Keyed as "B + C" the row would be one no later sweep can ever match — so it is
  // excluded like a crashed product, and named, rather than frozen as a product nothing sells.
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-run004", {
    outcomes: [
      {
        code: "A",
        verdict: "PASSED",
        prices: { lines: [{ productCode: "A", unitPrice: 10 }], subtotal: 10, grandTotal: 10 },
      },
      {
        code: "B + C",
        verdict: "PASSED",
        prices: {
          lines: [{ productCode: "B", unitPrice: 5 }, { productCode: "C", unitPrice: 7 }],
          subtotal: 12,
          grandTotal: 12,
        },
      },
    ],
  });
  const refused = freezePricedFromRun({
    paths,
    org,
    label: "grouped",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run004",
  });
  assert.equal(refused.ok, false, "a grouped row is a blocker, like a crashed one — never silently keyed");
  if (refused.ok) return;
  assert.ok(
    refused.blockers?.some((b) => b.includes("B + C (multi-product quote")),
    `named with its reason, got: ${refused.blockers?.join(" | ")}`,
  );

  // Forced past it, the exclusion is recorded on the etalon rather than forgotten.
  const forced = freezePricedFromRun({
    paths,
    org,
    label: "grouped",
    frozenBy: "a-test",
    fromRun: "20260730-090000-run004",
    force: true,
    now: FROZEN_AT,
  });
  assert.equal(forced.ok, true);
  if (!forced.ok) return;
  assert.ok(forced.forced.some((b) => b.includes("B + C")));
});

// ══════════════════════════════════════════════════════════
// ── The scope blockers: is this a capture of the RIGHT thing? ──
// ══════════════════════════════════════════════════════════
//
// The first three blockers ask whether a capture is internally sound. None of them can ask whether it
// captured what the policy asked for, and that gap was reachable on a real org: a chain of
// `catalog → sample` on an org with no category hierarchy falls through to an alphabetical prefix of a
// stock catalog — a few thousand products out of tens of thousands, every price zero — and froze with no blocker at all.

test("freezeCatalog — a scope that FELL THROUGH to a fallback blocks, naming the strategy and why", () => {
  const { paths, org } = scaffold({
    scope: {
      strategy: "sample",
      productCount: 2,
      pbeCount: 0,
      truncated: false,
      coversAllProducts: false,
      fellThrough: { catalog: 'axis "categoryProducts" is EMPTY on this org' },
    },
  });
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.refusal, "blockers");
  const said = (out.blockers ?? []).join(" | ");
  assert.match(said, /fell through to "sample"/);
  assert.match(said, /categoryProducts/, "it names WHICH strategy was skipped and why, not just that one was");
});

test("freezeCatalog — a TRUNCATED scope blocks: it tried to be complete and was cut short", () => {
  // The distinction the scope contract already draws. A deliberate subset is a decision; a cap that cut
  // a complete read short means everything past it compares as MISSING the first time anything runs.
  const { paths, org } = scaffold({
    scope: { strategy: "all", productCount: 2, pbeCount: 0, truncated: true, coversAllProducts: false },
  });
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.match((out.blockers ?? []).join(" | "), /truncated at 2 product/);
});

test("freezeCatalog — an all-zero priced capture blocks, because it would be green forever", () => {
  const { paths, org } = scaffold({
    probe: probeOf({ products: ["LIVE", 1], pbes: ["LIVE", 2] }),
    catalog: {
      products: [{ key: "A", Id: "01t1", ProductCode: "A" }],
      pbes: [
        { key: "A|Standard|USD", Id: "01u1", UnitPrice: 0 },
        { key: "A|Standard|CAD", Id: "01u2", UnitPrice: 0 },
      ],
    },
  });
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.match((out.blockers ?? []).join(" | "), /all 2 captured price entries are 0\.00/);
});

test("freezeCatalog — ONE real price is enough; the zero-price blocker is not a coverage opinion", () => {
  // The negative half. This blocker says "nothing here is priced", not "not enough here is priced" —
  // judging how MUCH of a catalog should carry a price is a policy question and not this function's.
  const { paths, org } = scaffold({
    probe: probeOf({ products: ["LIVE", 1], pbes: ["LIVE", 2] }),
    catalog: {
      products: [{ key: "A", Id: "01t1", ProductCode: "A" }],
      pbes: [
        { key: "A|Standard|USD", Id: "01u1", UnitPrice: 0 },
        { key: "A|Standard|CAD", Id: "01u2", UnitPrice: 12.5 },
      ],
    },
  });
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, true, "a capture with any real price is not blocked on that ground");
});

test("freezeCatalog — a capture with NO price entries at all is not blocked on price", () => {
  // The other negative half, and it is the one that would misfire: `unitPriceSum` is 0 for an empty PBE
  // axis too. A catalog-structure org with no pricing yet is a legitimate thing to baseline, and
  // blocking it would make the gate fire on captures it has nothing to say about.
  const { paths, org } = scaffold();
  const out = freezeCatalog({ paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT });
  assert.equal(out.ok, true);
});

test("freezeCatalog — the scope blockers are overridable by force, and RECORDED in the etalon", () => {
  // Every blocker is a statement, not a wall: an engagement may have a defensible reason to freeze a
  // partial capture. What must not happen is freezing one silently, so the override is written down.
  const { paths, org } = scaffold({
    scope: {
      strategy: "sample",
      productCount: 2,
      pbeCount: 0,
      truncated: true,
      coversAllProducts: false,
      fellThrough: { catalog: "axis \"categoryProducts\" is EMPTY on this org" },
    },
  });
  const out = freezeCatalog({
    paths, org, label: "raw-catalog", frozenBy: "a-test", now: FROZEN_AT, force: true,
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.forced.length, 2, "both scope blockers travel with the etalon");
  const onDisk = JSON.parse(readFileSync(out.file, "utf-8")) as Record<string, unknown>;
  assert.deepEqual(onDisk["forced"], out.forced, "the FILE carries what was overridden, not just the result");
  assert.ok(
    JSON.stringify(onDisk["forced"]).includes("fell through"),
    "a reader who opens the etalon months later learns it was forced, and on what grounds",
  );
});

// ── Whose prices ──
//
// The reports directory is engagement-wide; a sweep of one org could be frozen as another's etalon, and the
// baseline recorded the org typed at freeze time.

test("freezePricedFromRun — a sweep of ANOTHER org is refused, whatever --force says", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-other", { org: "org-a" });
  const out = freezePricedFromRun({ paths, org, label: "x", frozenBy: "a-test", fromRun: "20260730-090000-other", now: FROZEN_AT, force: true });
  assert.equal(out.ok, false);
  assert.equal(!out.ok && out.refusal, "wrong-org");
  assert.match(!out.ok ? out.message : "", /measured org "org-a", not "demo"/);
});

test("freezePricedFromRun — an older sweep that records no org needs --force, and says why", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-old", { org: undefined });
  const refused = freezePricedFromRun({ paths, org, label: "y", frozenBy: "a-test", fromRun: "20260730-090000-old", now: FROZEN_AT });
  assert.equal(!refused.ok && refused.refusal, "wrong-org");
  const forced = freezePricedFromRun({ paths, org, label: "y", frozenBy: "a-test", fromRun: "20260730-090000-old", now: FROZEN_AT, force: true });
  assert.equal(forced.ok, true);
});

test("freezePricedFromRun — a product priced but FAILED by its own checks is a blocker, named with what failed", () => {
  const { paths, org } = scaffold();
  const runId = "20260730-090000-run-failed";
  sweepOnDisk(paths, runId, {
    outcomes: [
      {
        code: "A",
        verdict: "FAILED",
        failures: [{ what: "net total", expected: "10", actual: "999" }],
        prices: { lines: [{ productCode: "A", unitPrice: 999 }], grandTotal: 999 },
      },
    ],
  });
  const refused = freezePricedFromRun({ paths, org, label: "failed-prices", frozenBy: "a-test", fromRun: runId, now: FROZEN_AT });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.refusal, "blockers");
  assert.match(refused.blockers?.join(" ") ?? "", /A \(FAILED: net total — got 999, expected 10\)/);
  // Forced, it freezes — and the etalon carries the reason it was forced.
  const forced = freezePricedFromRun({ paths, org, label: "failed-prices", frozenBy: "a-test", fromRun: runId, now: FROZEN_AT, force: true });
  assert.equal(forced.ok, true);
  if (!forced.ok) return;
  assert.match(forced.forced.join(" "), /FAILED the run's own checks/);
});

// ── A sweep is a source only once it is PUBLISHED ──
//
// Before the run-result store, a freeze read whatever `report.json` sat in the directory. A sweep whose
// writer died after `report.json` and before the rest of its result — or a torn file — read as finished.

test("freezePricedFromRun — an UNPUBLISHED sweep is refused by name, and --force does not override it", () => {
  const { paths, org } = scaffold();
  const runId = "20260730-090000-unpublished";
  sweepOnDisk(paths, runId, {}, "unpublished");
  for (const force of [false, true]) {
    const out = freezePricedFromRun({ paths, org, label: "half", frozenBy: "a-test", fromRun: runId, now: FROZEN_AT, force });
    assert.equal(out.ok, false, `force=${force}: a sweep nobody finished writing is not baseline material`);
    if (out.ok) return;
    assert.equal(out.refusal, "no-run");
    assert.match(out.message, /never published/);
  }
  assert.equal(existsSync(paths.baselineFile(org, "priced", "half")), false, "nothing was written");
});

test("freezePricedFromRun — a CORRUPT sweep is refused as corrupt, not as a missing run", () => {
  const { paths, org } = scaffold();
  const runId = "20260730-090000-torn";
  mkdirSync(paths.reportDir(runId), { recursive: true });
  writeFileSync(join(paths.reportDir(runId), "report.json"), '{ "kind": "bulk-sw');
  const out = freezePricedFromRun({ paths, org, label: "torn", frozenBy: "a-test", fromRun: runId, now: FROZEN_AT, force: true });
  assert.equal(out.ok, false);
  assert.match(!out.ok ? out.message : "", /corrupt — report\.json is not valid JSON/);
});

test("freezePricedFromRun — a LEGACY sweep (no manifest, no formatVersion) needs --force, and the etalon records why", () => {
  const { paths, org } = scaffold();
  const runId = "20260730-090000-legacy";
  sweepOnDisk(paths, runId, {}, "legacy");
  const refused = freezePricedFromRun({ paths, org, label: "old", frozenBy: "a-test", fromRun: runId, now: FROZEN_AT });
  assert.equal(!refused.ok && refused.refusal, "blockers");
  assert.match((!refused.ok && refused.blockers?.join(" ")) || "", /written before results were published/);
  const forced = freezePricedFromRun({ paths, org, label: "old", frozenBy: "a-test", fromRun: runId, now: FROZEN_AT, force: true });
  assert.equal(forced.ok, true);
  if (!forced.ok) return;
  const onDisk = JSON.parse(readFileSync(forced.file, "utf-8")) as { forced: string[] };
  assert.match(onDisk.forced.join(" "), /written before results were published/, "the etalon says it was frozen from a legacy sweep");
});

test("freezePricedFromRun — the etalon is written whole: no temp file is left beside it", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20260730-090000-atomic");
  const out = freezePricedFromRun({ paths, org, label: "atomic", frozenBy: "a-test", fromRun: "20260730-090000-atomic", now: FROZEN_AT });
  assert.equal(out.ok, true);
  assert.deepEqual(readdirSync(paths.baselinesDir(org, "priced")), ["atomic.json"]);
});

test("freeze — zero usable products is refused even with --force (it wrote an empty etalon)", () => {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-freeze-empty-")));
  const sweepId = "20261014-000003-empty1";
  mkdirSync(paths.reportDir(sweepId), { recursive: true });
  writeFileSync(
    join(paths.reportDir(sweepId), "report.json"),
    JSON.stringify({ kind: "bulk-sweep", runId: sweepId, org: "demo", release: "68.0", outcomes: [{ code: "A", verdict: "PASSED" }] }),
  );
  const froze = freezePricedFromRun({ paths, org: "demo", label: "empty", frozenBy: "a-test", fromRun: sweepId, force: true });
  assert.equal(froze.ok, false);
  assert.match(!froze.ok ? froze.message : "", /--force cannot make an empty etalon useful/);
});

test("freezePricedFromRun — the unit's pricing context is frozen with its prices", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20261014-090000-ctx001");
  const out = freezePricedFromRun({ paths, org, label: "with-context", frozenBy: "a-test", fromRun: "20261014-090000-ctx001", now: FROZEN_AT });
  assert.equal(out.ok, true, !out.ok ? out.message : "");
  const frozen = JSON.parse(readFileSync(paths.baselineFile(org, "priced", "with-context"), "utf-8")) as PricedBaseline;
  assert.equal(frozen.products[0]!.context?.quantity, 1);
  assert.equal(frozen.products[0]!.context?.discountPercent, 0);
});

test("freezePricedFromRun — a sweep from before contexts were recorded is a BLOCKER: every comparison would be UNKNOWN", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20261014-090000-ctx002", {
    outcomes: [{ code: "A", verdict: "PASSED", prices: { lines: [{ productCode: "A", unitPrice: 10 }], subtotal: 10, grandTotal: 10 } }],
  });
  const out = freezePricedFromRun({ paths, org, label: "no-context", frozenBy: "a-test", fromRun: "20261014-090000-ctx002", now: FROZEN_AT });
  assert.equal(out.ok, false);
  assert.match((!out.ok && out.blockers?.join(" ")) || "", /1 product\(s\) carry no pricing context .* UNKNOWN — re-run the sweep: A/);
});

// ══ Candidate and approved — a snapshot of what pricing returned is not a statement that it is right ══
//
// The first priced etalon is a snapshot: it detects that a computed price CHANGED, and proves nothing about
// whether the business charges that price. So a freeze writes a CANDIDATE, and an etalon a person approved is
// never replaced by a freeze — earlier prior art wrote straight over its golden files and recorded nobody's
// approval, and an approved etalon silently replaced by a later snapshot is the one loss nothing downstream can see.

const pricedFile = (paths: ReturnType<typeof engagementPaths>, label: string) =>
  JSON.parse(readFileSync(paths.baselineFile("demo", "priced", label), "utf-8")) as PricedBaseline & Record<string, unknown>;

test("freezePricedFromRun — a freeze writes a CANDIDATE, with the build and each product's own run as provenance", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20261015-090000-cand01", {
    buildSha: "c299b8a0000000000000000000000000000000000",
    outcomes: [
      {
        code: "A",
        verdict: "PASSED",
        runId: "20261015-090000-cand01_p001",
        cleanup: { status: "cleaned" },
        prices: {
          lines: [{ productCode: "A", unitPrice: 4.5 }],
          contexts: { A: { currency: "USD", pricebook: "Standard Price Book", quantity: 1, discountPercent: 0, attributes: {}, productsOnQuote: 1 } },
        },
      },
    ],
  });
  const out = freezePricedFromRun({ paths, org, label: "smoke-candidate", frozenBy: "a-test", fromRun: "20261015-090000-cand01", now: FROZEN_AT });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.status, "candidate");
  assert.equal(out.build, "c299b8a0000000000000000000000000000000000", "the result names the SWEEP's build, so a door can say it");
  const written = pricedFile(paths, "smoke-candidate");
  assert.equal(written.status, "candidate", "a snapshot of what pricing returned is a candidate until a person approves it");
  assert.equal(written.build, "c299b8a0000000000000000000000000000000000");
  assert.equal(written.products[0]?.run, "20261015-090000-cand01_p001", "the product's evidence — its report holds the entry Id and the quote");
});

test("freezePricedFromRun — an APPROVED etalon is never replaced by a freeze, not even with replace and force", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20261015-090000-appr01");
  const first = freezePricedFromRun({ paths, org, label: "approved-one", frozenBy: "a-test", fromRun: "20261015-090000-appr01", now: FROZEN_AT });
  assert.ok(first.ok);
  // A person approved it (the act itself is outside this test; the file is what a freeze reads).
  const file = paths.baselineFile("demo", "priced", "approved-one");
  const approved = { ...pricedFile(paths, "approved-one"), status: "approved" };
  writeFileSync(file, JSON.stringify(approved));
  const again = freezePricedFromRun({
    paths, org, label: "approved-one", frozenBy: "a-test", fromRun: "20261015-090000-appr01", replace: true, force: true, now: FROZEN_AT,
  });
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.refusal, "approved-etalon");
  assert.equal(pricedFile(paths, "approved-one").status, "approved", "the approved file is untouched");
});

test("freezePricedFromRun — an etalon that records no status is protected like an approved one; a candidate is replaceable", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20261015-090000-old001");
  freezePricedFromRun({ paths, org, label: "old-etalon", frozenBy: "a-test", fromRun: "20261015-090000-old001", now: FROZEN_AT });
  const file = paths.baselineFile("demo", "priced", "old-etalon");
  const { status: _s, ...legacy } = pricedFile(paths, "old-etalon");
  writeFileSync(file, JSON.stringify(legacy));
  const overLegacy = freezePricedFromRun({ paths, org, label: "old-etalon", frozenBy: "a-test", fromRun: "20261015-090000-old001", replace: true, now: FROZEN_AT });
  assert.equal(overLegacy.ok, false, "written before statuses: nobody can say it was not approved");
  sweepOnDisk(paths, "20261015-090000-cand02");
  freezePricedFromRun({ paths, org, label: "a-candidate", frozenBy: "a-test", fromRun: "20261015-090000-cand02", now: FROZEN_AT });
  const overCandidate = freezePricedFromRun({ paths, org, label: "a-candidate", frozenBy: "a-test", fromRun: "20261015-090000-cand02", replace: true, now: new Date("2026-10-16T10:00:00.000Z") });
  assert.equal(overCandidate.ok, true, "a candidate is a snapshot, and a newer snapshot may replace it (archived)");
  // A sweep that recorded no build yields no build — never the freezer's own, which priced nothing.
  assert.equal(overCandidate.ok && "build" in overCandidate, false);
  assert.equal("build" in pricedFile(paths, "a-candidate"), false);
});

test("freezePricedFromRun — a product whose cleanup did not finish blocks the freeze: an incomplete collection is not a baseline", () => {
  const { paths, org } = scaffold();
  sweepOnDisk(paths, "20261015-090000-left01", {
    outcomes: [
      {
        code: "A",
        verdict: "PASSED",
        cleanup: { status: "incomplete", openLines: 2 },
        prices: {
          lines: [{ productCode: "A", unitPrice: 4.5 }],
          contexts: { A: { currency: "USD", pricebook: "Standard Price Book", quantity: 1, discountPercent: 0, attributes: {}, productsOnQuote: 1 } },
        },
      },
    ],
  });
  const out = freezePricedFromRun({ paths, org, label: "left-behind", frozenBy: "a-test", fromRun: "20261015-090000-left01", now: FROZEN_AT });
  assert.equal(out.ok, false);
  if (!out.ok) assert.ok(out.blockers?.some((b) => /cleanup did not finish/.test(b) && /A/.test(b)), JSON.stringify(out.blockers));
});
