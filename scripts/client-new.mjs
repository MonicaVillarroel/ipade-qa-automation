#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── client:new — make this clone of the template a client's project ───
// ══════════════════════════════════════════════════════════════════════
//
//   npm run client:new -- <name> [--org-alias <alias>] [--login-url <url>] [--project <path>]
//                                [--prefix <T…>] [--marker <word>]
//
// A project is the whole tool in its own git plus one client. This command turns a fresh clone of the
// template into that: the example client becomes `custom/<name>/`, and everything that names the engagement
// is pointed at it.
//
//   custom/<example>/  →  custom/<name>/       `git mv`: the example is no longer needed
//   engagement.json                            clientWords = [<marker>]; "project" from --project; the first
//                                              org's alias and login address kept as a note ($firstOrg)
//   policy/naming.ts                           the prefix of test records, when --prefix is given
//   tsconfig.json                              "@actions/*" → custom/<name>/actions/*
//   docs/STRUCTURE.md                          its link to the example client; the tree block regenerated
//   .push-target                               emptied, with a comment: the person names the remote when there
//                                              is one. Until then the pre-push hook refuses every push.
//   custom/<name>/kit-deps.json                recorded again (the folder's name is part of what tests stand on)
//
// ── All or nothing ──
//
// Everything that can refuse is worked out BEFORE the first change (`plan`): the names, by the rules the later
// steps apply (lib/names.mjs); every file is read and parsed; every edit is checked to apply exactly once; the
// boundary marker is searched for in the shared folders, where it must not stand. A refusal at that stage has
// changed nothing, and says so.
//
// If a step fails AFTER the first change, the command goes back to where it started: it began from a tree with
// no uncommitted tracked change and a `custom/<name>/` that did not exist, so `git reset --hard` to the commit
// it started from, and removing `custom/<name>/`, is exact. The message says which of the two happened.
//
// The two generated files need the installed tool. When they could not be made (no `npm ci` yet), the client
// IS created, the command says what is still to run, and it ends with exit code 3: zero means "verify can pass".
//
// It does NOT connect an org: the placeholder org config stays until `npm run org:add` has written the real
// one and `npm run client:org` has put it in the placeholder's place. It commits nothing and pushes nothing.
// It stages exactly the files it wrote.
//
// Plain ESM with no dependency: it runs before `npm ci`.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clientNameRefusal, loginUrlRefusal, orgAliasRefusal, prefixRefusal } from "./lib/names.mjs";
import { writeFileAtomic } from "./lib/setup-record.mjs";
import { EXAMPLE_ENGAGEMENT } from "./lib/org-configs.mjs";

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export const PUSH_TARGET_TEXT =
  "# .push-target: the remote(s) this repository may push to. Read by scripts/hooks/pre-push.\n" +
  "# One destination per line; # comments and blank lines are ignored.\n" +
  "#\n" +
  "# EMPTY ON PURPOSE: no remote is named yet, so the pre-push hook refuses every push.\n" +
  "# When this client's own private repository exists, put its address on a line below.\n";

const ACTIONS_ALIAS = /("@actions\/\*":\s*\["custom\/)[^/"]+(\/actions\/\*"\])/;
const NAMING_CALL = /namingPolicy\("[^"]*"\)/;
const SHARED = ["kit", "base", "scripts"];
const TEXT = /\.(ts|mjs|cjs|js|json|md|html|css|sh|ps1|cmd|command|py|yml|yaml)$/;

const count = (text, re) => (text.match(new RegExp(re.source, "g")) ?? []).length;

/**
 * Where a word stands in the tracked files of the shared folders, without regard to case: the same search the
 * boundary test makes (`scripts/lib/client-boundary.contract.test.mjs`). A marker that stands there would
 * make `npm test` fail the moment the client exists. At most `limit` places are returned.
 */
export function markerHits(root, marker, limit = 3) {
  const word = marker.toLowerCase();
  const hits = [];
  const files = git(root, ["ls-files", "--", ...SHARED]).split("\n").filter((f) => TEXT.test(f) && existsSync(join(root, f)));
  for (const f of files) {
    const lines = readFileSync(join(root, f), "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(word)) {
        hits.push(`${f}:${i + 1}`);
        if (hits.length >= limit) return hits;
        break;
      }
    }
  }
  return hits;
}

/**
 * Everything the command will do, worked out without changing anything: the new content of each file, by path
 * from the root. Throws with the reason when the request cannot be done. This is the whole preflight.
 */
export function plan({ root, name, orgAlias, loginUrl, project, prefix, marker }) {
  const no =
    clientNameRefusal(name) ??
    (orgAlias !== undefined ? orgAliasRefusal(orgAlias) : null) ??
    (loginUrl !== undefined ? loginUrlRefusal(loginUrl) : null) ??
    (prefix !== undefined ? prefixRefusal(prefix) : null);
  if (no) throw new Error(no);
  const word = marker ?? name;
  if (typeof word !== "string" || word.trim().length < 3 || /\s/.test(word)) throw new Error(`"${word}" cannot be the word that marks this client's text: one word of three characters or more`);
  // The tool's own files say "template" everywhere: as a client's word it would fail the boundary check on all of them.
  if (/template/i.test(word)) throw new Error(`"${word}" cannot mark a client's text: the word "template" is the tool's own. Give the client's real name, or another word with --marker`);

  const custom = join(root, "custom");
  if (existsSync(join(custom, name))) throw new Error(`custom/${name}/ already exists`);
  const others = existsSync(custom) ? readdirSync(custom).filter((d) => d !== EXAMPLE_ENGAGEMENT && existsSync(join(custom, d, "org"))) : [];
  if (others.length) throw new Error(`this repository already holds a client (${others.join(", ")}): one client, one repository. Start the new client from a fresh clone of the template`);
  const from = ["custom", EXAMPLE_ENGAGEMENT].join("/");
  const to = `custom/${name}`;
  if (!existsSync(join(root, from, "engagement.json"))) throw new Error(`the example client (${from}/) is not here: this command starts from a clone of the template`);
  if (!existsSync(join(root, ".git"))) throw new Error('this folder is not a git repository yet (it came as an archive, not as a clone). Make it one and run this again, three commands: git init   then   git add -A   then   git commit -m "start from the template"');
  const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]).trim();
  if (dirty) throw new Error(`there are changes that are not committed (${dirty.split("\n").length} file(s)): commit or put them away first, so that what this command changes can be seen, and undone, on its own`);

  // The way back (a failure after the first change) removes custom/<name>/ whole. That is exact only when the
  // example's folder holds nothing git does not have: an untracked note, an ignored run folder or a local
  // sign-in file would move with the rename and be deleted with the folder. So such a folder is refused here.
  const strays = git(root, ["status", "--porcelain", "--ignored", "--untracked-files=all", "--", from]).split("\n").filter((l) => /^(\?\?|!!) /.test(l)).map((l) => l.slice(3));
  if (strays.length) {
    throw new Error(
      `${from}/ holds ${strays.length} file(s) git does not track (${strays.slice(0, 5).join(", ")}${strays.length > 5 ? ", …" : ""}). ` +
        "They would move with the folder, and a failure half-way could not put them back. When this repository has no commit yet (git log says so), make the first one and run this again, two commands: git add -A   then   git commit -m \"start from the template\". Otherwise move them out of the folder, run this again, and move them into the new folder afterwards",
    );
  }

  // The boundary test also refuses a LITERAL path of the client's folder in the shared folders, whatever the
  // marker is: `custom/<name>/` written out in a file of kit/, base/ or scripts/.
  const pathHits = markerHits(root, `custom/${name}/`);
  if (pathHits.length) throw new Error(`the path "custom/${name}/" is already written out in the tool's own files (${pathHits.join(", ")}${pathHits.length >= 3 ? ", …" : ""}), and the boundary check refuses a client's folder named there. Choose another folder name`);

  // The marker must not stand in the shared folders: the boundary test searches them for it as a substring.
  const hits = markerHits(root, word);
  if (hits.length) {
    throw new Error(
      `the word "${word}" already stands in the tool's own files (${hits.join(", ")}${hits.length >= 3 ? ", …" : ""}), and the boundary check searches them for the client's words without regard to case. ` +
        `Keep the folder name and give a more particular word with --marker <word> (the client's full name, the prefix of its custom fields)`,
    );
  }

  const writes = new Map();
  // engagement.json
  let facts;
  try {
    facts = JSON.parse(readFileSync(join(root, from, "engagement.json"), "utf8"));
  } catch (e) {
    throw new Error(`${from}/engagement.json cannot be read as JSON: ${e.message}`);
  }
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) throw new Error(`${from}/engagement.json is not an object`);
  facts.clientWords = [word];
  if (project) facts.project = { path: project, stories: "stories/{key}" };
  if (orgAlias || loginUrl) {
    facts.$firstOrg = {
      $doc: "A note, read by `npm run setup:state` only: the first sandbox this client was set up for. Its config is written by `npm run org:add` after the sign-in.",
      ...(orgAlias ? { alias: orgAlias } : {}),
      ...(loginUrl ? { loginUrl } : {}),
    };
  }
  writes.set(`${to}/engagement.json`, JSON.stringify(facts, null, 2) + "\n");

  // policy/naming.ts
  if (prefix) {
    const file = join(root, from, "policy", "naming.ts");
    if (!existsSync(file)) throw new Error(`${from}/policy/naming.ts is not here, so --prefix has nowhere to go`);
    const text = readFileSync(file, "utf8");
    if (count(text, NAMING_CALL) !== 1) throw new Error(`${from}/policy/naming.ts: expected one namingPolicy("…") call, found ${count(text, NAMING_CALL)}`);
    writes.set(`${to}/policy/naming.ts`, text.replace(NAMING_CALL, `namingPolicy("${prefix}")`));
  }

  // tsconfig.json
  const tsconfig = readFileSync(join(root, "tsconfig.json"), "utf8");
  if (count(tsconfig, ACTIONS_ALIAS) !== 1) throw new Error(`tsconfig.json: expected one "@actions/*": ["custom/<client>/actions/*"] line, found ${count(tsconfig, ACTIONS_ALIAS)}. Restore that line as the template has it`);
  writes.set("tsconfig.json", tsconfig.replace(ACTIONS_ALIAS, `$1${name}$2`));

  // docs/STRUCTURE.md: its hand-written link to the example.
  const structure = join(root, "docs", "STRUCTURE.md");
  if (existsSync(structure)) {
    const text = readFileSync(structure, "utf8");
    if (text.includes(`${from}/`)) writes.set("docs/STRUCTURE.md", text.split(`${from}/`).join(`${to}/`));
  }

  writes.set(".push-target", PUSH_TARGET_TEXT);
  return { from, to, word, writes };
}

/** Go back to the commit the command started from and remove the folder it made. Returns what it could not undo. */
function rollBack(root, head, to) {
  const left = [];
  try {
    git(root, ["reset", "--hard", head]);
  } catch (e) {
    left.push(`git reset --hard ${head} failed: ${e.message.split("\n")[0]}`);
  }
  try {
    rmSync(join(root, to), { recursive: true, force: true });
  } catch (e) {
    left.push(`${to}/ could not be removed: ${e.message}`);
  }
  return left;
}

/**
 * Make the client. Returns `{ done, owed, to }`. Throws an Error whose `changed` says whether anything is
 * different from the start: false for a refusal of the preflight and for a failure that was rolled back.
 * `generate: false` leaves out the two steps that need the installed tool, for a test on a bare copy.
 * `failAfter` is the test's own hook: it throws after the named step, to exercise the way back.
 */
export function newClient({ root, name, orgAlias, loginUrl, project, prefix, marker, generate = true, failAfter }) {
  root = resolve(root);
  let p;
  try {
    p = plan({ root, name, orgAlias, loginUrl, project, prefix, marker });
  } catch (e) {
    throw Object.assign(new Error(e.message), { changed: false, rolledBack: false });
  }
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  const done = [];
  const staged = [];
  const step = (label) => {
    if (failAfter === label) throw new Error(`(test) failure after ${label}`);
  };
  try {
    git(root, ["mv", p.from, p.to]);
    done.push(`${p.from}/ → ${p.to}/`);
    step("rename");
    for (const [path, text] of p.writes) {
      // Atomically: a write that is cut off leaves the file as git moved it, which the way back restores.
      writeFileAtomic(join(root, path), text);
      staged.push(path);
    }
    done.push(`${p.to}/engagement.json: clientWords ["${p.word}"]${project ? `, project ${project}` : ""}${orgAlias ? `, first org ${orgAlias}` : ""}`);
    if (prefix) done.push(`${p.to}/policy/naming.ts: test records start with ${prefix}`);
    done.push(`tsconfig.json: @actions/* → ${p.to}/actions/*`);
    done.push(".push-target: emptied; the pre-push hook refuses every push until you name this client's repository in it");
    step("writes");
    // Only the files written here are staged; the rename staged itself.
    git(root, ["add", "--", ...staged]);
    step("stage");
  } catch (e) {
    const left = rollBack(root, head, p.to);
    throw Object.assign(
      new Error(
        left.length
          ? `${e.message}. The way back did not complete: ${left.join("; ")}. To finish it by hand: git reset --hard ${head}  and remove ${p.to}/`
          : `${e.message}. Everything was put back: the tree is at the commit it started from (${head.slice(0, 8)}) and ${p.to}/ is gone (the example's folder held nothing but tracked files, which is checked before the first change)`,
      ),
      { changed: left.length > 0, rolledBack: left.length === 0 },
    );
  }

  // What needs the installed tool. A failure here does not undo the client: it exists and is whole; the two
  // generated files are owed, and the command says so and does not end with zero.
  const owed = [];
  if (generate) {
    const haveTsx = existsSync(join(root, "node_modules", "tsx"));
    if (!haveTsx) owed.push("npm ci", "npm run maps:refresh");
    else {
      const r = spawnSync(process.execPath, ["scripts/refresh-generated.mjs", "all"], { cwd: root, encoding: "utf8", env: { ...process.env, QA_ENGAGEMENT: name } });
      if (r.status === 0) done.push(`${p.to}/kit-deps.json, tests/INDEX.md, docs/STRUCTURE.md: generated again`);
      else owed.push("npm run maps:refresh");
    }
  }
  return { done, owed, to: p.to };
}

function parse(argv) {
  const out = { positional: [] };
  const flags = { "--org-alias": "orgAlias", "--login-url": "loginUrl", "--project": "project", "--prefix": "prefix", "--marker": "marker" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a in flags) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) return { error: `${a} needs a value` };
      out[flags[a]] = argv[++i];
    } else if (a.startsWith("--")) return { error: `unknown option ${a}` };
    else out.positional.push(a);
  }
  return out;
}

function main(argv) {
  const usage = "usage: npm run client:new -- <name> [--org-alias <alias>] [--login-url <https://…>] [--project <folder of the stories>] [--prefix <T…>] [--marker <word>]";
  const a = parse(argv);
  if (a.error || a.positional.length !== 1) {
    console.error(`\n  ${a.error ?? "one client name is needed"}\n  ${usage}\n`);
    return 2;
  }
  const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  const name = a.positional[0];
  let r;
  try {
    r = newClient({ root, name, orgAlias: a.orgAlias, loginUrl: a.loginUrl, project: a.project, prefix: a.prefix, marker: a.marker });
  } catch (e) {
    const head = e.changed === false && !e.rolledBack ? "REFUSED before anything was changed" : e.rolledBack ? "FAILED and was undone" : "FAILED, and the tree is NOT as it was";
    console.error(`\n  ${head}: ${e.message}\n  ${usage}\n`);
    return 1;
  }
  console.log(`\nclient:new — ${name}`);
  for (const line of r.done) console.log(`  ✓ ${line}`);
  for (const line of r.owed) console.log(`  ! still to run: ${line}`);
  const alias = a.orgAlias ?? `${name}-<sandbox>`;
  const url = a.loginUrl ?? "https://test.salesforce.com";
  console.log(
    "\n  Nothing was committed and nothing can be pushed. The org config is still the placeholder.\n" +
      "  Next, one line at a time:\n" +
      `    npm run org:login -- ${alias} --instance-url ${url}\n` +
      "        a browser opens; sign in to the SANDBOX there. No token is printed.\n" +
      `    npm run org:add -- ${name} --alias ${alias}\n` +
      "        the tool reads the org and writes its config.\n" +
      `    npm run client:org -- ${alias}\n` +
      "        the real org takes the placeholder's place; the generated files are made again.\n" +
      "    npm run verify\n",
  );
  if (r.owed.length) {
    console.log("  The client is created, but the generated files above are still to make: `npm run verify` will fail until they are.\n");
    return 3;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
