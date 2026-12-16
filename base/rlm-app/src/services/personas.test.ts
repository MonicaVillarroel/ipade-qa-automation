import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile, PersonaPolicy } from "@rlm/contracts";
import { type AccessIdentity, type ConnectionFactory, DEFAULT_PERSONA_ID } from "@rlm/infra";
import { describePersonas, fitnessOf, type FitJudge, personaOptions, verifyPersonas } from "./personas";

const policy = {
  roles: [
    { id: "seller", label: "Seller" },
    { id: "deal-desk", label: "Deal desk" },
  ],
  default: "seller",
  cleanup: DEFAULT_PERSONA_ID,
} as unknown as PersonaPolicy;

const profile = {
  org: "dev",
  alias: "dev",
  instanceUrl: "https://example.my.salesforce.com",
  username: "admin@example.test",
  personas: { seller: { alias: "dev-seller", username: "seller@example.test" } },
} as unknown as OrgProfile;

/** A factory whose `open` answers per persona — verified, inert, or a thrown CLI error. */
function fakeFactory(answers: Record<string, AccessIdentity | Error>) {
  return {
    open: (_p: OrgProfile, o: { personaId: string }) => {
      const a = answers[o.personaId];
      return a instanceof Error ? Promise.reject(a) : Promise.resolve({ identity: a });
    },
  } as unknown as ConnectionFactory;
}

test("personaOptions — the org user first and always bound; a declared role is bound only when the org names it", () => {
  assert.deepEqual(personaOptions(profile, policy), [
    { id: DEFAULT_PERSONA_ID, label: "Org user", bound: true, username: "admin@example.test" },
    { id: "seller", label: "Seller", bound: true, username: "seller@example.test", alias: "dev-seller" },
    { id: "deal-desk", label: "Deal desk", bound: false, connectAlias: "dev-deal-desk" },
  ]);
  assert.deepEqual(personaOptions({ org: "x", alias: "x" } as unknown as OrgProfile), [{ id: DEFAULT_PERSONA_ID, label: "Org user", bound: true }]);
});

test("verifyPersonas — only BOUND options are asked; verified, inert and logged-out each answer in their own shape", async () => {
  const factory = fakeFactory({
    [DEFAULT_PERSONA_ID]: { personaId: DEFAULT_PERSONA_ID, alias: "dev", username: "admin@example.test", verified: true },
    seller: new Error("No authorization information found for dev-seller"),
  });
  const status = await verifyPersonas(factory, profile, policy, personaOptions(profile, policy));
  assert.deepEqual(status, [
    { id: DEFAULT_PERSONA_ID, ok: true, ready: true, username: "admin@example.test" },
    {
      id: "seller",
      ok: false,
      ready: false,
      reason: "No authorization information found for dev-seller",
      login: "sf org login web --alias dev-seller --instance-url https://example.my.salesforce.com",
    },
  ]);

  const inert = await verifyPersonas(
    fakeFactory({ [DEFAULT_PERSONA_ID]: { personaId: DEFAULT_PERSONA_ID, alias: "dev", verified: false, inert: "userinfo not reachable" } }),
    profile,
    undefined,
    personaOptions(profile),
  );
  assert.deepEqual(inert, [{ id: DEFAULT_PERSONA_ID, ok: true, ready: true, unverified: "userinfo not reachable" }]);

  const other = await verifyPersonas(fakeFactory({ [DEFAULT_PERSONA_ID]: new Error("ECONNREFUSED") }), profile, undefined, personaOptions(profile));
  assert.equal(other[0]!["ok"], false);
  assert.equal("login" in other[0]!, false, "only a missing login gets the login hint");
});

test("describePersonas — declared, default and cleanup from the policy; status only when verify is asked", async () => {
  const quiet = await describePersonas(fakeFactory({}), profile, policy, false);
  assert.equal(quiet["declared"], true);
  assert.equal(quiet["default"], "seller");
  assert.equal(quiet["cleanup"], DEFAULT_PERSONA_ID);
  assert.equal("status" in quiet, false);
  const none = await describePersonas(fakeFactory({}), profile, undefined, false);
  assert.equal(none["declared"], false);
  assert.equal(none["default"], DEFAULT_PERSONA_ID);
  assert.equal((none["options"] as unknown[]).length, 1);
});

// ── Rights in the list: an unfit binding reads as such BEFORE anyone presses Run ──

const rightsPolicy = {
  roles: [
    { id: "seller", label: "Seller", rights: { profile: "Seller Profile", exclusive: true }, capabilities: { systemPermissions: { forbid: ["ModifyAllData"] } } },
    { id: "deal-desk", label: "Deal desk" },
  ],
  cleanupRights: { permissionSets: ["Delete_Things"] },
} as unknown as PersonaPolicy;

const verified = (id: string, username: string) => ({ personaId: id, alias: id, username, verified: true }) as AccessIdentity;
const ok = { checked: true as const, problems: [] as string[] };

test("verifyPersonas — the role's and cleanup's specs are judged per identity; `checks` says exactly what was established", async () => {
  const factory = fakeFactory({ [DEFAULT_PERSONA_ID]: verified(DEFAULT_PERSONA_ID, "admin@example.test"), seller: verified("seller", "seller@example.test") });
  const judged: string[] = [];
  const status = await verifyPersonas(factory, profile, rightsPolicy, personaOptions(profile, rightsPolicy), async (_f, _p, access, spec, job) => {
    if (!spec.rights && !spec.capabilities) return undefined;
    judged.push(`${access.identity.personaId}:${job}`);
    return access.identity.personaId === "seller"
      ? { assignments: { checked: true, problems: ["holds permission set beyond the role: Modify_All"] }, capabilities: ok }
      : { assignments: ok };
  });
  assert.deepEqual(judged.sort(), ["default:cleanup", "seller:role"], "the org user is the cleanup identity here; the seller is a role with a spec");
  const byId = Object.fromEntries(status.map((s) => [s["id"], s]));
  assert.equal(byId[DEFAULT_PERSONA_ID]!["ready"], true);
  assert.equal(byId[DEFAULT_PERSONA_ID]!["checks"], "assignments fit cleanup · effective rights NOT checked (no capabilities stated)");
  assert.equal(byId["seller"]!["ready"], false);
  assert.match(String(byId["seller"]!["notReady"]), /seller@example\.test is not fit for the role "seller": holds permission set beyond the role: Modify_All/);
});

test("verifyPersonas — assignment NAMES match, but the platform says the seller HAS a forbidden right: not ready, never 'fully ready'", async () => {
  const factory = fakeFactory({ [DEFAULT_PERSONA_ID]: verified(DEFAULT_PERSONA_ID, "admin@example.test"), seller: verified("seller", "seller@example.test") });
  const status = await verifyPersonas(factory, profile, rightsPolicy, personaOptions(profile, rightsPolicy), async (_f, _p, access, spec) =>
    !spec.rights && !spec.capabilities
      ? undefined
      : access.identity.personaId === "seller"
        ? { assignments: ok, capabilities: { checked: true, problems: ["HAS system permission ModifyAllData — forbidden for the role"] } }
        : { assignments: ok },
  );
  const seller = status.find((s) => s["id"] === "seller")!;
  assert.equal(seller["ready"], false);
  assert.equal("checks" in seller, false, "nothing is claimed for an identity that is not ready");
  assert.match(String(seller["notReady"]), /HAS system permission ModifyAllData — forbidden for the role/);
});

test("verifyPersonas — rights nobody could read leave the identity NOT ready, with the reason", async () => {
  const factory = fakeFactory({ [DEFAULT_PERSONA_ID]: verified(DEFAULT_PERSONA_ID, "admin@example.test"), seller: verified("seller", "seller@example.test") });
  const status = await verifyPersonas(factory, profile, rightsPolicy, personaOptions(profile, rightsPolicy), async (_f, _p, _a, spec) =>
    spec.rights ? { assignments: { checked: false, reason: "assignments could not be read — INSUFFICIENT_ACCESS" } } : undefined,
  );
  for (const s of status) {
    assert.equal(s["ready"], false);
    assert.match(String(s["notReady"]), /INSUFFICIENT_ACCESS/);
  }
});

test("describePersonas — says whose identity this is: the person's local file, or the shared config", async () => {
  const shared = await describePersonas(fakeFactory({}), profile, policy, false);
  assert.deepEqual(shared["identity"], { source: "shared" });
  const local = await describePersonas(fakeFactory({}), { ...profile, identityFile: "/x/custom/e/local/identity/dev.json" } as OrgProfile, policy, false);
  assert.deepEqual(local["identity"], { source: "local", file: "/x/custom/e/local/identity/dev.json" });
});

test("fitnessOf — one verdict for one identity: its role's spec and, when it cleans up, cleanup's — worded by job", async () => {
  const factory = fakeFactory({ [DEFAULT_PERSONA_ID]: verified(DEFAULT_PERSONA_ID, "admin@example.test"), seller: verified("seller", "seller@example.test") });
  const judge: FitJudge = async (_f, _p, _a, spec, job) =>
    !spec.rights && !spec.capabilities ? undefined : job === "cleanup" ? { assignments: { checked: true, problems: ["missing permission set: Delete_Things"] } } : { assignments: ok, capabilities: ok };
  const seller = await fitnessOf(factory, profile, rightsPolicy, "seller", judge);
  assert.equal(seller?.ready, true);
  assert.equal(seller?.checks, "assignments match the role · capabilities verified for the role");
  const own = await fitnessOf(factory, profile, rightsPolicy, DEFAULT_PERSONA_ID, judge);
  assert.equal(own?.ready, false);
  assert.match(String(own?.notReady), /admin@example\.test is not fit to clean up: missing permission set: Delete_Things/);
  assert.equal(await fitnessOf(factory, profile, policy, "seller", judge), undefined, "nothing stated → nothing claimed");
});

test("a Login-As role is listed as bound, via login-as, with NO alias — nothing offers to sign it in", () => {
  const p = {
    ...profile,
    personaAccess: { via: "login-as", personas: { seller: "seller@example.test", "deal-desk": "desk@example.test" } },
    personas: {
      seller: { alias: "login-as:dev", username: "seller@example.test" },
      "deal-desk": { alias: "login-as:dev", username: "desk@example.test" },
    },
  } as unknown as OrgProfile;
  const opts = personaOptions(p, policy);
  for (const id of ["seller", "deal-desk"]) {
    const o = opts.find((x) => x.id === id);
    assert.equal(o?.bound, true);
    assert.equal(o?.via, "login-as");
    assert.equal(o?.alias, undefined, "the marker alias is internal and never shown");
    assert.equal(o?.connectAlias, undefined);
  }
  assert.equal(opts.find((x) => x.id === DEFAULT_PERSONA_ID)?.via, undefined, "the person's own user is not Login-As");
});
