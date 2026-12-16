// ── Nothing a navigator run writes may carry a credential — or the PATH one travels on ──
//
// `redactValue` (rlm-infra) replaces a credential's value and deliberately keeps the text around it
// readable: `…/frontdoor.jsp?sid=[REDACTED]`. That is right for a log line a developer reads. It is
// not enough here, for two reasons this directory has and a log does not:
//
//   · the files sit beside a report people share, and an authentication or redirect path is itself
//     something not to hand round — a Login-As path names who is impersonated even with no token in it;
//   · these files take INPUT. A command is written by somebody else, and a path that redaction does
//     not recognise as a credential would be stored exactly as it came.
//
// So this goes one step further than redaction: a word that travels an authentication or redirect path
// is removed WHOLE — the path, not only the value in it — whether it is written plainly or
// percent-encoded, once or several times over.
//
// The markers name the PLATFORM's own paths and parameters. They are facts about Salesforce, not about
// an org, which is why they may live in the base.

import { redactValue } from "@rlm/infra";

export const PATH_REMOVED = "[path removed]";

/** A value no text rule of redaction touches — so if it comes back changed, the field's NAME was the reason. */
const KEY_PROBE = "plain probe";

const MARKERS = [
  "frontdoor",
  "/secur/",
  "servlet.su",
  "sid=",
  "starturl",
  "returl",
  "oauth2",
  "/login",
  "sessionid",
  "token=",
];

/** A word decoded up to three times — `%253Fsid%253D` is the same path as `?sid=`. */
function readings(word: string): string[] {
  const out = [word];
  let current = word;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    out.push(next);
    current = next;
  }
  return out;
}

function onAuthPath(word: string): boolean {
  return readings(word).some((r) => {
    const lower = r.toLowerCase();
    return MARKERS.some((m) => lower.includes(m));
  });
}

function scrubText(text: string): string {
  // Words first, on the ORIGINAL text: redaction rewrites `sid=…` into `sid=[REDACTED]`, and a path
  // must be judged by what it was, not by what is left of it.
  const words = text.split(/(\s+)/).map((w) => (w.trim() && onAuthPath(w) ? PATH_REMOVED : w));
  return String(redactValue(words.join("")));
}

/** Scrub every string in a value, at any depth. Depth-capped and cycle-safe, like the redaction under it. */
export function scrub<T>(value: T, depth = 0, seen = new WeakSet<object>()): T {
  if (typeof value === "string") return scrubText(value) as unknown as T;
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return "[depth-capped]" as unknown as T;
  if (seen.has(value as object)) return "[circular]" as unknown as T;
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1, seen)) as unknown as T;
  const out: Record<string, unknown> = {};
  // KEYS too. A field's name is text like any other: a document whose credential sits in the name of an
  // extra field would otherwise pass as clean, be stored as it came, and be copied on by whoever copies it.
  // Two keys that scrub to the same text collapse into one — losing a field of a document that should
  // never have been written is the point, not a defect.
  //
  // ── The ORDER matters, and getting it wrong once is why this comment exists ──
  //
  // Redaction has a rule of its own that goes by a field's NAME: the value under `sessionId`, `password`
  // and the like is replaced whole, whatever it looks like. That rule must be asked with the key AS IT
  // CAME. Rename the key first and the rule never fires: `{ sessionId: "opaque" }` became
  // `{ "[path removed]": "opaque" }` — the name gone, the secret kept. So for each field: first let
  // redaction judge the value by the original name, THEN scrub the name.
  //
  // Whether a name is one of redaction's is asked OF redaction, with a harmless probe — its list of names
  // is not copied here, so the two cannot drift apart.
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const namedSecret = (redactValue({ [k]: KEY_PROBE }) as Record<string, unknown>)[k] !== KEY_PROBE;
    out[scrubText(k)] = namedSecret ? (redactValue({ [k]: v }) as Record<string, unknown>)[k] : scrub(v, depth + 1, seen);
  }
  return out as T;
}

/**
 * Would scrubbing change this value? Then it must not be stored as input or acted on: it carries a
 * credential, or travels an authentication or redirect path.
 */
export function mustNotBeStored(value: unknown): boolean {
  return JSON.stringify(scrub(value)) !== JSON.stringify(value);
}
