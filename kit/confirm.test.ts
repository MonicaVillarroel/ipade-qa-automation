// Unit tests of `test:confirm`'s decisions (kit/confirm.ts), without an org: whether a confirmation may run, and what
// one replay says about the proof.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  acDiff,
  askedContext,
  checkRowDiff,
  confirmedRecord,
  confirmPreflight,
  defaultParams,
  exitMeaning,
  judgeConfirm,
  paramsOfFlags,
  replayFlags,
  replayUnclean,
  resultSigOf,
  sameJudgement,
  stableText,
  VERDICT_EXIT,
  type AskedContext,
  type ProofFacts,
  type ResultRow,
} from "./confirm";
import { acVerdictsOf, exitCodeOf, STOPPED_EXIT, verdictOf } from "./run";
import type { TestDone } from "./library";
import { manifestShaOf, type TestManifest } from "./manifest";

const SHA = "aaaaaaaaaaaaaaaa";
const RSIG = "v1:1111111111111111";

/** A proof made on 2026-12-03 or later: it holds its result signature. */
function proven(over: Partial<NonNullable<TestManifest["proven"]>> = {}, m: Partial<TestManifest> = {}): TestManifest {
  const base: TestManifest = { id: "T-1", kind: "story", title: "t", source: "s", orgs: ["qa"], door: "ui", writes: ["Quote"], covers: ["x"], status: "proven", ...m };
  base.proven = { runs: ["r1", "r2"], scriptSha: SHA, verdict: "PASS", kit: "k-old", manifestSha: manifestShaOf(base), org: "qa", orgId: "00D1", persona: "operator", params: {}, checks: [5, 5], checksSig: "sig-1", resultSig: RSIG, acs: { AC1: "PASS" }, ...over };
  return base;
}
/** A proof made before the result signature: checks signature only, criteria verdicts in its run folder. */
function legacy(over: Partial<NonNullable<TestManifest["proven"]>> = {}): TestManifest {
  const m = proven(over);
  delete m.proven!.resultSig;
  delete m.proven!.acs;
  return m;
}
const ASKED: AskedContext = { org: "qa", persona: "operator", params: {} };
const noReport = () => undefined;
const report = (acs: Record<string, string> = { AC1: "PASS" }) => () => ({ checksSig: "sig-1", verdictKit: "PASS", acs });

function done(over: Partial<TestDone> = {}): TestDone {
  return { runId: "r3", verdict: "PASS", counts: { passed: 5, failed: 0, skipped: 0 }, report: "/x/r3/report.html", cleanup: "deleted 4 record(s) by ledger Id", scriptSha: SHA, checksSig: "sig-1", resultSig: RSIG, acs: { AC1: "PASS" }, stopped: null, stoppedBy: null, undeclaredWrites: [], org: "qa", orgId: "00D1", persona: "operator", params: {}, ...over };
}
const facts = (m: TestManifest, read: () => ReturnType<ReturnType<typeof report>> | undefined = noReport): ProofFacts => {
  const r = confirmPreflight(m, SHA, ASKED, read);
  assert.ok("facts" in r, JSON.stringify(r));
  return r.facts;
};

test("unchanged script and the same result signature: confirmed", () => {
  const f = facts(proven());
  assert.equal(f.by, "result");
  assert.deepEqual(judgeConfirm(f, done(), 0, SHA), { kind: "confirmed" });
});

test("a FAIL verdict proven as FAIL is confirmed when it is judged the same way (exit 1 of the script is its verdict)", () => {
  const m = proven({ verdict: "FAIL" });
  assert.deepEqual(judgeConfirm(facts(m), done({ verdict: "FAIL" }), 1, SHA), { kind: "confirmed" });
});

test("a different result signature: not confirmed, the two signatures are given", () => {
  const o = judgeConfirm(facts(proven()), done({ resultSig: "v1:2222222222222222" }), 0, SHA);
  assert.ok(o.kind === "differs" && o.by === "result" && o.sigThen === RSIG && o.sigNow === "v1:2222222222222222", JSON.stringify(o));
});

test("the same checks signature with another result signature is NOT confirmed (the reviewer's case: AC1 PASS then INFO)", () => {
  const o = judgeConfirm(facts(proven()), done({ checksSig: "sig-1", resultSig: "v1:3333333333333333", acs: { AC1: "INFO" } }), 0, SHA);
  assert.equal(o.kind, "differs");
});

test("a different verdict: not confirmed, verdict then and now", () => {
  const o = judgeConfirm(facts(proven()), done({ verdict: "FAIL" }), 1, SHA);
  assert.ok(o.kind === "differs" && o.verdictThen === "PASS" && o.verdictNow === "FAIL");
});

test("a replay with no result signature cannot be compared with a proof that holds one", () => {
  const d = done();
  delete d.resultSig;
  const o = judgeConfirm(facts(proven()), d, 0, SHA);
  assert.ok(o.kind === "unclean" && /no result signature/.test(o.why));
});

test("a replay stopped by a failed step exits as the runner does and says nothing about the proof", () => {
  const o = judgeConfirm(facts(proven()), done({ stopped: "locator timed out", verdict: "INFO" }), 3, SHA);
  assert.ok(o.kind === "unclean" && o.exit === 3, JSON.stringify(o));
});

test("a replay whose cleanup did not finish is not a confirmation, and keeps exit 4", () => {
  const o = judgeConfirm(facts(proven()), done({ cleanup: "INCOMPLETE — look for …" }), 4, SHA);
  assert.ok(o.kind === "unclean" && o.exit === 4);
});

test("a replay on another org Id (a refreshed sandbox) is not a confirmation", () => {
  const o = judgeConfirm(facts(proven()), done({ orgId: "00D2" }), 0, SHA);
  assert.ok(o.kind === "unclean" && /org Id/.test(o.why));
});

test("a changed script is refused before any run", () => {
  const r = confirmPreflight(proven(), "bbbbbbbbbbbbbbbb", ASKED, noReport);
  assert.ok("refuse" in r && /changed since its proof/.test(r.refuse) && /npm run test:prove -- T-1/.test(r.refuse));
});

test("a changed manifest (what it makes a run do) is refused like a changed script", () => {
  const m = proven();
  m.writes = ["Quote", "Account"];
  const r = confirmPreflight(m, SHA, ASKED, noReport);
  assert.ok("refuse" in r && /changed since its proof/.test(r.refuse));
});

test("a proof without the manifest's fingerprint is refused: a full proof is needed once (the list still counts it unchanged)", () => {
  const m = proven();
  delete m.proven!.manifestSha;
  m.writes = ["Quote", "Account"]; // a change nobody could see
  const r = confirmPreflight(m, SHA, ASKED, noReport);
  assert.ok("refuse" in r && /test\.json fingerprint/.test(r.refuse) && /full proof is needed once/.test(r.refuse), JSON.stringify(r));
});

test("a draft is refused: there is no proof to confirm", () => {
  const m = proven();
  m.status = "draft";
  const r = confirmPreflight(m, SHA, ASKED, noReport);
  assert.ok("refuse" in r && /not proven/.test(r.refuse));
});

test("another org, another persona or other parameters than the proof's are refused", () => {
  for (const asked of [{ ...ASKED, org: "dev" }, { ...ASKED, persona: "salesRep" }]) {
    const r = confirmPreflight(proven(), SHA, asked, noReport);
    assert.ok("refuse" in r && /proof's own context/.test(r.refuse) && /Leave out --org, --persona and --param/.test(r.refuse), JSON.stringify(r));
  }
  const m = proven({ params: { currency: "CAD" } }, { params: { currency: ["USD", "CAD"] } });
  m.proven!.manifestSha = manifestShaOf(m);
  const r = confirmPreflight(m, SHA, { ...ASKED, params: defaultParams(m) }, noReport);
  assert.ok("refuse" in r && /parameters/.test(r.refuse));
});

test("a proof that did not record its context is refused", () => {
  const m = proven();
  delete m.proven!.org;
  delete m.proven!.persona;
  const r = confirmPreflight(m, SHA, ASKED, noReport);
  assert.ok("refuse" in r && /does not record the org/.test(r.refuse));
});

// ── The context is the proof's own (2026-12-03) ──

test("with no flags, the context is the proof's record: org, persona and non-default parameters", () => {
  const m = proven({ org: "dev", persona: "salesRep", params: { currency: "CAD" } }, { orgs: ["qa", "dev"], params: { currency: ["USD", "CAD"] } });
  m.proven!.manifestSha = manifestShaOf(m);
  const asked = askedContext(m, {});
  assert.deepEqual(asked, { org: "dev", persona: "salesRep", params: { currency: "CAD" } });
  const r = confirmPreflight(m, SHA, asked, noReport);
  assert.ok("facts" in r, JSON.stringify(r));
  // The script is started with the record's context, the way `test()` in kit/run.ts reads flags.
  assert.deepEqual(replayFlags(asked), ["--org", "dev", "--persona", "salesRep", "--param", "currency=CAD"]);
});

test("a flag equal to the record is accepted; one that differs is refused", () => {
  const m = proven({ params: { currency: "CAD" } }, { params: { currency: ["USD", "CAD"] } });
  m.proven!.manifestSha = manifestShaOf(m);
  assert.ok("facts" in confirmPreflight(m, SHA, askedContext(m, { params: { currency: "CAD" } }), noReport));
  assert.ok("refuse" in confirmPreflight(m, SHA, askedContext(m, { params: { currency: "USD" } }), noReport));
  assert.ok("refuse" in confirmPreflight(m, SHA, askedContext(m, { org: "dev" }), noReport));
  // "operator" as a flag is the connected user, as the run reads it.
  assert.equal(askedContext(m, { persona: "operator" }).persona, "operator");
});

test("the operator is passed as --persona operator: a persona test proved as the operator replays as the operator", () => {
  const m = proven({ persona: "operator" }, { persona: "salesRep" });
  m.proven!.manifestSha = manifestShaOf(m);
  const asked = askedContext(m, {});
  assert.equal(asked.persona, "operator");
  assert.deepEqual(replayFlags(asked), ["--org", "qa", "--persona", "operator"]);
});

test("--param flags are read in both spellings, repeatable; none gives undefined; one without = throws", () => {
  assert.deepEqual(paramsOfFlags(["--org", "qa", "--param", "currency=CAD", "--param=size=2"]), { currency: "CAD", size: "2" });
  assert.equal(paramsOfFlags(["--org", "qa"]), undefined);
  assert.throws(() => paramsOfFlags(["--param", "currency"]), /--param <name>=<value>/);
});

// ── A proof made before the result signature (2026-12-03) ──

test("a legacy proof is compared on its checks signature, verdict and per-criterion verdicts read from its proving run", () => {
  const asked: string[] = [];
  const r = confirmPreflight(legacy(), SHA, ASKED, (run) => (asked.push(run), { checksSig: "sig-old", verdictKit: "PASS", acs: { AC1: "PASS" } }));
  assert.deepEqual(asked, ["r2"]);
  assert.ok("facts" in r && r.facts.by === "legacy" && r.facts.checksSig === "sig-1" && r.facts.readFrom === "r2" && r.facts.acs?.["AC1"] === "PASS", JSON.stringify(r));
});

test("a legacy proof whose criteria verdicts cannot be had is refused: a full proof is needed once", () => {
  for (const read of [noReport, () => ({ checksSig: "sig-1", verdictKit: "PASS" })]) {
    const r = confirmPreflight(legacy(), SHA, ASKED, read);
    assert.ok("refuse" in r && /verdict of each criterion/.test(r.refuse) && /full proof is needed once/.test(r.refuse), JSON.stringify(r));
  }
});

test("a legacy proof with no checks signature and no run folder here is refused", () => {
  const m = legacy();
  delete m.proven!.checksSig;
  const r = confirmPreflight(m, SHA, ASKED, noReport);
  assert.ok("refuse" in r && /checks signature/.test(r.refuse) && /full proof is needed once/.test(r.refuse), JSON.stringify(r));
});

test("legacy: the same checks signature and verdict but a criterion that moved from PASS to INFO is not confirmed", () => {
  const f = facts(legacy(), report());
  const o = judgeConfirm(f, done({ acs: { AC1: "INFO" } }), 0, SHA);
  assert.ok(o.kind === "differs" && o.by === "legacy" && o.acsThen?.["AC1"] === "PASS" && o.acsNow["AC1"] === "INFO", JSON.stringify(o));
  assert.deepEqual(acDiff(o.kind === "differs" ? o.acsThen! : {}, o.kind === "differs" ? o.acsNow : {}), ["AC1: PASS then INFO"]);
});

test("legacy: the same checks signature, verdict and criteria is confirmed, and the record then holds the result signature", () => {
  const m = legacy();
  delete m.proven!.checksSig;
  delete m.proven!.verdict;
  const f = facts(m, report());
  const d = done({ resultSig: "v1:4444444444444444" });
  assert.deepEqual(judgeConfirm(f, d, 0, SHA), { kind: "confirmed" });
  const c = confirmedRecord(m.proven!, { run: "r3", at: "2026-12-03T12:00:00.000Z", kit: "k-new", resultSig: d.resultSig! }, f);
  assert.equal(c.checksSig, "sig-1");
  assert.equal(c.verdict, "PASS");
  assert.deepEqual(c.acs, { AC1: "PASS" });
  assert.equal(c.resultSig, "v1:4444444444444444");
  assert.equal(c.resultSigFrom, "r3");
  assert.deepEqual(c.confirmed, { run: "r3", at: "2026-12-03T12:00:00.000Z", kit: "k-new", by: "legacy" });
  // The next confirmation compares the result signature, exactly, and needs no run folder.
  const next = confirmPreflight({ ...m, proven: c }, SHA, ASKED, noReport);
  assert.ok("facts" in next && next.facts.by === "result" && next.facts.resultSig === "v1:4444444444444444" && next.facts.readFrom === undefined, JSON.stringify(next));
});

// ── The proof stays as it was made; the confirmation is recorded beside it (2026-12-03) ──

test("the confirmed record keeps the proof's runs, kit, script fingerprint and signatures, and adds confirmed", () => {
  const p = proven().proven!;
  const c = confirmedRecord(p, { run: "r3", at: "2026-12-03T12:00:00.000Z", kit: "k-new", resultSig: "v1:other" }, { by: "result", verdict: "FAIL", checksSig: "other" });
  assert.deepEqual(c, { ...p, confirmed: { run: "r3", at: "2026-12-03T12:00:00.000Z", kit: "k-new", by: "result" } });
  assert.equal(c.kit, "k-old");
  assert.deepEqual(c.runs, ["r1", "r2"]);
});

test("a later confirmation replaces the earlier one; the proof still does not move", () => {
  const p = proven().proven!;
  const once = confirmedRecord(p, { run: "r3", at: "2026-12-03T12:00:00.000Z", kit: "k-2" }, { by: "result", verdict: "PASS" });
  const twice = confirmedRecord(once, { run: "r4", at: "2026-12-04T12:00:00.000Z", kit: "k-3" }, { by: "result", verdict: "PASS" });
  assert.equal(twice.confirmed.run, "r4");
  assert.equal(twice.kit, "k-old");
});

// ── Two replays of a proof ──

test("prove: two replays agree on the result signature when both carry it, else on the checks signature", () => {
  assert.ok(sameJudgement(done(), done()));
  assert.ok(!sameJudgement(done(), done({ resultSig: "v1:x" })));
  assert.ok(!sameJudgement(done(), done({ verdict: "FAIL" })));
  const old = done();
  delete old.resultSig;
  assert.ok(sameJudgement(old, { ...old }));
  assert.ok(!sameJudgement(old, { ...old, checksSig: "sig-2" }));
});

test("row diff names the rows whose status moved, and rows present once", () => {
  const then = [{ field: "a", status: "PASS" }, { field: "b", status: "PASS" }, { field: "gone", status: "INFO" }];
  const now = [{ field: "a", status: "PASS" }, { field: "b", status: "FAIL" }, { field: "new", status: "PASS" }];
  assert.deepEqual(checkRowDiff(then, now).sort(), ["b: PASS then FAIL", "gone: INFO then absent", "new: absent then PASS"]);
});

// ── The result signature (2026-12-03) ──

const ROWS: ResultRow[] = [
  { group: "AC1 · read the rules", field: "Rule records by Seller", ac: "AC1", status: "PASS" },
  { group: "The quotes", field: "USD: the quote is in the right price book", status: "PASS" },
  { group: "Findings", field: "A thing to know", status: "INFO" },
  { group: "Not run", field: "The same as a seller", missing: true, status: "INFO" },
];
/** The signature as `finish()` in kit/run.ts makes it: criteria verdicts and the verdict from the rows themselves. */
const sigOf = (rows: ResultRow[]): string => resultSigOf(rows, acVerdictsOf(rows), verdictOf(rows.map((r) => r.status)));
const BASE = sigOf(ROWS);

test("the result signature is versioned and does not depend on the order of rows", () => {
  assert.match(BASE, /^v1:[0-9a-f]{16}$/);
  assert.equal(sigOf([...ROWS].reverse()), BASE);
});

test("the reviewer's case: an INFO row becoming a missing part of AC1 changes it (AC1 PASS then INFO, verdict still PASS)", () => {
  const moved = ROWS.map((r) => (r.field === "A thing to know" ? { ...r, ac: "AC1", missing: true } : r));
  assert.equal(acVerdictsOf(moved)["AC1"], "INFO");
  assert.equal(verdictOf(moved.map((r) => r.status)), "PASS");
  assert.notEqual(sigOf(moved), BASE);
});

test("a row's status, its criterion, its group or its missing state changes the result signature", () => {
  const change = (i: number, over: Partial<ResultRow>) => sigOf(ROWS.map((r, j) => (j === i ? { ...r, ...over } : r)));
  assert.notEqual(change(0, { status: "FAIL" }), BASE);
  assert.notEqual(change(1, { ac: "AC2" }), BASE);
  assert.notEqual(change(1, { group: "Other checks" }), BASE);
  assert.notEqual(change(2, { missing: true }), BASE);
});

test("a criterion's verdict or the overall verdict alone changes the result signature", () => {
  const acs = acVerdictsOf(ROWS);
  assert.notEqual(resultSigOf(ROWS, { ...acs, AC1: "INFO" }, "PASS"), resultSigOf(ROWS, acs, "PASS"));
  assert.notEqual(resultSigOf(ROWS, acs, "FAIL"), resultSigOf(ROWS, acs, "PASS"));
});

/** A record Id of 18 characters with its checksum, as the platform makes it from the first 15. */
function id18(id15: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
  let s = "";
  for (let c = 0; c < 3; c++) {
    let bits = 0;
    for (let i = 0; i < 5; i++) if (/[A-Z]/.test(id15[c * 5 + i]!)) bits |= 1 << i;
    s += alphabet[bits];
  }
  return id15 + s;
}

test("what varies between runs does not change it: a record Id, a run tag, a quote number, a date, a record chosen by query in the step's name", () => {
  const a = sigOf([...ROWS, { group: 'open the account "Acme_460b93_USD" and read its heading · UI', field: `Quote ${id18("0Q0Hn000002AbCd")} is in price book 01sHn0000001AbC`, status: "PASS" }]);
  const b = sigOf([...ROWS, { group: 'open the account "Other Co" and read its heading · UI', field: `Quote ${id18("0Q0Hn000009ZyXw")} is in price book 01sHn0000002XyZ`, status: "PASS" }]);
  assert.equal(a, b);
  assert.equal(stableText("Acme_460b93_USD quote 00012345 of 2026-12-03T10:15:00Z, run 20261203-180304-ad7a31, total $1,234.50"), "Acme_<tag>_USD quote <n> of <date>, run <run>, total <amount>");
  // A name with no varying part stays as it is.
  assert.equal(stableText('USD: "Promotion A - 2 Months" is applied'), 'USD: "Promotion A - 2 Months" is applied');
});

test("a product or promotion code is a stable name and is not masked: rows of two products stay two", () => {
  for (const code of ["ABC-201190 is added to the quote", "ABC-1000110 quantity on the line", "Second Free (PR00050xDEALx50PCT)"]) assert.equal(stableText(code), code);
  // 18 characters without a valid checksum is not a record Id.
  assert.equal(stableText("0Q0Hn000002AbCdXXX"), "0Q0Hn000002AbCdXXX");
  assert.equal(stableText(id18("0Q0Hn000002AbCd")), "<id>");
  const two = (x: string, y: string) => sigOf([...ROWS, { group: "g", field: "ABC-201190 is added", status: x }, { group: "g", field: "ABC-591831 is added", status: y }]);
  assert.notEqual(two("PASS", "FAIL"), two("FAIL", "PASS"));
});

// ── The replay's exit code is part of "clean" (2026-12-03) ──

test("a clean done line followed by exit 4 (records not all deleted) is not clean, and the code is named", () => {
  const o = judgeConfirm(facts(proven()), done(), 4, SHA);
  assert.ok(o.kind === "unclean" && o.exit === 4 && /code 4 \(the records it made were not all deleted\)/.test(o.why), JSON.stringify(o));
});

test("exit 130 or 143 after a clean done line (stopped) is not clean, and keeps its code", () => {
  for (const [code, sig] of [[130, "SIGINT"], [143, "SIGTERM"]] as const) {
    const o = judgeConfirm(facts(proven()), done(), code, SHA);
    assert.ok(o.kind === "unclean" && o.exit === code && o.why.includes(sig), JSON.stringify(o));
  }
});

test("exit 2 (could not run) or a crash code after a clean done line is not clean", () => {
  const two = judgeConfirm(facts(proven()), done(), 2, SHA);
  assert.ok(two.kind === "unclean" && two.exit === 2 && /could not run/.test(two.why));
  const crash = judgeConfirm(facts(proven()), done(), 137, SHA);
  assert.ok(crash.kind === "unclean" && crash.exit === 137 && /crashed or was killed/.test(crash.why));
});

test("a verdict code that disagrees with the done line's verdict is not clean", () => {
  const o = judgeConfirm(facts(proven()), done({ verdict: "PASS" }), 1, SHA);
  assert.ok(o.kind === "unclean" && o.exit === 1 && /verdict PASS, whose code is 0/.test(o.why), JSON.stringify(o));
  assert.ok(replayUnclean(done({ verdict: "INFO" }), 0, SHA));
});

test("the three verdict codes with their own verdicts are clean replays", () => {
  assert.equal(replayUnclean(done({ verdict: "PASS" }), 0, SHA), null);
  assert.equal(replayUnclean(done({ verdict: "FAIL" }), 1, SHA), null);
  assert.equal(replayUnclean(done({ verdict: "INFO" }), 3, SHA), null);
});

test("no done line: not clean, and the exit code is said", () => {
  const u = replayUnclean(null, 143, SHA);
  assert.ok(u && u.exit === 143 && /did not get to its end \(exit code 143/.test(u.why));
});

test("exitMeaning and VERDICT_EXIT agree with the run's own exit codes (kit/run.ts)", () => {
  assert.equal(exitCodeOf("PASS", "deleted 1 record(s) by ledger Id"), VERDICT_EXIT["PASS"]);
  assert.equal(exitCodeOf("FAIL", "nothing was created"), VERDICT_EXIT["FAIL"]);
  assert.equal(exitCodeOf("INFO", "nothing was created"), VERDICT_EXIT["INFO"]);
  assert.match(exitMeaning(exitCodeOf("PASS", "INCOMPLETE — x")), /not all deleted/);
  for (const [sig, code] of Object.entries(STOPPED_EXIT)) assert.ok(exitMeaning(code).includes(sig), `${code} → ${exitMeaning(code)}`);
});

// ── a sample's proof (2026-12-04, docs/REDESIGN.md §11.4a) ──

test("a test without inputs: the asked context and the replay's flags are the ones of before (no --sample)", () => {
  const asked = askedContext(proven(), {});
  assert.deepEqual(asked, { org: "qa", persona: "operator", params: {} });
  assert.deepEqual(replayFlags(asked), ["--org", "qa", "--persona", "operator"]);
});

test("a sample's proof is replayed with its sample; another sample asked is refused; the replay must carry the same inputs", () => {
  const i = { sample: "flat-ca", sha: "v1" };
  const m = proven({ inputs: i });
  const asked = askedContext(m, {});
  assert.equal(asked.sample, "flat-ca");
  assert.deepEqual(replayFlags(asked).slice(-2), ["--sample", "flat-ca"]);
  const r = confirmPreflight(m, SHA, asked);
  assert.ok("facts" in r);
  assert.deepEqual(r.facts.context.inputs, i);
  assert.equal(judgeConfirm(r.facts, done({ inputs: i }), 0, SHA).kind, "confirmed");
  const other = judgeConfirm(r.facts, done({ inputs: { sample: "flat-ca", sha: "v2" } }), 0, SHA);
  assert.equal(other.kind, "unclean");
  assert.match((other as { why: string }).why, /inputs sample flat-ca \(v1\) then sample flat-ca \(v2\)/);
  const wrong = confirmPreflight(m, SHA, askedContext(m, { sample: "flat-us" }));
  assert.ok("refuse" in wrong && /sample flat-us asked, the proof was made with sample flat-ca/.test(wrong.refuse));
});
