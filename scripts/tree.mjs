#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── tree — generate the file tree in docs/STRUCTURE.md ────────────────
// ══════════════════════════════════════════════════════════════════════
//
//     npm run tree              rewrite the generated block
//     npm run tree -- --check   fail if the block no longer matches the tree
//
// ── Why generated rather than written ──
//
// A hand-written structure document has exactly one failure mode, and it is this repository's most
// familiar one: it diverges from the tree silently. Nobody notices, because a document that is wrong
// looks exactly like a document that is right. Two months later a colleague reads a directory listing
// that describes a repo nobody has.
//
// So the relationship here is the same one MODULE-MAP has with `dep:law`: the document and the thing
// it describes cannot disagree, because a gate in `verify` does not permit it. `--check` is what makes
// STRUCTURE.md a claim rather than a hope.
//
// ── Why `git ls-files` and not a filesystem walk ──
//
// Tracked files are exactly what a colleague receives on clone. A walk would also show `node_modules`,
// `dist`, and — the one that matters — an engagement's `artifacts/`, `reports/` and `session/`, which
// are gitignored precisely because they hold a client's captured catalog and a live credential. A
// structure document is a thing people paste into chat.
//
// The cost of that choice is stated in STRUCTURE.md rather than hidden: those runtime directories DO
// appear the moment the tool runs, so the document carries a second, hand-written block describing
// them. `--check` compares only the generated block, because the hand-written half has no tree to be
// compared against.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `fileURLToPath`, never `new URL(...).pathname` — the latter yields `/C:/…` on Windows.
const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
process.chdir(ROOT);

const DOC = "docs/STRUCTURE.md";
const BEGIN = "<!-- BEGIN GENERATED TREE — npm run tree -->";
const END = "<!-- END GENERATED TREE -->";
/** Directory nesting shown. Deeper files still COUNT, they are just not drawn. */
const MAX_DEPTH = 3;

const tty = process.stdout.isTTY;
const G = tty ? "\x1b[32m" : "";
const R = tty ? "\x1b[31m" : "";
const N = tty ? "\x1b[0m" : "";

// `npm run tree -- --chek` rewrote docs/STRUCTURE.md instead of checking it, because an unrecognised
// flag was simply not there. The ten `.ts` entry points now share `scripts/lib/args.ts`; this one runs
// under plain `node` and cannot import a TypeScript module, and a second general parser would be the
// duplication hard rule #3 forbids. With one flag, naming it explicitly is the whole guard.
const KNOWN = new Set(["--check"]);
const unknown = process.argv.slice(2).filter((a) => !KNOWN.has(a));
if (unknown.length) {
  console.error(
    `\n  unknown argument(s): ${unknown.join(" ")}\n` +
      `  This command accepts: ${[...KNOWN].join(" ")}\n` +
      "  Refusing rather than ignoring: without this, a typo in --check REWRITES the file it was\n" +
      "  asked to verify.\n\n  usage: npm run tree -- [--check]\n",
  );
  process.exit(2);
}
const check = process.argv.includes("--check");

// ── Read the shipping set ────────────────────────────────────────────
const files = execFileSync("git", ["ls-files"], { encoding: "utf-8" })
  .split("\n")
  .filter(Boolean);

// An empty list means the generator would happily write an empty tree and `--check` would then
// "pass" against it forever. Refuse instead: there is no repository state where zero tracked files
// is the right answer for this document.
if (!files.length) {
  console.error(`${R}tree: git ls-files returned nothing — refusing to write an empty tree${N}`);
  process.exit(1);
}

/** node = { dirs: Map<name, node>, fileCount: number } — fileCount is recursive. */
const makeNode = () => ({ dirs: new Map(), fileCount: 0 });
const root = makeNode();
/** Files sitting at the repository root, listed individually — they are the config surface. */
const rootFiles = [];

for (const path of files) {
  const parts = path.split("/");
  if (parts.length === 1) {
    rootFiles.push(path);
    continue;
  }
  let node = root;
  for (const dir of parts.slice(0, -1)) {
    if (!node.dirs.has(dir)) node.dirs.set(dir, makeNode());
    node = node.dirs.get(dir);
    node.fileCount++;
  }
}

const plural = (n) => `${n} file${n === 1 ? "" : "s"}`;

/**
 * Zone B is COUNTED but never EXPANDED.
 *
 * The directories inside it are engagement names, and an engagement name is a client name. This
 * document is Zone A — it ships with `base/` and is inside the leak gate's scan scope — so expanding
 * the zone writes a client into a file that travels to the next client. Measured rather than
 * reasoned: the first generated tree here listed the engagement by name and `npm run leaks` refused
 * the commit on Tier-2, which is the gate working exactly as designed.
 *
 * The count stays, so nothing vanishes without trace. What a reader loses is the names of directories
 * they can list in one command; what they keep is a document that is safe to carry.
 */
const ZONE_B = "custom";

/**
 * Render one level. `prefix` carries the ancestors' vertical bars.
 *
 * `isTail` says whether this level is the last group under its parent — root files are drawn after
 * the directories, so at the top level the directories are never the tail even when they look it.
 * Directories deeper than MAX_DEPTH are summarised by their parent's recursive count rather than
 * dropped: a subtree that vanishes without trace is the same silent lie this document exists to
 * prevent, in miniature.
 */
function render(node, depth, prefix, out, isTail = true) {
  const names = [...node.dirs.keys()].sort();
  names.forEach((name, i) => {
    const child = node.dirs.get(name);
    const lastOfLevel = isTail && i === names.length - 1;
    const elbow = lastOfLevel ? "└── " : "├── ";
    const width = Math.max(24 - prefix.length, 1);
    out.push(`${prefix}${elbow}${`${name}/`.padEnd(width)} ${plural(child.fileCount)}`);
    if (depth === 0 && name === ZONE_B) return;
    if (depth + 1 < MAX_DEPTH && child.dirs.size) {
      render(child, depth + 1, prefix + (lastOfLevel ? "    " : "│   "), out);
    }
  });
}

const lines = ["."];
// Directories first, then the root files — and the directories are explicitly NOT the tail, so the
// last one keeps its `├──` and the vertical bar continues down to the files below it.
render(root, 0, "", lines, rootFiles.length === 0);
rootFiles.sort().forEach((f, i) => {
  const elbow = i === rootFiles.length - 1 ? "└── " : "├── ";
  lines.push(`${elbow}${f}`);
});

const block = ["```text", ...lines, "```"].join("\n");

// ── Splice it into the document ──────────────────────────────────────
let doc;
try {
  doc = readFileSync(DOC, "utf-8");
} catch {
  console.error(`${R}tree: ${DOC} does not exist${N}`);
  console.error(`  create it with the two markers:\n    ${BEGIN}\n    ${END}`);
  process.exit(1);
}

const a = doc.indexOf(BEGIN);
const b = doc.indexOf(END);
// Missing markers must be loud. Silently appending would produce a second tree below the first, and
// two trees in one document is worse than none: a reader has no way to tell which is current.
if (a === -1 || b === -1 || b < a) {
  console.error(`${R}tree: markers missing or out of order in ${DOC}${N}`);
  console.error(`  expected, in this order:\n    ${BEGIN}\n    ${END}`);
  process.exit(1);
}

const current = doc.slice(a + BEGIN.length, b).trim();
const next = block.trim();

if (check) {
  if (current === next) {
    console.log(`${G}tree: ${DOC} matches the tracked tree ✓${N}`);
    process.exit(0);
  }
  console.log(`${R}tree: ${DOC} is out of date${N}`);
  const cur = current.split("\n");
  const nxt = next.split("\n");
  for (let i = 0; i < Math.max(cur.length, nxt.length); i++) {
    if (cur[i] !== nxt[i]) {
      if (cur[i] !== undefined) console.log(`  ${R}- ${cur[i]}${N}`);
      if (nxt[i] !== undefined) console.log(`  ${G}+ ${nxt[i]}${N}`);
    }
  }
  console.log(`\n  fix: npm run tree\n`);
  process.exit(1);
}

writeFileSync(DOC, `${doc.slice(0, a + BEGIN.length)}\n\n${next}\n\n${doc.slice(b)}`);
console.log(`${G}tree: wrote ${lines.length} lines to ${DOC}${N}`);
