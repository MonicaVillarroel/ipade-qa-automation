// ══════════════════════════════════════════════════════════
// ── The reader — the only file here that talks to an org ───
// ══════════════════════════════════════════════════════════
//
// A check is handed this and nothing else. It can ask a SELECT through the data API or the Tooling API;
// the interface has no other method, and the route is chosen by a flag, never by a string a check supplies.
//
// ── What one check may spend is bounded BEFORE it starts ──
//
// One reader serves one check and makes at most `MAX_CALLS_PER_CHECK` calls. The transport underneath
// (`OrgConnection.request`) repeats a request once after a 401 with re-resolved credentials, and this file
// cannot see whether it did. So the budget guard one tier up (`runOrgCheck` in `rlm-run`) charges every
// call at TWO HTTP attempts in advance — `WORST_CASE_ATTEMPTS` below is that arithmetic, kept beside the
// constant it depends on so the two cannot drift.

import { pace, redactText, type PaceOptions } from "@rlm/infra";
import type { OrgReader } from "@rlm/contracts";

/** Calls of the transport one check may make, pages included. */
export const MAX_CALLS_PER_CHECK = 6;

/** HTTP attempts one transport call can cost: the request, and one repeat after a 401. */
export const ATTEMPTS_PER_CALL = 2;

/**
 * The most HTTP attempts one check can cause after the limits were read: its calls, plus the API-version
 * discovery the transport makes on the first version-relative request when the profile pins none.
 */
export const WORST_CASE_ATTEMPTS = (MAX_CALLS_PER_CHECK + 1) * ATTEMPTS_PER_CALL;

/**
 * The org could not be READ — the one family of failures that means "not judged" (BLOCKED).
 *
 * Everything the reader itself decides the org did not answer usably is one of these. `runCheck` turns exactly
 * this family into BLOCKED and lets every other throw through: an exception of a check's own code is a
 * defect of the tool, and reporting it as "the org refused the read" would hide a bug behind a statement
 * about the org.
 */
export class ReadBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadBlockedError";
  }
}

/** The check asked for more calls than one check may make. Nothing was sent for the refused call. */
export class CallCeilingError extends ReadBlockedError {
  constructor() {
    super(`the check asked for more requests than one check may make (${MAX_CALLS_PER_CHECK})`);
    this.name = "CallCeilingError";
  }
}

/** The transport failed: the org refused, or could not be reached. Only an Error's message is quoted, redacted. */
export class ReadFailedError extends ReadBlockedError {
  constructor(cause: unknown) {
    const said = cause instanceof Error ? redactText(cause.message) : `a ${cause === null ? "null" : typeof cause} was thrown`;
    super(`the org refused the read: ${said}`);
    this.name = "ReadFailedError";
  }
}

/**
 * The answer does not say the result is COMPLETE, so nothing may be judged from it.
 *
 * A page that is not marked done and names no next page, or an answer that is not a page at all, would
 * otherwise be read as "these are all the rows" — and one matching row would become a PASS while a second
 * component sat on a page that was never fetched.
 */
export class IncompleteReadError extends ReadBlockedError {
  constructor(why: string) {
    super(`the org's answer does not show a complete result (${why}) — nothing was judged`);
    this.name = "IncompleteReadError";
  }
}

/** The org named a next page OUTSIDE the route the query went to. It was not requested. */
export class CursorOutsideRouteError extends ReadBlockedError {
  constructor() {
    super("the org named a next page outside the query route — it was not requested, and nothing was judged");
    this.name = "CursorOutsideRouteError";
  }
}

/** The statement is not a SELECT. A tripwire for a mistake — the boundary is that no other method exists. */
export class NotASelectError extends Error {
  constructor() {
    super("a check may only ask a SELECT");
    this.name = "NotASelectError";
  }
}

/** The part of a connection the reader uses. `OrgConnection` satisfies it. */
export interface ReadTransport {
  request(path: string): Promise<unknown>;
}

export interface ReaderOptions {
  paceOptions?: PaceOptions;
}

interface QueryPage {
  records: unknown[];
  done: boolean;
  nextRecordsUrl?: string;
}

/** The answer as a page, or the reason it is not one. Nothing is assumed: `done` must be said. */
function asPage(answer: unknown): QueryPage {
  if (answer === null || typeof answer !== "object") throw new IncompleteReadError("the answer is not an object");
  const a = answer as Record<string, unknown>;
  if (!Array.isArray(a["records"])) throw new IncompleteReadError("no list of records");
  if (typeof a["done"] !== "boolean") throw new IncompleteReadError("it does not say whether the result is done");
  if (a["done"] === false && typeof a["nextRecordsUrl"] !== "string") {
    throw new IncompleteReadError("more rows exist and no next page is named");
  }
  return a as unknown as QueryPage;
}

// A next page is a query LOCATOR on the same route the query went to: `/services/data/v<n>/query/<locator>`,
// or `…/tooling/query/<locator>`. Anything else is not followed — the two-route boundary would otherwise hold
// for the first request only, and the org's answer could send an authenticated GET anywhere.
// No dot in a locator: `.` and `..` are path segments, and a URL is normalised before it is sent — a locator
// of `..` would leave the route while still matching a pattern that allowed dots.
// The locator's alphabet is written from the platform's documented form; pagination was not seen on an org
// by this project, so a locator this pattern refuses ends as BLOCKED, never as a request.
const NEXT_PAGE = {
  data: /^\/services\/data\/v\d+\.\d+\/query\/[A-Za-z0-9_-]+$/,
  tooling: /^\/services\/data\/v\d+\.\d+\/tooling\/query\/[A-Za-z0-9_-]+$/,
} as const;

export function openReader(transport: ReadTransport, opts: ReaderOptions = {}): OrgReader {
  let calls = 0;

  /** One paced, counted GET. A failure is paced as an error and reported as a read failure; nothing is repeated here. */
  async function call(path: string): Promise<QueryPage> {
    if (calls >= MAX_CALLS_PER_CHECK) throw new CallCeilingError();
    calls += 1;
    await pace("read", opts.paceOptions);
    let answer: unknown;
    try {
      answer = await transport.request(path);
    } catch (err) {
      await pace("afterError", opts.paceOptions);
      throw new ReadFailedError(err);
    }
    return asPage(answer);
  }

  return {
    async query<T = Record<string, unknown>>(soql: string, queryOpts: { tooling?: boolean } = {}): Promise<T[]> {
      if (!/^\s*select\s/i.test(soql)) throw new NotASelectError();
      const api = queryOpts.tooling === true ? "tooling" : "data";
      const rows: T[] = [];
      let page = await call(`${api === "tooling" ? "/tooling/query" : "/query"}?q=${encodeURIComponent(soql)}`);
      for (;;) {
        rows.push(...(page.records as T[]));
        if (page.done) return rows;
        const next = page.nextRecordsUrl as string; // `asPage` guaranteed it for a page that is not done
        if (!NEXT_PAGE[api].test(next)) throw new CursorOutsideRouteError();
        page = await call(next);
      }
    },
  };
}
