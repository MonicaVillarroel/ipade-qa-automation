// What a role's user can actually DO — asked of the platform as that user. The names of its assignments are
// a separate question (`rights.ts`); every case here is one those names could not have answered.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { PersonaCapabilities } from "@rlm/contracts";
import { judgeCapabilities, readCapabilities, type CapabilityReader, type ObservedCapabilities } from "./capabilities";
import { SalesforceRestError } from "./connection";

const SELLER: PersonaCapabilities = {
  objects: {
    Account: { require: ["read", "create", "edit"], forbid: ["delete"] },
    QuoteLineItem: { require: ["create"] },
  },
  fields: { "Opportunity.Margin__c": { forbid: ["read"] } },
  systemPermissions: { forbid: ["ModifyAllData"], require: ["ApiEnabled"] },
  recordTypes: { require: ["Opportunity.Direct"] },
};

type Describe = {
  queryable: boolean;
  createable: boolean;
  updateable: boolean;
  deletable: boolean;
  fields: Array<{ name: string; updateable: boolean }>;
  recordTypeInfos: Array<{ developerName: string; available: boolean }>;
};
const obj = (over: Partial<Describe> = {}): Describe => ({
  queryable: true,
  createable: true,
  updateable: true,
  deletable: false,
  fields: [{ name: "Name", updateable: true }],
  recordTypeInfos: [],
  ...over,
});

/** A connection that answers describe and UserPermissionAccess as ONE user would see them. */
function asUser(describes: Record<string, Describe | 404>, system: Record<string, boolean>): CapabilityReader & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async request(path: string) {
      asked.push(path);
      const name = /\/sobjects\/([^/]+)\/describe/.exec(path)?.[1] ?? "";
      const d = describes[name];
      if (d === 404 || d === undefined) throw new SalesforceRestError("NOT_FOUND: The requested resource does not exist", 404, "NOT_FOUND");
      return d;
    },
    async query<T>(soql: string) {
      asked.push(soql);
      const rec: Record<string, boolean> = {};
      for (const m of soql.matchAll(/Permissions(\w+)/g)) rec[`Permissions${m[1]}`] = Boolean(system[m[1]!]);
      return { records: [rec as unknown as T] };
    },
  };
}

const FIT_SELLER = asUser(
  {
    Account: obj(),
    QuoteLineItem: obj(),
    Opportunity: obj({ fields: [{ name: "Name", updateable: true }], recordTypeInfos: [{ developerName: "Direct", available: true }] }),
  },
  { ApiEnabled: true, ModifyAllData: false },
);

test("a seller the platform answers for exactly as the role needs: no problems", async () => {
  const seen = await readCapabilities(FIT_SELLER, SELLER);
  assert.deepEqual(judgeCapabilities(SELLER, seen), []);
});

test("THE case names cannot catch: same assignments, but a set the seller holds gained Modify All Data and Account delete", async () => {
  const widened = asUser(
    {
      Account: obj({ deletable: true }),
      QuoteLineItem: obj(),
      Opportunity: obj({ recordTypeInfos: [{ developerName: "Direct", available: true }] }),
    },
    { ApiEnabled: true, ModifyAllData: true },
  );
  assert.deepEqual(judgeCapabilities(SELLER, await readCapabilities(widened, SELLER)), [
    "CAN delete Account — forbidden for the role",
    "HAS system permission ModifyAllData — forbidden for the role",
  ]);
});

test("a field the role must not see, seen; a record type the scenario needs, not available — both named", async () => {
  const leaky = asUser(
    {
      Account: obj(),
      QuoteLineItem: obj(),
      Opportunity: obj({ fields: [{ name: "Margin__c", updateable: false }], recordTypeInfos: [{ developerName: "Direct", available: false }] }),
    },
    { ApiEnabled: true },
  );
  assert.deepEqual(judgeCapabilities(SELLER, await readCapabilities(leaky, SELLER)), [
    "CAN read Opportunity.Margin__c — forbidden for the role",
    "record type Opportunity.Direct is not available to the user",
  ]);
});

test("an object the user cannot see at all (describe 404) means NONE of its operations — every required one is named", async () => {
  const blind = asUser({ Account: obj(), QuoteLineItem: 404, Opportunity: obj({ recordTypeInfos: [{ developerName: "Direct", available: true }] }) }, { ApiEnabled: true });
  const seen = await readCapabilities(blind, SELLER);
  assert.deepEqual(seen.objects["QuoteLineItem"], { read: false, create: false, edit: false, delete: false });
  assert.deepEqual(judgeCapabilities(SELLER, seen), ["cannot create QuoteLineItem — the role needs it"]);
});

test("a missing required system permission and missing object operations are named", () => {
  const seen: ObservedCapabilities = {
    objects: { Account: { read: true, create: false, edit: false, delete: false }, QuoteLineItem: { read: true, create: true, edit: true, delete: false } },
    fields: { "Opportunity.Margin__c": { read: false, edit: false } },
    system: { ApiEnabled: false, ModifyAllData: false },
    recordTypes: { "Opportunity.Direct": true },
  };
  assert.deepEqual(judgeCapabilities(SELLER, seen), [
    "cannot create Account — the role needs it",
    "cannot edit Account — the role needs it",
    "lacks system permission ApiEnabled — the role needs it",
  ]);
});

test("each object is described ONCE, however many fields and record types name it; one query for system permissions", async () => {
  const r = asUser({ Account: obj(), QuoteLineItem: obj(), Opportunity: obj({ recordTypeInfos: [{ developerName: "Direct", available: true }] }) }, { ApiEnabled: true });
  await readCapabilities(r, SELLER);
  assert.deepEqual(r.asked.filter((a) => a.includes("/describe")).sort(), [
    "/sobjects/Account/describe",
    "/sobjects/Opportunity/describe",
    "/sobjects/QuoteLineItem/describe",
  ]);
  assert.equal(r.asked.filter((a) => a.includes("UserPermissionAccess")).length, 1);
});

test("an error other than 'not visible' is NOT read as 'no access' — it propagates, so the result is unchecked, never a pass", async () => {
  const broken: CapabilityReader = {
    async request() {
      throw new SalesforceRestError("REQUEST_LIMIT_EXCEEDED", 403, "REQUEST_LIMIT_EXCEEDED");
    },
    async query() {
      return { records: [] };
    },
  };
  await assert.rejects(() => readCapabilities(broken, SELLER), /REQUEST_LIMIT_EXCEEDED/);
});

test("a spec naming a system permission the org does not have is an error, not a silent false", async () => {
  const r: CapabilityReader = {
    async request() {
      return obj();
    },
    async query() {
      throw new SalesforceRestError("INVALID_FIELD: No such column 'PermissionsNoSuchThing'", 400, "INVALID_FIELD");
    },
  };
  await assert.rejects(() => readCapabilities(r, { systemPermissions: { forbid: ["NoSuchThing"] } }), /INVALID_FIELD/);
});
