// One Login As at a time on an org (kit/slots.ts `switchTurn`, 2026-12-12).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "switch-turn-"));
process.env["QA_KIT_SLOTS_DIR"] = dir;

test("a turn is taken, held against a second taker, and given back", async () => {
  const { switchTurn } = await import("./slots");
  const give = await switchTurn("zz-org");
  assert.ok(existsSync(join(dir, "zz-org", ".login-as")));
  let second = false;
  const waiting = switchTurn("zz-org").then((g) => {
    second = true;
    return g;
  });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(second, false, "the second switch waits while the first holds its turn");
  give();
  const give2 = await waiting;
  assert.equal(second, true);
  give2();
  assert.ok(!existsSync(join(dir, "zz-org", ".login-as")), "given back: no file left");
  give2(); // twice is harmless
});

test("a turn left by a process that is gone is taken over; a long wait goes on without the turn and says so", async () => {
  const { switchTurn } = await import("./slots");
  mkdirSync(join(dir, "zz-dead"), { recursive: true });
  writeFileSync(join(dir, "zz-dead", ".login-as"), "999999999 1");
  const give = await switchTurn("zz-dead");
  give();
  const held = await switchTurn("zz-slow");
  const said: string[] = [];
  const noTurn = await switchTurn("zz-slow", { waitMs: 400, say: (l) => said.push(l) });
  assert.ok(said.some((l) => /going on without waiting/.test(l)), said.join(" | "));
  noTurn();
  assert.ok(existsSync(join(dir, "zz-slow", ".login-as")), "the holder's turn is not taken from it");
  held();
});
