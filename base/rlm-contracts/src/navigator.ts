// ══════════════════════════════════════════════════════════
// ── Navigator — the files a paused run and its helper exchange ──
// ══════════════════════════════════════════════════════════
//
// The tool drives a run. Where a step's check is about to fail, a run started in navigator mode WAITS
// instead, and whoever is helping — a person or a chat — LOOKS at the page through the same browser
// port the steps use and answers: check again, or fail. They can look and cannot touch: nothing here
// can press, type or navigate. What was answered is written down; a run that then passed yields a
// RECIPE the tool repeats with nobody helping. These are the shapes of those files, and nothing else:
// types only, like everything in this module.
//
// Every string in every one of these files has been scrubbed before it was written — secrets replaced,
// authentication and redirect paths removed whole. The writers are in `rlm-run/navigator`, and that is
// where the rule is held.

/** `trip` — somebody answers each pause. `replay` — a recipe answers, and nobody is asked. */
export type NavMode = "trip" | "replay";

/** Who made a call that reached the browser. */
export type NavActor = "tool" | "navigator" | "recipe";

/** One call through the browser port — a line of `walk.jsonl`. */
export interface WalkEntry {
  seq: number;
  at: string;
  by: NavActor;
  /** The flow step that was executing, when one was. */
  step: string | null;
  method: string;
  /** The call's arguments. Absent for a method whose arguments are not recorded. */
  args?: unknown[];
  /**
   * `negative` is the port's own "it was not there" — `false`, `null`, `0`, `appeared: false`. It is
   * NOT a failure: a step polls with exactly these answers. Recorded because a reader of a walk wants
   * to see the waiting.
   */
  outcome: "ok" | "negative" | "threw";
  result?: unknown;
  ms: number;
}

/** Why a run is waiting — `pause.json`. */
export interface NavPause {
  seq: number;
  step: { id: string; key?: string; name: string };
  phase: "run" | "verify";
  /** Whether `retry` will be accepted — true for a failure of `verify` only. A `run` is never repeated. */
  retryable: boolean;
  error?: string;
  failedChecks?: Array<{ what: string; expected?: string; actual?: string }>;
  attempt: number;
  since: string;
  /** After this moment the run stops waiting and the step fails as it would have. */
  deadline: string;
}

/**
 * A condition on the page, read — never caused. `isButtonVisible`: that button is on the page.
 * `pageSays`: the page's visible text contains this.
 */
export interface WaitFor {
  look: "isButtonVisible" | "pageSays";
  text: string;
}

/**
 * `commands/NNNN.json` — written by the helper.
 *
 * Addressed: a command names the org, the run and the pause it answers. One that arrives late — after
 * the pause it was written for ended — or that was aimed at another run is refused as stale instead of
 * being carried out against whatever is waiting now.
 */
export interface NavCommand {
  org: string;
  runId: string;
  /** `NavPause.seq` of the pause this answers. */
  pause: number;
  /** `retry`, `fail`, or the name of a look. */
  command: string;
  args?: unknown[];
  /** With `retry`: check again once the page shows this. */
  waitFor?: WaitFor;
  /** With `fail`: why. */
  reason?: string;
}

/** `replies/NNNN.json` — written by the tool, one per command, same number. */
export interface NavReply {
  seq: number;
  command: string;
  /** False when the command was refused or its look threw. */
  ok: boolean;
  result?: unknown;
  /** Why it was not carried out. */
  refused?: string;
}

/** `state.json` — the one file to read to learn where a navigator run is. */
export interface NavState {
  status: "running" | "paused" | "done";
  mode: NavMode;
  /** The org the run is against, as its config names it. */
  org: string;
  runId: string;
  updatedAt: string;
  /** How many times the run has waited so far. */
  pauses: number;
  /** Present once `done`. */
  verdict?: string;
  /** Present once `done`: whether a candidate was written or a replay recorded, in one line. */
  summary?: string;
}

/** What answered one pause: check again — at once, or once the page shows something. */
export interface RecipeEntry {
  /** The step's `key`, or its `id` when it has none. */
  step: string;
  phase: "verify";
  waitFor?: WaitFor;
  answer: "retry";
}

/** A recipe's content: what it is for, where it came from, and its entries. */
export interface Recipe {
  version: 1;
  org: string;
  scenario: string;
  /** The run it was derived from. */
  derivedFrom: string;
  entries: RecipeEntry[];
}

/**
 * One unattended repeat — `state/navigator/{org}/{scenario}/replays/{runId}.json`, written once and
 * never changed. One file per replay, so two replays ending together cannot lose each other's record.
 */
export interface RecipeReplay {
  runId: string;
  at: string;
  /** PASSED, every pause answered by an entry, and no wait of the recipe ran out. */
  clean: boolean;
  /**
   * Every entry of the recipe was actually used in this run. A run that never paused is clean and
   * proves nothing about the recipe — it does not count toward acceptance.
   */
  exercised: boolean;
  /** Why it was not clean, or not exercised. */
  reason?: string;
  /** The hash of the entries this replay ran with — a replay of other entries proves nothing about these. */
  entriesHash: string;
}

/**
 * `recipes/{org}/{scenario}.json` — in git, written only by an explicit promotion and committed by a
 * person. Carries the proof it was promoted on.
 */
export interface AcceptedRecipe extends Recipe {
  accepted: { entriesHash: string; replays: string[] };
}
