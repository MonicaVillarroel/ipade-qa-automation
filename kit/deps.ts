// Which files each test stands on (2026-12-03).
//
// Until then "the code a test runs on" was one fingerprint over everything (`kitShaOf`: all of kit/, every action,
// all of base/*/src, scripts/lib, the engagement's configuration). Two things followed from it: while a proof of test
// A ran, an edit of ANY action by another chat refused A's proof, although A never imported that action; and after
// any change every proven test read "proven on earlier code", with nothing to say which tests the change touched.
// The owner declined one git worktree per story and chose this instead (2026-12-03): a proof watches only the files
// its test really depends on, and the one rule left for people is that two chats do not edit the same action file
// at the same time.
//
// What a test depends on:
//   - its closure: every repository file its `run.ts` transitively imports, resolved by the TypeScript compiler API
//     under the same tsconfig the scripts run with (paths, relative paths, index.ts, .json);
//   - the targets of the computed imports on its path (`DYNAMIC_LOADS`), which no static reading can follow;
//   - the engagement's configuration (`index.ts`, `policy/`, `scenarios/`, `engagement.json`) and the config of the
//     org it runs on, JSON without its `$` documentation keys, as the global fingerprint treated them;
//   - its own folder (`scriptShaOfDir` in kit/manifest.ts): not part of the code fingerprint, which is about what the
//     script stands on, not what it is.
//
// Type-only imports are NOT followed (decided 2026-12-03). tsx (esbuild) erases `import type`, `export type … from`,
// and an import whose every named binding is marked `type`, so the imported file is never loaded at run time and an
// edit of it cannot change what the test does. The care the decision needs: `import { type X, y }` keeps `y` and is
// followed; `import { type X }` (every binding inline `type`) is erased only while the tsconfig sets neither
// `verbatimModuleSyntax` nor `preserveValueImports`; with either it stays as `import {} from` and is followed. An
// import written without `type` but used only as a type is erased too by esbuild; it is still followed: telling
// that apart needs the type checker, and over-counting a file costs only a needless "confirm", never a missed one.
// What this saves today: every action imports `type { Run } from "@kit"`, and nothing else of the kit.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { ACTIONS_ROOT, ENGAGEMENT_PATH, ENGAGEMENT_ROOT, REPO_ROOT, type FoundTest } from "./manifest";

/** Where a test's dependencies are looked for. Parameters of every function here, so that a unit test can use a small tree. */
export interface DepRoots {
  /** The checkout whose code runs: `kit/`, `base/`, `scripts/`, the actions, the tests. */
  repo: string;
  /** The tsconfig the scripts run under (`TSX_TSCONFIG_PATH` in kit/library.ts). */
  tsconfig: string;
  /** The engagement's actions (this checkout's: a worktree runs its own). */
  actions: string;
  /**
   * The engagement folder a run reads its configuration and composition root from. In a git worktree it is the
   * main checkout's (kit/manifest.ts, `ENGAGEMENT_ROOT`), outside `repo`: files under it count as the repository's.
   */
  engagement: string;
  /** How files under `engagement` are named in fingerprints and messages ("custom/<client>"), the same from any checkout. */
  engagementLabel: string;
}
export const DEP_ROOTS: DepRoots = { repo: REPO_ROOT, tsconfig: join(REPO_ROOT, "tsconfig.json"), actions: ACTIONS_ROOT, engagement: ENGAGEMENT_ROOT, engagementLabel: ENGAGEMENT_PATH };

/**
 * The computed imports on the path of a test run, which no static reading can follow (2026-12-03). When the loader
 * file is in a test's closure, its targets are added to the closure (and their own imports followed). A unit test
 * (kit/deps.test.ts) fails when a new computed `import(` or `require(` appears under kit/, scripts/lib/ or base/*\/src
 * without a line here, so the list cannot rot silently. `sites`: how many computed calls the loader holds.
 */
export const DYNAMIC_LOADS: readonly { loader: string; sites: number; targets: (r: DepRoots) => string[]; why: string }[] = [
  {
    loader: "scripts/lib/engagement.ts",
    sites: 2,
    // `loadEngagementPorts` (called by kit/run.ts for every run) and `loadScenarioModule` (called by the quote action).
    targets: (r) => [join(r.engagement, "index.ts"), join(r.engagement, "scenarios", "index.ts")],
    why: "loads the engagement's composition root (index.ts) and its scenarios (scenarios/index.ts) by a path computed from the engagement root",
  },
  {
    loader: "kit/explore.ts",
    sites: 1,
    // A test run does not go through explore; listed so that the guard knows it, and followed should a test ever import it.
    targets: (r) => [join(r.actions, "index.ts")],
    why: "a live session loads the engagement's actions/index.ts by a computed path",
  },
  {
    loader: "kit/library.ts",
    sites: 1,
    // `listLibrary` loads this file for the dashboard's list. No run calls it, so nothing is added to a closure.
    targets: () => [],
    why: "the library's list loads kit/deps.ts (and the TypeScript compiler) only when it is asked for",
  },
];

/** A source file of the code, not of its tests. */
const isSource = (f: string): boolean => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".spec.ts") && !f.endsWith(".d.ts") && f !== "test-support.ts";

/** A JSON value without its documentation keys (`$comment`, `$orgId`…, at every depth; `stripDocKeys` in base/rlm-infra), in key order. */
export function withoutDocKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutDocKeys);
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.keys(v)
        .filter((k) => !k.startsWith("$"))
        .sort()
        .map((k) => [k, withoutDocKeys((v as Record<string, unknown>)[k])]),
    );
  return v;
}

const sha = (body: string | Buffer): string => createHash("sha256").update(body).digest("hex");

/** The hash of a file's content; JSON without its `$` keys (a torn JSON file is hashed as it is: it differs from the one proven). */
function hashOf(text: Buffer, file: string): string {
  if (!file.endsWith(".json")) return sha(text).slice(0, 16);
  try {
    return sha(JSON.stringify(withoutDocKeys(JSON.parse(text.toString("utf8"))))).slice(0, 16);
  } catch {
    return sha(text).slice(0, 16);
  }
}

// ── reading a file's imports ──

/** One import of a file, as written. */
export interface ImportRef {
  spec: string;
  typeOnly: boolean;
}

/** What a file imports, read from its text; `computed`: how many `import(`/`require(` calls take a computed argument. */
export interface FileImports {
  imports: ImportRef[];
  computed: number;
}

/** True when an import of only inline-`type` bindings stays in the output (`import {} from "m"`): then it is followed. */
const keepsInlineTypeImports = (o: ts.CompilerOptions): boolean => !!(o.verbatimModuleSyntax || (o as { preserveValueImports?: boolean }).preserveValueImports);

/**
 * The imports of one TypeScript file, from its syntax tree (not a regular expression): static imports and re-exports,
 * `import x = require("m")`, and `import("m")` / `require("m")` with a literal argument. A type-only one is marked
 * (the decision at the top of this file). A call with a computed argument is counted, not resolved.
 */
export function readImports(text: string, fileName: string, options: ts.CompilerOptions = {}): FileImports {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const keepInline = keepsInlineTypeImports(options);
  const imports: ImportRef[] = [];
  let computed = 0;
  const literal = (n: ts.Node | undefined): string | undefined => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const spec = literal(st.moduleSpecifier);
      if (spec === undefined) continue;
      const c = st.importClause;
      let typeOnly = false;
      if (c?.isTypeOnly) typeOnly = true;
      else if (c && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0 && c.namedBindings.elements.every((e) => e.isTypeOnly)) typeOnly = !keepInline;
      imports.push({ spec, typeOnly });
    } else if (ts.isExportDeclaration(st)) {
      const spec = literal(st.moduleSpecifier);
      if (spec === undefined) continue;
      const c = st.exportClause;
      const typeOnly = st.isTypeOnly || (!keepInline && !!c && ts.isNamedExports(c) && c.elements.length > 0 && c.elements.every((e) => e.isTypeOnly));
      imports.push({ spec, typeOnly });
    } else if (ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference)) {
      const spec = literal(st.moduleReference.expression);
      if (spec !== undefined) imports.push({ spec, typeOnly: st.isTypeOnly });
    }
  }
  // Calls anywhere in the file; the whole tree is walked only when the text holds such a call at all.
  if (/\b(?:import|require)\s*\(/.test(text)) {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
        const spec = literal(n.arguments[0]);
        if (spec !== undefined) imports.push({ spec, typeOnly: false });
        else computed++;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { imports, computed };
}

/** The compiler options of a tsconfig, `extends` and `paths` included, without listing the files it covers. */
export function compilerOptionsOf(tsconfig: string): ts.CompilerOptions {
  const read = ts.readConfigFile(tsconfig, ts.sys.readFile);
  if (read.error) throw new Error(`${tsconfig}: ${ts.flattenDiagnosticMessageText(read.error.messageText, "\n")}`);
  // A host that lists no files: only the options are wanted, and listing `include` would walk the run data.
  const host: ts.ParseConfigHost = { useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames, readDirectory: () => [], fileExists: ts.sys.fileExists, readFile: ts.sys.readFile };
  return ts.parseJsonConfigFileContent(read.config, host, dirname(tsconfig), undefined, tsconfig).options;
}

/**
 * What a file's imports are, parsed once per process and per content (2026-12-03): keyed by the hash of the text, so
 * an edited file is parsed again and an unchanged one never is, whatever its mtime says.
 */
const parsed = new Map<string, FileImports>();

/**
 * One reading of the tree: files read and hashed once, imports resolved once per file. A listing of every test
 * shares one (`list`, `listLibrary`), so the kit and the engine, common to every test, are read once; a proof makes a
 * fresh one before and after each replay, so an edit made meanwhile is seen.
 */
export class DepGraph {
  readonly options: ts.CompilerOptions;
  private readonly cache: ts.ModuleResolutionCache;
  private readonly files = new Map<string, { hash: string; deps: string[]; computed: number } | null>();
  constructor(readonly roots: DepRoots = DEP_ROOTS) {
    this.options = compilerOptionsOf(roots.tsconfig);
    this.cache = ts.createModuleResolutionCache(roots.repo, (f) => f, this.options);
  }

  /** The name of a file in fingerprints and messages: `custom/<client>/…` under the engagement, the repository's path otherwise. */
  label(file: string): string {
    const e = this.roots.engagement;
    if (file === e || file.startsWith(e + sep)) return `${this.roots.engagementLabel}/${relative(e, file).split(sep).join("/")}`;
    return relative(this.roots.repo, file).split(sep).join("/");
  }

  /** Inside the repository or the engagement folder, and not a package: only such files count. */
  inside(file: string): boolean {
    if (file.split(sep).includes("node_modules")) return false;
    return [this.roots.repo, this.roots.engagement].some((r) => file === r || file.startsWith(r + sep));
  }

  /** A file's hash and resolved imports (absolute paths inside the roots); null when it does not exist. */
  node(file: string): { hash: string; deps: string[]; computed: number } | null {
    if (this.files.has(file)) return this.files.get(file)!;
    let out: { hash: string; deps: string[]; computed: number } | null = null;
    if (existsSync(file) && statSync(file).isFile()) {
      const text = readFileSync(file);
      const hash = hashOf(text, file);
      if (/\.[cm]?tsx?$/.test(file) && !file.endsWith(".d.ts")) {
        const key = sha(text);
        let imp = parsed.get(key);
        if (!imp) parsed.set(key, (imp = readImports(text.toString("utf8"), file, this.options)));
        const deps = new Set<string>();
        for (const i of imp.imports) {
          if (i.typeOnly) continue;
          const r = ts.resolveModuleName(i.spec, file, this.options, ts.sys, this.cache).resolvedModule;
          if (!r || r.isExternalLibraryImport || r.resolvedFileName.endsWith(".d.ts")) continue;
          const f = resolve(r.resolvedFileName);
          if (this.inside(f)) deps.add(f);
        }
        const loader = DYNAMIC_LOADS.find((d) => resolve(this.roots.repo, d.loader) === file);
        if (loader) for (const t of loader.targets(this.roots)) if (existsSync(t)) deps.add(resolve(t));
        out = { hash, deps: [...deps].sort(), computed: imp.computed };
      } else out = { hash, deps: [], computed: 0 };
    }
    this.files.set(file, out);
    return out;
  }

  /** Every file reachable from `entry` (itself included), with its hash. A cycle is visited once. */
  closure(entry: string): Map<string, string> {
    const out = new Map<string, string>();
    const todo = [resolve(entry)];
    while (todo.length) {
      const f = todo.pop()!;
      if (out.has(f)) continue;
      const n = this.node(f);
      if (!n) continue;
      out.set(f, n.hash);
      for (const d of n.deps) if (!out.has(d)) todo.push(d);
    }
    return out;
  }

  /** The engagement's configuration a run reads, and the org config it runs on: absolute paths that exist. */
  configFiles(org: string | undefined): string[] {
    const e = this.roots.engagement;
    const out: string[] = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const f of readdirSync(dir).sort()) {
        const file = join(dir, f);
        if (statSync(file).isDirectory()) {
          if (f !== "node_modules") walk(file);
        } else if (isSource(f)) out.push(file);
      }
    };
    if (existsSync(join(e, "index.ts"))) out.push(join(e, "index.ts"));
    walk(join(e, "policy"));
    walk(join(e, "scenarios"));
    if (existsSync(join(e, "engagement.json"))) out.push(join(e, "engagement.json"));
    if (org && existsSync(join(e, "org", `${org}.json`))) out.push(join(e, "org", `${org}.json`));
    return out;
  }
}

/** A test as this file needs it: where its folder and script are. */
export type DepTest = Pick<FoundTest, "dir" | "script">;

/** What one test stands on: each file by its label, with its content hash, and the area it belongs to. */
export interface TestDeps {
  /** Files of the test's own folder its script imports (its own fingerprint covers the whole folder). */
  own: Map<string, string>;
  /** The code it stands on: its closure outside its own folder, and the configuration. Label → hash. */
  code: Map<string, string>;
  /** Labels of the closure that came in by a listed computed import (`DYNAMIC_LOADS`), not by a static one. */
  dynamic: string[];
}

/**
 * The files a test depends on (2026-12-03): the closure of its `run.ts` (static and literal imports, type-only ones
 * left out, computed ones through `DYNAMIC_LOADS`), the engagement's configuration and the config of `org`.
 */
export function depsOf(t: DepTest, org: string | undefined, g: DepGraph = new DepGraph()): TestDeps {
  const dir = resolve(t.dir);
  const inOwn = (f: string): boolean => f === dir || f.startsWith(dir + sep);
  const own = new Map<string, string>();
  const code = new Map<string, string>();
  const closure = g.closure(join(g.roots.repo, t.script));
  for (const [f, h] of closure) (inOwn(f) ? own : code).set(g.label(f), h);
  for (const f of g.configFiles(org)) {
    const n = g.node(f);
    if (n && !inOwn(f)) code.set(g.label(f), n.hash);
  }
  // Which files are there only because a loader on the path reaches them by a computed import.
  const targets = new Set(DYNAMIC_LOADS.filter((d) => closure.has(resolve(g.roots.repo, d.loader))).flatMap((d) => d.targets(g.roots).map((x) => g.label(resolve(x)))));
  const dynamic = [...closure.keys()].map((f) => g.label(f)).filter((l) => targets.has(l));
  return { own, code, dynamic };
}

/** One fingerprint over labelled hashes: sorted, so the order files were found in does not count. */
export function shaOfParts(parts: ReadonlyMap<string, string>): string {
  const h = createHash("sha256");
  for (const k of [...parts.keys()].sort()) h.update(`\0${k}\0${parts.get(k)}`);
  return h.digest("hex").slice(0, 16);
}

/**
 * The fingerprint of the code one test stands on (2026-12-03): its closure outside its own folder, the engagement's
 * configuration, the config of the org it runs on. It replaced the one global fingerprint (`kitShaOf`) in the proof's
 * record (`proven.kit`, the field name kept), the confirmation's, the list and the proof's mid-run check.
 */
export const codeShaOf = (t: DepTest, org: string | undefined, g?: DepGraph): string => shaOfParts(depsOf(t, org, g).code);

/** The labels that differ between two readings: changed, added or gone. Sorted. */
export function changedParts(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of before) if (after.get(k) !== v) out.push(after.has(k) ? k : `${k} (gone from what it imports)`);
  for (const k of after.keys()) if (!before.has(k)) out.push(`${k} (newly imported)`);
  return out.sort();
}

/**
 * The prover's and the confirmer's check after a replay (2026-12-03): the test's own code, read before and after.
 * An edit outside it (another chat's action this test does not import) lets the proof go on; an edit inside it
 * refuses, naming the file(s): the replays did not run one code. Every script imports the kit, so an edit of a kit
 * file the run loads still refuses every proof under way.
 */
export function midRunChange(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): { files: string[] } | null {
  const files = changedParts(before, after);
  return files.length ? { files } : null;
}

// ── what a change touches ──

/** A test as `affectedBy` needs it. */
export interface AffectedInput {
  id: string;
  /** The test's folder, as a repository path ("tests/story/X"). */
  folder: string;
  status: "draft" | "proven";
  /** The labels of the code it stands on (`TestDeps.code` keys, own-folder files excluded). */
  code: ReadonlySet<string>;
  /** Whether its manifest now differs from its proof in what it makes a run do (`changedSinceProven`). */
  manifestChanged?: boolean;
}

export type AffectedWhy = "script" | "manifest" | "notes" | "code";

export interface AffectedTest {
  id: string;
  status: "draft" | "proven";
  /** Each changed file that touches it, and how. */
  files: { file: string; why: AffectedWhy }[];
  /** What to run for it: prove (its own folder changed, or it is a draft), confirm (only code it stands on), none (notes, words). */
  run: "prove" | "confirm" | "none";
}

/** The areas whose change touches the kit itself: `npm run test:smoke` is then due. */
export const KIT_AREAS = ["kit/", "base/", "scripts/lib/"] as const;

/**
 * The tests a set of changed files touches, and what to run next (2026-12-03), per the table in kit/README.md:
 * `test:prove` when the test's own script or a file beside it changed (and for a draft, which has no proof to
 * confirm); `test:confirm` when only code it stands on changed; `npm run verify` and `test:smoke` first when
 * anything under kit/, base/ or scripts/lib/ changed. Pure: paths in, tests and commands out.
 */
export function affectedBy(changed: readonly string[], tests: readonly AffectedInput[]): { tests: AffectedTest[]; untouched: string[]; commands: string[] } {
  const touched = new Set<string>();
  const out: AffectedTest[] = [];
  for (const t of tests) {
    const files: { file: string; why: AffectedWhy }[] = [];
    for (const f of changed) {
      if (f.startsWith(t.folder + "/")) {
        const rest = f.slice(t.folder.length + 1);
        files.push({ file: f, why: rest === "test.json" ? "manifest" : rest === "NOTES.md" ? "notes" : "script" });
      } else if (t.code.has(f)) files.push({ file: f, why: "code" });
    }
    if (!files.length) continue;
    files.forEach((x) => touched.add(x.file));
    const script = files.some((x) => x.why === "script") || (files.some((x) => x.why === "manifest") && !!t.manifestChanged);
    const code = files.some((x) => x.why === "code");
    // A draft has no proof to confirm: whatever touched it, the next step is its proof.
    const run = script ? "prove" : code ? (t.status === "proven" ? "confirm" : "prove") : "none";
    out.push({ id: t.id, status: t.status, files, run });
  }
  const kit = changed.some((f) => KIT_AREAS.some((a) => f.startsWith(a)));
  const commands = [
    ...(kit ? ["npm run verify", "npm run test:smoke"] : []),
    ...out.filter((t) => t.run === "prove").map((t) => `npm run test:prove -- ${t.id}`),
    ...out.filter((t) => t.run === "confirm").map((t) => `npm run test:confirm -- ${t.id}`),
  ];
  return { tests: out, untouched: changed.filter((f) => !touched.has(f)), commands };
}

// ── one test's closure, by area ──

/** The area a label belongs to, for `test:deps`: kit, actions, base/<package>, scripts/lib, configuration, other. */
export function areaOf(label: string, r: Pick<DepRoots, "engagementLabel"> & { actionsLabel: string }): string {
  if (label.startsWith("kit/")) return "kit";
  if (label.startsWith(r.actionsLabel + "/")) return "actions";
  const base = /^base\/([^/]+)\//.exec(label);
  if (base) return `base/${base[1]}`;
  if (label.startsWith("scripts/")) return label.startsWith("scripts/lib/") ? "scripts/lib" : "scripts";
  const e = r.engagementLabel + "/";
  if (label.startsWith(e)) {
    const rest = label.slice(e.length);
    if (rest === "index.ts" || rest === "engagement.json" || rest.startsWith("policy/") || rest.startsWith("scenarios/") || rest.startsWith("org/")) return "configuration";
    return "engagement (other)";
  }
  return "other";
}

/** The labels grouped by area, areas in a fixed order, files sorted. */
export function byArea(labels: Iterable<string>, r: Pick<DepRoots, "engagementLabel"> & { actionsLabel: string }): [string, string[]][] {
  const groups = new Map<string, string[]>();
  for (const l of labels) {
    const a = areaOf(l, r);
    groups.set(a, [...(groups.get(a) ?? []), l]);
  }
  const rank = (a: string): number => (a === "kit" ? 0 : a === "actions" ? 1 : a.startsWith("base/") ? 2 : a === "scripts/lib" ? 3 : a === "scripts" ? 4 : a === "configuration" ? 5 : a === "engagement (other)" ? 6 : 7);
  return [...groups.entries()].map(([a, f]) => [a, f.sort()] as [string, string[]]).sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

// ── the guard: computed imports that nobody listed ──

/**
 * The files under `dirs` (repository paths) that hold more computed `import(`/`require(` calls than `DYNAMIC_LOADS`
 * lists for them. Read by the unit test that keeps the list from rotting (2026-12-03). Test files are not counted.
 */
export function unlistedComputedImports(repo: string, dirs: readonly string[], listed: typeof DYNAMIC_LOADS = DYNAMIC_LOADS): { file: string; found: number; listed: number }[] {
  const out: { file: string; found: number; listed: number }[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).sort()) {
      const file = join(dir, f);
      if (statSync(file).isDirectory()) {
        if (f !== "node_modules") walk(file);
        continue;
      }
      if (!isSource(f)) continue;
      const found = readImports(readFileSync(file, "utf8"), file).computed;
      const rel = relative(repo, file).split(sep).join("/");
      const known = listed.find((d) => d.loader === rel)?.sites ?? 0;
      if (found > known) out.push({ file: rel, found, listed: known });
    }
  };
  for (const d of dirs) walk(join(repo, d));
  return out;
}
