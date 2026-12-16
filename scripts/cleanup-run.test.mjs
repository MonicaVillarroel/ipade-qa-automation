// ══════════════════════════════════════════════════════════
// ── cleanup — what the command refuses before it reads anything ──
// ══════════════════════════════════════════════════════════
//
// `--run` names ONE run. Several runs at once, a sweep's children by the sweep's id, a width for batched
// deletes: none of those doors exists, and asking for one is a refusal that deletes nothing — said before the
// org config is even read, so these tests need no org and no ledger.

import { strict as assert } from "node:assert";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnCliAsync } from "./lib/cli.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (...args) => spawnCliAsync("npm", ["run", "--silent", "cleanup", "--", "custom/none/org/none.json", ...args], { cwd: ROOT });

test("cleanup — two run ids in one --run is refused: nothing is read, nothing is deleted", async () => {
  const got = await run("--run", "20260101-000000-aaaaaa,20260101-000000-bbbbbb");
  assert.equal(got.status, 2, String(got.stderr));
  assert.match(String(got.stderr), /--run takes ONE run id \(2 were given\)\. Nothing was deleted\./);
});

// Each must be refused AS AN UNKNOWN FLAG, by name, with the usage exit code — a refusal for any other reason
// (the config that does not exist, for one) would pass a weaker assertion while the flag was accepted again.
for (const [flag, value] of [["--sweep", "20260101-000000-aaaaaa"], ["--width", "5"]]) {
  test(`cleanup — ${flag} is not a flag of this command: refused by name before the org config is looked at`, async () => {
    const got = await run(flag, value);
    const said = `${got.stdout}\n${got.stderr}`;
    assert.equal(got.status, 2, said);
    assert.match(said, new RegExp(`unknown flag ${flag}\\b`));
    assert.match(said, /This command accepts: --run --all --keep/);
    assert.doesNotMatch(said, /none\.json|ENOENT|no such file|org config/i, "the refusal came before the config was read");
  });
}
