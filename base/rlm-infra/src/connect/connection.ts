// ══════════════════════════════════════════════════════════
// ── OrgConnection — one REST transport for every strategy ──
// ══════════════════════════════════════════════════════════
//
// Discovery, runtime and UI tests all receive a connection and never ask where it came
// from: the AuthStrategy supplies credentials, this class supplies transport. One
// transport for both strategies — the CLI is never the data path, so there is no
// 50k-row CLI truncation cliff; queries paginate to completion over REST.
//
// READ-ONLY by design at this stage. Write operations belong to rlm-runtime behind its
// safety gate; adding a create/delete here would silently widen every consumer's power.
//
// On 401 the connection invalidates the strategy and retries ONCE — an expired token
// is normal (sf CLI tokens age out); a second 401 is a real error and surfaces.
//
// A NETWORK failure (`fetch failed`) is retried with back-off — measured: one product of a sweep CRASHED on a
// bare "fetch failed" with nothing created, and the next product a second later ran fine. What may be repeated
// depends on whether the request can have reached the org, and a transport failure cannot say: so only a READ is
// sent again. A call that MUTATES the org — POST, PATCH, PUT, DELETE, or a GET marked as mutating — is never
// re-sent after a transport failure (see `isReadCall`); its error says the outcome is unknown.

import { createHash } from "node:crypto";
import type { Log, OrgProfile } from "@rlm/contracts";
import { askWho, assertSameOrg, IDENTITY_DEADLINE_MS, IdentityUnavailableError } from "./identity";
import { requestFailureSentence } from "../rules/failures.mjs";
import { OrgUseRefusedError, assertOrgMayBeUsed } from "../rules/org-use.mjs";

/** The one question about what an org is. Any API version an org serves answers it; the config's own is used when it names one. */
const ORG_CLASS_SOQL = "SELECT Id, Name, IsSandbox, OrganizationType, TrialExpirationDate FROM Organization LIMIT 1";
const CLASSIFY_API_VERSION = "60.0";
import {
  AuthExpiredError,
  type AuthStrategy,
  type OrgCredentials,
  type ChildRelationship,
  type FieldDescribe,
  type SObjectFlags,
} from "./types";

export interface QueryOptions {
  /**
   * Stop after this many rows and mark the result truncated instead of throwing.
   * Without it, a query that exceeds `hardCap` throws — acting on a silent partial
   * answer is worse than failing (the CLI-truncation scar, HARVEST #10).
   */
  maxRows?: number;
}

export interface QueryResult<T = Record<string, unknown>> {
  records: T[];
  totalSize: number;
  /** True only when maxRows cut the fetch short — an honest partial, opted into. */
  truncated: boolean;
}

interface RestErrorBody {
  errorCode?: string;
  message?: string;
}

/** A Salesforce REST error with its errorCode preserved — callers branch on it. */
export class SalesforceRestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode?: string,
  ) {
    super(message);
    this.name = "SalesforceRestError";
  }
}

/** Absolute backstop against a runaway unbounded fetch; scope policies cap far below. */
const HARD_CAP_ROWS = 500_000;

/** How long a READ may take before it is abandoned — generous: a large SOQL page is seconds, not minutes. */
export const READ_DEADLINE_MS = 120_000;

/** The GET that runs code: `/tooling/executeAnonymous` mutates the org although its method is GET. */
const EXECUTES_CODE = /\/tooling\/executeAnonymous\b/i;

/**
 * Is this call a READ — the only kind that has a deadline and may be re-sent after a transport failure?
 * Decided by what the call DOES, not by its method: a read is a GET that is not marked `mutates` and whose
 * path does not run code. The path rule is fail-safe for a caller that forgot the mark.
 */
export function isReadCall(path: string, init?: { method?: string; mutates?: boolean }): boolean {
  if ((init?.method ?? "GET") !== "GET") return false;
  if (init?.mutates === true) return false;
  return !EXECUTES_CODE.test(path.split(/[?#]/, 1)[0] ?? "");
}

/** The fetch deadline fired — before the headers or while the body was read. */
const isDeadline = (e: unknown): boolean => {
  const name = (e as Error | undefined)?.name;
  return name === "TimeoutError" || name === "AbortError";
};

/** A READ that did not answer within its deadline. Only reads have one — see `request`. */
export class TransportTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly deadlineMs: number,
  ) {
    super(`no answer from the org within ${deadlineMs / 1000}s (${method} ${path.split("?")[0]})`);
    this.name = "TransportTimeoutError";
  }
}

/**
 * Waits between attempts after a network failure — the throttle rule's 10-15 s after an error. Two waits, so
 * three attempts: a blip clears in that time, and an org that is really unreachable is not hammered.
 */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [10_000, 15_000];

/** The request never left this machine — no connection was made — so even a write is safe to send again. */
const CONNECT_PHASE = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * A fetch that failed below HTTP — undici's `TypeError: fetch failed` — with the system code from its `cause`
 * (a happy-eyeballs connect wraps several in an `AggregateError`, the first one is taken). `null` for anything
 * else: an HTTP error, a deadline, a refusal by type — none of which a retry here is for.
 */
export function transientOf(e: unknown): { code: string | undefined; connectPhase: boolean } | null {
  if (!(e instanceof TypeError) || e.message !== "fetch failed") return null;
  const cause = (e as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } }).cause;
  const raw = cause?.code ?? cause?.errors?.[0]?.code;
  const code = typeof raw === "string" ? raw : undefined;
  return { code, connectPhase: code !== undefined && CONNECT_PHASE.has(code) };
}

export class OrgConnection {
  private apiVersionCache: string | null = null;
  /**
   * Digests of the tokens already proven to belong to `profile`'s org — never the tokens themselves. A token is
   * proven once; a DIFFERENT token (a refresh after a 401, a re-login) is proven again before it carries a
   * request, because an earlier proof says nothing about whose the new one is.
   */
  private readonly provenTokens = new Set<string>();
  /** Digests of the tokens whose org was classified and may be used (`proveUsable`). */
  private readonly usableTokens = new Set<string>();

  constructor(
    readonly profile: OrgProfile,
    private readonly auth: AuthStrategy,
    private readonly log?: Log,
    private readonly fetchFn: typeof fetch = fetch,
    /**
     * `identityDeadlineMs` — how long the org may take to say whose a token is; a test shortens it.
     * `retryDelaysMs` / `sleep` — the back-off after a network failure; a test makes them instant.
     */
    private readonly opts: {
      identityDeadlineMs?: number;
      /** A test of the org-use gate turns it on over its stand-in transport. Production passes nothing: the gate is on. */
      gateStandIn?: boolean;
      retryDelaysMs?: readonly number[];
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {}

  /** Pinned by the profile, else DISCOVERED — the latest version the org serves. */
  async apiVersion(): Promise<string> {
    if (this.profile.apiVersion) return this.profile.apiVersion;
    if (this.apiVersionCache) return this.apiVersionCache;
    const versions = (await this.request("/services/data")) as Array<{ version: string }>;
    const latest = versions?.[versions.length - 1]?.version;
    if (!latest) throw new Error("could not read API versions from /services/data");
    this.apiVersionCache = latest;
    return latest;
  }

  /**
   * GET/POST a REST path. Absolute ("/services/…") or version-relative ("/query?q=…",
   * resolved against the discovered version). Returns parsed JSON (null for 204).
   */
  async request(
    path: string,
    init?: { method?: string; body?: unknown; headers?: Record<string, string>; mutates?: boolean },
  ): Promise<unknown> {
    const delays = this.opts.retryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const method = init?.method ?? "GET";
    const where = `${method} ${path.split("?")[0]}`;
    const isRead = isReadCall(path, init);
    let reissued = false;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.requestOnce(path, init);
      } catch (err) {
        // A 401 is an HTTP answer: the org refused the credential and executed nothing, so even a mutating call may
        // be sent once more with the re-issued one (this is the behaviour `main` already had).
        if (err instanceof AuthExpiredError && !reissued) {
          reissued = true;
          this.log?.debug("session expired — re-resolving credentials", { org: this.profile.org });
          this.auth.invalidate();
          attempt--; // a re-issued token is not a network retry
          continue;
        }
        const t = transientOf(err);
        if (!t) throw err;
        const code = t.code ?? "no cause code";
        // A transport failure carries no HTTP answer, so a mutating call may or may not have been executed — a
        // second send could create a second record or run code twice. Never re-sent; the ledger and the run's
        // cleanup reconcile what it left, and this says so instead of guessing.
        if (!isRead) {
          throw new Error(`fetch failed (${code}) — ${where}: the outcome is unknown — the call may or may not have reached the org; not retried`, { cause: err });
        }
        if (attempt > delays.length) {
          throw new Error(`fetch failed (${code}) — ${where}, ${attempt} attempt(s), the org could not be reached`, { cause: err });
        }
        const waitMs = delays[attempt - 1]!;
        this.log?.warn("network failure — retrying", { org: this.profile.org, request: where, code, attempt, waitMs });
        await sleep(waitMs);
      }
    }
  }

  /**
   * ── Is this token THIS org's? Asked before the first request it carries ──
   *
   * The check lived only in `ConnectionFactory.open`, and `factory.get(profile).conn` — what discovery, the
   * catalog regression, the account picker and every read-only route use — never ran it: a config of org A whose
   * alias held org B's token read B, and discovery would have filed B's catalog as A's capture. So the transport
   * itself refuses: by the config's Organization Id (asked of `userinfo` with this token, directly — never through
   * `request`, which would ask itself), or, for a config without one, by the instance host the token was issued
   * for. A 401 on the question is an expired token like any other, so the caller's one refresh still applies.
   */
  private async proveOrg(creds: OrgCredentials): Promise<void> {
    const digest = createHash("sha256").update(creds.accessToken).digest("hex");
    if (this.provenTokens.has(digest)) return;
    try {
      await assertSameOrg(
        creds,
        { personaId: "connection", instanceUrl: this.profile.instanceUrl, ...(this.profile.orgId ? { orgId: this.profile.orgId } : {}) },
        this.fetchFn,
        undefined,
        this.opts.identityDeadlineMs ?? IDENTITY_DEADLINE_MS,
      );
    } catch (e) {
      if (e instanceof IdentityUnavailableError && e.status === 401) throw new AuthExpiredError("session expired or invalid");
      throw e;
    }
    this.provenTokens.add(digest);
  }

  /**
   * ── May this org be used at all? Asked before the first request a token carries ──
   *
   * This is the ONE place the question is asked for every live read and write: every REST call of the tool
   * leaves through `requestOnce`, whoever made the connection (the factory, a script, the dashboard, the kit),
   * so nothing can read an org this connection has not classified. The org's own row of Organization is asked
   * with this token, directly (never through `request`, which would ask itself), judged by the one rule
   * (../rules/org-use.mjs: a sandbox, or a trial a person allowed; production never, reading included; the Id
   * held against the config's), and the answer is kept per token for the life of the connection. The factory
   * asks the same gate before it hands a token out for a use that is not a request (`gatedStrategy`).
   *
   * What is NOT behind this gate, and why (the whole list):
   *   1. the classification query itself, below: it is the question;
   *   2. the identity questions (`proveOrg`, `whoIs`: the userinfo endpoint and the CLI's own answer): they say
   *      whose a token is and read no data of the org;
   *   3. a connection given a STAND-IN transport (`fetchFn` injected), and a factory given a stand-in strategy
   *      or transport: they reach no org. Only tests inject them; scripts/lib/org-use-choke.contract.test.mjs
   *      refuses a non-test file that does. A test of the gate
   *      itself turns it on over a stand-in with `gateStandIn`.
   * A failure to ask is a refusal in a fixed sentence (../rules/failures.mjs): the error's own text is not repeated.
   */
  async assertUsable(creds: OrgCredentials): Promise<void> {
    if (this.opts.gateStandIn !== true && this.fetchFn !== fetch) return;
    const digest = createHash("sha256").update(creds.accessToken).digest("hex");
    if (this.usableTokens.has(digest)) return;
    const version = this.profile.apiVersion ?? this.apiVersionCache ?? CLASSIFY_API_VERSION;
    let res: Response;
    try {
      res = await this.fetchFn(`${creds.instanceUrl}/services/data/v${version}/query?q=${encodeURIComponent(ORG_CLASS_SOQL)}`, {
        method: "GET",
        signal: AbortSignal.timeout(READ_DEADLINE_MS),
        headers: { Authorization: `Bearer ${creds.accessToken}` },
      });
    } catch (e) {
      throw new OrgUseRefusedError(`its class could not be measured (${requestFailureSentence(e)}), and an org whose class is unknown is not used`);
    }
    if (res.status === 401) throw new AuthExpiredError("session expired or invalid");
    const body = (await res.json().catch(() => null)) as { records?: Array<Record<string, unknown>> } | null;
    const row = res.ok ? body?.records?.[0] : undefined;
    if (!row) throw new OrgUseRefusedError(`its class could not be measured (the org answered ${res.status} to the one question about what it is), and an org whose class is unknown is not used`);
    assertOrgMayBeUsed(
      {
        ...(typeof row["Id"] === "string" ? { orgId: row["Id"] } : {}),
        ...(typeof row["Name"] === "string" ? { name: row["Name"] } : {}),
        isSandbox: row["IsSandbox"] as boolean,
        organizationType: typeof row["OrganizationType"] === "string" ? row["OrganizationType"] : "",
        trialExpirationDate: typeof row["TrialExpirationDate"] === "string" ? row["TrialExpirationDate"] : null,
      },
      this.profile,
    );
    this.usableTokens.add(digest);
  }

  private async requestOnce(
    path: string,
    init?: { method?: string; body?: unknown; headers?: Record<string, string>; mutates?: boolean },
  ): Promise<unknown> {
    const creds = await this.auth.resolve();
    await this.proveOrg(creds);
    await this.assertUsable(creds);
    const url = path.startsWith("/services/")
      ? `${creds.instanceUrl}${path}`
      : `${creds.instanceUrl}/services/data/v${await this.apiVersion()}${path}`;

    // ── A DEADLINE on every READ, and on reads only ──
    //
    // One hung read held the run, its org slot, its browser and its cleanup forever — a Stop is honoured only
    // between steps. A read that passes its deadline is a plain failure: nothing about the org is unknown
    // afterwards. A call that MUTATES the org (any non-GET method, a GET marked `mutates`, or one that runs code) has no deadline here, on purpose: a write cut off by a timer is a write whose outcome
    // nobody knows, and this tool has no policy yet for what cleanup may safely do then. Until one exists, a
    // write waits for the org's answer (a hung write still hangs its run).
    const method = init?.method ?? "GET";
    const deadlineMs = isReadCall(path, init) ? READ_DEADLINE_MS : undefined;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        ...(deadlineMs !== undefined ? { signal: AbortSignal.timeout(deadlineMs) } : {}),
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
          // Caller-supplied headers LAST so they can override nothing above by accident and everything
          // deliberately. The one real consumer is the duplicate-rule bypass — see `WriteSession.create`.
          ...(init?.headers ?? {}),
        },
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch (e) {
      if (deadlineMs !== undefined && isDeadline(e)) throw new TransportTimeoutError(method, path, deadlineMs);
      throw e;
    }

    if (res.status === 204) return null;
    // A read's deadline covers the BODY too: headers can arrive and the body stall.
    // A body that is merely not JSON is still `null`, as before; only the deadline is an error.
    const body: unknown = await res.json().catch((e: unknown) => {
      if (deadlineMs !== undefined && isDeadline(e)) throw new TransportTimeoutError(method, path, deadlineMs);
      return null;
    });
    if (res.ok) return body;

    // REST errors arrive as an ARRAY of {errorCode, message} — EXCEPT the Actions API, which answers
    // `[{actionName, isSuccess: false, errors: [{statusCode, message}]}]`. Measured: a failing
    // `runSalesforcePricing` surfaced as "400: request failed" and the org's own reason
    // (`NO_CONTEXT_RUNTIME_FOUND — this context instance is no longer active`) was thrown away. An
    // error message that hides the org's diagnosis costs an investigation every time.
    const raw = Array.isArray(body) ? (body[0] ?? {}) : {};
    const nested = (raw as { errors?: Array<{ statusCode?: string; message?: string }> }).errors?.[0];
    const first: RestErrorBody = nested
      ? {
          ...(nested.statusCode ? { errorCode: nested.statusCode } : {}),
          ...(nested.message ? { message: nested.message } : {}),
        }
      : (raw as RestErrorBody);
    if (res.status === 401) {
      throw new AuthExpiredError(first.message ?? "session expired or invalid");
    }
    throw new SalesforceRestError(
      `${first.errorCode ?? res.status}: ${first.message ?? "request failed"} (${init?.method ?? "GET"} ${path})`,
      res.status,
      first.errorCode,
    );
  }

  /** Run SOQL, following nextRecordsUrl to completion. Complete or explicit — never silently partial. */
  async query<T = Record<string, unknown>>(soql: string, opts: QueryOptions = {}): Promise<QueryResult<T>> {
    const cap = opts.maxRows ?? HARD_CAP_ROWS;
    const records: T[] = [];
    let page = (await this.request(`/query?q=${encodeURIComponent(soql)}`)) as {
      records?: T[];
      totalSize?: number;
      done?: boolean;
      nextRecordsUrl?: string;
    };
    const totalSize = page.totalSize ?? 0;

    for (;;) {
      records.push(...(page.records ?? []));
      if (records.length >= cap) {
        if (opts.maxRows !== undefined) {
          this.log?.warn("query truncated at caller's maxRows", {
            org: this.profile.org,
            maxRows: opts.maxRows,
            totalSize,
          });
          return { records: records.slice(0, cap), totalSize, truncated: true };
        }
        throw new Error(
          `SOQL result exceeded the ${HARD_CAP_ROWS}-row backstop (totalSize=${totalSize}). ` +
            "Narrow the query, or pass maxRows to opt into an explicit partial.",
        );
      }
      if (page.done !== false || !page.nextRecordsUrl) break;
      page = (await this.request(page.nextRecordsUrl)) as typeof page;
    }
    return { records, totalSize, truncated: false };
  }

  /**
   * Object describe → field list. The portability answer to org-dependent fields: which
   * fields exist is read per org, never assumed (hard rule #2).
   *
   * Returns the full `FieldDescribe`, relationship metadata included — a caller writing a
   * dot-path key needs `relationshipName`, and a caller judging a key needs `nillable`.
   *
   * An object that exists cannot have zero fields (every sObject has `Id`), so an empty
   * `fields` array means the response was not the shape we think it is — that THROWS
   * rather than returning `[]`. A describe helper answering "no fields" reads as "this
   * object is featureless" and every consumer downstream draws a false conclusion.
   */
  async describe(sobject: string): Promise<FieldDescribe[]> {
    const r = (await this.request(`/sobjects/${sobject}/describe`)) as {
      fields?: Array<Record<string, unknown>>;
    };
    const fields = r.fields ?? [];
    if (fields.length === 0) {
      throw new Error(
        `describe(${sobject}) returned no fields — the response shape is unexpected, ` +
          "not the object. Refusing to report an object as featureless.",
      );
    }
    return fields.map((f) => ({
      name: String(f["name"]),
      type: String(f["type"]),
      custom: Boolean(f["custom"]),
      nillable: Boolean(f["nillable"]),
      unique: Boolean(f["unique"]),
      externalId: Boolean(f["externalId"]),
      relationshipName: (f["relationshipName"] as string | null | undefined) ?? null,
      referenceTo: Array.isArray(f["referenceTo"]) ? (f["referenceTo"] as string[]) : [],
      // ACTIVE values only: an inactive value is one the org will reject on create, so offering
      // it as valid would trade a loud refusal here for a confusing one from the API.
      picklistValues: Array.isArray(f["picklistValues"])
        ? (f["picklistValues"] as Array<Record<string, unknown>>)
            .filter((v) => v["active"] !== false)
            .map((v) => String(v["value"]))
        : [],
      ...(f["autoNumber"] === true ? { autoNumber: true } : {}),
      ...(f["calculated"] === true && !f["calculatedFormula"] ? { rollup: true } : {}),
      ...(typeof f["label"] === "string" ? { label: f["label"] } : {}),
      ...(typeof f["inlineHelpText"] === "string" && f["inlineHelpText"] ? { inlineHelpText: f["inlineHelpText"] } : {}),
      ...(Array.isArray(f["picklistValues"]) && (f["picklistValues"] as unknown[]).length
        ? {
            picklistEntries: (f["picklistValues"] as Array<Record<string, unknown>>)
              .filter((v) => v["active"] !== false)
              .map((v) => ({ value: String(v["value"]), label: String(v["label"] ?? v["value"]) })),
          }
        : {}),
      ...(typeof f["createable"] === "boolean" ? { createable: f["createable"] } : {}),
      ...(typeof f["updateable"] === "boolean" ? { updateable: f["updateable"] } : {}),
      ...(typeof f["defaultedOnCreate"] === "boolean" ? { defaultedOnCreate: f["defaultedOnCreate"] } : {}),
    }));
  }

  /**
   * Object describe → child relationships: what a DELETE of this object reaches. The same endpoint as
   * `describe`, read for the other half of its answer; the delete guard asks it once per sobject.
   *
   * Unlike `fields`, an EMPTY list is a fact here: a leaf object legitimately has no children. The
   * response shape is still checked — a body without `childRelationships` at all is not a describe,
   * and is refused rather than read as "nothing cascades".
   */
  async childRelationships(sobject: string): Promise<ChildRelationship[]> {
    const r = (await this.request(`/sobjects/${sobject}/describe`)) as {
      childRelationships?: Array<Record<string, unknown>>;
    };
    if (!Array.isArray(r.childRelationships)) {
      throw new Error(
        `describe(${sobject}) carried no childRelationships — the response shape is unexpected. ` +
          "Refusing to report an object as having nothing that cascades.",
      );
    }
    return r.childRelationships.map((c) => ({
      childSObject: String(c["childSObject"]),
      field: String(c["field"]),
      relationshipName: (c["relationshipName"] as string | null | undefined) ?? null,
      cascadeDelete: c["cascadeDelete"] === true,
      restrictedDelete: c["restrictedDelete"] === true,
    }));
  }

  /** Names of every sobject this org exposes — Phase-0 ABSENT detection. */
  async sobjectNames(): Promise<Set<string>> {
    return new Set((await this.sobjectCatalog()).keys());
  }

  /**
   * The org's global `/sobjects` listing, by name, with the flags a caller may branch on. One call
   * for the whole org; callers that need it more than once cache the Map.
   */
  async sobjectCatalog(): Promise<Map<string, SObjectFlags>> {
    const r = (await this.request("/sobjects")) as {
      sobjects?: Array<{ name: string; queryable?: unknown; deletable?: unknown; createable?: unknown }>;
    };
    return new Map(
      (r.sobjects ?? []).map((s) => [
        s.name,
        {
          name: s.name,
          queryable: s.queryable === true,
          deletable: s.deletable === true,
          // Only when the org states it: an absent flag must not read as "nobody can create this".
          ...(typeof s.createable === "boolean" ? { createable: s.createable } : {}),
        },
      ]),
    );
  }

  /** Raw /limits payload — rlm-infra/limits interprets it. */
  /**
   * The user and org behind this connection's token, as the org states it. One door for the question, because the
   * generic `request` is the wrong one for it: it follows redirects, and `/services/oauth2/userinfo` answers a
   * browser session (a Login-As persona) with a 302 to `/secur/logout.jsp` — measured — so asking through `request`
   * re-sent the session to the logout page and then reported "the org would not say". Here a browser session is
   * asked over REST (`askWho`), an OAuth token through userinfo with redirects NOT followed, and a 401 earns the one
   * re-issue every request gets. Fields the org did not give come back absent; the caller decides what that means.
   */
  async whoIs(): Promise<{ userId?: string; organizationId?: string }> {
    // ONE bounded handler for every identity path (the org proof, the REST ask of a browser session, userinfo for
    // an OAuth token): a 401 from any of them is an expired credential and earns exactly one invalidate and
    // re-resolve; a second 401 is a refusal. An org mismatch is never retried — it is not an expiry.
    for (let attempt = 1; ; attempt++) {
      const creds = await this.auth.resolve();
      try {
        await this.proveOrg(creds);
        return await this.askIdentity(creds);
      } catch (e) {
        const expired = e instanceof AuthExpiredError || (e instanceof IdentityUnavailableError && e.status === 401);
        if (!expired) throw e;
        if (attempt > 1) throw e instanceof AuthExpiredError ? e : new AuthExpiredError("session expired or invalid — still refused after one re-issue");
        this.log?.debug("identity answered 401 — re-resolving credentials once", { org: this.profile.org });
        this.auth.invalidate();
      }
    }
  }

  /** The identity question for ONE credential; a 401 surfaces as an error for `whoIs`'s single refresh. */
  private async askIdentity(creds: OrgCredentials): Promise<{ userId?: string; organizationId?: string }> {
    const deadlineMs = this.opts.identityDeadlineMs ?? IDENTITY_DEADLINE_MS;
    if (creds.session === "ui") {
      const w = await askWho(creds, this.fetchFn, deadlineMs);
      return { ...(w.userId ? { userId: w.userId } : {}), ...(w.organizationId ? { organizationId: w.organizationId } : {}) };
    }
    const res = await this.fetchFn(`${creds.instanceUrl}/services/oauth2/userinfo`, {
      headers: { Authorization: `Bearer ${creds.accessToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(deadlineMs),
    });
    if (res.status === 401) throw new AuthExpiredError("session expired or invalid");
    if (!res.ok) return {};
    const b = (await res.json().catch(() => ({}))) as { user_id?: unknown; organization_id?: unknown };
    return {
      ...(typeof b.user_id === "string" && b.user_id ? { userId: b.user_id } : {}),
      ...(typeof b.organization_id === "string" && b.organization_id ? { organizationId: b.organization_id } : {}),
    };
  }

  async limits(): Promise<Record<string, { Max: number; Remaining: number }>> {
    return (await this.request("/limits")) as Record<string, { Max: number; Remaining: number }>;
  }
}
