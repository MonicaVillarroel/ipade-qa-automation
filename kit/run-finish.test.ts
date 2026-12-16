// A run's end, with no org (2026-12-04, after the independent review of B2): a `Run` whose run folder goes to a
// temporary data root, whose connection is a fake answering queries, and whose event stream is captured. It goes
// through `finish` as a real run does (report.json, the `done` line, the exit code), so what is tested is the glue:
//   - an omitted required assertion makes the run "not a result" on the stopped path: FAIL, exit 1, `stopped`, the
//     criterion INFO;
//   - the evidence and the plan are copies taken when kept: changing the rows `snap` returned, or the plan object after
//     `recordPlan`, does not change what is judged;
//   - for a test without inputs and required assertions, report.json holds the keys of before; `nested` is the one
//     additive key, and the result signature does not see it.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { OrgProfile } from "@rlm/contracts";
import type { OrgConnection } from "@rlm/infra";
import type { RunInputs } from "./inputs";
import type { TestManifest } from "./manifest";
import type { RequiredAssertion } from "./required";
import { exitCodeOf, Run } from "./run";

const roots: string[] = [];
after(() => roots.forEach((d) => rmSync(d, { recursive: true, force: true })));

const PROFILE = { org: "unit-org", orgId: "00D000000000001AAA", instanceUrl: "https://unit.invalid", label: "unit", alias: "unit" } as unknown as OrgProfile;

/** A manifest of a read-only test (no ledger is opened), with one criterion. */
const manifest = (over: Partial<TestManifest> = {}): TestManifest => ({
  id: "unit-finish",
  kind: "story",
  title: "unit",
  source: "unit test",
  orgs: ["unit-org"],
  door: "read",
  writes: [],
  covers: ["Quote"],
  acceptance: [{ id: "AC1", text: "A's line has its price" }],
  status: "draft",
  ...over,
});

const LINES = [
  { Product2: { ProductCode: "A-1" }, UnitPrice: 250 },
  { Product2: { ProductCode: "B-2" }, UnitPrice: 400 },
];
const priceOfA: RequiredAssertion = { ac: "AC1", check: "A's line has its price", expected: 100, evidence: { query: "quote lines", where: { "Product2.ProductCode": "A-1" }, field: "UnitPrice" } };

/** One run to its end; the body gets the run. Returns the verdict, the exit code, report.json and the `done` line. */
async function runToEnd(m: TestManifest, body: (run: Run) => Promise<void>, inputs?: RunInputs): Promise<{ verdict: string; code: number; report: Record<string, unknown>; done: Record<string, unknown> }> {
  const root = mkdtempSync(join(tmpdir(), "kit-finish-"));
  roots.push(root);
  const testDir = join(root, "test");
  mkdirSync(testDir);
  writeFileSync(join(testDir, "run.ts"), "// unit\n");
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => (lines.push(String(s)), true)) as typeof process.stdout.write;
  try {
    const run = new Run(m, testDir, { org: "unit-org", keep: false, headed: false, params: {}, dataRoot: join(root, "data"), ...(inputs ? { inputs } : {}) });
    run.profile = PROFILE;
    run.conn = { query: async () => ({ records: structuredClone(LINES), totalSize: LINES.length, done: true }) } as unknown as OrgConnection;
    try {
      await body(run);
    } catch (e) {
      run.fail(e);
    }
    const verdict = await run.finish();
    const report = JSON.parse(readFileSync(join(run.dir, "report.json"), "utf8")) as Record<string, unknown>;
    const done = JSON.parse(lines.join("").split("\n").filter(Boolean).map((l) => l.trim()).filter((l) => l.startsWith('{"ev":"done"')).at(-1)!) as Record<string, unknown>;
    return { verdict, code: exitCodeOf(verdict, run.cleanupLine, run.stoppedBy), report, done };
  } finally {
    process.stdout.write = write;
  }
}

test("finish — an omitted required assertion: FAIL, exit 1, stopped (NOT A RESULT), the criterion INFO", async () => {
  const r = await runToEnd(manifest({ required: [priceOfA] }), async (run) => {
    await run.step("read the lines", async () => {
      await run.snap("quote lines", "SELECT Product2.ProductCode, UnitPrice FROM QuoteLineItem");
      run.check("some other check", { expected: 1, actual: 1, source: "unit", ac: "AC1" });
    });
  });
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.code, 1);
  assert.match(String(r.done["stopped"]), /^NOT A RESULT: required check AC1 · A's line has its price was omitted/);
  assert.match(String((r.report["stopped"] as { error: string }).error), /NOT A RESULT/);
  assert.deepEqual(r.report["acs"], { AC1: "INFO" });
  assert.equal(typeof r.report["notAResult"], "string");
});

test("finish — the same run that judges the assertion faithfully is a result (FAIL by the org's value, not stopped)", async () => {
  const r = await runToEnd(manifest({ required: [priceOfA] }), async (run) => {
    await run.step("read the lines", async () => {
      const rows = await run.snap<{ Product2: { ProductCode: string }; UnitPrice: number }>("quote lines", "SELECT …");
      run.check("A's line has its price", { expected: 100, actual: rows.find((x) => x.Product2.ProductCode === "A-1")!.UnitPrice, source: "unit", ac: "AC1" });
    });
  });
  assert.equal(r.done["stopped"], null);
  assert.equal(r.verdict, "FAIL");
  assert.deepEqual(r.report["acs"], { AC1: "FAIL" });
});

test("finish — rows changed after snap(), or the plan changed after recordPlan(), do not change what is judged", async () => {
  // The org answered 250 for A; the script rewrites the returned row to 100 and judges that: not a result.
  const r = await runToEnd(manifest({ required: [priceOfA] }), async (run) => {
    await run.step("read the lines", async () => {
      const rows = await run.snap<{ Product2: { ProductCode: string }; UnitPrice: number }>("quote lines", "SELECT …");
      rows[0]!.UnitPrice = 100;
      run.check("A's line has its price", { expected: 100, actual: rows[0]!.UnitPrice, source: "unit", ac: "AC1" });
    });
  });
  assert.match(String(r.done["stopped"]), /not what its evidence holds \(100 judged, 250 in the evidence\)/);

  // An expectation from the plan: the script records a plan with 250, then rewrites it to 100 and judges 100.
  const r2 = await runToEnd(manifest({ door: "read", inputs: DECL, required: [fromPlan] }), async (run) => {
    const plan = PLAN();
    run.recordPlan(plan as never);
    plan.products[0]!.entry.value.unitPrice = 100;
    await run.step("read the lines", async () => {
      await run.snap("quote lines", "SELECT …");
      run.check("A's line has its price", { expected: 100, actual: 250, source: "plan", ac: "AC1", from: "plan:products.0.entry.value.unitPrice" });
    });
  }, API_INPUTS);
  assert.match(String(r2.done["stopped"]), /given another expectation \(100, not 250\)/);
});

// ── what is judged cannot be reached from the script (review round 2, 2026-12-04) ──

const DECL = {
  version: 1 as const,
  title: "t",
  describe: "d",
  stages: ["lines"],
  end: { default: "lines", allowed: ["lines"] },
  fields: {},
  doors: { lines: ["ui" as const, "api" as const] },
  samples: [{ id: "s", door: "api" as const, values: {} }],
};
const API_INPUTS: RunInputs = { sample: "s", values: {}, runDoor: "api", end: "lines", door: { lines: "api" }, sha: "x" };
const UI_INPUTS: RunInputs = { ...API_INPUTS, runDoor: "ui", door: { lines: "ui" } };
const PLAN = () => ({ version: 1, org: "unit-org", at: "", capture: { id: "c", capturedAt: "", ageDays: 0, stale: false, scope: "all", fallback: null, source: "capture c" }, info: [], country: "US", currency: "USD", priceBook: { value: "B", source: "s" }, products: [{ code: "A-1", entry: { value: { unitPrice: 250 } } }], inputClass: "flat-usd", live: null });
const fromPlan: RequiredAssertion = { ...priceOfA, expected: { from: "plan:products.0.entry.value.unitPrice" } };
const shownTotal: RequiredAssertion = { ac: "AC1", check: "the page shows the total", expected: "250", evidence: { shown: "total" } };

test("finish — the plan the run.plan getter gives is a copy: changing it does not change the judged expectation", async () => {
  const r = await runToEnd(manifest({ inputs: DECL, required: [fromPlan] }), async (run) => {
    run.recordPlan(PLAN() as never);
    (run.plan as unknown as ReturnType<typeof PLAN>).products[0]!.entry.value.unitPrice = 100;
    await run.step("read the lines", async () => {
      await run.snap("quote lines", "SELECT …");
      run.check("A's line has its price", { expected: 100, actual: 250, source: "plan", ac: "AC1" });
    });
  }, API_INPUTS);
  assert.match(String(r.done["stopped"]), /given another expectation \(100, not 250\)/);
});

test("finish — what observe() returns, and what run.observations holds, are copies: changing them does not change the judged evidence", async () => {
  for (const how of ["returned", "listed"] as const) {
    const r = await runToEnd(manifest({ required: [shownTotal] }), async (run) => {
      await run.step("read the page", async () => {
        const o = run.observe({ stage: "price", door: "ui", at: new Date().toISOString(), queries: [], shown: { total: "100" } });
        (how === "returned" ? o : run.observations[0]!).shown!["total"] = "250";
        run.check("the page shows the total", { expected: "250", actual: "250", source: "unit", ac: "AC1" });
      });
    });
    assert.match(String(r.done["stopped"]), /not what its evidence holds \("250" judged, "100" in the evidence\)/, how);
  }
});

test("finish — run.inputs is a copy: changing its door does not change which required assertions apply", async () => {
  const uiOnly: RequiredAssertion = { ...priceOfA, check: "a ui check", applies: { doors: ["ui"] } };
  const apiOnly: RequiredAssertion = { ...priceOfA, expected: 250, applies: { doors: ["api"] } };
  const r = await runToEnd(manifest({ inputs: DECL, required: [uiOnly, apiOnly] }), async (run) => {
    (run.inputs as RunInputs).runDoor = "api";
    await run.step("read the lines", async () => {
      await run.snap("quote lines", "SELECT …");
      run.check("A's line has its price", { expected: 250, actual: 250, source: "unit", ac: "AC1" });
    });
  }, UI_INPUTS);
  assert.match(String(r.done["stopped"]), /required check AC1 · a ui check was omitted/);
});

test("finish — what is judged must be plain data: a plan, an observation or a required check's value that cannot be copied is refused (fail closed)", async () => {
  // A plan carrying a function: refused at recordPlan, so it can never stay shared with the script.
  const r1 = await runToEnd(manifest({ inputs: DECL, required: [fromPlan] }), async (run) => {
    await run.step("plan", async () => {
      run.recordPlan({ ...PLAN(), helper: () => 1 } as never);
    });
  }, API_INPUTS);
  assert.match(String(r1.done["stopped"]), /the plan must be plain data/);
  // A required check whose value cannot be copied: refused at run.check.
  const r2 = await runToEnd(manifest({ required: [priceOfA] }), async (run) => {
    await run.step("read the lines", async () => {
      await run.snap("quote lines", "SELECT …");
      run.check("A's line has its price", { expected: 100, actual: { value: 250, fn: () => 1 }, source: "unit", ac: "AC1" });
    });
  });
  assert.match(String(r2.done["stopped"]), /a value of check "A's line has its price" must be plain data/);
});

test("finish — a test with no required assertions: a check value that cannot be copied is taken as before", async () => {
  const r = await runToEnd(manifest(), async (run) => {
    await run.step("check", async () => {
      run.check("an object with a function", { expected: { fn: 1 }, actual: { fn: () => 1 }, source: "unit", ac: "AC1", ok: true });
    });
  });
  assert.equal(r.done["stopped"], null);
  assert.equal(r.verdict, "PASS");
});

test("finish — the required assertions are the manifest's as the run began: emptying run.manifest.required does not lift them", async () => {
  const r = await runToEnd(manifest({ required: [priceOfA] }), async (run) => {
    run.manifest.required!.length = 0;
    await run.step("read the lines", async () => {
      run.check("some other check", { expected: 1, actual: 1, source: "unit", ac: "AC1" });
    });
  });
  assert.match(String(r.done["stopped"]), /was omitted/);
});

/** report.json's keys for a test without inputs or required assertions, as the run wrote them before B2. */
const KEYS_BEFORE = [
  "acceptance", "acs", "artifactsDir", "auth", "author", "buildSha", "checkUnit", "checksSig", "cleanup", "context", "counts", "durationMs", "findings",
  "formatVersion", "instanceUrl", "method", "org", "ran", "reportKind", "resultSig", "runAs", "runId", "sandbox", "scenario", "startedAt", "status",
  "subtitle", "summary", "test", "testData", "verdictKit",
];

test("finish — a test without inputs or required assertions: report.json holds the keys of before; `nested` is the one addition, outside the result signature", async () => {
  const body = (nested: boolean) => async (run: Run) => {
    await run.step("read the lines", async () => {
      await run.snap("quote lines", "SELECT …");
      run.check("A's line is there", { expected: 2, actual: 2, source: "unit", ac: "AC1" });
    });
    if (nested) run.adoptRun("20261204-000000-abcdef");
  };
  const plain = await runToEnd(manifest(), body(false));
  const keys = Object.keys(plain.report).filter((k) => k !== "error" && k !== "verdictLabel" && k !== "buildSha" && k !== "video").sort();
  assert.deepEqual(keys, KEYS_BEFORE.filter((k) => k !== "buildSha").sort());
  assert.deepEqual(Object.keys(plain.report["context"] as object).sort(), ["org", "orgId", "params", "persona"]);
  assert.equal("inputs" in plain.done, false);
  const withNested = await runToEnd(manifest(), body(true));
  assert.deepEqual(withNested.report["nested"], ["20261204-000000-abcdef"]);
  assert.deepEqual(Object.keys(withNested.report).filter((k) => !(k in plain.report)), ["nested"]);
  assert.equal(withNested.report["resultSig"], plain.report["resultSig"]);
});
