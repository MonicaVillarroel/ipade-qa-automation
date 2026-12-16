// Waiting on the page's own server calls instead of a fixed pause.
//
// A Lightning page is ready when the calls it sent have come back and nothing new was sent for a short
// quiet window. Counting them also answers a second question a fixed pause cannot: did my click send
// anything? A click that sent no request was not taken.
//
// Idea from another tool of the same author, re-implemented.
//
// The rule (2026-12-03). A wait is honest: it says "settled" only when every call that may change data has
// come back. Two kinds of call stop holding a wait before they are answered, and both are named:
//   - a known hanging read (`hangs`, by Aura action name; seen: getPromotionDetails, which sometimes never
//     gets an answer): after `stuckMs` it is left behind and the wait may still say settled. A request that
//     batches such a read with any other action is not a hanging read: it counts like a save.
//   - any other call that already outlived one whole wait: later waits stop waiting on it (so one call that
//     never comes back costs one timeout, not one per step), but they say NOT settled while it is open.
// Until 2026-12-03 every call stopped counting after 8 s, so a save slower than that let a wait say
// "settled" while it was still in flight, and a read after it could see the old data.
//
// A strict wait (`strict: true`, 2026-12-03) is for the read behind a negative answer ("the data did not change"):
// it waits for everything still in flight, a call that outlived an earlier wait included, for its whole budget; only
// a known hanging read past its cut-off is left behind. Without it, a save that outlived one opportunistic wait made
// every later wait return false at once, and `untilQuiet` promised a minute it never gave.

import type { BrowserContext, Page, Request } from "playwright";

/** Calls that mean "the page is talking to the org". Beacons and static files are not work. */
const IS_SERVER_CALL = /\/aura\?|\/apexrest\/|\/services\/data\/|\/webruntime\/api\//;
const IS_NOISE = /beacon|instrumentation|\/analytics\//i;

/** Aura actions known to be reads that sometimes never get an answer. An engagement may pass a longer list. */
// `logFingerprint` is the platform's own telemetry, not a read or a save of the page: in the proofs of 2026-12-03 it
// was the one call still in flight at the end of 66 waits (Browse Catalogs, the asset pages), each logged as
// "not settled". It says nothing about what an act did.
// `getOrchestrationInstanceCollection` is the quote's Approvals tab (Work Guide) asking for its flow orchestration runs:
// in the first run of an approval scenario (2026-12-03) it stayed unanswered for 20 to 107 s after every Submit and
// decision, while the data had long changed; the act's end sign there is the approval data, read by query.
export const HANGING_READS: readonly string[] = ["getPromotionDetails", "logFingerprint", "getOrchestrationInstanceCollection"];

/** What the last `settled` found, by call name. */
export interface WaitOutcome {
  settled: boolean;
  /** How long the wait took. */
  ms: number;
  /** Calls still in flight that kept the page from settling (empty when settled). */
  pending: string[];
  /** Known hanging reads that were not waited on (open for longer than `stuckMs`). */
  leftBehind: string[];
}

export interface ServerCalls {
  /** Calls sent since the watcher started. Compare before and after an act to learn whether it was taken. */
  sent(): number;
  inFlight(): number;
  /** What is still in flight, by name (the Aura actions or the path's last segment), for a wait that timed out. */
  pending(): string[];
  /**
   * Resolves true when nothing that counts is in flight and nothing was sent for `quietMs`, and at least
   * `graceMs` have passed (a click's request can reach the watcher a moment after the click returns).
   * Resolves false on timeout, or when a call that outlived an earlier wait is still in flight. With `strict`, a
   * call that outlived an earlier wait is waited on again like any other, for the whole `timeoutMs`.
   */
  settled(page: Page, o?: { quietMs?: number; timeoutMs?: number; graceMs?: number; strict?: boolean }): Promise<boolean>;
  /** What the last `settled` found; undefined before the first wait. */
  last(): WaitOutcome | undefined;
}

export interface WatchOptions {
  /** Aura action names of reads that may never be answered. Default `HANGING_READS`. */
  hangs?: readonly string[];
  /** After how long a hanging read is left behind. Default 8 s. */
  stuckMs?: number;
  /** A call that took longer than this is logged as slow. Default 15 s. */
  slowMs?: number;
}

/** The names of a call: its Aura actions (one request can batch several), else the path's last segment. Never the body: it holds the page's token. */
const namesOf = (r: Request): string[] => {
  let body = "";
  try {
    body = r.postData() ?? "";
  } catch {
    body = "";
  }
  try {
    body = decodeURIComponent(body);
  } catch {
    // A malformed escape: the raw form still carries the descriptors.
  }
  const actions = [...new Set([...body.matchAll(/ACTION\$([A-Za-z0-9_]+)/g)].map((m) => m[1]!))];
  if (actions.length) return actions;
  let last = "?";
  try {
    last = new URL(r.url()).pathname.split("/").filter(Boolean).slice(-1)[0] ?? "?";
  } catch {
    // keep "?"
  }
  return [last];
};

interface Call {
  name: string;
  at: number;
  /** Every action the request carries is a known hanging read. */
  mayHang: boolean;
  /** It was still in flight when a whole wait gave up. */
  outlived: boolean;
  /** Said once in the log as left behind. */
  told: boolean;
}

/**
 * `onTrouble` hears what went wrong between the page and the org, in one line each: a call that failed on the
 * network, a call the org answered with an error status, an Aura action that came back in state ERROR (with the
 * org's own message), a call that took longer than 15 s, a wait that ended with calls in flight, a hanging read
 * left behind. Without it a run can only say "the page did not load"; with it, why.
 */
export function watchServerCalls(context: BrowserContext, onTrouble: (line: string) => void = () => {}, opts: WatchOptions = {}): ServerCalls {
  const hangs = new Set(opts.hangs ?? HANGING_READS);
  const STUCK_MS = opts.stuckMs ?? 8_000;
  const SLOW_MS = opts.slowMs ?? 15_000;
  const open = new Map<Request, Call>();
  let sent = 0;
  let lastChange = Date.now();
  let outcome: WaitOutcome | undefined;
  const counts = (r: Request) => IS_SERVER_CALL.test(r.url()) && !IS_NOISE.test(r.url());
  const nameOf = (r: Request) => open.get(r)?.name ?? namesOf(r).join("+");
  context.on("request", (r) => {
    if (!counts(r)) return;
    sent++;
    const names = namesOf(r);
    open.set(r, { name: names.join("+"), at: Date.now(), mayHang: names.every((n) => hangs.has(n)), outlived: false, told: false });
    lastChange = Date.now();
  });
  const done = (r: Request): Call | undefined => {
    const c = open.get(r);
    if (open.delete(r)) lastChange = Date.now();
    return c;
  };
  const secs = (ms: number) => Math.round(ms / 1000);
  const isPage = (r: Request) => r.resourceType() === "document" && /salesforce\.com|force\.com/.test(r.url());
  context.on("requestfinished", (r) => {
    const c = done(r);
    if (c && Date.now() - c.at > SLOW_MS) onTrouble(`slow call: ${c.name} took ${secs(Date.now() - c.at)} s`);
  });
  context.on("requestfailed", (r) => {
    const c = done(r);
    if (c || isPage(r)) onTrouble(`call failed on the network: ${isPage(r) ? "page load" : (c?.name ?? nameOf(r))} — ${r.failure()?.errorText ?? "no reason given"}${c ? ` after ${secs(Date.now() - c.at)} s` : ""}`);
  });
  context.on("response", (resp) => {
    const r = resp.request();
    if (!counts(r) && !isPage(r)) return;
    if (resp.status() >= 400) return onTrouble(`the org answered ${resp.status()} to ${isPage(r) ? "a page load" : nameOf(r)}`);
    if (!/\/aura\?/.test(r.url())) return;
    const name = nameOf(r);
    // An Aura call can fail inside a 200: the action's state is ERROR and the org's reason is in its message.
    void resp
      .text()
      .then((body) => {
        if (!body.includes('"state":"ERROR"') && !body.includes('"exceptionEvent":true')) return;
        const why = [...body.matchAll(/"message":"((?:[^"\\]|\\.){1,300})/g)].map((m) => m[1]).filter((t) => !/^\s*$/.test(t ?? ""));
        onTrouble(`the org refused ${name}: ${[...new Set(why)].slice(0, 2).join(" | ") || "state ERROR, no message"}`);
      })
      .catch(() => {});
  });

  const uniq = (cs: Call[]) => [...new Set(cs.map((c) => c.name))];
  const finish = (start: number, settled: boolean, pending: Call[], timedOut: boolean): boolean => {
    const now = Date.now();
    const behind = [...open.values()].filter((c) => c.mayHang && now - c.at >= STUCK_MS);
    const fresh = behind.filter((c) => !c.told);
    for (const c of fresh) c.told = true;
    if (fresh.length) onTrouble(`left behind a read with no answer after ${secs(STUCK_MS)} s (known to hang, not waited on): ${uniq(fresh).join(", ")}`);
    if (!settled) {
      const list = pending.map((c) => `${c.name} (${secs(now - c.at)} s)`);
      onTrouble(`${timedOut ? `not settled after ${secs(now - start)} s` : "not settled"}: still in flight: ${[...new Set(list)].slice(0, 5).join(", ") || "nothing named"}`);
    }
    outcome = { settled, ms: now - start, pending: uniq(pending), leftBehind: uniq(behind) };
    return settled;
  };

  return {
    sent: () => sent,
    inFlight: () => open.size,
    pending: () => [...open.values()].map((c) => c.name),
    last: () => outcome,
    async settled(page, o = {}) {
      const quietMs = o.quietMs ?? 1200;
      const graceMs = o.graceMs ?? 300;
      const start = Date.now();
      const until = start + (o.timeoutMs ?? 20_000);
      const step = Math.max(10, Math.min(150, Math.floor(quietMs / 4)));
      // What holds this wait: everything in flight, except a hanging read past its cut-off and, unless the wait is
      // strict, a call that outlived an earlier wait (the latter still makes the answer false).
      const holding = (now: number) => [...open.values()].filter((c) => (o.strict || !c.outlived) && !(c.mayHang && now - c.at >= STUCK_MS));
      while (Date.now() < until) {
        const now = Date.now();
        if (holding(now).length === 0 && now - lastChange >= quietMs && now - start >= graceMs) {
          const still = [...open.values()].filter((c) => c.outlived);
          return finish(start, still.length === 0, still, false);
        }
        await page.waitForTimeout(step);
      }
      const now = Date.now();
      const left = holding(now);
      // A hanging read younger than its cut-off (a wait shorter than `stuckMs`) is named but not marked:
      // its own cut-off decides it.
      for (const c of left) if (!c.mayHang) c.outlived = true;
      return finish(start, false, [...left, ...[...open.values()].filter((c) => c.outlived && !left.includes(c))], true);
    },
  };
}

/** How long `untilQuiet` waits, in all, for the page to stop talking to the org. */
export const QUIET_BUDGET_MS = 60_000;

const took = (ms: number): string => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;

/**
 * Wait, strictly and once, until nothing that counts is in flight (`settled` with `strict`), for at most `budgetMs` of
 * real time; throw when the page is still talking to the org then. For the read behind a negative answer: data read
 * while a save is in flight shows the old state. The message says how long was actually waited (2026-12-03: two waits
 * were said to be "a minute", and the second returned at once on a call that had outlived the first).
 */
export async function untilQuiet(calls: ServerCalls, page: Page, what: string, o: { budgetMs?: number; quietMs?: number; graceMs?: number } = {}): Promise<void> {
  const t0 = Date.now();
  // The quiet window and the grace are the opportunistic wait's own; a unit test passes short ones.
  const { budgetMs = QUIET_BUDGET_MS, ...windows } = o;
  if (await calls.settled(page, { ...windows, strict: true, timeoutMs: budgetMs })) return;
  const still = calls.last()?.pending ?? calls.pending();
  throw new Error(`the page had not gone quiet ${took(Date.now() - t0)} after ${what}: still in flight: ${[...new Set(still)].slice(0, 5).join(", ") || "nothing named"}. What it did cannot be read yet`);
}
