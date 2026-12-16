// Types of failures.mjs.
export type FailureCategory = "cli-missing" | "not-signed-in" | "expired" | "network" | "address" | "timed-out" | "other";
export const FAILURES: Record<FailureCategory, string>;
export function failureOf(r: unknown): FailureCategory;
export function failureCategory(e: unknown): FailureCategory;
export function failureSentence(e: unknown): string;
export const UNSAID: string;
export function requestFailureSentence(e: unknown): string;
