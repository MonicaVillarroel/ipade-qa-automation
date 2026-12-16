// The checks the base ships. It holds no description of its own: a check describes itself.
import type { OrgCheck } from "@rlm/contracts";
import { fieldType } from "./kinds/field-type";
import { flowActive } from "./kinds/flow-active";
import { validationRuleActive } from "./kinds/validation-rule-active";

const BASE_CHECKS: readonly OrgCheck[] = [fieldType, flowActive, validationRuleActive];

export function baseChecks(): readonly OrgCheck[] {
  return BASE_CHECKS;
}

/** A key that names no check. Carries the keys that exist, so the refusal is also the answer. */
export class UnknownCheckKeyError extends Error {
  constructor(
    readonly key: string,
    readonly available: readonly string[],
  ) {
    super(`no check "${key}". Checks: ${available.join(", ")}.`);
    this.name = "UnknownCheckKeyError";
  }
}

export function checkByKey(key: string, checks: readonly OrgCheck[] = BASE_CHECKS): OrgCheck {
  const found = checks.find((c) => c.key === key);
  if (!found) throw new UnknownCheckKeyError(key, checks.map((c) => c.key));
  return found;
}
