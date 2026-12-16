// ══════════════════════════════════════════════════════════
// ── Test support — a fake ORG, not a fake connection ───────
// ══════════════════════════════════════════════════════════
//
// NOT a test file (the runner globs `*.test.ts`), and not part of the module's public surface —
// nothing in `index.ts` exports it.
//
// It exists because three test files now need the same harness, which is the point this repo's
// own rule says to extract at. What it deliberately is NOT: a structural double of
// `OrgConnection`. A hand-rolled `{ request() {} }` agrees with whatever the module under test
// believes and proves nothing. This builds a REAL connection over a fake `fetch`, so every test
// exercises the actual REST shapes — a 201 body, a 204 with no content, an error array, the 401
// retry — and a wrong assumption about any of them fails here rather than against a client org.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OrgProfile } from "@rlm/contracts";
import { OrgConnection, RecoveryLedger, type AuthStrategy } from "@rlm/infra";
import { WriteSession } from "./write";

export const PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: false,
  authMethod: "sf-cli",
  writesAllowed: true,
  writesAllowedReason: "unit test",
};

export const auth = (): AuthStrategy => ({
  kind: "sf-cli",
  resolve: async () => ({ accessToken: "tok", instanceUrl: "https://i" }),
  invalidate() {},
});

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The stand-in org of these tests: a sandbox. (The name is kept: many tests import it.) */
export const DEMO_ORG = {
  records: [
    {
      Name: "Demo Org",
      IsSandbox: true,
      OrganizationType: "Enterprise Edition",
      TrialExpirationDate: null,
    },
  ],
  totalSize: 1,
  done: true,
};

export interface Call {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

export interface Handler {
  match: RegExp;
  method?: string;
  respond: () => Response;
}

/**
 * A fake org. `handlers` map a url fragment + method to a response; the Organization query the
 * write gate makes is answered from `orgRow` so every test does not have to declare it.
 *
 * An unmatched request answers 404 NAMING what was not handled — a silent empty body would make
 * a test pass for the wrong reason, which is the failure mode a fake exists to avoid.
 */
export function fakeOrg(handlers: Handler[], orgRow: unknown = DEMO_ORG) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const method = init?.method ?? "GET";
    const text = String(url);
    calls.push({
      method,
      url: text,
      ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
    });
    if (text.includes("/query?q=") && text.includes("Organization")) return json(orgRow);
    for (const h of handlers) {
      if (h.match.test(text) && (!h.method || h.method === method)) return h.respond();
    }
    // Every write session asks the org who it is at open (the run's identity line), so — like the write
    // gate's Organization query — it is answered by default. A test about identity declares its own
    // `whoAmI` handler, which matches first.
    if (/\/services\/oauth2\/userinfo$/.test(text)) {
      return json({ organization_id: "00D1", user_id: ME, preferred_username: "qa@example.com" });
    }
    return json([{ errorCode: "NOT_FOUND", message: `no handler for ${method} ${text}` }], 404);
  };
  return { calls, fetchFn };
}

/** A ledger on a fresh temp file, so tests never share a trail. */
export function ledgerFor(runId = "run-1") {
  const file = join(mkdtempSync(join(tmpdir(), "rlm-rt-")), "ledger.jsonl");
  return { file, ledger: new RecoveryLedger(file, runId, "demo") };
}

/** Records every sleep so pacing is asserted rather than waited for. */
export function paceSpy() {
  const waited: number[] = [];
  return {
    waited,
    options: { sleeper: async (ms: number) => void waited.push(ms), random: () => 0.5 },
  };
}

/** Open a WriteSession against a fake org, with pacing stubbed. */
export async function openSession(
  fetchFn: typeof fetch,
  profile: OrgProfile = PROFILE,
  ledger = ledgerFor().ledger,
  pace = paceSpy(),
) {
  const conn = new OrgConnection(profile, auth(), undefined, fetchFn);
  return {
    session: await WriteSession.open({ conn, ledger, paceOptions: pace.options }),
    conn,
    pace,
    ledger,
  };
}

/** `POST /sobjects/{X}` → this id. The shape a real create returns. */
export const createOk = (sobject: string, id: string): Handler => ({
  match: new RegExp(`/sobjects/${sobject}$`),
  method: "POST",
  respond: () => json({ id, success: true }, 201),
});

/** `DELETE /sobjects/...` → 204, the shape a real delete returns. */
export const deleteOk = (match: RegExp): Handler => ({
  match,
  method: "DELETE",
  respond: () => new Response(null, { status: 204 }),
});

// ══ the delete guard's questions ══
//
// Every delete asks the org three things before the DELETE goes out (`delete-guard.ts`): who the run's
// users are (`userinfo`), who created the record (a creator query per object), and what a delete would
// cascade (`describe.childRelationships` + the `/sobjects` listing). An unanswered question is a REFUSAL,
// by design — so a test that deletes must answer all three, and `ownedByMe` answers them in the shape
// a record of our own produces. The negative tests below replace one answer at a time.

/** The user this harness runs as, and a user it does not. Short on purpose — not an Id shape the leak gate hunts. */
export const ME = "005ME";
export const SOMEONE_ELSE = "005THEM";

/** `/services/oauth2/userinfo` → this user in this org. */
export const whoAmI = (userId: string = ME, orgId = "00D1"): Handler => ({
  match: /\/services\/oauth2\/userinfo$/,
  method: "GET",
  respond: () => json({ organization_id: orgId, user_id: userId, preferred_username: "qa@example.com" }),
});

/** The creator query — `SELECT Id, CreatedById, CreatedDate FROM {sobject} WHERE Id IN (…)` — answered with `rows`. */
export const createdBy = (
  sobject: string,
  rows: Array<{ Id: string; CreatedById: string | null; CreatedDate?: string }>,
): Handler => ({
  match: new RegExp(`/query\\?q=SELECT%20Id%2C%20CreatedById%2C%20CreatedDate%20FROM%20${sobject}%20WHERE%20Id%20IN`),
  method: "GET",
  respond: () =>
    json({
      totalSize: rows.length,
      done: true,
      records: rows.map((r) => ({ CreatedDate: "2026-07-28T12:00:00.000+0000", ...r })),
    }),
});

/** `describe` of one object: a field list (so adoption inside `cleanupRun` works too) plus its child relationships. */
export const describeWith = (
  sobject: string,
  children: Array<{ childSObject: string; field: string; cascadeDelete?: boolean; restrictedDelete?: boolean }> = [],
): Handler => ({
  match: new RegExp(`/sobjects/${sobject}/describe$`),
  method: "GET",
  respond: () =>
    json({
      name: sobject,
      deletable: true,
      fields: [
        { name: "Id", type: "id" },
        { name: "Name", type: "string" },
      ],
      childRelationships: children.map((c) => ({
        cascadeDelete: c.cascadeDelete ?? true,
        restrictedDelete: c.restrictedDelete ?? false,
        relationshipName: null,
        ...c,
      })),
    }),
});

/** The org's `/sobjects` listing: every name given is queryable unless listed in `notQueryable`. */
export const sobjectsListing = (names: string[], notQueryable: string[] = []): Handler => ({
  match: /\/sobjects$/,
  method: "GET",
  respond: () =>
    json({
      sobjects: [...new Set([...names, ...notQueryable])].map((name) => ({
        name,
        queryable: !notQueryable.includes(name),
        deletable: true,
      })),
    }),
});

/** The dependents query's url prefix — `SELECT Id, CreatedById, CreatedDate FROM {child} WHERE {field} = '{parentId}'`. */
const dependentsMatch = (child: string, field: string, parentId: string) =>
  new RegExp(`/query\\?q=SELECT%20Id%2C%20CreatedById%2C%20CreatedDate%20FROM%20${child}%20WHERE%20${field}%20%3D%20'${parentId}'`);

/**
 * The dependents query answered with rows SOMEONE ELSE made — foreign by creator, whatever the time.
 * `encodeURIComponent` leaves `'` and `(` alone, so they appear literally in the url.
 */
export const foreignRowsOn = (child: string, field: string, parentId: string, ids: string[]): Handler =>
  rowsOn(child, field, parentId, ids.map((Id) => ({ Id, CreatedById: SOMEONE_ELSE })));

/** The dependents query answered with exactly these rows — for tests about WHEN a row of our own user was made. */
export const rowsOn = (
  child: string,
  field: string,
  parentId: string,
  rows: Array<{ Id: string; CreatedById: string; CreatedDate?: string }>,
): Handler => ({
  match: dependentsMatch(child, field, parentId),
  method: "GET",
  respond: () =>
    json({ totalSize: rows.length, done: true, records: rows.map((r) => ({ CreatedDate: "2026-07-28T12:00:00.000+0000", ...r })) }),
});

/**
 * The guard's three answers for records that are OURS: created by `userId`, with no cascading children.
 * The shape every positive delete test starts from; a negative test prepends the one answer it changes,
 * because `fakeOrg` takes the first handler that matches.
 */
export function ownedByMe(records: Array<[sobject: string, id: string]>, userId: string = ME): Handler[] {
  const bySobject = new Map<string, string[]>();
  for (const [sobject, id] of records) bySobject.set(sobject, [...(bySobject.get(sobject) ?? []), id]);
  return [
    whoAmI(userId),
    sobjectsListing([...bySobject.keys()]),
    ...[...bySobject].flatMap(([sobject, ids]) => [
      describeWith(sobject),
      createdBy(sobject, ids.map((Id) => ({ Id, CreatedById: userId }))),
    ]),
  ];
}

/**
 * The Order tripwire's question — `SELECT Id FROM Order WHERE AccountId = …` — answered with `ids`.
 *
 * `FROM Order` immediately, so `FulfillmentOrder` never matches. Every test that deletes an Account must
 * answer it: an unanswered question fails the tripwire CLOSED, which is the behaviour, not a harness gap.
 */
export const ordersOnAccount = (ids: string[] = []): Handler => ({
  match: /\/query\?q=SELECT%20Id%20FROM%20Order%20WHERE%20AccountId/,
  method: "GET",
  respond: () => json({ totalSize: ids.length, done: true, records: ids.map((Id) => ({ Id })) }),
});
