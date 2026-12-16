import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { OrgConnection } from "@rlm/infra";
import { searchAccounts } from "./accounts";

/** A connection that records the SOQL it was handed and answers with the planted rows. */
function fakeConn(records: Array<{ Id: string; Name: string | null }>) {
  const asked: string[] = [];
  const conn = { query: (soql: string) => (asked.push(soql), Promise.resolve({ records })) } as unknown as OrgConnection;
  return { conn, asked };
}

test("searchAccounts — fewer than two characters never reach the org", async () => {
  const { conn, asked } = fakeConn([{ Id: "001", Name: "Acme" }]);
  assert.deepEqual(await searchAccounts(conn, ""), []);
  assert.deepEqual(await searchAccounts(conn, " a "), []);
  assert.equal(asked.length, 0);
});

test("searchAccounts — contains-match, escaped, and a null Name reads as an empty string", async () => {
  const { conn, asked } = fakeConn([
    { Id: "001", Name: "O'Brien Ltd" },
    { Id: "002", Name: null },
  ]);
  const hits = await searchAccounts(conn, " o'br ");
  assert.deepEqual(hits, [
    { id: "001", name: "O'Brien Ltd" },
    { id: "002", name: "" },
  ]);
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /WHERE Name LIKE '%o\\'br%' ORDER BY Name LIMIT 10$/);
});
