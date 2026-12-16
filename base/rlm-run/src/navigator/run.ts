// ── A navigator run, from a door's point of view: open it, hand its hooks to the run, close it ──
//
// Everything a door would otherwise have to know lives here, so that the terminal door and any later
// one cannot do it two ways: where the candidate and the replay records are, which entries a replay
// runs with, when a candidate may be written, and how a replay is counted.
//
// The one decision worth reading twice is WHEN the entries are read: once, here, before the run starts.
// A replay runs with that snapshot and its record carries the snapshot's hash — so a trip that replaces
// the candidate while this replay is still running cannot make this replay count for entries it never ran.

import type { EngagementPaths, NavMode, RecipeEntry } from "@rlm/contracts";
import { openNavigator, judgeReplay, type Navigator } from "./navigator";
import {
  REPLAYS_TO_ACCEPT,
  RecipeRefusedError,
  acceptanceOf,
  deriveCandidate,
  entriesHash,
  readAcceptedRecipe,
  readCandidate,
  readReplays,
  recordReplay,
  writeCandidate,
} from "./recipe";
import { scrub } from "./scrub";

export interface NavigatorRunOptions {
  mode: NavMode;
  paths: EngagementPaths;
  /** `OrgProfile.org`. */
  org: string;
  scenario: string;
  runId: string;
  /** Values of this one run — its short id and whatever else must never end up in a recipe. */
  runTokens: readonly string[];
  waitMs: number;
  stop?: () => string | null;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  waitForMs?: number;
}

export interface NavigatorRun {
  navigator: Navigator;
  /** After the run: write the candidate or record the replay, and say what happened — one line each. */
  finish(verdict: string): string[];
}

/**
 * Open a navigator run. For a replay this THROWS (`RecipeRefusedError`) when there is nothing to
 * replay — before a browser is opened, because a replay with no entries can only report every pause
 * as unscripted.
 */
export function openNavigatorRun(o: NavigatorRunOptions): NavigatorRun {
  const now = o.now ?? Date.now;
  const log = (line: string): void => o.log(scrub(line));
  const candidateFile = o.paths.recipeCandidateFile(o.org, o.scenario);
  const replaysDir = o.paths.recipeReplaysDir(o.org, o.scenario);

  let entries: readonly RecipeEntry[] | undefined;
  let hash = "";
  if (o.mode === "replay") {
    const candidate = readCandidate(candidateFile);
    const accepted = candidate ? null : readAcceptedRecipe(o.paths.recipeFile(o.org, o.scenario));
    const recipe = candidate ?? accepted;
    if (!recipe) {
      throw new RecipeRefusedError(
        `there is no recipe to replay for scenario "${o.scenario}" on org "${o.org}" — ` +
          `a trip (--nav trip) that passes after help writes a candidate`,
      );
    }
    if (recipe.org !== o.org || recipe.scenario !== o.scenario) {
      throw new RecipeRefusedError(
        `the recipe found is for org "${recipe.org}", scenario "${recipe.scenario}" — not for this run`,
      );
    }
    entries = recipe.entries;
    hash = entriesHash(entries);
    log(
      `0. navigator  replaying the ${candidate ? "candidate" : "accepted recipe"} from run ${recipe.derivedFrom} — ` +
        `${entries.length} entr${entries.length === 1 ? "y" : "ies"}, ${hash.slice(0, 12)}`,
    );
  }

  const navigator = openNavigator({
    mode: o.mode,
    dir: o.paths.navDir(o.runId),
    runId: o.runId,
    org: o.org,
    waitMs: o.waitMs,
    ...(entries ? { entries } : {}),
    ...(o.stop ? { stop: o.stop } : {}),
    log,
    ...(o.now ? { now: o.now } : {}),
    ...(o.sleep ? { sleep: o.sleep } : {}),
    ...(o.pollMs === undefined ? {} : { pollMs: o.pollMs }),
    ...(o.waitForMs === undefined ? {} : { waitForMs: o.waitForMs }),
  });

  return {
    navigator,
    finish(verdict) {
      const lines: string[] = [];
      let summary: string;
      if (o.mode === "trip") {
        // The outcome is needed before the summary, and the summary before `done` is written — so the
        // navigator is closed twice over one outcome: read, then stamped.
        const outcome = navigator.finish(verdict);
        try {
          const candidate = deriveCandidate({
            org: o.org,
            scenario: o.scenario,
            runId: o.runId,
            verdict,
            pauses: outcome.pauses,
            runTokens: o.runTokens,
          });
          writeCandidate(candidateFile, candidate);
          summary = `candidate written — ${candidate.entries.length} entr${candidate.entries.length === 1 ? "y" : "ies"}, ${entriesHash(candidate.entries).slice(0, 12)}; replay it twice (--nav replay) before it can be promoted`;
        } catch (e) {
          if (!(e instanceof RecipeRefusedError)) throw e;
          summary = `no candidate — ${e.message}`;
        }
        lines.push(`navigator  trip · ${outcome.pauses.length} pause(s) · ${summary}`);
      } else {
        const outcome = navigator.finish(verdict);
        const judged = judgeReplay(verdict, (entries as readonly RecipeEntry[]).length, outcome);
        recordReplay(o.paths.recipeReplayFile(o.org, o.scenario, o.runId), {
          runId: o.runId,
          at: new Date(now()).toISOString(),
          clean: judged.clean,
          exercised: judged.exercised,
          ...(judged.reason ? { reason: judged.reason } : {}),
          entriesHash: hash,
        });
        const acceptance = acceptanceOf(entries as readonly RecipeEntry[], readReplays(replaysDir));
        summary =
          `replay ${judged.clean && judged.exercised ? "counts" : "does not count"}` +
          (judged.reason ? ` (${judged.reason})` : "") +
          ` · ${acceptance.runs.length} of ${REPLAYS_TO_ACCEPT} toward acceptance` +
          (acceptance.accepted ? " — ACCEPTED; `nav promote` writes it into the engagement" : "");
        lines.push(`navigator  replay · ${outcome.pauses.length} pause(s) · ${summary}`);
      }
      navigator.finish(verdict, summary);
      return lines.map((l) => scrub(l));
    },
  };
}
