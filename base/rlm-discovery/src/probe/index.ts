// ══════════════════════════════════════════════════════════
// ── Phase 0 — the probe: what does THIS org actually have? ──
// ══════════════════════════════════════════════════════════
//
// Read-only. Answers one question per object, and the answer has FOUR possible values, not
// three (HARVEST #55, whose prior art is stricter than a plain absence regex):
//
//   LIVE     the object is here and carries rows          → capture it
//   EMPTY    the object is here and carries none          → a state, and LIVE→EMPTY is a finding
//   ABSENT   the org does not expose it to us at all      → a state, ready for the day it does
//   UNKNOWN  we could not determine                       → NOT a fact about the catalog
//
// UNKNOWN is the value most tools omit, and omitting it produces a WRONG diagnosis rather
// than a missing one: fold "we were blocked from asking" into ABSENT and a revoked permission
// gets reported as a deleted object, sending someone to hunt through the catalog for a change
// that never happened.
//
// ── The COUNT is the authority; the global describe only explains a failure ──
//
// Measured 2026-07-28, and it cost a false ABSENT before it was caught: `/sobjects` does NOT
// list every object the org has. `PricebookEntryDerivedPrice` describes fine and answers SOQL,
// yet never appears in the global describe. Treating that list as proof of existence reported a
// live object as missing — and `keys:verify`, which validates paths through `describe`, said the
// opposite. Two of our own tools disagreeing is what surfaced it.
//
// So every object is asked directly, and the global describe is used for ONE thing: telling
// apart the two ways a COUNT can be refused.
//
//   COUNT succeeds                      → LIVE / EMPTY
//   refused AND listed by describe      → UNKNOWN — it exists and is visible, so the refusal
//                                         is about our access or its queryability
//   refused AND not listed              → ABSENT
//
// One honest limit, stated because hiding it would be worse: in that last case the platform
// does not distinguish "does not exist here" from "exists but is invisible to this user" —
// SOQL answers INVALID_TYPE either way. The reason says so rather than claiming certainty.
//
// Cost: ONE global describe plus one COUNT() per object. The prior art spent a describe per
// object as well; the global describe replaces all of them.

import type { AxisProbe, AxisState, Log, ProbeFile } from "@rlm/contracts";
import {
  assertApiHeadroom,
  AuthExpiredError,
  EmergencyStopError,
  type OrgConnection,
  pace,
  type PaceOptions,
  tolerantQuery,
} from "@rlm/infra";
import { AXES, PROBE_ONLY_OBJECTS } from "@rlm/platform";

export interface ProbeOptions {
  log?: Log;
  /** Injected pacing — tests must not sleep. */
  paceOptions?: PaceOptions;
  /** Skip the headroom check only when the caller already made it this run. */
  skipHeadroomCheck?: boolean;
  /** Objects asked about for state only. Defaults to the registry's list; a test names its own. */
  probeOnlyObjects?: readonly string[];
}

/** Longest reason text kept. A reason is evidence, not a transcript. */
const MAX_REASON = 200;

/**
 * A failure that is about the RUN, not about one object. These must abort: continuing would
 * mark every remaining object UNKNOWN and write a capture that looks like 60 findings when it
 * is one broken connection. Everything else degrades that object only (HARVEST #59).
 */
function isRunFatal(err: unknown): boolean {
  return err instanceof AuthExpiredError || err instanceof EmergencyStopError;
}

function reasonOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, MAX_REASON);
}

/**
 * Probe ONE object by ASKING it, never by looking it up in a list. Never throws except on a
 * run-fatal error. `exposed` is consulted only to explain a refusal, never to decide absence.
 */
async function probeObject(
  conn: OrgConnection,
  object: string,
  exposed: ReadonlySet<string>,
  opts: ProbeOptions,
): Promise<AxisProbe> {
  try {
    // COUNT() returns totalSize with no records, so it never approaches the row backstop.
    const r = await tolerantQuery(conn, `SELECT COUNT() FROM ${object}`, {
      ...(opts.log ? { log: opts.log } : {}),
    });
    if (r.absent) {
      const orgMessage = (r.reason ?? "").slice(0, MAX_REASON);
      return exposed.has(object)
        ? {
            object,
            state: "UNKNOWN",
            rowCount: null,
            // Listed by the global describe → it exists and is visible, so a SOQL refusal is
            // about our access or its queryability, NOT about the catalog.
            reason: `listed by the global describe but not queryable: ${orgMessage}`,
          }
        : {
            object,
            state: "ABSENT",
            rowCount: null,
            reason:
              `not queryable and not in the global describe — absent, or present but invisible ` +
              `to this user; the platform does not distinguish these: ${orgMessage}`,
          };
    }
    return {
      object,
      state: r.totalSize > 0 ? "LIVE" : "EMPTY",
      rowCount: r.totalSize,
    };
  } catch (err) {
    if (isRunFatal(err)) throw err;
    opts.log?.warn("probe degraded this object, run continues", { object, reason: reasonOf(err) });
    return { object, state: "UNKNOWN", rowCount: null, reason: reasonOf(err) };
  }
}

/**
 * Probe every axis object and every probe-only object.
 *
 * Refuses to return a probe in which NOTHING could be determined: an all-UNKNOWN result is
 * one broken connection wearing the costume of sixty findings, and writing it into a capture
 * would make the next comparison report the entire catalog as changed.
 */
export async function probeOrg(conn: OrgConnection, opts: ProbeOptions = {}): Promise<ProbeFile> {
  if (!opts.skipHeadroomCheck) await assertApiHeadroom(conn);

  const exposed = await conn.sobjectNames();

  const axes: Record<string, AxisProbe> = {};
  for (const axis of AXES) {
    axes[axis.id] = await probeObject(conn, axis.object, exposed, opts);
    await pace("read", opts.paceOptions);
  }

  const probeOnly: Record<string, AxisProbe> = {};
  for (const object of opts.probeOnlyObjects ?? PROBE_ONLY_OBJECTS) {
    probeOnly[object] = await probeObject(conn, object, exposed, opts);
    await pace("read", opts.paceOptions);
  }

  const probe: ProbeFile = { axes, probeOnly };
  const states = Object.values(axes);
  if (states.length > 0 && states.every((p) => p.state === "UNKNOWN")) {
    throw new Error(
      `probe determined nothing: all ${states.length} axes came back UNKNOWN. That is a broken ` +
        "connection or a revoked permission set, not an org without a catalog — refusing to " +
        `write it as a capture. First reason: ${states[0]!.reason ?? "none recorded"}`,
    );
  }
  return probe;
}

/** Axes worth reading rows for. EMPTY/ABSENT/UNKNOWN axes are captured as states, not rows. */
export function liveAxisIds(probe: ProbeFile): string[] {
  return Object.entries(probe.axes)
    .filter(([, p]) => p.state === "LIVE")
    .map(([axis]) => axis);
}

/** One-line-per-state tally for a run header and the scope preview (HARVEST #58). */
export function probeSummary(probe: ProbeFile): Record<AxisState, number> & { rows: number } {
  const tally = { LIVE: 0, EMPTY: 0, ABSENT: 0, UNKNOWN: 0, rows: 0 };
  for (const p of Object.values(probe.axes)) {
    tally[p.state]++;
    tally.rows += p.rowCount ?? 0;
  }
  return tally;
}
