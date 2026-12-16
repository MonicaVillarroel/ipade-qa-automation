import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readDeleteReadiness } from "./delete-readiness";

/** A connection double: describe answers from `deletable` (absent key = object missing), query from `triggers`. */
function conn(deletable: Record<string, boolean>, triggers: Array<{ Name: string; TableEnumOrId: string }> | Error) {
  const queries: string[] = [];
  return {
    queries,
    c: {
      request: async (path: string) => {
        const sobject = /\/sobjects\/([^/]+)\/describe/.exec(path)?.[1] ?? "";
        if (!(sobject in deletable)) throw new Error(`NOT_FOUND: The requested resource does not exist (${sobject})`);
        return { name: sobject, deletable: deletable[sobject] };
      },
      query: async (soql: string) => {
        queries.push(soql);
        if (triggers instanceof Error) throw triggers;
        return { records: triggers, totalSize: triggers.length, done: true };
      },
    } as never,
  };
}

test("delete readiness — an object this user cannot delete is named, so nothing gets created", async () => {
  const { c } = conn({ Account: true, Quote: false }, []);
  const r = await readDeleteReadiness(c, ["Account", "Quote"]);
  assert.deepEqual(r.notDeletable, ["Quote"]);
});

test("delete readiness — a before-delete trigger is reported by name against its object", async () => {
  const { c, queries } = conn({ Account: true, Order: true }, [{ Name: "GuardAccountDelete", TableEnumOrId: "Account" }]);
  const r = await readDeleteReadiness(c, ["Account", "Order"]);
  assert.deepEqual(r.objects.find((o) => o.sobject === "Account")?.beforeDeleteTriggers, ["GuardAccountDelete"]);
  assert.deepEqual(r.notDeletable, []);
  assert.match(queries[0]!, /UsageBeforeDelete = true/);
});

test("delete readiness — an absent object is absent, not a failure, and is not asked about triggers", async () => {
  const { c, queries } = conn({ Account: true }, []);
  const r = await readDeleteReadiness(c, ["Account", "QuoteLineItemRecipient"]);
  assert.equal(r.objects.find((o) => o.sobject === "QuoteLineItemRecipient")?.deletable, null);
  assert.doesNotMatch(queries[0]!, /QuoteLineItemRecipient/);
});

test("delete readiness — an unreadable trigger list is UNKNOWN, never 'no triggers'", async () => {
  const { c } = conn({ Account: true }, new Error("INSUFFICIENT_ACCESS"));
  const r = await readDeleteReadiness(c, ["Account"]);
  assert.match(r.triggersUnread ?? "", /INSUFFICIENT_ACCESS/);
});

test("delete readiness — a describe that fails for another reason throws rather than reading as deletable", async () => {
  const c = {
    request: async () => {
      throw new Error("REQUEST_LIMIT_EXCEEDED");
    },
    query: async () => ({ records: [] }),
  } as never;
  await assert.rejects(() => readDeleteReadiness(c, ["Account"]), /REQUEST_LIMIT_EXCEEDED/);
});
