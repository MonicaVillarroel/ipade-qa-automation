// ══════════════════════════════════════════════════════════
// ── Delete readiness — can this user remove what a run will create? ──
// ══════════════════════════════════════════════════════════
//
// The write gate answers "may we write here". It does not answer the question cleanup depends on: "can
// the user we write AS delete what it writes". A run that creates a Quote its user cannot delete leaves
// that Quote in a client's org, with the ledger holding an Id nothing can act on.
//
// Measured on a real org's first write run: a trigger refused Account deletes to anyone without one
// permission set, and the run found out at cleanup — after the records existed. Two things are checkable
// BEFORE the first create, and this reads both:
//
//   · the object-level permission — `describe` says `deletable` for THIS user (profile + permission sets).
//     `false` is a certain refusal, so the caller refuses to create anything.
//   · active Apex triggers that run `before delete` on those objects. A trigger MAY refuse and may not —
//     no read can tell — so it is a WARNING with the trigger's name, which is where the person goes to
//     find out. The only proof is a real delete, which `write:verify` performs on one Account.
//
// Read-only. An object the org does not have is reported as absent, not as a failure: an engagement's
// chain may name one a given org lacks.

import type { OrgConnection } from "../connect";

/** What one object's readiness looks like. `deletable: null` = the object is absent on this org. */
export interface DeleteReadiness {
  sobject: string;
  deletable: boolean | null;
  /** Active triggers that run before delete — each one a place a delete can be refused. */
  beforeDeleteTriggers: string[];
}

export interface DeleteReadinessReport {
  objects: DeleteReadiness[];
  /** Objects this user cannot delete — creating any of them would leave records behind. */
  notDeletable: string[];
  /** Set when the trigger read failed: the warnings below are then UNKNOWN, not "none". */
  triggersUnread?: string;
}

const OBJECT_ABSENT = /NOT_FOUND|INVALID_TYPE|does not exist|not supported/i;

/**
 * Read delete readiness for `sobjects` as the connection's user.
 *
 * Never throws for an absent object. Throws when a describe fails for any OTHER reason — a readiness check
 * that cannot read permissions must not report the object as deletable.
 */
export async function readDeleteReadiness(
  conn: Pick<OrgConnection, "request" | "query">,
  sobjects: readonly string[],
): Promise<DeleteReadinessReport> {
  const objects: DeleteReadiness[] = [];
  for (const sobject of sobjects) {
    try {
      const d = (await conn.request(`/sobjects/${sobject}/describe`)) as { deletable?: unknown };
      if (typeof d.deletable !== "boolean") {
        throw new Error(`describe(${sobject}) carried no "deletable" flag — refusing to guess either way`);
      }
      objects.push({ sobject, deletable: d.deletable, beforeDeleteTriggers: [] });
    } catch (e) {
      if (!OBJECT_ABSENT.test((e as Error).message)) throw e;
      objects.push({ sobject, deletable: null, beforeDeleteTriggers: [] });
    }
  }

  const present = objects.filter((o) => o.deletable !== null).map((o) => o.sobject);
  let triggersUnread: string | undefined;
  if (present.length) {
    try {
      const { records } = await conn.query<{ Name: string; TableEnumOrId: string }>(
        "SELECT Name, TableEnumOrId FROM ApexTrigger " +
          `WHERE Status = 'Active' AND UsageBeforeDelete = true AND TableEnumOrId IN ('${present.join("','")}')`,
      );
      for (const t of records) objects.find((o) => o.sobject === t.TableEnumOrId)?.beforeDeleteTriggers.push(t.Name);
    } catch (e) {
      triggersUnread = (e as Error).message;
    }
  }

  return {
    objects,
    notDeletable: objects.filter((o) => o.deletable === false).map((o) => o.sobject),
    ...(triggersUnread ? { triggersUnread } : {}),
  };
}
