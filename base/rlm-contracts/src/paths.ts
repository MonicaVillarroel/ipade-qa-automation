// ══════════════════════════════════════════════════════════
// ── Artifact paths — the ONLY place these strings exist ───
// ══════════════════════════════════════════════════════════
//
// DATA-LAYOUT is the contract; this file is its single implementation. No module
// invents a path — a path invented twice is two lifecycles for one artifact.
//
// Everything here is a pure function over strings: no I/O, no clock, no imports.
// It lives in contracts (not infra) because rlm-baseline — which may import nothing
// but contracts — still needs to name the files it freezes.

/** Files a capture directory contains. `current` is a sibling symlink, not a file here. */
export type CaptureFileName =
  | "meta.json"
  | "probe.json"
  | "fields.json"
  | "scope.json"
  | "catalog.json"
  | "identity.json"
  | "runtime.json"
  | "index.json"
  /** Optional: validation rules, flows, triggers, approval processes — headers, never compared. */
  | "automation.json";

/**
 * The kinds of baseline that can be frozen. Each is a directory level under
 * `baselines/{org}/`, and each has its OWN provenance field, because the two are produced
 * by different acts against the org:
 *
 * - `catalog` — promoted from a CAPTURE (`fromCapture`). Discovery only reads.
 * - `priced`  — promoted from a RUN (`fromRun`). A sweep creates quotes, prices them and
 *               cleans up, so it can only come from something that wrote.
 *
 * They are separate files rather than two sections of one because the two collections
 * happen at different times and mature at different times: a label honest about one half
 * would be a false statement about the other. Declared here, beside `CaptureFileName`,
 * because a kind is a path segment first — keeping it here keeps this module import-free.
 */
export type BaselineKind = "catalog" | "priced";

/**
 * `{yyyyMMdd}-{HHmmss}-{shortHash}` — sortable, collision-free. Used for captureId and
 * runId alike. The caller supplies both parts: pure logic never reads the clock or
 * rolls the dice (DATA-LAYOUT §1, resume-safety).
 */
/**
 * `YYYYMMDD-HHMMSS` for an archive file name, read VERBATIM out of a recorded `frozenAt`.
 *
 * ── Why this is not `stampId(new Date(frozenAt), …)` ──
 *
 * `stampId` builds a NEW id from a clock and reads local components off the `Date`. This reads an
 * instant somebody already recorded, and passing it through a `Date` would reinterpret it in the
 * reader's timezone: an etalon frozen at `2026-08-01T02:00:00Z` would be archived as `20260731` for
 * anyone west of UTC. The file name is provenance, so it must say what the file says — nothing more.
 * Same rule the screens follow for a business date: a recorded instant is not the reader's to move.
 *
 * `null` means REFUSE rather than substitute. An archive entry whose name misstates when it was frozen
 * is worse than no archive, because it will be read as provenance by whoever finds it (DATA-LAYOUT §2c).
 * An empty string is rejected for the same reason a truthiness test would have missed it: it would
 * produce `label-.json`, a name that says nothing while looking deliberate.
 */
export function baselineArchiveStamp(frozenAt: unknown): string | null {
  if (typeof frozenAt !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(frozenAt);
  return m ? `${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}${m[6]}` : null;
}

/** The shape `stampId` produces, plus a bulk child's `_pNNN` — one directory NAME, never a path. */
export const RUN_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** A run id from anywhere outside this process — a request body, a report file — that failed the shape. */
export class InvalidRunIdError extends Error {
  constructor(readonly runId: unknown) {
    super(`not a run id: ${JSON.stringify(runId)} — a run id is one directory name (letters, digits, . _ -), never a path`);
    this.name = "InvalidRunIdError";
  }
}

/**
 * The run id, checked — or a throw. Called INSIDE the report path builders, so no reader can turn a string
 * from the wire into a path outside `reports/`: measured, a UI Bulk request with `runId: "../outside"` read a
 * sibling directory's report into the combined HTML, because that reader built its path straight from the
 * body while History and the Recycle Bin guarded theirs. A guard each reader must remember is the one the
 * next reader forgets; a builder that refuses cannot be bypassed.
 */
export function checkedRunId(runId: string): string {
  if (typeof runId !== "string" || !RUN_ID_SHAPE.test(runId)) throw new InvalidRunIdError(runId);
  return runId;
}

/** One directory or file NAME — an org, a scenario — or a throw naming which. Same shape as a run id. */
export function checkedName(name: string, what: string): string {
  if (typeof name !== "string" || !RUN_ID_SHAPE.test(name)) {
    throw new Error(`not a ${what} name: ${JSON.stringify(name)} — one name (letters, digits, . _ -), never a path`);
  }
  return name;
}

export function stampId(at: Date, shortHash: string): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const d = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}`;
  const t = `${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `${d}-${t}-${shortHash}`;
}

/**
 * All artifact paths for one engagement, rooted at `custom/{client}`.
 * Segments are joined with "/" — Node accepts it on every platform, and keeping the
 * builder import-free keeps it provably pure.
 */
export function engagementPaths(engagementRoot: string) {
  const root = engagementRoot.replace(/\/+$/, "");
  return {
    root,

    // ── CAPTURE — gitignored, immutable once written ──
    artifactsDir: (org: string) => `${root}/artifacts/${org}`,
    /** The pointer the tool reads through for normal work — never "pick a folder". */
    currentLink: (org: string) => `${root}/artifacts/${org}/current`,
    captureDir: (org: string, captureId: string) => `${root}/artifacts/${org}/${captureId}`,
    captureFile: (org: string, captureId: string, name: CaptureFileName) =>
      `${root}/artifacts/${org}/${captureId}/${name}`,

    // ── BASELINE — in git, promoted from a capture or from a run ──
    //
    // The KIND is a directory level, not a filename convention, and that is a measured
    // choice rather than taste. Prior art (HARVEST #78) grew the other way: the first kind
    // sat at the root and every later kind took a subdirectory, ending with 362 files in
    // the root, two naming generations alive at once, and kind directories sitting beside
    // ORG directories with nothing in the tree to say which was which. Naming the level
    // makes the rule visible to a reader instead of inferable from history.
    /** The org's whole baseline tree — for listing across kinds. */
    baselinesRoot: (org: string) => `${root}/baselines/${org}`,
    baselinesDir: (org: string, kind: BaselineKind) => `${root}/baselines/${org}/${kind}`,
    baselineFile: (org: string, kind: BaselineKind, label: string) =>
      `${root}/baselines/${org}/${kind}/${label}.json`,
    // ── ARCHIVE — the etalon a re-freeze replaced, kept under the date IT was frozen ──
    //
    // Re-freezing used to overwrite, so the previous etalon existed only in git history — invisible to
    // anyone reading the tool, and gone entirely to anyone who receives the engagement without its
    // history. Two rules make this safe rather than merely additive:
    //
    //   1. `{label}.json` stays THE etalon. Every reader — the comparator, the run's own etalon check,
    //      the freeze door — keeps its path, so nothing has to decide which of several files is current.
    //      A dated file that competes for "current" is the one way this could go wrong, and it would go
    //      wrong as a comparison against the wrong etalon, which nothing downstream can question.
    //   2. The stamp is the REPLACED file's own recorded `frozenAt`, never "now". A name that says when
    //      a baseline was archived, rather than when it was frozen, describes the filing and not the
    //      data — and the data is the whole reason to keep it. A file whose `frozenAt` cannot be read
    //      is a refusal, not a guess: an archive entry misstating when it was frozen is worse than no
    //      archive at all.
    baselineArchiveDir: (org: string, kind: BaselineKind) =>
      `${root}/baselines/${org}/${kind}/archive`,
    /** `stamp` is `YYYYMMDD-HHMMSS` — build it with `baselineArchiveStamp`, never by hand. */
    baselineArchiveFile: (org: string, kind: BaselineKind, label: string, stamp: string) =>
      `${root}/baselines/${org}/${kind}/archive/${label}-${stamp}.json`,

    // ── RECOVERY — the trail of what the tool created IN the org ──
    //
    // Per ORG, not per run: the ledger accumulates runs and the startup sweep reads all of
    // them at once (ARCHITECTURE — Reliability). Deliberately NOT under `artifacts/{org}/`,
    // and the reason is a failure mode rather than taste: captures are disposable, so
    // "clear the captures and re-discover" is a normal move — and it would take the
    // recovery trail with it, turning every crashed run's records into orphans no sweep
    // could ever name. A trail that dies with the data it protects is not a trail.
    recoveryDir: (org: string) => `${root}/recovery/${org}`,
    ledgerFile: (org: string) => `${root}/recovery/${org}/ledger.jsonl`,

    // ── STATE — the tool's own small operator-local counters, never an engagement input ──
    //
    // Per ENGAGEMENT, not per org: `reports/{runId}/` (below) has no `{org}` segment — a report
    // belongs to the engagement, whichever org happened to produce it — so the counter that numbers
    // those reports (`rlm-infra/testrun`) lives at the same scope. Its own directory, not `recovery/`:
    // that one is per-ORG and holds a cleanup trail, and a shared engagement-wide counter is neither.
    stateDir: () => `${root}/state`,
    /** `{ next: number }` — the Test Run# sequence. See `rlm-infra/testrun`. */
    testRunCounterFile: () => `${root}/state/testrun-counter.json`,

    // ── SESSION — retired 2026-09-22; no path here on purpose ──
    //
    // `session/{org}/ui-session.json` was a Playwright `storageState` holding a live `sid` — a credential on
    // disk that duplicated the token the CLI already keeps, rewritten on every run. The browser session is
    // now built in memory (`rlm-ui-test/session`). No path is contracted so none can be composed at a call
    // site: a session file that nothing reads is a credential that nothing cleans up. `.gitignore` keeps
    // the rule for `custom/*/session/` so a file from an older build stays ignored — DATA-LAYOUT §3.6.

    // ── REPORT — gitignored ──
    /** Every run's directory sits under this one — for a listing; a single run is `reportDir`. */
    reportsRoot: () => `${root}/reports`,
    reportDir: (runId: string) => `${root}/reports/${checkedRunId(runId)}`,
    // `"meta.json"` is not written by a run — it's the dashboard's own annotation on one (starred,
    // a note), added by an operator after the fact through the History tab. It lives beside the run's
    // own files anyway: one directory to delete removes both, and DATA-LAYOUT's gitignore rule for
    // `reports/` already covers it with no new entry needed.
    reportFile: (runId: string, name: "report.json" | "report.html" | "report.yml" | "meta.json") =>
      `${root}/reports/${checkedRunId(runId)}/${name}`,
    /** Request/response captures when RLM_TRACE=1. */
    traceDir: (runId: string) => `${root}/reports/${checkedRunId(runId)}/trace`,

    // ── NAVIGATOR — a paused run's exchange with whoever helps it; gitignored with the report ──
    //
    // Under the run's own report directory for the reason `trace/` is: one directory to delete removes
    // the run and everything said about it, and the blanket ignore on `reports/` already covers it.
    navDir: (runId: string) => `${root}/reports/${checkedRunId(runId)}/nav`,

    // ── RECIPE — what answered a run's pauses, kept so the tool can repeat it unattended; IN GIT ──
    //
    // Per org, because a recipe is a detour around one org's page; named by scenario, because that is
    // what it is a recipe FOR. Both names are checked here, for the reason a run id is: a name from a
    // command line must not be able to become a path.
    // The candidate a trip produced and each replay's record live in STATE — operator-local, ignored by
    // git — so a trip and its replays change no tracked file. Only a promotion writes `recipes/`.
    // One file for the candidate, one file PER replay: nothing here is appended to by two writers.
    recipeCandidateFile: (org: string, scenario: string) =>
      `${root}/state/navigator/${checkedName(org, "org")}/${checkedName(scenario, "scenario")}/candidate.json`,
    recipeReplaysDir: (org: string, scenario: string) =>
      `${root}/state/navigator/${checkedName(org, "org")}/${checkedName(scenario, "scenario")}/replays`,
    recipeReplayFile: (org: string, scenario: string, runId: string) =>
      `${root}/state/navigator/${checkedName(org, "org")}/${checkedName(scenario, "scenario")}/replays/${checkedRunId(runId)}.json`,
    recipeFile: (org: string, scenario: string) =>
      `${root}/recipes/${checkedName(org, "org")}/${checkedName(scenario, "scenario")}.json`,

    // ── RECYCLE BIN — a deleted report's holding cell, not its destruction ──
    //
    // A run History delete no longer destroys the directory outright: it MOVES it here, so an operator
    // who ticked the wrong row has 30 days to undo it. Nested under `reports/` for the same reason
    // `meta.json` is — DATA-LAYOUT's blanket gitignore on `reports/` already covers it, and one
    // directory move is both the delete and the undo, with nothing left to go stale between the two.
    trashDir: (runId: string) => `${root}/reports/.trash/${runId}`,
    trashRoot: () => `${root}/reports/.trash`,
    /** `"trash-meta.json"` records only WHEN a run was trashed — the one fact the 30-day purge needs. */
    trashFile: (runId: string, name: "trash-meta.json") => `${root}/reports/.trash/${runId}/${name}`,

    // ── Engagement inputs — hand-authored, in git ──
    orgConfigFile: (org: string) => `${root}/org/${org}.json`,

    // Test-data fixtures the engagement supplies — the same category as `org/{org}.json`:
    // hand-authored, in git, and client-specific by definition. Contracted here for the reason
    // the ledger's home was: the location CSVs already existed and were reached by a path
    // composed at the call site (`data/locations/…` inside a scenario), which is one edit away
    // from two call sites disagreeing about where fixtures live.
    //
    // `data/` rather than `fixtures/` because the directory already exists under that name and
    // renaming it would break the scenarios that name files inside it — the contract is worth
    // having, a rename is not.
    fixturesDir: () => `${root}/data`,
    /** Site/address fixtures for the locations step, one CSV per set size. */
    locationsDir: () => `${root}/data/locations`,
  };
}

export type EngagementPaths = ReturnType<typeof engagementPaths>;

/**
 * Where the TOOL's own log files live — deliberately OUTSIDE any engagement.
 *
 * ── Why not under `custom/{client}/` ──
 *
 * The tool starts before an engagement is known. `doctor` runs before `npm install`, argument
 * parsing can refuse, and loading an org config can itself throw — and those are exactly the
 * failures whose explanation is worth keeping. A log that cannot be written until a client has
 * been chosen loses precisely the records it exists for.
 *
 * ── Why a path and not a per-org tree ──
 *
 * `org` and `runId` are FIELDS on every record (see `withFields`), not directories. One file
 * answers "this run", "this org", and "every warning for this org across all runs"; a directory
 * per org answers only the middle one, and forces every record to be classified BEFORE it is
 * written — at a boundary that is genuinely unclear (a failure reading `org/{org}.json`: is that
 * tool-level or org-level?).
 *
 * The invariant that makes ONE shared file safe across engagements: a log record carries
 * IDENTIFIERS and COUNTS, never payload. No prices, no product codes, no addresses — those live
 * in the capture, the report and the trace, all of which are gitignored per engagement. What
 * mixes here is org aliases and counters.
 *
 * `root` is passed in rather than read from `cwd()`: hard rule #1 bans an absolute local path in
 * Zone A, and this module does no I/O and reads no ambient state.
 */
export function toolLogsDir(root: string): string {
  return `${root.replace(/\/+$/, "")}/.rlm/logs`;
}

/**
 * Is this file in an engagement's `org/` directory an actual org config?
 *
 * `example.json` is the annotated template and must never be loaded as an org — that is the reason the
 * shipped example engagement lists ZERO orgs until someone adds one, and it is load-bearing: a template
 * must not point the tool at anything.
 *
 * ── Why this is here rather than at each call site ──
 *
 * The rule was written out three times — the app's org list, the example engagement's composition root,
 * and `doctor` — which is exactly the "two variants of one pattern" this project treats as a defect.
 * Worse than the duplication is the DIRECTION each copy fails in: a stale copy that forgets the skip
 * counts `example.json` as a real org and reports a clone as ready to run, which is the lie the doctor
 * rung exists to prevent.
 *
 * A pure predicate over the FILE NAME, deliberately: tier 0 does no I/O, so listing the directory stays
 * with whoever already has a path. Callers do their own `readdir` and filter through this.
 *
 * `scripts/lib/org-configs.mjs` carries a plain-ESM twin, because `doctor` runs BEFORE `npm install` and
 * so can never import a TypeScript module. That duplication is forced and bounded by
 * `scripts/lib/org-configs.contract.test.mjs`, which fails if the two ever disagree.
 */
export function isOrgConfigFile(fileName: string): boolean {
  return fileName.endsWith(".json") && fileName !== "example.json";
}
