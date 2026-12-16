// The names client:new accepts are names the engine accepts later: the same samples through both.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isValidOrgId } from "../../base/rlm-infra/src/org-config/index.ts";
import { assertSafeAlias } from "../../base/rlm-infra/src/connect/sf-cli.ts";
import { clientNameRefusal, orgAliasRefusal, prefixRefusal } from "./names.mjs";

const engineTakesAlias = (a) => {
  try {
    assertSafeAlias(a);
    return true;
  } catch {
    return false;
  }
};

test("an alias accepted for the first org is accepted by the CLI guard AND as an org config's name", () => {
  const samples = ["client-qa", "a", "A1.b_c-d", "x".repeat(64), "x".repeat(65), "x".repeat(80), "x".repeat(81), "a..b", "qa.user@example.invalid", "a+b", "a b", "a;b", "-a", "", "..", "a/b"];
  for (const s of samples) {
    const accepted = orgAliasRefusal(s) === null;
    if (accepted) assert.ok(engineTakesAlias(s) && isValidOrgId(s), `${JSON.stringify(s)} is accepted here and refused later`);
  }
  // The cases the two engine rules disagree on are refused here, with the reason.
  for (const s of ["x".repeat(65), "a..b", "qa.user@example.invalid", "a+b"]) {
    assert.equal(engineTakesAlias(s), true, s);
    assert.equal(isValidOrgId(s), false, s);
    assert.match(orgAliasRefusal(s), /not a valid name of an org config/, s);
  }
  assert.equal(orgAliasRefusal("client-qa"), null);
});

test("shipped names and Windows device names are refused as a client and as an alias", () => {
  for (const n of ["template-client", "example", "example-sandbox", "con", "nul", "com1", "lpt9", "aux", "prn"]) assert.ok(clientNameRefusal(n), n);
  for (const a of ["example", "Example-Sandbox", "CON", "nul", "Com1", "con.qa", "nul.test", "com1.dev"]) assert.ok(orgAliasRefusal(a), a);
  for (const n of ["zzco", "zz-co-2", "console", "com10"]) assert.equal(clientNameRefusal(n), null, n);
  for (const n of ["", "A", "Zzco", "../x", "a/b", "a b", "-zz", "zz!", "x".repeat(60)]) assert.match(clientNameRefusal(n), /not a usable client name/, n);
});

test("a prefix is one to five letters or digits", () => {
  for (const p of ["T", "TQA", "TZZ12"]) assert.equal(prefixRefusal(p), null, p);
  for (const p of ["", "1T", "TOOLONG", 'T");x', "T_Q"]) assert.ok(prefixRefusal(p), p);
});
