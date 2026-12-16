// What a role's user must hold, and how the tool tells a fit user from one that would make the role's tests
// prove nothing. Generic names only: the shape is the base's, the names are an engagement's.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { PersonaRights } from "@rlm/contracts";
import { assessRights, judgeRights, readHeldRights, type HeldRights } from "./rights";

const SELLER: PersonaRights = {
  profile: "Seller Profile",
  permissionSets: ["Catalog_Viewer", "Address_Access"],
  permissionSetLicenses: ["Catalog_Viewer_Psl"],
  exclusive: true,
};

const held = (over: Partial<HeldRights> = {}): HeldRights => ({
  username: "seller@example.invalid",
  profile: "Seller Profile",
  permissionSets: ["Catalog_Viewer", "Address_Access"],
  permissionSetGroups: [],
  permissionSetLicenses: ["Catalog_Viewer_Psl"],
  groupStatus: {},
  ...over,
});

test("judgeRights — a user holding exactly the role's rights is fit", () => {
  assert.deepEqual(judgeRights(SELLER, held()), []);
});

test("judgeRights — a wrong profile is named with both sides", () => {
  assert.deepEqual(judgeRights(SELLER, held({ profile: "System Administrator" })), [
    'profile is "System Administrator", the role needs "Seller Profile"',
  ]);
});

test("judgeRights — each missing grant is named, by kind", () => {
  const got = judgeRights(
    { ...SELLER, permissionSetGroups: ["Pricing_Group"] },
    held({ permissionSets: ["Catalog_Viewer"], permissionSetLicenses: [] }),
  );
  assert.deepEqual(got, [
    "missing permission set: Address_Access",
    "missing permission set group: Pricing_Group",
    "missing permission set license: Catalog_Viewer_Psl",
  ]);
});

test("judgeRights — an EXCLUSIVE role refuses anything beyond its lists: rights add up, so extras make its limits untestable", () => {
  const got = judgeRights(SELLER, held({ permissionSets: ["Catalog_Viewer", "Address_Access", "Delete_Everything"], permissionSetGroups: ["Admin_Group"] }));
  assert.deepEqual(got, [
    "holds permission set beyond the role: Delete_Everything",
    "holds permission set group beyond the role: Admin_Group",
  ]);
});

test("judgeRights — a role that is NOT exclusive is checked for its minimum only", () => {
  const admin: PersonaRights = { profile: "System Administrator", permissionSetGroups: ["Pricing_Group"] };
  assert.deepEqual(judgeRights(admin, held({ profile: "System Administrator", permissionSetGroups: ["Pricing_Group", "Other_Group"], permissionSets: ["Anything"] })), []);
});

test("judgeRights — extra LICENSES are not extra rights: a license enables a set, it grants nothing alone", () => {
  assert.deepEqual(judgeRights(SELLER, held({ permissionSetLicenses: ["Catalog_Viewer_Psl", "Another_Psl"] })), []);
});

test("judgeRights — names compare case-insensitively, as the platform's API names do", () => {
  assert.deepEqual(judgeRights(SELLER, held({ profile: "seller profile", permissionSets: ["catalog_viewer", "ADDRESS_ACCESS"] })), []);
});

/** A reader answering the three rights queries for one user, recording what it was asked. */
function reader(
  rows: { profile?: string | null; sets?: Array<{ name: string; ownedByProfile?: boolean; group?: string; status?: string }>; psls?: string[] },
  fail?: Error,
) {
  const asked: string[] = [];
  return {
    asked,
    async query<T>(soql: string): Promise<{ records: T[]; totalSize: number; truncated: boolean }> {
      asked.push(soql);
      if (fail) throw fail;
      const out = (records: unknown[]) => ({ records: records as T[], totalSize: records.length, truncated: false });
      if (/FROM User /.test(soql)) return out(rows.profile === undefined ? [] : [{ Profile: rows.profile === null ? null : { Name: rows.profile } }]);
      if (/FROM PermissionSetAssignment /.test(soql)) {
        return out(
          (rows.sets ?? []).map((s) => ({
            PermissionSet: { Name: s.group ?? s.name, IsOwnedByProfile: Boolean(s.ownedByProfile) },
            PermissionSetGroup: s.group ? { DeveloperName: s.group, Status: s.status ?? "Updated" } : null,
          })),
        );
      }
      if (/FROM PermissionSetLicenseAssign /.test(soql)) return out((rows.psls ?? []).map((d) => ({ PermissionSetLicense: { DeveloperName: d } })));
      throw new Error(`unexpected query: ${soql}`);
    },
  };
}

test("readHeldRights — the profile's own set is not a permission set; a group's row counts as a group, never as a set", async () => {
  const r = reader({
    profile: "Seller Profile",
    sets: [{ name: "X00e000000000001", ownedByProfile: true }, { name: "Catalog_Viewer" }, { name: "Pricing_Group", group: "Pricing_Group" }],
    psls: ["Catalog_Viewer_Psl"],
  });
  assert.deepEqual(await readHeldRights(r, "seller@example.invalid"), {
    username: "seller@example.invalid",
    profile: "Seller Profile",
    permissionSets: ["Catalog_Viewer"],
    permissionSetGroups: ["Pricing_Group"],
    permissionSetLicenses: ["Catalog_Viewer_Psl"],
    groupStatus: { Pricing_Group: "Updated" },
  });
});

test("a group still recalculating makes the user NOT fit yet — its effective rights are not final, whatever its name", async () => {
  const r = reader({ profile: "Seller Profile", sets: [{ name: "Pricing_Group", group: "Pricing_Group", status: "Outdated" }] });
  const got = await readHeldRights(r, "s@example.invalid");
  assert.deepEqual(judgeRights({ permissionSetGroups: ["Pricing_Group"] }, got), [
    "permission set group Pricing_Group is not recalculated (Status Outdated) — its effective rights are not final",
  ]);
});

test("readHeldRights — the username is escaped into the query, never pasted raw", async () => {
  const r = reader({ profile: "P" });
  await readHeldRights(r, "o'brien@example.invalid");
  assert.equal(r.asked.length, 3, "profile, assignments, licenses — one query each");
  assert.ok(r.asked.every((q) => q.includes("o\\'brien@example.invalid")));
});

test("readHeldRights — a user the reader cannot see is an error, never an empty set of rights", async () => {
  await assert.rejects(() => readHeldRights(reader({}), "ghost@example.invalid"), /ghost@example\.invalid is not visible/);
});

test("assessRights — the first reader that can answer decides; one that cannot is passed over with its reason kept", async () => {
  const blind = reader({}, new Error("INSUFFICIENT_ACCESS: no View Setup"));
  const able = reader({ profile: "Seller Profile", sets: [{ name: "Catalog_Viewer" }, { name: "Address_Access" }], psls: ["Catalog_Viewer_Psl"] });
  const got = await assessRights([blind, able], "seller@example.invalid", SELLER);
  assert.deepEqual(got, { checked: true, problems: [] });
});

test("assessRights — when no reader can answer, the result is NOT checked, with every reason — never a pass", async () => {
  const got = await assessRights([reader({}, new Error("INSUFFICIENT_ACCESS: a")), reader({}, new Error("INSUFFICIENT_ACCESS: b"))], "s@example.invalid", SELLER);
  assert.equal(got.checked, false);
  assert.match((got as { reason: string }).reason, /INSUFFICIENT_ACCESS: a.*INSUFFICIENT_ACCESS: b/);
});
