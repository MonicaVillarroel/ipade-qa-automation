import { test } from "node:test";
import assert from "node:assert/strict";
import type { CheckResult, OrgCheck, OrgReader } from "@rlm/contracts";
import { ReadFailedError } from "../reader";
import { InputRefusedError, readInput, runCheck } from "../run";
import { baseChecks, checkByKey, UnknownCheckKeyError } from "../registry";
import { fieldType, typeMatches } from "./field-type";
import { flowActive } from "./flow-active";
import { validationRuleActive } from "./validation-rule-active";

// Fixtures use INVENTED names in the shapes measured on an org (plan §4.4a). No name here is an org's.

interface Asked {
  soql: string;
  tooling: boolean;
}

/** A reader that answers every query with `rows` — or fails the read, as the real reader does, when `rows` is an Error — and records what was asked. */
function stub(rows: unknown[] | Error) {
  const asked: Asked[] = [];
  const reader: OrgReader = {
    async query<T>(soql: string, opts?: { tooling?: boolean }): Promise<T[]> {
      asked.push({ soql, tooling: opts?.tooling === true });
      if (rows instanceof Error) throw new ReadFailedError(rows);
      return rows as T[];
    },
  };
  return { reader, asked };
}

async function run(check: OrgCheck, raw: Record<string, string>, rows: unknown[] | Error) {
  const s = stub(rows);
  const result = await runCheck(check, s.reader, readInput(check, raw));
  return { result, asked: s.asked };
}

const blocked = (r: CheckResult): string => {
  assert.equal(r.verdict, "BLOCKED");
  return r.verdict === "BLOCKED" ? r.reason : "";
};

// ── registry ──

test("registry — three checks, unique keys, each one described", () => {
  const checks = baseChecks();
  assert.deepEqual(checks.map((c) => c.key), ["config.field-type", "config.flow-active", "config.validation-rule-active"]);
  for (const c of checks) {
    assert.ok(c.what.length > 20, c.key);
    assert.ok(c.reads.length > 0, c.key);
    assert.equal(new Set(c.params.map((p) => p.name)).size, c.params.length, `${c.key}: a parameter is declared twice`);
  }
  assert.equal(checkByKey("config.flow-active"), flowActive);
  assert.throws(() => checkByKey("config.nope"), (e) => e instanceof UnknownCheckKeyError && e.available.length === 3);
});

// ── config.field-type ──

test("typeMatches — a bare type matches any parameters, a parameterised one only its own", () => {
  assert.ok(typeMatches("text", "Text(40)"));
  assert.ok(typeMatches("TEXT", "Text(255)"));
  assert.ok(typeMatches("text(40)", "Text(40)"));
  assert.ok(!typeMatches("text(40)", "Text(255)"));
  assert.ok(typeMatches("currency(18,0)", "Currency(18, 0)"));
  assert.ok(typeMatches("Long Text Area", "Long Text Area(32000)"));
  assert.ok(typeMatches("date/time", "Date/Time"));
  assert.ok(!typeMatches("date", "Date/Time"));
  assert.ok(typeMatches("lookup", "Lookup(Account)"));
  assert.ok(typeMatches("lookup", "Lookup()"));
  assert.ok(typeMatches("lookup(account)", "Lookup(Account)"));
  assert.ok(!typeMatches("lookup(account)", "Lookup(User)"));
  assert.ok(typeMatches("lookup(user record access)", "Lookup(User Record Access)"));
  assert.ok(!typeMatches("text", "Long Text Area(32000)"));
});

const FIELD = { object: "Widget__c", field: "Size__c", "expect-type": "text" };

test("field-type — PASS and FAIL show the org's own text as actual", async () => {
  const pass = await run(fieldType, FIELD, [{ QualifiedApiName: "Size__c", DataType: "Text(40)" }]);
  assert.deepEqual(pass.result, { verdict: "PASS", expected: "text", actual: "Text(40)", notes: [] });
  assert.equal(pass.asked.length, 1);
  assert.equal(pass.asked[0]?.tooling, false);
  const fail = await run(fieldType, FIELD, [{ QualifiedApiName: "Size__c", DataType: "Number(8, 0)" }]);
  assert.deepEqual(fail.result, { verdict: "FAIL", expected: "text", actual: "Number(8, 0)", notes: [] });
});

test("field-type — zero rows is BLOCKED and names all three things it cannot tell apart", async () => {
  const reason = blocked((await run(fieldType, FIELD, [])).result);
  assert.match(reason, /Widget__c\.Size__c was not found/);
  assert.match(reason, /does not exist, or the object does not, or the running user may not see it/);
});

test("field-type — an org error is BLOCKED; a quote in a name is escaped", async () => {
  assert.match(blocked((await run(fieldType, FIELD, new Error("INVALID_TYPE: sObject type not supported"))).result), /the org refused the read: INVALID_TYPE/);
  const quoted = await run(fieldType, { ...FIELD, object: "O'Brien__c" }, []);
  assert.ok(quoted.asked[0]?.soql.includes("EntityDefinition.QualifiedApiName = 'O\\'Brien__c'"), quoted.asked[0]?.soql);
});

// ── the two "is it active" kinds share their cases ──

interface ActiveKind {
  check: OrgCheck;
  input: Record<string, string>;
  tooling: boolean;
  row: (active: boolean, extra?: Record<string, unknown>) => Record<string, unknown>;
}

const KINDS: ActiveKind[] = [
  {
    check: flowActive,
    input: { flow: "Sample_Flow" },
    tooling: false,
    row: (active, extra = {}) => ({ ApiName: "Sample_Flow", NamespacePrefix: null, IsActive: active, IsOutOfDate: false, ManageableState: "unmanaged", ...extra }),
  },
  {
    check: validationRuleActive,
    input: { object: "Widget__c", rule: "Sample_Rule" },
    tooling: true,
    row: (active, extra = {}) => ({ ValidationName: "Sample_Rule", NamespacePrefix: null, Active: active, ManageableState: "unmanaged", ...extra }),
  },
];

for (const k of KINDS) {
  const name = k.check.key;
  const ask = (more: Record<string, string>, rows: unknown[] | Error) => run(k.check, { ...k.input, "expect-active": "true", ...more }, rows);

  test(`${name} — PASS, FAIL, and the right API`, async () => {
    const pass = await ask({}, [k.row(true)]);
    assert.deepEqual(pass.result, { verdict: "PASS", expected: "active", actual: "active", notes: [] });
    assert.equal(pass.asked[0]?.tooling, k.tooling);
    assert.ok(!pass.asked[0]?.soql.includes("NamespacePrefix ="), "a namespace filter was added with neither parameter given");
    assert.deepEqual((await ask({}, [k.row(false)])).result, { verdict: "FAIL", expected: "active", actual: "inactive", notes: [] });
    assert.deepEqual((await ask({ "expect-active": "false" }, [k.row(false)])).result, { verdict: "PASS", expected: "inactive", actual: "inactive", notes: [] });
  });

  test(`${name} — absent and org error are BLOCKED; a quote is escaped`, async () => {
    assert.match(blocked((await ask({}, [])).result), /was not found/);
    assert.match(blocked((await ask({}, new Error("MALFORMED_QUERY: unexpected token"))).result), /the org refused the read: MALFORMED_QUERY/);
    const key = "flow" in k.input ? "flow" : "rule";
    const quoted = await ask({ [key]: "It's" }, []);
    assert.ok(quoted.asked[0]?.soql.includes("= 'It\\'s'"), quoted.asked[0]?.soql);
  });

  test(`${name} — a state the org did not report is BLOCKED, never a guess`, async () => {
    const field = k.tooling ? "Active" : "IsActive";
    assert.match(blocked((await ask({}, [k.row(true, { [field]: null })])).result), /did not say whether/);
  });

  test(`${name} — the origin note repeats the org's values and never changes the verdict`, async () => {
    const cases: Array<[Record<string, unknown>, string | null]> = [
      [{ ManageableState: "unmanaged", NamespacePrefix: null }, null],
      [{ ManageableState: "installed", NamespacePrefix: "acme" }, "ManageableState: installed; namespace: acme"],
      [{ ManageableState: "released", NamespacePrefix: null }, "ManageableState: released; namespace: none"],
      [{ ManageableState: null, NamespacePrefix: null }, "ManageableState: not reported; namespace: none"],
    ];
    for (const [extra, note] of cases) {
      for (const active of [true, false]) {
        const { result } = await ask({}, [k.row(active, extra)]);
        assert.equal(result.verdict, active ? "PASS" : "FAIL", JSON.stringify(extra));
        assert.deepEqual(result.notes, note ? [note] : [], JSON.stringify(extra));
        assert.ok(!result.notes.join(" ").toLowerCase().includes("package"), "the note claims something about a package");
      }
    }
  });

  test(`${name} — a collision "no namespace + a package": each side can be chosen`, async () => {
    const local = k.row(true, { NamespacePrefix: null, ManageableState: "unmanaged" });
    const packaged = k.row(false, { NamespacePrefix: "acme", ManageableState: "installed" });

    const both = blocked((await ask({}, [local, packaged])).result);
    assert.match(both, /2 components match/);
    assert.match(both, /no namespace; namespace acme/);
    assert.match(both, /--namespace <name> or --local-only true/);

    const onlyLocal = await ask({ "local-only": "true" }, [local]);
    assert.ok(onlyLocal.asked[0]?.soql.endsWith(" AND NamespacePrefix = null"), onlyLocal.asked[0]?.soql);
    assert.ok(!onlyLocal.asked[0]?.soql.includes("'null'"), "null was sent as a text");
    assert.equal(onlyLocal.result.verdict, "PASS");

    const onlyPackage = await ask({ namespace: "acme" }, [packaged]);
    assert.ok(onlyPackage.asked[0]?.soql.endsWith(" AND NamespacePrefix = 'acme'"), onlyPackage.asked[0]?.soql);
    assert.equal(onlyPackage.result.verdict, "FAIL");

    assert.match(blocked((await ask({ namespace: "nobody" }, [])).result), /was not found/);

    const off = await ask({ "local-only": "false" }, [local]);
    assert.ok(!off.asked[0]?.soql.includes("NamespacePrefix ="), "local-only false added a filter");

    assert.throws(
      () => readInput(k.check, { ...k.input, "expect-active": "true", namespace: "acme", "local-only": "true" }),
      (e) => e instanceof InputRefusedError && /cannot be given together/.test(e.problems[0] ?? ""),
    );
  });
}

test("flow-active — a newer draft is a note beside PASS and beside FAIL", async () => {
  const row = (active: boolean) => ({ ApiName: "Sample_Flow", NamespacePrefix: null, IsActive: active, IsOutOfDate: true, ManageableState: "unmanaged" });
  const input = { flow: "Sample_Flow", "expect-active": "true" };
  const note = "a newer draft exists — the active version is not the latest";
  assert.deepEqual((await run(flowActive, input, [row(true)])).result, { verdict: "PASS", expected: "active", actual: "active", notes: [note] });
  assert.deepEqual((await run(flowActive, input, [row(false)])).result, { verdict: "FAIL", expected: "active", actual: "inactive", notes: [note] });
});
