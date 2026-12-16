// config.validation-rule-active — is this validation rule active?
//
// Tooling API. Measured (one org): `ValidationName` carries no namespace; the object's name does when the
// object comes from a package. Every rule in that org belonged to a package — a rule a team wrote itself has
// the same fields by the object's describe, but was not seen.

import type { OrgCheck } from "@rlm/contracts";
import {
  activeVerdict,
  isResult,
  lit,
  NAMESPACE_PARAMS,
  namespaceClause,
  namespaceProblems,
  onlyRow,
  originNote,
  textOf,
  type Origin,
} from "./shared";

interface RuleRow extends Origin {
  Active: boolean | null;
}

export const validationRuleActive: OrgCheck = {
  key: "config.validation-rule-active",
  what: "Is the validation rule on the object active (or inactive, when that is expected)?",
  reads: [{ api: "tooling", object: "ValidationRule" }],
  params: [
    { name: "object", type: "text", required: true, meaning: "The object's API name.", shape: { is: "text" } },
    { name: "rule", type: "text", required: true, meaning: "The rule's name, without a namespace.", shape: { is: "text" } },
    { name: "expect-active", type: "true or false", required: true, meaning: "true: the rule must be active.", shape: { is: "boolean" } },
    ...NAMESPACE_PARAMS,
  ],
  inputProblems: namespaceProblems,
  async run(reader, input) {
    const object = textOf(input, "object");
    const rule = textOf(input, "rule");
    const rows = await reader.query<RuleRow>(
      `SELECT ValidationName, Active, NamespacePrefix, ManageableState FROM ValidationRule ` +
        `WHERE EntityDefinition.QualifiedApiName = ${lit(object)} AND ValidationName = ${lit(rule)}${namespaceClause(input)}`,
      { tooling: true },
    );
    const row = onlyRow(rows, `the validation rule ${object}.${rule}`, ", or the object does not");
    if (isResult(row)) return row;
    if (typeof row.Active !== "boolean") {
      return { verdict: "BLOCKED", reason: `the org did not say whether the rule ${object}.${rule} is active`, notes: [] };
    }
    const origin = originNote(row);
    return activeVerdict(input["expect-active"] === true, row.Active, origin ? [origin] : []);
  },
};
