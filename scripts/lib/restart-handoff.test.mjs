import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { handoffFileFor, nextConfigAfterRestart } from "./restart-handoff.mjs";

// ↻ Restart must come back on the org the server was switched to — and only ever on a config of THIS launch's
// own org directory, named after its org. Each case is real files in a temp engagement.

function engagement() {
  const root = mkdtempSync(join(tmpdir(), "rlm-handoff-"));
  mkdirSync(join(root, "org"));
  for (const org of ["org-a", "org-b"]) writeFileSync(join(root, "org", `${org}.json`), JSON.stringify({ org }));
  writeFileSync(join(root, "org", "copied.json"), JSON.stringify({ org: "org-a" }));
  mkdirSync(join(root, "elsewhere"));
  writeFileSync(join(root, "elsewhere", "org-c.json"), JSON.stringify({ org: "org-c" }));
  return root;
}

test("restart handoff — the switched-to config is taken, and the handoff is consumed", () => {
  const root = engagement();
  const h = join(root, "h.json");
  writeFileSync(h, JSON.stringify({ configPath: "org/org-b.json", org: "org-b" }));
  assert.deepEqual(nextConfigAfterRestart(h, "org/org-a.json", root), { config: "org/org-b.json" });
  assert.equal(existsSync(h), false, "consumed — a later crash-restart does not replay it");
  assert.deepEqual(nextConfigAfterRestart(h, "org/org-b.json", root), { config: "org/org-b.json" }, "no handoff → the current config");
});

test("restart handoff — a config outside this launch's org directory, a copied file, or a missing one is REFUSED", () => {
  const root = engagement();
  const h = join(root, "h.json");
  for (const [configPath, why] of [
    ["elsewhere/org-c.json", /outside this launch's org directory/],
    ["org/copied.json", /does not name its own org/],
    ["org/nope.json", /does not exist/],
    ["", /names no config/],
  ]) {
    writeFileSync(h, JSON.stringify({ configPath }));
    const out = nextConfigAfterRestart(h, "org/org-a.json", root);
    assert.equal(out.config, "org/org-a.json", configPath);
    assert.match(out.note ?? "", why, configPath);
  }
});

test("restart handoff — one file per launcher (port AND pid): two launchers never share a choice", () => {
  assert.notEqual(handoffFileFor(4331, 100), handoffFileFor(4332, 100));
  assert.notEqual(handoffFileFor(4331, 100), handoffFileFor(4331, 101));
});
