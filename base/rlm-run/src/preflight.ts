// ══════════════════════════════════════════════════════════
// ── Preflight — can THIS identity do what THIS plan asks? ──
// ══════════════════════════════════════════════════════════
//
// A run already refuses a lot before it creates anything: the write gate, the API budget, a plan whose
// steps cannot follow each other, a step that drives the wrong door, a chosen entry the org no longer has.
// What it did not ask is whether the people it acts as are ALLOWED to do it — so the answer arrived in the
// middle of the chain, as a failed step, with records already in the org:
//
//   · a persona whose profile cannot create a Quote got an Account and an Opportunity first, then a
//     permission error at step 2;
//   · a cleanup identity without delete on Account was discovered at cleanup — the one moment a refusal
//     leaves records behind (measured on a real org: Account delete can need a permission set
//     that a standard profile does not carry);
//   · the engagement's declared fields (`requiredFields`) were checked only by `npm run fields:verify`,
//     as the CLI's own user — never as the persona a run actually acts as, whose field-level security is
//     the one that decides whether its reads come back.
//
// So each step DECLARES what it writes (`FlowStep.creates`, beside the `adopts` it already declared), and
// this module asks the org — once per identity, through the global describe, which answers per user —
// whether the acting identity may create every one of them and the cleanup identity may delete every one of
// them and everything adopted. Every blocker is returned, not the first: a run refused for one reason and
// then for the next, one attempt at a time, is a run nobody can plan.
//
// What it does NOT do is write. A probe record proves more (a validation rule, a trigger), and that is
// `npm run write:verify`, chosen explicitly — never a side effect of starting a run.

import type { RequiredFieldSet } from "@rlm/contracts";
import { Schema } from "@rlm/discovery";
import type { FieldDescribe, OrgConnection, SObjectFlags } from "@rlm/infra";
import type { FlowStep } from "@rlm/runtime";

/** One declared field group this identity cannot fully read. */
export interface RequiredFieldGap {
  object: string;
  reason: string;
  /** The declared fields absent from this identity's describe — or the whole object, when it is absent. */
  missing: readonly string[] | "object-absent";
}

/**
 * The declared fields an identity cannot read — the ONE check behind `npm run fields:verify` and every run's
 * preflight. `describe` returns only what the asking user may see, so the answer belongs to WHOEVER `describe`
 * was asked as; a gap is either "not on this org" or "hidden from this user", and nothing here can tell which.
 */
export async function requiredFieldGaps(
  declared: RequiredFieldSet,
  describe: (object: string) => Promise<readonly FieldDescribe[] | "ABSENT">,
): Promise<RequiredFieldGap[]> {
  const gaps: RequiredFieldGap[] = [];
  for (const group of declared.groups) {
    const fields = await describe(group.object);
    if (fields === "ABSENT") {
      gaps.push({ object: group.object, reason: group.reason, missing: "object-absent" });
      continue;
    }
    const present = new Set(fields.map((f) => f.name));
    const missing = group.fields.filter((f) => !present.has(f));
    if (missing.length) gaps.push({ object: group.object, reason: group.reason, missing });
  }
  return gaps;
}

/** What preflight concluded: every blocker, and one line per check — run or INERT, with why. */
export interface PreflightReport {
  blockers: string[];
  /**
   * Permissions the org did not STATE either way — a `createable` flag absent from the global describe. Not
   * a refusal (no answer is not a "no"), and never folded into the confirmed list either: a check that could
   * not run is said to be incomplete, by object.
   */
  unconfirmed: string[];
  lines: string[];
}

/**
 * The object half, judged — pure, so every refusal is provable without an org.
 *
 * `cleanup` absent means the run keeps its records (`keep`): nothing is deleted now, so nothing is required of
 * the cleanup identity — said, not silently skipped.
 */
export function judgeObjectAccess(
  steps: readonly FlowStep[],
  acting: ReadonlyMap<string, SObjectFlags>,
  cleanup: ReadonlyMap<string, SObjectFlags> | undefined,
): PreflightReport {
  const blockers: string[] = [];
  const unconfirmed: string[] = [];
  const lines: string[] = [];
  const creates = new Map<string, string[]>(); // sobject → the steps that create it
  const deletes = new Map<string, string[]>(); // sobject → the steps whose records cleanup removes
  const undeclared: string[] = [];
  const add = (m: Map<string, string[]>, sobject: string, step: string) => m.set(sobject, [...(m.get(sobject) ?? []), step]);
  for (const s of steps) {
    if (!s.creates) undeclared.push(s.id);
    for (const o of s.creates ?? []) {
      add(creates, o, s.id);
      add(deletes, o, s.id);
    }
    for (const a of s.adopts ?? []) add(deletes, a.sobject, s.id);
  }
  const at = (ids: string[]) => `step${ids.length > 1 ? "s" : ""} ${[...new Set(ids)].join(", ")}`;

  for (const [o, ids] of creates) {
    const f = acting.get(o);
    if (!f) blockers.push(`${o} (${at(ids)}): not visible to the acting user — no object permission, or not on this org`);
    else if (f.createable === false) blockers.push(`${o} (${at(ids)}): the acting user may not create it`);
    else if (f.createable === undefined) unconfirmed.push(`${o} (${at(ids)}): the org did not state whether the acting user may create it`);
  }
  if (cleanup) {
    for (const [o, ids] of deletes) {
      const f = cleanup.get(o);
      if (!f) blockers.push(`${o} (${at(ids)}): not visible to the cleanup user — what the run creates there would stay in the org`);
      else if (!f.deletable) blockers.push(`${o} (${at(ids)}): the cleanup user may not delete it — what the run creates there would stay in the org`);
    }
  }

  // The confirmed list holds only what the org CONFIRMED: an unstated flag is reported on its own line below,
  // so the ordinary-looking line never covers an object nobody checked.
  const confirmed = [...creates.keys()].filter((o) => acting.get(o)?.createable === true);
  lines.push(
    `   access      create ${confirmed.length ? confirmed.join(", ") : "nothing"} confirmed for the acting user` +
      (cleanup ? ` · delete ${deletes.size ? [...deletes.keys()].join(", ") : "nothing"} as the cleanup user` : " · cleanup not checked — records are kept"),
  );
  for (const u of unconfirmed) lines.push(`   access      UNCONFIRMED — ${u}; the check is incomplete for it`);
  // INERT, out loud: a step that declares nothing is a step whose writes nobody checked.
  if (undeclared.length) lines.push(`   access      INERT for step(s) ${undeclared.join(", ")} — no \`creates\` declared, so their writes are not checked`);
  const prerequisites = steps.filter((s) => s.createsFormPrerequisites).map((s) => s.id);
  if (prerequisites.length) {
    lines.push(
      `   access      INERT for a create form's prerequisite record (step${prerequisites.length > 1 ? "s" : ""} ` +
        `${prerequisites.join(", ")}) — its object comes from the layout, read when the step runs`,
    );
  }
  return { blockers, unconfirmed, lines };
}

/**
 * What one run — or one sweep, for all its units — has already asked the org. Scoped to that run, never to the
 * connection: the server reuses a persona's connection across runs for hours, and a permission withdrawn
 * between two runs must be seen by the second (measured: with a cache keyed by the connection, the revoked
 * permission still read as granted and the org was asked once). A sweep creates ONE and hands it to every
 * unit, so 200 units still ask twice, not 400 times.
 */
export interface PreflightCache {
  catalogs: Map<OrgConnection, Promise<Map<string, SObjectFlags>>>;
  schemas: Map<OrgConnection, Schema>;
}

export function newPreflightCache(): PreflightCache {
  return { catalogs: new Map(), schemas: new Map() };
}

const catalogOf = (cache: PreflightCache, conn: OrgConnection) => {
  let hit = cache.catalogs.get(conn);
  if (!hit) {
    hit = conn.sobjectCatalog();
    // A failed read is not kept: the next unit asks again rather than inheriting one network blip.
    hit.catch(() => cache.catalogs.delete(conn));
    cache.catalogs.set(conn, hit);
  }
  return hit;
};
const schemaOf = (cache: PreflightCache, conn: OrgConnection) => {
  let s = cache.schemas.get(conn);
  if (!s) cache.schemas.set(conn, (s = new Schema(conn)));
  return s;
};

/**
 * Ask the org, as the identities this run will act and clean up as, whether the planned steps can be done.
 *
 * `conn` is the acting identity, `cleanupConn` the one that deletes (absent → `conn` does both, as in a run).
 * `cache` is the run's (or its sweep's) — absent, this call asks the org afresh.
 */
export async function preflight(o: {
  conn: OrgConnection;
  cleanupConn?: OrgConnection;
  steps: readonly FlowStep[];
  keep: boolean;
  requiredFields?: RequiredFieldSet;
  cache?: PreflightCache;
}): Promise<PreflightReport> {
  const cache = o.cache ?? newPreflightCache();
  const acting = await catalogOf(cache, o.conn);
  const cleanup = o.keep ? undefined : await catalogOf(cache, o.cleanupConn ?? o.conn);
  const out = judgeObjectAccess(o.steps, acting, cleanup);

  const declared = o.requiredFields;
  if (!declared?.groups.length) {
    out.lines.push("   fields      INERT — the engagement declares no requiredFields, so no field visibility was checked");
  } else {
    const schema = schemaOf(cache, o.conn);
    const gaps = await requiredFieldGaps(declared, (object) => schema.of(object));
    const total = declared.groups.reduce((n, g) => n + g.fields.length, 0);
    for (const g of gaps) {
      out.blockers.push(
        g.missing === "object-absent"
          ? `${g.object}: the object is not visible to the acting user — ${g.reason}`
          : `${g.object}.${g.missing.join(`, ${g.object}.`)}: not readable by the acting user (absent from this org, or hidden ` +
              `from this user — describe cannot tell which) — ${g.reason}`,
      );
    }
    out.lines.push(`   fields      ${total} declared field(s) checked as the acting user${gaps.length ? "" : " — all readable"}`);
  }
  return out;
}
