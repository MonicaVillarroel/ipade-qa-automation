// The gate asked of a live connection never repeats what the org, the driver or the CLI said when the question
// failed: such text can hold a credential. It says one of the fixed sentences (failures.mjs), and nothing else.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import type { OrgConnection } from "../connect";
import { FAILURES, UNSAID, failureOf, failureSentence } from "./failures.mjs";
import { OrgUseRefusedError, assertOrgUsable } from "./index";

export const NASTY = [
  "Authorization: Bearer 00Dxx0000001gPL!AQEAQSECRETSECRETSECRET.tokenvalue",
  '  "accessToken": "00Dxx0000001gPL!AQEAQANOTHERSECRET",',
  "https://x.my.salesforce.com/secur/frontdoor.jsp?sid=00Dxx0000001gPL%21AQEAQURLENCODEDSECRET",
].join("\n");
export const SECRETS = [/AQEAQ/, /Bearer/, /accessToken/, /sid=/, /frontdoor/];

const profile: OrgProfile = { org: "unit-org", alias: "unit-org", instanceUrl: "https://example.invalid", isSandbox: true, authMethod: "sf-cli" };
const failing = (e: unknown): OrgConnection => ({ query: async () => Promise.reject(e) }) as unknown as OrgConnection;

test("a classification that fails is refused in a fixed sentence: nothing of the error's own text is repeated", async () => {
  for (const e of [new Error(NASTY), new Error(`expired access/refresh token\n${NASTY}`), Object.assign(new Error("x"), { cause: new Error(NASTY), stderr: NASTY }), NASTY, { message: NASTY }]) {
    await assert.rejects(assertOrgUsable(failing(e), profile), (err: Error) => {
      assert.ok(err instanceof OrgUseRefusedError);
      for (const s of SECRETS) assert.doesNotMatch(`${err.message}\n${err.stack}\n${JSON.stringify(err)}\n${String((err as { cause?: unknown }).cause ?? "")}`, s);
      assert.match(err.message, /could not be measured/);
      assert.ok([...Object.values(FAILURES), UNSAID].some((sentence) => err.message.includes(sentence)), err.message);
      return true;
    });
  }
});

test("the categories are decided from the text and say none of it", () => {
  assert.equal(failureOf({ stderr: `expired access/refresh token ${NASTY}` }), "expired");
  assert.equal(failureOf({ stderr: `getaddrinfo ENOTFOUND ${NASTY}` }), "network");
  assert.equal(failureOf({ stderr: NASTY }), "other");
  for (const input of [new Error(NASTY), NASTY, undefined, { stderr: NASTY, stdout: NASTY }]) for (const s of SECRETS) assert.doesNotMatch(failureSentence(input), s);
});
