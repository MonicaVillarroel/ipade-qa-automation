// ══════════════════════════════════════════════════════════
// ── The delivery server — everything already built, from a browser ──
// ══════════════════════════════════════════════════════════
//
// Tier 4: the only module allowed to know everything. It owns no logic — it wires what the
// packages already do to HTTP, and the static UI that has been sitting here unserved.
//
// ── Three decisions worth stating, because each is a refusal ──
//
// 1. NO EXPRESS, and no runtime dependency at all. This repo ships zero runtime deps, and that is
//    a property worth keeping in a base that gets COPIED per client: every dependency is a
//    supply-chain surface and a version conflict in someone else's repo. `node:http` costs a
//    routing table we would have written anyway. MODULE-MAP says so now, with this reason.
//
// 2. LOCALHOST ONLY unless overridden by name. This server serves a client's catalog, prices and
//    org identity. Binding to 0.0.0.0 by default would publish all of it to the network on the
//    first `npm start`, which is not a decision anyone should make by omission.
//
// 3. AN ENDPOINT WITHOUT A BACKEND RETURNS 501, NEVER PLAUSIBLE DATA. The harvested UI calls
//    ~18 endpoints; `rlm-runtime` and `rlm-ui-test` are empty, so several of them have nothing
//    behind them. A stub returning `{items: []}` would make the UI look functional while measuring
//    nothing — the same dishonesty as a green PASS over axes that were never compared. Each such
//    route says which module is missing, so the gap is visible in the browser.
//
// ── The layout inside this module, and why it is split by RESPONSIBILITY rather than by route ──
//
// This file is HTTP glue: the routing table, `sse` / `json` / `serveFile` / `readBody`, the 501 and 404
// tables, and the server's own lifecycle (health, restart, operations). A route here parses the request,
// names ONE operation and writes the answer — nothing else.
//
//   `routes/`    — the streaming handlers (a run, a sweep, a login) that hold a response open for
//                  minutes. Each takes a context object passed IN and sends SSE frames; none reaches
//                  for a global.
//   `services/`  — the operations the dashboard performs that are not HTTP: the run History and the
//                  Recycle Bin over `reports/`, the org registry and its probes, the views over a
//                  capture, the etalon listing, the fixtures, the persona and scenario lists, build
//                  staleness, path safety. Plain functions over explicit dependencies (`paths`, a
//                  profile, a factory, a directory).
//
// Splitting only into route files would not have removed the mixing: the History listing would still
// be re-implemented the day a script or a second route needed it. An operation that lives in
// `services/` is called by whoever needs it next and cannot drift from the route that calls it today.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import {
  type BaselineKind,
  engagementPaths,
  type EngagementPorts,
  type OrgProfile,
  stampId,
} from "@rlm/contracts";
import {
  ConnectionFactory,
  DEFAULT_CAPS,
  DEFAULT_PERSONA_ID,
  assertSafeAlias,
  LOGIN_BROWSERS,
  loadOrgProfile,
  measureOrg,
  writeOrgConfig,
  sfLoginWeb,
  sfCliState,
  sfUndo,
  aliasOwnersFrom,
  openAs,
  writeLocalIdentity,
  OperationBlockedError,
  OperationLocks,
  redactText,
  redactValue,
  runShortId,
  crossProcessSlots,
  exclusiveMinter,
  writeJsonAtomic,
} from "@rlm/infra";
import { type LoadedCapture, readCapture } from "@rlm/discovery";
import { axisById } from "@rlm/platform";
import { configurableAttributesFor, defaultNamingPolicy, testDataNameFormat } from "@rlm/runtime";
import {
  compareOptionsFrom,
  freezeCatalog,
  listBaselines,
  recordCodeOf,
  runCatalogRegression,
  runDiscovery,
  type FlowScenario,
} from "@rlm/run";
import { renderRegressionReport } from "@rlm/report";
import { postApiRun } from "./routes/api-run";
import { BROWSER_PARALLEL_MAX, postBulk, SECONDS_PER_BATCH } from "./routes/bulk";
import { postUiRun } from "./routes/ui-run";
import { stopInFlight, type InFlightRun } from "./routes/in-flight";
import { type OpenRunAs } from "./routes/run-as";
import { connectIdentity, loginBrowserFromEnv, loginPersona } from "./routes/persona-login";
import { addOrg, type OrgAddRequestBody } from "./routes/org-add";
import { searchAccounts } from "./services/accounts";
import { isInOrgPath, openOrgInBrowser } from "./services/org-open";
import { downloadName, OLD_WORD, reportWithVideo, standaloneReport } from "./services/report-download";
import { baselineFileFor, baselineStatus } from "./services/baselines";
import { buildStaleness, projectId, STARTUP_SHA, staleRunWarning } from "./services/build";
import {
  axisRows,
  captureFilters,
  captureProducts,
  captureSummary,
  catalogHierarchy,
  profileStatus,
} from "./services/capture-views";
import { listReports, markExamples, unfinishedRuns, updateHistoryMeta } from "./services/history";
import { listLocations } from "./services/locations";
import { readPickerFields } from "./services/picker-fields";
import {
  authStatus,
  describeActiveOrg,
  limitsSummary,
  listOrgs,
  onboardStatus,
  orgByAlias,
  orgEntryByAlias,
  sandboxRows,
} from "./services/orgs";
import { reportLookupIn, reportOrgOf, reportRequestFor, reportsRoot } from "./services/reports";
import { safeJoin } from "./services/safe-path";
import { describePersonas, fitnessOf } from "./services/personas";
import { loginAsMinter } from "@rlm/ui-test";
import { IdentityGuard, RUN_STARTS } from "./services/identity-guard";
import { describeScenarios } from "./services/scenarios";
import { listTrash, restoreRuns, sweepExpiredTrash, trashRuns } from "./services/trash";

// The helpers that moved into `services/` stay on this module's public surface: `index.ts` re-exports
// everything here, and a test or a script that imported them from `@rlm/app` must keep compiling.
export { newestSourceMtime, staleSources } from "./services/build";
export { runDirOf, safeJoin } from "./services/safe-path";

export interface ServerOptions {
  /** Engagement root — `custom/{client}`. Every artifact path derives from it. */
  engagementRoot: string;
  /** Org config to operate on: `custom/{client}/org/{org}.json`. */
  orgConfigPath: string;
  port?: number;
  /**
   * Bind address. Defaults to loopback ON PURPOSE — see decision 2 in the header. Pass
   * "0.0.0.0" only when publishing a client's catalog to the network is the actual intent.
   */
  host?: string;
  /** Directory holding index.html and the app-*.js files. */
  publicDir?: string;
  toolVersion?: string;
  /**
   * The engagement's port adapters, passed IN by whoever invokes the server — the base never
   * imports an engagement (ARCHITECTURE — Ports & Adapters). Optional: without it the base
   * defaults apply, which is what "adapters override, they do not fill blanks" means.
   */
  ports?: EngagementPorts;
  /**
   * The engagement's flow scenarios, passed IN for the same reason `ports` is: the base never
   * imports an engagement. Without them `/api/core/run` can still run the base's standard steps,
   * but no client custom step and no client quote fields — so a run started from the browser would
   * quietly be a different run from the same scenario on the CLI. It names the scenario it used.
   */
  scenarios?: readonly FlowScenario[];
  /**
   * The test library: tests written as scripts (`tests/`), listed and started as child processes. Supplied by
   * the composition root, because the library lives outside the engine modules. Absent → the routes answer 501.
   */
  tests?: TestLibraryPort;
}

/** One test as the Tests page lists it. Extra manifest fields pass through untouched. */
export interface TestLibraryEntry {
  id: string;
  kind: string;
  title: string;
  orgs: string[];
  [field: string]: unknown;
}

export interface TestLibraryPort {
  list(): TestLibraryEntry[];
  /** Starts the script for `id` on `org`; every line it reports goes to `onEvent`. Throws when it may not start. */
  /** The tests at work on `org` right now (runs, proofs, live sessions), by id. Empty or absent → none. */
  atWork?(org: string): string[];
  /**
   * The same sessions with what the status strip needs: which test, what it is doing (run, proof, live session)
   * and since when. They come from the kit's slot files, so a run started from the command line or by another
   * chat is listed too, not only the ones this server started.
   */
  sessions?(org: string): Array<{ test: string; kind: string; since: string; pid?: number; by?: string }>;
  /**
   * Start a run. Since B3 (docs/REDESIGN.md §11.3, 2026-12-04) the composition root's port puts it in the org's queue
   * and starts it when its turn comes; it may report `{ ev: "queued", position, why }` while it waits. `sample` and
   * `inputs` only for a test that declares inputs (`check` refuses them otherwise).
   */
  start(
    id: string,
    o: { org: string; keep?: boolean; sample?: string; inputs?: Record<string, unknown> },
    onEvent: (e: Record<string, unknown>) => void,
  ): { stop(): void | Promise<unknown>; finished: Promise<{ code: number }>; running?(): boolean; entry?: string };
  /** The ids of the tool's own example tests (not the client's): History shows their kind as "example". */
  exampleIds?(): string[];
  // ── B3 (2026-12-04): each throws an error carrying `status` (400, 404, 409) when it refuses ──
  /** The values of one run checked by the kit before anything is queued. */
  check?(id: string, o: { org: string; sample?: unknown; inputs?: unknown }): void;
  /** A capture-backed field's choices from the org's current capture, with the capture's id and age. */
  choices?(id: string, field: string, o: { org: string; products?: string[] }): unknown;
  /** The org's queue: who waits, for which resource, who started it. */
  queue?(org: string): { live: readonly object[]; skipped: readonly object[] };
  /** Take an entry out of the queue (a started child is stopped first). */
  dequeue?(org: string, entry: string): { removed: boolean; stopped: number | null };
  /** Stop a run started elsewhere: SIGTERM to the pid in its slot file. */
  stopElsewhere?(org: string, t: { id?: string; pid?: number }): { pid: number; test: string; kind: string };
  /** The runs this server drives (waiting or running), so that a restart is refused only while one of them runs. */
  ownRuns?(): Array<{ test: string; running: boolean }>;
}

/** The status a port's refusal carries (`PortRefusal` of the composition root), else `fallback`. */
const refusalStatus = (e: unknown, fallback: number): number => {
  const s = (e as { status?: unknown }).status;
  return typeof s === "number" && s >= 400 && s < 600 ? s : fallback;
};

// In-flight runs, so a Stop can reach one — the shape and its two stop channels live in
// `routes/in-flight.ts`, shared with the three routes that register here. Keyed by runId, and the
// entry is deleted in the route's `finally` — a registry that keeps finished runs would let a Stop
// "succeed" against a run that ended minutes ago.

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".jpg": "image/jpeg",
};

/** Routes the harvested UI calls that have no module behind them yet, and what is missing. */
const NOT_BUILT: Record<string, string> = {
  // `/api/core/run` used to be here, refused on the argument that a flow run writes to a client org
  // and so should stay a deliberate CLI act — an accidental click is not an authorisation.
  //
  // The owner overruled it (2026-07-29), which is their call to make. What the argument bought is
  // still kept, as mechanism rather than as absence: the two-check write gate is unchanged, cleanup
  // is on by default, every created id is in the ledger before the next call, the run holds the org's
  // data-plane slot so a stray second click queues instead of interleaving, and the run is STOPPABLE
  // — which the CLI only had through Ctrl-C. The refusal was protecting against an unstoppable,
  // untracked write; none of that is what shipped.
  // `/api/ui/run` used to be here, and BOTH halves of its reason expired: `rlm-ui-test` is built and
  // one browser on one CLI session drives steps 1-11 green on this org. It is a route now — see
  // `routes/ui-run.ts`, which states what it deliberately does NOT take from the CLI (`--headed`,
  // `--slow`) and why a second concurrent request queues rather than racing.
  // `/api/core/baseline/capture` used to be here — the path is now `/api/core/baseline/freeze`, because
  // "capture" already names the discovery artifact the act reads FROM — refused on the argument that "freezing is a deliberate
  // act behind `npm run freeze`, not a button". Half of that was right and it is kept: the act is still
  // deliberate, and every refusal that guarded it — an unreadable axis, a weak key, an existing label —
  // still applies, because the route calls the SAME `freezeCatalog` the CLI does. What was wrong is the
  // conclusion. A refusal is not what made freezing safe; the refusals inside it are. Leaving the route
  // at 501 is what would have produced the unsafe version, because the button was going to be built
  // either way and the cheap way to build it is a route that writes the file.
  "/api/core/discover-scope": "the scope preview is not built; `scope.json` in a capture has the numbers",
  // `/api/core/pcm` used to be here, and its stated reason was FALSE: "no consumer yet" while the
  // Attributes and Structure tabs both fetched it, so both rendered the refusal text as their content
  // on every open. It is GONE rather than built, because what it promised does not exist in this
  // platform — its consumers expected a `{attributes: {[productId]: …}, bundles: {[parentId]: …}}`
  // graph, and a capture holds flat rows per axis keyed business-naturally. Building that shape would
  // have meant a second model of the catalog living in the delivery layer. `/api/core/rows?axis=`
  // serves the same tabs from the capture itself.
  // `/api/restart` used to be here. It is BUILT now, and the refusal it replaced was half right: a
  // process genuinely cannot restart itself while holding the port. What it can do is exit with a
  // code the launcher understands, which is why the button works under `scripts/launch.mjs` and says
  // so plainly when the server was started some other way.
};

// A 501 whose body is valid JSON reads as a SUCCESSFUL answer to any caller that does not check
// `resp.ok` — and the harvested UI has both kinds of caller. `/api/onboard-status` was 501 and
// the shell's `try { (await fetch()).json() }` never threw, so `hasSandboxes: undefined` became
// "no orgs configured" and the welcome screen owned the page while an org was connected. The
// lesson is not "stop returning JSON" (a machine-readable refusal is the point) but: a question
// this base CAN answer must be answered, not refused. Refusals are for missing modules.

/**
 * The org routes the harvested UI speaks, and the one place the two models disagree.
 *
 * That UI treats an org as **runtime state the user adds through the browser** — POST a new
 * sandbox, click Connect, switch the active one. This base treats an org as an **engagement
 * input, hand-authored and in git** (`custom/{client}/org/{org}.json`, DATA-LAYOUT §4),
 * because an org config carries the write-gate permission and its stated reason, and a
 * permission granted through a browser form is one nobody reviewed.
 *
 * So the READ half is wired — the UI can see and switch between the orgs the engagement
 * declares. The WRITE half is split by that reason: ADDING an org is built (2026-09-24), because
 * the file it writes is `org:add`'s and grants no permission — `writesAllowed` stays a hand edit;
 * `connect` still answers 501 by name, and persona/org login goes through `/api/core/personas/login`. Without this, `/api/sandboxes/active`
 * 404s and the UI shows "No org is connected yet" while an org is connected and
 * authenticated: a false statement, which is worse than an empty screen.
 */
const ORG_WRITE_NOT_BUILT: Record<string, string> = {
  // `add` is BUILT now (`POST /api/sandboxes`, routes/org-add.ts) — on the condition this entry used to
  // state as its refusal: the file it writes carries no permission, so nothing a browser grants is unreviewed.
  connect:
    "authentication is a terminal act: `sf org login web --alias <alias>`. The server cannot " +
    "complete an interactive OAuth flow it does not own",
};

/**
 * Server-sent events over `node:http`, and the frame shape is `data: {json}\n\n`.
 *
 * Taken from the harvested tool's `setupSse` (HARVEST — its `src/utils/sse.ts`), minus Express:
 * headers, `flushHeaders` so the first line reaches the browser before the run starts, and a
 * swallowed write error because a client that closed the tab is not this server's problem.
 *
 * `X-Accel-Buffering: no` is the one addition. Without it a reverse proxy may buffer the whole
 * stream and deliver it at the end, which turns a live log into a log — the difference being the
 * entire point of streaming a run that takes minutes.
 */
function sse(res: ServerResponse): (event: object) => void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  return (event: object) => {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      /* the client may have disconnected — the run continues, because stopping it is a decision */
    }
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    // The UI is same-origin; no caching of live state.
    "Cache-Control": "no-store",
  });
  res.end(text);
}

/**
 * Serve a file, and make the browser REVALIDATE it every time.
 *
 * ── Why this is a correctness fix and not a performance one ──
 *
 * It sent `Content-Type` and nothing else: no `Cache-Control`, no `ETag`, no `Last-Modified`. With no
 * validator at all a browser is free to reuse its copy WITHOUT asking, and it does — which is how a
 * Restart button that works when driven by `curl` does nothing when clicked, because the page is
 * running the previous `app-shell.js`. Same defect family as a server holding stale modules, one
 * layer out: the artifact is consistent and describes code nobody is running.
 *
 * `no-cache` does not mean "do not store" — it means store it and always ask. With an `ETag` the ask
 * is a 304 with no body, so the cost of never being wrong here is one conditional request per asset
 * on a loopback connection.
 *
 * A weak validator built from size + mtime, not a content hash: it changes on every write, which is
 * the only property needed, and hashing every asset on every request buys nothing on localhost.
 */
function serveFile(res: ServerResponse, file: string, req?: IncomingMessage): void {
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  let etag: string | undefined;
  let lastModified: string | undefined;
  let size: number | undefined;
  try {
    const s = statSync(file);
    size = s.size;
    etag = `W/"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`;
    lastModified = new Date(s.mtimeMs).toUTCString();
  } catch {
    // Unreadable stat is not a reason to refuse the file — serve it unvalidated rather than 500.
  }

  if (etag && req?.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
    res.end();
    return;
  }

  // ── A byte range: what a browser asks for to move about in a video ──
  //
  // Without it a <video> can only play from the start: every seek re-asks for "bytes=N-", got the whole
  // file with a 200, and the player gave up on seeking (seen 2026-12-02 on an 18-minute run video).
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req?.headers["range"] ?? ""));
  if (range && size !== undefined && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Type": type,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
      ...(etag ? { ETag: etag } : {}),
    });
    const part = createReadStream(file, { start, end });
    part.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    part.pipe(res);
    return;
  }

  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control": "no-cache",
    "Accept-Ranges": "bytes",
    ...(size !== undefined ? { "Content-Length": size } : {}),
    ...(etag ? { ETag: etag } : {}),
    ...(lastModified ? { "Last-Modified": lastModified } : {}),
  });
  // `pipe` forwards data and NOT errors, so a file that vanishes between the `existsSync` its caller
  // did and this read emitted an unhandled `error` on the stream — an uncaught exception that takes
  // the process down. The headers are already sent by here, so there is no status left to change:
  // ending the response is the whole of what can still be done honestly.
  const stream = createReadStream(file);
  stream.on("error", () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

/** A request this server refuses as malformed or foreign — answered with `status`, before any work starts. */
export class RequestRefusedError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 413 | 415 | 428,
    message: string,
  ) {
    super(message);
    this.name = "RequestRefusedError";
  }
}

/** The largest body any route here takes — a run request is a few KB; anything near this is not one. */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * The request body as a JSON OBJECT, or a refusal. It used to turn a parse error into `{}` — and `{}` on the
 * run routes is a complete request: the default scenario, a product chosen by role, cleanup on. A malformed
 * body therefore STARTED A WRITE RUN with defaults. And it read without a limit. Now: empty → `{}` (no
 * fields given), unparseable or not an object → 400, larger than `MAX_BODY_BYTES` → 413.
 */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new RequestRefusedError(413, `request body larger than ${MAX_BODY_BYTES} bytes`);
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch (e) {
    throw new RequestRefusedError(400, `the request body is not valid JSON (${(e as Error).message}) — nothing was started`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RequestRefusedError(400, "the request body must be a JSON object — nothing was started");
  }
  return parsed as Record<string, unknown>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Why a state-changing request is refused, or null. One guard for every mutation route, at the door:
 *
 *   · `Host` must name this machine — a page that resolved its own domain to 127.0.0.1 (DNS rebinding)
 *     arrives with ITS host name and is refused;
 *   · `Origin`, when the browser sends one, must be this server — any page in the operator's browser could
 *     otherwise POST to a localhost port and start a write run against a client's org;
 *   · a body must be `application/json` — the cross-site requests a browser sends without a preflight are
 *     `text/plain` and forms, so this closes the rest. A same-origin page and a CLI are unaffected.
 *
 * Measured before: a POST with `Origin: https://foreign.example` and `Content-Type: text/plain` was
 * answered 200 and changed state.
 */
export function refuseForeignMutation(req: IncomingMessage, boundHost: string): RequestRefusedError | null {
  const hostHeader = req.headers.host ?? "";
  const hostname = hostHeader.replace(/:\d+$/, "");
  const allowed = LOOPBACK_HOSTS.has(boundHost) ? LOOPBACK_HOSTS : new Set([...LOOPBACK_HOSTS, boundHost]);
  if (!allowed.has(hostname)) {
    return new RequestRefusedError(403, `refused: Host "${hostHeader}" is not this server`);
  }
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      /* unparseable origin — refused below */
    }
    if (originHost !== hostHeader) return new RequestRefusedError(403, `refused: a request from ${origin} may not change this server's state`);
  } else if (origin === "null") {
    return new RequestRefusedError(403, "refused: an opaque origin may not change this server's state");
  }
  const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (hasBody && type !== "application/json") {
    return new RequestRefusedError(415, `refused: a request body must be application/json, not "${type || "none"}"`);
  }
  return null;
}

/** The header every dashboard page sends with its API calls: the org it was LOADED on. */
export const PAGE_ORG_HEADER = "x-rlm-org";

/**
 * Routes that act on the active org — start a run, read the org, write a capture, a baseline or a report's state,
 * sign a persona in. A page must say which org it acts for; without the header it is refused, so a page loaded
 * before this rule existed cannot act either.
 */
const ORG_SCOPED_MUTATIONS: ReadonlySet<string> = new Set([
  "/api/core/run",
  "/api/ui/run",
  "/api/core/bulk",
  "/api/ui/bulk",
  "/api/core/discover",
  "/api/core/catalog/regression",
  "/api/core/baseline/freeze",
  "/api/core/personas/login",
  "/api/core/personas/connect",
  "/api/history/meta",
  "/api/history/delete",
  "/api/trash/restore",
]);

/**
 * Why a request from a page is refused because the page belongs to ANOTHER org, or null.
 *
 * The active org is one value per server, switched from any tab. A second tab still showing org A after the
 * first switched the server to B would otherwise start its run, its freeze or its discovery on B under A's
 * labels — the page reloads only itself. So the page names its org on every call and the SERVER compares,
 * before routing; a check in the page alone is a check the stale page itself would have to run. A mismatch is
 * 409 on any route, read or write; a missing claim is refused only on the routes that act.
 */
export function refuseStaleOrg(req: IncomingMessage, path: string, activeOrg: string): RequestRefusedError | null {
  if (!path.startsWith("/api/")) return null;
  const raw = req.headers[PAGE_ORG_HEADER];
  const claimed = Array.isArray(raw) ? raw[0] : raw;
  if (claimed !== undefined && claimed !== activeOrg) {
    return new RequestRefusedError(
      409,
      `refused: this page was opened on "${claimed}" and the tool is now on "${activeOrg}" — reload the page. Nothing was started or changed.`,
    );
  }
  if (claimed === undefined && req.method === "POST" && ORG_SCOPED_MUTATIONS.has(path)) {
    return new RequestRefusedError(
      428,
      `refused: the request does not say which org it acts for (header ${PAGE_ORG_HEADER}) — reload the page. Nothing was started or changed.`,
    );
  }
  return null;
}

/** The active org and the config file it came from — one value, replaced whole, never half-updated. */
interface ActiveContext {
  readonly profile: OrgProfile;
  /** The file this profile was read from — what a printed command and a restart name. */
  readonly configPath: string;
}

export function createAppServer(opts: ServerOptions) {
  const paths = engagementPaths(opts.engagementRoot);
  const reportsDir = reportsRoot(paths);
  const publicDir = opts.publicDir ?? join(__dirname, "public");
  const orgDir = dirname(opts.orgConfigPath);
  // The ui plane is shared with every other process on this machine (a CLI `e2e:ui` beside this server, a
  // second server): one browser session pool per org, whoever drives it. See `crossProcessSlots`.
  // Keyed by the org's instance, read from its config — so a CLI run from another checkout on the same
  // sandbox contends for the same slot.
  // The ui cap is the ORG's (`caps.ui` in its config, default 1), read per call from the same config the slot
  // key comes from, so a switched-to sandbox carries its own width.
  const profileOf = (org: string) => listOrgs(orgDir).find((o) => o.profile?.org === org)?.profile;
  const locks = new OperationLocks(DEFAULT_CAPS, {
    crossProcess: crossProcessSlots((org) => profileOf(org)?.instanceUrl),
    capOf: (org, plane) => (plane === "ui" ? profileOf(org)?.caps?.ui : undefined),
  });
  // ── The active org: ONE value, a profile AND the file it came from, replaced together ──
  //
  // It was `let profile` and `opts.orgConfigPath`, and only the first moved on a switch: after switching to B the
  // dashboard still printed A's config in every terminal command it composed, and the bulk "run it from a
  // terminal" line would have swept A. Every request takes a SNAPSHOT of this at its start and uses only that,
  // so a run that awaits for minutes keeps the org it started on whatever another tab switches meanwhile.
  let active: ActiveContext = loadActive(opts.orgConfigPath);
  function loadActive(configPath: string): ActiveContext {
    const entry = listOrgs(dirname(configPath)).find((e) => e.file === basename(configPath));
    // The registry's verdict, not just the loader's: a config that is fine alone but ambiguous beside another
    // (one org id or alias in two files) is not started on — which org it is would be a matter of file order.
    if (entry?.error) throw new Error(entry.error);
    return { profile: loadOrgProfile(configPath), configPath };
  }
  /** Runs currently writing to an org, so `/api/core/run/stop` has something to reach. */
  const inFlight = new Map<string, InFlightRun>();
  /** Tests from the library that are running now, by test id. */
  const testRuns = new Map<string, ReturnType<TestLibraryPort["start"]>>();
  /** The tests this server drives that are running now (not merely waiting in the queue). */
  const ownRunning = (): string[] =>
    opts.tests?.ownRuns
      ? opts.tests.ownRuns().filter((r) => r.running).map((r) => r.test)
      : [...testRuns.entries()].filter(([, h]) => (h.running ? h.running() : true)).map(([id]) => id);
  /** The org's queue as strip lines (additive to `/api/operations`' `queued`); a queue that cannot be read shows nothing. */
  const queueStrip = (org: string): Array<Record<string, unknown>> => {
    let q: ReturnType<NonNullable<TestLibraryPort["queue"]>> | undefined;
    try {
      q = opts.tests?.queue?.(org);
    } catch {
      return [];
    }
    if (!q) return [];
    return [...q.live, ...q.skipped].map((e) => {
      const x = e as Record<string, unknown>;
      return {
        org,
        plane: "test",
        type: `test:${String(x["kind"] ?? "run")}`,
        detail: `${String(x["test"] ?? "")}${x["sample"] ? ` · sample ${String(x["sample"])}` : x["ownValues"] ? " · own values" : ""}`,
        enqueuedAt: x["enqueuedAt"],
        position: x["position"] ?? null,
        entry: x["entry"],
        by: x["by"],
        resource: x["resource"],
        state: x["state"],
        alone: x["alone"] === true,
      };
    });
  };

  // ONE factory for the server's lifetime, beside `locks` — never inside a closure. `profile` is
  // reassigned when the active sandbox changes, so the factory is keyed by org and asked each time: a
  // new org yields a new connection, the same org reuses one. A factory built per call would cache
  // nothing, and the UI route below would be back to two strategies for one run.
  // It is also where a Login-As persona's API session is minted (`loginAsMinter`, a headless browser) on an org whose
  // personas are reached that way; on any other org it is never called.
  // Every switch is made under an exclusive lease on that org's ui plane — `exclusiveMinter` says why. The org is
  // named from the instance the switch targets, through the same configs the slots are keyed by.
  const orgOfInstance = (url: string) => {
    const host = (u: string | undefined) => {
      try {
        return u ? new URL(u).host : undefined;
      } catch {
        return undefined;
      }
    };
    return listOrgs(orgDir).find((o) => host(o.profile?.instanceUrl) === host(url))?.profile?.org;
  };
  const factory = new ConnectionFactory(undefined, { loginAs: exclusiveMinter(loginAsMinter(), locks, orgOfInstance) });
  // The org is passed, never read here: a closure reading the active org at call time is how a request that
  // awaited across a switch came to query the other org.
  const connection = (p: OrgProfile) => factory.get(p).conn;

  // ONE reading of the org for every door that takes a capture — the discover button and the catalog
  // regression. The engagement's policies, the same ones the CLI passes: without them the browser door ran
  // discovery under the base defaults while the CLI ran it under the engagement's — two doors producing
  // different captures from the same button, which this project treats as a defect rather than a difference.
  const discoverNow = (profile: OrgProfile) => {
    const now = new Date();
    return runDiscovery({
      profile,
      paths,
      conn: connection(profile),
      now,
      shortHash: stampId(now, "web").slice(-3) + "web",
      toolVersion: opts.toolVersion ?? "0.0.0",
      locks,
      ...(opts.ports?.scope ? { scopePolicy: opts.ports.scope } : {}),
      ...(opts.ports?.field ? { fieldPolicy: opts.ports.field } : {}),
    });
  };
  // WHO a run acts as: the persona the browser's selector sent, through the same `openAs` the CLI doors
  // call, on THIS factory so each identity's credentials are cached once per server. Reads that only
  // populate the forms — accounts, products, limits — stay on `connection()`, the org's own alias:
  // a picker must list what exists, not what the persona under test happens to be allowed to see.
  // The profile is the RUN's, passed by the route from its own snapshot — never read here at call time.
  const openRunAs: OpenRunAs = (persona, forProfile) =>
    openAs(forProfile, opts.ports, { ...(persona ? { requested: persona } : {}), factory });
  /** One interactive login at a time: the CLI listens on one callback port, and so does a person. */
  let loginInFlight: string | null = null;
  const identityGuard = new IdentityGuard();
  /** Who is on an org right now, for the guard: this server's runs, every slot holder, every waiter. */
  const orgActivity = () => ({ inFlight: [...inFlight.values()], active: locks.status(), queued: locks.queued() });
  /** Every alias the tool's configs use — the active org as this request sees it, and every other sandbox. */
  const aliasOwnersNow = (current: OrgProfile) =>
    aliasOwnersFrom([current, ...orgs().flatMap((e) => (e.profile && e.profile.org !== current.org ? [e.profile] : []))]);

  /** The registry on disk, read on every call — an org added while the server runs must appear. */
  const orgs = () => listOrgs(orgDir);

  const server = createServer((req, res) => {
    void handle(req, res).catch((e) => {
      // Never leak a stack to the browser; the message is enough to act on and the server keeps
      // running — one bad request must not take down a long discovery in another tab.
      //
      // ── Why this cannot simply call `json()` ──
      //
      // Three routes stream: they write SSE headers immediately and end the response in their own
      // `finally`. Anything those handlers throw OUTSIDE their inner `try` — building a scenario list,
      // taking a plane cap, formatting the CLI-equivalent line — lands here, on a response that is
      // already over. `res.writeHead` then throws ERR_STREAM_WRITE_AFTER_END *inside the catch of a
      // voided promise*, which is an unhandled rejection, which under Node's default exits the
      // process. A tool that dies because one request failed late is worse than the request failing.
      //
      // So: report only while a report is still possible, and never let the reporting itself throw.
      // A stream that has already begun gets the error as a FRAME, which is what its client is
      // reading — the alternative is a truncated stream that the browser cannot tell from a hang.
      try {
        if (res.writableEnded) return;
        if (res.headersSent) {
          res.write(`data: ${JSON.stringify({ type: "error", message: (e as Error).message })}\n\n`);
          res.end();
          return;
        }
        json(res, e instanceof RequestRefusedError ? e.status : 500, { error: (e as Error).message });
      } catch {
        // The socket is gone, or the response refused the write. Nothing left to tell anyone, and
        // throwing from here is the failure this whole block exists to prevent.
        try {
          res.end();
        } catch {
          /* already destroyed */
        }
      }
    });
  });

  // ── A run and an identity change never overlap on one org — `services/identity-guard.ts` ──
  //
  // A run door is counted as STARTING from this synchronous moment until its handler returns, so an identity
  // change cannot slip into the `await` between a run passing its checks and registering in `inFlight`; and a
  // run is refused while one of its org's identities is being signed in.
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    let runDone: (() => void) | undefined;
    if (req.method === "POST" && RUN_STARTS.has(path)) {
      const begun = identityGuard.beginRun(active.profile.org);
      if ("refused" in begun) return json(res, 409, { error: begun.refused, identityChange: true });
      runDone = begun.done;
    }
    try {
      await route(req, res);
    } finally {
      runDone?.();
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? "/";
    const path = url.split("?")[0] ?? "/";
    // This request's org, fixed now — see `active`. Nothing below reads the mutable value again.
    const ctx = active;
    const profile = ctx.profile;

    // Every state change passes one guard, before routing — see `refuseForeignMutation`.
    if (req.method !== "GET" && req.method !== "HEAD") {
      const refused = refuseForeignMutation(req, opts.host ?? "127.0.0.1");
      if (refused) return json(res, refused.status, { error: refused.message });
    }
    // …and a page that belongs to another org is refused before it can act — see `refuseStaleOrg`.
    const stale = refuseStaleOrg(req, path, profile.org);
    if (stale) return json(res, stale.status, { error: stale.message, staleOrg: true, activeOrg: profile.org });

    // ── the frozen status-strip contract (ARCHITECTURE — Operation locks) ──
    if (path === "/api/operations") {
      // `stale` rides along on the strip's existing 5-second poll rather than getting a route of its
      // own. The run log already warns when a run STARTS on old code, and by then the decision to
      // run has been made — this is what lets the UI ask for a restart BEFORE that, which is the
      // only moment where the warning is free to act on.
      const build = buildStaleness();
      const stale = build.movedOn || build.edited;
      return json(res, 200, {
        // The engine's own locks, and every test session at work on the org (the kit's slots): the strip is the
        // one place that says what is running, whoever started it (2026-12-04).
        active: [
          ...locks.status(),
          ...(opts.tests?.sessions?.(profile.org) ?? []).map((h) => ({
            org: profile.org,
            plane: "test",
            type: `test:${h.kind}`,
            detail: `${h.test}${h.kind === "run" ? "" : h.kind === "proof" ? " · proof" : " · live session"}`,
            startedAt: h.since,
            ...(h.pid !== undefined ? { pid: h.pid } : {}),
            ...(h.by ? { by: h.by } : {}),
          })),
        ],
        // Additive: the strip's `active` contract is unchanged, and a run waiting for its slot now
        // appears beside it with its position — read as queued, never as running or as failed.
        // The kit's queue (B3, 2026-12-04): real entries from the queue's files, whoever started them, each with the
        // entry id a Remove names. A page entry kept for adoption has no position (it is not counted).
        queued: [...locks.queued(), ...queueStrip(profile.org)],
        caps: DEFAULT_CAPS,
        // The Bulk form states its wall-time estimate before launching, and this is the measured
        // half of that arithmetic. Served rather than copied into JavaScript so a re-measurement
        // lands in one place — the browser only multiplies.
        secondsPerBatch: SECONDS_PER_BATCH,
        // The browser door's own concurrency ceiling — served for the same reason as the line above:
        // the route enforces it, so the route is where the number lives, and the form only reads it.
        browserParallelMax: BROWSER_PARALLEL_MAX,
        stale,
        ...(STARTUP_SHA ? { build: STARTUP_SHA.slice(0, 7) } : {}),
        supervised: process.env["RLM_SUPERVISED"] === "1",
      });
    }

    // ══════════════════════════════════════════════════════════
    // ── Restart — the one button that has to refuse more than it obeys ──
    // ══════════════════════════════════════════════════════════
    //
    // It exists because the engagement's scenarios and steps are loaded ONCE at startup, so an edit
    // to them is invisible to a running server: a run then reports steps and a verdict that are true
    // of code nobody has any more. That happened, and it cost a round trip to diagnose.
    //
    // Two refusals, and the first is not negotiable:
    //
    // 1. NEVER while a run is in flight. Exiting mid-run abandons an Account, an Opportunity and a
    //    Quote in a CLIENT-FACING org with the ledger recording them and no cleanup to follow — the
    //    exact orphan state the whole cleanup design exists to prevent. Stop the run first; Stop
    //    already cleans up, and this route names the run so the reader knows what is holding it.
    // 2. Only under a supervisor. A process holding a listening socket cannot re-exec itself without
    //    racing its own port, and the failure mode is a tool that never comes back — the worst
    //    outcome for a button labelled Restart. So it exits with a code and `scripts/launch.mjs`
    //    starts it again. Started any other way, the button says what to do instead of pretending.
    if (path === "/api/restart" && req.method === "POST") {
      // A test this server started is its child: a restart kills it where it stands, with no report and with its
      // records left in the org (measured 2026-12-04). Tests started elsewhere (a command line, another chat) are
      // not this server's children and go on.
      // Runs still waiting in the queue do not hold a restart: the port hands them over and the next server adopts them.
      const running = ownRunning();
      if (running.length > 0) {
        return json(res, 409, {
          restarting: false,
          message:
            `a test is running from this page (${running.join(", ")}) — a restart now would kill it: no report, ` +
            `and its records left in the org. Wait for it to end, or stop it first, then restart.`,
        });
      }
      if (inFlight.size > 0) {
        const runs = [...inFlight.values()].map((r) => r.runId).join(", ");
        return json(res, 409, {
          restarting: false,
          message:
            `a run is in flight (${runs}) — restarting now would leave its records in the org with ` +
            `no cleanup. Stop the run first: Stop cleans up, then restart.`,
        });
      }
      const code = Number(process.env["RLM_RESTART_CODE"] ?? 75);
      if (process.env["RLM_SUPERVISED"] !== "1") {
        return json(res, 501, {
          restarting: false,
          message:
            "this server was not started by scripts/launch.mjs, so nothing is watching to bring it " +
            "back. A process cannot restart itself while holding its port. Stop it and re-run the " +
            "launcher (or your double-click shortcut) to get a working Restart button.",
        });
      }
      // The config this server is ON goes to the launcher's handoff (scripts/lib/restart-handoff.mjs), so the
      // next process starts on it. Without this the launcher re-ran the startup config, and a server switched
      // to another sandbox came back on the first one. Written before answering: a restart that cannot say
      // where it is coming back must not pretend it will.
      const handoff = process.env["RLM_RESTART_HANDOFF"];
      if (handoff) {
        try {
          writeJsonAtomic(handoff, { configPath: ctx.configPath, org: profile.org });
        } catch (e) {
          return json(res, 500, { restarting: false, message: `could not record which org to come back on: ${(e as Error).message}` });
        }
      }
      // Answer FIRST, exit after. A response written during shutdown is a response the browser may
      // never see, and then the page cannot tell "restarting" from "the server died".
      json(res, 200, {
        restarting: true,
        ...(STARTUP_SHA ? { was: STARTUP_SHA.slice(0, 7) } : {}),
        message: "restarting — the page will reload when the tool answers again.",
      });
      // Long enough for the socket to flush, short enough that the browser's poll finds the new
      // process rather than this one still answering as if nothing happened.
      setTimeout(() => process.exit(code), 150);
      return;
    }

    if (path === "/api/core/current-org") {
      // redactValue, not hand-picked fields: an org config carries env var NAMES today, and a
      // future field holding something secret must not become visible by having been forgotten.
      //
      // `configPath` rides along because the Bulk form composes the terminal command for the sweep
      // it is about to run, and that command's first argument is this file. It is a repo-relative
      // path, already printed in the freeze command the sweep route returns — not a secret, and the
      // alternative was a browser typing a path it cannot know.
      return json(res, 200, { org: redactValue(profile), configPath: ctx.configPath });
    }

    // ── the org family (see ORG_WRITE_NOT_BUILT for why the write half is 501) ──

    // The suggested test-data name, from the NamingPolicy port — because the UI had its OWN
    // copy of the rule, and the copy was weaker: it composed `{prefix}_Quote_{MMDD_HHMM}` with
    // the prefix hardcoded (a Zone B convention in Zone A) and NO runShort. That field is
    // mandatory precisely because a second-resolution stamp collides the moment two runs start
    // in the same second — so the duplicate was both a portability leak and the variant that
    // would actually have been used, since it was the one in the form.
    if (path === "/api/core/suggest-name") {
      const q = new URL(url, "http://x").searchParams;
      const kind = q.get("kind") ?? "quote";
      // The form asks for the name it is about to propose, so it states which executor and which
      // scenario it is configuring. Defaulted to API only because this route serves the API form;
      // the UI form passes `method=UI` and gets a name that says so — which is the whole point of
      // moving the method out of the client's prefix.
      const method = q.get("method") === "UI" ? "UI" : "API";
      // The scenario's RECORD code, by the run's own rule — the form names a scenario by its name, and the
      // run puts its code in records. An unknown name passes through, as it would for a scenario with no code.
      const asked = q.get("scenario") ?? "";
      const scenario = asked ? (recordCodeOf(opts.scenarios?.find((s) => s.name === asked)) ?? asked) : "";
      const naming = opts.ports?.naming ?? defaultNamingPolicy;
      // A FORMAT, not a name: the stamp and the run's short id exist only once the run starts, so anything
      // filled in here is a name no record will carry. The form shows this read-only, and the actual name
      // after the run.
      return json(res, 200, {
        format: testDataNameFormat(naming, { kind, method, ...(scenario ? { scenario } : {}) }),
        prefix: naming.testDataPrefix,
        source: opts.ports?.naming ? "engagement policy" : "base default",
      });
    }

    // ── /api/health — WHICH repository is answering, not merely that something is ──
    //
    // Exists because the launcher's port check could not tell those apart. It probed by trying to BIND
    // the port and read "already in use" as "our server is already running" — so any process on 4321
    // satisfied it. Measured, on this machine: a second checkout of this platform was serving 4321, the
    // launcher reported "already running", and the page that came back belonged to the OTHER repository.
    // Liveness answered; identity never asked. Same shape as a gate that greens on the wrong tree.
    // `projectId` (services/build) says why the identity is a hashed root and never a path.
    if (path === "/api/health") {
      // `org` beside `projectId`: the launcher used to ask only WHOSE server this is, and a second launch
      // with a different org config was told "already running" while the page kept serving the first org.
      // The ACTIVE profile, because `/api/sandboxes/active` can switch it at runtime.
      // `pid`, `supervised`, `inFlight` are for the launcher's takeover: it may stop THIS project's
      // server to start fresh, but only one that identified itself, only by the pid it reported, and
      // never while a run is writing to an org. Local-only facts about a local-only process.
      return json(res, 200, {
        projectId: projectId(),
        org: profile.org,
        pid: process.pid,
        supervised: process.env["RLM_SUPERVISED"] === "1",
        inFlight: inFlight.size,
      });
    }

    // Onboarding is answerable here: are any orgs declared, and is one loaded. In this base the
    // answer is yes as soon as `org/{org}.json` exists — an org is a file in git, not a wizard.
    if (path === "/api/onboard-status") {
      return json(res, 200, onboardStatus(orgs()));
    }

    if (path === "/api/sandboxes" && req.method !== "POST") {
      return json(res, 200, sandboxRows(orgs(), profile.org));
    }

    // ══ Add sandbox — `org:add`, from the browser ══
    //
    // Sign in (`sf org login web`), ask the org what it is, write `org/{org}.json` — the same document
    // `npm run org:add` writes, from the same code, and never with `writesAllowed`. `routes/org-add.ts`
    // says why that makes a browser add acceptable where a browser-granted permission is not. Shares the
    // one-login-at-a-time guard with persona login: both are the CLI's callback port and one person.
    if (path === "/api/sandboxes" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as OrgAddRequestBody;
      const choice = loginBrowserFromEnv(process.env["RLM_LOGIN_BROWSER"], LOGIN_BROWSERS);
      if ("refused" in choice) return json(res, 400, { error: choice.refused });
      if (loginInFlight) {
        return json(res, 409, { error: `a login for "${loginInFlight}" is already waiting for its browser — finish or cancel it first` });
      }
      loginInFlight = `new org ${body.alias ?? ""}`.trim();
      const send = sse(res);
      try {
        await addOrg(
          {
            existing: () =>
              orgs()
                .filter((o) => o.profile)
                .map((o) => ({ org: o.profile!.org, alias: o.profile!.alias })),
            validateAlias: assertSafeAlias,
            login: (input) => sfLoginWeb(input),
            measure: (input) => measureOrg(input, factory),
            write: (m) => writeOrgConfig(orgDir, m, new Date().toISOString().slice(0, 10)),
            ...(choice.browser ? { browser: choice.browser } : {}),
            send,
          },
          body,
        );
      } finally {
        loginInFlight = null;
        res.end();
      }
      return;
    }

    if (path === "/api/sandboxes/active" && req.method !== "POST") {
      return json(res, 200, await describeActiveOrg(factory, profile));
    }

    if (path === "/api/sandboxes/active" && req.method === "POST") {
      const body = (await readBody(req)) as { alias?: string };
      // The ENTRY, not just its profile: the switch takes the file it activates from the same registry row, so
      // the profile and the config path can never come from two different places.
      const entry = orgEntryByAlias(orgs(), body.alias);
      const found = entry?.profile;
      if (!entry || !found) {
        return json(res, 404, { error: `no usable org with alias "${body.alias}" in ${orgDir} — an ambiguous or unreadable config cannot be activated` });
      }
      // Refused while anything runs or waits: a queued run is bound to the org it was started on, and
      // switching under it is how a run came to open one org's credentials against another org's ledger,
      // lock and capture. The same rule `/api/restart` applies.
      const busy = inFlight.size + locks.status().length + locks.queued().length;
      if (busy > 0 && found.org !== profile.org) {
        return json(res, 409, {
          error: `${busy} operation(s) running or queued on "${profile.org}" — switch sandboxes once they finish, or stop them first`,
        });
      }
      active = { profile: found, configPath: join(orgDir, entry.file) };
      return json(res, 200, { alias: found.alias, org: found.org });
    }

    const orgRoute = /^\/api\/sandboxes\/([^/]+)\/(status|connect)$/.exec(path);
    if (orgRoute) {
      const [, alias, action] = orgRoute;
      if (action === "connect") {
        return json(res, 501, { error: "not built", because: ORG_WRITE_NOT_BUILT["connect"] });
      }
      const found = orgByAlias(orgs(), decodeURIComponent(alias!));
      if (!found) return json(res, 404, { error: `no org with alias "${alias}"` });
      return json(res, 200, await authStatus(factory, found));
    }

    // "Open Salesforce": the person's own browser, signed in as the tool's connection — see services/org-open.
    if (path === "/api/org/open" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as { path?: string };
      const target = String(body.path ?? "");
      if (target && !isInOrgPath(target)) return json(res, 400, { error: "path must be a page of the org, like /lightning/r/Quote/<id>/view" });
      const outcome = await openOrgInBrowser(profile.alias, target || undefined);
      return json(res, outcome.ok ? 200 : 502, outcome.ok ? { opened: true, org: profile.org } : { error: outcome.message });
    }

    // The status strip's contract — `limitsSummary` says why `dailyUsed` is derived, never counted here.
    if (path === "/api/limits") {
      return json(res, 200, limitsSummary(await connection(profile).limits(), profile.org));
    }

    // What the capture-driven state machine calls a "profile": in this base that IS the capture —
    // `profileStatus` says how a schema mismatch reports its direction.
    if (path === "/api/core/profile-status") {
      return json(res, 200, profileStatus(paths, profile.org));
    }

    // ── Every capture-backed view below answers the same way when there is no capture ──
    //
    // "No capture yet" is an answer, not a server error — the UI should say run discovery. The views
    // themselves are pure over a loaded capture (`services/capture-views`); this is the one place that
    // loads it and turns its absence into the 404 the tabs expect.
    const withCapture = (view: (capture: LoadedCapture) => unknown): void => {
      try {
        return json(res, 200, view(readCapture(paths, profile.org)));
      } catch (e) {
        return json(res, 404, { error: (e as Error).message, hint: "run discovery first" });
      }
    };

    // ══════════════════════════════════════════════════════════
    // ── Run history and the Recycle Bin — `services/history`, `services/trash` ──
    // ══════════════════════════════════════════════════════════
    //
    // Every rule lives in the two stores: what a History row is, how a sweep's children fold into it,
    // what a lock refuses, what a restore refuses, when the 30 days are up. The routes below parse the
    // request and name the operation — a second route or a script that needs the same operation calls
    // the same function, and cannot drift from it.
    // ── The test library: tests written as scripts, run as child processes ──
    if (path === "/api/tests" && req.method === "GET") {
      if (!opts.tests) return json(res, 501, { error: "no test library was handed to this server" });
      const sessions = opts.tests.sessions?.(profile.org) ?? [];
      const queuedTests = queueStrip(profile.org).map((q) => String(q["detail"] ?? "").split(" · ")[0]!);
      const tests = opts.tests.list();
      // How long each test's last finished run took (2026-12-09), by test id, from the rows History lists (the run
      // store's own reading): a person choosing what to run sees what it will cost. Beside the list and not inside
      // it: the list is the port's, as it is. A test never run, or whose last run did not finish, has no entry
      // rather than a guess.
      const tookMs = new Map(listReports(reportsDir, 2000, { org: profile.org }).map((r) => [String(r["runId"]), r["durationMs"]]));
      const durations: Record<string, number> = {};
      for (const t of tests) {
        const last = t["last"] as { runId?: unknown; verdict?: unknown } | null | undefined;
        if (!last || typeof last.runId !== "string" || last.verdict === "STOPPED") continue;
        const ms = tookMs.get(last.runId);
        if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) durations[t.id] = ms;
      }
      return json(res, 200, {
        tests,
        durations,
        org: profile.org,
        running: [...new Set([...ownRunning(), ...sessions.map((h) => h.test)])],
        // Additive (B3, 2026-12-04): the tests waiting in the org's queue, and who holds each session (for Stop's tooltip).
        queued: [...new Set(queuedTests)],
        sessions: sessions.map((h) => ({ test: h.test, kind: h.kind, since: h.since, ...(h.pid !== undefined ? { pid: h.pid } : {}), ...(h.by ? { by: h.by } : {}) })),
      });
    }
    // ── B3 (docs/REDESIGN.md §11.6, 2026-12-04): choices from the capture, the queue, stop from anywhere ──
    //
    // The kit decides every one of them (the composition root's port wraps kit/inputs.ts, kit/plan.ts, kit/queue.ts and
    // kit/slots.ts); this file only maps a refusal's `status` onto the answer.
    if (path === "/api/tests/choices" && req.method === "GET") {
      if (!opts.tests?.choices) return json(res, 501, { error: "the test library handed to this server offers no choices" });
      const q = new URL(url, "http://x").searchParams;
      const id = q.get("id") ?? "";
      const field = q.get("field") ?? "";
      if (!id || !field) return json(res, 400, { error: "id and field are required" });
      const products = (q.get("products") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      try {
        return json(res, 200, opts.tests.choices(id, field, { org: profile.org, ...(products.length ? { products } : {}) }));
      } catch (e) {
        return json(res, refusalStatus(e, 500), { error: (e as Error).message });
      }
    }
    if (path === "/api/queue" && req.method === "GET") {
      if (!opts.tests?.queue) return json(res, 501, { error: "the test library handed to this server has no queue" });
      return json(res, 200, { ...opts.tests.queue(profile.org), org: profile.org });
    }
    if (path === "/api/queue/remove" && req.method === "POST") {
      if (!opts.tests?.dequeue) return json(res, 501, { error: "the test library handed to this server has no queue" });
      const body = await readBody(req);
      const entry = typeof body["entry"] === "string" ? body["entry"] : "";
      if (!/^[\w.-]{1,128}$/.test(entry)) return json(res, 400, { error: "entry: the id of a queue entry (GET /api/queue lists them)" });
      const r = opts.tests.dequeue(profile.org, entry);
      if (!r.removed) return json(res, 404, { error: `no entry ${entry} in the queue of ${profile.org}: it was started or removed meanwhile` });
      return json(res, 200, r);
    }
    if (path === "/api/tests/run" && req.method === "POST") {
      if (!opts.tests) return json(res, 501, { error: "no test library was handed to this server" });
      const body = await readBody(req);
      const id = typeof body["id"] === "string" ? body["id"] : "";
      if (!id) return json(res, 400, { error: "id is required" });
      if (body["keep"] !== undefined && typeof body["keep"] !== "boolean") return json(res, 400, { error: "keep: true or false" });
      if (body["follow"] !== undefined && typeof body["follow"] !== "boolean") return json(res, 400, { error: "follow: true or false" });
      if (testRuns.has(id) || opts.tests.ownRuns?.().some((r) => r.test === id)) return json(res, 409, { error: `test ${id} is already running or waiting from this dashboard` });
      const sample = body["sample"];
      const inputs = body["inputs"];
      // The kit's own checks, before anything is queued: a wrong value is a 400 here as it is exit 2 on the command line.
      try {
        opts.tests.check?.(id, { org: profile.org, ...(sample !== undefined ? { sample } : {}), ...(inputs !== undefined ? { inputs } : {}) });
      } catch (e) {
        return json(res, refusalStatus(e, 400), { error: (e as Error).message, refused: true });
      }
      const o = {
        org: profile.org,
        keep: body["keep"] === true,
        ...(typeof sample === "string" ? { sample } : {}),
        ...(inputs !== undefined ? { inputs: inputs as Record<string, unknown> } : {}),
      };
      // `follow: false`: queued and answered at once; the run goes on in this server, its report in History. The page's
      // "Run selected" enqueues its selection so; a page that closes stops neither a run nor its entry.
      if (body["follow"] === false) {
        let handle: ReturnType<TestLibraryPort["start"]>;
        let position: unknown = null;
        try {
          handle = opts.tests.start(id, o, (e) => {
            if (e["ev"] === "queued" && position === null) position = e["position"] ?? null;
          });
        } catch (e) {
          return json(res, refusalStatus(e, 400), { error: (e as Error).message });
        }
        testRuns.set(id, handle);
        void handle.finished.catch(() => undefined).finally(() => testRuns.delete(id));
        return json(res, 202, { queued: true, id, ...(handle.entry ? { entry: handle.entry } : {}), position });
      }
      const send = sse(res);
      try {
        const handle = opts.tests.start(id, o, (e) =>
          e["ev"] === "queued" ? send({ type: "queued", position: e["position"] ?? null, why: e["why"] ?? "", ...(e["entry"] ? { entry: e["entry"] } : {}) }) : send({ type: "test", ...e }),
        );
        testRuns.set(id, handle);
        const { code } = await handle.finished;
        send({ type: "exit", code });
      } catch (e) {
        send({ type: "error", message: (e as Error).message });
      } finally {
        testRuns.delete(id);
        res.end();
      }
      return;
    }
    // `/api/tests/waiting` is GONE (B3, 2026-12-04): the page's waiting list was a line it repeated every five seconds;
    // the queue is now the org's queue files, which the server owns and every process sees.
    // Stop: a run of this server by its handle; any other run at work on the org (a command line, a chat) by SIGTERM to
    // the pid in its slot file. It ends as every run ends: report, cleanup by ledger, slot back (`drive` in kit/run.ts).
    // An old-route run is stopped by `/api/core/run/stop`, never by a pid.
    if (path === "/api/tests/stop" && req.method === "POST") {
      const body = await readBody(req);
      const id = typeof body["id"] === "string" && body["id"] ? body["id"] : undefined;
      const pid = body["pid"];
      if (pid !== undefined && !(typeof pid === "number" && Number.isInteger(pid) && pid > 0)) return json(res, 400, { error: "pid: a whole number" });
      if (!id && pid === undefined) return json(res, 400, { error: "say which run: { id } or { pid }" });
      const handle = id ? testRuns.get(id) : undefined;
      if (handle) {
        // The script is asked to end; it writes its report and deletes its records by ledger before it exits.
        void handle.stop();
        return json(res, 200, { stopped: true, by: "this dashboard" });
      }
      if (!opts.tests?.stopElsewhere) return json(res, 404, { error: "that test is not running" });
      try {
        const s = opts.tests.stopElsewhere(profile.org, { ...(id ? { id } : {}), ...(typeof pid === "number" ? { pid } : {}) });
        return json(res, 200, { stopped: true, by: "elsewhere", ...s });
      } catch (e) {
        return json(res, refusalStatus(e, 500), { error: (e as Error).message });
      }
    }

    if (path === "/api/history") {
      // `limit` is HONOURED now. The browser has always sent `?limit=100` and this route ignored it,
      // which mattered the moment bulk runs started writing a report per product.
      const asked = Number(new URL(url, "http://x").searchParams.get("limit"));
      const limit = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 500) : 100;
      // Piggybacked here so the 30-day purge happens on the ordinary path through the dashboard, not
      // only for whoever opens the Recycle Bin tab — the History tab is the page almost everyone opens.
      sweepExpiredTrash(paths, profile.org);
      // THIS org's runs only, filtered before the limit; a run of no provable org stays visible, read-only.
      // A run of one of the tool's own examples says so: its manifest kind (story, org) is the example's shape.
      let examples: string[] = [];
      try {
        examples = opts.tests?.exampleIds?.() ?? [];
      } catch {
        // A library that cannot be read leaves the kinds as recorded; the list itself does not depend on it.
      }
      const listed = listReports(reportsDir, limit, { org: profile.org });
      // The one History also lists runs that were killed before they wrote a report (`?unfinished=1`): they are
      // real runs, and a writing one may have left records. The old subtabs do not ask for them.
      const killed = new URL(url, "http://x").searchParams.get("unfinished") === "1" ? unfinishedRuns(reportsDir, profile.org) : [];
      const all = killed.length ? [...listed, ...killed].sort((a, b) => Number(b["at"] ?? 0) - Number(a["at"] ?? 0)) : listed;
      return json(res, 200, { reports: markExamples(all, examples), org: profile.org });
    }

    // Annotations — starred, a note, a lock — never written by a run itself; an operator adds them AFTER
    // the fact, from the History tab. `updateHistoryMeta` says how a partial update merges and why the
    // note is redacted and capped.
    if (path === "/api/history/meta" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as {
        runId?: string;
        note?: string;
        starred?: boolean;
        locked?: boolean;
      };
      const runId = String(body.runId ?? "");
      const next = updateHistoryMeta(reportsDir, runId, body, profile.org);
      if (!next) return json(res, 404, { error: `no report directory for runId "${runId}"` });
      if ("refused" in next) return json(res, 409, { error: `refused: ${next.refused}. Nothing was changed.` });
      return json(res, 200, next);
    }

    // Delete — moves the report's OWN files to the Recycle Bin, never anything in the org. `trashRuns`
    // carries the lock rule, the sweep-children rule and the reason this never touches a record.
    if (path === "/api/history/delete" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as { runIds?: string[] };
      const runIds = Array.isArray(body.runIds) ? body.runIds.filter((id) => typeof id === "string") : [];
      if (!runIds.length) {
        return json(res, 400, { error: "runIds: string[] is required — nothing to delete" });
      }
      return json(res, 200, trashRuns(paths, runIds, profile.org));
    }

    // The bin — trashed runs, restorable for 30 days, a sweep's children folded into its one row.
    if (path === "/api/trash" && req.method === "GET") {
      // `limit`, honoured the same way `/api/history` honours it and for the same reason.
      const asked = Number(new URL(url, "http://x").searchParams.get("limit"));
      const limit = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 500) : 100;
      return json(res, 200, { entries: listTrash(paths, limit, { org: profile.org }), org: profile.org });
    }

    // Restore — the undo half of delete. `restoreRuns` says what is refused and why children come back silently.
    if (path === "/api/trash/restore" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as { runIds?: string[] };
      const runIds = Array.isArray(body.runIds) ? body.runIds.filter((id) => typeof id === "string") : [];
      if (!runIds.length) {
        return json(res, 400, { error: "runIds: string[] is required — nothing to restore" });
      }
      return json(res, 200, restoreRuns(paths, runIds, profile.org));
    }

    // The capture IS the tool's knowledge of the org (DATA-LAYOUT §0) — served, never re-queried.
    // `/api/core/catalogs` is the catalog HIERARCHY the Catalog tab renders; `/api/core/catalog` below
    // is the capture SUMMARY. `catalogHierarchy` says why the two must not share one answer.
    if (path === "/api/core/catalogs") {
      return withCapture(catalogHierarchy);
    }

    // ══════════════════════════════════════════════════════════
    // ── Freeze the catalog etalon — the button that needs NO run ──
    // ══════════════════════════════════════════════════════════
    //
    // Every refusal here is `freezeCatalog`'s, in `rlm-run`: an unreadable axis, a key that fell back to
    // an Id, an etalon that already exists under this label. This route re-checks NONE of them — a second
    // copy of that list in the delivery layer is exactly how two doors come to disagree about what is
    // safe to freeze, and the disagreement would surface as a bad etalon, which nothing downstream can
    // question.
    //
    // The LABEL is required and never defaulted, for the reason the CLI gives: the label is what says
    // whether a file is an etalon or a snapshot of an unfinished catalog, and one called "default"
    // invites everyone after you to treat it as the truth.
    //
    // `frozenBy: "browser"` is HONEST rather than convenient. The server cannot know which person is at
    // the keyboard, and inventing a name would put a false author on an approved artifact — the same
    // rule that forbids a test record naming the wrong executor. "browser" says what is true: the act
    // came through the UI.
    // ── The route is `freeze`, and the name matters ──
    //
    // It was `/baseline/capture` until the Baseline tab was built against it, and "capture" is already
    // taken by the discovery artifact this reads FROM (DATA-LAYOUT §1). One word naming both the thing
    // read and the act of freezing it is how a reader comes to believe this route touches an org. It
    // does not: both sides of the act are FILES — the capture was read by a separate, explicit act — so
    // nothing is created and there is no write gate to consult, which is the reason this one is safe
    // behind a click while the priced kind needs a live sweep.
    if (path === "/api/core/baseline/freeze" && req.method === "POST") {
      const body = (await readBody(req)) as { label?: string; replace?: boolean; force?: boolean };
      const label = (body.label ?? "").trim();
      if (!label) {
        return json(res, 400, {
          error: "a label is required",
          because:
            "the label is what distinguishes an etalon from a snapshot of an unfinished catalog, so " +
            "there is deliberately no default for it",
        });
      }
      const result = freezeCatalog({
        paths,
        org: profile.org,
        label,
        frozenBy: "browser",
        // `=== true`, never `Boolean(...)`: the string "false" is truthy, and it forced a baseline replace.
        replace: body.replace === true,
        force: body.force === true,
      });
      // 409 for a refusal, not 500: the server worked correctly and the answer is a decision the caller
      // has to make. `refusal` rides along so the page can act on the KIND rather than parse the prose.
      return result.ok ? json(res, 200, result) : json(res, 409, result);
    }

    if (path === "/api/core/catalog") {
      return withCapture(captureSummary);
    }

    // The rows of ONE axis — the only detail route the tabs need. ONE route, not one per screen: a route
    // each would be that many places to keep in step, which is how `/api/core/pcm` came to be declared
    // with a shape the capture never produced. `axisRows` owns the paging cap and the `fields` rule.
    if (path === "/api/core/rows") {
      const q = new URL(url, "http://x").searchParams;
      const axisId = q.get("axis") ?? "";
      const axis = axisById.get(axisId);
      // Refused BY NAME with the list, rather than an empty table: a mistyped axis and an axis with no
      // rows look identical once the answer is `[]`, and the whole point of these screens is that
      // those two are different facts.
      if (!axis) {
        return json(res, 404, { error: `unknown axis "${axisId}"`, have: [...axisById.keys()] });
      }
      return withCapture((capture) =>
        axisRows(capture, axis, {
          offset: Number(q.get("offset") ?? 0),
          limit: Number(q.get("limit") ?? 50),
          fields: q.get("fields"),
        }),
      );
    }

    // The engagement's site fixtures — `services/locations` says what `sets` and `pool` are for.
    if (path === "/api/core/locations") {
      return json(res, 200, listLocations(paths));
    }

    // The two narrowing controls the test forms offer, assembled from the capture. This route answered
    // 501 for a while, and its own refusal said the data was already there — which made the Catalog and
    // Price book dropdowns render exactly ONE option each; a control with one option reads as a dead one.
    if (path === "/api/core/filters") {
      return withCapture(captureFilters);
    }

    // The product picker's contract — `captureProducts` says why `pbes` and `catalogIds` ride along.
    // The engagement's extra fields (`services/picker-fields`) ride along on each product and entry, read on
    // every request so an edit of the list shows without a restart.
    if (path === "/api/core/products") {
      const fields = readPickerFields(opts.engagementRoot);
      return withCapture((capture) => captureProducts(capture, fields));
    }

    // Which extra fields those are, with their labels and whether the picker offers each as a filter.
    if (path === "/api/core/picker-fields") {
      return json(res, 200, readPickerFields(opts.engagementRoot));
    }

    // ══════════════════════════════════════════════════════════
    // ── One product's attributes — the manual attribute picker's data ──
    // ══════════════════════════════════════════════════════════
    //
    // Fetched LAZILY, on demand, only once a person actually switches a product into manual mode —
    // never folded into `/api/core/products` above. That route already answers for every product in
    // the catalog on page load, and every attribute's full picklist is a materially bigger payload
    // than the four fields the picker otherwise needs; paying that cost for every product to serve
    // the few a person configures by hand would make the common "use defaults" path slower for a
    // control nobody asked for.
    //
    // `code`, not the price-book entry id: attributes are a property of the PRODUCT, and the same
    // product can carry several price-book entries.
    if (path === "/api/core/product-attributes") {
      const code = new URL(url, "http://x").searchParams.get("code") ?? "";
      if (!code) return json(res, 400, { error: "?code=<ProductCode> is required" });
      return withCapture((capture) => configurableAttributesFor(capture.catalog, code));
    }

    // Existing-Account search — LIVE, unlike every other `/api/core/*` route above; `services/accounts`
    // says why, and why the typed text reaches SOQL through `soqlEscape` alone.
    if (path === "/api/core/accounts") {
      const q = new URL(url, "http://x").searchParams.get("q") ?? "";
      try {
        return json(res, 200, { accounts: await searchAccounts(connection(profile), q) });
      } catch (e) {
        return json(res, 502, { error: redactText((e as Error).message) });
      }
    }

    // ══ WHO a run can act as — `services/personas` ══════════════════════════
    //
    // The header's `Run as` list; `?verify=1` also asks the ORG about each bound identity, so an alias
    // nobody has logged in shows as such here instead of as a refusal after the operator pressed Run.
    if (path === "/api/core/personas") {
      const verify = new URL(url, "http://x").searchParams.get("verify") === "1";
      // The check switches into each QA role with Login As from the operator's session, and each switch makes the
      // org answer 401 to his other open sessions for a moment. Found 2026-12-03: every load of the dashboard was
      // stopping test runs in progress. So while anything is at work on the org, the check is not made.
      const atWork = verify ? (opts.tests?.atWork?.(profile.org) ?? []) : [];
      if (atWork.length) {
        const plain = await describePersonas(factory, profile, opts.ports?.personas, false);
        return json(res, 200, { ...plain, status: [], skipped: `not checked: ${atWork.length} test session(s) are at work on this org (${atWork.join(", ")}), and the check's Login As would disturb them. Check again when they have ended.` });
      }
      return json(res, 200, await describePersonas(factory, profile, opts.ports?.personas, verify));
    }

    // ══ Sign a persona in — `sf org login web`, then the org's own answer ══
    //
    // SSE because a person is signing in while this waits: minutes, not a request. `persona-login.ts`
    // says why the result is checked against the org and undone when it is somebody else's token.
    // `RLM_LOGIN_BROWSER` (chrome | edge | firefox) picks the browser; absent → the system default —
    // which browser a person works in is a fact about a machine, never a constant here.
    if (path === "/api/core/personas/login" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as { id?: string };
      const choice = loginBrowserFromEnv(process.env["RLM_LOGIN_BROWSER"], LOGIN_BROWSERS);
      if ("refused" in choice) return json(res, 400, { error: choice.refused });
      if (loginInFlight) {
        return json(res, 409, { error: `a login for "${loginInFlight}" is already waiting for its browser — finish or cancel it first` });
      }
      const id = body.id || DEFAULT_PERSONA_ID;
      // Refused before any browser opens if a run is on this org — its token would change under it.
      const change = identityGuard.beginChange(profile.org, id, orgActivity());
      if ("refused" in change) return json(res, 409, { error: change.refused, identityChange: true });
      loginInFlight = id;
      const send = sse(res);
      try {
        await loginPersona(
          {
            profile,
            ...(opts.ports?.personas ? { policy: opts.ports.personas } : {}),
            login: async (input) => (await sfLoginWeb(input)).username,
            cliState: () => sfCliState(),
            undo: (steps) => sfUndo(steps),
            // Not only this identity's token: a sign-in of the operator also drops every Login-As persona minted from
            // the previous one (`resetIdentity`), even when alias and username are unchanged.
            invalidate: (personaId) => factory.resetIdentity(profile, personaId),
            verify: async (personaId) =>
              (await factory.open(profile, { personaId, ...(opts.ports?.personas ? { policy: opts.ports.personas } : {}) })).identity,
            ...(choice.browser ? { browser: choice.browser } : {}),
            send,
          },
          id,
        );
      } finally {
        // Whatever the outcome — an undo puts a previous sign-in back, which is a change too.
        factory.resetIdentity(profile, id);
        change.done();
        loginInFlight = null;
        res.end();
      }
      return;
    }

    // ══ Connect — bind YOUR OWN user to a role, on this machine ══════════════
    //
    // `persona-login.ts` says why the username is the one the org answers with and why a wrong org or a user
    // already behind another role is undone. The binding is written to the person's LOCAL identity file —
    // never the shared config — and the active org is re-read so the next run uses it. Same one-login-at-a-time
    // rule as Log in: one CLI callback port, one person at the keyboard.
    if (path === "/api/core/personas/connect" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as { id?: string; alias?: string; rebind?: boolean };
      const choice = loginBrowserFromEnv(process.env["RLM_LOGIN_BROWSER"], LOGIN_BROWSERS);
      if ("refused" in choice) return json(res, 400, { error: choice.refused });
      if (loginInFlight) {
        return json(res, 409, { error: `a login for "${loginInFlight}" is already waiting for its browser — finish or cancel it first` });
      }
      const id = body.id || DEFAULT_PERSONA_ID;
      const policy = opts.ports?.personas;
      // Refused before any browser opens — and before the local file can change — if a run is on this org.
      const change = identityGuard.beginChange(profile.org, id, orgActivity());
      if ("refused" in change) return json(res, 409, { error: change.refused, identityChange: true });
      loginInFlight = id;
      const send = sse(res);
      try {
        await connectIdentity(
          {
            profile,
            ...(policy ? { policy } : {}),
            aliasOwners: () => aliasOwnersNow(profile),
            // Reset right after the CLI signed in and BEFORE `prove` asks: with the same alias and username the access
            // fingerprint is unchanged, so `factory.open` would otherwise prove the previous token — and keep the
            // Login-As personas minted from it.
            login: async (input) => {
              const username = (await sfLoginWeb(input)).username;
              factory.resetIdentity(profile, id);
              return username;
            },
            cliState: () => sfCliState(),
            undo: (steps) => sfUndo(steps),
            prove: async (candidate, personaId) => (await factory.open(candidate, { personaId, ...(policy ? { policy } : {}) })).identity,
            save: (change) => writeLocalIdentity(ctx.configPath, profile.org, change),
            // Only the org this request started on is re-read; a tab that switched meanwhile keeps its own.
            reload: () => {
              if (active.configPath !== ctx.configPath) return loadOrgProfile(ctx.configPath);
              active = loadActive(ctx.configPath);
              return active.profile;
            },
            fitness: (live, personaId) => fitnessOf(factory, live, policy, personaId),
            ...(choice.browser ? { browser: choice.browser } : {}),
            send,
          },
          id,
          String(body.alias ?? ""),
          body.rebind === true,
        );
      } finally {
        factory.resetIdentity(profile, id);
        change.done();
        loginInFlight = null;
        res.end();
      }
      return;
    }

    // The scenarios this engagement actually declares, with what each will DO — `services/scenarios`.
    if (path === "/api/core/scenarios") {
      return json(res, 200, describeScenarios(opts.scenarios));
    }

    // ══ Stop an in-flight run ══════════════════════════════════════════════
    //
    // Separate from the run's own request because that request is a STREAM: it does not return until
    // the run ends, so a stop can only arrive on a different connection.
    //
    // It sets a flag. The flow reads it between steps and then takes the failure path — teardown,
    // adopt, cleanup — so a stopped run leaves the org as clean as a passing one. A stop that
    // abandoned the run would strand an Account, an Opportunity and a Quote in a client-facing org,
    // which is worse than having no stop button, because the button implies the opposite.
    //
    // A run that is still QUEUED is reached by the same request: its ticket is cancelled through the
    // entry's abort signal, and it ends STOPPED having created nothing — see `routes/in-flight.ts`.
    if (path === "/api/core/run/stop" && req.method === "POST") {
      const body = ((await readBody(req)) ?? {}) as { runId?: string };
      const running = [...inFlight.values()];
      // With one run in flight the caller need not know its id; with several, ambiguity is refused
      // rather than resolved by guessing which one they meant.
      const target = body.runId
        ? inFlight.get(body.runId)
        : running.length === 1
          ? running[0]
          : undefined;
      if (!target) {
        return json(res, 404, {
          error: running.length ? "say which run: several are in flight" : "no run is in flight",
          inFlight: running.map((r) => ({ runId: r.runId, org: r.org, startedAt: r.startedAt })),
        });
      }
      stopInFlight(target, "stopped from the UI");
      return json(res, 200, {
        stopping: target.runId,
        // Said plainly, because the wait is real: the flow finishes the step it is inside before it
        // can stop safely, and a step can be an Apex call taking several seconds. Both moments are
        // named, because this route cannot tell which one it hit — the run's own stream says.
        note:
          "the current step finishes, then teardown and cleanup run — the org is left clean; " +
          "a run still queued is cancelled instead, with nothing created",
      });
    }

    // ══ Run the quote flow ═════════════════════════════════════════════════
    //
    // The SAME function the CLI calls (`rlm-run/quote-run`). That is the whole point of the
    // extraction: a second implementation of this procedure would drift, and every trap it survived
    // is encoded in its order.
    // ══ Bulk pricing sweep ══════════════════════════════════════════════════
    //
    // The handler lives in `routes/bulk.ts` — the first tenant of that directory. Everything it
    // needs is PASSED IN, including the same `inFlight` map the run route uses: that is what makes
    // Stop and the restart 409 work for a sweep without either of them knowing a sweep exists.
    //
    // No `cap` is forwarded and none is accepted. The server's locks are shared between concurrent
    // requests, so `runBulkSweep`'s clamp is the whole protection — see the header of `routes/bulk.ts`.
    // ── The UI flow, driven by a real browser ─────────────────────────────
    //
    // The same function the CLI calls, through the same `BrowserDriver` port — so a UI run from the
    // browser and one from a terminal are the same run with the same report. Sequential by the org's
    // ui-plane cap of 1; a second request queues on the lock and the strip shows both.
    if (path === "/api/ui/run" && req.method === "POST") {
      // Normalized inside the route, before anything is registered — `normalizeRunCommand`.
      const body: unknown = (await readBody(req)) ?? {};
      const now = new Date();
      const runShort = runShortId();
      const send = sse(res);
      try {
        await postUiRun(
          {
            profile,
            paths,
            openRunAs,
            locks,
            ...(opts.ports ? { ports: opts.ports } : {}),
            ...(opts.scenarios ? { scenarios: opts.scenarios } : {}),
            inFlight,
            buildSha: STARTUP_SHA,
            send,
            now,
            runShort,
          },
          body,
          ctx.configPath,
        );
      } finally {
        res.end();
      }
      return;
    }

    // ── UI Bulk — the same sweep, each quote in its own browser ──
    //
    // `postBulk` with `door: "UI"`: the server runs every unit, so the sweep and its one report survive the
    // tab that started it. It replaced a browser-side loop over `/api/ui/run` and the `/api/ui/bulk/finish`
    // route that folded the loop's children into a report afterwards — see `postBulk`.
    if ((path === "/api/core/bulk" || path === "/api/ui/bulk") && req.method === "POST") {
      // Normalized inside the route, before anything is registered — `normalizeBulkCommand`.
      const body: unknown = (await readBody(req)) ?? {};
      const now = new Date();
      const runShort = runShortId();
      const send = sse(res);
      try {
        await postBulk(
          {
            profile,
            paths,
            openRunAs,
            locks,
            ...(opts.ports ? { ports: opts.ports } : {}),
            ...(opts.scenarios ? { scenarios: opts.scenarios } : {}),
            inFlight,
            buildSha: STARTUP_SHA,
            send,
            now,
            runShort,
          },
          body,
          ctx.configPath,
          path === "/api/ui/bulk" ? "UI" : "API",
        );
      } finally {
        res.end();
      }
      return;
    }

    // ── `/api/core/bulk/sweeps` is GONE, and deliberately not deprecated ──
    //
    // It listed past bulk runs off disk, which is what `/api/history` does for every kind of run.
    // Owner's call 2026-07-30 put bulk runs in the History tab, and at that point this route was a
    // SECOND implementation of one question — the defect the reuse rule exists to prevent. Two
    // listings drift, and the one a reader is looking at is the one that will be stale.

    // ══ Run the quote flow through the API door — `routes/api-run.ts` ═════════
    //
    // The same context the UI run and the sweep get, including the shared `inFlight` map; the route
    // file says why this is a route at all and what the old refusal's argument still buys.
    if (path === "/api/core/run" && req.method === "POST") {
      // Normalized inside the route, before anything is registered — `normalizeRunCommand`.
      const body: unknown = (await readBody(req)) ?? {};
      const now = new Date();
      const runShort = runShortId();
      const send = sse(res);
      try {
        await postApiRun(
          {
            profile,
            paths,
            openRunAs,
            locks,
            ...(opts.ports ? { ports: opts.ports } : {}),
            ...(opts.scenarios ? { scenarios: opts.scenarios } : {}),
            inFlight,
            buildSha: STARTUP_SHA,
            staleWarning: () => staleRunWarning(buildStaleness()),
            send,
            now,
            runShort,
          },
          body,
        );
      } finally {
        res.end();
      }
      return;
    }

    // ══ Catalog regression — a fresh read, compared with the baseline the person CHOSE ══
    //
    // `runCatalogRegression` (rlm-run) owns the order and the refusals: the baseline is read before the org is,
    // the comparison is the CLI's, the run is published like the CLI's, and no baseline is ever written. This
    // route maps its answer onto status codes and supplies the discovery — the same `discoverNow` the discover
    // button uses, so both read the org under the engagement's policies and the same locks.
    if (path === "/api/core/catalog/regression" && req.method === "POST") {
      const body = (await readBody(req)) as { label?: unknown };
      let out;
      try {
        out = await runCatalogRegression({
          paths,
          profile,
          label: typeof body.label === "string" ? body.label : "",
          discover: () => discoverNow(profile),
          options: compareOptionsFrom(opts.ports).options,
          renderHtml: renderRegressionReport,
        });
      } catch (e) {
        if (e instanceof OperationBlockedError) {
          return json(res, 409, {
            error: e.message,
            busy: true,
            blockedBy: e.blockedBy.map((b) => ({ type: b.type, detail: b.detail ?? null, startedAt: b.startedAt })),
          });
        }
        throw e;
      }
      if (!out.ok) {
        const status = out.refusal === "no-label" ? 400 : out.refusal === "no-baseline" ? 404 : 409;
        return json(res, status, {
          ...out,
          error: out.message,
          have: listBaselines(paths, profile.org, "catalog").map((b) => b.label),
        });
      }
      return json(res, 200, { ...out, reportUrl: `/reports/${out.runId}/report.html` });
    }

    if (path === "/api/core/discover" && req.method === "POST") {
      await readBody(req);
      // ── Discovery REFUSES rather than queues, and the browser already has the state for it ──
      //
      // The lock is taken INSIDE runDiscovery, through the sync door. A second capture of the same
      // org queued behind the first would produce the same capture a minute later; what the person
      // who pressed the button twice wants is the first one's result, which `current` will carry.
      // So a held slot answers 409 — the page says another discovery is running. That state
      // existed and was unreachable: the lock's throw fell through to the generic 500, which the
      // page printed as a failed discovery.
      let run;
      try {
        run = await discoverNow(profile);
      } catch (e) {
        if (e instanceof OperationBlockedError) {
          return json(res, 409, {
            error: e.message,
            busy: true,
            blockedBy: e.blockedBy.map((b) => ({ type: b.type, detail: b.detail ?? null, startedAt: b.startedAt })),
          });
        }
        throw e;
      }
      return json(res, 200, {
        captureId: run.captureId,
        durationMs: run.durationMs,
        axes: Object.keys(run.catalog).length,
        rows: Object.values(run.catalog).reduce((n, r) => n + r.length, 0),
        scope: run.scope,
        gaps: run.gaps,
        integrity: run.integrity,
        keyWarnings: run.keyWarnings,
      });
    }

    // The etalons on disk, per kind, each described from its own header — `services/baselines` says
    // why one listing serves both the status and the file lookup.
    if (path === "/api/core/baseline/status") {
      return json(res, 200, baselineStatus(paths, profile.org));
    }

    // The baseline FILE itself, for the tab's "open file" button. Served as JSON so a browser tab shows it.
    if (path === "/api/core/baseline/file") {
      const q = new URL(url, "http://x").searchParams;
      const kind: BaselineKind = q.get("kind") === "priced" ? "priced" : "catalog";
      const label = q.get("label") ?? "";
      const found = baselineFileFor(paths, profile.org, kind, label);
      if ("have" in found) {
        return json(res, 404, { error: `no ${kind} baseline "${label}" for this org`, have: found.have });
      }
      return serveFile(res, found.file, req);
    }

    // A report is a file on disk; serve it rather than re-render it — if it is THIS org's.
    //
    // Hiding another org's rows in History is not enough on its own: a report URL is a plain link, copied into a
    // chat or left open in a tab. Another org's report is refused by name (409, with the org it belongs to); one
    // whose org was never recorded is still served — read-only access to old runs is kept on purpose. The bin
    // (`.trash/`) is never served directly.
    // A report to send: the page alone (.html), or the page with its video and queries (.zip) — services/report-download.
    const download = /^\/api\/report-download\/([^/]+)$/.exec(path);
    if (download) {
      const runId = download[1]!;
      const found = reportRequestFor(reportsDir, `${runId}/report.html`);
      if (!found || !existsSync(found.file)) return json(res, 404, { error: "no such report" });
      const runDir = dirname(found.file);
      const name = downloadName(runDir, found.runId);
      // `with=video`. The older word for it (the "fi" + "lm" this tool said until 2026-12-03) is still taken,
      // so that a link saved before then keeps working.
      const withVideo = new RegExp(`^(video|${OLD_WORD})$`).test(new URL(url, "http://x").searchParams.get("with") ?? "");
      const body = withVideo ? reportWithVideo(runDir, name) : Buffer.from(standaloneReport(runDir), "utf8");
      res.writeHead(200, {
        "Content-Type": withVideo ? "application/zip" : "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="${name}.${withVideo ? "zip" : "html"}"`,
        "Content-Length": body.length,
      });
      res.end(body);
      return;
    }

    if (path.startsWith("/reports/")) {
      // ONE parse gives the file and the run it belongs to — `reportRequestFor` says why it must be one.
      const found = reportRequestFor(reportsDir, path.slice("/reports/".length));
      if (!found) return json(res, 404, { error: "no such report" });
      const { runId, file } = found;
      const lookup = reportLookupIn(reportsDir);
      const owner = reportOrgOf(lookup(runId), lookup);
      if (owner !== null && owner !== profile.org) {
        return json(res, 409, { error: `this report belongs to org "${owner}" — the tool is on "${profile.org}". Switch to that org to open it.`, org: owner });
      }
      return serveFile(res, file, req);
    }

    if (path in NOT_BUILT) {
      // 501, and it names the module. A plausible empty payload here would make the UI look
      // functional while measuring nothing.
      return json(res, 501, { error: "not built", because: NOT_BUILT[path] });
    }

    if (path.startsWith("/api/")) {
      return json(res, 404, { error: `no route ${path}` });
    }

    // ── static UI ──
    const file = safeJoin(publicDir, path === "/" ? "/index.html" : path);
    if (file && existsSync(file) && statSync(file).isFile()) return serveFile(res, file, req);
    return json(res, 404, { error: "not found" });
  }

  return {
    server,
    locks,
    /** The Stop registry — exposed so a test can prove a Stop reaches a run that is still queued. */
    inFlight,
    /** Exposed so a test can hold an identity change open and prove a run is refused meanwhile. */
    identityGuard,
    /** Re-read the ACTIVE org's config from disk — used by tests and by a config edit. Never the startup file. */
    reload(): void {
      active = loadActive(active.configPath);
    },
    /** The active org and its config file — for a test, and for a restart that must come back on it. */
    activeContext(): { org: string; configPath: string } {
      return { org: active.profile.org, configPath: active.configPath };
    },
    listen(): Promise<{ host: string; port: number }> {
      const host = opts.host ?? "127.0.0.1";
      const requested = opts.port ?? 4331;
      return new Promise((ok) => {
        server.listen(requested, host, () => {
          // The ACTUAL bound port, not the requested one: port 0 asks the OS to choose, and
          // returning the 0 back made every caller dial a port nothing listens on.
          const addr = server.address();
          const port = typeof addr === "object" && addr ? addr.port : requested;
          ok({ host, port });
        });
      });
    },
    close(): Promise<void> {
      return new Promise((ok) => server.close(() => ok()));
    },
  };
}
