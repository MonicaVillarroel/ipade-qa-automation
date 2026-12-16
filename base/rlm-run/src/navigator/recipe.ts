// ── A recipe — which checks get a second look, kept so the tool can give it with nobody helping ──
//
// A trip that passed after help has shown one way through. The recipe is that way written down: for
// each step whose check stopped, whether to check again at once or once the page shows something.
//
// It has three states, and no file that two writers share:
//
//   candidate   ONE file in STATE (operator-local, ignored by git), replaced whole and atomically by a
//               trip. A trip changes no tracked file, so the version it ran from is still clean after.
//   replays     one file PER replay, created exclusively and never changed. Two replays that end
//               together write two files; there is no history to lose a line of.
//   accepted    `recipes/{org}/{scenario}.json`, in git — written only by an explicit promotion,
//               committed by a person, and carrying the proof it was promoted on.
//
// A replay runs with a SNAPSHOT of the entries, taken when it starts, and its record carries the hash
// of that snapshot. So if a trip replaces the candidate while a replay is still running, the replay's
// record is about the old entries and counts for nothing about the new ones; and a promotion reads the
// candidate once and writes exactly what it read.
//
// Acceptance is arithmetic, not judgement: the two most recent replays of exactly these entries were
// both CLEAN (the run passed, every pause had an entry, no wait ran out) and both EXERCISED (every
// entry was actually used), in two different runs. A run that never paused is clean and proves nothing
// about a recipe, so it does not count.

import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RUN_ID_SHAPE, type AcceptedRecipe, type Recipe, type RecipeEntry, type RecipeReplay, type WaitFor } from "@rlm/contracts";
import { writeJsonAtomic } from "@rlm/infra";
import { waitForRefusal } from "./looks";
import { mustNotBeStored, scrub } from "./scrub";

const HASH = /^[0-9a-f]{64}$/;

/** How many clean, exercised replays in a row make a recipe accepted. */
export const REPLAYS_TO_ACCEPT = 2;

/** One pause of a navigator run, with what answered it — the navigator's own record. */
export interface AnsweredPause {
  step: string;
  phase: "run" | "verify";
  answer: "retry" | "fail" | "stop";
  /** With `retry`: the condition that was waited for first, when one was. */
  waitFor?: WaitFor;
}

export class RecipeRefusedError extends Error {
  constructor(message: string) {
    // Scrubbed where it is made: a refusal quotes what it refused — a name from a file, a parser's
    // complaint about that file — and every door prints refusals.
    super(scrub(message));
    this.name = "RecipeRefusedError";
  }
}

/**
 * Does this text carry a value of ONE run?
 *
 * Two shapes: one of the run's own tokens (its short id, its id — whatever the caller hands in), and a
 * record-Id-shaped word — 15 or 18 letters and digits holding both. The second is deliberately wide: a
 * long alphanumeric caption trips it, and the cost is a refusal a person reads, while missing a real
 * Id would cost a recipe that waits for last week's record.
 */
export function runOwnedValueIn(text: string, runTokens: readonly string[]): string | null {
  for (const token of runTokens) if (token && text.includes(token)) return token;
  for (const word of text.split(/[^A-Za-z0-9]+/)) {
    if ((word.length === 15 || word.length === 18) && /[0-9]/.test(word) && /[A-Za-z]/.test(word)) return word;
  }
  return null;
}

/** The identity of a recipe's entries — what a replay is a replay OF. */
export function entriesHash(entries: readonly RecipeEntry[]): string {
  const canonical = entries.map((e) => ({
    step: e.step,
    phase: e.phase,
    waitFor: e.waitFor ? { look: e.waitFor.look, text: e.waitFor.text } : null,
    answer: e.answer,
  }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** The candidate a passed trip yields, or a refusal saying why there is none. */
export function deriveCandidate(o: {
  org: string;
  scenario: string;
  runId: string;
  verdict: string;
  pauses: readonly AnsweredPause[];
  runTokens: readonly string[];
}): Recipe {
  if (o.verdict !== "PASSED") {
    throw new RecipeRefusedError(`the trip ended ${o.verdict}, and a recipe is written only from a trip that PASSED`);
  }
  if (!o.pauses.length) {
    throw new RecipeRefusedError("the trip never paused — the run passes unaided, so there is nothing to write down");
  }
  const entries: RecipeEntry[] = [];
  for (const pause of o.pauses) {
    if (pause.answer !== "retry" || pause.phase !== "verify") {
      // Unreachable for a trip that PASSED — a pause answered any other way fails or stops the run —
      // and refused rather than skipped, because a recipe missing a pause would replay as unscripted.
      throw new RecipeRefusedError(
        `the pause at step ${pause.step} (${pause.phase}) was answered "${pause.answer}" — a trip with such a pause did not pass`,
      );
    }
    if (pause.waitFor) {
      if (mustNotBeStored(pause.waitFor)) {
        throw new RecipeRefusedError(`the wait condition at step ${pause.step} carries something that must not be stored — no recipe is written`);
      }
      const owned = runOwnedValueIn(pause.waitFor.text, o.runTokens);
      if (owned) {
        throw new RecipeRefusedError(
          `the wait condition at step ${pause.step} names "${owned}", a value of that one run — ` +
            `the next run will have another, so it cannot be waited for again`,
        );
      }
    }
    entries.push({
      step: pause.step,
      phase: "verify",
      ...(pause.waitFor ? { waitFor: { look: pause.waitFor.look, text: pause.waitFor.text } } : {}),
      answer: "retry",
    });
  }
  return { version: 1, org: o.org, scenario: o.scenario, derivedFrom: o.runId, entries };
}

/** Where a recipe stands: how many replays count, and which runs they were. */
export interface Acceptance {
  entriesHash: string;
  /** Replays that count, newest last — at most `REPLAYS_TO_ACCEPT`. */
  runs: string[];
  accepted: boolean;
}

/**
 * Count backwards, newest first, over the replays OF THESE ENTRIES: each must be clean, exercised, and
 * a run not already counted. The first that is not ends the count — "in a row" means in a row.
 */
export function acceptanceOf(entries: readonly RecipeEntry[], replays: readonly RecipeReplay[]): Acceptance {
  const hash = entriesHash(entries);
  const mine = replays
    .filter((r) => r.entriesHash === hash)
    .sort((a, b) => (a.at === b.at ? a.runId.localeCompare(b.runId) : a.at.localeCompare(b.at)));
  const runs: string[] = [];
  for (let i = mine.length - 1; i >= 0 && runs.length < REPLAYS_TO_ACCEPT; i--) {
    const r = mine[i] as RecipeReplay;
    if (!r.clean || !r.exercised || runs.includes(r.runId)) break;
    runs.unshift(r.runId);
  }
  return { entriesHash: hash, runs, accepted: runs.length >= REPLAYS_TO_ACCEPT };
}

function parse(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new RecipeRefusedError(`${file} is not readable: ${(e as Error).message}`);
  }
}

function asRecipe(parsed: unknown, file: string): Recipe {
  const r = parsed as Partial<Recipe> | null;
  const ok =
    !!r &&
    r.version === 1 &&
    typeof r.org === "string" &&
    typeof r.scenario === "string" &&
    typeof r.derivedFrom === "string" &&
    Array.isArray(r.entries) &&
    r.entries.every(
      (e) =>
        e &&
        typeof e.step === "string" &&
        e.phase === "verify" &&
        e.answer === "retry" &&
        (e.waitFor === undefined || waitForRefusal(e.waitFor) === null),
    );
  if (!ok) throw new RecipeRefusedError(`${file} is not a recipe this version reads (version 1: org, scenario, derivedFrom, entries)`);
  const recipe = r as Recipe;
  // The WHOLE document, not its entries alone: `org`, `scenario` and `derivedFrom` are copied on by a
  // promotion into a tracked file, so each must be the plain name it claims to be.
  if (![recipe.org, recipe.scenario, recipe.derivedFrom].every((name) => RUN_ID_SHAPE.test(name)) || mustNotBeStored(parsed)) {
    throw new RecipeRefusedError(
      `${file}: its org, scenario and run must each be one plain name, and nothing in it may carry a credential or an authentication path — it is not read as a recipe`,
    );
  }
  return {
    version: 1,
    org: recipe.org,
    scenario: recipe.scenario,
    derivedFrom: recipe.derivedFrom,
    entries: recipe.entries.map((e) => ({
      step: e.step,
      phase: "verify",
      ...(e.waitFor ? { waitFor: { look: e.waitFor.look, text: e.waitFor.text } } : {}),
      answer: "retry",
    })),
  };
}

/**
 * The candidate, or `null` when there is none. A file that is there and is not a recipe THROWS: a
 * replay that quietly ran with no entries would report every pause as unscripted and read as a finding
 * about the org.
 */
export function readCandidate(file: string): Recipe | null {
  return existsSync(file) ? asRecipe(parse(file), file) : null;
}

/** Replace the candidate, whole and atomically. */
export function writeCandidate(file: string, recipe: Recipe): void {
  writeJsonAtomic(file, storable(recipe, "candidate"));
}

/**
 * The document, if it may be written — or a refusal. Every writer of a recipe file goes through this:
 * a reader that refuses a bad file is one guard, and a writer that cannot produce one is the other.
 */
function storable<T>(document: T, what: string): T {
  if (mustNotBeStored(document)) {
    throw new RecipeRefusedError(`the ${what} carries a credential or an authentication path — it is not written`);
  }
  return document;
}

/** Every replay record in the directory. A file that is not one THROWS — a record skipped is a count that lies. */
export function readReplays(dir: string): RecipeReplay[] {
  if (!existsSync(dir)) return [];
  const out: RecipeReplay[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    const r = parse(file) as Partial<RecipeReplay> | null;
    if (
      !r ||
      typeof r.runId !== "string" ||
      !RUN_ID_SHAPE.test(r.runId) ||
      typeof r.at !== "string" ||
      Number.isNaN(Date.parse(r.at)) ||
      typeof r.entriesHash !== "string" ||
      !HASH.test(r.entriesHash) ||
      typeof r.clean !== "boolean" ||
      typeof r.exercised !== "boolean" ||
      mustNotBeStored(r)
    ) {
      // A run id here ends up in a tracked file through a promotion, so it is held to the shape of one.
      throw new RecipeRefusedError(`${file} is not a replay record this version reads`);
    }
    out.push({
      runId: r.runId,
      at: r.at,
      clean: r.clean,
      exercised: r.exercised,
      ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
      entriesHash: r.entriesHash,
    });
  }
  return out;
}

/**
 * Record one replay — its own file, complete before it has its name, and never over an existing one.
 * A second record for the same run is refused: a run is one replay.
 */
export function recordReplay(file: string, replay: RecipeReplay): void {
  mkdirSync(dirname(file), { recursive: true });
  if (!RUN_ID_SHAPE.test(replay.runId) || !HASH.test(replay.entriesHash)) {
    throw new RecipeRefusedError("a replay record needs a run id and the hash of the entries it ran with — it is not written");
  }
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  // The reason is free text about a run — scrubbed like everything else this tool writes about one.
  writeFileSync(tmp, `${JSON.stringify(scrub(replay), null, 2)}\n`);
  try {
    linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new RecipeRefusedError(`a replay is already recorded for run ${replay.runId} — a run is recorded once`);
    }
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The accepted recipe in git, or `null` when there is none. */
export function readAcceptedRecipe(file: string): AcceptedRecipe | null {
  if (!existsSync(file)) return null;
  const parsed = parse(file);
  const recipe = asRecipe(parsed, file);
  const accepted = (parsed as Partial<AcceptedRecipe>).accepted;
  if (
    !accepted ||
    typeof accepted.entriesHash !== "string" ||
    !Array.isArray(accepted.replays) ||
    !accepted.replays.every((run) => typeof run === "string" && RUN_ID_SHAPE.test(run))
  ) {
    throw new RecipeRefusedError(`${file} carries no acceptance record — it was not written by a promotion`);
  }
  if (accepted.entriesHash !== entriesHash(recipe.entries)) {
    throw new RecipeRefusedError(
      `${file}: its entries were changed after it was accepted (the hash it was accepted on no longer matches) — it is not replayed as accepted`,
    );
  }
  return { ...recipe, accepted: { entriesHash: accepted.entriesHash, replays: accepted.replays.map(String) } };
}

/**
 * The accepted recipe a candidate becomes — or a refusal when its replays have not earned it.
 *
 * Pure, and over ONE reading of the candidate: the caller reads it once, passes it here, and writes
 * what comes back. A trip that replaces the candidate file meanwhile changes nothing about this result.
 */
export function promote(candidate: Recipe | null, replays: readonly RecipeReplay[]): AcceptedRecipe {
  if (!candidate) throw new RecipeRefusedError("there is no candidate to promote — a trip that passed after help writes one");
  const acceptance = acceptanceOf(candidate.entries, replays);
  if (!acceptance.accepted) {
    throw new RecipeRefusedError(
      `the candidate has ${acceptance.runs.length} of ${REPLAYS_TO_ACCEPT} replays that count ` +
        `(clean, every entry used, different runs, in a row) — it is not promoted`,
    );
  }
  return { ...candidate, accepted: { entriesHash: acceptance.entriesHash, replays: acceptance.runs } };
}

export function writeAcceptedRecipe(file: string, recipe: AcceptedRecipe): void {
  // Read back through the reader's own checks before it becomes a tracked file.
  asRecipe(recipe, file);
  if (!recipe.accepted.replays.every((run) => RUN_ID_SHAPE.test(run)) || !HASH.test(recipe.accepted.entriesHash)) {
    throw new RecipeRefusedError("the acceptance record names something that is not a run id or not a hash — it is not written");
  }
  writeJsonAtomic(file, storable(recipe, "accepted recipe"));
}
