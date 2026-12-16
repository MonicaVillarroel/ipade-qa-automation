import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cleanupRequestError, confirmLeasedTargets, isSweepChild, selectCleanupTargets } from "./targets";

// What an explicit cleanup acts on — the rules that keep a deliberate act deliberate.

const SWEEP = "20261027-182716-678af9";
const ledger = {
  open: new Map([["20261027-100000-aaaaaa", 1], ["20261027-100001-bbbbbb", 1]]),
  retained: new Map([
    [`${SWEEP}_p001`, "kept"],
    [`${SWEEP}_p002`, "kept"],
    [`${SWEEP}_p003`, "kept"],
    [`${SWEEP}_pilot`, "kept"], // starts the same way, is not a product run
    [`${SWEEP}9_p001`, "kept"], // a different sweep whose id merely extends this one
    ["20261023-114609-a40d78", "kept on purpose"],
  ]),
  live: new Map([[`${SWEEP}_p003`, 1]]),
};

test("--sweep — exactly that sweep's KEPT product runs; a live one is skipped and reported, never a prefix match", () => {
  const out = selectCleanupTargets(ledger, { sweep: SWEEP });
  assert.deepEqual(out.targets, [`${SWEEP}_p001`, `${SWEEP}_p002`]);
  assert.deepEqual(out.running, [`${SWEEP}_p003`], "held by a live process — reported, not touched");
  assert.equal(isSweepChild(`${SWEEP}_pilot`, SWEEP), false);
  assert.equal(isSweepChild(`${SWEEP}9_p001`, SWEEP), false);
  assert.equal(isSweepChild(`${SWEEP}_p`, SWEEP), false);
});

test("--all — every open run and never a kept one", () => {
  const out = selectCleanupTargets(ledger, { all: true });
  assert.deepEqual(out.targets, ["20261027-100000-aaaaaa", "20261027-100001-bbbbbb"]);
  assert.equal(out.targets.some((r) => ledger.retained.has(r)), false);
});

test("--run a,b,c — exactly the runs named, kept ones included; an unknown id is reported", () => {
  const out = selectCleanupTargets(ledger, { runs: ["20261023-114609-a40d78", "20261027-100000-aaaaaa", "nope"] });
  assert.deepEqual(out.targets, ["20261023-114609-a40d78", "20261027-100000-aaaaaa"]);
  assert.deepEqual(out.unknown, ["nope"]);
});

test("nothing named — nothing selected: listing stays the default", () => {
  assert.deepEqual(selectCleanupTargets(ledger, {}), { targets: [], running: [], unknown: [] });
});

test("under the lease — the mode's rules again: an open run KEPT meanwhile is not taken by --all; --run still may", () => {
  const run = "20261027-100000-aaaaaa";
  const before = { open: new Map([[run, 1]]), retained: new Map<string, unknown>(), live: new Map<string, unknown>() };
  assert.deepEqual(selectCleanupTargets(before, { all: true }).targets, [run], "selected while open");
  // Another process kept it and released its lease; ours is now the only holder.
  const now = { open: new Map<string, unknown>(), retained: new Map([[run, "kept"]]), live: new Map([[run, "our own lease"]]) };
  assert.deepEqual(confirmLeasedTargets(now, { all: true }, [run]), [], "--all never takes a kept run, however it got there");
  assert.deepEqual(confirmLeasedTargets(now, { runs: [run] }, [run]), [run], "naming it is still the way to remove it");
  const gone = { open: new Map<string, unknown>(), retained: new Map<string, unknown>(), live: new Map([[`${SWEEP}_p001`, "ours"]]) };
  assert.deepEqual(confirmLeasedTargets(gone, { sweep: SWEEP }, [`${SWEEP}_p001`]), [], "finalized meanwhile — nothing left");
});

test("one kind of selection at a time", () => {
  assert.match(cleanupRequestError({ all: true, sweep: SWEEP }) ?? "", /--all and --sweep select different runs/);
  assert.match(cleanupRequestError({ runs: ["a"], sweep: SWEEP }) ?? "", /--run and --sweep/);
  assert.match(cleanupRequestError({ sweep: "../x" }) ?? "", /--sweep takes a sweep's run id/);
  assert.equal(cleanupRequestError({ sweep: SWEEP }), null);
});
