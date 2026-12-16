// Unit tests of the manifest helpers, without an org: the test's fingerprint and the persona a run signs in as.
// Each fingerprint case works in a temporary folder of its own.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedSinceProven,
  checkedNothing,
  contextDifference,
  declaredSamples,
  effectivePersona,
  flagValue,
  manifestShaOf,
  provenContextNote,
  readManifest,
  sampleManifest,
  samplesStanding,
  scriptShaOfDir,
  withoutSampleProof,
  withSampleProof,
  type TestManifest,
} from "./manifest";

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "kit-sha-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const SCRIPT = 'import { test } from "@kit";\ntest(__dirname, async () => {});\n';

test("fingerprint — a folder of run.ts, test.json and NOTES.md has the hash of run.ts alone, so earlier proofs stand", () => {
  const dir = folder({ "run.ts": SCRIPT, "test.json": "{}", "NOTES.md": "# notes" });
  try {
    assert.equal(scriptShaOfDir(dir), createHash("sha256").update(SCRIPT).digest("hex").slice(0, 16));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fingerprint — a data file beside the script changes it, and so does a change of that file", () => {
  const dir = folder({ "run.ts": SCRIPT, "test.json": "{}" });
  try {
    const bare = scriptShaOfDir(dir);
    writeFileSync(join(dir, "expected.json"), '{"a":1}');
    const withData = scriptShaOfDir(dir);
    assert.notEqual(withData, bare);
    mkdirSync(join(dir, "data"));
    writeFileSync(join(dir, "data", "prices.json"), "[1]");
    const withDeeper = scriptShaOfDir(dir);
    assert.notEqual(withDeeper, withData);
    writeFileSync(join(dir, "data", "prices.json"), "[2]");
    assert.notEqual(scriptShaOfDir(dir), withDeeper);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fingerprint — editing NOTES.md or test.json does not change it; editing run.ts does", () => {
  const dir = folder({ "run.ts": SCRIPT, "test.json": "{}", "NOTES.md": "# notes", "data/x.json": "1" });
  try {
    const before = scriptShaOfDir(dir);
    writeFileSync(join(dir, "NOTES.md"), "# notes, more of them");
    writeFileSync(join(dir, "test.json"), '{"status":"proven"}');
    assert.equal(scriptShaOfDir(dir), before);
    writeFileSync(join(dir, "run.ts"), SCRIPT + "// changed\n");
    assert.notEqual(scriptShaOfDir(dir), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persona — the flag overrides the manifest; operator or neither is the connected user", () => {
  assert.equal(effectivePersona({}, undefined), undefined);
  assert.equal(effectivePersona({ persona: "salesRep" }, undefined), "salesRep");
  assert.equal(effectivePersona({ persona: "salesRep" }, "operator"), undefined);
  assert.equal(effectivePersona({}, "salesRep"), "salesRep");
  assert.equal(effectivePersona({ persona: "salesRep" }, "dealDesk"), "dealDesk");
  assert.equal(effectivePersona({ persona: "operator" }, undefined), undefined);
});

test("flags — both spellings of a flag are read; a flag with no value is absent", () => {
  assert.equal(flagValue(["--persona", "salesRep"], "persona"), "salesRep");
  assert.equal(flagValue(["--org", "x", "--persona=operator"], "persona"), "operator");
  assert.equal(flagValue(["--org=sandbox"], "org"), "sandbox");
  assert.equal(flagValue(["--headed"], "persona"), undefined);
  assert.equal(flagValue(["--persona", "--headed"], "persona"), undefined);
  assert.equal(flagValue(["--persona="], "persona"), undefined);
  assert.equal(flagValue(["--personas", "x"], "persona"), undefined);
  // The proof's question, end to end: `--persona=operator` on a persona test is the operator's proof.
  assert.equal(effectivePersona({ persona: "salesRep" }, flagValue(["--persona=operator"], "persona")), undefined);
  assert.equal(effectivePersona({}, flagValue(["--persona", "salesRep"], "persona")), "salesRep");
});

// ── what a proof proved (2026-12-03) ──

const BASE: TestManifest = {
  id: "T-1",
  kind: "story",
  title: "A title",
  source: "a story file",
  orgs: ["sandbox-a", "sandbox-b"],
  door: "ui",
  writes: ["Quote"],
  covers: ["Quote"],
  acceptance: [{ id: "AC1", text: "A quote can be made" }],
  params: { currency: ["USD", "CAD"] },
  status: "proven",
  proven: { runs: ["r1", "r2"], scriptSha: "s1", verdict: "PASS" },
};
const edit = (patch: Partial<TestManifest>): TestManifest => ({ ...structuredClone(BASE), ...patch });

test("manifest fingerprint — what a run depends on changes it", () => {
  const sha = manifestShaOf(BASE);
  for (const patch of [
    { kind: "scenario" as const },
    { door: "api" as const },
    { persona: "salesRep" },
    { writes: ["Quote", "Account"] },
    { params: { currency: ["CAD", "USD"] } },
    { acceptance: [{ id: "AC1", text: "A quote can be made and saved" }] },
    { orgs: ["sandbox-b", "sandbox-a"] },
  ])
    assert.notEqual(manifestShaOf(edit(patch)), sha, JSON.stringify(patch));
});

test("manifest fingerprint — words about the test, its status, its proof and key order do not change it", () => {
  const sha = manifestShaOf(BASE);
  for (const patch of [
    { title: "Another title" },
    { source: "another source" },
    { covers: ["Quote", "Account"] },
    { related: { parent: "EPIC-1", stories: ["T-2"] } },
    { status: "draft" as const },
    { proven: { runs: ["r3", "r4"], scriptSha: "s2", manifestSha: "x" } },
  ])
    assert.equal(manifestShaOf(edit(patch)), sha, JSON.stringify(patch));
  const reordered = JSON.parse(
    JSON.stringify({ params: BASE.params, orgs: BASE.orgs, writes: BASE.writes, door: BASE.door, kind: BASE.kind, acceptance: [{ text: "A quote can be made", id: "AC1" }], id: BASE.id, title: BASE.title, source: BASE.source, covers: BASE.covers, status: BASE.status }),
  ) as TestManifest;
  assert.equal(manifestShaOf(reordered), sha);
});

test("changed since proven — a proof without the manifest fingerprint stands; with it, a manifest edit unproves", () => {
  assert.equal(changedSinceProven(BASE, "s1"), false, "a proof made before 2026-12-03 is unchanged");
  assert.equal(changedSinceProven(edit({ door: "api" }), "s1"), false, "without a manifestSha only the script counts");
  assert.equal(changedSinceProven(BASE, "s2"), true, "a changed script");
  const proven = edit({ proven: { ...BASE.proven!, manifestSha: manifestShaOf(BASE) } });
  assert.equal(changedSinceProven(proven, "s1"), false);
  assert.equal(changedSinceProven({ ...proven, persona: "salesRep" }, "s1"), true, "a changed persona");
  assert.equal(changedSinceProven({ ...proven, title: "renamed" }, "s1"), false, "a renamed test");
  assert.equal(changedSinceProven({ ...proven, status: "draft" }, "s2"), false, "a draft is not 'changed since proven'");
});

test("same context — org, org Id, persona and parameters must agree; operator and no persona are the same", () => {
  const a = { org: "sandbox-a", orgId: "00D000000000001AAA", persona: "operator", params: { currency: "USD" } };
  assert.equal(contextDifference(a, { ...a }), null);
  assert.equal(contextDifference(a, { ...a, persona: null }), null);
  assert.equal(contextDifference(a, { ...a, params: { currency: "USD" } }), null);
  assert.match(contextDifference(a, { ...a, org: "sandbox-b" }) ?? "", /org sandbox-a then sandbox-b/);
  assert.match(contextDifference(a, { ...a, orgId: "00D000000000002AAA" }) ?? "", /org Id/);
  assert.match(contextDifference(a, { ...a, persona: "salesRep" }) ?? "", /persona operator then salesRep/);
  assert.match(contextDifference(a, { ...a, params: { currency: "CAD" } }) ?? "", /parameters/);
});

test("nothing checked — INFO with no PASS and no FAIL row proves nothing; one judged row does", () => {
  assert.equal(checkedNothing({ verdict: "INFO", counts: { passed: 0, failed: 0 } }), true);
  assert.equal(checkedNothing({ verdict: "INFO" }), true);
  assert.equal(checkedNothing({ verdict: "PASS", counts: { passed: 1, failed: 0 } }), false);
  assert.equal(checkedNothing({ verdict: "FAIL", counts: { passed: 0, failed: 1 } }), false);
});

test("proven context note — said only where it is not the default", () => {
  const p = BASE.proven!;
  assert.equal(provenContextNote(BASE), "", "a proof that did not record its context");
  assert.equal(provenContextNote(edit({ proven: { ...p, org: "sandbox-a", persona: "operator", params: { currency: "USD" } } })), "");
  assert.equal(provenContextNote(edit({ proven: { ...p, org: "sandbox-b", persona: "operator" } })), "on sandbox-b");
  assert.equal(provenContextNote(edit({ proven: { ...p, org: "sandbox-a", persona: "salesRep" } })), "as salesRep");
  assert.equal(provenContextNote(edit({ persona: "salesRep", proven: { ...p, persona: "salesRep" } })), "", "the manifest's own persona");
  assert.equal(provenContextNote(edit({ proven: { ...p, params: { currency: "CAD" } } })), "with currency=CAD");
  assert.equal(provenContextNote(edit({ status: "draft", proven: { ...p, org: "sandbox-b" } })), "");
});

// ── inputs, required assertions and proofs per sample (2026-12-04, docs/REDESIGN.md §11.5, §11.4a) ──

/** The fingerprint exactly as it was computed before `inputs` and `required` existed (kit/manifest.ts at 2026-12-03). */
function shaBefore(m: TestManifest): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])])) : (v ?? null);
  const relevant = { kind: m.kind, door: m.door, persona: m.persona ?? null, writes: m.writes ?? [], params: m.params ?? {}, acceptance: m.acceptance ?? [], orgs: m.orgs ?? [] };
  return createHash("sha256").update(JSON.stringify(canonical(relevant))).digest("hex").slice(0, 16);
}

const DECL: NonNullable<TestManifest["inputs"]> = {
  version: 1,
  title: "A quote with chosen products",
  describe: "New customer, then the products",
  stages: ["customer", "quote", "lines", "price"],
  end: { default: "price", allowed: ["quote", "price"] },
  fields: { country: { type: "enum", values: ["US", "CA"] }, products: { type: "products", min: 1, max: 3 } },
  doors: { customer: ["ui"], quote: ["ui"], lines: ["ui", "api"], price: ["ui", "api"] },
  samples: [
    { id: "flat-us", door: "ui", values: { country: "US", products: [{ code: "A-1" }] } },
    { id: "flat-ca", door: "ui", values: { country: "CA", products: [{ code: "A-1" }] } },
  ],
};

test("manifest fingerprint — a manifest without inputs or required assertions keeps the value of before (no proven test moves)", () => {
  assert.equal(manifestShaOf(BASE), shaBefore(BASE));
  assert.equal(manifestShaOf(edit({ persona: "salesRep", params: {} })), shaBefore(edit({ persona: "salesRep", params: {} })));
});

test("manifest fingerprint — inputs (the declaration and its samples) and required assertions enter it only when present", () => {
  const sha = manifestShaOf(BASE);
  const withInputs = manifestShaOf(edit({ inputs: DECL }));
  assert.notEqual(withInputs, sha);
  const otherSample = structuredClone(DECL);
  otherSample.samples[1]!.values = { country: "CA", products: [{ code: "B-2" }] };
  assert.notEqual(manifestShaOf(edit({ inputs: otherSample })), withInputs, "a changed sample is a changed test");
  const req = [{ ac: "AC1", check: "x", expected: 1, evidence: { query: "q", field: "f" } }];
  assert.notEqual(manifestShaOf(edit({ required: req })), sha);
  // A criterion's checkedBy is part of the criterion: it counts where it is written, and only there.
  assert.notEqual(manifestShaOf(edit({ acceptance: [{ id: "AC1", text: "A quote can be made", checkedBy: "ui" } as { id: string; text: string }] })), sha);
});

test("readManifest — inputs and required are checked only where written; a bad declaration is refused with its problems", () => {
  const ok = { id: "t-in", kind: "scenario", title: "t", source: "s", orgs: ["sandbox-a"], door: "ui", writes: [], covers: ["Quote"], status: "draft" };
  const dir = folder({ "test.json": JSON.stringify({ ...ok, inputs: DECL, required: [{ ac: "AC1", check: "x", expected: 1, evidence: { query: "q", field: "f" } }] }), "run.ts": SCRIPT });
  try {
    assert.equal(readManifest(dir).inputs?.samples.length, 2);
    writeFileSync(join(dir, "test.json"), JSON.stringify({ ...ok, inputs: { ...DECL, samples: [] } }));
    assert.throws(() => readManifest(dir), /"inputs": "samples" must hold at least one/);
    writeFileSync(join(dir, "test.json"), JSON.stringify({ ...ok, required: [{ ac: "AC1", check: "x", expected: 1, evidence: { shown: "t" }, applies: { doors: ["ui"] } }] }));
    assert.throws(() => readManifest(dir), /"required": \[0\]: "applies" by door or class needs a test that declares inputs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same context — inputs compared only where a run records them: old replays compare as before", () => {
  const a = { org: "sandbox-a", orgId: null, persona: "operator", params: {} };
  assert.equal(contextDifference(a, { ...a }), null, "neither records inputs");
  const i = { sample: "flat-us", sha: "abc" };
  assert.equal(contextDifference({ ...a, inputs: i }, { ...a, inputs: { ...i } }), null);
  assert.match(contextDifference({ ...a, inputs: i }, { ...a, inputs: { sample: "flat-ca", sha: "def" } }) ?? "", /inputs sample flat-us \(abc\) then sample flat-ca \(def\)/);
  assert.match(contextDifference({ ...a, inputs: i }, a) ?? "", /inputs sample flat-us \(abc\) then none/);
});

test("proof per sample — the test is proven when every declared sample is; meanwhile a draft that keeps what is proven", () => {
  const { proven: _p, ...rest } = edit({ inputs: DECL });
  const m: TestManifest = { ...rest, status: "draft" };
  const sha = manifestShaOf(m);
  const rec = (sample: string, script = "s1"): NonNullable<TestManifest["proven"]> => ({ runs: [`${sample}-1`, `${sample}-2`], scriptSha: script, manifestSha: sha, verdict: "PASS", org: "sandbox-a", persona: "operator", inputs: { sample, sha: `v-${sample}` } });
  assert.deepEqual(declaredSamples(m), ["flat-us", "flat-ca"]);
  assert.deepEqual(declaredSamples(BASE), []);
  assert.deepEqual(samplesStanding(m, "s1"), { proven: [], missing: ["flat-us", "flat-ca"] });

  const one: TestManifest = { ...m, ...withSampleProof(m, "flat-ca", rec("flat-ca"), "s1") };
  assert.equal(one.status, "draft", "one of two samples");
  assert.deepEqual(Object.keys(one.proven!.samples!), ["flat-ca"]);
  assert.equal(one.proven!.runs[0], "flat-ca-1", "the top-level record is a whole record (of the first proven sample)");
  assert.deepEqual(samplesStanding(one, "s1"), { proven: ["flat-ca"], missing: ["flat-us"] });
  assert.equal(sampleManifest(one, "flat-ca").status, "proven");
  assert.equal(sampleManifest(one, "flat-ca").proven!.inputs!.sample, "flat-ca");
  assert.equal(sampleManifest(one, "flat-us").status, "draft");
  assert.equal(sampleManifest(one, "flat-us").proven, undefined);

  const both: TestManifest = { ...one, ...withSampleProof(one, "flat-us", rec("flat-us"), "s1") };
  assert.equal(both.status, "proven");
  assert.equal(both.proven!.runs[0], "flat-us-1", "the first declared sample stands for the whole");
  assert.equal(both.proven!.samples!["flat-us"]!.samples, undefined, "a sample's record holds no samples of its own");
  assert.equal(changedSinceProven(both, "s1"), false);
  assert.equal(changedSinceProven(both, "s2"), true);

  // A sample proven again on another script drops the records made on the old one.
  const moved: TestManifest = { ...both, ...withSampleProof(both, "flat-us", rec("flat-us", "s2"), "s2") };
  assert.equal(moved.status, "draft");
  assert.deepEqual(Object.keys(moved.proven!.samples!), ["flat-us"]);

  // A failed replay of one sample drops that sample only.
  const failed: TestManifest = { ...both, ...withoutSampleProof(both, "flat-ca", "s1") };
  assert.equal(failed.status, "draft");
  assert.deepEqual(Object.keys(failed.proven!.samples!), ["flat-us"]);
  assert.deepEqual(withoutSampleProof(failed, "flat-us", "s1"), { status: "draft" });
});
