// SOQL string-literal escape — the only sanctioned way to inline a value. A leaf module, importing nothing,
// so the connection layer (persona rights) can use it without a cycle through `soql/index.ts`.
export function soqlEscape(value: unknown): string {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}
