// The UI Account step on an EXISTING Account, against a named currency.
//
// A new Account has the run's currency typed into its form (`form-plan.test.ts` covers that). An existing one
// is opened as it is, and the Opportunity then takes the Account's currency — so a run that NAMED a currency
// must find the Account already in it, and find out before it creates anything. A currency a sweep handed
// down, and a run with no currency, read nothing and behave as they always did.

import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { BrowserDriver } from "@rlm/contracts";
import type { FlowContext } from "../step";
import { uiCreateAccount } from "./account";

const ACCOUNT = "001000000000001AAA";

function existing(ctx: Record<string, unknown>, held: string | null | "unreadable") {
  const queries: string[] = [];
  const went: string[] = [];
  const session = {
    queryRows: async (soql: string) => {
      queries.push(soql);
      if (/SELECT CurrencyIsoCode FROM Account/.test(soql)) {
        if (held === "unreadable") throw new Error("No such column 'CurrencyIsoCode' on entity 'Account'");
        return [{ CurrencyIsoCode: held }];
      }
      return [{ Id: ACCOUNT, Name: "Existing Co" }];
    },
  };
  const browser = {
    goto: async (path: string) => void went.push(path),
    screenshot: async () => null,
  } as unknown as BrowserDriver;
  const f = {
    session,
    browser,
    ctx,
    method: "UI",
    scenario: { accountMode: "existing", existingAccountId: ACCOUNT },
    produced: {},
    log: () => {},
  } as unknown as FlowContext;
  return { f, queries, went };
}
const currencyReads = (queries: string[]) => queries.filter((q) => /CurrencyIsoCode/.test(q)).length;

test("existing Account — a NAMED currency it already holds: the run goes on to open it", async () => {
  for (const currencyOrigin of ["caller", "scenario"]) {
    const { f, queries, went } = existing({ currency: "AAA", currencyOrigin }, "AAA");
    await uiCreateAccount.run(f);
    assert.equal(f.produced["accountId"], ACCOUNT);
    assert.equal(currencyReads(queries), 1);
    assert.equal(went.length, 1);
  }
});

test("existing Account — a NAMED currency it does not hold: refused with both, and the page is never opened", async () => {
  const { f, went } = existing({ currency: "AAA", currencyOrigin: "scenario" }, "BBB");
  await assert.rejects(uiCreateAccount.run(f), /names currency AAA, and the existing Account "Existing Co" is in BBB.*Nothing was created/s);
  assert.equal(f.produced["accountId"], undefined, "refused before the Account was taken into the run");
  assert.deepEqual(went, []);
});

test("existing Account — its currency cannot be read, or comes back empty: refused as NOT CHECKED, never as agreeing", async () => {
  for (const [held, why] of [
    ["unreadable", /could not be read \(No such column 'CurrencyIsoCode'.*was not checked/s],
    [null, /returned no currency — that the two agree was not checked/],
  ] as const) {
    const { f, went } = existing({ currency: "AAA", currencyOrigin: "caller" }, held);
    await assert.rejects(uiCreateAccount.run(f), why);
    assert.deepEqual([f.produced["accountId"], went], [undefined, []]);
  }
});

test("existing Account — a currency a sweep HANDED DOWN is not an ask: nothing is read, whatever the Account holds", async () => {
  for (const held of ["BBB", "unreadable"] as const) {
    const { f, queries, went } = existing({ currency: "AAA", currencyOrigin: "sweep-selection" }, held);
    await uiCreateAccount.run(f);
    assert.equal(f.produced["accountId"], ACCOUNT);
    assert.equal(currencyReads(queries), 0);
    assert.equal(went.length, 1);
  }
});

test("existing Account — no currency on the run: nothing is read, exactly as before", async () => {
  const { f, queries, went } = existing({}, "BBB");
  await uiCreateAccount.run(f);
  assert.equal(f.produced["accountId"], ACCOUNT);
  assert.deepEqual(queries, [`SELECT Id, Name FROM Account WHERE Id = '${ACCOUNT}'`], "the one read this branch always made");
  assert.equal(went.length, 1);
});
