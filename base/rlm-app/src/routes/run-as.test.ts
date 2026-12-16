import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IdentityMismatchError, PersonaRefusedError } from "@rlm/infra";
import { CleanupOrgMismatchError } from "@rlm/runtime";
import { runErrorMessage } from "./run-as";

// Every WHO failure is raised before the flow starts, so each must read as a refusal — a message that
// reads like a failed run sends the operator to the recovery ledger for records that were never made.

test("runErrorMessage — each WHO failure says nothing was created", () => {
  for (const e of [
    new PersonaRefusedError("seller", "persona \"seller\" has no binding"),
    new IdentityMismatchError("seller", "seller@example.com", "admin@example.com"),
    new CleanupOrgMismatchError("00D1", "00D2"),
  ]) {
    assert.match(runErrorMessage(e), /^refused — nothing was created\. /);
  }
});

test("runErrorMessage — any other error is passed through as itself (positive control)", () => {
  assert.equal(runErrorMessage(new Error("the org answered 500")), "the org answered 500");
});
