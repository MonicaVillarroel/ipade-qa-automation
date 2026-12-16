import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { AxisState } from "@rlm/contracts";
import { SURFACES, coverageBySurface, coverageOf, displayColumnsOf, type CoverageInput } from "./coverage";
import { AXES } from "./registry";

// ══════════════════════════════════════════════════════════
// ── The mapping is TOTAL, and that is a gate, not a claim ──
// ══════════════════════════════════════════════════════════
//
// An axis with no surface is invisible on every screen and nobody misses it — the failure this
// platform already paid for once, when LIVE objects sat in an org while no screen listed them.
// `surface` being required makes `tsc` refuse a MISSING one; this makes the SUM refuse a LOST one,
// which is the half a type cannot see: a surface value outside `SURFACES` type-checks fine and then
// renders on no tab.

test("every registered axis lands on exactly one of the seven surfaces", () => {
  const perSurface = SURFACES.map((s) => AXES.filter((a) => a.surface === s).length);
  const sum = perSurface.reduce((a, b) => a + b, 0);
  assert.equal(sum, AXES.length, "sum over surfaces must equal the registry — no axis lost, none twice");
  // `settings` is the one surface the base leaves empty: it holds what an engagement declares through its port.
  const empty = SURFACES.filter((s, i) => perSurface[i] === 0 && s !== "settings");
  assert.deepEqual(empty, [], `every surface owns at least one axis: ${perSurface.join(", ")}`);
});

test("no axis carries a surface outside the declared seven", () => {
  const declared = new Set<string>(SURFACES);
  const strays = AXES.filter((a) => !declared.has(a.surface)).map((a) => `${a.id}=${a.surface}`);
  assert.deepEqual(strays, [], "a stray surface renders on no tab while type-checking clean");
});

// ══════════════════════════════════════════════════════════
// ── The four states stay four ───────────────────────────────
// ══════════════════════════════════════════════════════════

const input = (
  states: Record<string, AxisState>,
  rowCounts: Record<string, number> = {},
): CoverageInput => ({ states, rowCounts });

test("LIVE and EMPTY on one surface are reported separately, never as one 'covered' count", () => {
  // The shape that produced the false sentence: a LIVE attribute library beside an EMPTY attachment
  // axis. One number would let the screen say "nothing here" while the definitions sit in the org.
  const cov = coverageOf(
    "attributes",
    input(
      { attributeDefinitions: "LIVE", productAttributes: "EMPTY" },
      { attributeDefinitions: 72, productAttributes: 0 },
    ),
  );
  assert.equal(cov.live, 1);
  assert.equal(cov.empty, 1);
  assert.equal(cov.rows, 72, "and the row total comes from the LIVE axis alone");
  const attached = cov.axes.find((a) => a.axis === "productAttributes");
  assert.equal(attached?.state, "EMPTY");
  assert.equal(attached?.rows, 0, "asked, and there are none");
});

test("an axis the probe never reported is UNKNOWN and still listed", () => {
  // Dropping it would make the screen claim complete coverage of whatever is left.
  const cov = coverageOf("catalog", input({ catalogs: "LIVE" }, { catalogs: 16 }));
  const listed = cov.axes.map((a) => a.axis);
  assert.ok(listed.length > 1, "the surface's other axes are present");
  assert.ok(cov.unknown >= 1, "and the ones nobody asked about are UNKNOWN");
  assert.equal(
    cov.axes.find((a) => a.axis === "classifications")?.state,
    "UNKNOWN",
    "no probe entry means not asked — which is not the same as empty",
  );
});

test("rows is null when the capture holds no entry, and 0 when it holds a zero", () => {
  const cov = coverageOf(
    "rules",
    input({ qualifications: "EMPTY", adjustmentSchedules: "ABSENT" }, { qualifications: 0 }),
  );
  assert.equal(cov.axes.find((a) => a.axis === "qualifications")?.rows, 0, "asked → 0");
  assert.equal(
    cov.axes.find((a) => a.axis === "adjustmentSchedules")?.rows,
    null,
    "not queryable → null, never 0: a count about an object that cannot be queried is false precision",
  );
});

// ══════════════════════════════════════════════════════════
// ── Weakened identity is surfaced, not hidden ──────────────
// ══════════════════════════════════════════════════════════

test("key fallbacks and collisions are carried onto the surface that shows those rows", () => {
  const cov = coverageOf("pricing", {
    states: { pbes: "LIVE", pricebooks: "LIVE" },
    rowCounts: { pbes: 973, pricebooks: 11 },
    keyHealth: {
      pbes: { rows: 973, fallbacks: 4, collisions: 0, collidingKeys: [] },
      pricebooks: { rows: 11, fallbacks: 0, collisions: 2, collidingKeys: ["x"] },
    },
  });
  assert.equal(cov.keyProblems, 2, "both kinds count — a screen showing them shows weakened identity");
  assert.equal(cov.axes.find((a) => a.axis === "pbes")?.keyFallbacks, 4);
  assert.equal(cov.axes.find((a) => a.axis === "pricebooks")?.keyCollisions, 2);
  assert.equal(
    cov.axes.find((a) => a.axis === "pbes")?.keyCollisions,
    undefined,
    "a clean count is omitted, not zero-filled",
  );
});

test("a capture's own gap reason reaches the axis row", () => {
  const cov = coverageOf("rules", {
    states: { qualifications: "EMPTY" },
    rowCounts: {},
    gaps: { qualifications: "no permission to read the qualification object" },
  });
  assert.match(cov.axes.find((a) => a.axis === "qualifications")?.gap ?? "", /no permission/);
});

test("coverageBySurface answers for all seven, in the offered order", () => {
  const all = coverageBySurface(input({}));
  assert.deepEqual(
    all.map((c) => c.surface),
    [...SURFACES],
  );
  assert.equal(
    all.reduce((n, c) => n + c.axes.length, 0),
    AXES.length,
    "and together they still account for every axis",
  );
});

// ══════════════════════════════════════════════════════════
// ── displayColumnsOf — derived, and it must stay derived ───
// ══════════════════════════════════════════════════════════

test("displayColumnsOf takes identity, meaning, money and the window — in that order, deduped", () => {
  const columns = displayColumnsOf({
    id: "pbes",
    surface: "pricing",
    object: "AnObject",
    keyFields: ["A.Code", "B.Name"],
    naturalFields: ["B.Name", "C.Label"], // a repeat, to prove the dedupe
    moneyFields: ["UnitPrice"],
    effectiveWindow: { from: "EffectiveFrom", to: "EffectiveTo" },
    scoped: false,
  });
  assert.deepEqual(columns, ["A.Code", "B.Name", "C.Label", "UnitPrice", "EffectiveFrom", "EffectiveTo"]);
});

test("displayColumnsOf on a key-only axis is the key — never a renderer's list of favourites", () => {
  // The negative half: an axis declaring nothing but its key must yield nothing but its key. If this
  // ever returns more, a default field list has been introduced somewhere and it is a fact about one
  // org living in code (hard rule #2).
  const columns = displayColumnsOf({
    id: "sellingModels",
    surface: "products",
    object: "AnObject",
    keyFields: ["Name"],
    scoped: false,
  });
  assert.deepEqual(columns, ["Name"]);
});

test("every registered axis yields at least one display column", () => {
  // A screen with zero columns for an axis renders an empty table and reads as "no data" — the same
  // collapse this module exists to refuse, one level down.
  const empty = AXES.filter((a) => displayColumnsOf(a).length === 0).map((a) => a.id);
  assert.deepEqual(empty, [], "an axis with no columns cannot be shown honestly");
});
