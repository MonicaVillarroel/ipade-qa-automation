// ══════════════════════════════════════════════════════════
// ── pre-push — the declared destination passes, everything else is refused ──
// ══════════════════════════════════════════════════════════
//
// The hook is run for REAL with `sh`, the way git runs it, inside a throwaway repository — so the
// allowlist it reads is the throwaway's `.push-target`, never this repository's.
//
// The CRLF case is the one that matters most and is invisible on macOS: a `.push-target` saved with
// Windows line endings made every destination mismatch, refusing EVERY push. `.gitattributes` pins the
// file to LF; this pins the hook's own defence, so neither half depends on the other.

import { strict as assert } from "node:assert";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnCli } from "./lib/cli.mjs";

const HOOK = join(fileURLToPath(new URL(".", import.meta.url)), "hooks", "pre-push");
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A git repository whose `.push-target` holds `content` (or none when `content` is null). */
function repo(content) {
  const dir = mkdtempSync(join(tmpdir(), "rlm-prepush-"));
  dirs.push(dir);
  assert.equal(spawnCli("git", ["init", "-q"], { cwd: dir }).status, 0);
  cpSync(HOOK, join(dir, "pre-push"));
  if (content !== null) writeFileSync(join(dir, ".push-target"), content);
  return dir;
}

const push = (dir, url) => spawnCli("sh", [join(dir, "pre-push"), "origin", url], { cwd: dir });
const DECLARED = "# the one remote\nhttps://github.com/Example-Org/example_repo.git\n";

test("pre-push — the declared remote passes, in every spelling of it", () => {
  const dir = repo(DECLARED);
  for (const url of [
    "https://github.com/Example-Org/example_repo.git",
    "git@github.com:example-org/example_repo.git",
    "ssh://git@github.com/Example-Org/example_repo",
  ]) {
    const r = push(dir, url);
    assert.equal(r.status, 0, `${url} should pass: ${r.stdout}${r.stderr}`);
  }
});

test("pre-push — an undeclared remote is REFUSED and named", () => {
  const r = push(repo(DECLARED), "https://github.com/Example-Org/some_other_repo.git");
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /REFUSED/);
  assert.match(r.stdout, /some_other_repo/);
});

test("pre-push — a missing or empty allowlist refuses, it never waves through", () => {
  assert.notEqual(push(repo(null), "https://github.com/Example-Org/example_repo.git").status, 0);
  assert.notEqual(push(repo("# nothing declared\n\n"), "https://github.com/Example-Org/example_repo.git").status, 0);
});

test("pre-push — a CRLF .push-target still matches its own remote", () => {
  const r = push(repo(DECLARED.replace(/\n/g, "\r\n")), "https://github.com/Example-Org/example_repo.git");
  assert.equal(r.status, 0, `a CR in the allowlist refused the declared remote: ${r.stdout}`);
});
