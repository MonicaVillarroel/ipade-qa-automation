// Types of reference.mjs.
export function canonical(path: string, cwd?: string): string;
export function resolved(path: string, cwd?: string): string;
export function referencePath(path: string, cwd?: string): { canonical: string; refusal: string | null };
export function engagementNameRefusal(name: unknown): string | null;
export function referencePathRefusal(path: string, cwd?: string): string | null;
export function engagementDirRefusal(path: string, root: string, cwd?: string): string | null;
