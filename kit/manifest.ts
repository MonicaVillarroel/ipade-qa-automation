// The manifest beside every test: what it is, what it touches, and whether its script is proven.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { engagementNameRefusal, referencePathRefusal } from "../base/rlm-infra/src/rules/reference.mjs";
import { validateDeclaration, type InputsDeclaration } from "./inputs";
import { validateRequired, type RequiredAssertion } from "./required";

export const REPO_ROOT = resolve(__dirname, "..");
export const TESTS_ROOT = join(REPO_ROOT, "tests");
/** Bare tests that ship with the tool: the shape to copy from, and a smoke check of a new org. They create nothing. */
export const EXAMPLES_ROOT = join(REPO_ROOT, "kit", "examples");
/**
 * The checkout that owns the run data. Code may run from a git worktree (`.worktrees/<topic>`, SPEC §8), but the
 * run folders, ledgers, slots and each person's sign-in are one set per machine and live in the main checkout,
 * so that every chat sees the same ones.
 */
const WORKTREE_DIRS = [`${sep}.worktrees${sep}`, `${sep}.claude${sep}worktrees${sep}`];
const inWorktree = WORKTREE_DIRS.find((d) => REPO_ROOT.includes(d));
export const MAIN_ROOT = inWorktree ? REPO_ROOT.slice(0, REPO_ROOT.indexOf(inWorktree)) : REPO_ROOT;

/**
 * The one engagement this repository serves: the directory under `custom/` that holds org configs (`org/`).
 * The kit does not know its name. Org configs, actions, ledgers and run folders live under it.
 * `QA_ENGAGEMENT=<name>` chooses one when a repository holds several.
 */
function engagementName(): string {
  const custom = join(MAIN_ROOT, "custom");
  const asked = process.env["QA_ENGAGEMENT"];
  if (asked) {
    // One folder directly under custom/, never a path and never a reference folder (base/rlm-infra/src/rules/reference.mjs).
    const no = engagementNameRefusal(asked) ?? referencePathRefusal(join(custom, asked));
    if (no) throw new Error(`QA_ENGAGEMENT: ${no}`);
    if (!existsSync(join(custom, asked, "org"))) throw new Error(`QA_ENGAGEMENT=${asked}: no custom/${asked}/org/ in ${MAIN_ROOT}`);
    return asked;
  }
  const found = existsSync(custom) ? readdirSync(custom).filter((d) => existsSync(join(custom, d, "org"))) : [];
  if (found.length === 1) return found[0]!;
  throw new Error(found.length ? `several engagements under custom/ (${found.join(", ")}): name one with QA_ENGAGEMENT=<name>` : `no engagement: custom/<client>/org/ does not exist in ${MAIN_ROOT}`);
}
export const ENGAGEMENT = engagementName();
export const ENGAGEMENT_ROOT = join(MAIN_ROOT, "custom", ENGAGEMENT);
/** The same directory as a path from the repository root, for messages and commands a person will copy. */
export const ENGAGEMENT_PATH = `custom/${ENGAGEMENT}`;
/** The engagement's actions in the org. The code is this checkout's (a worktree runs its own), unlike the run data. */
export const ACTIONS_ROOT = join(REPO_ROOT, "custom", ENGAGEMENT, "actions");
/**
 * Where an example's proof is kept: on the client's side. An example is the tool's (`kit/examples/`), but "proven on
 * this org, as this user" is a fact about a client's org, and the boundary check refuses it in `kit/` (found by that
 * check on 2026-12-03, when proofs began to record their org).
 */
export const EXAMPLE_PROOFS_ROOT = join(REPO_ROOT, "custom", ENGAGEMENT, "examples");
export const isExampleDir = (dir: string): boolean => resolve(dir).startsWith(EXAMPLES_ROOT + sep);
/** The file that holds what this engagement proved about an example: `{ status, proven }`. */
export const exampleProofFile = (id: string): string => join(EXAMPLE_PROOFS_ROOT, `${id}.json`);

/** The org a command works on when none is named: `defaultOrg` in the engagement's `engagement.json`, else its only org config. */
export function defaultOrg(): string {
  const file = join(ENGAGEMENT_ROOT, "engagement.json");
  const named = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { defaultOrg?: string }).defaultOrg : undefined;
  if (named) return named;
  const orgs = readdirSync(join(ENGAGEMENT_ROOT, "org")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  if (orgs.length === 1) return orgs[0]!;
  throw new Error(`no default org: add "defaultOrg" to ${ENGAGEMENT_PATH}/engagement.json (org configs: ${orgs.join(", ") || "none"})`);
}

export const KINDS = ["org", "catalog", "pricing", "scenario", "story"] as const;
export type TestKind = (typeof KINDS)[number];
/** `read` = queries only; `api` = writes through the API; `ui` = the test is about what a person does on screen. */
export type Door = "read" | "api" | "ui";

export interface TestManifest {
  /** Unique. A story test uses the Jira key. */
  id: string;
  kind: TestKind;
  title: string;
  /** Where the expectations come from: a story file, a baseline, a spec. A path or a sentence. */
  source: string;
  /** Org names (`custom/<client>/org/<name>.json`) the test is meant for; the first is the default. */
  orgs: string[];
  /** Persona the browser runs as (`salesRep`, `dealDesk`, `admin`). Absent → the operator. */
  persona?: string;
  door: Door;
  /** Objects the test creates. Empty for a read-only test. */
  writes: string[];
  /** What it exercises, as search words: objects, pages, features. This is how earlier work is found. */
  covers: string[];
  /** The acceptance criteria of a story, word for word: the report lists them with a verdict each. */
  acceptance?: { id: string; text: string }[];
  /** The Jira parent (epic) and the stories tested together with this one, for finding related work. */
  related?: { parent?: string; stories?: string[] };
  /** Named inputs with their allowed values; the first value is the default. */
  params?: Record<string, string[]>;
  /**
   * What a run of this test may be given (docs/REDESIGN.md §11.2, 2026-12-04): fields, doors per stage, and the samples
   * that are proven one by one. Optional: a test without it runs, proves and fingerprints exactly as before.
   */
  inputs?: InputsDeclaration;
  /**
   * The checks a run must judge, with their expectation and the evidence their value is read from (§11.4b). Optional:
   * a run that misses one is "not a result" (the stopped path), refused by `test:prove` and `test:confirm`.
   */
  required?: RequiredAssertion[];
  /** `draft` until two replays in a row, with no model in the loop, ran to the end, cleaned up and judged alike. */
  status: "draft" | "proven";
  /** Run ids of the clean replays that made it proven, with the script's hash at the time. */
  proven?: ProvenRecord;
}

/**
 * What a proof proved. Everything after `kit` was added on 2026-12-03: a proof made with `--org <other>` or
 * `--persona <x>` read as a plain "proven", and a change of the manifest's persona, door, writes, params or criteria
 * did not make the test a draft again. A record without those fields (every proof made before) stands as it is.
 */
export interface ProvenRecord {
  runs: string[];
  scriptSha: string;
  verdict?: string;
  /**
   * The code this test stands on, at the time (`codeShaOf` in kit/deps.ts: what its script imports, the engagement's
   * configuration, the org config). A later change of it does not unprove the test; the list says so. Until
   * 2026-12-03 it held one fingerprint of all the code (`kitShaOf`): such a record differs from the test's own value
   * once, and reads "proven on earlier code" until a confirmation records the test's own.
   */
  kit?: string;
  /** `manifestShaOf` at the time: a later edit of what the manifest makes a run do is a changed test, like a changed script. */
  manifestSha?: string;
  /** The org config name and the org's Id both replays ran on. */
  org?: string;
  orgId?: string | null;
  /** The persona the browser signed in as in both replays; "operator" for the connected user. */
  persona?: string;
  /** The parameters both replays ran with, defaults included. */
  params?: Record<string, string>;
  /** Checks judged (PASS or FAIL rows) by each replay. */
  checks?: number[];
  /**
   * The signature of what both replays judged (`checksSig` of their `done` lines): what a later confirmation must
   * match. Stored from 2026-12-03; for an earlier proof `test:confirm` reads it from the proving run's report.
   */
  checksSig?: string;
  /**
   * What both replays judged, exactly (`resultSigOf` in kit/confirm.ts, "v1:<hash>"): each check row's group, name,
   * criterion, not-run state and status, each criterion's verdict, the overall verdict. Stored from 2026-12-03; a
   * proof made before gets it from its first confirmation (`resultSigFrom` names that replay).
   */
  resultSig?: string;
  /** The confirming replay a proof made before 2026-12-03 took its result signature from; absent when the proof made it. */
  resultSigFrom?: string;
  /** The verdict of each acceptance criterion in both replays (2026-12-03). */
  acs?: Record<string, string>;
  /**
   * The last replay that confirmed this proof on later code (`npm run test:confirm`, 2026-12-03): it ran cleanly in
   * the proof's context and gave the proof's result again. The proof's own fields above do not move with it (until
   * 2026-12-03 `kit` did, and a confirmed proof could not be told from one proved twice on that code); `by` says what
   * it was compared on ("result": the result signature; "legacy": checks signature, verdict and per-criterion verdicts).
   */
  /** `kit`: the test's own code fingerprint at the confirmation (`codeShaOf`, from 2026-12-03). */
  confirmed?: { run: string; at: string; kit: string; by?: "result" | "legacy" };
  /** A sample's proof: the sample and the hash of its values both replays ran with (2026-12-04). */
  inputs?: RunInputsContext;
  /**
   * A test that declares inputs is proven per sample (§11.4a): each sample's own record, with the fields above. The
   * fields above then repeat the record of the first declared sample that is proven, so that a reader of one proof
   * (the fingerprint guard, the list) reads a whole record. The test is "proven" when every declared sample is.
   */
  samples?: Record<string, ProvenRecord>;
}

/** The inputs of a run as its context records them: the sample (null: values of its own) and the hash of the values. */
export interface RunInputsContext {
  sample: string | null;
  sha: string;
}

/** The context of one replay, as its `done` line reports it. */
export interface ReplayContext {
  org?: string;
  orgId?: string | null;
  persona?: string | null;
  params?: Record<string, string>;
  /** Only a run of a test that declares inputs records it (2026-12-04). */
  inputs?: RunInputsContext | null;
}

/** The persona as stored in a proof: the connected user is "operator". */
export const personaLabel = (persona: string | null | undefined): string => persona || "operator";

const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : (v ?? null);

/**
 * The fingerprint of what the manifest makes a run do: kind, door, persona, writes, params, acceptance, orgs. Its
 * status, its proof, its title, source, covers and related stories are words about the test and do not change it
 * (2026-12-03). Key order inside the file does not count; the order of a list does.
 *
 * `inputs` (the declaration and its samples) and `required` (the required assertions) enter the hashed object only
 * when present (2026-12-04, docs/REDESIGN.md §11.5): `inputs: m.inputs ?? null` would change the value of every test
 * proven before them. A criterion's `checkedBy` is inside `acceptance` and counts only where it is written.
 */
export function manifestShaOf(m: TestManifest): string {
  const relevant = {
    kind: m.kind,
    door: m.door,
    persona: m.persona ?? null,
    writes: m.writes ?? [],
    params: m.params ?? {},
    acceptance: m.acceptance ?? [],
    orgs: m.orgs ?? [],
    ...(m.inputs !== undefined ? { inputs: m.inputs } : {}),
    ...(m.required !== undefined ? { required: m.required } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical(relevant))).digest("hex").slice(0, 16);
}

/**
 * The test is no longer what was proven: its script (or a file beside it) changed, or the part of its manifest a run
 * depends on. A proof made before the manifest was fingerprinted has no `manifestSha` and counts as unchanged here (the
 * list); a confirmation refuses such a proof (`confirmPreflight` in kit/confirm.ts, 2026-12-03).
 */
export function changedSinceProven(m: TestManifest, scriptSha: string): boolean {
  if (m.status !== "proven") return false;
  if (!m.proven) return true;
  return m.proven.scriptSha !== scriptSha || (!!m.proven.manifestSha && m.proven.manifestSha !== manifestShaOf(m));
}

/** Why two replays do not prove one thing together: they ran in different contexts. Null when the contexts agree. */
export function contextDifference(a: ReplayContext, b: ReplayContext): string | null {
  const diffs: string[] = [];
  if (a.org !== b.org) diffs.push(`org ${a.org ?? "?"} then ${b.org ?? "?"}`);
  if ((a.orgId ?? null) !== (b.orgId ?? null)) diffs.push(`org Id ${a.orgId ?? "?"} then ${b.orgId ?? "?"}`);
  if (personaLabel(a.persona) !== personaLabel(b.persona)) diffs.push(`persona ${personaLabel(a.persona)} then ${personaLabel(b.persona)}`);
  if (JSON.stringify(canonical(a.params ?? {})) !== JSON.stringify(canonical(b.params ?? {}))) diffs.push(`parameters ${JSON.stringify(a.params ?? {})} then ${JSON.stringify(b.params ?? {})}`);
  // Inputs only where a run records them: two replays of a test without inputs compare as before (2026-12-04).
  if ((a.inputs !== undefined || b.inputs !== undefined) && JSON.stringify(canonical(a.inputs ?? null)) !== JSON.stringify(canonical(b.inputs ?? null)))
    diffs.push(`inputs ${inputsWords(a.inputs)} then ${inputsWords(b.inputs)}`);
  return diffs.length ? diffs.join("; ") : null;
}

const inputsWords = (i: RunInputsContext | null | undefined): string => (!i ? "none" : `${i.sample ? `sample ${i.sample}` : "own values"} (${i.sha})`);

/** A replay that judged nothing: INFO with no PASS and no FAIL row. Two such replays agree and prove nothing (2026-12-03). */
export const checkedNothing = (d: { verdict: string; counts?: { passed: number; failed: number } }): boolean => d.verdict === "INFO" && (d.counts?.passed ?? 0) + (d.counts?.failed ?? 0) === 0;

/**
 * The context of a proof in a few words, only where it is not the test's default: "on <org>" when it is not the
 * manifest's first org, "as <persona>" when it is not the manifest's persona, "with k=v" for a parameter that is not
 * its default. Empty for a proof made in the default context and for a proof that did not record its context.
 */
export function provenContextNote(m: TestManifest): string {
  const p = m.proven;
  if (m.status !== "proven" || !p) return "";
  const parts: string[] = [];
  if (p.persona !== undefined && p.persona !== personaLabel(effectivePersona(m, undefined))) parts.push(`as ${p.persona}`);
  if (p.org !== undefined && p.org !== m.orgs[0]) parts.push(`on ${p.org}`);
  const changed = Object.entries(p.params ?? {}).filter(([k, v]) => m.params?.[k]?.[0] !== v);
  if (changed.length) parts.push(`with ${changed.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  return parts.join(" ");
}

export interface FoundTest {
  manifest: TestManifest;
  dir: string;
  /** Path of the script, relative to the repository root. */
  script: string;
  /** One of the tool's own examples (`kit/examples/`), not a test of the client. */
  example?: boolean;
}

export function readManifest(dir: string): TestManifest {
  const file = join(dir, "test.json");
  if (!existsSync(file)) throw new Error(`no test.json in ${dir}`);
  const m = JSON.parse(readFileSync(file, "utf8")) as TestManifest;
  // An example belongs to the tool, so it names no org: it is meant for every org of the engagement, the default one first.
  if (isExampleDir(dir)) {
    if (!m.orgs?.length) m.orgs = engagementOrgs();
    // Its own file says "draft" for ever; whether this engagement proved it is read from the client's side.
    const proof = m.id ? exampleProofFile(m.id) : "";
    if (proof && existsSync(proof)) {
      const p = JSON.parse(readFileSync(proof, "utf8")) as Pick<TestManifest, "status" | "proven">;
      if (p.status) m.status = p.status;
      if (p.proven) m.proven = p.proven;
    }
  }
  const problems: string[] = [];
  for (const k of ["id", "kind", "title", "source", "door", "status"] as const) if (!m[k]) problems.push(`"${k}" is missing`);
  if (m.kind && !KINDS.includes(m.kind)) problems.push(`"kind" must be one of ${KINDS.join(", ")}`);
  if (m.door && !["read", "api", "ui"].includes(m.door)) problems.push('"door" must be read, api or ui');
  if (!Array.isArray(m.orgs) || !m.orgs.length) problems.push('"orgs" must name at least one org');
  if (!Array.isArray(m.writes)) problems.push('"writes" must be a list (empty for a read-only test)');
  if (!Array.isArray(m.covers) || !m.covers.length) problems.push('"covers" must list what the test exercises');
  if (m.door === "read" && m.writes?.length) problems.push('a "read" test cannot list writes');
  // Opt-in keys: checked only where written (2026-12-04).
  if (m.inputs !== undefined) problems.push(...validateDeclaration(m.inputs).map((p) => `"inputs": ${p}`));
  if (m.required !== undefined) problems.push(...validateRequired(m.required, m.inputs !== undefined).map((p) => `"required": ${p}`));
  if (problems.length) throw new Error(`${file}: ${problems.join("; ")}`);
  return m;
}

/** The engagement's org configs by name, the default org first. */
function engagementOrgs(): string[] {
  const dir = join(ENGAGEMENT_ROOT, "org");
  // An org config names its org (`"org"`): other JSON kept in that folder (a template, a list of shares) is not one.
  const all = readdirSync(dir)
    .filter((f) => f.endsWith(".json") && f !== "example.json")
    .filter((f) => {
      try {
        return (JSON.parse(readFileSync(join(dir, f), "utf8")) as { org?: unknown }).org === f.slice(0, -5);
      } catch {
        return false;
      }
    })
    .map((f) => f.slice(0, -5));
  const first = all.length > 1 ? defaultOrg() : all[0];
  return first ? [first, ...all.filter((n) => n !== first)] : [];
}

/** Every test under `tests/<kind>/<id>/` that has a manifest and a `run.ts`, and the tool's examples (`kit/examples/<id>/`). */
export function findTests(): FoundTest[] {
  const out: FoundTest[] = [];
  if (existsSync(EXAMPLES_ROOT)) {
    for (const name of readdirSync(EXAMPLES_ROOT)) {
      const dir = join(EXAMPLES_ROOT, name);
      if (!existsSync(join(dir, "test.json")) || !existsSync(join(dir, "run.ts"))) continue;
      out.push({ manifest: readManifest(dir), dir, script: relative(REPO_ROOT, join(dir, "run.ts")), example: true });
    }
  }
  if (!existsSync(TESTS_ROOT)) return sorted(out);
  for (const kind of readdirSync(TESTS_ROOT)) {
    const kindDir = join(TESTS_ROOT, kind);
    if (!statSync(kindDir).isDirectory()) continue;
    for (const name of readdirSync(kindDir)) {
      const dir = join(kindDir, name);
      if (!existsSync(join(dir, "test.json")) || !existsSync(join(dir, "run.ts"))) continue;
      out.push({ manifest: readManifest(dir), dir, script: relative(REPO_ROOT, join(dir, "run.ts")) });
    }
  }
  return sorted(out);
}
/** The client's tests by kind and id, then the examples. */
const sorted = (tests: FoundTest[]): FoundTest[] =>
  tests.sort((a, b) => Number(!!a.example) - Number(!!b.example) || a.manifest.kind.localeCompare(b.manifest.kind) || a.manifest.id.localeCompare(b.manifest.id));

/**
 * The fingerprint of what a test is: its script and every file beside it that the script may read (expected
 * values, samples). The manifest and the notes are not part of it (the manifest has its own, `manifestShaOf`). A test with nothing but `run.ts` keeps the
 * hash of that file alone, so proofs made before 2026-12-03 still stand.
 *
 * One implementation for the run (which stamps it on its report) and for the library and the proof (which compare
 * against it). Until 2026-12-03 the run hashed `run.ts` alone while the proof expected this hash, so a test with a
 * data file beside its script could never be proven, and the refusal blamed the cleanup.
 */
export function scriptShaOfDir(dir: string): string {
  const top = (name: string) => join(dir, name);
  const h = createHash("sha256").update(readFileSync(top("run.ts")));
  const walk = (d: string): void => {
    for (const f of readdirSync(d).sort()) {
      const file = join(d, f);
      if (statSync(file).isDirectory()) walk(file);
      else if (file !== top("run.ts") && file !== top("test.json") && file !== top("NOTES.md")) h.update(f).update(readFileSync(file));
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 16);
}

/** The value of `--name x` or `--name=x` among raw command-line flags; undefined when absent or given no value. */
export function flagValue(flags: readonly string[], name: string): string | undefined {
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    if (f === `--${name}`) {
      const v = flags[i + 1];
      return v !== undefined && !v.startsWith("--") ? v : undefined;
    }
    if (f.startsWith(`--${name}=`)) return f.slice(name.length + 3) || undefined;
  }
  return undefined;
}

/**
 * The persona a run of this test signs the browser in as: the `--persona` flag over the manifest's; "operator" or
 * neither means the connected user himself (undefined). The runner, the proof and the run itself all ask this one
 * function, so a proof cannot think a run is the operator's while the run signs in as a seller (review, 2026-12-03).
 */
export function effectivePersona(manifest: Pick<TestManifest, "persona">, flag: string | undefined): string | undefined {
  const p = flag ?? manifest.persona;
  return !p || p === "operator" ? undefined : p;
}

// ── proofs per sample (2026-12-04, docs/REDESIGN.md §11.4a) ──
//
// A test that declares inputs is proven sample by sample: `proven.samples[<id>]` holds each sample's record, made by
// two agreeing replays of that sample. The test reads "proven" when every declared sample is proven on its current
// script and manifest; before that it is a draft with "proven k of n samples". A test without inputs has no samples
// and nothing here applies to it.

/** The declared samples' ids, in the order of the declaration; empty for a test without inputs. */
export const declaredSamples = (m: Pick<TestManifest, "inputs">): string[] => m.inputs?.samples?.map((s) => s.id) ?? [];

/** A sample's record stands for the test as it is: made on its current script and manifest. */
const sampleCurrent = (p: ProvenRecord | undefined, scriptSha: string, manifestSha: string): p is ProvenRecord => !!p && p.scriptSha === scriptSha && p.manifestSha === manifestSha;

/** Which declared samples are proven on the current script and manifest, and which are not. */
export function samplesStanding(m: TestManifest, scriptSha: string): { proven: string[]; missing: string[] } {
  const sha = manifestShaOf(m);
  const ids = declaredSamples(m);
  const proven = ids.filter((id) => sampleCurrent(m.proven?.samples?.[id], scriptSha, sha));
  return { proven, missing: ids.filter((id) => !proven.includes(id)) };
}

/** The manifest as one sample's proof sees it: "proven" with that sample's record as `proven`, or a draft. */
export function sampleManifest(m: TestManifest, sample: string): TestManifest {
  const { proven: _p, status: _s, ...rest } = m;
  const p = m.proven?.samples?.[sample];
  return p ? { ...rest, status: "proven", proven: p } : { ...rest, status: "draft" };
}

/** The status and proof once `samples` are the sample records: proven when every declared sample is, on the current code of the test. */
function fromSamples(m: TestManifest, samples: Record<string, ProvenRecord>, scriptSha: string): Pick<TestManifest, "status" | "proven"> {
  const sha = manifestShaOf(m);
  const ids = declaredSamples(m);
  const kept: Record<string, ProvenRecord> = {};
  for (const id of ids) if (sampleCurrent(samples[id], scriptSha, sha)) kept[id] = samples[id]!;
  const first = ids.find((id) => kept[id]);
  if (!first) return { status: "draft" };
  return { status: ids.every((id) => kept[id]) ? "proven" : "draft", proven: { ...kept[first]!, samples: kept } };
}

/**
 * The status and proof after sample `sample` was proven (`rec`): records of samples made on another script or manifest
 * are dropped (a changed test is proven again), the others kept.
 */
export function withSampleProof(m: TestManifest, sample: string, rec: ProvenRecord, scriptSha: string): Pick<TestManifest, "status" | "proven"> {
  const { samples: _s, ...own } = rec;
  return fromSamples(m, { ...(m.proven?.samples ?? {}), [sample]: own }, scriptSha);
}

/** After a replay of `sample` was not clean: that sample's record goes (as a whole test's proof goes today), the others stay. */
export function withoutSampleProof(m: TestManifest, sample: string, scriptSha: string): Pick<TestManifest, "status" | "proven"> {
  const { [sample]: _gone, ...rest } = m.proven?.samples ?? {};
  return fromSamples(m, rest, scriptSha);
}

export function findTest(id: string): FoundTest {
  const all = findTests();
  const hit = all.filter((t) => t.manifest.id.toLowerCase() === id.toLowerCase());
  if (hit.length === 1) return hit[0]!;
  if (hit.length > 1) throw new Error(`two tests share the id "${id}": ${hit.map((t) => t.script).join(", ")}`);
  throw new Error(`no test "${id}". Known: ${all.map((t) => t.manifest.id).join(", ") || "none"}`);
}
