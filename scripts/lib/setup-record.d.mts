// Types of setup-record.mjs.
export interface SetupRecordRead {
  status: "absent" | "ok" | "unreadable";
  doc: { orgs?: Record<string, Record<string, unknown>> } & Record<string, unknown>;
  problem?: string;
}
export function writeFileAtomic(file: string, text: string, fs?: unknown, opts?: { json?: boolean }): void;
export const ROADS: string[];
export function orgRecordProblem(name: string, record: unknown): string | null;
export function recordProblem(doc: unknown): string | null;
export function writeJsonAtomic(file: string, doc: unknown, fs?: unknown): void;
export function setupRecordFile(root: string, client: string): string;
export function readSetupRecord(file: string, fs?: unknown): SetupRecordRead;
export class SetupRecordUnreadableError extends Error {
  constructor(file: string, problem: string);
}
export function updateSetupRecord(file: string, org: string, patch: Record<string, unknown>, fs?: unknown): SetupRecordRead["doc"];
export function setAsideSetupRecord(file: string, fs?: unknown, now?: Date): string;
