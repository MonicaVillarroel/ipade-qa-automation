// Types of org-use.mjs (the rule itself is plain JavaScript so that every door can call the same function).

export interface OrgUseFacts {
  orgId?: string;
  name?: string;
  isSandbox: boolean;
  organizationType?: string;
  trialExpirationDate?: string | null;
}
export interface OrgUseConfig {
  org?: string;
  orgId?: string;
  nonSandboxTrial?: { allowed?: unknown; reason?: unknown; organizationType?: unknown };
}
export type OrgUseClass = "sandbox" | "trial" | "other";
export function trialStillRuns(expiry: string | null | undefined, now?: Date): boolean;
export function classOf(facts: Pick<OrgUseFacts, "isSandbox" | "trialExpirationDate"> | null | undefined, now?: Date): OrgUseClass;
export function sameId(a: unknown, b: unknown): boolean;
export function trialRefusal(facts: OrgUseFacts, config: OrgUseConfig | undefined, now?: Date): string | null;
export function orgUseRefusal(facts: OrgUseFacts | null | undefined, config: OrgUseConfig | undefined, now?: Date): string | null;
export class OrgUseRefusedError extends Error {
  constructor(refusal: string);
}
export function assertOrgMayBeUsed(facts: OrgUseFacts | null | undefined, config: OrgUseConfig | undefined, now?: Date): void;
