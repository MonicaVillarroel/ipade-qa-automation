// The scripts' door to the one rule about which org may be used: base/rlm-infra/src/rules/org-use.mjs.
// Nothing is decided here. `orgRefusal` is the rule's `orgUseRefusal` under the name the scripts have used.
export { OrgUseRefusedError, assertOrgMayBeUsed, classOf, orgUseRefusal, orgUseRefusal as orgRefusal, sameId, trialRefusal, trialStillRuns } from "../../base/rlm-infra/src/rules/org-use.mjs";
