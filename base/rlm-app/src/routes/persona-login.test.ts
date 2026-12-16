import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import {
  aliasOwnersFrom,
  IdentityMismatchError,
  LOGIN_BROWSERS,
  OrgMismatchError,
  type AccessIdentity,
  type CliState,
  type LocalIdentityChange,
  type UndoStep,
} from "@rlm/infra";
import { connectIdentity, loginBrowserFromEnv, loginPersona, type ConnectIdentityDeps, type PersonaLoginDeps } from "./persona-login";

// A login is only half done when the CLI says "authorized": the other half is the org saying WHOSE
// token that is. Each case is an outcome the operator must be told about in words, not inferred.

const profile = {
  org: "lab",
  alias: "lab",
  instanceUrl: "https://example.my.salesforce.com",
  username: "owner@example.com",
  personas: { seller: { alias: "lab-seller", username: "seller@example.com" } },
} as unknown as OrgProfile;
const policy = { roles: [{ id: "seller", label: "Seller" }, { id: "reviewer", label: "Reviewer" }], default: "seller" };

/** The CLI before the sign-in: the org user and the seller signed in, under their aliases; another project's alias too. */
const CLI_BEFORE: CliState = {
  aliases: new Map([
    ["lab", "owner@example.com"],
    ["lab-seller", "seller@example.com"],
    ["other-project", "someone@elsewhere.example.org"],
  ]),
  usernames: new Set(["owner@example.com", "seller@example.com", "someone@elsewhere.example.org"]),
};

function harness(over: Partial<PersonaLoginDeps> = {}) {
  const frames: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const undone: UndoStep[][] = [];
  const deps: PersonaLoginDeps = {
    profile,
    policy,
    login: async (i) => (calls.push(`login ${i.alias} ${i.browser ?? "default"}`), "seller@example.com"),
    cliState: async () => CLI_BEFORE,
    undo: async (steps) => void undone.push([...steps]),
    invalidate: (id) => void calls.push(`invalidate ${id}`),
    verify: async (id) => ({ personaId: id, alias: "lab-seller", username: "seller@example.com", verified: true }) as AccessIdentity,
    send: (f) => void frames.push(f as Record<string, unknown>),
    ...over,
  };
  return { deps, frames, calls, undone };
}

test("login — the org confirms the expected user: done, and the NEW token is what was asked about", async () => {
  const { deps, frames, calls, undone } = harness({ browser: "chrome" });
  await loginPersona(deps, "seller");
  assert.deepEqual(calls, ["login lab-seller chrome", "invalidate seller"]);
  assert.deepEqual(undone, []);
  assert.equal(frames.at(-1)!["type"], "done");
  assert.equal(frames.at(-1)!["username"], "seller@example.com");
  assert.match(String(frames[0]!["message"]), /sign in as seller@example\.com.*sign out there first/);
});

test("login — NEGATIVE CONTROL: the browser was signed in as the MAIN account → its sign-in is NOT logged out; the alias is pointed back", async () => {
  // The defect this replaces: the undo logged out "the alias", and `sf org logout` removes the USERNAME's
  // authorization — here the person's own main account, which every run reads and cleans up through.
  const { deps, frames, undone } = harness({
    login: async () => "owner@example.com",
    verify: async () => {
      throw new IdentityMismatchError("seller", "seller@example.com", "owner@example.com");
    },
  });
  await loginPersona(deps, "seller");
  assert.deepEqual(undone, [[{ op: "alias-set", alias: "lab-seller", username: "seller@example.com" }]]);
  const last = frames.at(-1)!;
  assert.equal(last["type"], "error");
  assert.match(String(last["message"]), /signed in as owner@example\.com, not seller@example\.com.*pointed "lab-seller" back at seller@example\.com/);
});

test("login — a stranger's sign-in under the persona's alias: the stranger is removed and the alias pointed back", async () => {
  const { deps, undone } = harness({
    login: async () => "stranger@example.com",
    verify: async () => {
      throw new IdentityMismatchError("seller", "seller@example.com", "stranger@example.com");
    },
  });
  await loginPersona(deps, "seller");
  assert.deepEqual(undone, [
    [
      { op: "logout", username: "stranger@example.com" },
      { op: "alias-set", alias: "lab-seller", username: "seller@example.com" },
    ],
  ]);
});

test("login — the undo itself fails: said out loud, with what was planned and where to look", async () => {
  const { deps, frames } = harness({
    login: async () => "stranger@example.com",
    verify: async () => {
      throw new IdentityMismatchError("seller", "seller@example.com", "stranger@example.com");
    },
    undo: async () => {
      throw new Error("cli gone");
    },
  });
  await loginPersona(deps, "seller");
  assert.match(String(frames.at(-1)!["message"]), /undo failed \(cli gone\).*removed the new sign-in of stranger@example\.com.*sf alias list/);
});

test("login — the CLI's state cannot be read: nothing starts, because a wrong sign-in could not be undone safely", async () => {
  const { deps, calls, frames } = harness({
    cliState: async () => {
      throw new Error("sf not found");
    },
  });
  await loginPersona(deps, "seller");
  assert.deepEqual(calls, []);
  assert.match(String(frames.at(-1)!["message"]), /nothing was started/);
});

test("login — a declared but unbound role is refused before any browser opens", async () => {
  const { deps, frames, calls } = harness();
  await loginPersona(deps, "reviewer");
  assert.deepEqual(calls, []);
  assert.match(String(frames[0]!["message"]), /no binding/);
});

test("login — the org's own alias (no persona policy needed) logs in as itself", async () => {
  const { deps, calls } = harness({ policy: undefined as never });
  await loginPersona(deps, "default");
  assert.equal(calls[0], "login lab default");
});

test("RLM_LOGIN_BROWSER — unset is the system default; a value the CLI rejects is refused by name", () => {
  assert.deepEqual(loginBrowserFromEnv(undefined, LOGIN_BROWSERS), {});
  assert.deepEqual(loginBrowserFromEnv("chrome", LOGIN_BROWSERS), { browser: "chrome" });
  assert.match(String((loginBrowserFromEnv("safari", LOGIN_BROWSERS) as { refused: string }).refused), /safari.*chrome, edge, firefox/);
});

// ── Connect — a person binds THEIR OWN user to a role, on THIS machine ──
//
// Nothing is typed but the alias: the username is the one the CLI stored and the ORG confirmed, the org is
// proven before anything is written, and the binding lands in the person's local file only. Each case is a
// way a colleague could end up running as somebody else, or as the wrong org, without being told.

/** Another sandbox, whose own user and persona hold aliases of their own. */
const OTHER_SANDBOX = { org: "lab2", alias: "lab2", personas: { seller: { alias: "lab2-seller", username: "seller2@example.com" } } } as unknown as OrgProfile;

function connectHarness(over: Partial<ConnectIdentityDeps> = {}) {
  const frames: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const saved: LocalIdentityChange[] = [];
  const undone: UndoStep[][] = [];
  const deps: ConnectIdentityDeps = {
    profile,
    policy,
    aliasOwners: () => aliasOwnersFrom([profile, OTHER_SANDBOX]),
    cliState: async () => CLI_BEFORE,
    undo: async (steps) => void undone.push([...steps]),
    login: async (i) => (calls.push(`login ${i.alias}`), "colleague.reviewer@example.com"),
    prove: async (candidate, id) => {
      calls.push(`prove ${id} as ${id === "default" ? candidate.username : candidate.personas?.[id]?.username}`);
      return { personaId: id, alias: "x", username: "colleague.reviewer@example.com", verified: true };
    },
    save: (change) => (saved.push(change), "/eng/local/identity/lab.json"),
    reload: () => (calls.push("reload"), profile),
    fitness: async () => ({ ready: true, checks: "assignments match the role · capabilities verified for the role" }),
    send: (f) => void frames.push(f as Record<string, unknown>),
    ...over,
  };
  return { deps, frames, calls, saved, undone };
}

test("connect — signs in, proves the org with the user the CLI stored, saves to the LOCAL file, reloads, says what was checked", async () => {
  const { deps, frames, calls, saved } = connectHarness();
  await connectIdentity(deps, "reviewer", "lab-reviewer");
  assert.deepEqual(calls, ["login lab-reviewer", "prove reviewer as colleague.reviewer@example.com", "reload"]);
  assert.deepEqual(saved, [{ persona: { id: "reviewer", binding: { alias: "lab-reviewer", username: "colleague.reviewer@example.com" } } }]);
  const done = frames.at(-1)!;
  assert.equal(done["type"], "done");
  assert.equal(done["ready"], true);
  assert.match(String(done["message"]), /colleague\.reviewer@example\.com.*Reviewer.*\/eng\/local\/identity\/lab\.json · assignments match the role · capabilities verified/);
});

test("connect — the org's own user: alias and username go to the local file, no persona binding", async () => {
  const { deps, saved } = connectHarness();
  await connectIdentity(deps, "default", "my-lab");
  assert.deepEqual(saved, [{ alias: "my-lab", username: "colleague.reviewer@example.com" }]);
});

// ── The alias, checked BEFORE any browser opens: a refusal there changes nothing at all ──

for (const [what, alias, why] of [
  ["the org's own user's alias — the CLEANUP identity", "lab", /alias "lab" is lab's own user \(default\)/],
  ["another persona's alias on this org", "lab-seller", /alias "lab-seller" is lab's seller/],
  ["another SANDBOX's alias", "lab2-seller", /alias "lab2-seller" is lab2's seller/],
  ["another project's CLI alias", "other-project", /"other-project" already holds a sign-in on this machine that this tool does not use/],
] as const) {
  test(`connect — ${what} is refused: no sign-in, no logout, no file`, async () => {
    const { deps, frames, calls, saved, undone } = connectHarness();
    await connectIdentity(deps, "reviewer", alias);
    assert.deepEqual(calls, [], "no browser opened");
    assert.deepEqual(undone, [], "nothing logged out or re-pointed");
    assert.deepEqual(saved, [], "no file changed");
    const last = frames.at(-1)!;
    assert.equal(last["type"], "error");
    assert.equal(last["aliasTaken"], true);
    assert.match(String(last["message"]), why);
    assert.match(String(last["message"]), /choose a separate alias, e\.g\. "lab-reviewer"/);
  });
}

test("connect — an identity's OWN alias needs an explicit Rebind; with it, the sign-in goes ahead", async () => {
  const plain = connectHarness();
  await connectIdentity(plain.deps, "seller", "lab-seller");
  assert.deepEqual(plain.calls, []);
  assert.match(String(plain.frames.at(-1)!["message"]), /already seller's alias — use Rebind/);

  const calls: string[] = [];
  const rebind = connectHarness({ login: async (i) => (calls.push(`login ${i.alias}`), "seller@example.com") });
  await connectIdentity(rebind.deps, "seller", "lab-seller", true);
  assert.equal(calls[0], "login lab-seller");
  assert.equal(rebind.saved.length, 1);
});

test("connect — a Rebind that turns out to be another org's token: the alias is pointed back at the PREVIOUS user", async () => {
  const { deps, saved, undone, frames } = connectHarness({
    login: async () => "seller@other-org.example.org",
    prove: async () => {
      throw new OrgMismatchError("seller", "Organization 00D000000000001AAA", "Organization 00D000000000002AAA");
    },
  });
  await connectIdentity(deps, "seller", "lab-seller", true);
  assert.deepEqual(saved, []);
  assert.deepEqual(undone, [
    [
      { op: "logout", username: "seller@other-org.example.org" },
      { op: "alias-set", alias: "lab-seller", username: "seller@example.com" },
    ],
  ]);
  assert.match(String(frames.at(-1)!["message"]), /00D000000000002AAA.*pointed "lab-seller" back at seller@example\.com.*nothing was saved/);
});

test("connect — a fresh alias, but the browser was the person's MAIN account (already signed in here): only the new alias goes", async () => {
  const { deps, undone, saved } = connectHarness({
    login: async () => "owner@example.com",
    prove: async () => {
      throw new OrgMismatchError("reviewer", "Organization 00D000000000001AAA", "Organization 00D000000000002AAA");
    },
  });
  await connectIdentity(deps, "reviewer", "lab-reviewer");
  assert.deepEqual(saved, []);
  assert.deepEqual(undone, [[{ op: "alias-unset", alias: "lab-reviewer" }]], "the main account's sign-in is never logged out");
});

test("connect — the same user as another role is refused and undone; nothing is saved", async () => {
  const { deps, frames, saved, undone } = connectHarness({ login: async () => "seller@example.com" });
  await connectIdentity(deps, "reviewer", "lab-reviewer");
  assert.deepEqual(saved, []);
  assert.deepEqual(undone, [[{ op: "alias-unset", alias: "lab-reviewer" }]]);
  assert.match(String(frames.at(-1)!["message"]), /"seller@example.com" is bound to both "seller" and "reviewer"/);
});

test("connect — an undeclared role and a malformed alias are refused before any browser opens", async () => {
  for (const [id, alias, why] of [
    ["nobody", "lab-nobody", /not declared/],
    ["reviewer", "lab reviewer; rm", /alias/],
    ["reviewer", "", /alias/],
  ] as const) {
    const { deps, frames, calls } = connectHarness();
    await connectIdentity(deps, id, alias);
    assert.deepEqual(calls, [], `${id}/${alias}: nothing may start`);
    assert.match(String(frames.at(-1)!["message"]), why);
  }
});

test("connect — an UNFIT user is saved (it IS who the person signed in as) but reported NOT ready, with the reasons", async () => {
  const { deps, frames, saved } = connectHarness({
    fitness: async () => ({ ready: false, notReady: 'x is not fit for the role "reviewer": HAS system permission ModifyAllData — forbidden for the role' }),
  });
  await connectIdentity(deps, "reviewer", "lab-reviewer");
  assert.equal(saved.length, 1);
  const done = frames.at(-1)!;
  assert.equal(done["ready"], false);
  assert.match(String(done["message"]), /NOT ready: .*ModifyAllData/);
});

// ── A Login-As org: its roles are the team's shared QA users, reached through the person's own sign-in ──

const loginAsProfile = {
  ...profile,
  personaAccess: { via: "login-as", personas: { seller: "seller@example.com" } },
  personas: { seller: { alias: "login-as:lab", username: "seller@example.com" } },
} as unknown as OrgProfile;

test("login-as org — Log in for a role is refused by name before the CLI is touched", async () => {
  const { deps, frames, calls } = harness({ profile: loginAsProfile, cliState: async () => assert.fail("the CLI must not be read") });
  await loginPersona(deps, "seller");
  assert.deepEqual(calls, []);
  assert.equal(frames.length, 1);
  assert.match(String(frames[0]?.["message"]), /Login As from YOUR own sign-in — there is nothing to sign in/);
});

test("login-as org — Connect for a role is refused; the person's own user still connects", async () => {
  const refused = connectHarness({ profile: loginAsProfile, cliState: async () => assert.fail("the CLI must not be read") });
  await connectIdentity(refused.deps, "seller", "lab-seller");
  assert.deepEqual(refused.calls, []);
  assert.deepEqual(refused.saved, []);
  assert.match(String(refused.frames[0]?.["message"]), /nothing to sign in or connect/);
  const own = connectHarness({ profile: loginAsProfile });
  await connectIdentity(own.deps, "default", "my-lab");
  assert.ok(own.calls.some((c) => c.startsWith("login my-lab")), "the Org user row is still the person's to connect");
});
