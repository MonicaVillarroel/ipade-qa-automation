// ══════════════════════════════════════════════════════════
// ── The step contract — what a step says about itself ──────
// ══════════════════════════════════════════════════════════
//
// A step already declared how it runs and what it needs from earlier steps. What it did NOT declare is
// what a person choosing it has to know: a name they can say, one sentence of what it does, which
// scenario fields it reads and what it does to the org. Without that a chat cannot see which steps
// exist, so it writes its own script — which is the behaviour this file exists to remove.
//
// Three things live here, and they are one file because they are one contract seen three ways:
//
//   contractGaps     what a single implementation has not declared
//   catalogOf        the logical steps, joined across doors, with the rules a pair must obey
//   observeScenarioReads   what an implementation ACTUALLY read, so a declaration can be checked by a run
//
// ── Declared, then observed — never enforced here ──
//
// `params` are written by hand, and no reading of source proves a hand-written list complete: the reads
// come in three syntactic forms, some sit in helpers several steps share, and eight steps live in one
// file. So a run records every read a declaration missed and the report shows it as INFO. It never
// refuses and never throws: an incomplete declaration must not be able to stop a run in the middle,
// after records were created.

import { RESOLVED_FROM_THE_ORG, type FlowContext, type FlowStep, type StepEffect, type StepParam } from "./step";

export type Door = "API" | "UI";

const EFFECT_OPS: ReadonlySet<string> = new Set(["create", "update", "delete"]);

/**
 * What this implementation has not declared, in words. Empty means the contract is complete.
 *
 * Returns reasons rather than a boolean because the consumer is a person: "step 5 (UI) lacks `effects`"
 * is something to fix, `false` is something to debug.
 */
export function contractGaps(step: FlowStep): string[] {
  const gaps: string[] = [];
  if (!step.key?.trim()) gaps.push("no `key`");
  else if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(step.key)) {
    gaps.push(`\`key\` "${step.key}" is not of the form \`thing.verb\` (lower case, dot-separated)`);
  }
  if (!step.what?.trim()) gaps.push("no `what`");
  if (!step.params) gaps.push("no `params` (declare an empty list for a step that reads nothing)");
  else {
    const seen = new Set<string>();
    for (const p of step.params) {
      if (!p.name?.trim()) gaps.push("a param with no `name`");
      else if (seen.has(p.name)) gaps.push(`param "${p.name}" is declared twice`);
      seen.add(p.name);
      if (!p.type?.trim()) gaps.push(`param "${p.name}" has no \`type\``);
      if (typeof p.required !== "boolean") gaps.push(`param "${p.name}" does not say whether it is required`);
      if (!p.meaning?.trim()) gaps.push(`param "${p.name}" has no \`meaning\``);
    }
  }
  if (!step.effects) gaps.push("no `effects` (declare an empty list for a step that only reads)");
  else {
    for (const e of step.effects) {
      if (!EFFECT_OPS.has(e.op)) gaps.push(`an effect with op "${String(e.op)}"`);
      if (!e.object?.trim()) gaps.push(`a ${e.op} effect with no \`object\``);
      if (e.object === RESOLVED_FROM_THE_ORG && !e.decidedBy?.trim()) {
        gaps.push(`a ${e.op} effect on a ${RESOLVED_FROM_THE_ORG} object that does not say what decides it`);
      }
      if (!e.when?.trim()) gaps.push(`a ${e.op} effect on ${e.object} with no \`when\``);
    }
  }
  return gaps;
}

/**
 * Join declared param lists into one, first declaration of a name winning.
 *
 * For a step that is MADE of other implementations or reaches a shared helper: it reads what its parts
 * read, and saying so by composition is the only way that stays true when a part changes.
 */
export function composeParams(...lists: ReadonlyArray<readonly StepParam[] | undefined>): StepParam[] {
  const byName = new Map<string, StepParam>();
  for (const list of lists) for (const p of list ?? []) if (!byName.has(p.name)) byName.set(p.name, p);
  return [...byName.values()];
}

// ── The catalogue ──────────────────────────────────────────

/** Where an implementation lives. `base` runs on any org; an engagement name is that engagement's own. */
export interface StepSource {
  step: FlowStep;
  origin: string;
  /**
   * Which door this implementation drives — stated by whoever lists it, never derived from the step.
   *
   * `FlowStep.executor` cannot answer it: that field exists for CUSTOM steps, and the base's own UI
   * implementations (all but one) do not carry it — they are UI steps because they sit in the UI list.
   */
  door: Door;
}

export interface DoorContract {
  origin: string;
  tag: FlowStep["tag"];
  requires: readonly string[];
  provides: readonly string[];
  params: readonly StepParam[];
  effects: readonly StepEffect[];
  /** Whether the step may bow out at run time when the scenario gives it nothing to do. */
  conditional: boolean;
  /** Empty when the implementation declares the whole contract. */
  gaps: readonly string[];
}

export interface LogicalStep {
  key: string;
  id: string;
  name: string;
  what: string;
  doors: Partial<Record<Door, DoorContract>>;
  /** Params every door of this step declares, by name. With one door: all of its params. */
  commonParams: readonly string[];
}

export interface StepCatalog {
  steps: LogicalStep[];
  /** Rules a set of implementations broke. A non-empty list is a defect in the steps, never in the org. */
  problems: string[];
}

const label = (s: FlowStep, door: Door): string => `step ${s.id} "${s.name}" (${door})`;

/**
 * The logical steps behind a set of implementations.
 *
 * Generated on every call from the step values themselves — nothing here is a stored list, so a step
 * added to a door's list appears with no other edit.
 *
 * The rules, each one a way two declarations can silently disagree:
 *   • one logical step = one `key`: two implementations with the same key must be the two DOORS of one
 *     step, so they agree on `id` and `what`;
 *   • a door is implemented once per key;
 *   • one `id` cannot carry two keys.
 * `params` and `effects` MAY differ between doors — that difference is the reason they are per door.
 */
export function catalogOf(sources: readonly StepSource[]): StepCatalog {
  const problems: string[] = [];
  const steps: LogicalStep[] = [];
  const byKey = new Map<string, LogicalStep>();
  const keyOfId = new Map<string, string>();

  for (const { step, origin, door } of sources) {
    const gaps = contractGaps(step);
    // An implementation with no key still belongs in the catalogue — hidden is the one thing a
    // catalogue may not do. It is listed under a stand-in that cannot collide with a real key.
    const key = step.key?.trim() || `(no key) step ${step.id}`;
    const contract: DoorContract = {
      origin,
      tag: step.tag,
      requires: step.requires ?? [],
      provides: step.provides ?? [],
      params: step.params ?? [],
      effects: step.effects ?? [],
      conditional: !!step.applicable,
      gaps,
    };
    for (const g of gaps) problems.push(`${label(step, door)} from ${origin}: ${g}`);

    const earlierKey = keyOfId.get(step.id);
    if (earlierKey !== undefined && earlierKey !== key) {
      problems.push(`${label(step, door)} from ${origin}: id ${step.id} already belongs to "${earlierKey}", not "${key}"`);
    }
    keyOfId.set(step.id, earlierKey ?? key);

    const existing = byKey.get(key);
    if (!existing) {
      const logical: LogicalStep = {
        key,
        id: step.id,
        name: step.name,
        what: step.what ?? "",
        doors: { [door]: contract },
        commonParams: [],
      };
      byKey.set(key, logical);
      steps.push(logical);
      continue;
    }
    if (existing.doors[door]) {
      problems.push(`${label(step, door)} from ${origin}: key "${key}" already has a ${door} implementation — two different steps cannot share a key`);
      continue;
    }
    if (existing.id !== step.id) {
      problems.push(`${label(step, door)} from ${origin}: key "${key}" is id ${existing.id} on the other door and ${step.id} here`);
    }
    if (existing.what !== (step.what ?? "")) {
      problems.push(`${label(step, door)} from ${origin}: \`what\` differs between the doors of "${key}" — one step, one sentence`);
    }
    existing.doors[door] = contract;
  }

  for (const s of steps) {
    const lists = Object.values(s.doors).map((d) => new Set(d.params.map((p) => p.name)));
    const first = lists[0] ?? new Set<string>();
    s.commonParams = [...first].filter((name) => lists.every((l) => l.has(name)));
  }
  return { steps, problems };
}

// ── Observation ────────────────────────────────────────────

/** A scenario field an implementation read without declaring it. */
export interface UndeclaredRead {
  /** The step's `key`, or a stand-in naming its id when it declares none. */
  key: string;
  id: string;
  door: Door;
  /** The scenario field. */
  name: string;
  /** Which of the step's methods made the read first. */
  during: StepMethod;
}

export type StepMethod = "applicable" | "run" | "verify" | "teardown";

// Property reads the LANGUAGE makes on any object, which say nothing about a scenario field: `await`
// probes `then`, `JSON.stringify` probes `toJSON`, and string coercion reaches `Object.prototype`.
//
// Only while the scenario does NOT hold a field of that name. A scenario that really carries `constructor`
// or `toJSON` as its own field is read like any other, and the read is recorded — the filter removes the
// language's probes of an absent name, never a field.
const LANGUAGE_PROBES: ReadonlySet<string> = new Set(["then", "toJSON"]);
const isLanguageProbe = (scenario: object, name: string): boolean =>
  !Object.hasOwn(scenario, name) && (LANGUAGE_PROBES.has(name) || name in Object.prototype);

/**
 * The context to hand ONE call of a step's method: the run's own context, with `scenario` watched.
 *
 * Everything except `scenario` is the live context — reads and writes go straight through, because the
 * runner assigns onto it during a run (`attachScreenshot`, `recordAction`) and a step must see that.
 *
 * `scenario` returns exactly what the run holds: same value, same object identity, declared or not. A
 * read of a name the called implementation did not declare is appended to `sink`, once per step, door
 * and name. Nothing throws and nothing is refused.
 *
 * Built per call, from the implementation being called — there is no shared "current step". That is what
 * attributes a read made inside a shared helper, or inside another implementation this one calls with
 * its own context, to the step whose call led to it.
 *
 * It watches the object, not the syntax, so every form of read lands here alike: `f.scenario["x"]`, a
 * typed accessor's `.x`, an alias, a destructuring.
 */
export function observeScenarioReads(
  step: FlowStep,
  f: FlowContext,
  sink: UndeclaredRead[],
  during: StepMethod,
): FlowContext {
  const declared = new Set((step.params ?? []).map((p) => p.name));
  const key = step.key?.trim() || `(no key) step ${step.id}`;
  // The door of the RUN: a run drives one door, and a step of the other is refused before it starts.
  const door: Door = f.method;

  const record = (scenario: object, name: string): void => {
    if (declared.has(name) || isLanguageProbe(scenario, name)) return;
    if (sink.some((r) => r.id === step.id && r.door === door && r.key === key && r.name === name)) return;
    sink.push({ key, id: step.id, door, name, during });
  };

  const watch = (scenario: Record<string, unknown>): Record<string, unknown> =>
    new Proxy(scenario, {
      get(target, prop) {
        if (typeof prop === "string") record(target, prop);
        return Reflect.get(target, prop);
      },
    });

  // One view per scenario object, so `f.scenario === f.scenario` holds inside a call as it does without
  // the view — and rebuilt if the live context is ever handed a different scenario object.
  let watchedOf: Record<string, unknown> | undefined;
  let watched: Record<string, unknown> | undefined;

  return new Proxy(f, {
    get(target, prop) {
      if (prop !== "scenario") return Reflect.get(target, prop);
      if (!watched || watchedOf !== target.scenario) {
        watchedOf = target.scenario;
        watched = watch(target.scenario);
      }
      return watched;
    },
  });
}

/** The INFO line a report shows for one undeclared read. One wording, so the log and the report agree. */
export function describeUndeclaredRead(r: UndeclaredRead): string {
  return `${r.key} (${r.door}) read scenario field "${r.name}" in ${r.during}, which it does not declare`;
}
