// `openAs` is the one place a door turns `--persona` into a proven connection. Each case is a way a run
// could have gone as the wrong user — or cleaned up as one — while printing green.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { EngagementPorts, OrgProfile } from "@rlm/contracts";
import { ConnectionFactory } from "./factory";
import { IdentityMismatchError, PersonaRefusedError } from "./identity";
import { identityLine, openAs, runPersona } from "./open-as";
import type { AuthStrategy } from "./types";

const INSTANCE = "https://example.my.salesforce.com";

const profile: OrgProfile = {
  org: "lab",
  label: "Lab",
  alias: "lab",
  instanceUrl: INSTANCE,
  username: "owner@example.com",
  isSandbox: true,
  authMethod: "sf-cli",
  personas: {
    admin: { alias: "lab-admin", username: "admin@example.com" },
    seller: { alias: "lab-seller", username: "seller@example.com" },
  },
} as OrgProfile;

const ports = {
  personas: {
    roles: [
      { id: "admin", label: "Admin" },
      { id: "seller", label: "Seller" },
      { id: "reviewer", label: "Reviewer" },
    ],
    default: "seller",
    cleanup: "admin",
  },
} as unknown as EngagementPorts;

/** The token each alias holds, and whom the org says each token belongs to. */
const TOKEN_OF: Record<string, string> = { lab: "t-owner", "lab-admin": "t-admin", "lab-seller": "t-seller" };
const OWNER_OF: Record<string, string> = { "t-owner": "owner@example.com", "t-admin": "admin@example.com", "t-seller": "seller@example.com" };

function strategy(alias: string, tokenOf = TOKEN_OF): AuthStrategy & { resolved: number } {
  const s = {
    resolved: 0,
    async resolve() {
      s.resolved++;
      return { accessToken: tokenOf[alias]!, instanceUrl: INSTANCE, username: undefined };
    },
    invalidate() {},
  };
  return s as unknown as AuthStrategy & { resolved: number };
}

function factory(tokenOf = TOKEN_OF) {
  const built: string[] = [];
  const f = new ConnectionFactory(undefined, {
    build: (p) => (built.push(p.alias), strategy(p.alias, tokenOf)),
    buildFor: (alias) => (built.push(alias), strategy(alias, tokenOf)),
    fetchFn: (async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization!.replace("Bearer ", "");
      return new Response(JSON.stringify({ preferred_username: OWNER_OF[token] }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  return { f, built };
}

test("no --persona → the policy's default role acts, and the cleanup persona is opened beside it", async () => {
  const { f, built } = factory();
  const got = await openAs(profile, ports, { factory: f });
  assert.deepEqual(built, ["lab-seller", "lab-admin"]);
  assert.equal(got.line, "seller · seller@example.com · verified by the org");
  assert.equal(got.cleanupLine, "admin · admin@example.com · verified by the org");
  assert.notEqual(got.cleanup?.conn, got.conn, "cleanup must be a connection of its own");
});

test("--persona admin — the cleanup persona itself: ONE identity, and the line says why", async () => {
  const { f, built } = factory();
  const got = await openAs(profile, ports, { requested: "admin", factory: f });
  assert.deepEqual(built, ["lab-admin"]);
  assert.equal(got.cleanup, undefined);
  assert.match(got.cleanupLine, /same identity — admin is the policy's cleanup persona/);
});

test("--persona default → the org's own alias, verified against the config's username; admin cleans up", async () => {
  const { f, built } = factory();
  const got = await openAs(profile, ports, { requested: "default", factory: f });
  assert.deepEqual(built, ["lab", "lab-admin"]);
  assert.equal(got.line, "default · owner@example.com · verified by the org");
});

test("no persona policy: the org default does both, and the cleanup line SAYS so", async () => {
  const { f, built } = factory();
  const got = await openAs(profile, undefined, { factory: f });
  assert.deepEqual(built, ["lab"]);
  assert.match(got.cleanupLine, /declares no cleanup persona/);
});

test("a policy with NO cleanup persona: the seller acts, the ORG'S OWN alias cleans up — never the seller", async () => {
  const { cleanup: _drop, ...noCleanup } = ports.personas!;
  const { f, built } = factory();
  const got = await openAs(profile, { personas: noCleanup } as unknown as EngagementPorts, { factory: f });
  assert.deepEqual(built, ["lab-seller", "lab"]);
  assert.equal(got.cleanupLine, "default · owner@example.com · verified by the org");
});

test("a typo is refused by its own name before any token is asked for", async () => {
  const { f, built } = factory();
  await assert.rejects(
    openAs(profile, ports, { requested: "Seller", factory: f }),
    (e: Error) => e instanceof PersonaRefusedError && /not declared/.test(e.message),
  );
  assert.deepEqual(built, []);
});

test("a declared but UNBOUND role is refused and says so", async () => {
  const { f } = factory();
  await assert.rejects(
    openAs(profile, ports, { requested: "reviewer", factory: f }),
    (e: Error) => e instanceof PersonaRefusedError && /no binding/.test(e.message) && /reviewer/.test(e.message),
  );
});

test("an UNBOUND cleanup persona is refused before the acting persona's token is asked for", async () => {
  const { admin: _drop, ...onlySeller } = profile.personas!;
  const { f, built } = factory();
  await assert.rejects(
    openAs({ ...profile, personas: onlySeller } as OrgProfile, ports, { factory: f }),
    (e: Error) => e instanceof PersonaRefusedError && e.personaId === "admin",
  );
  assert.deepEqual(built, [], "the second missing binding must not cost a login attempt on the first");
});

// Whoever deletes is an identity a person signed in. A role reached with Login As may ACT; it may not clean up.
test("a cleanup persona reached with Login As is refused by name before ANY token is asked for; as the acting role it is not", async () => {
  const viaLoginAs = { ...profile.personas, admin: { alias: "login-as:lab", username: "admin@example.com" } };
  const { f, built } = factory();
  await assert.rejects(
    openAs({ ...profile, personas: viaLoginAs } as OrgProfile, ports, { factory: f }),
    (e: unknown) => e instanceof PersonaRefusedError && e.personaId === "admin" && /cleanup does not run through a\s+Login-As session/.test(e.message.replace(/\s+/g, " ")) && /Nothing was created/.test(e.message),
  );
  assert.deepEqual(built, [], "no strategy was built: the refusal comes before the acting persona's token as well");
  // The same policy with no cleanup persona: the org's own alias cleans up, so nothing is refused here.
  const noCleanup = { ...(ports.personas as object), cleanup: undefined };
  const second = factory();
  const got = await openAs(profile, { personas: noCleanup } as unknown as EngagementPorts, { factory: second.f });
  assert.match(got.cleanupLine, /owner@example\.com/);
});

test("NEGATIVE CONTROL: the seller alias holding the admin's token is refused", async () => {
  // The exact accident the check exists for: a person logged into the browser as the admin when binding
  // the seller alias, so the CLI stored the admin's token under the seller's name.
  const { f } = factory({ ...TOKEN_OF, "lab-seller": "t-admin" });
  await assert.rejects(
    openAs(profile, ports, { requested: "seller", factory: f }),
    (e: Error) => e instanceof IdentityMismatchError && e.actual === "admin@example.com",
  );
});

test("NEGATIVE CONTROL: the CLEANUP alias holding the seller's token is refused — deletes would go as the seller", async () => {
  const { f } = factory({ ...TOKEN_OF, "lab-admin": "t-seller" });
  await assert.rejects(
    openAs(profile, ports, { factory: f }),
    (e: Error) => e instanceof IdentityMismatchError && e.personaId === "admin" && e.actual === "seller@example.com",
  );
});

test("no username in the config → the line says NOT verified, never a tick", async () => {
  const { username: _drop, ...bare } = profile;
  const { f } = factory();
  const got = await openAs(bare as OrgProfile, undefined, { factory: f });
  assert.equal(got.identity.verified, false);
  assert.match(got.line, /^default · alias lab · NOT verified — /);
  assert.doesNotMatch(identityLine(got.identity), /verified by the org/);
});

test("an alias with no token is a REFUSAL naming the login command — not a failure that implies records", async () => {
  const f = new ConnectionFactory(undefined, {
    buildFor: () =>
      ({
        async resolve() {
          // The real CLI's shape: a prefix, the REASON on the next line, then a help pointer.
          throw new Error('sf CLI error for "lab-seller": Parsing --target-org \n\tNo authorization information found for lab-seller.\nSee more help with --help');
        },
        invalidate() {},
      }) as unknown as AuthStrategy,
  });
  await assert.rejects(
    openAs(profile, ports, { requested: "seller", factory: f }),
    (e: Error) =>
      e instanceof PersonaRefusedError &&
      /sf org login web --alias lab-seller/.test(e.message) &&
      /No authorization information found for lab-seller\. If nobody/.test(e.message) &&
      !/See more help/.test(e.message),
  );
});

test("runPersona — the artifact record carries the ORG's answers, the policy's label, and who cleaned up", async () => {
  const { f } = factory();
  const got = runPersona(await openAs(profile, ports, { factory: f }), ports.personas);
  assert.deepEqual(got, {
    id: "seller",
    verified: true,
    username: "seller@example.com",
    label: "Seller",
    cleanup: { id: "admin", label: "Admin", verified: true, username: "admin@example.com" },
  });
});

test("runPersona — an unverified identity records NO username: an expectation must not read as who acted", async () => {
  const { username: _drop, ...bare } = profile;
  const { f } = factory();
  const got = runPersona(await openAs(bare as OrgProfile, undefined, { factory: f }), undefined);
  assert.deepEqual(got, { id: "default", verified: false });
});

// ══════════════════════════════════════════════════════════
// ── A persona bound to ANOTHER org's alias — right username, wrong sandbox ──
// ══════════════════════════════════════════════════════════
//
// The username check alone passes this: the user exists, the org answers its name. Only the org is wrong. With
// the config's measured Organization Id every token — the acting persona AND the cleanup one — is held to it.

const ORG_A = "00D000000000001AAA";
const ORG_B = "00D000000000002AAA";

function twoOrgFactory(orgOfToken: Record<string, string>, instanceOfAlias: Record<string, string> = {}) {
  return new ConnectionFactory(undefined, {
    build: (p) => twoOrgStrategy(p.alias, instanceOfAlias),
    buildFor: (alias) => twoOrgStrategy(alias, instanceOfAlias),
    fetchFn: (async (_url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization!.replace("Bearer ", "");
      return new Response(JSON.stringify({ preferred_username: OWNER_OF[token], organization_id: orgOfToken[token] }), { status: 200 });
    }) as unknown as typeof fetch,
  });
}
function twoOrgStrategy(alias: string, instanceOfAlias: Record<string, string>): AuthStrategy {
  return {
    async resolve() {
      return { accessToken: TOKEN_OF[alias]!, instanceUrl: instanceOfAlias[alias] ?? INSTANCE, username: undefined };
    },
    invalidate() {},
  } as unknown as AuthStrategy;
}

test("org check — a persona whose token is ANOTHER org's is refused before anything opens, cleanup persona included", async () => {
  const withOrg = { ...profile, orgId: ORG_A } as OrgProfile;
  // The admin alias (the cleanup persona) holds a token of org B: same username, wrong org.
  const f = twoOrgFactory({ "t-owner": ORG_A, "t-seller": ORG_A, "t-admin": ORG_B });
  await assert.rejects(() => openAs(withOrg, ports, { factory: f }), /persona "admin": the token belongs to Organization 00D000000000002AAA, not to this org's Organization 00D000000000001AAA/);
  // The same bindings, every token this org's: opens.
  const ok = twoOrgFactory({ "t-owner": ORG_A, "t-seller": ORG_A, "t-admin": ORG_A });
  const got = await openAs(withOrg, ports, { factory: ok });
  assert.equal(got.line, "seller · seller@example.com · verified by the org");
  // 15 and 18 character forms of one id are the same org.
  const short = twoOrgFactory({ "t-owner": ORG_A.slice(0, 15), "t-seller": ORG_A.slice(0, 15), "t-admin": ORG_A.slice(0, 15) });
  await openAs(withOrg, ports, { factory: short });
});

test("org check — with no recorded org id, a token issued for another INSTANCE is refused", async () => {
  const f = twoOrgFactory({}, { "lab-admin": "https://other-sandbox.my.salesforce.com" });
  await assert.rejects(() => openAs(profile, ports, { factory: f }), /token belongs to instance other-sandbox\.my\.salesforce\.com, not to this org's instance example\.my\.salesforce\.com/);
});

// ── Rights: a verified username says WHO, not whether that user is fit for the role ──
//
// Once each colleague binds their own users, "Seller" is a different Salesforce user per machine, and rights
// add up: a seller holding the administrator's sets runs every seller test with the administrator's rights.
// Each case below is a run that would have printed green while proving nothing about the role.

const SELLER_RIGHTS = { profile: "Seller Profile", permissionSets: ["Catalog_Viewer"], exclusive: true };
const CLEANUP_RIGHTS = { permissionSets: ["Delete_Things"] };

const rightsPorts = (over: Record<string, unknown> = {}) =>
  ({
    personas: {
      roles: [
        { id: "admin", label: "Admin" },
        { id: "seller", label: "Seller", rights: SELLER_RIGHTS },
      ],
      cleanup: "admin",
      cleanupRights: CLEANUP_RIGHTS,
      ...over,
    },
  }) as unknown as EngagementPorts;

type Held = { profile: string; sets?: string[]; groups?: string[] };
const FIT: Record<string, Held> = {
  "owner@example.com": { profile: "System Administrator", sets: ["Delete_Things"] },
  "admin@example.com": { profile: "System Administrator", sets: ["Delete_Things"] },
  "seller@example.com": { profile: "Seller Profile", sets: ["Catalog_Viewer"] },
};

/** What the platform answers to describe and UserPermissionAccess, per token — i.e. AS each user. */
type Can = { accountDelete?: boolean; modifyAll?: boolean };
const CAN_BY_TOKEN: Record<string, Can> = {};

/** A factory whose org answers userinfo, the three rights queries, describe and UserPermissionAccess; `refuse` lists tokens whose queries are denied. */
function rightsFactory(heldBy: Record<string, Held> = FIT, refuse: string[] = [], canBy: Record<string, Can> = CAN_BY_TOKEN) {
  const queried: string[] = [];
  const describedAs: string[] = [];
  const pinned = { ...profile, apiVersion: "62.0" } as OrgProfile;
  const f = new ConnectionFactory(undefined, {
    build: (p) => strategy(p.alias),
    buildFor: (alias) => strategy(alias),
    fetchFn: (async (url: string, init: { headers: Record<string, string> }) => {
      const token = init.headers.Authorization!.replace("Bearer ", "");
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (url.endsWith("/services/oauth2/userinfo")) return json({ preferred_username: OWNER_OF[token] });
      const can = canBy[token] ?? {};
      const described = /\/sobjects\/(\w+)\/describe/.exec(url)?.[1];
      if (described) {
        describedAs.push(`${described} as ${OWNER_OF[token]}`);
        return json({ queryable: true, createable: true, updateable: true, deletable: described === "Account" ? Boolean(can.accountDelete) : true, fields: [], recordTypeInfos: [] });
      }
      const q = decodeURIComponent(url.split("q=")[1] ?? "");
      if (q.includes("FROM UserPermissionAccess")) return json({ totalSize: 1, done: true, records: [{ PermissionsModifyAllData: Boolean(can.modifyAll) }] });
      queried.push(q);
      if (refuse.includes(token)) return json([{ errorCode: "INSUFFICIENT_ACCESS", message: "no View Setup" }], 403);
      const who = /Username = '([^']+)'/.exec(q)?.[1] ?? "";
      const h = heldBy[who];
      const page = (records: unknown[]) => json({ totalSize: records.length, done: true, records });
      if (q.includes("FROM User ")) return page(h ? [{ Profile: { Name: h.profile } }] : []);
      if (q.includes("FROM PermissionSetAssignment ")) {
        return page([
          ...(h?.sets ?? []).map((n) => ({ PermissionSet: { Name: n, IsOwnedByProfile: false }, PermissionSetGroup: null })),
          ...(h?.groups ?? []).map((g) => ({ PermissionSet: { Name: g, IsOwnedByProfile: false }, PermissionSetGroup: { DeveloperName: g } })),
        ]);
      }
      if (q.includes("FROM PermissionSetLicenseAssign ")) return page([]);
      return json([{ errorCode: "UNEXPECTED", message: q }], 400);
    }) as unknown as typeof fetch,
  });
  return { f, queried, pinned, describedAs };
}

test("rights — a fit seller and a fit cleanup identity: both lines SAY the rights were checked", async () => {
  const { f, pinned } = rightsFactory();
  const got = await openAs(pinned, rightsPorts(), { requested: "seller", factory: f });
  // Names only were stated, so the line says so — it never reads as "rights proven".
  assert.equal(got.line, "seller · seller@example.com · verified by the org · assignments match the role · effective rights NOT checked (no capabilities stated)");
  assert.equal(got.cleanupLine, "admin · admin@example.com · verified by the org · assignments fit cleanup · effective rights NOT checked (no capabilities stated)");
});

test("rights — a seller who ALSO holds an administrator's set is refused by name: its limits would be untestable", async () => {
  const { f, pinned } = rightsFactory({ ...FIT, "seller@example.com": { profile: "Seller Profile", sets: ["Catalog_Viewer", "Modify_All"] } });
  await assert.rejects(
    () => openAs(pinned, rightsPorts(), { requested: "seller", factory: f }),
    (e: Error) =>
      e instanceof PersonaRefusedError && /seller@example\.com is not fit for the role "seller": holds permission set beyond the role: Modify_All/.test(e.message),
  );
});

test("rights — an administrator bound as the seller is refused: wrong profile, and the extra sets named", async () => {
  const { f, pinned } = rightsFactory({ ...FIT, "seller@example.com": { profile: "System Administrator", sets: ["Catalog_Viewer", "Delete_Things"] } });
  await assert.rejects(() => openAs(pinned, rightsPorts(), { requested: "seller", factory: f }), /profile is "System Administrator", the role needs "Seller Profile"/);
});

test("rights — a cleanup identity missing the set the org's automation demands is refused BEFORE the run creates anything", async () => {
  const { f, pinned } = rightsFactory({ ...FIT, "admin@example.com": { profile: "System Administrator", sets: [] } });
  await assert.rejects(
    () => openAs(pinned, rightsPorts(), { requested: "seller", factory: f }),
    /admin@example\.com is not fit to clean up: missing permission set: Delete_Things/,
  );
});

test("rights — the org's own user as cleanup (no cleanup persona) is held to the same cleanup rights", async () => {
  const { f, pinned } = rightsFactory({ ...FIT, "owner@example.com": { profile: "System Administrator", sets: [] } });
  await assert.rejects(
    () => openAs(pinned, rightsPorts({ cleanup: undefined }), { requested: "default", factory: f }),
    /owner@example\.com is not fit to clean up: missing permission set: Delete_Things/,
  );
});

test("rights — when the org's own user may not read assignments, the persona's own connection is asked instead", async () => {
  const { f, pinned } = rightsFactory(FIT, ["t-owner"]);
  const got = await openAs(pinned, rightsPorts(), { requested: "seller", factory: f });
  assert.match(got.line, /assignments match the role/);
});

test("rights — when NO connection can read them, the run is refused: an unread answer is not a fit user", async () => {
  const { f, pinned } = rightsFactory(FIT, ["t-owner", "t-seller", "t-admin"]);
  await assert.rejects(
    () => openAs(pinned, rightsPorts(), { requested: "seller", factory: f }),
    (e: Error) => e instanceof PersonaRefusedError && /assignments could not be read/.test(e.message) && /INSUFFICIENT_ACCESS/.test(e.message),
  );
});

test("rights — an UNVERIFIED cleanup identity (no username anywhere) cannot be held to its rights, so it is refused", async () => {
  const { f, pinned } = rightsFactory();
  const { username: _u, ...noUser } = pinned as OrgProfile & { username?: string };
  await assert.rejects(
    () => openAs(noUser as OrgProfile, rightsPorts({ cleanup: undefined }), { requested: "default", factory: f }),
    /cleanup identity "default" is not verified .* its rights cannot be checked/,
  );
});

test("rights — a role that states no rights is not checked, and its line claims nothing about rights", async () => {
  const { f, pinned, queried } = rightsFactory();
  const got = await openAs(pinned, rightsPorts({ cleanupRights: undefined }), { requested: "admin", factory: f });
  assert.equal(got.line, "admin · admin@example.com · verified by the org");
  assert.deepEqual(queried, [], "no rights query was made");
});

// ── Capabilities: what the platform answers AS the user — the check names cannot stand in for ──

const SELLER_CAN = { objects: { Account: { require: ["read", "create"], forbid: ["delete"] } }, systemPermissions: { forbid: ["ModifyAllData"] } };
const capsPorts = (over: Record<string, unknown> = {}) =>
  rightsPorts({
    roles: [
      { id: "admin", label: "Admin" },
      { id: "seller", label: "Seller", rights: SELLER_RIGHTS, capabilities: SELLER_CAN },
    ],
    ...over,
  });

test("capabilities — assignments AND capabilities pass: the line names both, and the platform was asked AS the seller", async () => {
  const { f, pinned, describedAs } = rightsFactory(FIT, [], {});
  const got = await openAs(pinned, capsPorts(), { requested: "seller", factory: f });
  assert.equal(got.line, "seller · seller@example.com · verified by the org · assignments match the role · capabilities verified for the role");
  assert.deepEqual(describedAs, ["Account as seller@example.com"], "never as the org user: the point is what THIS user can do");
});

test("capabilities — SAME assignment names, but a set the seller holds gained Modify All Data: refused, by what it can do", async () => {
  const { f, pinned } = rightsFactory(FIT, [], { "t-seller": { modifyAll: true } });
  await assert.rejects(
    () => openAs(pinned, capsPorts(), { requested: "seller", factory: f }),
    (e: Error) => e instanceof PersonaRefusedError && /not fit for the role "seller": HAS system permission ModifyAllData — forbidden for the role/.test(e.message),
  );
});

test("capabilities — SAME assignment names, but the profile now lets the seller delete Accounts: refused", async () => {
  const { f, pinned } = rightsFactory(FIT, [], { "t-seller": { accountDelete: true } });
  await assert.rejects(() => openAs(pinned, capsPorts(), { requested: "seller", factory: f }), /CAN delete Account — forbidden for the role/);
});

test("capabilities — the cleanup identity must be ABLE to delete what runs create, asked as that identity", async () => {
  const { f, pinned } = rightsFactory(FIT, [], { "t-admin": { accountDelete: false } });
  await assert.rejects(
    () => openAs(pinned, capsPorts({ cleanupCapabilities: { objects: { Account: { require: ["delete"] } } } }), { requested: "seller", factory: f }),
    /admin@example\.com is not fit to clean up: cannot delete Account — the role needs it/,
  );
});
