import { strict as assert } from "node:assert";
import { test } from "node:test";
import { orgNameRefusal } from "./org-add-check";

test("org:add — a name the loader would refuse is refused before anything is asked or written", () => {
  for (const ok of ["client-qa", "client.qa_2", "A1", "x".repeat(64)]) assert.equal(orgNameRefusal(ok), null, ok);
  // An sf alias may be 80 characters and may hold "..", "@" and "+": an org config's name may not.
  for (const bad of ["x".repeat(65), "a..b", "qa.user@example.invalid", "a+b", "a/b", "..", "", "-a"]) assert.match(orgNameRefusal(bad) ?? "", /cannot name an org config/, bad);
  for (const device of ["con", "NUL", "com1", "con.qa", "nul.test", "COM1.dev", "lpt9.x.y"]) assert.match(orgNameRefusal(device) ?? "", /device name on Windows/, device);
  for (const fine of ["console", "com10", "null-qa", "aux-sandbox"]) assert.equal(orgNameRefusal(fine), null, fine);
  for (const taken of ["example", "example-sandbox", "Example"]) assert.match(orgNameRefusal(taken) ?? "", /already has in org\//, taken);
});
