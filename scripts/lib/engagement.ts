// ══════════════════════════════════════════════════════════════════════
// ── Loading an engagement's composition root, through the CONFIG PATH ──
// ══════════════════════════════════════════════════════════════════════
//
// The base never imports an engagement (ARCHITECTURE — Ports & Adapters), so every CLI entry point
// has to find `custom/{engagement}/index.ts` itself and hand the ports to the engine. Three scripts
// had grown their own copy of this — `serve`, `e2e-quote`, `e2e-ui` — identical down to the comment,
// and a fourth was about to be written for `discover`. Two variants of one pattern is a defect
// (CLAUDE.md hard rule #3); four would be a habit.
//
// ── The failure this loader is shaped around ──
//
// A missing or broken composition root must not stop a run: the base ships a working default for
// every port, so the correct behaviour is to continue on defaults. But continuing SILENTLY is what
// makes it dangerous — the operator believes a policy is in force while the engine uses another.
// So the fallback is always announced, and the caller decides nothing.
//
// This is not hypothetical. It has already happened twice in this codebase, both times leaving a port
// that "existed" while nothing consumed it:
//
//   · `serve` passed no ports at all, so a NamingPolicy adapter sat unused while the UI composed its
//     own weaker name.
//   · `discover` — both doors — never passed `scopePolicy` or `fieldPolicy`, so an engagement could
//     write a ScopePolicy, wire it into `ports`, and watch discovery ignore it. Measured on a large
//     org: the policy asked for a small sample and the capture took the base default's full cap,
//     reporting `strategy: "all"` while a different strategy was declared.

import { existsSync } from "node:fs";
import { referencePath } from "../../base/rlm-infra/src/rules/reference.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { EngagementPorts, FieldPolicy, ScopePolicy } from "@rlm/contracts";
import { registerEngagementAxes } from "@rlm/platform";
import { ScenarioRefusedError, type FlowScenario } from "@rlm/run";

/**
 * Load `ports` from an engagement root, or `undefined` when there is none to load.
 *
 * `pathToFileURL`, never the raw absolute path: on Windows `resolve()` returns `D:\…`, and Node's ESM
 * loader reads the drive letter as a URL SCHEME rather than a path. The import then throws and the
 * ports fall back to base defaults — on Windows only, which is the worst shape a difference can take.
 *
 * `notify` receives the reason when nothing could be loaded. It fires ONLY then, so a caller that must
 * treat a broken root as broken (`fields:verify`) can rely on "notify was called". It is a parameter rather than a
 * `console.log` so this stays usable from a server, where stdout is a log rather than a conversation;
 * callers that pass nothing get silence, and are choosing it explicitly.
 */
export async function loadEngagementPorts(
  engagementRoot: string,
  notify?: (message: string) => void,
): Promise<EngagementPorts | undefined> {
  // A reference folder is never an engagement (custom/_examples/…), whatever spelling its path was given in.
  // Judged as the file system reads it; the folder that is loaded is the canonical one that was judged.
  const reference = referencePath(engagementRoot);
  if (reference.refusal) throw new Error(`engagement refused: ${reference.refusal}`);
  engagementRoot = reference.canonical;
  // The scenario loader's rule, applied to the composition root: ABSENT is a legitimate state (base
  // defaults are a complete policy set), PRESENT AND BROKEN is a defect that stops the run. It used to
  // catch every import error and fall back to defaults — so a syntax error in `index.ts` silently dropped
  // the engagement's naming prefix, personas and scope, and a write run named its records with the base
  // prefix in a client-facing org while the log line called it "base defaults apply".
  const file = resolve(engagementRoot, "index.ts");
  if (!existsSync(file)) {
    notify?.("no engagement index.ts — base defaults apply");
    return undefined;
  }
  let mod: { ports?: EngagementPorts };
  try {
    mod = (await import(pathToFileURL(file).href)) as { ports?: EngagementPorts };
  } catch (e) {
    throw new Error(
      "the engagement's composition root failed to load — refusing rather than running on base defaults.\n" +
        `   ${file}\n   ${(e as Error).message}`,
    );
  }
  if (!mod.ports) {
    notify?.("the engagement's index.ts exports no `ports` — base defaults apply");
    return undefined;
  }
  // The engagement's own objects join the registry HERE, the one loader every door goes through, so the
  // dashboard's routes (which receive no axes) read the same list as the command line. A declaration the
  // registry refuses stops the load, like a broken composition root: running without it would capture
  // less than the engagement asked for and say nothing.
  registerEngagementAxes(mod.ports.axes ?? []);
  return mod.ports;
}

/**
 * The discovery-relevant policies from a set of ports, shaped for `runDiscovery`'s optional inputs.
 *
 * Exists so the CLI entry points cannot drift on WHICH policies discovery honours. The browser door
 * (`rlm-app`, Zone A) cannot import from `scripts/`, so it spreads the same two keys itself — a port
 * added to discovery later is added here AND in `server.ts`'s discover route.
 *
 * Absent keys rather than `undefined` values, because `runDiscovery` distinguishes them under
 * `exactOptionalPropertyTypes`.
 */
export function discoveryPolicies(ports?: EngagementPorts): {
  scopePolicy?: ScopePolicy;
  fieldPolicy?: FieldPolicy;
} {
  return {
    ...(ports?.scope ? { scopePolicy: ports.scope } : {}),
    ...(ports?.field ? { fieldPolicy: ports.field } : {}),
  };
}

// ══════════════════════════════════════════════════════════════════════
// ── Loading and choosing the engagement's SCENARIOS — one way, not five ──
// ══════════════════════════════════════════════════════════════════════
//
// `custom/{engagement}/scenarios/index.ts` was read by five hand-written copies — `e2e-quote`,
// `e2e-ui`, `serve`, `bulk-quote`, `form:verify` — and they disagreed about what a failure meant:
//
//   · two of them chose by name through `mod.scenarioByName?.(wanted)`. That export is OPTIONAL in the
//     module contract, so a module without it turned `--scenario quote-only` into `undefined` — and the
//     run went ahead on the base's default steps under no scenario at all.
//   · three of them swallowed ANY import error, a syntax error included, and carried on as if the
//     module did not exist. A broken file and a missing file looked identical, and both ran defaults.
//
// ── Why this refuses where `loadEngagementPorts` continues ──
//
// Every port has a working base default, so a missing composition root degrades to a policy that is at
// least announced. A scenario is not a policy, it is WHAT RUNS: a broken scenarios module that falls back
// to the base steps executes a different flow from the one the engagement wrote — without its custom
// steps and quote fields — on a write path. "Absent" is a legitimate state (the base steps are a complete
// flow); "present and unreadable" is a defect, and it stops the run here.

// `ScenarioRefusedError` and `resolveScenario` live in `@rlm/run` beside `FlowScenario`: the app's three run
// routes choose a scenario too, and they cannot import from `scripts/`. Re-exported so a script reaches the
// loader and the chooser from one place.
export { resolveScenario, ScenarioRefusedError } from "@rlm/run";

/** What `loadScenarioModule` found. `absent` means the FILE does not exist, and nothing else. */
export interface ScenarioModule {
  readonly scenarios: readonly FlowScenario[];
  readonly source: "absent" | "loaded";
}

/**
 * Load `scenarios/index.ts` from an engagement root.
 *
 * Absence is decided by the file system, never by reading the import error: "Cannot find module" is also
 * what a module says when one of ITS OWN imports is missing, and reading that as "no scenarios" is exactly
 * how a broken module used to become base defaults.
 *
 * `pathToFileURL` for the same Windows reason as `loadEngagementPorts` above.
 */
export async function loadScenarioModule(engagementRoot: string): Promise<ScenarioModule> {
  const file = resolve(engagementRoot, "scenarios", "index.ts");
  if (!existsSync(file)) return { scenarios: [], source: "absent" };
  let mod: { scenarios?: unknown };
  try {
    mod = (await import(pathToFileURL(file).href)) as { scenarios?: unknown };
  } catch (e) {
    throw new ScenarioRefusedError(
      "the engagement's scenarios module failed to load — refusing rather than running base defaults.\n" +
        `   ${file}\n   ${(e as Error).message}`,
    );
  }
  if (mod.scenarios === undefined) return { scenarios: [], source: "loaded" };
  // A `scenarios` export that is not an array is a module that loaded and still cannot be read; treating
  // it as "none" would be the same silent fallback by a different route.
  if (!Array.isArray(mod.scenarios)) {
    throw new ScenarioRefusedError(`the engagement's scenarios module exports \`scenarios\`, but not as an array.\n   ${file}`);
  }
  return { scenarios: mod.scenarios as readonly FlowScenario[], source: "loaded" };
}
