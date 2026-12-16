// config.flow-active — is this flow active?
//
// Measured (one org): `FlowDefinitionView.IsActive` is the state; `IsOutOfDate` is true when the active
// version is not the latest (a newer draft exists). `ApiName` carries no namespace.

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

interface FlowRow extends Origin {
  IsActive: boolean | null;
  IsOutOfDate: boolean | null;
}

export const flowActive: OrgCheck = {
  key: "config.flow-active",
  what:
    "Is the flow active (or inactive, when that is expected)? A newer draft beside the active version is reported " +
    "as a note and does not change the verdict.",
  reads: [{ api: "data", object: "FlowDefinitionView" }],
  params: [
    { name: "flow", type: "text", required: true, meaning: "The flow's API name, without a namespace.", shape: { is: "text" } },
    { name: "expect-active", type: "true or false", required: true, meaning: "true: the flow must be active.", shape: { is: "boolean" } },
    ...NAMESPACE_PARAMS,
  ],
  inputProblems: namespaceProblems,
  async run(reader, input) {
    const flow = textOf(input, "flow");
    const rows = await reader.query<FlowRow>(
      `SELECT ApiName, NamespacePrefix, IsActive, IsOutOfDate, ManageableState FROM FlowDefinitionView ` +
        `WHERE ApiName = ${lit(flow)}${namespaceClause(input)}`,
    );
    const row = onlyRow(rows, `the flow ${flow}`);
    if (isResult(row)) return row;
    if (typeof row.IsActive !== "boolean") {
      return { verdict: "BLOCKED", reason: `the org did not say whether the flow ${flow} is active`, notes: [] };
    }
    const notes: string[] = [];
    if (row.IsOutOfDate === true) notes.push("a newer draft exists — the active version is not the latest");
    const origin = originNote(row);
    if (origin) notes.push(origin);
    return activeVerdict(input["expect-active"] === true, row.IsActive, notes);
  },
};
