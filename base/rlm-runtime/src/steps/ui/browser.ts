// ── The one place a missing browser is worded ──────────────
//
// `FlowContext.browser` is optional because an API run has none. That optionality has to be handled in
// exactly one place, or every UI step grows its own version of the same check and one of them forgets.
//
// A forgotten check is not a small thing here: without it a UI step reads `undefined.goto` and dies with
// `Cannot read properties of undefined`, halfway into a chain, in a client org — a message that names
// neither the step nor the cause. The refusal below names both, and it fires before anything is created.
//
// This is the same discipline as *"a step with no UI implementation is refused by name before
// the browser opens"*: the failure mode this project keeps finding is not an error, it is an error that
// says the wrong thing.

import type { BrowserDriver } from "@rlm/contracts";
import { FIELD } from "../declared";
import type { FlowContext, StepParam } from "../step";

/**
 * The browser this step needs, or a refusal that names the step.
 *
 * Throws rather than returning a result, and that is the right shape here: a UI step without a browser is
 * not a fact about the org that belongs in a report — it is a composition error, and the run should stop.
 */
export function requireBrowser(f: FlowContext, stepId: string): BrowserDriver {
  if (!f.browser) {
    throw new Error(
      `step ${stepId} drives the UI but no browser was supplied — ` +
        `this run's method is "${f.method}". A UI step needs a BrowserDriver composed into the flow`,
    );
  }
  return f.browser;
}

// ── The other thing every UI step needs exactly one of: a path to a record ──
//
// Eight steps built `/lightning/r/{object}/{id}/view` by hand, and that string turned out to be a
// DECISION rather than a formality. Without an app in it, the URL names a record but not a page: the
// platform renders whichever page the app the SESSION last used assigns, and a fresh automation session
// has no such history, so it falls back to the running user's default app.
//
// Measured on one org, in three disguises before the cause was found — the same quote showing different
// tabs; a link to a newly created quote surfacing a DIFFERENT record that a console app had left open;
// and a step reporting an out-of-the-box control absent. One cause, three symptoms, none of which points
// at the URL.
//
// So the shape lives in ONE function. When the engagement names an app the run is pinned to it and every
// run lands on the same page; when it does not, the old form is kept, because an org whose apps all
// render the same page needs nothing and must not be forced to configure something.

/**
 * What `recordPath` / `objectPath` read from the scenario. A UI implementation that builds a page address
 * through either one reads this too, and says so by composing it into its own `params`.
 */
export const NAVIGATION_PARAMS: readonly StepParam[] = [FIELD.lightningApp];

/** `/lightning/app/{app}/…` when the engagement pinned one, else the app-agnostic form. */
function underApp(f: FlowContext, tail: string): string {
  const app = (f.scenario["lightningApp"] as string | undefined)?.trim();
  return app ? `/lightning/app/${app}${tail}` : `/lightning${tail}`;
}

/** The page of one record — `Quote`, `Account`, `Order`. */
export function recordPath(f: FlowContext, object: string, id: string): string {
  return underApp(f, `/r/${object}/${id}/view`);
}

/** An object-level page, e.g. the `new` form. */
export function objectPath(f: FlowContext, object: string, action: string): string {
  return underApp(f, `/o/${object}/${action}`);
}
