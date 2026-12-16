// ── `npm run nav` — the helper's side of a navigator run ──
//
// Reads and writes FILES and nothing else: it opens no org, no browser and no connection. The run it
// talks to is another process (`npm run e2e:ui -- … --nav trip`), reached through that run's own
// directory under `reports/{runId}/nav/`.
//
// A function over explicit inputs rather than a script body, so the whole door is testable without a
// terminal: argv in, lines out, an exit code back. 0 ok · 1 the answer was a refusal · 2 bad usage.
//
// ── The check every subcommand that names a run makes first ──
//
// `reports/{runId}/` has no org segment — an engagement's runs against all its orgs sit side by side.
// So "the run I named" and "the org whose config I passed" are two independent claims, and a command
// built from one org's config must not reach a run on another. Each such subcommand compares the org
// config with the run's own `state.json` before it reads a pause or writes anything.

import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { engagementPaths, type EngagementPaths, type NavCommand, type NavState, type WaitFor } from "@rlm/contracts";
import { loadOrgProfile } from "@rlm/infra";
import {
  CommandRefusedError,
  LOOKS,
  REPLAYS_TO_ACCEPT,
  RecipeRefusedError,
  acceptanceOf,
  entriesHash,
  promote,
  readAcceptedRecipe,
  readCandidate,
  readPause,
  readReplays,
  readReply,
  readState,
  scrub,
  sendCommand,
  writeAcceptedRecipe,
} from "@rlm/run";

export const NAV_USAGE = [
  "npm run nav -- status  <org.json> [--run <runId>]",
  "npm run nav -- send    <org.json> --run <runId> <look> [args…]",
  "npm run nav -- send    <org.json> --run <runId> retry [--when-button <text> | --when-text <text>]",
  "npm run nav -- send    <org.json> --run <runId> fail [--reason <text>]",
  "npm run nav -- recipe  <org.json> --scenario <name>",
  "npm run nav -- promote <org.json> --scenario <name>",
  `looks: ${Object.keys(LOOKS).join(", ")}`,
].join("\n");

export interface NavCliIo {
  out(line: string): void;
  err(line: string): void;
  sleep?: (ms: number) => Promise<void>;
  /** How long `send` waits for the run's reply. */
  replyTimeoutMs?: number;
  now?: () => number;
}

class Usage extends Error {}

/** `--flag value` pairs pulled out of the words; everything else stays, in order. */
function split(words: readonly string[], valueFlags: readonly string[]): { flags: Map<string, string>; rest: string[] } {
  const flags = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (w.startsWith("--")) {
      const name = w.slice(2);
      if (!valueFlags.includes(name)) throw new Usage(`unknown flag ${w}`);
      const value = words[i + 1];
      if (value === undefined) throw new Usage(`${w} needs a value`);
      flags.set(name, value);
      i += 1;
    } else rest.push(w);
  }
  return { flags, rest };
}

/** The run's state — or a refusal when there is no such navigator run, or it belongs to another org. */
function stateOf(paths: EngagementPaths, org: string, runId: string): { dir: string; state: NavState } {
  const dir = paths.navDir(runId);
  const state = readState(dir);
  if (!state) throw new CommandRefusedError(`run ${runId} has no navigator directory — was it started with --nav?`);
  if (state.org !== org) {
    throw new CommandRefusedError(
      `run ${runId} is against org "${state.org}", and the org config passed is for "${org}" — nothing was read or written`,
    );
  }
  return { dir, state };
}

function describe(o: NavCliIo, dir: string, state: NavState): void {
  o.out(`run ${state.runId} · org ${state.org} · ${state.mode} · ${state.status} · ${state.pauses} pause(s) · updated ${state.updatedAt}`);
  if (state.verdict) o.out(`  verdict ${state.verdict}${state.summary ? ` — ${state.summary}` : ""}`);
  const pause = readPause(dir);
  if (!pause) return;
  o.out(`  PAUSED at step ${pause.step.id} · ${pause.step.name} (${pause.phase}, attempt ${pause.attempt}) — pause ${pause.seq}, until ${pause.deadline}`);
  o.out(`  ${pause.retryable ? "can be answered: retry | fail" : "its run failed — it can be looked at and answered: fail (a run is never repeated)"}`);
  if (pause.error) o.out(`  error: ${pause.error}`);
  for (const c of pause.failedChecks ?? []) {
    o.out(`  ✗ ${c.what}${c.expected === undefined ? "" : ` — expected ${c.expected}`}${c.actual === undefined ? "" : `, got ${c.actual}`}`);
  }
}

export async function navCli(argv: readonly string[], io: NavCliIo): Promise<number> {
  // Every line this door prints is scrubbed — it prints what a page said and what a step's error said.
  const o: NavCliIo = { ...io, out: (l) => io.out(scrub(l)), err: (l) => io.err(scrub(l)) };
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = io.now ?? Date.now;
  try {
    const [sub, config, ...words] = argv;
    if (!sub || !config) throw new Usage("a subcommand and an org config are needed");
    const profile = loadOrgProfile(resolve(config));
    const paths = engagementPaths(resolve(config, "..", ".."));

    if (sub === "status") {
      const { flags, rest } = split(words, ["run"]);
      if (rest.length) throw new Usage(`unexpected: ${rest.join(" ")}`);
      const run = flags.get("run");
      if (run) {
        const { dir, state } = stateOf(paths, profile.org, run);
        describe(o, dir, state);
        return 0;
      }
      // Without a run: this org's navigator runs, newest first. Other orgs' runs are not shown.
      const root = paths.reportsRoot();
      const mine: Array<{ dir: string; state: NavState }> = [];
      for (const name of existsSync(root) ? readdirSync(root) : []) {
        let dir: string;
        try {
          dir = paths.navDir(name);
        } catch {
          continue; // not a run directory (the Recycle Bin, a stray file)
        }
        const state = readState(dir);
        if (state && state.org === profile.org) mine.push({ dir, state });
      }
      mine.sort((a, b) => b.state.updatedAt.localeCompare(a.state.updatedAt));
      if (!mine.length) o.out(`no navigator run for org "${profile.org}" — start one: npm run e2e:ui -- ${config} --scenario <name> --nav trip`);
      for (const m of mine.slice(0, 10)) describe(o, m.dir, m.state);
      return 0;
    }

    if (sub === "send") {
      const { flags, rest } = split(words, ["run", "when-button", "when-text", "reason"]);
      const run = flags.get("run");
      if (!run) throw new Usage("send needs --run <runId> — a command is addressed to one run");
      const [name, ...args] = rest;
      if (!name) throw new Usage("send needs a command: a look, retry, or fail");
      const { dir } = stateOf(paths, profile.org, run);
      const pause = readPause(dir);
      if (!pause) throw new CommandRefusedError(`run ${run} is not paused — there is nothing to answer`);
      const whenButton = flags.get("when-button");
      const whenText = flags.get("when-text");
      if (whenButton !== undefined && whenText !== undefined) throw new Usage("one condition: --when-button or --when-text");
      const waitFor: WaitFor | undefined =
        whenButton !== undefined ? { look: "isButtonVisible", text: whenButton } : whenText !== undefined ? { look: "pageSays", text: whenText } : undefined;
      if (waitFor && name !== "retry") throw new Usage("--when-button / --when-text go with retry");
      const reason = flags.get("reason");
      if (reason !== undefined && name !== "fail") throw new Usage("--reason goes with fail");
      const command: NavCommand = {
        org: profile.org,
        runId: run,
        pause: pause.seq,
        command: name,
        // A word becomes a number ONLY where the look declares a number (`pathShows`'s patience). Anywhere
        // else digits are text: `pageSays 100` asks about the text "100", and "001" keeps its zeros.
        ...(args.length
          ? { args: args.map((a, i) => (LOOKS[name]?.args[i] === "number" && /^\d+$/.test(a) ? Number(a) : a)) }
          : {}),
        ...(waitFor ? { waitFor } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
      const seq = sendCommand(dir, command);
      const deadline = now() + (io.replyTimeoutMs ?? 120_000);
      for (;;) {
        const reply = readReply(dir, seq);
        if (reply) {
          if (reply.ok) {
            o.out(`✓ ${reply.command}`);
            if (reply.result !== undefined) o.out(typeof reply.result === "string" ? reply.result : JSON.stringify(reply.result, null, 2));
            return 0;
          }
          o.err(`✗ ${reply.command} — ${reply.refused ?? "refused"}`);
          return 1;
        }
        if (now() >= deadline) {
          o.err(`✗ no reply to command ${seq} — is run ${run} still running? (npm run nav -- status ${config} --run ${run})`);
          return 1;
        }
        await sleep(250);
      }
    }

    if (sub === "recipe" || sub === "promote") {
      const { flags, rest } = split(words, ["scenario"]);
      if (rest.length) throw new Usage(`unexpected: ${rest.join(" ")}`);
      const scenario = flags.get("scenario");
      if (!scenario) throw new Usage(`${sub} needs --scenario <name>`);
      // ONE reading of the candidate; everything below is about exactly that reading.
      const candidate = readCandidate(paths.recipeCandidateFile(profile.org, scenario));
      const replays = readReplays(paths.recipeReplaysDir(profile.org, scenario));
      const acceptedFile = paths.recipeFile(profile.org, scenario);

      if (sub === "promote") {
        const accepted = promote(candidate, replays);
        writeAcceptedRecipe(acceptedFile, accepted);
        o.out(`✓ written ${acceptedFile}`);
        o.out(`  ${accepted.entries.length} entr${accepted.entries.length === 1 ? "y" : "ies"} · ${accepted.accepted.entriesHash.slice(0, 12)} · accepted on runs ${accepted.accepted.replays.join(", ")}`);
        o.out("  it is a tracked file now — read it, then commit it");
        return 0;
      }

      const accepted = readAcceptedRecipe(acceptedFile);
      if (!candidate && !accepted) {
        o.out(`no recipe for scenario "${scenario}" on org "${profile.org}" — a trip that passes after help writes a candidate`);
        return 0;
      }
      if (accepted) {
        o.out(`accepted  ${acceptedFile} · ${accepted.accepted.entriesHash.slice(0, 12)} · on runs ${accepted.accepted.replays.join(", ")}`);
      }
      if (candidate) {
        const a = acceptanceOf(candidate.entries, replays);
        o.out(`candidate from run ${candidate.derivedFrom} · ${entriesHash(candidate.entries).slice(0, 12)} · ${a.runs.length} of ${REPLAYS_TO_ACCEPT} replays count${a.accepted ? " — can be promoted" : ""}`);
        for (const e of candidate.entries) {
          o.out(`  step ${e.step}: check again${e.waitFor ? ` once ${e.waitFor.look}(${JSON.stringify(e.waitFor.text)})` : " at once"}`);
        }
        for (const r of replays.filter((x) => x.entriesHash === a.entriesHash)) {
          o.out(`  replay ${r.runId} · ${r.clean && r.exercised ? "counts" : "does not count"}${r.reason ? ` — ${r.reason}` : ""}`);
        }
      }
      return 0;
    }

    throw new Usage(`unknown subcommand "${sub}"`);
  } catch (e) {
    if (e instanceof Usage) {
      o.err(`✗ ${e.message}\n${NAV_USAGE}`);
      return 2;
    }
    if (e instanceof CommandRefusedError || e instanceof RecipeRefusedError) {
      o.err(`✗ refused — ${e.message}`);
      return 1;
    }
    o.err(`✗ nav: ${(e as Error).message}`);
    return 1;
  }
}
