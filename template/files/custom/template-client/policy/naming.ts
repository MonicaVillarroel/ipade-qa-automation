// ══════════════════════════════════════════════════════════
// ── NamingPolicy adapter — the test-data prefix, only ─────
// ══════════════════════════════════════════════════════════
//
// The FORMAT of a test record's name is the tool's (`{prefix}_{A|U}_{scenario}_{MMDD_HHMMSS}_{runShort}`,
// docs/DATA-LAYOUT.md §5, implemented once in `rlm-runtime/naming`). The PREFIX is a convention of whoever
// runs the tests, so it is set here.
//
// The format is not restated here: two implementations of one naming rule is how the prefix used for
// CREATE and the prefix used for CLEANUP drift apart.
//
// The executor is not part of the prefix: `method: "API" | "UI"` is carried by the format itself.

import { namingPolicy } from "@rlm/runtime";

/**
 * `TQA`: a placeholder. Change it for the client (for example `T` and two or three letters of its name).
 *
 * It has one job: make it obvious at a glance, in an org shared with other people and tools, that a record
 * came from a test. Keep it under five characters: the whole name has a length budget set outside the
 * platform (billing and provisioning systems cap name lengths), and a truncated name loses its right-hand
 * end, which is `runShort`: the join back to the report.
 *
 * The prefix is NOT how records get deleted. Cleanup deletes only by the Id recorded in the run's ledger,
 * so a later change of the prefix loses nothing.
 */
export const naming = namingPolicy("TQA");
