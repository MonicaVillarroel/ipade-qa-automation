// ══════════════════════════════════════════════════════════
// ── Secret redaction — applied before any sink sees a record
// ══════════════════════════════════════════════════════════
//
// Hard rule #9: never write a secret or session id to a log or an artifact.
//
// Redaction happens ONCE, in the logger core, before the record fans out. Doing it
// per-sink would mean every new sink has to remember — and the one that forgets is the
// file sink, which is the one that persists.
//
// A Salesforce session id IS a credential: anyone holding it is authenticated as that
// user until it expires. A `frontdoor.jsp?sid=…` URL is a one-click login. Both routinely
// appear in API responses and error messages, which is exactly what gets logged when
// something fails — the moment logs matter most is the moment they are most dangerous.

export const REDACTED = "[REDACTED]";

interface Rule {
  name: string;
  re: RegExp;
  /** Replacement; may reference capture groups to keep the non-secret part readable. */
  to: string;
}

// Ordered: more specific first, so a frontdoor URL is not partially eaten by the
// bare-session-id rule and left half-readable.
const RULES: Rule[] = [
  // https://…/secur/frontdoor.jsp?sid=<session>  — a live one-click login
  { name: "frontdoor", re: /(frontdoor\.jsp\?sid=)[^\s"'&]+/gi, to: `$1${REDACTED}` },
  // ── The same secrets, URL-encoded once or more ──
  //
  // A frontdoor → contentDoor → servlet.su chain nests whole urls inside other urls, so a session travels as
  // `sid%3D00D…%2521AQ…` — `=` and `!` encoded, `&` as `%26` — and it can land in a url's PATH, not its query.
  // Measured: a redirect hop printed as "host + path" carried a live operator session exactly that way, and
  // neither the `sid=` rule nor the literal-`!` rule below matched it. The value runs to the next encoded `&`.
  //
  // No `\b` in these two, on purpose: in `%26sid%3D00D…` the name follows the digit `6` and the org id follows
  // the `D` of `%3D` — word characters both, so a word boundary never matches there. That gap is how the value
  // would have passed. The param name only needs no LETTER before it.
  // The token is OPAQUE: after the encoded `!` it may hold `-`, `+`, `/`, `=` and further percent-escapes, so
  // it is taken whole — up to whitespace, a quote, a literal `&` or an encoded one — never by an alphabet. An
  // alphabet that stopped at the first `-` redacted the head and left the tail, and no later rule knows a tail.
  { name: "sf-session-encoded", re: /00D[A-Za-z0-9]{12,15}%(?:25)*21(?:(?!%(?:25)*26)[^\s"'&<>])+/g, to: REDACTED },
  {
    name: "credential-param-encoded",
    re: /(?<![A-Za-z])(sid|otp|lm|access_token|refresh_token)(%(?:25)*3D)(?:(?!%(?:25)*26)[^\s"'&])+/gi,
    to: `$1$2${REDACTED}`,
  },
  // Query/body params that carry credentials. `otp` is the session `sf org open` puts in a frontdoor url (it is
  // the CLI session itself, not a one-time code); `lm` is contentDoor's sealed session hand-off.
  {
    name: "credential-param",
    re: /\b(sid|otp|lm|access_token|refresh_token|client_secret|clientSecret|assertion|password|pw)\b(\s*[=:]\s*"?)([^\s"'&,}]+)/gi,
    to: `$1$2${REDACTED}`,
  },
  // Authorization: Bearer <token>
  //
  // The token is everything up to the first whitespace, quote, comma, semicolon or angle bracket. It used to
  // be a guessed alphabet (`[A-Za-z0-9._~+/-]`), and the guess had no `!` — so for the one bearer token this
  // tool actually sends, a Salesforce session id, the rule stopped at the separator, replaced the org id, and
  // left the secret half in the text with nothing after it able to match. A token is opaque: do not guess.
  { name: "bearer", re: /\b(Bearer\s+)[^\s"'<>,;]+/gi, to: `$1${REDACTED}` },
  // Salesforce session id: an org id, a '!' — or its percent-encoding, as it travels in a URL — and the body
  { name: "sf-session", re: /\b00D[A-Za-z0-9]{12,15}(?:!|%21)[A-Za-z0-9._+/=%-]+/gi, to: REDACTED },
  // Connected-app / ECA consumer key
  { name: "consumer-key", re: /\b3MVG9[A-Za-z0-9._%+/=-]{20,}/g, to: REDACTED },
  // JWT
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, to: REDACTED },
];

/** Field names whose value is replaced wholesale, whatever it looks like. */
const SECRET_KEYS =
  /^(sid|sessionid|session_id|accesstoken|access_token|refreshtoken|refresh_token|clientsecret|client_secret|consumersecret|password|passwd|pw|secret|token|authorization|auth|apikey|api_key|privatekey|private_key)$/i;

/** Redact secrets from a free-text string. */
export function redactText(input: string): string {
  let out = input;
  for (const rule of RULES) out = out.replace(rule.re, rule.to);
  return out;
}

/**
 * Redact a structured value, recursively. Keys matching SECRET_KEYS are replaced whole;
 * every string is passed through the text rules regardless of its key, because a secret
 * inside an innocuously-named field (`message`, `url`, `body`) is the common case.
 *
 * Depth-capped and cycle-safe: logging must never throw or hang, whatever it is handed.
 */
export function redactValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 8) return "[depth-capped]";
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;

  if (seen.has(value as object)) return "[circular]";
  seen.add(value as object);

  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1, seen));

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEYS.test(k) ? REDACTED : redactValue(v, depth + 1, seen);
  }
  return out;
}

/** Redact a fields bag; returns undefined when there is nothing to log. */
export function redactFields(
  fields?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  return redactValue(fields) as Record<string, unknown>;
}
