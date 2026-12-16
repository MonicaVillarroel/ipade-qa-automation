import { strict as assert } from "node:assert";
import { test } from "node:test";
import { nameContainsQuery, pendingCountText, waitForTextGone } from "./evidence";

// ══════════════════════════════════════════════════════════
// ── The needle a counter-wait must use, and why not `(0)` ──
// ══════════════════════════════════════════════════════════
//
// `waitForTextGone` answers "the page has stopped saying this". That is the right question for an overlay
// and the wrong one for a counter, because a counter never stops saying something — it says something ELSE.
// Waiting for a fixed `New Quote Line Items (0)` therefore only measures the FIRST add of a loop; by the
// second, `(0)` is already gone and the wait returns before the browser has done anything.
//
// The first test below pins that mechanism rather than describing it, because it is the reason the step
// reads the count before it clicks.

const LABEL = "New Quote Line Items";

test("waitForTextGone returns true IMMEDIATELY when the needle is already absent", async () => {
  let reads = 0;
  const browser = {
    visibleText: async () => {
      reads++;
      return `${LABEL} (2)`;
    },
  };
  const started = Date.now();
  assert.equal(await waitForTextGone(browser, `${LABEL} (0)`, 5000), true);
  // One read, no polling: it never waited for anything. Harmless for an overlay, and the whole bug for a
  // counter that left zero on some earlier iteration.
  assert.equal(reads, 1);
  assert.ok(Date.now() - started < 400, "it must not have slept");
});

test("pendingCountText reads the count the page is showing, verbatim", () => {
  assert.equal(pendingCountText(`Catalog\n${LABEL} (0)\nSave Quote`, LABEL), `${LABEL} (0)`);
  assert.equal(pendingCountText(`${LABEL} (7)`, LABEL), `${LABEL} (7)`);
  // Whatever spacing the platform renders is part of the needle, since the caller compares with `includes`.
  assert.equal(pendingCountText(`${LABEL}  ( 12 )`, LABEL), `${LABEL}  ( 12 )`);
});

test("pendingCountText is null when the counter is not on screen — the caller then falls back", () => {
  assert.equal(pendingCountText("Catalog\nSave Quote", LABEL), null);
  // The label alone, with no count, is not a counter. A page mid-render must not be read as `(0)`.
  assert.equal(pendingCountText(`${LABEL}`, LABEL), null);
});

test("pendingCountText treats the label as text, never as a pattern", () => {
  // A scenario supplies this label, so a regex metacharacter in it must not change what is matched.
  assert.equal(pendingCountText("Items (a+b) (3)", "Items (a+b)"), "Items (a+b) (3)");
  assert.equal(pendingCountText("Items axb (3)", "Items (a+b)"), null);
});

test("a count that CHANGED reads as gone, and one that did not still reads as present", async () => {
  const at = (n: number) => ({ visibleText: async () => `${LABEL} (${n})` });

  // The needle read before the click was `(2)`; the page now says `(3)`, so the add registered.
  assert.equal(await waitForTextGone(at(3), `${LABEL} (2)`, 100), true);
  // Still `(2)` — nothing happened, and the step must refuse rather than press a disabled Save Quote.
  assert.equal(await waitForTextGone(at(2), `${LABEL} (2)`, 100), false);
  // `(2)` must not false-match inside `(12)`: the literal `(` is part of the needle.
  assert.equal(await waitForTextGone(at(12), `${LABEL} (2)`, 100), true);
});

// ══ Finding what a UI save made, when the org RENAMES it ══

test("nameContainsQuery — CONTAINS the typed name, so an org-decorated name is still found", () => {
  const q = nameContainsQuery("Opportunity", "Test_XX_U_0925_1200_ab12cd");
  assert.match(q, /WHERE Name LIKE '%.*%'/);
  // Measured shape of the decorated name: a prefix, the typed name, the record type, a date — found by containment.
  assert.ok(!q.includes("Name = "), "equality missed the renamed record and left it unrecorded");
});

test("nameContainsQuery — NEGATIVE: every `_` is escaped, or it matches ANY character", () => {
  const q = nameContainsQuery("Opportunity", "Test_XX_U_0925_1200_ab12cd");
  assert.equal(q.match(/(?<!\\)_/g), null, "no bare underscore may reach the LIKE pattern");
  assert.ok(q.includes("Test\\_XX\\_U"), "escaped as \\_");
  assert.ok(nameContainsQuery("Account", "it's 100%").includes("it\\'s 100\\%"), "quote and % escaped too");
});
