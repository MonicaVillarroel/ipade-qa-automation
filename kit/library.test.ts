// Unit tests of the library's "last run" (2026-12-03): the newest run is kept per test AND context, the list shows the
// default context's, and a newer run elsewhere is said beside it. Temporary report folders; no org.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { codeStanding, contextWords, lastInContext, lastRuns, proofStanding } from "./library";
import type { TestManifest } from "./manifest";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function reports(): string {
  const d = mkdtempSync(join(tmpdir(), "kit-library-"));
  dirs.push(d);
  return d;
}

/** A run folder with its report.json; `done` adds a steps.jsonl whose last line is the run's done line. */
function run(dir: string, runId: string, r: Record<string, unknown>, done?: Record<string, unknown>): void {
  mkdirSync(join(dir, runId), { recursive: true });
  writeFileSync(join(dir, runId, "report.json"), JSON.stringify({ test: { id: "T-1" }, verdictKit: "PASS", startedAt: 1, ...r }));
  if (done) writeFileSync(join(dir, runId, "steps.jsonl"), [JSON.stringify({ ev: "start" }), JSON.stringify({ ev: "done", ...done })].join("\n") + "\n");
}

const M: Pick<TestManifest, "orgs" | "persona" | "params"> = { orgs: ["qa", "dev"] };
const ctx = (org: string, persona = "operator", params: Record<string, string> = {}) => ({ context: { org, orgId: "00D1", persona, params } });

test("a newer run on another org does not replace the default org's run; it is said beside it", () => {
  const d = reports();
  run(d, "20261203-0900-aaaa", { verdictKit: "PASS", ...ctx("qa") });
  run(d, "20261203-1000-bbbb", { verdictKit: "FAIL", ...ctx("dev") });
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261203-0900-aaaa");
  assert.equal(seen.last?.verdict, "PASS");
  assert.deepEqual(seen.elsewhere, [{ context: "on dev", verdict: "FAIL", runId: "20261203-1000-bbbb" }]);
  assert.equal(seen.note, "also run on dev: FAIL 20261203-1000-bbbb");
});

test("a newer run as a persona does not replace the operator's run", () => {
  const d = reports();
  run(d, "20261203-0900-aaaa", ctx("qa"));
  run(d, "20261203-1000-bbbb", { verdictKit: "INFO", ...ctx("qa", "salesRep") });
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261203-0900-aaaa");
  assert.equal(seen.note, "also run as salesRep: INFO 20261203-1000-bbbb");
});

test("a run elsewhere OLDER than the default's newest run is not mentioned", () => {
  const d = reports();
  run(d, "20261203-0800-aaaa", ctx("dev"));
  run(d, "20261203-0900-bbbb", ctx("qa"));
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261203-0900-bbbb");
  assert.deepEqual(seen.elsewhere, []);
  assert.equal(seen.note, "");
});

test("only runs elsewhere: no default run, and each other context's newest is said, newest first", () => {
  const d = reports();
  run(d, "20261203-0800-aaaa", ctx("dev"));
  run(d, "20261203-0900-bbbb", ctx("dev"));
  run(d, "20261203-1000-cccc", ctx("qa", "dealDesk"));
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last, null);
  assert.deepEqual(seen.elsewhere.map((e) => e.runId), ["20261203-1000-cccc", "20261203-0900-bbbb"]);
});

test("a test whose own persona is a seller: its default context is that persona, and the operator is 'elsewhere'", () => {
  const d = reports();
  const m = { ...M, persona: "salesRep" };
  run(d, "20261203-0900-aaaa", ctx("qa", "salesRep"));
  run(d, "20261203-1000-bbbb", ctx("qa", "operator"));
  const seen = lastInContext(m, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261203-0900-aaaa");
  assert.equal(seen.note, "also run as operator: PASS 20261203-1000-bbbb");
});

test("parameters count only when the manifest declares them; their defaults are the default context", () => {
  const d = reports();
  const m = { ...M, params: { currency: ["USD", "CAD"] } };
  run(d, "20261203-0900-aaaa", ctx("qa", "operator", { currency: "USD" }));
  run(d, "20261203-1000-bbbb", ctx("qa", "operator", { currency: "CAD" }));
  const seen = lastInContext(m, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261203-0900-aaaa");
  assert.equal(seen.note, "also run with currency=CAD: PASS 20261203-1000-bbbb");
  // Without declared parameters, a run's params (always {} then) never make a context of their own.
  assert.equal(contextWords(M, { org: "qa", persona: "operator", params: { x: "1" } }), "");
});

test("an old run folder with no context fields counts as the default context", () => {
  const d = reports();
  run(d, "20261101-0900-aaaa", { verdictKit: "FAIL" });
  run(d, "20261102-0900-bbbb", { verdictKit: "PASS", org: "qa" });
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261102-0900-bbbb");
  assert.equal(seen.note, "");
});

test("an old run folder that records its org alone counts by that org", () => {
  const d = reports();
  run(d, "20261101-0900-aaaa", { org: "qa" });
  run(d, "20261102-0900-bbbb", { org: "dev", verdictKit: "INFO" });
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261101-0900-aaaa");
  assert.equal(seen.note, "also run on dev: INFO 20261102-0900-bbbb");
});

test("a run whose report.json lacks the context reads the persona from its done line", () => {
  const d = reports();
  run(d, "20261203-0900-aaaa", { org: "qa" });
  run(d, "20261203-1000-bbbb", { org: "qa" }, { org: "qa", persona: "salesRep", params: {} });
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261203-0900-aaaa");
  assert.equal(seen.note, "also run as salesRep: PASS 20261203-1000-bbbb");
});

test("a run made for another purpose, and a stopped run, are read as before", () => {
  const d = reports();
  run(d, "20261203-0900-aaaa", { ...ctx("qa"), stopped: { step: 2 } });
  run(d, "20261203-1000-bbbb", { ...ctx("qa"), purpose: "smoke" });
  const seen = lastInContext(M, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261203-0900-aaaa");
  assert.equal(seen.last?.verdict, "STOPPED");
});

test("a reports folder that does not exist gives no runs", () => {
  assert.equal(lastRuns(join(reports(), "missing")).size, 0);
});

test("codeStanding: proven on the current code, proven earlier and confirmed on it, proven earlier and not confirmed", () => {
  const confirmed = { run: "r3", at: "2026-12-03T12:00:00.000Z", kit: "k2" };
  assert.deepEqual(codeStanding({ kit: "k2" }, "k2"), { current: true, confirmedOn: "" });
  assert.deepEqual(codeStanding({ kit: "k1", confirmed }, "k2"), { current: true, confirmedOn: "2026-12-03" });
  assert.deepEqual(codeStanding({ kit: "k1", confirmed }, "k3"), { current: false, confirmedOn: "" });
  assert.deepEqual(codeStanding({ kit: "k1" }, "k2"), { current: false, confirmedOn: "" });
  // Proved on the current code and confirmed on it too: plain "proven".
  assert.deepEqual(codeStanding({ kit: "k2", confirmed }, "k2"), { current: true, confirmedOn: "" });
  // A proof that recorded no code fingerprint counts as current, as before.
  assert.deepEqual(codeStanding({}, "k2"), { current: true, confirmedOn: "" });
});

// ── inputs (2026-12-04, docs/REDESIGN.md §11.2) ──

const MI = { orgs: ["qa"], inputs: { samples: [{ id: "flat-us" }, { id: "flat-ca" }] } } as unknown as Parameters<typeof contextWords>[0];
const withInputs = (sample: string | null) => ({ context: { org: "qa", orgId: "00D1", persona: "operator", params: {}, inputs: { sample, sha: "abc" } } });

test("inputs — the first sample is the default context; another sample, or values of one's own, are said and never the last result there", () => {
  assert.equal(contextWords(MI, { org: "qa", inputs: { sample: "flat-us", sha: "abc" } }), "");
  assert.equal(contextWords(MI, { org: "qa", inputs: { sample: "flat-ca", sha: "abc" } }), "with sample flat-ca");
  assert.equal(contextWords(MI, { org: "qa", inputs: { sample: null, sha: "abc" } }), "with own values (abc)");
  const d = reports();
  run(d, "20261204-0900-aaaa", { verdictKit: "PASS", ...withInputs("flat-us") });
  run(d, "20261204-1000-bbbb", { verdictKit: "FAIL", ...withInputs(null) });
  const seen = lastInContext(MI, lastRuns(d).get("T-1")!);
  assert.equal(seen.last?.runId, "20261204-0900-aaaa");
  assert.deepEqual(seen.elsewhere.map((e) => e.context), ["with own values (abc)"]);
});

test("inputs — a run that records none is read as before, also for a test that declares inputs (a run made before them)", () => {
  assert.equal(contextWords(M, { org: "qa" }), "");
  assert.equal(contextWords(MI, { org: "qa" }), "");
});

test("proof standing per sample — current only when every sample's proof is; the day is the latest confirmation", () => {
  assert.deepEqual(proofStanding({ runs: [], scriptSha: "s", kit: "k2" }, "k2"), { current: true, confirmedOn: "" }, "no samples: codeStanding");
  const samples = {
    a: { runs: [], scriptSha: "s", kit: "k1", confirmed: { run: "r", at: "2026-12-05T10:00:00Z", kit: "k2" } },
    b: { runs: [], scriptSha: "s", kit: "k2" },
  };
  assert.deepEqual(proofStanding({ runs: [], scriptSha: "s", kit: "k2", samples }, "k2"), { current: true, confirmedOn: "2026-12-05" });
  assert.equal(proofStanding({ runs: [], scriptSha: "s", kit: "k2", samples: { ...samples, b: { runs: [], scriptSha: "s", kit: "k1" } } }, "k2").current, false);
});

// The code fingerprint itself (one per test, from 2026-12-03) is tested in kit/deps.test.ts.

