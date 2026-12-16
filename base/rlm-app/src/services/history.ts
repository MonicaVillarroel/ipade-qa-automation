// ══════════════════════════════════════════════════════════
// ── Run history — the reports on disk, listed; and the dashboard's own annotation on each ──
// ══════════════════════════════════════════════════════════
//
// Two operations, both over `reports/{runId}/`, neither of which touches an org: the listing the History
// tab renders, and the `meta.json` an operator writes AFTER a run (starred, a note, a lock). They live
// together because the lock the second one writes is what the listing reports and what the delete
// route enforces — one file, one reader, one writer.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readJsonArtifact, redactText, writeJsonAtomic } from "@rlm/infra";
import { parsedRecord, readRunResultAt, resultHasHtml, type RunResultRead } from "@rlm/run";
import { ownershipRefusal, readSidecar, reportKindOf, reportLookupIn, reportOrgOf, type ReportJson } from "./reports";
import { runDirOf } from "./safe-path";

export interface HistoryMeta {
  starred: boolean;
  note: string;
  locked: boolean;
}

/**
 * The dashboard's own annotation on a run — starred, a free-text note, and a lock — never written by
 * the run itself. Absent file (the overwhelming common case) reads as the honest default, never an
 * error: most runs are never annotated, and that is not the same as a read that failed.
 *
 * `locked` guards against exactly one thing: `/api/history/delete` refuses a locked run. It is not a
 * write-protection on the files themselves — an operator can still edit the note or unlock it — because
 * the whole point is "help from getting deleted", not a second permissions system.
 */
export function readHistoryMeta(reportsDir: string, runId: string): HistoryMeta {
  const raw = readSidecar(join(reportsDir, runId, "meta.json")) as {
    starred?: unknown;
    note?: unknown;
    locked?: unknown;
  } | null;
  if (!raw) return { starred: false, note: "", locked: false };
  return {
    starred: raw.starred === true,
    note: typeof raw.note === "string" ? raw.note : "",
    locked: raw.locked === true,
  };
}

/** What the History tab may send — each field optional, and typed loosely because it came off the wire. */
export interface HistoryMetaPatch {
  starred?: unknown;
  note?: unknown;
  locked?: unknown;
}

/**
 * Merge a patch over a run's annotation and write it back — or null when there is no such run.
 *
 * A partial update merges over what is already there — a star click must not blank out a note someone
 * already wrote, and vice versa. The note is redacted like every other string this tool writes to disk
 * (hard rule 9): it is the one place an operator is likely to paste a failure message whole,
 * `frontdoor.jsp?sid=…` included. Capped as well — the request body is read unbounded, and a note is not
 * where 50 MB belongs.
 *
 * The runId is caller-supplied: checked for SHAPE and then for containment — see `runDirOf`. Stored
 * beside the run's own files so deleting the run's directory removes both, and DATA-LAYOUT's blanket
 * gitignore on `reports/` already covers it.
 */
export function updateHistoryMeta(
  reportsDir: string,
  runId: string,
  patch: HistoryMetaPatch,
  /** The org the request acts for. A report of another org, or of none provable, is refused — `reportOrgOf`. */
  org: string,
): HistoryMeta | null | { refused: string } {
  const dir = runDirOf(reportsDir, runId);
  if (!dir || !existsSync(dir)) return null;
  const lookup = reportLookupIn(reportsDir);
  const refused = ownershipRefusal(reportOrgOf(lookup(runId), lookup), org);
  if (refused) return { refused };
  const existing = readHistoryMeta(reportsDir, runId);
  const next: HistoryMeta = {
    starred: typeof patch.starred === "boolean" ? patch.starred : existing.starred,
    note: typeof patch.note === "string" ? redactText(patch.note).slice(0, 2000) : existing.note,
    locked: typeof patch.locked === "boolean" ? patch.locked : existing.locked,
  };
  // Whole or not at all: this is the one file under a run that is REWRITTEN, and a torn one reads as the
  // default — which would silently unlock a run someone locked.
  writeJsonAtomic(join(dir, "meta.json"), next);
  return next;
}

/**
 * Reports on disk, newest first — `runId` sorts chronologically by construction.
 *
 * ── THREE kinds share `reports/{runId}/`, and a bulk run owns others ──
 *
 * `reportKindOf` tells the three apart. A bulk run also writes ONE REPORT PER PRODUCT, each a complete
 * flow report of its own. Listed flat that is hundreds of rows for one act, burying every other run. So a
 * sweep's children are folded into it: the parent's own summary already reports them, and its report
 * links to each.
 *
 * The children are identified from the sweep's `outcomes[].runId` rather than by matching the
 * `{parent}_p{NNN}` name the sweep composes. Both are true today; only one stays true if that name
 * ever changes, and a fold driven by a string convention fails SILENTLY — those rows reappear and
 * nothing says why.
 *
 * Cost: every `report.json` is parsed to find the parents, because a child sorts BEFORE its parent
 * under a reverse sort and cannot be recognised until the parent has been read. If this directory
 * ever grows enough for that to be slow, the answer is an index file — not a name convention.
 *
 * ── Every row says how its result was written (`publication`) ──
 *
 * Read through the run-result store, so a run is never silently "unreadable" any more:
 *
 *   published     the normal row
 *   legacy        the normal row too — every run from before publication existed is legacy, so a label on
 *                 each would be noise on hundreds of rows and teach the reader to skip labels. The field is
 *                 in the answer for anything that needs it; the page does not paint it.
 *   incomplete    its own row, INCOMPLETE: the writer never finished, so its counts are not shown as the
 *                 run's result. A sweep's unfinished child still folds into its sweep, which owns it.
 *   corrupt       its own row, CORRUPT, with the reason — something ran and its record is broken, which is
 *                 a different and far less comfortable claim than "nothing here"
 *   unsupported   its own row: written by a newer build
 *
 * A directory with nothing in it (`absent`) is still not a run.
 */
/**
 * The baseline a comparison was measured against, as ONE string whatever wrote the report. A priced comparison
 * writes `baseline: "<label>"`; a catalog comparison writes `reference: { label: 'baseline "<label>"', … }` and no
 * `baseline` at all — so the row read `undefined`, and History printed the fallback word "baseline".
 */
function regressionBaselineOf(r: Record<string, unknown>): string | undefined {
  if (typeof r["baseline"] === "string") return r["baseline"];
  const ref = r["reference"];
  if (ref && typeof ref === "object" && typeof (ref as Record<string, unknown>)["label"] === "string") {
    return (ref as Record<string, unknown>)["label"] as string;
  }
  return undefined;
}

/** The fresh capture of a catalog comparison: `{ captureId, capturedAt }` on disk, printed as `[object Object]` when passed through. */
function regressionCaptureOf(r: Record<string, unknown>): string | undefined {
  const c = r["capture"];
  if (typeof c === "string") return c;
  if (c && typeof c === "object" && typeof (c as Record<string, unknown>)["captureId"] === "string") {
    return (c as Record<string, unknown>)["captureId"] as string;
  }
  return undefined;
}

// ══════════════════════════════════════════════════════════
// ── Runs of kit tests (`kit/run.ts`), and the engine runs nested in them ──
// ══════════════════════════════════════════════════════════
//
// A kit test writes a flow report like the engine does (`method`, `status`, `counts`), so `reportKindOf` files it
// as a flow run and the old History read it as one: kind "Single", INFO shown as PASSED, "passed · failed ·
// skipped". Its record also carries what the one History needs: `test` (id, kind, title), `verdictKit`
// (PASS / FAIL / INFO), `stopped` (the step a run that did not finish stopped at), `acceptance` / `acs` (the verdict
// per criterion). Those fields are passed on here; the old pages ignore them.

/** The record of a kit test's run: it names its test. */
function kitTestOf(r: ReportJson | null): { id: string; kind: string; title: string } | null {
  const t = r?.["test"];
  if (!t || typeof t !== "object") return null;
  const o = t as Record<string, unknown>;
  if (typeof o["id"] !== "string") return null;
  return { id: o["id"], kind: typeof o["kind"] === "string" ? o["kind"] : "", title: typeof o["title"] === "string" ? o["title"] : "" };
}

interface StepWindow {
  door: string;
  start: number;
  end: number;
}

/** A kit run's steps with their door and time, from its `step-results.json`; empty when it has none. */
function stepWindowsOf(runDir: string): StepWindow[] {
  const read = readJsonArtifact<unknown>(join(runDir, "step-results.json"), { allowArray: true });
  if (read.state !== "ok" || !Array.isArray(read.value)) return [];
  const out: StepWindow[] = [];
  for (const s of read.value as Array<Record<string, unknown>>) {
    if (!s || typeof s["startedAt"] !== "number") continue;
    const start = s["startedAt"];
    out.push({ door: String(s["door"] ?? ""), start, end: start + (typeof s["durationMs"] === "number" ? s["durationMs"] : 0) });
  }
  return out;
}

/**
 * The door the test was written for: read, api or ui. The run's own start event says it (`steps.jsonl`, first
 * line, written by `kit/run.ts`); a run without it is judged by its steps' doors, then by the report's `method`.
 */
function kitDoorOf(runDir: string, r: ReportJson): string {
  try {
    const first = readFileSync(join(runDir, "steps.jsonl"), "utf8").split("\n", 1)[0] ?? "";
    const ev = JSON.parse(first) as Record<string, unknown>;
    if (ev["ev"] === "start" && typeof ev["door"] === "string") return ev["door"];
  } catch {
    // absent or unreadable: judged from the steps below
  }
  const doors = new Set(stepWindowsOf(runDir).map((s) => s.door));
  if (doors.has("ui")) return "ui";
  if (doors.has("api")) return "api";
  if (doors.size && [...doors].every((d) => d === "read")) return "read";
  return r["method"] === "UI" ? "ui" : "api";
}

/** The verdict per acceptance criterion, in the report's own order: `acceptance` first, `acs` when only it is there. */
function kitCriteriaOf(r: ReportJson): Array<{ id: string; verdict: string }> {
  if (Array.isArray(r["acceptance"])) {
    return (r["acceptance"] as Array<Record<string, unknown>>)
      .filter((a) => a && typeof a["id"] === "string")
      .map((a) => ({ id: String(a["id"]), verdict: String(a["verdict"] ?? "INFO") }));
  }
  const acs = r["acs"];
  if (acs && typeof acs === "object") return Object.entries(acs as Record<string, unknown>).map(([id, v]) => ({ id, verdict: String(v) }));
  return [];
}

/** What a History row adds for a kit test's run. The old pages read none of it. */
function kitFieldsOf(runDir: string, r: ReportJson, test: { id: string; kind: string; title: string }): Record<string, unknown> {
  const counts = (r["counts"] ?? {}) as Record<string, unknown>;
  const stopped = r["stopped"] && typeof r["stopped"] === "object" ? (r["stopped"] as Record<string, unknown>) : null;
  const findings = Array.isArray(r["findings"]) ? (r["findings"] as Array<Record<string, unknown>>) : [];
  return {
    test,
    door: kitDoorOf(runDir, r),
    verdictKit: typeof r["verdictKit"] === "string" ? r["verdictKit"] : undefined,
    // A run that did not reach its end (10.3, point 2): told apart from a failed check by the row.
    ...(stopped ? { stopped: { step: stopped["step"], name: stopped["name"] } } : {}),
    criteria: kitCriteriaOf(r),
    // Checks judged: PASS and FAIL rows. `counts.skipped` of a kit run is its INFO findings and what was not tested.
    checks: Number(counts["passed"] ?? 0) + Number(counts["failed"] ?? 0),
    findingsFail: findings.filter((f) => f && f["kind"] === "FAIL").length,
    findingsInfo: findings.filter((f) => f && f["kind"] === "INFO").length,
    ...(typeof r["purpose"] === "string" ? { purpose: r["purpose"] } : {}),
  };
}

/**
 * Engine runs nested in kit test runs: nested run id → the kit run's id.
 *
 * A kit action can start an engine run of its own under the test's run (`run.nested`, e.g. the quote action's
 * flow), which writes its own old-format report: one test left two rows. The kit holds the link only in memory
 * (`NestedRuns`) and writes it nowhere on disk, so it is found by time: an engine flow run (no `test` in its
 * record) of the same org that started and ended inside ONE step of the kit run done through the API door. The
 * kit runs the action inside that step and waits for it; a run started from a terminal or the dashboard at the
 * same moment would have to fit inside that one step to be taken for nested. When two kit runs' steps hold the
 * same engine run, the step that began last before it wins.
 */
export function nestedRunLinks(
  reportsDir: string,
  runs: ReadonlyArray<{ runId: string; r: ReportJson | null; org: string | null }>,
): Map<string, string> {
  const candidates = runs.filter(
    ({ r }) => r && !kitTestOf(r) && reportKindOf(r) === "flow" && typeof r["startedAt"] === "number" && typeof r["durationMs"] === "number",
  );
  const links = new Map<string, { parent: string; stepStart: number }>();
  if (!candidates.length) return new Map();
  for (const kit of runs) {
    if (!kit.r || !kitTestOf(kit.r) || typeof kit.r["startedAt"] !== "number") continue;
    const kStart = kit.r["startedAt"];
    const kEnd = kStart + (typeof kit.r["durationMs"] === "number" ? kit.r["durationMs"] : 0);
    const inside = candidates.filter(({ r, org }) => org === kit.org && (r!["startedAt"] as number) >= kStart && (r!["startedAt"] as number) <= kEnd);
    if (!inside.length) continue;
    const steps = stepWindowsOf(join(reportsDir, kit.runId)).filter((s) => s.door === "api");
    for (const c of inside) {
      const start = c.r!["startedAt"] as number;
      const end = start + (c.r!["durationMs"] as number);
      const step = steps.find((s) => s.start <= start && end <= s.end);
      if (!step) continue;
      const prev = links.get(c.runId);
      if (!prev || step.start > prev.stepStart) links.set(c.runId, { parent: kit.runId, stepStart: step.start });
    }
  }
  return new Map([...links].map(([child, { parent }]) => [child, parent]));
}

/**
 * Runs of a test that ended without a result file (2026-12-04): the process was killed (a restart of the tool, a
 * closed terminal, a crash), so no `report.json` was written and the list above cannot see them. Each is read from
 * the first lines of its `steps.jsonl`: which test, on which org, through which door, when, and the step it was in
 * when its record stops. A folder whose record was written to in the last `quietMs` is taken as still running and
 * is left out. Such a row has no report to open; a writing test's records may be left in the org (the ledger and
 * `npm run cleanup` know them).
 */
export function unfinishedRuns(reportsDir: string, org: string, quietMs = 180_000, now = Date.now()): Array<Record<string, unknown>> {
  if (!existsSync(reportsDir)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const runId of readdirSync(reportsDir)) {
    const dir = join(reportsDir, runId);
    const steps = join(dir, "steps.jsonl");
    // "No result" is asked of the result store, the one reader of that file.
    if (!existsSync(steps) || readRunResultAt(dir).state !== "absent") continue;
    let lines: string[];
    let mtime: number;
    try {
      mtime = statSync(steps).mtimeMs;
      lines = readFileSync(steps, "utf8").split("\n").filter(Boolean);
    } catch {
      continue;
    }
    if (now - mtime < quietMs) continue;
    const events: Array<Record<string, unknown>> = [];
    for (const l of lines) {
      try {
        events.push(JSON.parse(l) as Record<string, unknown>);
      } catch {
        // A line cut off by the kill: the ones before it still say what the run was.
      }
    }
    const start = events.find((e) => e["ev"] === "start");
    if (!start || typeof start["test"] !== "string" || start["org"] !== org) continue;
    if (typeof start["purpose"] === "string" && start["purpose"] !== "exploration") continue;
    const at = Date.parse(String(start["at"] ?? ""));
    const last = Date.parse(String(events[events.length - 1]?.["at"] ?? ""));
    const lastStep = [...events].reverse().find((e) => e["ev"] === "step");
    out.push({
      runId,
      org,
      kind: "flow",
      publication: "none",
      hasHtml: false,
      unfinished: true,
      counts: { passed: 0, failed: 0, skipped: 0 },
      ...(Number.isFinite(at) ? { at } : {}),
      ...(Number.isFinite(at) && Number.isFinite(last) ? { durationMs: Math.max(0, last - at) } : {}),
      test: { id: start["test"], kind: String(start["kind"] ?? ""), title: String(start["title"] ?? "") },
      door: String(start["door"] ?? ""),
      criteria: [],
      findingsFail: 0,
      findingsInfo: 0,
      stopped: { step: lastStep ? lastStep["index"] : 0, name: `${lastStep ? String(lastStep["name"] ?? "") : "before its first step"} (the run was killed: no report was written)` },
      ...(typeof start["purpose"] === "string" ? { purpose: start["purpose"] } : {}),
      starred: false,
      note: "",
      locked: false,
    });
  }
  return out;
}

export function listReports(
  reportsDir: string,
  limit = 100,
  /**
   * List one org's runs. Rows of another org are skipped BEFORE `limit` counts them — filtering after would show
   * fewer rows than asked for, or none. A row whose org was never recorded is kept, with `org: null`, so it stays
   * findable; every change to it is refused (`ownershipRefusal`). Absent → every row (tests, tooling).
   */
  scope?: { org: string },
): Array<Record<string, unknown>> {
  const dir = reportsDir;
  if (!existsSync(dir)) return [];
  const lookup = reportLookupIn(dir);
  const ownerOf = (r: ReportJson | null) => reportOrgOf(r, lookup);
  const outOfScope = (owner: string | null) => scope !== undefined && owner !== null && owner !== scope.org;

  const parsed: Array<{ runId: string; read: RunResultRead; r: ReportJson | null }> = [];
  const ownedBySweep = new Map<string, string>();
  for (const runId of readdirSync(dir).sort().reverse()) {
    const read = readRunResultAt(join(dir, runId));
    if (read.state === "absent") continue;
    // The parsed record, published or not: ownership must survive an unfinished sweep (see `parsedRecord`).
    const r = parsedRecord(read) ?? null;
    // A run made to measure or try something says so in its record (`purpose`); it is not a result and is not
    // listed. A hands-on walk is kept: it is the evidence a script was written from.
    if (r && typeof r["purpose"] === "string" && r["purpose"] !== "exploration") continue;
    parsed.push({ runId, read, r });
    if (r && r["kind"] === "bulk-sweep") {
      for (const o of (r["outcomes"] as Array<Record<string, unknown>>) ?? []) {
        if (o && o["runId"]) ownedBySweep.set(String(o["runId"]), runId);
      }
    }
  }

  // ── Orphaned product runs: a bulk run that never wrote its summary ──
  //
  // Measured on this engagement: four sweeps from 2026-07-30 left 456 product reports and NO parent
  // `report.json`, so nothing owns them and nothing can summarise them. Listing them flat buried
  // every other run — 456 of the first 500 rows. Hiding them would be worse: they are real runs that
  // really wrote to the org.
  //
  // So they are grouped under ONE reconstructed row per sweep, keyed by the `{parent}_p{NNN}` name.
  // The convention is a fallback used only where the authoritative source is absent by definition —
  // and the row says `reconstructed`, because these counts are this function's arithmetic over the
  // children, not the sweep's own accounting invariant. Presenting them as the sweep's own claim
  // would fabricate the one number that says whether a sweep can be trusted.
  const CHILD = /^(.+)_p\d+$/;
  const orphanEmitted = new Set<string>();
  const orphanCounts = new Map<string, { attempted: number; passed: number; failed: number }>();
  // A reconstructed group's org: the one its product runs recorded, if they all agree — else unknown.
  const orphanOrgs = new Map<string, Set<string | null>>();
  // A group is orphaned only when the parent has NO report at all. Narrower than "the parent did not
  // list this child" on purpose: a parent whose `outcomes` is short would otherwise get BOTH its real
  // row and a reconstructed one under the same runId — two rows for one run, disagreeing.
  const hasParentReport = (parent: string) => readRunResultAt(join(dir, parent)).state !== "absent";
  for (const { runId, r } of parsed) {
    const m = CHILD.exec(runId);
    if (!m || ownedBySweep.has(runId)) continue;
    const parent = m[1]!;
    if (hasParentReport(parent)) continue;
    orphanOrgs.set(parent, (orphanOrgs.get(parent) ?? new Set()).add(ownerOf(r)));
    const agg = orphanCounts.get(parent) ?? { attempted: 0, passed: 0, failed: 0 };
    agg.attempted += 1;
    const failed = !r || r["status"] === "failed" || Number((r["counts"] as Record<string, unknown>)?.["failed"] ?? 0) > 0;
    if (failed) agg.failed += 1;
    else agg.passed += 1;
    orphanCounts.set(parent, agg);
  }

  // Engine runs nested in a kit test's run. Both rows stay in the answer, linked both ways (`nestedIn` on the
  // engine run, `nested` on the kit run): the old pages list them as before, the one History folds the engine
  // run into its test's row. See `nestedRunLinks` for how the link is found.
  const nestedIn = nestedRunLinks(dir, parsed.map(({ runId, r }) => ({ runId, r, org: ownerOf(r) })));
  const nestedOf = new Map<string, Array<Record<string, unknown>>>();
  for (const { runId, read, r } of parsed) {
    const parent = nestedIn.get(runId);
    if (!parent || !r) continue;
    const list = nestedOf.get(parent) ?? [];
    list.push({ runId, testRunNumber: r["testRunNumber"], scenario: r["scenario"], status: r["status"], hasHtml: resultHasHtml(read) });
    nestedOf.set(parent, list);
  }

  const out: Array<Record<string, unknown>> = [];
  for (const { runId, read, r } of parsed) {
    if (out.length >= limit) break;

    // An orphaned child: emit its GROUP once, at the position of the newest child so the row keeps
    // its place in time, then skip the rest of the group.
    const orphan = CHILD.exec(runId);
    if (orphan && !ownedBySweep.has(runId) && orphanCounts.has(orphan[1]!)) {
      const parent = orphan[1]!;
      if (orphanEmitted.has(parent)) continue;
      const orgs = orphanOrgs.get(parent) ?? new Set<string | null>();
      const groupOrg = orgs.size === 1 ? ([...orgs][0] ?? null) : null;
      if (outOfScope(groupOrg)) continue;
      orphanEmitted.add(parent);
      out.push({
        runId: parent,
        org: groupOrg,
        kind: "bulk",
        reconstructed: true,
        // The parent wrote no result at all (that is what makes the group orphaned), so it has no page.
        hasHtml: false,
        counts: { ...orphanCounts.get(parent)!, stopped: 0, interrupted: 0, refused: 0, crashed: 0 },
        products: orphanCounts.get(parent)!.attempted,
        ...readHistoryMeta(dir, parent),
      });
      continue;
    }

    // Broken records are listed even when a sweep owns them: a damaged child is exactly what its sweep's
    // one summary row would otherwise hide.
    // A sweep's own product run: its parent row summarises it — and is the row its org is judged on.
    if (ownedBySweep.has(runId) && read.state !== "corrupt" && read.state !== "unsupported-version") continue;
    const owner = ownerOf(r);
    if (outOfScope(owner)) continue;
    if (read.state === "corrupt") {
      out.push({ runId, org: owner, kind: "corrupt", verdict: "CORRUPT", publication: "corrupt", error: read.error, ...readHistoryMeta(dir, runId) });
      continue;
    }
    if (read.state === "unsupported-version") {
      out.push({
        runId,
        org: owner,
        kind: "unsupported",
        verdict: "UNSUPPORTED VERSION",
        publication: "unsupported-version",
        error: `format version ${JSON.stringify(read.version)} — written by a newer build`,
        ...readHistoryMeta(dir, runId),
      });
      continue;
    }
    if (read.state === "incomplete" || !r) {
      // Its counts are NOT shown: a result the writer never finished is not the run's result. Its kind and
      // when it ran are, because "an unfinished bulk sweep from 10:42" is what lets a person find it.
      out.push({
        runId,
        org: owner,
        kind: "incomplete",
        verdict: "INCOMPLETE",
        publication: "incomplete",
        error: read.state === "incomplete" ? read.reason : "no readable record",
        ...(r ? { at: r["startedAt"], method: r["method"], scenario: r["scenario"] } : {}),
        ...(kitTestOf(r) ? { test: kitTestOf(r) } : {}),
        ...readHistoryMeta(dir, runId),
      });
      continue;
    }

    const test = kitTestOf(r);
    out.push({
      runId,
      // WHOSE run — `reportOrgOf`. null: never recorded, so read-only here.
      org: owner,
      kind: reportKindOf(r),
      publication: read.state === "ok" ? "published" : "legacy",
      // Absent on a run from before this field existed — the History column reads that as "—".
      testRunNumber: r["testRunNumber"],
      hasHtml: resultHasHtml(read),
      counts: r["counts"],
      // When it ran. Only a flow report records it; a bulk run's id carries the same instant, and the
      // renderer derives it from there rather than being given a guess dressed as a reading.
      at: r["startedAt"],
      // Wall time. Both kinds record it the same way, which is what lets one column serve both.
      durationMs: r["durationMs"],
      // regression fields
      verdict: r["verdict"],
      baseline: regressionBaselineOf(r),
      capture: regressionCaptureOf(r),
      coverage: r["coverage"],
      // flow fields
      method: r["method"],
      scenario: r["scenario"],
      status: r["status"],
      ran: r["ran"],
      productCode: r["productCode"],
      quoteName: r["quoteName"],
      quoteId: r["quoteId"],
      // bulk fields
      currency: r["currency"],
      pricebook: r["pricebook"],
      because: r["because"],
      accountingHolds: r["accountingHolds"],
      products: Array.isArray(r["outcomes"]) ? (r["outcomes"] as unknown[]).length : undefined,
      // kit test fields (the one History)
      ...(test ? kitFieldsOf(join(dir, runId), r, test) : {}),
      ...(nestedOf.has(runId) ? { nested: nestedOf.get(runId) } : {}),
      ...(nestedIn.has(runId) ? { nestedIn: nestedIn.get(runId) } : {}),
      ...readHistoryMeta(dir, runId),
    });
  }
  return out;
}

/**
 * Mark the runs of the tool's own example tests (`kit/examples/`): their record names the manifest's kind (story,
 * org), and History shows them as kind "example" so they are not taken for the client's tests. The ids come from
 * the test library, which the dashboard is handed; this file does not read it.
 */
export function markExamples(rows: Array<Record<string, unknown>>, exampleIds: readonly string[]): Array<Record<string, unknown>> {
  if (!exampleIds.length) return rows;
  const ids = new Set(exampleIds);
  return rows.map((row) => {
    const t = row["test"] as { id?: unknown } | undefined;
    return t && typeof t.id === "string" && ids.has(t.id) ? { ...row, example: true } : row;
  });
}
