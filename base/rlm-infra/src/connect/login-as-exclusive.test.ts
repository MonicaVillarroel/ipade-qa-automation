import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DEFAULT_CAPS, OperationLocks } from "../lock";
import { exclusiveMinter, LOGIN_AS_EXCLUSIVE, reachesWithLoginAs, type LoginAsMinter } from "./login-as";

// Every Login-As switch is made under an exclusive hold on the org's ui plane. The reviewer's demand, as a test:
// while that plane is held, the minter is called ZERO times — and inside a context that already holds it, a
// switch (a re-mint) goes ahead instead of waiting for its own holder.

const input = {
  operator: { accessToken: "op", instanceUrl: "https://inst.example.com" },
  target: { instanceUrl: "https://inst.example.com", orgId: "00D000000000001", userId: "005000000000001", username: "qa@example.com" },
};

function counting(): { minter: LoginAsMinter; calls: () => number } {
  let n = 0;
  return { minter: async () => (n++, "sid"), calls: () => n };
}

test("exclusiveMinter — while another run holds the org's ui plane, the minter is called ZERO times", async () => {
  const locks = new OperationLocks(DEFAULT_CAPS, { capOf: () => 3 });
  const held = locks.acquire({ org: "org-a", plane: "ui", type: "a persona run", exclusive: LOGIN_AS_EXCLUSIVE });
  const { minter, calls } = counting();
  const guarded = exclusiveMinter(minter, locks, () => "org-a");
  const pending = guarded(input);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls(), 0, "no switch while the plane is held");
  held.release();
  assert.equal(await pending, "sid");
  assert.equal(calls(), 1);
  assert.deepEqual(locks.status(), [], "the switch's own hold is released");
});

test("exclusiveMinter — an own-user browser run on the org also holds the switch back (it needs the plane alone)", async () => {
  const locks = new OperationLocks(DEFAULT_CAPS, { capOf: () => 3 });
  const ownUser = locks.acquire({ org: "org-a", plane: "ui", type: "own-user run" });
  const { minter, calls } = counting();
  const pending = exclusiveMinter(minter, locks, () => "org-a")(input);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls(), 0);
  ownUser.release();
  await pending;
  assert.equal(calls(), 1);
});

test("exclusiveMinter — inside a run that holds the plane exclusively, a switch goes ahead (no self-deadlock)", async () => {
  const locks = new OperationLocks(DEFAULT_CAPS, { capOf: () => 3 });
  const { minter, calls } = counting();
  const guarded = exclusiveMinter(minter, locks, () => "org-a");
  await locks.withExclusive({ org: "org-a", plane: "ui", type: "persona run", exclusive: LOGIN_AS_EXCLUSIVE }, async () => {
    await guarded(input);
    await guarded(input); // a re-mint after a refused token, inside the same run
  });
  assert.equal(calls(), 2);
});

test("reachesWithLoginAs — answered from the profile before anything opens: only a Login-As binding is one", () => {
  const profile = {
    org: "org-a",
    alias: "op",
    instanceUrl: "https://inst.example.com",
    authMethod: "sf-cli",
    personas: { salesRep: { alias: "login-as:op", username: "qa@example.com" }, bound: { alias: "own-cli-alias", username: "x@example.com" } },
  } as const;
  assert.equal(reachesWithLoginAs(profile as never, "salesRep"), true);
  assert.equal(reachesWithLoginAs(profile as never, "bound"), false, "a persona bound to its own CLI sign-in");
  assert.equal(reachesWithLoginAs(profile as never, undefined), false, "the operator");
  assert.equal(reachesWithLoginAs(profile as never, "nobody"), false);
});
