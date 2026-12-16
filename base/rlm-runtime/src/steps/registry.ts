// ══════════════════════════════════════════════════════════
// ── The registry — every implementation the base ships ─────
// ══════════════════════════════════════════════════════════
//
// ONE place answers "which steps exist for this door". The catalogue reads it to show them and an entry
// point reads it to run them, so the two cannot disagree about what the base contains.
//
// It holds no list of its own: it hands back the two lists the step files already export, each paired
// with the door it serves. A step added to either list is in the registry, and so in the catalogue, with
// no other edit.
//
// Separate from `contract.ts` on purpose: the step files import the contract (to compose their params),
// and a registry in the same file would import the step files back.

import { catalogOf, type Door, type StepCatalog, type StepSource } from "./contract";
import { STANDARD_STEPS } from "./standard";
import type { FlowStep } from "./step";
import { UI_STEPS } from "./ui";

/** Where a base implementation says it lives, in the catalogue. */
export const BASE_ORIGIN = "base";

/** Every implementation of the base for one door, in flow order. */
export function baseSteps(door: Door): readonly FlowStep[] {
  return door === "UI" ? UI_STEPS : STANDARD_STEPS;
}

/** Both doors of the base, as catalogue sources. */
export function baseStepSources(): StepSource[] {
  return (["API", "UI"] as const).flatMap((door) =>
    baseSteps(door).map((step) => ({ step, door, origin: BASE_ORIGIN })),
  );
}

/** The base's own catalogue — with `extra` (an engagement's steps) joined after it. */
export function stepCatalog(extra: readonly StepSource[] = []): StepCatalog {
  return catalogOf([...baseStepSources(), ...extra]);
}
