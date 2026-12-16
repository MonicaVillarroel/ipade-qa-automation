#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── template:export — write the tool, without the client, to a folder ──
// ══════════════════════════════════════════════════════════════════════
//
//   npm run template:export -- <target dir> [--replace]
//
// A client project holds two things: the tool (kit/, base/, scripts/, the tool's documents and root files)
// and the client (custom/<client>/, tests/, the client's own documents). The template is the first without
// the second, plus the files that exist only in a template: the neutral CLAUDE.md and README.md, the guides,
// an example client that makes every offline check pass, sample actions. Those live in this repository under
// `template/files/`, laid out as they land in the target, so that a later export reproduces them.
//
// What is written, in this order (a later source wins over an earlier one for the same path):
//   1. every TRACKED file of this repository that `template/export.json` includes and does not exclude;
//   2. `template/` itself, so that a project started from the template can export the next template;
//   3. `template/files/**`, at the target's root.
// Then `tsconfig.json` is pointed at the example client, and the whole result is searched for the client.
//
// What is never written, whatever the include list says: anything untracked, an engagement's directory
// (`custom/<name>/`, with its run data), `tests/`, `.env` files,
// `node_modules`, worktrees. `NEVER` below is that list, and the unit test holds it.
//
// The word check is the reason this is a script and not a copy command. After writing, every file written
// and every file the target's git still tracks is searched, without regard to case, for the client: the
// engagement's `clientWords`, its directory name, each org's name, alias, Id, address and usernames, the
// project folder's name, the story keys' prefix, and the words of `custom/<client>/template-export.json`
// when that file exists (facts no rule can derive: a product's name, a price book's name). Nothing of that is
// written in this file: it is read from the client's side at run time. A hit fails the export with file and line.
//
// Zero dependencies and plain ESM, like the other scripts that must run on a bare clone.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Paths that are never exported, whatever the include list says. Matched against the path from the root. */
export const NEVER = [
  /^custom\/[^/]+\//, // an engagement's directory: the client, and its run data (reports, artifacts, recovery, state, local)
  /^tests\//, // the client's tests
  /(^|\/)\.env($|\.(?!example$))/, // secrets
  /(^|\/)node_modules\//,
  /(^|\/)\.claude\//,
  /(^|\/)\.worktrees\//,
  /(^|\/)\.git\//,
];

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const isGitRoot = (dir) => existsSync(join(dir, ".git"));

/** The files git tracks under `dir` that exist on disk, as posix paths, sorted. */
export function trackedFiles(dir) {
  return git(dir, ["ls-files", "-z"]).split("\0").filter((f) => f && existsSync(join(dir, f)) && statSync(join(dir, f)).isFile()).sort();
}

/** `template/export.json`: which paths are the tool, and the example client's directory name. */
export function readConfig(source) {
  const file = join(source, "template", "export.json");
  if (!existsSync(file)) throw new Error(`template/export.json is missing in ${source}: it lists what the tool is`);
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  for (const key of ["include", "exclude"]) if (!Array.isArray(cfg[key])) throw new Error(`template/export.json: "${key}" must be a list of paths`);
  if (typeof cfg.exampleClient !== "string" || !/^[\w-]+$/.test(cfg.exampleClient)) throw new Error('template/export.json: "exampleClient" must name the example client\'s directory');
  return cfg;
}

/** True when `path` is `entry` itself, or lies under it when `entry` ends with a slash. */
const covers = (entry, path) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry);

/** The engagements of the source: directories under custom/ with an org/ folder, without the example client. */
export function engagementsOf(source, exampleClient) {
  const custom = join(source, "custom");
  if (!existsSync(custom)) return [];
  return readdirSync(custom).filter((d) => d !== exampleClient && existsSync(join(custom, d, "org"))).sort();
}

/** Every string under `value` whose key is one of `keys`, at any depth. */
function stringsAt(value, keys, out = []) {
  if (Array.isArray(value)) value.forEach((v) => stringsAt(v, keys, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (keys.has(k) && typeof v === "string") out.push(v);
      else stringsAt(v, keys, out);
    }
  }
  return out;
}

/** Every string under `value`, at any depth. */
function allStrings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => allStrings(v, out));
  return out;
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

/**
 * The words that mark text as the client's, read from the client's side of the source. Lower case, unique,
 * longest first. A word under four characters is dropped: it would match ordinary code.
 */
export function clientTerms(source, exampleClient) {
  const terms = new Set();
  const add = (s) => {
    const t = String(s ?? "").trim().toLowerCase();
    if (t.length >= 4) terms.add(t);
  };
  for (const name of engagementsOf(source, exampleClient)) {
    const root = join(source, "custom", name);
    add(name);
    const facts = readJson(join(root, "engagement.json")) ?? {};
    (facts.clientWords ?? []).forEach(add);
    add(facts.defaultOrg);
    // The project folder's own name, when it is not a generic one.
    const projectPath = facts.project?.path;
    if (typeof projectPath === "string") add(basename(projectPath.replace(/[\\/]+$/, "")));
    for (const file of readdirSync(join(root, "org")).filter((f) => f.endsWith(".json") && f !== "example.json")) {
      const org = readJson(join(root, "org", file));
      if (!org) continue;
      add(file.slice(0, -5));
      for (const s of stringsAt(org, new Set(["org", "alias", "label", "username"]))) add(s);
      for (const id of stringsAt(org, new Set(["orgId"]))) {
        add(id);
        if (id.length === 18) add(id.slice(0, 15)); // the same Id in its short form
      }
      for (const url of stringsAt(org, new Set(["instanceUrl", "loginUrl"]))) {
        try {
          const host = new URL(url).hostname;
          // Salesforce's shared login hosts are no client's.
          if (!/^(test|login)\.salesforce\.com$/.test(host)) {
            add(host);
            add(host.split(".")[0]);
          }
        } catch {
          /* not an address */
        }
      }
      // The users a persona is bound to, under whatever key the config keeps them.
      for (const s of allStrings(org.personaAccess?.personas ?? {})) add(s);
    }
    // Story keys: the tracker's prefix, taken from the story tests' folder names.
    const stories = join(source, "tests", "story");
    if (existsSync(stories)) {
      for (const d of readdirSync(stories)) {
        const m = /^([A-Za-z][A-Za-z0-9]+)-\d+$/.exec(d);
        if (m) add(`${m[1]}-`);
      }
    }
    // Facts no rule can derive, listed by the client's side itself.
    const extra = readJson(join(root, "template-export.json"));
    (extra?.extraWords ?? []).forEach(add);
  }
  return [...terms].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/** The plan: target path → where its bytes come from. Deterministic: sorted, and the same for the same commit. */
export function planExport(source) {
  const cfg = readConfig(source);
  const tracked = trackedFiles(source);
  const plan = new Map();
  for (const f of tracked) {
    if (NEVER.some((re) => re.test(f))) continue;
    if (f.startsWith("template/")) continue; // step 2 and 3 below
    if (!cfg.include.some((e) => covers(e, f))) continue;
    if (cfg.exclude.some((e) => covers(e, f))) continue;
    plan.set(f, join(source, f));
  }
  // The template's own files travel twice: as `template/…`, so that the next export can be made from the
  // target, and laid out at the root, where they are used.
  for (const f of tracked) if (f.startsWith("template/")) plan.set(f, join(source, f));
  for (const f of tracked) if (f.startsWith("template/files/")) plan.set(f.slice("template/files/".length), join(source, f));
  return { cfg, plan: new Map([...plan].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
}

/**
 * The edits made to exported files, in order. Two lists, one shape (`{ file, find, replace, why }`):
 *   - `patches` in `template/export.json`: neutral ones, where a tool file assumes a client that has already
 *     proven a test. They travel with the template.
 *   - `replace` in `custom/<client>/template-export.json`: the client's own, where a tool file illustrates a rule
 *     with this client's case. Their `find` is the client's text, so they stay on the client's side.
 * `find` must stand in the file exactly once. A patch whose `replace` already stands there is taken as applied
 * (an export made from a project that started from the template). Anything else fails the export: an edit that
 * silently stopped matching would ship the text it was written to remove.
 */
export function editsFor(source, cfg) {
  const edits = (cfg.patches ?? []).map((e) => ({ ...e, from: "template/export.json" }));
  for (const name of engagementsOf(source, cfg.exampleClient)) {
    const extra = readJson(join(source, "custom", name, "template-export.json"));
    for (const e of extra?.replace ?? []) edits.push({ ...e, from: `custom/${name}/template-export.json` });
  }
  for (const e of edits) {
    if (typeof e.file !== "string" || typeof e.find !== "string" || typeof e.replace !== "string" || !e.find) throw new Error(`${e.from}: an edit needs "file", "find" and "replace": ${JSON.stringify(e).slice(0, 120)}`);
  }
  return edits;
}

/**
 * The client's words that are replaced wherever they stand in an exported tool file: `everywhere` in
 * `custom/<client>/template-export.json`, each `{ find, replace }`. For a fact that sits in many fixtures and
 * comments alike (an address used as test data), where one entry per place would be a list nobody keeps.
 */
export function everywhereFor(source, cfg) {
  const out = [];
  for (const name of engagementsOf(source, cfg.exampleClient)) {
    const extra = readJson(join(source, "custom", name, "template-export.json"));
    for (const e of extra?.everywhere ?? []) {
      if (typeof e.find !== "string" || typeof e.replace !== "string" || !e.find) throw new Error(`custom/${name}/template-export.json: an "everywhere" entry needs "find" and "replace"`);
      out.push(e);
    }
  }
  return out;
}

/** Apply the edits of one file to its text. Throws with the file and the words that were not found once. */
export function applyEdits(file, text, edits) {
  for (const e of edits.filter((x) => x.file === file)) {
    const n = text.split(e.find).length - 1;
    if (n === 1) text = text.replace(e.find, () => e.replace);
    else if (n === 0 && text.includes(e.replace)) continue;
    else throw new Error(`${e.from}: the words to replace stand ${n} times in ${file}, expected once: ${JSON.stringify(e.find.slice(0, 100))}`);
  }
  return text;
}

/** `tsconfig.json` names the engagement's actions directory; the template's names the example client's. */
export function pointAtExampleClient(tsconfigText, exampleClient) {
  const re = /("@actions\/\*":\s*\["custom\/)[^/"]+(\/actions\/\*"\])/;
  if (!re.test(tsconfigText)) throw new Error('tsconfig.json has no "@actions/*" alias of the form custom/<client>/actions/*: the export cannot point it at the example client');
  return tsconfigText.replace(re, `$1${exampleClient}$2`);
}

function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

/** Every place in `files` (paths from `root`) where one of `terms` stands, as `file:line: text`. */
export function findClientWords(root, files, terms) {
  const hits = [];
  if (!terms.length) return hits;
  for (const f of files) {
    const lowPath = f.toLowerCase();
    const inPath = terms.find((t) => lowPath.includes(t));
    if (inPath) hits.push(`${f}:0: the path itself holds "${inPath}"`);
    const full = join(root, f);
    if (!existsSync(full)) continue;
    const buf = readFileSync(full);
    if (isBinary(buf)) continue;
    buf.toString("utf8").split("\n").forEach((line, i) => {
      const low = line.toLowerCase();
      const t = terms.find((w) => low.includes(w));
      if (t) hits.push(`${f}:${i + 1}: "${t}" in: ${line.trim().slice(0, 140)}`);
    });
  }
  return hits;
}

/** Remove directories under `dir` that hold nothing, deepest first. `.git` is never entered. */
function pruneEmptyDirs(dir, root = dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules") pruneEmptyDirs(join(dir, e.name), root);
  }
  if (dir !== root && readdirSync(dir).length === 0) rmdirSync(dir);
}

/**
 * Export `source` into `target`. Returns `{ written, removed, hits, terms }`; `hits` non-empty means the
 * client was found in the result and the export failed (the files stay, for reading).
 */
export function exportTemplate({ source, target, replace = false, log = () => {} }) {
  source = resolve(source);
  target = resolve(target);
  if (target === source || target.startsWith(source + sep) || source.startsWith(target + sep)) throw new Error(`the target must be a folder of its own, outside the source: ${target}`);
  const { cfg, plan } = planExport(source);

  const entries = existsSync(target) ? readdirSync(target).filter((n) => n !== ".git") : [];
  if (entries.length) {
    if (!replace) throw new Error(`the target is not empty (${entries.length} entr${entries.length === 1 ? "y" : "ies"}): ${target}\n  give --replace to replace the files its git tracks; untracked files are never removed`);
    if (!isGitRoot(target)) throw new Error(`--replace removes only the files the target's git tracks, and ${target} is not the root of a git repository`);
  }

  // Everything that can refuse is worked out before the first byte is removed or written.
  const edits = editsFor(source, cfg);
  const missing = edits.filter((e) => !plan.has(e.file));
  if (missing.length) throw new Error(`an edit names a file that is not exported: ${missing.map((e) => `${e.file} (${e.from})`).join(", ")}`);
  const edited = new Set(edits.map((e) => e.file));
  const everywhere = everywhereFor(source, cfg);
  const content = new Map();
  for (const [to, from] of plan) {
    let bytes = readFileSync(from);
    if (to === "tsconfig.json") bytes = Buffer.from(pointAtExampleClient(bytes.toString("utf8"), cfg.exampleClient), "utf8");
    // An edit is made to the file from the tool's side only, never to a copy kept under template/files/.
    if (from === join(source, to) && !isBinary(bytes)) {
      let text = bytes.toString("utf8");
      const before = text;
      if (edited.has(to)) text = applyEdits(to, text, edits);
      for (const e of everywhere) text = text.split(e.find).join(e.replace);
      if (text !== before) bytes = Buffer.from(text, "utf8");
    }
    content.set(to, bytes);
  }

  let removed = [];
  if (entries.length) {
    removed = trackedFiles(target);
    for (const f of removed) rmSync(join(target, f), { force: true });
    pruneEmptyDirs(target);
  }

  mkdirSync(target, { recursive: true });
  const written = [];
  for (const [to, from] of plan) {
    const dest = join(target, to);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content.get(to));
    chmodSync(dest, statSync(from).mode & 0o777);
    written.push(to);
  }
  log(`  ${written.length} files written, ${removed.length} tracked files of the old content removed`);

  const terms = clientTerms(source, cfg.exampleClient);
  // What the result holds: what was just written, and whatever the target's git still tracks and has on disk.
  const stillTracked = isGitRoot(target) ? trackedFiles(target) : [];
  const toCheck = [...new Set([...written, ...stillTracked])].sort();
  const hits = findClientWords(target, toCheck, terms);
  return { written, removed, hits, terms, checked: toCheck.length };
}

function main(argv) {
  const args = argv.filter((a) => !a.startsWith("--"));
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const unknown = [...flags].filter((f) => f !== "--replace");
  if (args.length !== 1 || unknown.length) {
    console.error("usage: npm run template:export -- <target dir> [--replace]");
    return 2;
  }
  const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const target = resolve(args[0]);
  console.log(`template:export\n  from ${source}\n  to   ${target}`);
  let result;
  let cfg;
  try {
    cfg = readConfig(source);
    result = exportTemplate({ source, target, replace: flags.has("--replace"), log: console.log });
  } catch (e) {
    console.error(`\n  REFUSED: ${e.message}`);
    return 1;
  }
  const byTop = new Map();
  for (const f of result.written) byTop.set(f.includes("/") ? f.split("/")[0] + "/" : "(root)", (byTop.get(f.includes("/") ? f.split("/")[0] + "/" : "(root)") ?? 0) + 1);
  for (const [top, n] of [...byTop].sort()) console.log(`    ${String(n).padStart(4)}  ${top}`);
  console.log(`  client-word check: ${result.terms.length} words, ${result.checked} files`);
  if (result.hits.length) {
    console.error(`\n  FAILED: the client is in the result, ${result.hits.length} place(s). The files stay written, for reading; this is not a template.\n`);
    for (const h of result.hits) console.error(`    ${h}`);
    console.error("\n  Word the line without the client in the source, or keep a neutral copy under template/files/.");
    return 1;
  }
  console.log("  client-word check: clean");
  // Three files of a template are generated from the template itself, so they are made in the target and
  // copied back under template/files/ of the source: then the next export of the same commit reproduces them.
  const ex = cfg.exampleClient;
  console.log(
    `\n  Next, in ${target}:\n` +
      "    git add -A\n" +
      "    npm ci\n" +
      "    npm run maps:refresh        (the dependency record, the test index, the structure map)\n" +
      "    npm run verify\n" +
      `  Then copy back into this repository's template/files/ and commit (generated there, kept here):\n` +
      `    tests/INDEX.md   custom/${ex}/kit-deps.json   docs/STRUCTURE.md`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
