// ══════════════════════════════════════════════════════════
// ── .env loading — zero-dep, and it never logs a value ────
// ══════════════════════════════════════════════════════════
//
// The other half of `rlm-infra/secrets` (redaction is in ../log/redact.ts). Values live only
// in `.env`; only variable NAMES appear in an org config, so a config stays committable.
//
// Deliberate choices:
//   - **The real environment wins.** A value already in `process.env` is never overwritten —
//     CI injects secrets that way, and a stale `.env` on the box must not shadow them.
//   - **Silent when absent.** No `.env` is the normal case for the `sf`-CLI auth path; a
//     missing file is not an error.
//   - **Never logs or returns a value.** `loadEnvFile` reports which KEYS it set, nothing
//     more. A loader that echoes what it loaded is the first place a secret leaks.

import { existsSync, readFileSync } from "node:fs";

export interface LoadEnvResult {
  /** Absolute or relative path that was read; null when no file existed. */
  file: string | null;
  /** Names set into process.env by this call — values are never included. */
  applied: string[];
  /** Names present in the file but already set in the environment, so left alone. */
  skipped: string[];
}

/** Strip one layer of matching quotes; unescape \n only inside double quotes (dotenv rule). */
function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v[0] === '"' && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"');
  }
  if (v.length >= 2 && v[0] === "'" && v.endsWith("'")) return v.slice(1, -1);
  // Unquoted: an inline `#` starts a comment, but only when whitespace precedes it —
  // otherwise a `#` inside a secret would be silently truncated.
  return v.replace(/\s+#.*$/, "").trim();
}

/** Parse `.env` text into pairs. Pure — exported for tests, and it returns no I/O. */
export function parseEnv(text: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.replace(/^export\s+/, "");
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue; // no key, or `=value` — not a definition
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    pairs.push([key, unquote(withoutExport.slice(eq + 1))]);
  }
  return pairs;
}

/**
 * Load a `.env` into `process.env` without overwriting anything already set.
 * Returns the KEY NAMES touched — never the values.
 */
export function loadEnvFile(file = ".env", env: NodeJS.ProcessEnv = process.env): LoadEnvResult {
  if (!existsSync(file)) return { file: null, applied: [], skipped: [] };
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const [key, value] of parseEnv(readFileSync(file, "utf-8"))) {
    if (env[key] !== undefined && env[key] !== "") {
      skipped.push(key);
      continue;
    }
    if (value === "") continue; // a declared-but-blank line is "not configured", not an empty value
    env[key] = value;
    applied.push(key);
  }
  return { file, applied, skipped };
}
