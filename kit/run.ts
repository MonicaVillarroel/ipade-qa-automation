// ══════════════════════════════════════════════════════════
// ── One run of one test: folder, queries, steps, checks, browser, ledger, report ──
// ══════════════════════════════════════════════════════════
//
// A test script calls `test(__dirname, async (run) => { … })` and uses `run` for everything that must be
// the same in every test: where files go, how the browser is signed in and recorded, how a query becomes
// evidence, how a created record is ledgered and deleted, how the report is written. What the test does
// between those calls is its own.
//
// Reuse map (nothing here is new machinery where the engine already had it):
//   org access, identity, limits ........ @rlm/infra  (openAs, assertApiHeadroom)
//   browser session ..................... @rlm/ui-test (openPageSession — the one way in, SPEC §3a)
//   writes, ledger, cleanup ............. @rlm/runtime (WriteSession, cleanupRun) + @rlm/infra (RecoveryLedger)
//   result files and history ............ @rlm/run     (beginRunResult — the dashboard reads these)
//   report look ......................... @rlm/report  (renderReportHtml)

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { engagementPaths, stampId, type EngagementPaths, type EngagementPorts, type OrgProfile } from "@rlm/contracts";
import {
  adoptionsOf,
  assertApiHeadroom,
  cleanupOrder,
  DEFAULT_PERSONA_ID,
  gitSha,
  loadEnvFile,
  loadOrgProfile,
  LoginAsAuth,
  openAs,
  readLines,
  RecoveryLedger,
  redactText,
  retainedRuns,
  redactValue,
  RunLease,
  runShortId,
  writeJsonAtomic,
  type OrgConnection,
} from "@rlm/infra";
import { groupAnchor, renderReportHtml, type CheckRow, type ReportStep, type UiReportResult } from "@rlm/report";
import { beginRunResult } from "@rlm/run";
import { cleanupRun, WriteSession } from "@rlm/runtime";
import { openPageSession, type PageSession, type PageSessionOptions } from "@rlm/ui-test";
import type { Locator, Page } from "playwright";
import { loadEngagementPorts } from "../scripts/lib/engagement";
import { assertOrgUsable } from "@rlm/infra";
import { guardedLoginAs, processLocks } from "../scripts/lib/process-locks";
import { dropForeignStopHandlers, onStopSignals, type StopSignal } from "./library";
import { switchTurn, takeSlot } from "./slots";
import { effectivePersona, ENGAGEMENT_PATH, ENGAGEMENT_ROOT, readManifest, scriptShaOfDir, type Door, type TestManifest } from "./manifest";
import { caption, clearMarks, mark, type MarkKind } from "./show";
import { resultSigOf } from "./confirm";
import { untilQuiet, watchServerCalls, type ServerCalls } from "./wait";
import { InputsRefused, inputsAskOf, inputsLine, resolveRunInputs, type RunInputs } from "./inputs";
import { observation as checkedObservation, type Observation } from "./observe";
import type { Plan } from "./plan";
import { processStart } from "./queue";
import { doorHasRequired, judgeRequired, notAResult, type JudgedRow } from "./required";

/**
 * Three statuses, everywhere: PASS, FAIL, INFO. FAIL is something that really does not
 * work against an expectation with an owner — and is the org's fault, not this tool's. Everything else worth
 * saying (a question, a known platform case, a difference in spelling, a part not run) is INFO.
 */
export type Verdict = "PASS" | "FAIL" | "INFO";

export interface CheckInput {
  /** What was expected. Compared with `actual` by deep equality unless `ok` is given. */
  expected: unknown;
  actual: unknown;
  /** Where the expected value comes from: a story AC, a baseline, a stated rule. Never the org's own answer. */
  source: string;
  /** Override the comparison (for "at least", "contains" and the like). The expected text must say what it means. */
  ok?: boolean;
  /** Heading the row sits under in the report. Default: the step it was made in. */
  group?: string;
  /** The acceptance criterion this row belongs to (`AC1`, `AC2`, …). The report gives a verdict per criterion. */
  ac?: string;
  /**
   * Where `expected` was taken from in the run's plan (`"plan:<path>"`, 2026-12-04): a required assertion that names
   * the same path is satisfied only by a check that took it from there (§11.4b). Not shown in the report.
   */
  from?: string;
}

/** A finding is FAIL (a real defect of the org, see `Verdict`) or INFO. */
export type FindingKind = "FAIL" | "INFO";

export interface StepOptions {
  /** Which door this step used. Default: the test's door. Shown in the report, so an API step in a UI test is visible. */
  door?: Door;
  /**
   * The step's end sign: true once the step's effect is there. It must be false before the step runs (a
   * sign that already holds proves nothing) and is waited for after it.
   */
  end?: () => Promise<boolean>;
  endTimeoutMs?: number;
}

/** Thrown to stop a test at a failed step; the run still writes its report and cleans up. */
export class StepFailed extends Error {}

/** A row as the verdict arithmetic sees it. `missing`: a part of the test that was not run (`blocked`, `notRun`). */
export interface VerdictRow {
  status: string;
  ac?: string;
  missing?: boolean;
}

/** Verdict of a set of rows: FAIL when anything failed, PASS when something was checked and held, else INFO. */
export function verdictOf(statuses: readonly string[], failed = false): Verdict {
  if (failed || statuses.includes("FAIL")) return "FAIL";
  return statuses.includes("PASS") ? "PASS" : "INFO";
}

/**
 * One verdict per acceptance criterion named on the rows: FAIL if a row failed; else INFO if a part of it was not
 * run (a `blocked` or `notRun` row naming it); else PASS if something passed; else INFO. Until 2026-12-03 a
 * criterion with one passing row and a part that could not be checked read PASS. An ordinary INFO finding or a
 * question does not demote a criterion: it is something to know, not a part left undone.
 */
export function acVerdictsOf(rows: readonly VerdictRow[]): Record<string, Verdict> {
  const by = new Map<string, VerdictRow[]>();
  for (const r of rows) if (r.ac) by.set(r.ac, [...(by.get(r.ac) ?? []), r]);
  return Object.fromEntries(
    [...by.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ac, rs]): [string, Verdict] => {
        const v = verdictOf(rs.map((r) => r.status));
        return [ac, v === "PASS" && rs.some((r) => r.missing) ? "INFO" : v];
      }),
  );
}

/** The cleanup line says records of the run may be left in the org. */
export const cleanupIncomplete = (note: string): boolean => /^(INCOMPLETE|cleanup failed)/.test(note);

/**
 * Exit code of a run stopped from outside by a signal, after its report and its cleanup: 128 + the signal's number,
 * the shell's own convention and the one `kit/explore.ts` uses (130 Ctrl-C, 143 SIGTERM). 2026-12-03.
 */
export const STOPPED_EXIT: Record<StopSignal, number> = { SIGINT: 130, SIGTERM: 143 };

/**
 * Exit code of a test script: 0 PASS · 1 FAIL · 3 INFO (nothing was checked) · 4 the records it made were not all
 * deleted, whatever the verdict (the verdict stays in the report and the `done` line) · 130 / 143 stopped by a signal
 * (`STOPPED_EXIT`), its records deleted. 2 is "could not run". Records left behind outrank a stop: 4 is what a caller
 * must act on.
 */
export function exitCodeOf(verdict: Verdict, cleanupNote: string, stoppedBy?: StopSignal): number {
  if (cleanupIncomplete(cleanupNote)) return 4;
  if (stoppedBy) return STOPPED_EXIT[stoppedBy];
  return verdict === "PASS" ? 0 : verdict === "FAIL" ? 1 : 3;
}

/**
 * A value as it may leave the run for a file or the event stream: through the engine's redactor (`@rlm/infra`), the
 * same rules its logger applies, after a JSON round trip (what is written is JSON anyway, and the redactor would turn a
 * Date into an empty object). Until 2026-12-03 an error text, a log line or a query answer holding a session id went
 * to stdout, steps.jsonl, report.json and the report as it was.
 */
export function forDisk<T>(value: T): T {
  if (value === undefined) return value;
  return redactValue(JSON.parse(JSON.stringify(value))) as T;
}

/** One line of the event stream (stdout and steps.jsonl), redacted. */
export function eventLine(ev: string, data: Record<string, unknown>, at: Date = new Date()): string {
  return JSON.stringify({ ev, at: at.toISOString(), ...forDisk(data) });
}

// ── A save that failed half-way (2026-12-03) ──
//
// A record made on screen exists from the moment the page saves it, and goes into the ledger only when the script
// reaches `created`. Between the two an action waits (a navigation, a query, a priced line), and a timeout, a failed
// query or a stop there left the records in the org with no ledger line for any cleanup to act on. `run.saving`
// closes that gap: when the act that saves was pressed and the body then throws, the action's own `find` looks its
// records up, and what it finds is ledgered through `created` like any record. The owner's conditions
// (2026-12-03): the lookup is by the exact unique name this run gave the record, only records created by the user the
// browser is signed in as, only records created since the act was pressed. Deletion stays by ledger Id: this is
// recording, not a sweep.

/** A record an action's lookup found after a failed save. */
export interface FoundRecord {
  sobject: string;
  id: string;
  /** Enrichment for the ledger line (a Name), as `created` takes it. */
  fields?: Record<string, string>;
}

/** What a lookup after a failed save is given: when the act was pressed, by whom, and a query that works after a stop. */
export interface SaveLookup {
  /** The press, less `SAVE_CLOCK_SLACK_MS`: `CreatedDate >= since` is read on the org's clock, not this machine's. */
  since: Date;
  /** `since` as a SOQL datetime literal. */
  sinceSoql: string;
  /** The username the browser is signed in as; undefined when the session did not say (the lookup must then refuse). */
  by: string | undefined;
  /** A query as the operator. The kit's own: unlike `run.soql` it still answers after a stop. */
  soql<T = Record<string, unknown>>(query: string): Promise<T[]>;
}

export interface SaveGuard {
  /** Find the records this act made: by the exact unique name this run gave them, made by `by`, since `since`. */
  find(l: SaveLookup): Promise<FoundRecord[]>;
  /** What a person should look for when the lookup itself failed: the unique name, said in the warning. */
  lookFor: string;
  /**
   * Positive evidence, in words, that the org refused the save (the page's own refusal still on screen); null when
   * the page shows none. Read once, as soon as the body has failed by itself, without any act on the page; used only
   * when the lookups found nothing. Without it, a failed save whose lookups found nothing is unresolved, not clean: a
   * local timeout proves neither that the server rolled back nor that it finished (2026-12-03).
   */
  rejected?: () => Promise<string | null>;
}

/** How far before the press a lookup reaches, for the difference between this machine's clock and the org's. */
export const SAVE_CLOCK_SLACK_MS = 60_000;
/** The most one lookup after a failed save may take; it never takes more than what is left of the window. */
export const RECOVERY_LIMIT_MS = 60_000;
/**
 * The whole reconciliation after a failed save: lookups and the pauses between them, each lookup bounded by what is
 * left of it. Closing the browser does not cancel a transaction the server already has, and a lookup that found
 * nothing is no proof that it ended (2026-12-03).
 *
 * The budgets fit inside each other (2026-12-03, after a reconciliation outlived the settlement): a reconciliation
 * starts at the failure or the stop, which is before `finish` begins to settle, and lasts at most this window (the
 * read of the page's evidence runs beside the first lookup, `EVIDENCE_LIMIT_MS`); the settlement waits
 * `SETTLE_LIMIT_MS`, longer than both. One that is still running at the settlement's limit all the same (a ledger
 * write that hangs) is an open obligation, and the cleanup line reads INCOMPLETE.
 */
export const RECONCILE_WINDOW_MS = 60_000;
/** The pause between two such lookups (a lookup is made at once when the save's body ends). */
export const RECONCILE_EVERY_MS = 5_000;
/** How long the read of the page's evidence of a refusal (`SaveGuard.rejected`) may take. */
export const EVIDENCE_LIMIT_MS = 5_000;
/** How long `finish` waits for a recovery or a nested run still under way before it cleans up all the same. */
export const SETTLE_LIMIT_MS = 90_000;
/** How long `finish` waits for the browser to close before it goes on to the cleanup all the same. */
export const CLOSE_LIMIT_MS = 45_000;

/** A Date as SOQL writes a datetime literal: no quotes, no milliseconds. */
export const soqlDateTime = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** A string as it may stand between single quotes in SOQL. */
export const soqlString = (s: string): string => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

/** What `guardedSave` needs of a run: `Run` is one; a unit test hands in a fake. */
export interface SaveHost {
  /** When the act that saves was pressed inside this save; undefined while nothing was pressed. */
  pressedAt(): Date | undefined;
  lookup(since: Date): SaveLookup;
  isLedgered(sobject: string, id: string): boolean;
  /** Ledger one record, the same way `created` does. */
  record(r: FoundRecord): Promise<void>;
  log(line: string): void;
  /** The lookup failed: records may be left. The run's cleanup line then reads INCOMPLETE (exit code 4). */
  unrecovered(note: string): void;
}

const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 200);

function withLimit<T>(p: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(why)), ms);
    timer.unref?.();
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

/** Timing of `guardedSave`; a unit test passes short ones. */
export interface SaveTiming {
  /** One lookup may take this long (`RECOVERY_LIMIT_MS`). */
  lookupMs?: number;
  /** How long lookups are repeated while the save may still commit (`RECONCILE_WINDOW_MS`). */
  windowMs?: number;
  /** The pause between two lookups (`RECONCILE_EVERY_MS`). */
  everyMs?: number;
  /** How long the read of the page's evidence may take (`EVIDENCE_LIMIT_MS`). */
  evidenceMs?: number;
  /** Rejects when the run is stopped: the body is raced against it, and a stop does not wait for the body. */
  interrupted?: Promise<never>;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const secsOf = (ms: number): string => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;

/** What a person looks for after a failed save: the guard's words, the creator and the moment, as the lookup asks. */
export const lookForOf = (lookFor: string, l: Pick<SaveLookup, "by" | "sinceSoql">): string => `${lookFor}, created by ${l.by ?? "the browser's user"} since ${l.sinceSoql}`;

/**
 * The body of `run.saving`, apart from the run so that it can be tested. On success it returns what the body returned
 * and `find` is never called. When the body throws after the act was pressed, or the run is stopped while it runs
 * (`interrupted`), the act's records are reconciled with the ledger: `find` looks them up, and what it returns that is
 * not ledgered yet is ledgered; then the body's own error (or the stop) comes out. A body that throws before anything
 * was pressed made nothing: its error comes out and nothing is looked up.
 *
 * The reconciliation, since 2026-12-03 (an outside review reproduced a save that committed after the one lookup there
 * was, and a body that recorded after the run had been cleaned up): the body is tracked apart from the race, and the
 * lookup is repeated every `everyMs`, and at once when the body ends, until a lookup made after the body ended found
 * the act's records (a commit is all or nothing: what the act saved is then in the ledger), or `windowMs` has passed.
 * Each lookup gets what is left of the window, at most `lookupMs`, so the reconciliation never outlasts the window.
 * Then:
 *   - records were found: recovered, the run stays clean;
 *   - nothing was found, the body failed by itself, and the guard's `rejected` gave the page's evidence that the org
 *     refused the save: nothing was saved, clean;
 *   - nothing was found and no such evidence: unresolved, INCOMPLETE (`unrecovered`), with what to look for; a lookup
 *     that found nothing is no proof (2026-12-03: this case was called clean until then);
 *   - the run was stopped, while the body ran or during the reconciliation, and nothing was found: the closed browser
 *     ended the body, not the transaction, and no page is left to read: INCOMPLETE, with what to look for;
 *   - the body had not ended by then: it may still create or record: INCOMPLETE, with what to look for;
 *   - a lookup failed or did not answer in time: INCOMPLETE, with what to look for.
 */
export async function guardedSave<T>(host: SaveHost, what: string, guard: SaveGuard, body: () => Promise<T>, o: SaveTiming = {}): Promise<T> {
  const lookupMs = o.lookupMs ?? RECOVERY_LIMIT_MS;
  const windowMs = o.windowMs ?? RECONCILE_WINDOW_MS;
  const everyMs = o.everyMs ?? RECONCILE_EVERY_MS;
  const evidenceMs = o.evidenceMs ?? EVIDENCE_LIMIT_MS;
  let ended = false;
  let original: Promise<T>;
  try {
    original = body();
  } catch (e) {
    original = Promise.reject(e);
  }
  // Attached before the race, so that `ended` is already true when the body's own failure reaches the catch below.
  const bodyEnd = original.then(
    () => void (ended = true),
    () => void (ended = true),
  );
  // The stop's own error, to tell "the stop won the race" from "the body failed by itself".
  let stopError: unknown;
  o.interrupted?.catch((e: unknown) => void (stopError = e));
  try {
    return await (o.interrupted ? Promise.race([original, o.interrupted]) : original);
  } catch (e) {
    const pressed = host.pressedAt();
    if (!pressed) throw e;
    const since = new Date(pressed.getTime() - SAVE_CLOCK_SLACK_MS);
    const lookup = host.lookup(since);
    const how = lookForOf(guard.lookFor, lookup);
    const started = Date.now();
    const deadline = started + windowMs;
    // The page's evidence of a refusal is read at once, while the page the body failed on is still there, and only
    // when the body failed by itself: after a stop the browser is being closed. It is used only if nothing is found.
    const evidence: Promise<string | null> =
      ended && stopError === undefined && guard.rejected
        ? withLimit(Promise.resolve().then(guard.rejected), evidenceMs, "the page was not read in time").catch(() => null)
        : Promise.resolve(null);
    const seen = new Set<string>();
    let recovered = 0;
    let already = 0;
    let lookups = 0;
    let foundAny = false;
    try {
      for (;;) {
        const afterEnd = ended;
        // What is left of the window, not a fresh `lookupMs`: a slow lookup after another one must not carry the
        // reconciliation past the settlement (2026-12-03).
        const left = Math.max(0, deadline - Date.now());
        const limit = Math.min(lookupMs, left);
        const found = await withLimit(guard.find(lookup), limit, `the lookup did not answer within ${secsOf(limit)}${limit < lookupMs ? `, what was left of the ${secsOf(windowMs)} reconciliation` : ""}`);
        lookups++;
        for (const r of found) {
          const key = `${r.sobject}|${r.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (host.isLedgered(r.sobject, r.id)) {
            already++;
            continue;
          }
          await host.record(r);
          recovered++;
        }
        if (found.length) foundAny = true;
        // A commit is all or nothing: found after the body ended, what the act saved is all there.
        if (afterEnd && found.length) break;
        if (Date.now() >= deadline) break;
        const wait = pause(Math.min(everyMs, deadline - Date.now()));
        await (ended ? wait : Promise.race([wait, bodyEnd]));
        if (Date.now() >= deadline) break;
      }
    } catch (fe) {
      host.unrecovered(`${what}: ${how}`);
      host.log(`RECORDS MAY BE LEFT IN THE ORG: ${what} failed after the save was pressed (${firstLine(e)}), and looking up its records failed too (${firstLine(fe)})${recovered ? ` after ${recovered} record(s) were recovered into the ledger` : ""}. Look for ${how}; delete them by Id`);
      throw e;
    }
    const took = secsOf(Date.now() - started);
    const counted = `${recovered} record(s) recovered into the ledger by looking up ${how}${already ? `; ${already} were ledgered already` : ""}${lookups > 1 ? ` (${lookups} lookups over ${took})` : ""}`;
    const refused = foundAny ? null : await evidence;
    // Read at the decision, not when the reconciliation began: a stop that arrives during it counts too (2026-12-03).
    const stopped = stopError !== undefined;
    if (!ended) {
      host.unrecovered(`${what}: still under way ${took} after the act failed; look for ${how}`);
      host.log(`RECORDS MAY BE LEFT IN THE ORG: ${what} failed after the save was pressed (${firstLine(e)}) and was still under way ${took} later, so it may yet create records no ledger holds: ${counted}. Look for ${how}; delete them by Id`);
    } else if (foundAny) {
      host.log(`${what} failed after the save was pressed (${firstLine(e)}): ${counted}. Cleanup deletes them by ledger Id`);
    } else if (stopped) {
      host.unrecovered(`${what}: stopped while saving, nothing found in ${lookups} lookup(s) over ${took}, which does not prove nothing was saved; look for ${how}`);
      host.log(`RECORDS MAY BE LEFT IN THE ORG: ${what} was stopped after the save was pressed (${firstLine(e)}), and ${lookups} lookup(s) over ${took} found nothing. Closing the browser does not cancel a save the server already has: look for ${how}; delete them by Id`);
    } else if (refused) {
      host.log(`${what} failed after the save was pressed (${firstLine(e)}); ${lookups} lookup(s) over ${took} found nothing and the org refused the save: ${refused}. Nothing to delete`);
    } else {
      // Not "the cleanup failed": nothing is known to be left, and nothing is known to be absent.
      host.unrecovered(`${what}: not confirmed that nothing was saved (nothing found, and the page showed no refusal); look for ${how}`);
      host.log(`SAVE NOT CONFIRMED EITHER WAY: ${what} failed after the save was pressed (${firstLine(e)}); ${lookups} lookup(s) over ${took} found nothing by ${how}, and the page showed no refusal. If it was saved, look for those; delete them by Id`);
    }
    throw e;
  }
}

/**
 * A save as the run makes it (`Run.saving`): `guardedSave`, with the save an obligation of the run's end, by its
 * identity, until both its body has ended and its reconciliation has finished (2026-12-03). The race inside may be
 * lost to a stop while the body goes on, and a reconciliation may go on after the body ended: the end does not call
 * the run clean before both are done, and what is still open at the cleanup boundary is INCOMPLETE.
 */
export function trackedSave<T>(end: RunEnd, host: SaveHost, what: string, guard: SaveGuard, body: () => Promise<T>, o: SaveTiming = {}): Promise<T> {
  const open: OpenSave = { what, lookFor: guard.lookFor };
  const tracked: SaveHost = {
    ...host,
    lookup: (since) => {
      const l = host.lookup(since);
      open.lookFor = lookForOf(guard.lookFor, l);
      return l;
    },
    unrecovered: (note) => {
      open.said = true;
      host.unrecovered(note);
    },
  };
  let bodyRan: Promise<unknown> = Promise.resolve();
  const p = guardedSave(tracked, what, guard, () => (bodyRan = body()), o);
  end.obligation(open, Promise.allSettled([p, bodyRan]));
  return p;
}

/** A save not yet resolved: what it is, and what a person looks for if it is left. */
export interface OpenSave {
  what: string;
  lookFor: string;
  /** Its reconciliation has already said, in the cleanup line, what to look for: it is not said twice. */
  said?: boolean;
}

/**
 * What a run's end waits for, and the moment after which nothing more may be ledgered (2026-12-03). Saves, lookups
 * after a failed save and nested runs are tracked; `settle` waits for them, bounded, says which saves are not
 * resolved, and closes the gate: from then on `assertOpen` refuses, so that a body that reaches `created` late does
 * not append to a ledger that is being or has been finalized (every reader of the ledger skips a finalized run's
 * records, so nothing would ever delete it).
 */
export class RunEnd {
  private readonly pending = new Set<Promise<unknown>>();
  private readonly saves = new Set<OpenSave>();
  private began = false;

  /** Something the end waits for (a lookup, a nested run, a save); dropped once it settles. */
  track(p: Promise<unknown>): void {
    const t = p.then(
      () => undefined,
      () => undefined,
    );
    this.pending.add(t);
    void t.then(() => this.pending.delete(t));
  }

  /**
   * A save is an obligation of the run, by its identity, until `done` settles: its body has ended AND the
   * reconciliation of its records has finished. Until 2026-12-03 it was dropped when the body ended, and a lookup that
   * went on past the settlement left the run called clean.
   */
  obligation(save: OpenSave, done: Promise<unknown>): void {
    this.saves.add(save);
    this.track(done.finally(() => this.saves.delete(save)));
  }

  get cleanupBegan(): boolean {
    return this.began;
  }

  /**
   * Wait for what is under way, at most `limitMs`; then close the gate. `late`: something was still under way at the
   * limit. `openSaves`: the saves not resolved then (a body or a reconciliation still under way).
   */
  async settle(limitMs: number): Promise<{ late: boolean; openSaves: OpenSave[] }> {
    const until = Date.now() + limitMs;
    let late = false;
    // Again while something is left: what settles may have started something more (a lookup after a failed save).
    while (this.pending.size) {
      const left = until - Date.now();
      if (left <= 0) {
        late = true;
        break;
      }
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<"late">((r) => {
        timer = setTimeout(() => r("late"), left);
        timer.unref?.();
      });
      const how = await Promise.race([Promise.allSettled([...this.pending]).then(() => "ok" as const), limit]);
      clearTimeout(timer);
      if (how === "late") {
        late = true;
        break;
      }
      // Let the `delete` of what just settled run before the size is read again.
      await Promise.resolve();
    }
    this.began = true;
    return { late, openSaves: [...this.saves.values()] };
  }

  /** Throws once the cleanup has begun: the record would go to a ledger that is being, or has been, finalized. */
  assertOpen(sobject: string, id: string): void {
    if (this.began) throw new Error(`${sobject} ${id} was reported after the run's cleanup had begun: it is in no ledger, so no cleanup deletes it. Delete it by Id`);
  }
}

/** How a run that an action starts under the test's run is told the test's run was stopped. Shaped as the engine asks it. */
export interface NestedStop {
  reason(): string | null;
  signal: AbortSignal;
}

/** Runs started under the test's run, registered before they start; what they are still doing, for `finish` to wait on. */
export class NestedRuns {
  private ids: string[] = [];
  private open = new Set<string>();
  get runIds(): readonly string[] {
    return this.ids;
  }
  /** Settled: the nested run's body has returned or thrown (it no longer creates anything). */
  settled(runId: string): boolean {
    return this.ids.includes(runId) && !this.open.has(runId);
  }
  register(runId: string): void {
    if (!this.ids.includes(runId)) this.ids.push(runId);
  }
  /** Register first, then start: whatever the body does next, its id is already among the cleanup's targets. */
  start<T>(runId: string, body: () => Promise<T>): Promise<T> {
    this.register(runId);
    this.open.add(runId);
    let p: Promise<T>;
    try {
      p = body();
    } catch (e) {
      p = Promise.reject(e);
    }
    return p.finally(() => this.open.delete(runId));
  }
}

/** The test's own run as the cleanup plan sees it: its id, and the records its write session holds in no ledger line. */
export interface OwnRun {
  runId: string;
  /** `WriteSession.unrecorded`: created, but its ledger line could not be written. Only `cleanupRun` reports them. */
  unrecorded: number;
}

/**
 * Which runs the cleanup acts on (2026-12-03, after an outside review: "no readable created line" was taken for
 * "nothing was created"):
 *   - `targets`: the test's own run unless it is known to hold nothing (no created line, no adoption rule, and no
 *     record its write session could not ledger, which only `cleanupRun` reports), and each nested run whose ledger
 *     holds a created record or an adoption rule;
 *   - `empty`: the own run known to hold nothing, and a nested run that ENDED and recorded nothing (the engine failed
 *     before it created anything, or cleaned up after itself): nothing to delete, never a reason for an incomplete
 *     cleanup;
 *   - `unproven`: a nested run that has not ended and whose ledger shows nothing yet: no evidence that it created
 *     nothing (it may still record). It is not finalized, and the cleanup is incomplete.
 */
export function planCleanup(file: string, own: OwnRun | undefined, nested: readonly string[], ended: (runId: string) => boolean = () => true): { targets: string[]; empty: string[]; unproven: string[] } {
  const targets: string[] = [];
  const empty: string[] = [];
  const unproven: string[] = [];
  const holds = (runId: string) => cleanupOrder(file, runId).length > 0 || adoptionsOf(file, runId).length > 0;
  if (own) (holds(own.runId) || own.unrecorded > 0 ? targets : empty).push(own.runId);
  for (const runId of nested) {
    if (targets.includes(runId) || empty.includes(runId) || unproven.includes(runId)) continue;
    (holds(runId) ? targets : ended(runId) ? empty : unproven).push(runId);
  }
  return { targets, empty, unproven };
}

/** What `cleanupRuns` needs of a run: `Run` gives its own; a unit test a ledger file and a fake org. */
export interface CleanupInput {
  /** The ledger file of the org. */
  file: string;
  org: string;
  /** The org's config as `npm run cleanup` takes it, for the command a person runs later. */
  orgConfig: string;
  /** The test's own run, when its ledger was opened. */
  own: OwnRun | undefined;
  nested: Pick<NestedRuns, "runIds" | "settled">;
  keep: boolean;
  /** The write session that deletes one run's records: the own run's own; a new one over the ledger for a nested run. */
  session(runId: string): Promise<WriteSession>;
  log(line: string): void;
}

/**
 * The cleanup of a run and of the runs nested under it, by ledger Id; returns the cleanup line. A run is finalized
 * only when everything it owes is known to be resolved (2026-12-03, after an outside review reproduced each case):
 *   - adoption rules are carried out: every run is cleaned as the run cleaning up after itself (`adoptions: []`), so
 *     the rules its ledger holds are looked up before their parents are deleted. Until then a run selected for its
 *     rule was finalized with "deleted 0 record(s)" and the rule never carried out. A rule the engine held only in
 *     memory (its ledger line was refused) is not visible here: see the engine's own warning;
 *   - a nested run is finalized only if it had ended BEFORE its records were read for deletion. One still running
 *     then has what is there deleted, keeps its trail, and the line is INCOMPLETE with the command that deletes the
 *     rest later. Until then a run that recorded and ended between the read and the finalize lost that record's line.
 */
export async function cleanupRuns(c: CleanupInput): Promise<string> {
  const ended = (runId: string) => c.nested.settled(runId);
  const command = (runId: string) => `npm run cleanup -- ${c.orgConfig} --run ${runId}`;
  const { targets, empty, unproven } = planCleanup(c.file, c.own, c.nested.runIds, ended);
  if (c.own && !targets.includes(c.own.runId)) new RecoveryLedger(c.file, c.own.runId, c.org).finalize();
  for (const runId of empty) {
    if (runId === c.own?.runId) continue;
    c.log(`nested run ${runId} ended and recorded no record in the ledger: nothing of it to delete`);
    // A trail with no record (an identity line, a "kept" marker) is closed, so that `npm run cleanup` does not list
    // it as kept. `empty` holds only nested runs that have ended (`planCleanup`).
    if (readLines(c.file).some((l) => l.runId === runId)) new RecoveryLedger(c.file, runId, c.org).finalize({ evenIfRetained: true });
  }
  const left: string[] = unproven.map((runId) => `${runId}: the nested run had not ended when the cleanup began and its ledger shows no record yet, which does not prove it created nothing (its trail is kept; later: ${command(runId)})`);
  for (const runId of unproven) c.log(`nested run ${runId} had not ended when the cleanup began: what it records later is not deleted by this run`);
  const incomplete = () => `INCOMPLETE — ${left.join(" | ")} (the ledger keeps the Ids)`;
  if (!targets.length) return left.length ? incomplete() : "nothing was created";
  if (c.keep) {
    // Each run that holds records is marked kept, a nested one too when it ended before it could say so itself
    // (the engine marks its own on `keep`): an open trail would be taken by `npm run cleanup -- … --all`.
    const kept = retainedRuns(c.file);
    for (const runId of targets) if (!kept.has(runId)) new RecoveryLedger(c.file, runId, c.org).retain("keep: records left in the org for inspection");
    const keptNote = `kept on request — delete with: npm run cleanup -- ${c.orgConfig} --run <id> for ${targets.join(", ")}`;
    return left.length ? `${incomplete()} · ${keptNote}` : keptNote;
  }
  let deleted = 0;
  for (const runId of targets) {
    // Read BEFORE `cleanupRun` reads the ledger: a nested run that ends after that read may have recorded after it.
    const endedBefore = runId === c.own?.runId || ended(runId);
    try {
      const summary = await cleanupRun(await c.session(runId), runId, { adoptions: [] });
      deleted += summary.deleted.length + summary.alreadyGone.length;
      if (!endedBefore) {
        c.log(`nested run ${runId} was still running when its records were read for deletion: what it recorded after that is not deleted by this run`);
        left.push(`${runId}: the nested run was still running when its records were read for deletion; what it recorded after that is not deleted (its trail is kept; later: ${command(runId)})`);
        continue;
      }
      new RecoveryLedger(c.file, runId, c.org).finalize({ evenIfRetained: true });
    } catch (e) {
      left.push(`${runId}: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`);
    }
  }
  return left.length ? incomplete() : `deleted ${deleted} record(s) by ledger Id`;
}

/**
 * Wait for what is under way (`RunEnd.settle`, at most `limitMs`), then put every save not resolved by then into
 * `unrecovered`: a body or a reconciliation still running at the cleanup boundary is INCOMPLETE, with what to look
 * for, whatever it finds later (2026-12-03).
 */
export async function settleRun(end: RunEnd, limitMs: number, unrecovered: string[], log: (line: string) => void): Promise<void> {
  const { late, openSaves } = await end.settle(limitMs);
  if (late) log(`a record lookup, a save or a nested run was still under way ${secsOf(limitMs)} after the end began: the cleanup goes on without it, and what it records later is not deleted by this run`);
  for (const s of openSaves) {
    if (s.said) continue;
    s.said = true;
    unrecovered.push(`${s.what}: its save or the lookup of its records was still under way when the cleanup began; look for ${s.lookFor}`);
  }
}

/**
 * The warning for an INCOMPLETE cleanup line. A save not confirmed either way is not a cleanup that failed: the
 * ledger's own cleanup may have finished, and the warning says where to look instead (2026-12-03).
 */
export const cleanupWarning = (line: string, outsideLedger: boolean, command: string): string =>
  outsideLedger
    ? `RECORDS MAY BE LEFT IN THE ORG: ${line}. What no ledger holds is found by the names above and deleted by Id; what a ledger holds: ${command}`
    : `CLEANUP DID NOT FINISH — records of this run may be left in the org: ${line}. Delete them with: ${command}`;

/** The cleanup line: the ledger's own cleanup, preceded by what no ledger holds when anything is unresolved. */
export const closingLine = (unrecovered: readonly string[], note: string): string =>
  unrecovered.length ? `INCOMPLETE — not in the ledger, look for: ${unrecovered.join(" | ")} · ${note}` : note;

/**
 * The end of a run between the browser's close and the report: settle, clean up, and the cleanup line (2026-12-03).
 * One function, so that a test reaches the same decision `finish` makes, from a save under way to the exit code.
 */
export async function endOfRun(o: { end: RunEnd; settleMs: number; unrecovered: string[]; log: (line: string) => void; cleanup: () => Promise<string> }): Promise<string> {
  // What a failed save is still looking up, a save's body and a nested run still ending, are in the ledger before it
  // is read; after this `created` refuses.
  await settleRun(o.end, o.settleMs, o.unrecovered, o.log);
  const note = await o.cleanup().catch((e: unknown) => `cleanup failed: ${(e as Error).message}`);
  // A failed save whose records could not be looked up left records no ledger holds: the run did not clean up after
  // itself, whatever the ledger's own cleanup did.
  return closingLine(o.unrecovered, note);
}

/** What `browserIdentityOf` reads of an opened access (`openAs`). */
export interface OpenedIdentity {
  identity: { personaId: string; verified: true; username: string } | { personaId: string; verified: false };
  creds: { username?: string };
  strategy: unknown;
}

/**
 * Who the run's browser must be (2026-12-03): the user the run resolved for this access, and the org's Id from its
 * config. The user is the one the org answered with when the access was opened; when that check was inert (the org
 * config names no username), the persona's username for a Login As, else the username the CLI gave with the token at
 * that moment. Undefined when neither a user nor an org Id is known.
 */
export function browserIdentityOf(access: OpenedIdentity, orgId: string | undefined): PageSessionOptions["identity"] {
  const username = access.identity.verified
    ? access.identity.username
    : access.strategy instanceof LoginAsAuth
      ? access.strategy.personaUsername
      : access.creds.username;
  if (!username && !orgId) return undefined;
  return { personaId: access.identity.personaId, ...(username ? { username } : {}), ...(orgId ? { orgId } : {}) };
}

/**
 * A deep copy of a value that is not judged by a required assertion; a value that cannot be copied is kept as it is
 * (a check of a test without required assertions takes any value, as before).
 */
const kept = <T>(v: T): T => {
  try {
    return structuredClone(v);
  } catch {
    return v;
  }
};

/**
 * A deep copy of what a required assertion is judged from (the plan, the inputs, the kept evidence, a required check's
 * values). Fail closed (review round 3, 2026-12-04): a value that cannot be copied (a function, a page object) would
 * stay shared with the script, so it is refused with what it is.
 */
const plain = <T>(v: T, what: string): T => {
  try {
    return structuredClone(v);
  } catch (e) {
    throw new Error(`${what} must be plain data (values, lists and objects of them): it cannot be copied (${String((e as Error).message ?? e).split("\n")[0]!.slice(0, 120)})`);
  }
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "x";
const show = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "—" : JSON.stringify(v));

/**
 * A check's value as its row's text: a structured value goes through the redactor first (`forDisk`), so that a
 * key-based rule sees its keys (2026-12-03: `{ access_token: … }` was turned into text first, and the secret survived
 * into the report's row). An ordinary value reads exactly as before; the comparison is made on the original values.
 */
export const checkText = (v: unknown): string => show(v !== null && typeof v === "object" ? forDisk(v) : v);
const strip = <T>(o: T): T => {
  if (o && typeof o === "object") {
    delete (o as Record<string, unknown>)["attributes"];
    for (const v of Object.values(o)) strip(v);
  }
  return o;
};

export class Run {
  readonly id: string;
  readonly dir: string;
  readonly startedAt = new Date();
  readonly params: Record<string, string>;
  /** The operator's API connection: reads for evidence are made as the operator, whoever the browser is. */
  conn!: OrgConnection;
  profile!: OrgProfile;

  private readonly short = runShortId();
  private readonly paths: EngagementPaths;
  private ports: EngagementPorts | undefined;
  private steps: (ReportStep & { door: Door })[] = [];
  private current: (ReportStep & { door: Door }) | undefined;
  /** `raw`: the values as judged, for the required assertions (§11.4b); never written, the row's text is. */
  private checks: (CheckRow & { ac?: string; missing?: boolean; raw?: { expected: unknown; actual: unknown; from?: string } })[] = [];
  /** `data`: the org's answer as it came, for the required assertions' evidence; the file holds it redacted. */
  private queries: { name: string; query: string; rows: number; file: string; data: Record<string, unknown>[] }[] = [];
  private shotNo = 0;
  private session: PageSession | undefined;
  private calls: ServerCalls | undefined;
  private writes: WriteSession | undefined;
  private ledger: RecoveryLedger | undefined;
  private lease: RunLease | undefined;
  private operator: Awaited<ReturnType<typeof openAs>> | undefined;
  /** Runs an action started under this one (the engine's quote flow): their records are under their own ids. */
  private readonly nestedRuns = new NestedRuns();
  /** Records in this run's ledger, `sobject|id`: a lookup after a failed save does not ledger one twice. */
  private readonly ledgered = new Set<string>();
  /** The save under way (`saving`) and when its act was pressed (`click`). */
  private save: { what: string; pressedAt?: Date } | undefined;
  /**
   * Lookups after a failed save, nested runs and the bodies of saves still under way: `finish` waits for them before
   * it cleans up, and after that `created` refuses (`RunEnd`).
   */
  private readonly end = new RunEnd();
  /** Failed saves whose records could not be looked up: records may be left, and the cleanup line says so. */
  private readonly unrecovered: string[] = [];
  /** Aborted by `interrupt`: a nested run is told through it that this run was stopped. */
  private readonly stopController = new AbortController();
  private error: string | undefined;
  private cleanupNote = "nothing was created";
  private pointers = new Map<string, { step: number; screenshot?: string; queries?: string[] }>();
  /** Objects this run created that the manifest's `writes` does not name. */
  private undeclared = new Set<string>();
  private found: { title: string; text: string; kind: FindingKind; ac?: string; link?: string }[] = [];
  private untested: { what: string; why: string }[] = [];
  /** When the video started, to say where in it each step is. */
  private videoStart: number | undefined;
  private testData: [string, string][] = [];
  private acResults = new Map<string, string>();
  private browserUser: string | undefined;
  /** The signal that stopped the run from outside, once one has (`interrupt`). */
  private stopSignal: StopSignal | undefined;
  private rejectStop: (e: Error) => void = () => {};
  /**
   * Rejects when the run is stopped by a signal. `test` races the script against it, so a script that is awaiting
   * something that will not end soon (a query, a wait) is left where it stands and the run goes on to `finish`.
   */
  readonly interrupted: Promise<never> = new Promise<never>((_, reject) => (this.rejectStop = reject));
  private finishing = false;
  /** After the `done` line nothing more is written: a script left behind by a stop may still be running. */
  private closed = false;
  private closing: Promise<string | undefined> | undefined;
  /**
   * What the run was given (2026-12-04, docs/REDESIGN.md §11.2): the sample or the values of its own, the door of each
   * stage, the hash. Null for a test that declares no inputs, which is every test written before.
   */
  private readonly ownInputs: RunInputs | null;
  /**
   * What is judged by the required assertions, taken when the run begins and never handed out (review round 2,
   * 2026-12-04): the declaration of the manifest, which the script can reach as `run.manifest`, and whether it
   * declares inputs. Every getter below hands out a copy; the run judges from its own.
   */
  private readonly requiredDecl: TestManifest["required"];
  private readonly inputsDecl: TestManifest["inputs"];
  /** The plan the script recorded (`recordPlan`); null until then, and for a test that makes none. */
  private planned: Plan | null = null;
  /** The observations the script recorded (`observe`), in order. */
  private readonly observed: Observation[] = [];
  /** The run is not a result by its required assertions (§11.4b): the banner says so. */
  private notResult = false;
  /** Where this run's recovery record is (`recovery/<org>/runs/<run id>.json`), once written. */
  private recoveryFile: string | undefined;

  constructor(
    readonly manifest: TestManifest,
    private readonly testDir: string,
    readonly options: {
      org: string;
      persona?: string;
      keep: boolean;
      headed: boolean;
      params: Record<string, string>;
      signedIn?: () => void;
      inputs?: RunInputs | null;
      /** Where run folders, ledgers and recovery records go; the engagement's own folder unless a unit test names another. */
      dataRoot?: string;
    },
  ) {
    this.paths = engagementPaths(options.dataRoot ?? ENGAGEMENT_ROOT);
    this.id = stampId(this.startedAt, this.short);
    this.dir = this.paths.reportDir(this.id);
    this.params = options.params;
    this.ownInputs = plain(options.inputs ?? null, "the run's inputs");
    this.requiredDecl = kept(manifest.required);
    this.inputsDecl = kept(manifest.inputs);
    for (const d of ["frames", "video", "soql"]) mkdirSync(join(this.dir, d), { recursive: true });
    // What the run was given, before its first act; only a run of a test that declares inputs has the file.
    if (this.ownInputs) writeJsonAtomic(join(this.dir, "inputs.json"), forDisk({ ...this.ownInputs, line: this.inputsDecl ? inputsLine(this.inputsDecl, this.ownInputs) : null }));
    // Nobody may be racing it (a live session never is): its rejection is not an error of its own.
    this.interrupted.catch(() => {});
  }

  // ── the recovery record (2026-12-04, docs/REDESIGN.md §11.3) ──
  //
  // At its start a run writes what a recoverer would need if the process were killed without its end (SIGKILL, a
  // closed terminal): its pid and the process's start time, its ledger, the runs nested under it as they are learned.
  // Apart from the slot file, which any reader deletes once the process is dead. Removed when the run has written its
  // report: a record left behind is a run that ended without one. Nothing reads it yet (the recoverer is step B6).

  private writeRecovery(): void {
    try {
      const org = this.profile?.org ?? this.options.org;
      this.recoveryFile ??= join(this.paths.recoveryDir(org), "runs", `${this.id}.json`);
      writeJsonAtomic(this.recoveryFile, {
        runId: this.id,
        test: this.manifest.id,
        org,
        pid: process.pid,
        start: processStart(process.pid),
        startedAt: this.startedAt.toISOString(),
        dir: this.dir,
        ledger: this.paths.ledgerFile(org),
        nested: [...this.nestedRuns.runIds],
      });
    } catch (e) {
      // A record that could not be written takes nothing from the run itself; the run says so and goes on.
      this.log(`the recovery record of this run could not be written: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`);
    }
  }

  private dropRecovery(): void {
    if (this.recoveryFile) rmSync(this.recoveryFile, { force: true });
  }

  // ── inputs, plan, observations (2026-12-04, docs/REDESIGN.md §11.2) ──

  /**
   * The plan of this run (kit/plan.ts `planRun`, then `applyLive`), recorded before the first act: `plan.json` in the
   * run folder; its INFO lines go to the progress stream. The required assertions read their `plan:<path>` values and
   * the run's input class from it. Once per run.
   */
  recordPlan(plan: Plan): void {
    if (this.planned) throw new Error("the plan of this run is recorded already: one plan per run");
    // A copy of its own: the script's object may change after this, the plan the run judges by does not (review, 2026-12-04).
    const own = plain(plan, "the plan");
    this.planned = own;
    writeJsonAtomic(join(this.dir, "plan.json"), forDisk(own));
    this.emit("plan", { inputClass: own.inputClass, capture: own.capture.id, info: own.info.length });
    for (const line of own.info) this.log(`plan: ${line}`);
  }

  /** The recorded plan, as a copy: what the run judges by is its own (review round 2, 2026-12-04). */
  get plan(): Plan | null {
    return kept(this.planned);
  }

  /** What the run was given, as a copy (`RunInputs`; null for a test that declares no inputs). */
  get inputs(): RunInputs | null {
    return kept(this.ownInputs);
  }

  /**
   * What the org holds after a stage, read by query (kit/observe.ts), written to `observations/<stage>.json`. A value
   * the reader could not acquire throws `NotAcquired`: inside a step, the run takes the stopped path.
   */
  observe(o: Omit<Observation, "version"> & { version?: 1 }): Observation {
    const obs = checkedObservation(o);
    this.observed.push(obs);
    writeJsonAtomic(join(this.dir, "observations", `${obs.stage}.json`), forDisk(obs));
    this.emit("observation", { stage: obs.stage, door: obs.door, queries: obs.queries });
    // A copy: the script may use it as it likes; the evidence (`shown`) is the run's own (review round 2, 2026-12-04).
    // `observation()` made `obs` by a JSON round trip, so it is plain data already.
    return kept(obs);
  }

  /**
   * The copy of a value the required assertions may judge: fail closed (`plain`) in a test that declares them; in any
   * other test as before (`kept`: a value that cannot be copied is taken as it is). Review round 3, 2026-12-04.
   */
  private judgedCopy<T>(v: T, what: string): T {
    return this.requiredDecl?.length ? plain(v, what) : kept(v);
  }

  /** The recorded observations, as copies. */
  get observations(): readonly Observation[] {
    return kept(this.observed);
  }

  /** Why this run is not a result by its required assertions (§11.4b), or null. */
  private requiredVerdict(): string | null {
    const shown: Record<string, string | null> = {};
    const offered: Record<string, boolean> = {};
    for (const o of this.observed) {
      Object.assign(shown, o.shown ?? {});
      Object.assign(offered, o.offered ?? {});
    }
    const rows: JudgedRow[] = this.checks.map((c) => ({
      group: c.group,
      field: c.field,
      status: String(c.status),
      ...(c.ac ? { ac: c.ac } : {}),
      ...(c.missing ? { missing: true } : {}),
      ...(c.raw ? { expected: c.raw.expected, actual: c.raw.actual, ...(c.raw.from !== undefined ? { from: c.raw.from } : {}) } : {}),
    }));
    // Only the run's own copies: the declaration as the run began, the inputs, the plan, the kept answers and shown values.
    return judgeRequired(this.requiredDecl, {
      rows,
      queries: this.queries.map((q) => ({ name: q.name, rows: q.data })),
      plan: this.planned,
      shown,
      offered,
      door: this.ownInputs?.runDoor ?? null,
      inputClass: this.planned?.inputClass ?? null,
      hasInputs: !!this.inputsDecl,
      linesDoor: this.ownInputs?.door["lines"] ?? null,
    });
  }

  // ── events: one JSON object per line on stdout, which is what the dashboard and the runner read ──

  private emit(ev: string, data: Record<string, unknown> = {}): void {
    if (this.closed) return;
    // Redacted here, once, for both places it goes (`eventLine`).
    const line = eventLine(ev, data);
    process.stdout.write(line + "\n");
    appendFileSync(join(this.dir, "steps.jsonl"), line + "\n");
  }

  // ── a stop from outside (2026-12-03) ──

  /** The signal that stopped this run; undefined when nothing did. */
  /** How the stop reads in the banner: "by a signal (SIGTERM)", or what the caller of `interrupt` said it was. */
  private stopBy = "";

  get stoppedBy(): StopSignal | undefined {
    return this.stopSignal;
  }

  /**
   * Stop the run where it stands: say so, mark the step under way as failed, close the browser (the Playwright call
   * the script is awaiting then throws) and reject `interrupted` (whatever else it awaits is left behind). The run
   * then ends as every run does: `fail`, `finish` (report with its RUN STOPPED banner, cleanup by ledger). A run that is
   * already finishing finishes as it was.
   */
  interrupt(sig: StopSignal, o: { why?: string; by?: string } = {}): void {
    if (this.stopSignal || this.finishing) return;
    this.stopSignal = sig;
    this.stopBy = o.by ?? `by a signal (${sig})`;
    // The script left behind may still reject (a closed page, a query that comes back); that must not end the
    // process in the middle of the cleanup.
    process.on("unhandledRejection", (e) => this.log(`after the stop: ${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 200)}`));
    // A stop that is not a signal (a live session's own stop command while an act runs) says what it was, so the
    // report's banner and the step's error read truthfully.
    const why = o.why ?? `stopped by a signal (${sig}) from outside the run`;
    this.log(`${why}: the report is written and the records of the run are deleted by ledger Id, as at any end`);
    if (this.current && this.current.status === "running") {
      this.current.status = "failed";
      this.current.error = why;
    }
    this.rejectStop(new Error(why));
    // A nested run (the engine's flow) asks between its steps and stops through its own cleanup path.
    this.stopController.abort(new Error(why));
    void this.closeBrowser(false);
  }

  /** The stop, as a run started under this one asks for it (`nested`). */
  get stopControl(): NestedStop {
    return {
      reason: () => (this.stopSignal ? `the test's run was stopped by a signal (${this.stopSignal})` : null),
      signal: this.stopController.signal,
    };
  }

  /** After a stop, nothing new is started: no step, no query, no browser, no new write session. */
  private assertRunning(): void {
    if (this.stopSignal) throw new Error(`stopped by a signal (${this.stopSignal})`);
  }

  /** Close the browser once, whoever asks first (a stop, or `finish`); resolves with the raw video file. */
  private closeBrowser(clear: boolean): Promise<string | undefined> {
    const s = this.session;
    if (!s) return Promise.resolve(undefined);
    return (this.closing ??= (async () => {
      if (clear) await clearMarks(s.page).catch(() => {});
      return s.close().catch(() => undefined);
    })());
  }

  /** The command that deletes this run's records, for a person to copy when the run could not. */
  get cleanupCommand(): string {
    // One command per run: `npm run cleanup` takes one id per `--run`, and a nested run's records are under its own.
    return [this.id, ...this.nestedRuns.runIds].map((id) => `npm run cleanup -- ${ENGAGEMENT_PATH}/org/${this.profile?.org ?? this.options.org}.json --run ${id}`).join(" ; ");
  }

  /** The process is leaving without its end (a third signal, a hung end): give back the ledger's lease at least. */
  abandon(): void {
    this.lease?.release();
  }

  log(message: string): void {
    this.emit("log", { message });
  }

  // ── org ──

  async open(): Promise<void> {
    // Before the org is touched: from here on a killed process leaves a record of what to recover.
    this.writeRecovery();
    loadEnvFile();
    const config = join(this.paths.root, "org", `${this.options.org}.json`);
    if (!existsSync(config)) throw new Error(`no org config ${config}`);
    this.profile = loadOrgProfile(config);
    this.ports = await loadEngagementPorts(this.paths.root, () => {});
    const locks = processLocks(this.profile);
    // The operator is asked for by name. Asked for nobody, `openAs` falls back to the engagement policy's default
    // persona, and on an engagement whose default is a seller the "operator" connection was that seller (review, 2026-12-03).
    this.operator = await openAs(this.profile, this.ports, { loginAs: guardedLoginAs(locks, this.profile), requested: DEFAULT_PERSONA_ID });
    this.conn = this.operator.conn;
    // May this org be used at all? Asked for EVERY door, `read` included: a read-only test is still work on
    // the org, and production is never read. The write gate below is a second, separate question.
    await assertOrgUsable(this.conn, this.profile);
    const headroom = await assertApiHeadroom(this.conn);
    // A test that will create records passes the write gate and opens its ledger BEFORE its first act. A record
    // made on screen exists the moment the page saves it; checking the gate at the first `created()` was checking
    // it after the fact, and a refusal there left records in the org that no ledger held (review, 2026-12-03).
    // Every test that may write opens it, not only one that declared objects: an empty `writes` is a test that has
    // not said what it creates yet, not one that cannot create (2026-12-03). A run that then creates nothing still
    // says "nothing was created" (cleanup).
    if (this.manifest.door !== "read") await this.write();
    this.emit("start", {
      runId: this.id,
      test: this.manifest.id,
      title: this.manifest.title,
      kind: this.manifest.kind,
      door: this.manifest.door,
      org: this.profile.org,
      persona: this.persona ?? null,
      identity: this.operator.line,
      apiRemaining: headroom.remaining,
      dir: this.dir,
    });
  }

  /** The operator as the org named them; the CLI's alias when the org was not asked. */
  private get operatorName(): string | undefined {
    const who = this.operator?.identity;
    return who ? (who.verified ? who.username : who.alias) : undefined;
  }

  get persona(): string | undefined {
    // `--persona operator` runs a persona test as the connected user himself.
    return effectivePersona(this.manifest, this.options.persona);
  }

  /** Rows of a query, as the operator. */
  async soql<T = Record<string, unknown>>(query: string): Promise<T[]> {
    this.assertRunning();
    return this.kitQuery<T>(query);
  }

  /** A query the kit makes for itself, after a stop as before (a lookup after a failed save). */
  private async kitQuery<T>(query: string): Promise<T[]> {
    const r = await this.conn.query<T>(query);
    return r.records.map((x) => strip(x));
  }

  /** A query kept as evidence: the text, the time and the rows go to `soql/<n>-<name>.json` and into the report. */
  async snap<T = Record<string, unknown>>(name: string, query: string): Promise<T[]> {
    const rows = await this.soql<T>(query);
    const file = `soql/${String(this.queries.length + 1).padStart(2, "0")}-${slug(name)}.json`;
    // The file is redacted; the script gets the org's answer as it came.
    // Row by row, so that a row's own depth (relationships, sub-queries) is what the redactor's depth cap counts.
    writeJsonAtomic(join(this.dir, file), { name: redactText(name), takenUtc: new Date().toISOString(), query: redactText(query), rows: rows.map((r) => forDisk(r)) });
    // The evidence is a copy taken now: the script gets the rows to use as it likes, and changing them changes nothing
    // that is judged later (review, 2026-12-04).
    this.queries.push({ name, query, rows: rows.length, file, data: this.judgedCopy(rows as Record<string, unknown>[], `the answer of "${name}"`) });
    this.emit("query", { name, rows: rows.length, file });
    return rows;
  }

  // ── steps and checks ──

  async step<T>(name: string, fn: () => Promise<T>, o: StepOptions = {}): Promise<T> {
    this.assertRunning();
    const door = o.door ?? this.manifest.door;
    const rec: ReportStep & { door: Door } = {
      step: String(this.steps.length + 1),
      name: `${name} · ${door.toUpperCase()}`,
      status: "running",
      startedAt: Date.now(),
      durationMs: 0,
      screenshots: [],
      door,
      ...(this.videoStart ? { videoAt: (Date.now() - this.videoStart) / 1000 } : {}),
    };
    this.steps.push(rec);
    this.current = rec;
    this.emit("step", { index: rec.step, name, door, phase: "start" });
    try {
      if (o.end && (await o.end())) throw new Error("the step's end sign already holds before the step ran, so it would prove nothing");
      const out = await fn();
      if (o.end) {
        const until = Date.now() + (o.endTimeoutMs ?? 60_000);
        let held = false;
        while (!(held = await o.end()) && Date.now() < until && !this.stopSignal) await new Promise((r) => setTimeout(r, 500));
        if (!held) throw new Error(`the step's end sign did not appear within ${(o.endTimeoutMs ?? 60_000) / 1000} s`);
      }
      // A step whose work came back after a stop did not pass: the run was already ending.
      this.assertRunning();
      rec.status = "passed";
      return out;
    } catch (e) {
      // Stopped from outside: the step keeps the stop as its error (set by `interrupt`), and there is no browser to
      // take a last screenshot with.
      if (this.stopSignal) {
        rec.status = "failed";
        rec.error ??= `stopped by a signal (${this.stopSignal})`;
        throw new StepFailed(`${name}: ${rec.error}`);
      }
      rec.status = "failed";
      // Redacted where it is kept: it reaches the report, step-results.json and the `done` line.
      rec.error = redactText((e as Error).message.split("\n")[0]!).slice(0, 400);
      // A failed video ends on the failure and stays on it.
      if (this.session) {
        await this.shot(`FAILED — ${name}: ${rec.error}`.slice(0, 180)).catch(() => {});
        await this.session.page.waitForTimeout(4_000).catch(() => {});
      }
      throw new StepFailed(`${name}: ${rec.error}`);
    } finally {
      rec.durationMs = Date.now() - rec.startedAt;
      this.emit("step", { index: rec.step, name, door, phase: "end", status: rec.status, durationMs: rec.durationMs, ...(rec.error ? { error: rec.error } : {}) });
      this.current = undefined;
    }
  }

  /** One expectation, its source and what was found. Returns whether it held. */
  check(name: string, c: CheckInput): boolean {
    const ok = c.ok ?? isDeepStrictEqual(c.expected, c.actual);
    this.checks.push({
      group: c.group ?? this.current?.name ?? "Checks",
      field: name,
      expected: `${checkText(c.expected)}  ·  source: ${c.source}`,
      actual: checkText(c.actual),
      status: ok ? "PASS" : "FAIL",
      ...(c.ac ? { ac: c.ac } : {}),
      raw: { expected: this.judgedCopy(c.expected, `a value of check "${name}"`), actual: this.judgedCopy(c.actual, `a value of check "${name}"`), ...(c.from !== undefined ? { from: c.from } : {}) },
    });
    this.emit("check", { name, status: ok ? "PASS" : "FAIL", expected: c.expected, actual: c.actual, ...(c.ac ? { ac: c.ac } : {}) });
    return ok;
  }

  /**
   * "Cannot be checked" — a claim about the test as much as about the org, so it must name ONE situation and
   * say what was tried to rule out a fault in the test. An INFO row, listed first, and under Not tested.
   */
  blocked(name: string, c: { reason: string; tried: string[]; group?: string; ac?: string }): void {
    if (!c.tried.length) throw new Error(`blocked("${name}") must say what was tried before giving up`);
    this.checks.unshift({ group: c.group ?? "Could not be checked", field: name, expected: `tried: ${c.tried.join("; ")}`, actual: c.reason, status: "INFO", missing: true, ...(c.ac ? { ac: c.ac } : {}) });
    this.untested.push({ what: name, why: `could not be checked: ${c.reason}` });
    this.emit("check", { name, status: "INFO", reason: c.reason });
  }

  /** The acceptance criterion or the design leaves it open: a question for the owner. An INFO finding. */
  question(name: string, c: { question: string; observed: string; ac?: string }): void {
    this.finding(name, { kind: "INFO", text: `${c.observed} ${c.question}`, ...(c.ac ? { ac: c.ac } : {}) });
  }

  /** A part this run did not cover, and why. An INFO row, and a row of the report's Not tested section. */
  notRun(name: string, c: { why: string; group?: string; ac?: string }): void {
    this.checks.unshift({ group: c.group ?? "Not run", field: name, expected: "covered by this test", actual: c.why, status: "INFO", missing: true, ...(c.ac ? { ac: c.ac } : {}) });
    this.untested.push({ what: name, why: c.why });
    this.emit("check", { name, status: "INFO", why: c.why });
  }

  /**
   * One thing the test found, said once — however many rows showed it. FAIL: it really does not work, against an
   * expectation with an owner, and it is the org's doing (tried again the way a person would). INFO: everything
   * else. Use `check` only for an expectation with an owner; what the tester merely assumed is an INFO finding.
   */
  finding(title: string, c: { kind: FindingKind; text: string; ac?: string; step?: number; screenshot?: string; /** the earlier name of `screenshot`, still taken */ frame?: string; queries?: string[] }): void {
    if (this.found.some((f) => f.title === title)) return;
    // Its badge in the report jumps to the step that shows it: the step it is made in, or the one named by `step`
    // when the finding can only be worded later (a count over many steps). Made outside any step and with no
    // `step`, it has nowhere to lead — said out loud, because "every result carries its proof".
    const step = c.step ?? (this.current && this.current.status === "running" ? Number(this.current.step) : undefined);
    if (!step) this.log(`finding "${title}" is made outside a step and names none: it will have no link to its proof — make it inside the step that shows it, or pass { step }`);
    this.found.push({ title, text: c.text, kind: c.kind, ...(c.ac ? { ac: c.ac } : {}), ...(step ? { link: `#step-${step}` } : {}) });
    // Where its two badges lead, worked out when the report is written (the screenshot may not be taken yet):
    // `screenshot` — words of the caption of the screenshot, in that step, that shows it; `queries` — names of the kept
    // queries (run.snap) that hold the org's answer.
    const shot = c.screenshot ?? c.frame;
    if (step && (shot || c.queries?.length)) this.pointers.set(title, { step, ...(shot ? { screenshot: shot } : {}), ...(c.queries ? { queries: c.queries } : {}) });
    this.checks.push({ group: "Findings", field: title, expected: c.kind, actual: c.text, status: c.kind, ...(c.ac ? { ac: c.ac } : {}) });
    this.emit("check", { name: title, status: c.kind, finding: c.kind, text: c.text, ...(c.ac ? { ac: c.ac } : {}) });
  }

  /** A row of the report's Test Data card: the quote made, the products used, the prices seen. */
  data(label: string, value: string): void {
    this.testData.push([label, value]);
  }

  /** One sentence for the report on what was found for an acceptance criterion ("11 of 12 applied …"). */
  acResult(ac: string, text: string): void {
    this.acResults.set(ac, text);
  }

  /** One verdict per acceptance criterion named on the rows (`acVerdictsOf`). */
  acVerdicts(): Record<string, Verdict> {
    return acVerdictsOf(this.checks.map((c) => ({ status: String(c.status), ...(c.ac ? { ac: c.ac } : {}), ...(c.missing ? { missing: true } : {}) })));
  }

  // ── browser ──

  /** Playwright's page, signed in the one way (SPEC §3a) as the test's persona, with the video running. */
  async browser(o: { landing?: string } = {}): Promise<Page> {
    if (this.session) return this.session.page;
    this.assertRunning();
    const locks = processLocks(this.profile);
    const access = this.persona
      ? await openAs(this.profile, this.ports, { loginAs: guardedLoginAs(locks, this.profile), requested: this.persona })
      : this.operator!;
    // WHO the browser must be, checked by the session before every sign-in it tries, the retry after a refused token
    // included (2026-12-03: nothing was named, so nothing was checked).
    const identity = browserIdentityOf(access, this.profile.orgId);
    if (!identity) this.log("the browser's user and org are not bound: the run knows neither the username nor the org's Id to check them against");
    this.session = await openPageSession({
      auth: access.strategy,
      ...(identity ? { identity } : {}),
      videoDir: join(this.dir, "video"),
      headed: this.options.headed,
      ...(o.landing ? { landing: o.landing } : {}),
      // Before the first navigation, so the landing's own calls are seen too. A sign-in that is tried again makes
      // a new context, and its watcher replaces this one.
      onContext: (context) => {
        this.calls = watchServerCalls(context, (line) => this.log(line));
      },
    });
    // Stopped while it was signing in: the browser is closed at once, not left open for the end to find.
    if (this.stopSignal) {
      void this.closeBrowser(false);
      this.assertRunning();
    }
    this.browserUser = this.session.username;
    this.session.page.setDefaultTimeout(45_000);
    this.videoStart = Date.now();
    this.options.signedIn?.();
    // A step that opened the browser is in the video from its first screenshot.
    if (this.current && this.current.status === "running") this.current.videoAt = 0;
    this.emit("browser", { user: this.session.username ?? null, reissued: this.session.reissued });
    await this.settled();
    return this.session.page;
  }

  get page(): Page {
    if (!this.session) throw new Error("call await run.browser() first");
    return this.session.page;
  }

  /** The org's Lightning app prefix for record pages, when the org config pins one. */
  recordPath(sobject: string, id: string): string {
    const app = this.profile.lightningApp ? `/lightning/app/${this.profile.lightningApp}` : "/lightning";
    return `${app}/r/${sobject}/${id}/view`;
  }

  /** Navigate, wait for the page's server calls to settle, and stop if the org sent us to its login page. */
  async goto(path: string): Promise<void> {
    const url = `${this.session!.origin}${path}`;
    // A person whose page did not load presses reload once before calling it broken. Seen 2026-12-03: the Mac's
    // network changed for a second (net::ERR_NETWORK_CHANGED) and a run that was loading a page stopped there.
    try {
      await this.page.goto(url, { waitUntil: "domcontentloaded" });
    } catch (e) {
      const why = (e as Error).message.split("\n")[0] ?? "";
      if (!/net::ERR_|Timeout/.test(why)) throw e;
      this.log(`the page did not load (${why.slice(0, 120)}) — loading it once more`);
      await this.page.waitForTimeout(4_000);
      await this.page.goto(url, { waitUntil: "domcontentloaded" });
    }
    await this.settled();
    // Lightning's own "no connection" page: the same remedy, once.
    if (await this.page.getByText("Check your Internet connection and try again").count()) {
      this.log("the page shows 'Check your Internet connection and try again' — loading it once more");
      await this.page.waitForTimeout(4_000);
      await this.page.goto(url, { waitUntil: "domcontentloaded" });
      await this.settled();
    }
    await this.session!.assertStillSignedIn();
  }

  /** Wait until the page has stopped talking to the org. */
  async settled(timeoutMs?: number): Promise<boolean> {
    if (!this.calls || !this.session) return true;
    // The watcher itself logs a wait that ended with calls in flight, and a hanging read it left behind (kit/wait.ts).
    return this.calls.settled(this.session.page, timeoutMs ? { timeoutMs } : {});
  }

  /**
   * Wait until the page is quiet before reading what an act did, and stop the step if it never is. For the read
   * behind a check that something did NOT change: data read while a save is still in flight shows the old state,
   * and that must not be taken for the org's answer. One strict wait of up to a minute (`untilQuiet`: a call that
   * outlived an earlier wait is waited on too, 2026-12-03); then the step fails as a glitch of the page, which is
   * never a finding (the run stops and is run again). Read the data again AFTER this, not before.
   */
  async quiet(what: string): Promise<void> {
    if (!this.calls || !this.session) return;
    await untilQuiet(this.calls, this.session.page, what);
  }

  /**
   * Click the way a video needs it: box the element, say what is pressed, hold long enough to be read, click,
   * and report whether the click sent anything to the org. Returns the number of server calls it caused.
   * Every click of a test goes through here: a click the video does not explain is a click nobody can check.
   */
  async click(target: Locator, what: string): Promise<number> {
    await target.first().scrollIntoViewIfNeeded().catch(() => {});
    await mark(this.page, target, `press: ${what}`, "act");
    await caption(this.page, this.captionText(`press ${what}`));
    await this.page.waitForTimeout(1_200);
    const before = this.calls?.sent() ?? 0;
    await clearMarks(this.page);
    // Inside `saving`, the first press is the act that saves: from here on, a failure looks its records up.
    if (this.save && !this.save.pressedAt) this.emit("saving", { what: this.save.what, phase: "pressed" });
    if (this.save && !this.save.pressedAt) this.save.pressedAt = new Date();
    await target.first().click();
    await this.settled();
    return (this.calls?.sent() ?? 0) - before;
  }

  /** Type into a field the way a video needs it: box it, say what is typed, type it key by key. */
  async type(target: Locator, value: string, what: string): Promise<void> {
    await target.first().scrollIntoViewIfNeeded().catch(() => {});
    await mark(this.page, target, `type: ${what}`, "act");
    await caption(this.page, this.captionText(`type "${value}" into ${what}`));
    await this.page.waitForTimeout(700);
    await target.first().click();
    await target.first().fill("");
    await target.first().pressSequentially(value, { delay: 35 });
    await this.page.waitForTimeout(500);
    await clearMarks(this.page);
  }

  /** Point at a result in the video: box it, say what it shows, hold. `pass` green, `fail` red, `expect` amber. */
  async show(target: Locator, text: string, kind: MarkKind = "pass"): Promise<void> {
    await target.first().scrollIntoViewIfNeeded().catch(() => {});
    await mark(this.page, target, text, kind);
    await caption(this.page, this.captionText(text));
    await this.page.waitForTimeout(1_800);
    await clearMarks(this.page);
  }

  /** Box an element in the video and the next screenshot: where a result is expected, or what passed or failed. */
  async mark(target: Locator, label: string, kind: MarkKind = "expect", place: "above" | "below" = "above"): Promise<void> {
    await mark(this.page, target, label, kind, place);
  }

  async clearMarks(): Promise<void> {
    await clearMarks(this.page);
  }

  private captionText(text: string): string {
    // Redacted: a caption is drawn into the video and the screenshots, where no later step can take it out.
    return redactText(`${this.manifest.id} · ${this.browserUser ?? "operator"} · ${text}`);
  }

  /** A captioned screenshot: the caption is in the picture, the file is attached to the current step. */
  async shot(text: string): Promise<string> {
    const page = this.page;
    await caption(page, this.captionText(text));
    await page.waitForTimeout(500);
    this.shotNo += 1;
    const file = `frames/${String(this.shotNo).padStart(3, "0")}-${slug(text)}.png`;
    await page.screenshot({ path: join(this.dir, file) });
    (this.current?.screenshots ?? (this.steps.at(-1)?.screenshots ?? [])).push({ label: text, file });
    this.emit("frame", { file, caption: text });
    return file;
  }

  // ── writes ──

  private opening: Promise<WriteSession> | undefined;

  /** The gated, ledgered write session. Opening it checks the write gate; every create is in the ledger at once. */
  write(): Promise<WriteSession> {
    if (this.manifest.door === "read") return Promise.reject(new Error("this test is declared read-only (door: read) — it may not write"));
    // After a stop no write session is opened; one already open is still handed out, so a record made just before
    // the stop still goes into the ledger (`created`).
    if (this.stopSignal && !this.opening) return Promise.reject(new Error(`stopped by a signal (${this.stopSignal})`));
    // One opening, however many callers arrive at once: a second lease on the same run is refused by the ledger.
    this.opening ??= (async () => {
      this.ledger = new RecoveryLedger(this.paths.ledgerFile(this.profile.org), this.id, this.profile.org);
      const cleanupConn = this.operator!.cleanup?.conn;
      this.writes = await WriteSession.open({ conn: this.conn, ...(cleanupConn ? { cleanupConn } : {}), ledger: this.ledger });
      this.lease = RunLease.acquire(this.ledger.file, this.id);
      return this.writes;
    })();
    return this.opening;
  }

  /** A record the test made on screen: put it in the ledger so cleanup can delete it by Id. */
  async created(sobject: string, id: string, fields: Record<string, string> = {}): Promise<void> {
    // The record exists already: it goes into the ledger first, whatever else is wrong. Throwing here (as this did
    // until 2026-12-03) left a customer the wizard had just made outside the ledger, for nobody to clean up.
    // The one exception: once the cleanup has begun, the ledger is being or has been finalized, and a line appended
    // there would be skipped by every reader. Refused, and said where a person sees it (2026-12-03).
    this.admit(sobject, id, fields);
    const session = await this.write();
    this.admit(sobject, id, fields);
    session.own(sobject, id, fields);
    this.ledgered.add(`${sobject}|${id}`);
    this.emit("created", { sobject, id });
    if (!this.manifest.writes.includes(sobject) && !this.undeclared.has(sobject)) {
      this.undeclared.add(sobject);
      this.log(`test.json does not list ${sobject} under "writes" — add it: the library shows from there what a test creates, and a test with an undeclared write cannot be proven`);
    }
  }

  /**
   * Throws once the cleanup has begun (`RunEnd.assertOpen`). The record goes into the cleanup line (`unrecovered`) and
   * the log; after the `done` line, when the event stream is closed, to stderr.
   */
  private admit(sobject: string, id: string, fields: Record<string, string>): void {
    try {
      this.end.assertOpen(sobject, id);
    } catch (e) {
      const name = fields["Name"] ? ` (${fields["Name"]})` : "";
      this.unrecovered.push(`${sobject} ${id}${name}, reported after the cleanup had begun`);
      const line = `RECORD LEFT IN THE ORG: ${(e as Error).message}${name ? ` — ${name.slice(2, -1)}` : ""}`;
      if (this.closed) process.stderr.write(`\n✗ ${redactText(line)}\n`);
      else this.log(line);
      throw e;
    }
  }

  /**
   * An act that saves records on screen, with its normal recording (2026-12-03). For an action, not a script: the
   * action wraps the press of the button that saves and the `created` calls after it.
   *
   *   await run.saving("Create and open Quote", { find, lookFor: `Account named "${name}" …` }, async () => {
   *     await run.click(create, "Create and open Quote");   // the first `run.click` inside is the press
   *     …wait, read the Ids, run.created(…)…
   *   });
   *
   * On the normal path it is the body, nothing more: the same acts in the same order, the same ledger. When the body
   * throws after the press (a timeout, a failed query, a stop by a signal), `find` looks the records up and they are
   * ledgered (`guardedSave`); then the body's error comes out as it was. A stop does not wait for the body: the lookup
   * starts at once, with the kit's own query (which a stop does not refuse), and is repeated while the save may still
   * commit (`RECONCILE_WINDOW_MS`). `finish` waits for the lookups and for the body itself (`SETTLE_LIMIT_MS`) before
   * the cleanup; a body or a lookup still under way then, a lookup that fails, or nothing found without the page's
   * evidence of a refusal (`SaveGuard.rejected`), makes the cleanup line INCOMPLETE (exit code 4) with what to look
   * for. One save at a time.
   */
  async saving<T>(what: string, guard: SaveGuard, body: () => Promise<T>): Promise<T> {
    this.assertRunning();
    if (this.save) throw new Error(`"${what}" started while "${this.save.what}" is still saving: one save at a time`);
    const save: { what: string; pressedAt?: Date } = { what };
    this.save = save;
    const host: SaveHost = {
      pressedAt: () => save.pressedAt,
      lookup: (since) => ({ since, sinceSoql: soqlDateTime(since), by: this.browserUser, soql: <R>(q: string) => this.kitQuery<R>(q) }),
      isLedgered: (sobject, id) => this.ledgered.has(`${sobject}|${id}`),
      record: (r) => this.created(r.sobject, r.id, r.fields ?? {}),
      log: (line) => this.log(line),
      unrecovered: (note) => void this.unrecovered.push(note),
    };
    // The save is an obligation of the run's end until its body has ended and its reconciliation has finished.
    const p = trackedSave(this.end, host, what, guard, body, { interrupted: this.interrupted });
    try {
      return await p;
    } finally {
      if (this.save === save) this.save = undefined;
    }
  }

  /**
   * A run an action starts under this one, with records under its own run id (the engine's quote flow, `createQuote`).
   * Call it as soon as the nested run's id is known and BEFORE the nested run is started: the id is then among the
   * cleanup's targets whatever happens next, a throw of the nested run included. The body gets the stop of this run
   * (`stopControl`), so a stopped test stops its nested run too, and `finish` waits for the nested run (bounded by
   * `SETTLE_LIMIT_MS`) before it deletes. A nested run that ended and recorded nothing is a no-op of the cleanup; one
   * still under way then makes the cleanup INCOMPLETE, whatever its ledger shows (`planCleanup`).
   */
  nested<T>(runId: string, body: (stop: NestedStop) => Promise<T>): Promise<T> {
    this.assertRunning();
    const p = this.nestedRuns.start(runId, () => body(this.stopControl));
    this.end.track(p);
    // Its id joins the recovery record at once: a killed run's nested ledger is found from there (§11.3).
    this.writeRecovery();
    return p;
  }

  /**
   * A run made by an action that has already ended: its records are under that run's id in the ledger. Prefer
   * `nested`, which registers the run before it starts; this one is kept for a run that cannot be started through it.
   */
  adoptRun(runId: string): void {
    this.nestedRuns.register(runId);
    this.writeRecovery();
  }

  get enginePaths(): EngagementPaths {
    return this.paths;
  }
  get enginePorts(): EngagementPorts | undefined {
    return this.ports;
  }
  get runShort(): string {
    return this.short;
  }

  // ── finish ──

  /** What became of the records the run made: "nothing was created", "deleted N …", "kept on request …", "INCOMPLETE …". */
  get cleanupLine(): string {
    return this.cleanupNote;
  }

  fail(e: unknown): void {
    // Redacted where it is kept: it reaches the report, report.json and the `done` line.
    if (!(e instanceof StepFailed)) this.error = redactText((e as Error).message?.split("\n")[0] ?? String(e)).slice(0, 400);
    else this.error = redactText(e.message);
  }

  verdict(): Verdict {
    return verdictOf(this.checks.map((c) => String(c.status)), !!this.error || this.steps.some((s) => s.status === "failed"));
  }

  /**
   * The cleanup of this run and the runs nested under it (`cleanupRuns`), after the settlement. Every writing test
   * opens its ledger at the start (open()), so an open ledger does not mean something was made: the own run is closed
   * without a cleanup only when it holds nothing (`planCleanup`). With nothing to delete anywhere the line is "nothing
   * was created", with --keep as without (2026-12-03).
   */
  private async cleanup(): Promise<string> {
    // Nothing was opened, nothing nested: nothing to delete (also a run that never reached the org).
    if (!this.ledger && !this.nestedRuns.runIds.length) return "nothing was created";
    const file = this.paths.ledgerFile(this.profile.org);
    const org = this.profile.org;
    const conn = this.operator!.cleanup?.conn ?? this.conn;
    return cleanupRuns({
      file,
      org,
      orgConfig: `${ENGAGEMENT_PATH}/org/${org}.json`,
      own: this.ledger ? { runId: this.id, unrecorded: this.writes?.unrecorded.length ?? 0 } : undefined,
      nested: this.nestedRuns,
      keep: this.options.keep,
      session: async (runId) => (runId === this.id && this.writes ? this.writes.cleanup : WriteSession.open({ conn, ledger: new RecoveryLedger(file, runId, org) })),
      log: (line) => this.log(line),
    });
  }

  async finish(): Promise<Verdict> {
    this.finishing = true;
    let video: string | undefined;
    // Closing the browser and moving its video may fail; deleting the run's records must happen all the same. Until
    // 2026-12-03 a throw in the rename skipped the cleanup and left the records in the org (review, 2026-12-03).
    if (this.session) {
      try {
        // A stop may have closed it already: the same closing, and the same video. Bounded: a close that hangs must not
        // keep the cleanup from running (2026-12-03).
        const raw = await withLimit(this.closeBrowser(true), CLOSE_LIMIT_MS, `the browser did not close within ${CLOSE_LIMIT_MS / 1000} s; the cleanup goes on without its video`);
        if (raw && existsSync(raw)) {
          renameSync(raw, join(this.dir, `video/${this.manifest.id}.webm`));
          video = `video/${this.manifest.id}.webm`;
        }
      } catch (e) {
        this.log(`the browser's video could not be kept: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`);
      }
    }
    // Settle, clean up, and the cleanup line: the decision a unit test reaches the same way (`endOfRun`).
    this.cleanupNote = await endOfRun({ end: this.end, settleMs: SETTLE_LIMIT_MS, unrecovered: this.unrecovered, log: (line) => this.log(line), cleanup: () => this.cleanup() });
    this.lease?.release();
    if (cleanupIncomplete(this.cleanupNote)) this.log(cleanupWarning(this.cleanupNote, this.unrecovered.length > 0, this.cleanupCommand));

    // ── Required assertions (§11.4b, 2026-12-04): judged before the verdict and the signatures ──
    //
    // A run that ran to its end but omitted a required check, gave it INFO, changed its expectation or judged a value
    // its evidence does not hold is not a result: it takes the stopped path (`this.error`), so its report reads RUN
    // STOPPED, its criteria INFO, and `test:prove` and `test:confirm` refuse it. A run that stopped already keeps its
    // own reason. A test without `"required"` is not touched.
    if (!this.error && this.requiredDecl?.length) {
      const why = this.requiredVerdict();
      if (why) {
        this.notResult = true;
        this.error = redactText(notAResult(why)).slice(0, 400);
        this.log(this.error);
      }
    }

    const verdict = this.verdict();
    const counts = {
      passed: this.checks.filter((c) => c.status === "PASS").length,
      failed: this.checks.filter((c) => c.status === "FAIL").length + (this.error && !this.checks.some((c) => c.status === "FAIL") ? 1 : 0),
      skipped: this.found.filter((f) => f.kind === "INFO").length + this.untested.length,
    };
    const apiSteps = this.steps.filter((s) => s.door !== "ui").length;
    const doorNote = this.manifest.door === "ui" && apiSteps ? ` · ${apiSteps} of ${this.steps.length} steps were done through the API (set-up), the rest on screen` : "";
    const queryRows: CheckRow[] = this.queries.map((q) => ({ group: "Queries kept as evidence", field: q.name, expected: q.query, actual: `${q.rows} row(s) → ${q.file}`, status: "INFO" }));
    // ── A run that stopped at a failed step did not finish its checks, and must not read as if it had ──
    //
    // Seen 2026-12-03: a run broke at step 10 of 35 and its report said AC1 PASS, AC2 PASS "19 of 19 checks
    // passed". Every row it had made was true and the whole was false. A stopped run says where it stopped, calls
    // a criterion that had only passes so far "not fully checked" (INFO, never PASS), and lists what it never
    // reached, taken from the last proven run of the same test.
    const brokeAt = this.steps.find((s) => s.status === "failed");
    const stopped = this.error ? { step: brokeAt ? Number(brokeAt.step) : this.steps.length, name: (brokeAt ?? this.steps[this.steps.length - 1])?.name.replace(/ · (UI|API|READ)$/, "") ?? "before the first step", error: this.error } : null;
    const acs = this.acVerdicts();
    if (stopped) for (const id of new Set([...Object.keys(acs), ...(this.manifest.acceptance ?? []).map((a) => a.id)])) if (acs[id] !== "FAIL") acs[id] = "INFO";
    const notReached: { what: string; why: string }[] = [];
    if (stopped) {
      const provenRun = this.manifest.proven?.runs?.[this.manifest.proven.runs.length - 1];
      const file = provenRun ? join(dirname(this.dir), provenRun, "step-results.json") : "";
      if (file && existsSync(file)) {
        const done = new Set(this.steps.filter((s) => s.status === "passed").map((s) => s.name));
        for (const s of JSON.parse(readFileSync(file, "utf8")) as { name: string }[])
          if (!done.has(s.name)) notReached.push({ what: s.name.replace(/ · (UI|API|READ)$/, ""), why: `not reached: the run stopped at step ${stopped.step}` });
      } else notReached.push({ what: `Everything after step ${stopped.step}`, why: "not reached: the run stopped there (no proven run of this test to name the steps from)" });
    }
    /** Why this run was made, when it is not a result of the test: a measurement, a trial. Set by whoever starts it. */
    const purpose = process.env["QA_KIT_PURPOSE"]?.trim() || undefined;
    const acNote = Object.keys(acs).length ? ` · ${Object.entries(acs).map(([ac, v]) => `${ac} ${v}`).join(" · ")}` : "";
    // The signature of what was judged: the same script on the same org state must give the same one.
    const checksSig = createHash("sha256").update(this.checks.map((c) => `${c.field}=${c.status}`).sort().join("\n")).digest("hex").slice(0, 16);
    // The exact one beside it (2026-12-03): each row's group, name, criterion, not-run state and status, each
    // criterion's verdict as reported (a stopped run's demotions included), the verdict. `checksSig` saw none of the
    // criteria, and a row that became a missing part of AC1 turned AC1 from PASS to INFO with an unchanged signature.
    const resultSig = resultSigOf(this.checks.map((c) => ({ group: c.group, field: c.field, status: String(c.status), ...(c.ac ? { ac: c.ac } : {}), ...(c.missing ? { missing: true } : {}) })), acs, verdict);
    // `ac` becomes part of the heading and `missing` is the verdict's business: neither goes into checks.json or the page.
    const rows = [...this.checks.map(({ ac, missing: _missing, raw: _raw, ...row }) => (ac ? { ...row, group: row.group.startsWith(ac) ? row.group : `${ac} · ${row.group}` } : row)), ...queryRows, { group: "Test data", field: "Cleanup", expected: this.manifest.writes.length ? `creates: ${this.manifest.writes.join(", ")}` : "read-only", actual: this.cleanupNote, status: "INFO" }];

    // Where a criterion's badge leads: to the rows that decided its verdict (a failed one first), not to a note.
    const firstGroup = (ac: string) => {
      const mine = rows.filter((r) => r.group !== "Findings" && (r.group === ac || r.group.startsWith(`${ac} `)));
      return (mine.find((r) => r.status === "FAIL") ?? mine.find((r) => r.status === "PASS") ?? mine[0])?.group;
    };
    const acRows = (ac: string) => this.checks.filter((c) => c.ac === ac && (c.status === "PASS" || c.status === "FAIL") && c.group !== "Findings");
    // A criterion whose checks passed but a part of which was not run is INFO (acVerdictsOf); its sentence says why.
    const partlyRun = (ac: string) => acs[ac] === "INFO" && this.checks.some((c) => c.ac === ac && c.status === "PASS") && this.checks.some((c) => c.ac === ac && c.missing);
    const acceptance = [...new Set([...(this.manifest.acceptance ?? []).map((a) => a.id), ...Object.keys(acs)])].map((id) => ({
      id,
      text: this.manifest.acceptance?.find((a) => a.id === id)?.text ?? "",
      result: this.notResult
        ? `Not a result: ${this.error}`
        : stopped
        ? `Not fully checked: the run stopped at step ${stopped.step} (${stopped.name}). Before that ${acRows(id).filter((c) => c.status === "PASS").length} of ${acRows(id).length} checks of this criterion passed.`
        : (this.acResults.get(id) ?? (acRows(id).length ? `${acRows(id).filter((c) => c.status === "PASS").length} of ${acRows(id).length} checks passed` : "not checked in this run")) + (partlyRun(id) ? " Part of this criterion was not checked: see Not tested." : ""),
      verdict: acs[id] ?? "INFO",
      ...(firstGroup(id) ? { link: `#${groupAnchor(firstGroup(id)!)}` } : {}),
    }));
    const notPassed = acceptance.filter((a) => a.verdict === "FAIL").map((a) => a.id);
    const notTested = [...this.untested, ...notReached];
    // The same fingerprint the proof compares against (2026-12-03: this hashed run.ts alone, the proof the folder).
    const scriptSha = scriptShaOfDir(this.testDir);
    const result: UiReportResult = {
      runId: this.id,
      artifactsDir: this.dir,
      sandbox: this.profile.label ?? this.profile.org,
      instanceUrl: this.profile.instanceUrl,
      author: this.operatorName ?? this.profile.alias,
      runAs: this.browserUser ?? this.operatorName ?? "",
      auth: "SF CLI (OAuth token) · browser by session cookie",
      startedAt: this.startedAt.getTime(),
      durationMs: Date.now() - this.startedAt.getTime(),
      status: verdict === "FAIL" ? "failed" : verdict === "INFO" ? "info" : "completed",
      ...(this.error ? { error: this.error } : {}),
      method: this.manifest.door === "ui" ? "UI" : "API",
      summary: `${this.manifest.id} — ${this.manifest.title} · verdict ${verdict}${acNote}${doorNote} · source of expectations: ${this.manifest.source}`,
      checkUnit: "checks",
      reportKind: { story: "Story", scenario: "Scenario", org: "Org Check", catalog: "Catalog", pricing: "Pricing" }[this.manifest.kind] ?? "Test",
      subtitle: `${purpose ? `${purpose.toUpperCase()} RUN, NOT A RESULT OF THE TEST · ` : ""}${this.manifest.id} · ${this.manifest.title}${this.browserUser ? ` · run as ${this.browserUser}` : ""}`,
      ...(this.notResult
        ? { verdictLabel: `RUN STOPPED: ${this.error}. The run is not a result of the test; test:prove and test:confirm refuse it.` }
        : stopped
        ? { verdictLabel: `RUN STOPPED${this.stopSignal ? ` ${this.stopBy}` : ""} at step ${stopped.step}: ${stopped.name}. Nothing after it was checked${notReached.length > 1 ? ` (${notReached.length} steps not reached)` : ""}.` }
        : verdict !== "PASS" ? { verdictLabel: verdict === "FAIL" ? (notPassed.length ? `NOT PASSED: ${notPassed.join(", ")}` : `FAILED: ${this.found.filter((f) => f.kind === "FAIL").length || counts.failed} finding(s) outside the acceptance criteria`) : "NOTHING WAS CHECKED" } : {}),
      testData: [
        ...this.testData,
        // Only a run of a test that declares inputs: "sample flat-cad", or "own values: 2 products, CA, screen".
        ...(this.ownInputs && this.inputsDecl ? [["Inputs", `${inputsLine(this.inputsDecl, this.ownInputs)} · ${this.ownInputs.sha}`] as [string, string]] : []),
        ...(this.planned ? [["Planned from", this.planned.capture.source] as [string, string]] : []),
        ["Source of expectations", this.manifest.source],
        ["Records", this.cleanupNote],
      ],
      ...(acceptance.length ? { acceptance } : {}),
      ...(this.found.length ? { findings: this.found } : {}),
      ...(notTested.length ? { notTested } : {}),
    };
    // The org's answers go into the page itself: a report sent as one file must carry them (2026-12-03).
    // Into the page only: report.json stays the record of the run, and the answers stay whole in soql/.
    // A finding's badges: to the screenshot that shows it (else the step), and to the org's answers it names.
    const findings = this.found.map((f) => {
      const p = this.pointers.get(f.title);
      if (!p) return f;
      const shots = this.steps[p.step - 1]?.screenshots ?? [];
      const at = p.screenshot ? shots.findIndex((sh) => (sh.label ?? "").toLowerCase().includes(p.screenshot!.toLowerCase())) : -1;
      const queryLinks = (p.queries ?? []).map((name) => this.queries.findIndex((q) => q.name === name || q.name.startsWith(name))).filter((i) => i >= 0).map((i) => `#query-${i + 1}`);
      if (p.screenshot && at < 0) this.log(`finding "${f.title}": no screenshot of step ${p.step} has "${p.screenshot}" in its caption — its badge leads to the step`);
      if ((p.queries ?? []).length !== queryLinks.length) this.log(`finding "${f.title}": ${(p.queries ?? []).length - queryLinks.length} of its queries were not kept under that name (run.snap) — check the names`);
      return { ...f, ...(at >= 0 ? { link: `#shot-${p.step}-${at + 1}` } : {}), ...(queryLinks.length ? { queryLinks } : {}) };
    });
    const queries = this.queries.map((q) => JSON.parse(readFileSync(join(this.dir, q.file), "utf8")) as { name: string; query: string; takenUtc?: string; rows: Record<string, unknown>[] });
    // ── What leaves the run for its files is redacted once, here (`forDisk`, 2026-12-03) ──
    //
    // Check rows, findings, test data, step errors and captions are the script's words and the org's answers; any of
    // them may carry a session id. `checksSig` above is taken from the rows as judged, so it does not move. The query
    // answers were redacted when they were kept (`snap`), and the page reads them from there. `auth` is the tool's own
    // sentence about how it signs in, not a credential; the redactor's rule for a field of that name would blank it.
    const safe = <T extends { auth?: string }>(v: T): T => ({ ...forDisk(v), ...(v.auth !== undefined ? { auth: v.auth } : {}) });
    const out = beginRunResult(this.dir);
    out.json("step-results.json", forDisk(this.steps));
    out.json("checks.json", forDisk(rows));
    writeJsonAtomic(join(this.dir, "provenance.json"), forDisk({
      test: this.manifest.id,
      script: `${this.manifest.kind}/${this.manifest.id}/run.ts`,
      scriptSha,
      build: gitSha() ?? null,
      org: this.profile.org,
      orgId: this.profile.orgId ?? null,
      operator: this.operatorName ?? null,
      browserUser: this.browserUser ?? null,
      params: this.params,
      model: process.env["QA_KIT_MODEL"] ?? null,
    }));
    // Where and how it ran, as the `done` line says it below: the library keeps the newest run per test AND context, so
    // that a run on another org or as another persona does not stand in for the default one (2026-12-03).
    // `inputs` only for a test that declares them (2026-12-04): a run of any other test records the context of before.
    const context = { org: this.profile.org, orgId: this.profile.orgId ?? null, persona: this.persona ?? "operator", params: this.params, ...(this.ownInputs ? { inputs: { sample: this.ownInputs.sample, sha: this.ownInputs.sha } } : {}) };
    out.record(safe({
      ...result,
      org: this.profile.org,
      context,
      scenario: this.manifest.id,
      test: { id: this.manifest.id, kind: this.manifest.kind, title: this.manifest.title, scriptSha },
      verdictKit: verdict,
      ...(stopped ? { stopped } : {}),
      ...(purpose ? { purpose } : {}),
      acs,
      findings: this.found,
      checksSig,
      resultSig,
      ...(video ? { video } : {}),
      buildSha: gitSha(),
      counts,
      ran: this.steps.map((s) => s.step),
      cleanup: this.cleanupNote,
      // The runs nested under this one (the engine's quote flow), whose records are under their own ids (2026-12-04).
      ...(this.nestedRuns.runIds.length ? { nested: [...this.nestedRuns.runIds] } : {}),
      ...(this.notResult ? { notAResult: this.error } : {}),
    }));
    try {
      // The video is a file beside the report, not inside it: a 70 MB video as text made a 110 MB page that a browser
      // played only the start of. The report folder is the unit: report.html, video/, frames/.
      out.html(renderReportHtml({ ...safe(result), ...(queries.length ? { queries } : {}), ...(findings.length ? { findings: forDisk(findings) } : {}) }, forDisk(this.steps), null, video ?? null, forDisk(rows)));
    } finally {
      out.publish({ kind: "flow", runId: this.id });
    }
    // Where and how it ran: a proof records it and refuses two replays that differ (kit/cli.ts, 2026-12-03).
    this.emit("done", { runId: this.id, verdict, acs, counts, report: join(this.dir, "report.html"), cleanup: this.cleanupNote, scriptSha, checksSig, resultSig, stopped: this.error ?? null, stoppedBy: this.stopSignal ?? null, undeclaredWrites: [...this.undeclared], ...context });
    this.closed = true;
    // The report is written: nothing is left to recover from outside.
    this.dropRecovery();
    return verdict;
  }
}

/** How long a stopped run may take over its report and cleanup before the process leaves without them. */
export const FINISH_LIMIT_MS = 180_000;

/** What `drive` needs of a run: `Run` is one; a unit test hands in a fake. */
export interface Stoppable {
  readonly interrupted: Promise<never>;
  readonly stoppedBy: StopSignal | undefined;
  readonly cleanupLine: string;
  readonly cleanupCommand: string;
  interrupt(sig: StopSignal): void;
  fail(e: unknown): void;
  finish(): Promise<Verdict>;
  abandon(): void;
}

/**
 * One run from its first act to its exit code, the same way whether it ends by itself or is stopped (2026-12-03).
 *
 * A first SIGTERM or SIGINT stops it: the run records the stop, the script is left where it stands (`interrupt`), and
 * the run goes through its usual end: `fail` with the stop as the reason, `finish` (report with the RUN STOPPED banner,
 * cleanup by ledger), the slot released, exit code 130 / 143. A second signal while it ends is ignored, so a second
 * Ctrl-C does not cut the cleanup short; a third ends the process at once. An end that takes longer than `limitMs`
 * is left too. Both say that records may be left and how to delete them, and exit with 4.
 */
export async function drive(run: Stoppable, work: () => Promise<void>, o: { release?: () => void; limitMs?: number; exit?: (code: number) => void } = {}): Promise<number> {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const limitMs = o.limitMs ?? FINISH_LIMIT_MS;
  let limit: NodeJS.Timeout | undefined;
  const leave = (why: string): void => {
    process.stderr.write(`\n✗ ${why}: records of this run may be left in the org. Delete them with: ${run.cleanupCommand}\n`);
    run.abandon();
    o.release?.();
    exit(4);
  };
  const dispose = onStopSignals((sig, action) => {
    if (action === "echo") return;
    if (action === "stop") {
      process.stderr.write(`\n${sig}: stopping: the run writes its report, deletes its records by ledger Id and gives its slot back. A second signal is ignored; a third ends the process at once.\n`);
      // Whoever started the run may be gone (the dashboard closed): a broken stdout must not end the cleanup.
      process.stdout.on("error", () => {});
      process.stderr.on("error", () => {});
      run.interrupt(sig);
      limit = setTimeout(() => leave(`the run did not end within ${limitMs / 1000} s of the stop`), limitMs);
    } else if (action === "ignore") process.stderr.write(`${sig}: ignored, the run is still ending (report and cleanup). A third signal ends the process at once and may leave records.\n`);
    else leave(`${sig}: ended at once on a third signal`);
  });
  try {
    try {
      await Promise.race([work(), run.interrupted]);
    } catch (e) {
      run.fail(e);
    }
    const verdict = await run.finish();
    return exitCodeOf(verdict, run.cleanupLine, run.stoppedBy);
  } finally {
    if (limit) clearTimeout(limit);
    dispose();
    o.release?.();
  }
}

/**
 * The entry point of every test script.
 *
 *   test(__dirname, async (run) => { … });
 *
 * Flags: --org <name> · --persona <id> · --keep (leave the records) · --headed · --param key=value (repeatable) ·
 * --sample <id> or --inputs <file> (a test that declares inputs only; with neither, its first sample), and with them
 * --door ui|api and --end <stage> (values of its own; a sample takes --end only), validated against the declaration.
 * Exit code: 0 PASS · 1 FAIL · 3 INFO (nothing was checked) · 2 the test could not run · 4 its records were not all
 * deleted (whatever the verdict; see `exitCodeOf`) · 130 / 143 stopped by a signal, report written and records deleted.
 */
export function test(testDir: string, body: (run: Run) => Promise<void>): void {
  const main = async (): Promise<number> => {
    const manifest: TestManifest = readManifest(testDir);
    // An unknown flag stops the run: a tool that acts on an org must never start because someone asked for help.
    const { values } = parseArgs({
      options: {
        org: { type: "string" },
        persona: { type: "string" },
        keep: { type: "boolean", default: false },
        headed: { type: "boolean", default: false },
        param: { type: "string", multiple: true },
        // A test that declares inputs (2026-12-04): a named sample, or a file of values of its own. Any other test
        // refuses both (exit 2), before a slot is taken.
        inputs: { type: "string" },
        sample: { type: "string" },
        // With values of its own (or a sample, for its end only): the run's door and end, validated against the
        // declaration (2026-12-04). A test without inputs refuses both.
        door: { type: "string" },
        end: { type: "string" },
      },
      strict: true,
    });
    const inputs = resolveRunInputs(manifest.inputs, inputsAskOf(values));
    // A run whose door has no required assertion that could apply to it is not run: it could never be a result (§11.4b).
    if (inputs && !doorHasRequired(manifest.required, inputs.runDoor)) throw new InputsRefused(`no required assertions for a run on the ${inputs.runDoor} door: this test's "required" names none that applies to it`);
    const params: Record<string, string> = {};
    for (const [k, allowed] of Object.entries(manifest.params ?? {})) params[k] = allowed[0]!;
    for (const p of values.param ?? []) {
      const [k, v] = p.split("=", 2) as [string, string | undefined];
      const allowed = manifest.params?.[k];
      if (!allowed) throw new Error(`unknown --param ${k}; this test takes: ${Object.keys(manifest.params ?? {}).join(", ") || "none"}`);
      if (v === undefined || (allowed.length && !allowed.includes(v) && !allowed.includes("*"))) throw new Error(`--param ${k} must be one of: ${allowed.join(", ")}`);
      params[k] = v;
    }
    const org = values.org ?? manifest.orgs[0]!;
    if (!manifest.orgs.includes(org)) throw new Error(`test ${manifest.id} is not declared for org ${org} (its manifest lists: ${manifest.orgs.join(", ")})`);

    // Before a run folder exists or the org is touched: is there room for one more, and is nobody else on this
    // test? A refusal ends here with exit code 2 ("could not run") and leaves no report of a run that never was.
    // A run as a QA user takes a slot like any other (2026-12-12: a Login As was measured to leave the sessions
    // beside it as they are); only the switch itself waits its turn, one at a time (`switchTurn`, kit/slots.ts).
    const asPersona = !!effectivePersona(manifest, values.persona);
    const slot = takeSlot(org, { test: manifest.id, kind: "run" });
    const turn = asPersona ? await switchTurn(org, { say: (line) => console.error(line) }) : null;
    // Signed in: the next switch may start, and the browser library's own signal handlers go (`dropForeignStopHandlers`).
    const signedIn = (): void => {
      turn?.();
      slot.share();
      dropForeignStopHandlers();
    };
    const run = new Run(manifest, testDir, { org, ...(values.persona ? { persona: values.persona } : {}), keep: values.keep!, headed: values.headed!, params, signedIn, inputs });
    const code = await drive(run, async () => {
      await run.open();
      await body(run);
    }, { release: () => slot.release() });
    // A run that left records behind says so in its exit code, whatever it judged: the verdict is in the report and
    // the `done` line, and a caller that reads only the code must not take such a run for a clean one (2026-12-03).
    if (code === 4) process.stderr.write(`\n✗ records of this run may be left in the org (verdict ${run.verdict()}): ${run.cleanupLine}\n`);
    return code;
  };
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`\n✗ ${(e as Error).message}\n`);
      process.exit(2);
    },
  );
}
