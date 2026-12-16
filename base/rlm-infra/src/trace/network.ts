// ══════════════════════════════════════════════════════════
// ── The server calls a page made — names, status, time; never a body ──
// ══════════════════════════════════════════════════════════
//
// A UI step that fails reports what the SCREEN showed: "no Save button", "the save did not go through".
// Behind that screen the page made server calls — Aura actions, Apex controllers, REST and Integration
// Procedure invocations — and the one that failed is usually the actual finding. Without a record of
// them, a person re-runs the scenario with devtools open to learn which call it was.
//
// So the driver keeps a per-run list of the page's server calls. It records every call of the platform's
// own server channels and lets the reader filter.
//
// ── What is kept, and what is never kept ──
//
// Kept: when, which channel, the NAME of what was called, the HTTP status, the duration, and the CATEGORY
// of a transport failure. Never kept: request or response bodies, query strings, fragments, headers,
// cookies. A body can hold field values and a query string can hold a session id (hard rule #9).
//
// ── A name is kept by STRUCTURE, never by alphabet ──
//
// "Looks like a name" is not a test: `/services/apexrest/lookup/<value>` is all letters. A string the page
// controls is kept only where the structure of what was called says that position holds a name, and
// everything else is written as a fixed label:
//
//   an Aura descriptor   kept only in the known form, `Controller.method` with identifier parts;
//                        any other descriptor is `unrecognised descriptor`, never the text the page sent
//   a data-API route     matched against a table of routes made of fixed platform words and SLOTS. A slot
//                        the platform defines as an object's API name is kept; every other slot is written
//                        as its label (`{id}`, `{value}`). An unrecognised route keeps the table's words it
//                        starts with, then `…` — no tail
//   an Apex REST route   NOTHING of the path. Its URL mapping is written by an org's developer, a wildcard
//                        may stand anywhere, and nothing in a request says where the mapping ends and the
//                        values begin. Listed as a call, with its method, status and time
//   a transport failure  only a `net::ERR_…` token; anything else is `failed`
//
// `redactText` runs over a kept name afterwards — a second line, not the rule. Pure functions, so all of
// this is testable without a browser.
//
// ── Not the TRACE, and why it is a separate thing ──
//
// `contracts/src/trace.ts` declares the trace: opt-in (`RLM_TRACE`), request/response pairs WITH bodies,
// for a parser, under `reports/{runId}/trace/` — and still without a writer. This log is the other end of
// both axes: always on, names only, for a PERSON reading why a step failed, one file beside the video.
// Folding it into `TraceRecord` would lose the one thing it exists for (an Aura call's name lives in its
// body, which a names-only record must not keep) or make the trace always-on with bodies, which hard rule
// #9 rules out. When the trace writer is built it can carry `name` from `describeServerCall` too.

import { redactText } from "../log/redact";

/** Which server channel a call went through. */
export type CallChannel = "aura" | "apexrest" | "rest" | "ui-api" | "webruntime";

export interface ServerCall {
  /** ISO time the request started. */
  t: string;
  channel: CallChannel;
  /** What was called — descriptor names joined by `+` for a batched Aura request, or a path. */
  name: string;
  method: string;
  status?: number;
  ms?: number;
  /** A transport failure (the request never got a response). */
  failed?: string;
}

/** The path alone: the query string and the fragment, which may carry a token, are dropped first. */
const pathOnly = (url: string): string => url.split(/[?#]/)[0]!;

/** An Aura controller's or method's own name. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,79}$/;
/** An object's API name, custom suffix and namespace included. */
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;

/** What stands in for a descriptor that is not in the known form. */
export const UNRECOGNISED_DESCRIPTOR = "unrecognised descriptor";
/** What stands in for the path of an Apex REST call. */
export const APEXREST_NAME = "(path not kept)";
/** What stands in for a transport failure whose text is not a plain error token. */
export const TRANSPORT_FAILED = "failed";

/**
 * The data-API and UI-API routes whose structure is known. A word is a fixed platform word; `{object}` is a
 * position the platform defines as an object's API name (kept when it has that form); `{id}` and `{value}`
 * are positions that hold data, and are written as those labels. First match wins, so a route with a fixed
 * word stands before the one with a slot in the same position.
 */
const ROUTES: readonly string[] = [
  "sobjects",
  "sobjects/{object}",
  "sobjects/{object}/describe",
  "sobjects/{object}/describe/layouts",
  "sobjects/{object}/{id}",
  "sobjects/{object}/{id}/{value}",
  "query",
  "queryAll",
  "search",
  "limits",
  "composite",
  "composite/batch",
  "composite/graph",
  "composite/sobjects",
  "composite/tree/{object}",
  "tooling/query",
  "tooling/sobjects/{object}",
  "tooling/sobjects/{object}/describe",
  "tooling/sobjects/{object}/{id}",
  "ui-api/records",
  "ui-api/records/batch/{value}",
  "ui-api/records/{id}",
  "ui-api/record-defaults/create/{object}",
  "ui-api/record-defaults/clone/{id}",
  "ui-api/record-ui/{value}",
  "ui-api/object-info",
  "ui-api/object-info/{object}",
  "ui-api/object-info/{object}/picklist-values/{id}",
  "ui-api/object-info/{object}/picklist-values/{id}/{value}",
  "ui-api/layout/{object}",
  "ui-api/list-ui/{id}",
  "ui-api/list-records/{id}",
  "ui-api/list-info/{id}",
  "ui-api/related-list-records/{id}/{value}",
  "ui-api/related-list-info/{object}/{value}",
  "ui-api/actions/record/{id}",
  "ui-api/lookups/{object}/{value}",
  "actions/standard/{value}",
  "actions/custom/{value}/{value}",
];
const ROUTE_TABLE = ROUTES.map((r) => r.split("/"));
const isSlot = (word: string): boolean => word.startsWith("{");
/** Every fixed word the table knows — the only text an unrecognised route may keep. */
const VOCABULARY = new Set(ROUTE_TABLE.flat().filter((w) => !isSlot(w)));
const MAX_SEGMENTS = 8;

/**
 * The name of a data-API route, by structure: `sobjects/Quote/{id}`, `ui-api/record-defaults/create/Quote`.
 * `segments` is the path after `/services/data/v<N>/`.
 */
export function routeName(segments: readonly string[]): string {
  const parts = segments.filter((s) => s.length > 0);
  if (parts.length <= MAX_SEGMENTS) {
    for (const route of ROUTE_TABLE) {
      if (route.length !== parts.length) continue;
      const out: string[] = [];
      const fits = route.every((word, i) => {
        const got = parts[i]!;
        if (!isSlot(word)) return got === word && out.push(word) > 0;
        if (word === "{object}") return API_NAME.test(got) && out.push(got) > 0;
        return out.push(word) > 0;
      });
      if (fits) return out.join("/");
    }
  }
  // Not a route the table knows: the fixed words it starts with, and nothing after them.
  const known: string[] = [];
  for (const p of parts) {
    if (!VOCABULARY.has(p) || known.length >= MAX_SEGMENTS) break;
    known.push(p);
  }
  return known.length === parts.length ? known.join("/") : [...known, "…"].join("/");
}

/** A request method as a verb, or `?` — the page does not get to put free text here either. */
const verb = (method: string): string => (/^[A-Za-z]{1,10}$/.test(method) ? method.toUpperCase() : "?");

/**
 * Name one request, or `null` when it is not a server call worth listing (static assets, telemetry).
 * `postData` is read only to pull descriptor names out of it, and is not returned.
 */
export function describeServerCall(url: string, method: string, postData: string | null): Omit<ServerCall, "t"> | null {
  const path = pathOnly(url);
  if (/\/services\/apexrest\//.test(path)) return { channel: "apexrest", name: APEXREST_NAME, method: verb(method) };
  const data = /\/services\/data\/v[\d.]+\/(.*)$/.exec(path);
  if (data) {
    const segments = data[1]!.split("/");
    return { channel: segments[0] === "ui-api" ? "ui-api" : "rest", name: redactText(routeName(segments)), method: verb(method) };
  }
  const isAura = /\/aura$/.test(path);
  const isWebruntime = /\/webruntime\/api\/apex/.test(path);
  if (!isAura && !isWebruntime) return null;
  const names = descriptorsIn(postData ?? "");
  if (!names.length) return null;
  return { channel: isWebruntime ? "webruntime" : "aura", name: redactText(names.join("+")), method: verb(method) };
}

/**
 * The descriptors of the ACTIONS an Aura request carries, prefixes dropped, de-duplicated, in order —
 * `aura://RecordUiController/ACTION$createRecord` → `RecordUiController.createRecord`,
 * `apex://SomeController/ACTION$save` → `apex SomeController.save`. A descriptor in any other form is
 * `unrecognised descriptor` (once), never the text the page sent.
 *
 * The body is read as the ENVELOPE it is, not searched as text: a form whose `message` field is JSON with an
 * `actions` list, each action carrying its own `descriptor`. Only that one field of each action is looked
 * at. A string that merely looks like a descriptor somewhere else — inside an action's `params`, in another
 * form field — is request DATA, and searching the whole body for the word would publish it as the name of a
 * call. A body that is not this envelope yields nothing; it is not scanned as free text.
 */
export function descriptorsIn(body: string): string[] {
  let message: string | null = null;
  try {
    message = new URLSearchParams(body).get("message");
  } catch {
    return [];
  }
  if (message === null) return [];
  let envelope: unknown;
  try {
    envelope = JSON.parse(message);
  } catch {
    return [];
  }
  const actions = (envelope as { actions?: unknown } | null)?.actions;
  if (!Array.isArray(actions)) return [];
  const out: string[] = [];
  for (const action of actions) {
    const descriptor = (action as { descriptor?: unknown } | null)?.descriptor;
    if (typeof descriptor !== "string") continue;
    const parsed = /^(aura|apex|serviceComponent):\/\/([A-Za-z0-9_.$]{1,200})\/ACTION\$(.+)$/.exec(descriptor);
    const controller = parsed?.[2]!.split(".").pop() ?? "";
    const named = parsed && IDENTIFIER.test(controller) && IDENTIFIER.test(parsed[3]!);
    const name = named ? `${parsed[1] === "apex" ? "apex " : ""}${controller}.${parsed[3]}` : UNRECOGNISED_DESCRIPTOR;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** A transport failure as a category: the platform-neutral error token, or `failed`. Never its text. */
export function failureCategory(reason: string): string {
  return /^net::ERR_[A-Z0-9_]{1,60}$/.test(reason) ? reason : TRANSPORT_FAILED;
}

/** Collects calls as a page raises its request events, and answers what failed. */
export class ServerCallLog {
  readonly calls: ServerCall[] = [];
  private readonly open = new Map<unknown, { call: ServerCall; t0: number }>();

  /** A request started. `key` is whatever identifies the request in the caller's world. */
  started(key: unknown, url: string, method: string, postData: string | null, now = Date.now()): void {
    const d = describeServerCall(url, method, postData);
    if (!d) return;
    const call: ServerCall = { t: new Date(now).toISOString(), ...d };
    this.calls.push(call);
    this.open.set(key, { call, t0: now });
  }

  finished(key: unknown, status: number | undefined, now = Date.now()): void {
    const o = this.open.get(key);
    if (!o) return;
    this.open.delete(key);
    o.call.ms = now - o.t0;
    if (status !== undefined) o.call.status = status;
  }

  failedTransport(key: unknown, reason: string, now = Date.now()): void {
    const o = this.open.get(key);
    if (!o) return;
    this.open.delete(key);
    o.call.ms = now - o.t0;
    o.call.failed = failureCategory(reason);
  }

  /** One line per failed call, as the run log prints it — built here so both outputs are held by one test. */
  failureLines(): string[] {
    return this.failures().map((c) => `${c.channel} ${c.name} → ${c.failed ?? c.status}`);
  }

  /** Calls that failed: a transport failure, or an HTTP status of 400 and above. */
  failures(): ServerCall[] {
    return this.calls.filter((c) => c.failed !== undefined || (c.status ?? 0) >= 400);
  }
}
