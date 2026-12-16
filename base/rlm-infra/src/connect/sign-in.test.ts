// A sign-in writes into the CLI's alias table and token store, which every org, project and terminal on this
// machine shares. Each case is a way binding one identity could quietly break another — and the undo that
// must put back exactly what was there, and remove only what this sign-in added.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import { aliasConflict, aliasOwnersFrom, undoPlan, type CliState } from "./sign-in";

const A = { org: "org-a", alias: "org-a", personas: { admin: { alias: "org-a-admin", username: "a.admin@x.invalid" } } } as unknown as OrgProfile;
const B = { org: "org-b", alias: "org-b", personas: { seller: { alias: "org-b-seller", username: "b.seller@x.invalid" } } } as unknown as OrgProfile;
const owners = aliasOwnersFrom([A, B]);
const cli: CliState = {
  aliases: new Map([
    ["org-a", "me@x.invalid"],
    ["org-a-admin", "a.admin@x.invalid"],
    ["org-b-seller", "b.seller@x.invalid"],
    ["other-project", "me@y.invalid"],
  ]),
  usernames: new Set(["me@x.invalid", "a.admin@x.invalid", "b.seller@x.invalid", "me@y.invalid"]),
};
const ask = (alias: string, identity: string, rebind = false) => aliasConflict({ org: "org-a", identity, alias, rebind, owners, cli });

test("the org's OWN user's alias — the cleanup identity — cannot be given to a role", () => {
  assert.match(ask("org-a", "seller") ?? "", /"org-a" is org-a's own user \(default\).*choose a separate alias, e\.g\. "org-a-seller"/);
});

test("another role's alias on the same org is refused", () => {
  assert.match(ask("org-a-admin", "seller") ?? "", /"org-a-admin" is org-a's admin/);
});

test("another SANDBOX's alias is refused — binding it here would sign that sandbox's identity out from under it", () => {
  assert.match(ask("org-b-seller", "seller") ?? "", /"org-b-seller" is org-b's seller/);
});

test("an alias the CLI holds that this tool does not use (another project's) is refused, never overwritten", () => {
  assert.match(ask("other-project", "seller") ?? "", /"other-project" already holds a sign-in on this machine that this tool does not use/);
});

test("an identity's OWN alias is refused for a plain Connect and allowed only for an explicit Rebind", () => {
  assert.match(ask("org-a-admin", "admin") ?? "", /already admin's alias — use Rebind/);
  assert.equal(ask("org-a-admin", "admin", true), null);
});

test("a fresh alias is free", () => {
  assert.equal(ask("org-a-seller", "seller"), null);
});

test("the suggestion is itself free — never another identity's or a CLI alias", () => {
  const crowded: CliState = { aliases: new Map([...cli.aliases, ["org-a-seller", "someone@x.invalid"]]), usernames: cli.usernames };
  assert.match(aliasConflict({ org: "org-a", identity: "seller", alias: "org-a", rebind: false, owners, cli: crowded }) ?? "", /e\.g\. "org-a-seller-2"/);
});

// ── The undo: put back what was there; remove only what this sign-in added ──

const before: CliState = { aliases: new Map([["mine", "me@x.invalid"]]), usernames: new Set(["me@x.invalid", "admin@x.invalid"]) };

test("undo — a new alias and a new user: log that NEW user out, nothing else", () => {
  assert.deepEqual(undoPlan(before, "fresh-alias", "stranger@x.invalid"), [{ op: "logout", username: "stranger@x.invalid" }]);
});

test("undo — the browser was signed in as a user ALREADY authorized here (the main account): never log it out; only drop the new alias", () => {
  assert.deepEqual(undoPlan(before, "fresh-alias", "admin@x.invalid"), [{ op: "alias-unset", alias: "fresh-alias" }]);
});

test("undo — a Rebind of an EXISTING alias that went wrong: remove the new user, point the alias back at its previous user", () => {
  assert.deepEqual(undoPlan(before, "mine", "stranger@x.invalid"), [
    { op: "logout", username: "stranger@x.invalid" },
    { op: "alias-set", alias: "mine", username: "me@x.invalid" },
  ]);
});

test("undo — an existing alias re-pointed at another already-authorized user: point it back, log nobody out", () => {
  assert.deepEqual(undoPlan(before, "mine", "admin@x.invalid"), [{ op: "alias-set", alias: "mine", username: "me@x.invalid" }]);
});

test("undo — the same user signed in again under its own alias: nothing to undo", () => {
  assert.deepEqual(undoPlan(before, "mine", "me@x.invalid"), []);
});
