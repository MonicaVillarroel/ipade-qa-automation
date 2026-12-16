// ══════════════════════════════════════════════════════════
// ── Choosing a scenario — one rule for every door ──────────
// ══════════════════════════════════════════════════════════
//
// Six entry points used to choose a scenario by hand — three scripts, the app's run route, its UI route and
// its bulk route — and they disagreed: one fell back to `scenarios[0]` while another required a name, two
// called the module's OPTIONAL `scenarioByName` through `?.`, so a typed name silently became no scenario
// at all when the export was missing. One function now; the doors differ only in the rule they state for
// the unnamed case, and that difference is explicit at each call site.
//
// Loading the module is not here: that is a filesystem act, done once by whoever composes the engagement
// (`scripts/lib/engagement.ts`'s `loadScenarioModule`), and a list of scenarios is what reaches a door.

import type { FlowScenario } from "./quote-run";

/**
 * A scenario could not be loaded or chosen. Its own class so an entry point can say "nothing was created"
 * truthfully: choosing happens before any connection opens, and a generic failure handler on a write path
 * otherwise prints the recovery-ledger advice for a run that never started.
 */
export class ScenarioRefusedError extends Error {
  override readonly name = "ScenarioRefusedError";
}

export interface ResolveScenarioOptions {
  /**
   * What happens when no name was given:
   *
   *   · `"first"` — the engagement's own order decides (after `prefer`, below), and the caller prints which
   *     one ran. An empty list yields `undefined`: the base's standard steps, a real path when there is no
   *     module.
   *   · `"required"` — more than one candidate and none named is refused. A sweep that picks one by
   *     position runs a flow nobody chose; measured once, `scenarios[0]` ran a flow that priced nothing.
   *     Exactly one candidate is unambiguous and is taken.
   */
  whenUnnamed: "first" | "required";
  /**
   * Narrows the UNNAMED choice to scenarios able to do what the door needs — a sweep asks for one that
   * reaches pricing (`scenarioPrices`). Never applied to a name: a named scenario is what was asked for,
   * and the door's own check refuses it if it cannot serve.
   */
  prefer?: (scenario: FlowScenario) => boolean;
}

/**
 * Choose one scenario.
 *
 * With a name, the ARRAY is searched — never the module's optional `scenarioByName`. An unknown name throws
 * with the names that exist: a typo must not run something else under the name that was typed.
 */
export function resolveScenario(
  scenarios: readonly FlowScenario[],
  wanted: string | undefined,
  opts: ResolveScenarioOptions,
): FlowScenario | undefined {
  const names = () => scenarios.map((s) => s.name).join(" | ");
  if (wanted) {
    if (!scenarios.length) {
      throw new ScenarioRefusedError(`no scenario named "${wanted}" in this engagement — it defines none.`);
    }
    const found = scenarios.find((s) => s.name === wanted);
    if (!found) throw new ScenarioRefusedError(`no scenario named "${wanted}" in this engagement. Available: ${names()}`);
    return found;
  }
  const candidates = opts.prefer ? scenarios.filter(opts.prefer) : scenarios;
  if (opts.whenUnnamed === "required" && candidates.length > 1) {
    throw new ScenarioRefusedError(
      `a scenario name is required here: this engagement defines ${candidates.length} that fit, and a run ` +
        `that picks one by position runs a flow nobody chose. Available: ${candidates.map((s) => s.name).join(" | ")}`,
    );
  }
  return candidates[0];
}
