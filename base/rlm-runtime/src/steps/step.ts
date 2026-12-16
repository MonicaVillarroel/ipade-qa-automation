// ══════════════════════════════════════════════════════════
// ── A flow step — the unit you can add, skip or reorder ────
// ══════════════════════════════════════════════════════════
//
// The reference flow is 13 numbered steps, and skippability is a property of the PROCESS, not a
// convenience: the build author's own words are that every custom step is non-blocking, and the
// pure-standard path is 1→2→3→(skip 4)→5→(skip 6,8)→7→(skip 9,10)→11→12→13. A runner that hard-codes
// the sequence cannot express that, and every new step adds another branch to whoever holds the
// sequence.
//
// So a step is a value: it declares its number, whether it is standard or custom, what it needs,
// what it produces, how to run it and how to CHECK it. Removing a step removes its assertions with
// it — which is the property that makes skipping honest rather than silently reducing coverage.
//
// ── The numbers are the shared vocabulary ──
//
// `id` is the reference document's own step number. It is a string because the document's steps are
// spoken about by number ("step 4 is the address check"), and a shared vocabulary with the people
// who built the system is worth more than a tidy enum.
//
// ── Zone A declares standard steps; Zone B declares custom ones AND the order ──
//
// A "standard platform" step runs on any Revenue Cloud org and lives here. A "custom build" step
// belongs to one engagement and lives in `custom/{client}/`. Both implement this interface, and
// the engagement's composition root is where the list is assembled — the base never learns which
// custom steps exist.
//
// ── Dependencies are declared, so a broken selection is refused BEFORE anything is created ──
//
// Running "step 3 only" cannot work: recipients need a quote. That must fail as a plan, not as a
// half-created chain in a client org — which is what `requires`/`provides` are for.

import type { BrowserDriver, NamingPolicy, StepParam } from "@rlm/contracts";
import type { TransactionContext } from "../context";
import type { ChainCheck } from "../quote-chain";
import type { WriteSession } from "../write";

/** What a step may read and write. `produced` is the only channel between steps. */
export interface FlowContext {
  session: WriteSession;
  /** Org facts, all resolved by reading (see context.ts). */
  ctx: TransactionContext;
  naming: NamingPolicy;
  /** Unique per run — the collision guard in every name. */
  runShort: string;
  now: Date;
  /** Which executor is driving this run. Part of every record name, and the report's `method`. */
  method: "API" | "UI";
  /**
   * The browser, when one is driving — the `BrowserDriver` PORT, never a Playwright type.
   *
   * Optional because an API run has none, and that optionality is load-bearing rather than lazy typing:
   * a UI step must REFUSE by name when it is absent instead of throwing a null-property error halfway
   * through a chain. `requireBrowser` below is the one place that refusal is worded.
   *
   * Runtime learns the PORT and nothing else. `rlm-ui-test` implements it, `rlm-app` composes it, and
   * this module never imports either — which is what keeps the two tier-3 modules independent.
   */
  browser?: BrowserDriver;
  /**
   * The scenario's short CODE, e.g. "CQ" — deliberately not called `scenario`, because that key is
   * already this object's scenario INPUTS. One word for two things is how a step comes to read the
   * wrong one.
   *
   * The code, not the readable name: this value's only consumer is `testDataName`, and record names
   * have a length budget set by the downstream systems they flow into. Renamed from `scenarioName`
   * on 2026-08-18 for exactly that reason — a field holding a code while called `…Name` invites the
   * next caller to pass the long form back in, and the name is what the report carries anyway.
   */
  scenarioCode?: string;
  /**
   * The engagement's inputs for this run: quote fields, location rows, product choices. Opaque to
   * the base — a step that needs one names its own key and documents it.
   */
  scenario: Record<string, unknown>;
  /**
   * What earlier steps made: `accountId`, `quoteId`, `recipientIds`, … Keys are declared through
   * `provides`/`requires` so the runner can refuse an impossible selection up front.
   */
  produced: Record<string, unknown>;
  /** Progress lines, so a step reports as it goes rather than at the end. */
  log?: (line: string) => void;
  /**
   * Attach this step's screenshot to its record in the report.
   *
   * A CALLBACK rather than a return value, for the reason `log` is one: only the runner knows which step
   * is executing, so only the runner can file the evidence against the right row. A step returning a path
   * would need the runner to guess whose it was — and a step takes more than one shot (before a save, and
   * on the failure path).
   *
   * Absent on an API run, and absent is not an error: a step whose evidence has nowhere to go simply does
   * not produce it. The frozen report has one screenshot slot per step, so the LAST attachment wins —
   * which is the right one, because a step that failed attaches its failure shot last.
   */
  attachScreenshot?: (path: string) => void;
  /**
   * Record ONE action with its own screenshot — spec §6 amendment, 2026-07-31.
   *
   * The owner's rule: every act where a person clicks a button or fills a field belongs in the report as its
   * own frame. So a step calls this after each act, and the card shows the sequence in order.
   *
   * It does NOT create a step. The counts must keep counting steps — six frames inside step 1 that read as
   * six steps would make a UI report and an API report of the same flow incomparable, which is the one
   * property `method: "UI" | "API"` exists to protect.
   */
  recordAction?: (label: string, screenshot: string) => void;
}

// `StepParam` lives in `rlm-contracts` since read-only checks describe their parameters with the same type
// (one description of a parameter, for a step and for a check). Re-exported so every importer of this file
// keeps working.
export type { StepParam } from "@rlm/contracts";

/**
 * Stands in `StepEffect.object` for a record whose object is not known before the org is read.
 *
 * A prerequisite the org's own create form demands is the measured case: which object it is comes from
 * `describe`, so writing a name here would be an org fact stated as a constant (CLAUDE.md hard rule 2).
 */
export const RESOLVED_FROM_THE_ORG = "resolved-from-the-org";

/**
 * One thing an implementation does to the org.
 *
 * INFORMATION for a person and a chat, never a permission. What may be written is decided by the write
 * gate and recorded by the ledger; nothing reads this list to allow a write, and a test holds that line.
 */
export interface StepEffect {
  op: "create" | "update" | "delete";
  /** A standard object name, or `RESOLVED_FROM_THE_ORG`. */
  object: string;
  /** Required with `RESOLVED_FROM_THE_ORG`: one line saying what decides the object. */
  decidedBy?: string;
  /** `always`, or a one-line condition. */
  when: string;
}

export interface FlowStep {
  /** The reference document's step number, e.g. "1", "3", "7". */
  id: string;
  name: string;
  /**
   * The step's stable, readable name — `quote.create`. One per LOGICAL step: the API and the UI
   * implementation of one step carry the same `key`, the same `id` and the same `what`.
   *
   * Beside `id`, not instead of it: `id` is the reference document's number, which existing scenarios and
   * reports use; `key` is what a person and a chat read in the catalogue.
   *
   * ── Why the four contract fields are optional in the type ──
   *
   * Every implementation the base ships declares them, and a test fails when one does not
   * (`contract.test.ts`). They are optional here so that a step written in an engagement before the
   * catalogue existed still compiles: the catalogue then shows it as INCOMPLETE by name instead of the
   * build refusing a repository that was green yesterday. Observe first, refuse later.
   */
  key?: string;
  /** One sentence a tester understands — including where the step's input comes from. */
  what?: string;
  /**
   * Every scenario field THIS implementation reads. Per door, because the doors really differ: the UI door
   * reads captions the API door never sees.
   *
   * Declared by hand. A run records any read this list misses (`observeScenarioReads`) and the report
   * shows it as INFO — nothing is refused.
   */
  params?: readonly StepParam[];
  /** What THIS implementation does to the org. An empty list for a step that only reads. */
  effects?: readonly StepEffect[];
  /**
   * `standard` — stock Revenue Cloud, runs on any RLM org (Zone A).
   * `custom` — this engagement's build; assert by exact API name (Zone B).
   */
  tag: "standard" | "custom";
  /**
   * Which DOOR this step drives. Absent means API — every step written before this field existed drives one.
   *
   * ── Why it had to exist ──
   *
   * The standing rule is that a UI path goes through the browser and nothing else, and an API path uses the
   * API with no browser at all — and custom steps are spliced into the flow by the SCENARIO, which does not
   * know the executor.
   * So a UI run of a scenario carrying custom steps would have run those steps through the API and reported
   * `method: "UI"` over the result — three of thirteen steps driven by the wrong door, invisibly. That is the
   * false-PASS family this project keeps finding, in its most expensive form: a report whose executor label is
   * a false statement.
   *
   * A UI run therefore REFUSES a custom step that does not declare `executor: "UI"`, by name, before the
   * browser opens — the same refusal a missing standard UI step already gets.
   */
  executor?: "API" | "UI";
  /** Context keys that must already exist. A selection missing them is refused. */
  requires?: readonly string[];
  /** Context keys this step adds. */
  provides?: readonly string[];
  /**
   * The SObjects this step puts in the ledger — what it creates, and what the platform creates for it that it
   * records. Read by preflight (rlm-run) BEFORE anything exists: the acting user must be able to create each
   * one and the cleanup user to delete each one (and every `adopts` object). `[]` states "creates nothing";
   * ABSENT means undeclared, and preflight says out loud that this step's writes went unchecked.
   */
  creates?: readonly string[];
  /**
   * This step may ALSO create a record its create form requires — a required lookup with no value to give it
   * (`satisfyPrerequisites`). Which object that is comes from the org's layout, read when the step runs, so it
   * cannot be listed in `creates`; preflight names the step instead of claiming its list is complete.
   */
  createsFormPrerequisites?: boolean;
  /**
   * Has this step anything to do, given the scenario? A run with no locations fixture skips step 3
   * without it being an error — and the skip is REPORTED, never silent.
   */
  applicable?: (f: FlowContext) => boolean;
  run(f: FlowContext): Promise<void>;
  /** This step's own assertions. Skipping the step skips exactly these. */
  verify(f: FlowContext): Promise<ChainCheck[]>;
  /**
   * Records the PLATFORM creates as a side effect of this step, which the ledger cannot see.
   *
   * The ledger records what WE create. A step that triggers a flow, a trigger or an Integration
   * Procedure causes records nobody told us about — and measured on this org, one of them survives
   * everything: `DocumentGenerationProcess` relates to its Quote through `ReferenceObject`, which is
   * a **string, not a lookup**, so no cascade is even possible. After cleanup removed a run's six
   * records, the process record remained, pointing at a deleted quote.
   *
   * A step that causes such records declares them here, and cleanup ADOPTS them: queries by the
   * stated key, appends each id to the ledger, and only then deletes. That keeps the rule intact —
   * "delete only what the ledger recorded" — because they are recorded at the one moment we can
   * prove they belong to our record. It is not deletion by inference; it is inference at ADOPTION
   * time, followed by deletion by recorded Id.
   *
   * Only for children that do NOT cascade. `describe` reports `cascadeDelete` per relationship, and
   * anything that cascades dies with its parent — adopting it would just produce an already-gone.
   */
  adopts?: readonly { sobject: string; foreignKey: string; parentKey: string }[];

  /**
   * Undo a STATE CHANGE this step made, so cleanup can delete afterwards. Runs before `cleanupRun`,
   * in reverse step order, for every step whose `run` was called.
   *
   * Distinct from `adopts`, which is about records cleanup cannot FIND. This is about records cleanup
   * cannot TOUCH: a measured need, not a precaution. Submitting an Order for fulfillment requires
   * activating it first, and an activated Order makes its whole chain undeletable —
   * `OrderItem`, `Order`, the `FulfillmentPlan`, and even the **Account** all refuse with
   * *"unable to modify activated or superseded order"* / *"associated with the following active
   * orders"*. Without a teardown a single fulfillment run leaves nine records permanently in a
   * client-facing org.
   *
   * A failure here must not abort the rest: it is reported and the remaining teardowns still run,
   * because a stuck teardown is exactly when the others matter most.
   *
   * ── It may be called for a `run` that did NOT finish ──
   *
   * When a run ends inside this step's `run` — it threw, or the org ended the session there — the step
   * may already have changed the org, so its teardown is owed like any other (`cleanupDebt` in `rlm-run`).
   * A teardown therefore must tolerate state that was never reached: read what `produced` actually holds,
   * and undo only what is there. Undoing a change that was never made must be harmless.
   */
  teardown?: (f: FlowContext) => Promise<void>;
}

/** Read a produced value that `requires` guarantees is there. */
export function required<T>(f: FlowContext, key: string): T {
  const v = f.produced[key];
  if (v === undefined || v === null) {
    throw new Error(
      `flow context is missing "${key}" — a step ran without its prerequisite, which the plan ` +
        "should have refused. This is a bug in the step's `requires`, not in the org.",
    );
  }
  return v as T;
}
