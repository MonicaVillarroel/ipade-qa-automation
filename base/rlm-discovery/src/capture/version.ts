/**
 * Bumped when the capture LAYOUT changes in a way a reader cannot absorb. Recorded in
 * `meta.json` so a stale reader refuses loudly instead of misreading a newer shape — a mismatch
 * in either direction is a different problem and deserves a different message (HARVEST #62).
 *
 * It lives in its own module because the writer and the reader both need it, and having the
 * reader import it from the writer's barrel made them circular.
 */
export const CAPTURE_SCHEMA_VERSION = 1;
