import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LOCAL_SF_DIR,
  NODE_FLOOR,
  declinedNote,
  depsState,
  findSf,
  enginesNodeMajor,
  installPlan,
  isYes,
  machineChecks,
  checkBrowser,
  npmCommand,
  withLocalTools,
} from "./machine.mjs";

// The machine half of onboarding: what `doctor` reports and `setup` installs. Each case runs on real files
// in a temp directory; nothing here installs anything.

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const tmp = (p) => mkdtempSync(join(tmpdir(), `rlm-machine-${p}-`));

test("machine — the Node floor is package.json's engines.node (the file cannot read it, so the test does)", () => {
  assert.equal(enginesNodeMajor(REPO), NODE_FLOOR);
});

test("machine — npm is the one beside the running Node, in both distribution layouts; PATH only as a last resort", () => {
  const unix = tmp("unix");
  mkdirSync(join(unix, "bin"));
  mkdirSync(join(unix, "lib", "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(unix, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "");
  const u = npmCommand(join(unix, "bin", "node"), "darwin");
  assert.equal(u.cmd, join(unix, "bin", "node"));
  assert.deepEqual(u.pre, [join(unix, "bin", "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")]);

  const win = tmp("win");
  mkdirSync(join(win, "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(win, "node_modules", "npm", "bin", "npm-cli.js"), "");
  const w = npmCommand(join(win, "node.exe"), "win32");
  assert.deepEqual(w, { cmd: join(win, "node.exe"), pre: [join(win, "node_modules", "npm", "bin", "npm-cli.js")] });

  assert.deepEqual(npmCommand(join(tmp("bare"), "node"), "linux"), { cmd: "npm", pre: [] }, "no npm beside Node → PATH");
});

test("machine — dependencies: missing, then ok, then STALE once the manifest moves after the install", () => {
  const root = tmp("deps");
  writeFileSync(join(root, "package.json"), "{}");
  assert.equal(depsState(root), "missing");
  mkdirSync(join(root, "node_modules"));
  assert.equal(depsState(root), "missing", "a directory with no npm install record is not an install");
  writeFileSync(join(root, "node_modules", ".package-lock.json"), "{}");
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(root, "package.json"), past, past);
  assert.equal(depsState(root), "ok");
  const future = new Date(Date.now() + 60_000);
  utimesSync(join(root, "package.json"), future, future);
  assert.equal(depsState(root), "stale");
});

test("machine — the project-local sf bin joins PATH only when it exists, under the key the env already uses", () => {
  const root = tmp("tools");
  const nodeDir = dirname(process.execPath);
  const env = { Path: `C:\\one${delimiter}${nodeDir}` };
  assert.equal(withLocalTools(root, env, { globalBin: null }), env, "nothing installed locally and Node already on PATH → env untouched");
  const bin = join(root, LOCAL_SF_DIR, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const out = withLocalTools(root, env, { globalBin: null });
  assert.equal(out.Path, `C:\\one${delimiter}${nodeDir}${delimiter}${bin}`, "AFTER the person's PATH — their own install wins; and Windows spells it Path");
  assert.equal(out.PATH, undefined);
  const noNode = withLocalTools(root, { PATH: "/nowhere" }, { globalBin: null });
  assert.ok(noNode.PATH.split(delimiter).includes(nodeDir), "the running Node joins PATH, so a Node-script CLI can start");
});

test("machine — an sf that exists ONLY in npm's global bin, off PATH, is found and NOT offered for install", () => {
  // The regression this pins was measured on a real machine: a user prefix (`~/.npmrc` → prefix) held a
  // working sf outside PATH; a PATH-only search called it missing and the install that followed upgraded
  // that CLI in place. Here the global bin holds a stand-in that answers `--version`.
  const globalBin = tmp("globalbin");
  if (process.platform === "win32") {
    writeFileSync(join(globalBin, "sf.cmd"), "@echo @salesforce/cli/0.0.1-standin win32\r\n");
  } else {
    writeFileSync(join(globalBin, "sf"), "#!/bin/sh\necho '@salesforce/cli/0.0.1-standin darwin'\n", { mode: 0o755 });
  }
  const empty = tmp("empty-path");
  const env = { PATH: empty, PLAYWRIGHT_BROWSERS_PATH: empty };
  const rungs = machineChecks(tmp("root"), env, { globalBin });
  const sf = rungs.find((r) => r.id === "sf");
  assert.equal(sf.level, "ok", sf.text);
  assert.match(sf.text, /0\.0\.1-standin/, "the version came from the stand-in — nothing else answers with it");
  assert.match(sf.text, /not on PATH/, "and the person is told why sf will not work in their own terminal");
  assert.equal(installPlan(rungs).some((r) => r.id === "sf"), false, "an existing CLI is never replaced");
});

test("machine — an sf on the person's PATH wins over the project's .sf-cli", () => {
  const root = tmp("both");
  const localBin = join(root, LOCAL_SF_DIR, "node_modules", ".bin");
  mkdirSync(localBin, { recursive: true });
  const theirs = tmp("theirs");
  const name = process.platform === "win32" ? "sf.cmd" : "sf";
  writeFileSync(join(localBin, name), "", { mode: 0o755 });
  writeFileSync(join(theirs, name), "", { mode: 0o755 });
  assert.equal(findSf(root, { PATH: theirs }, { globalBin: null }), join(theirs, name));
});

test("machine — a CLI that exists but will not run is reported, never reinstalled", () => {
  const globalBin = tmp("brokenbin");
  if (process.platform === "win32") writeFileSync(join(globalBin, "sf.cmd"), "@exit /b 3\r\n");
  else writeFileSync(join(globalBin, "sf"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const empty = tmp("empty-path2");
  const sf = machineChecks(tmp("root"), { PATH: empty, PLAYWRIGHT_BROWSERS_PATH: empty }, { globalBin }).find((r) => r.id === "sf");
  assert.equal(sf.level, "warn");
  assert.match(sf.text, /would not run/);
  assert.equal(sf.install, undefined, "no install offered — replacing it is the person's decision");
});

test("machine — with no sf anywhere and no browser cache, both are reported AND offered for install", () => {
  const empty = tmp("empty");
  const rungs = machineChecks(tmp("root"), { PATH: empty, PLAYWRIGHT_BROWSERS_PATH: empty }, { globalBin: null });
  assert.deepEqual(rungs.map((r) => r.id), ["node", "deps", "sf", "browser"]);
  const sf = rungs.find((r) => r.id === "sf");
  assert.equal(sf.level, "fail");
  assert.match(sf.text, /Salesforce CLI is not installed/);
  assert.match(sf.install ?? "", /into this project/, "installed into the project, never globally");
  const browser = rungs.find((r) => r.id === "browser");
  assert.equal(browser.level, "warn", "API tests need no browser — never a failure");
  for (const r of rungs.filter((x) => x.level !== "ok")) assert.ok(r.fix, `${r.id} has a by-hand fix`);
  assert.deepEqual(installPlan(rungs).map((r) => r.id), ["deps", "sf", "browser"], "installed in this order: sf and the browser come after the dependencies");
});

test("machine — a decoy browser cache (an empty chromium-* folder) is NOT an installed browser", () => {
  // Measured: another project's leftover `chromium-obsolete-empty` read as "installed" under the old check,
  // which only looked for a directory name. The check now asks THIS project's Playwright which build it needs.
  const cache = tmp("pw-decoy");
  mkdirSync(join(cache, "chromium-obsolete-empty"));
  const b = checkBrowser(REPO, { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache });
  assert.equal(b.state, "missing", JSON.stringify(b));
  const rung = machineChecks(REPO, { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache }, { globalBin: null }).find((r) => r.id === "browser");
  assert.equal(rung.level, "warn");
  assert.match(rung.text, /persona role/, "the cost names the persona roles, not only UI tests");
  assert.ok(rung.install, "and setup offers to install it");
});

test("machine — without Playwright installed the browser is UNCHECKED, never assumed either way", () => {
  assert.deepEqual(checkBrowser(tmp("no-pw")), { state: "unchecked" });
});

test("machine — this machine's real browser cache: ok only if Playwright's own build STARTS", (t) => {
  const b = checkBrowser(REPO);
  if (b.state === "missing" || b.state === "unchecked") {
    t.skip(`INERT: no Playwright browser here (${b.state}), so the positive half was not exercised`);
    return;
  }
  assert.equal(b.state, "ok", JSON.stringify(b));
});

test("machine — declining says what it costs, and only the dependencies and sf stop a start", () => {
  const fail = (id) => ({ id, level: "fail" });
  assert.equal(declinedNote([fail("deps")]).canStart, false);
  assert.equal(declinedNote([fail("sf")]).canStart, false);
  assert.equal(declinedNote([{ id: "deps", level: "warn" }]).canStart, true, "a stale install still starts");
  const browserOnly = declinedNote([{ id: "browser", level: "warn" }]);
  assert.equal(browserOnly.canStart, true);
  assert.match(browserOnly.lines.join(" "), /persona role/, "the cost names the persona roles, not only UI tests");
});

test("machine — Enter is yes; no answer at all (Ctrl-C at the prompt) is NOT", () => {
  for (const a of ["", "y", "Yes", " Y "]) assert.equal(isYes(a), true, JSON.stringify(a));
  for (const a of ["n", "no", "x", null, undefined]) assert.equal(isYes(a), false, JSON.stringify(a));
});
