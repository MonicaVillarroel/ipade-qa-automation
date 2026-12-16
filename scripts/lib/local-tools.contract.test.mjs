// The project's own tools reach every command: a bare `sf` resolves to the project's install when that is the
// only one, and no npm entry point is left without the bootstrap.

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyLocalTools } from "./local-tools.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BOOT = "--import ./scripts/lib/local-tools.mjs";

test("a bare `sf` resolves to the project's own install when only that exists", { skip: process.platform === "win32" && "a POSIX shell script stands in for the CLI" }, () => {
  const root = mkdtempSync(join(tmpdir(), "local-tools-"));
  try {
    const bin = join(root, ".sf-cli", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "sf"), "#!/bin/sh\necho PROJECT-LOCAL-SF\n");
    chmodSync(join(bin, "sf"), 0o755);
    // A PATH with the system's own folders only: no Salesforce CLI of the person's is on it.
    const bare = { PATH: "/usr/bin:/bin" };
    assert.notEqual(spawnSync("sf", ["--version"], { env: bare, encoding: "utf8" }).stdout?.trim(), "PROJECT-LOCAL-SF", "the control: without the bootstrap it is not found");
    const env = { ...bare };
    const added = applyLocalTools(root, env);
    assert.ok(added.includes(bin), `the project's CLI folder joins the PATH: ${added.join(", ")}`);
    const r = spawnSync("sf", ["--version"], { env, encoding: "utf8" });
    assert.equal(r.stdout.trim(), "PROJECT-LOCAL-SF", r.error?.message ?? r.stderr);
    // The person's own folders stay in front: theirs wins when both exist.
    assert.ok(env.PATH.startsWith("/usr/bin:/bin:"), env.PATH);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nothing installed in the project: the PATH is left as it is", () => {
  const root = mkdtempSync(join(tmpdir(), "local-tools-none-"));
  try {
    const env = { PATH: `${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}/usr/bin` };
    const before = env.PATH;
    assert.deepEqual(applyLocalTools(root, env), []);
    assert.equal(env.PATH, before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every npm script that starts a file of this repository loads the bootstrap first", () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  // Scripts that start no file of ours, or must run before anything is installed and touch no org.
  const exempt = new Set(["preinstall"]);
  const missing = [];
  for (const [name, cmd] of Object.entries(scripts)) {
    if (exempt.has(name)) continue;
    const startsOurFile = /^(tsx|node)\s/.test(cmd) && /\s(kit|scripts)\/[\w./-]+\.(ts|mjs)(\s|$)/.test(cmd);
    if (startsOurFile && !cmd.includes(BOOT)) missing.push(`${name}: ${cmd}`);
  }
  assert.deepEqual(missing, [], `these commands would not find a Salesforce CLI or Node installed into the project:\n${missing.join("\n")}`);
  // The check sees a command without it.
  assert.equal(/^(tsx|node)\s/.test("tsx kit/cli.ts list") && !"tsx kit/cli.ts list".includes(BOOT), true);
});
