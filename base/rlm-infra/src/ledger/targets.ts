// ══════════════════════════════════════════════════════════
// ── Which runs an explicit cleanup acts on ─────────────────
// ══════════════════════════════════════════════════════════
//
// Pure, so the rules a cleanup command obeys can be tested without a ledger file or an org:
//
//   · nothing named → nothing selected: listing stays the default, because an open entry can also be a run
//     still executing in another process;
//   · `all` → every OPEN run, never a retained one: "clean everything" must not discard what someone kept;
//   · `runs` → exactly the runs named, retained or not — removing a kept run has to be possible, by name;
//   · `sweep` → the RETAINED child runs of one sweep, `<sweepId>_p<digits>` and nothing else: a kept sweep of
//     hundreds of products is removed in one deliberate act, and a run whose id merely starts the same way is
//     not part of it;
//   · a run a live process holds is never selected — it is reported as skipped, and that is not a success.

/** What the operator asked for. At most one of the three. */
export interface CleanupRequest {
  all?: boolean;
  runs?: readonly string[];
  sweep?: string;
}

export interface CleanupTargets {
  /** Runs to clean, in request order. */
  targets: string[];
  /** Named or matched, but held by a live process — reported, never touched. */
  running: string[];
  /** Named runs the ledger holds nothing for. */
  unknown: string[];
}

/** A request naming two kinds of selection, or none of the forms correctly — the message to print. */
export function cleanupRequestError(req: CleanupRequest): string | null {
  const named = [req.all ? "--all" : "", req.runs?.length ? "--run" : "", req.sweep ? "--sweep" : ""].filter(Boolean);
  if (named.length > 1) return `${named.join(" and ")} select different runs — use one`;
  if (req.sweep !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(req.sweep)) {
    return `--sweep takes a sweep's run id, not ${JSON.stringify(req.sweep)}`;
  }
  return null;
}

/** `<sweepId>_p<digits>` exactly — never a prefix match. */
export function isSweepChild(runId: string, sweepId: string): boolean {
  return runId.length > sweepId.length + 2 && runId.startsWith(`${sweepId}_p`) && /^\d+$/.test(runId.slice(sweepId.length + 2));
}

/**
 * Under the lease, the SAME rules once more, against the ledger as it is now — the only answer that counts.
 * Between the first selection and the lease another process may have finished a run, or kept one: an open run
 * that became retained must not be taken by `--all`, a sweep child already finalized has nothing left. The
 * caller's own leases are not "a live process holding the run" — they are why it is safe to ask now.
 */
export function confirmLeasedTargets(
  ledgerNow: { open: ReadonlyMap<string, unknown>; retained: ReadonlyMap<string, unknown>; live: ReadonlyMap<string, unknown> },
  req: CleanupRequest,
  leased: Iterable<string>,
): string[] {
  const mine = new Set(leased);
  const live = new Map([...ledgerNow.live].filter(([runId]) => !mine.has(runId)));
  const again = new Set(selectCleanupTargets({ ...ledgerNow, live }, req).targets);
  return [...mine].filter((runId) => again.has(runId));
}

export function selectCleanupTargets(
  ledger: { open: ReadonlyMap<string, unknown>; retained: ReadonlyMap<string, unknown>; live: ReadonlyMap<string, unknown> },
  req: CleanupRequest,
): CleanupTargets {
  const out: CleanupTargets = { targets: [], running: [], unknown: [] };
  const take = (runId: string) => (ledger.live.has(runId) ? out.running : out.targets).push(runId);
  if (req.runs?.length) {
    for (const runId of new Set(req.runs)) {
      if (!ledger.open.has(runId) && !ledger.retained.has(runId)) out.unknown.push(runId);
      else take(runId);
    }
  } else if (req.sweep) {
    for (const runId of ledger.retained.keys()) if (isSweepChild(runId, req.sweep)) take(runId);
  } else if (req.all) {
    for (const runId of ledger.open.keys()) take(runId);
  }
  return out;
}
