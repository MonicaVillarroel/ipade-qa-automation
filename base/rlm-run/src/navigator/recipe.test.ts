import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type BrowserDriver, type Recipe, type RecipeEntry, type RecipeReplay } from "@rlm/contracts";
import type { BudgetedStepFailure } from "./navigator";
import {
  RecipeRefusedError,
  acceptanceOf,
  deriveCandidate,
  entriesHash,
  promote,
  readAcceptedRecipe,
  readCandidate,
  readReplays,
  recordReplay,
  runOwnedValueIn,
  writeAcceptedRecipe,
  writeCandidate,
  type AnsweredPause,
} from "./recipe";
import { openNavigatorRun } from "./run";
import { sendCommand } from "./channel";

const ENTRY: RecipeEntry = { step: "quote.totals", phase: "verify", answer: "retry" };
const OTHER: RecipeEntry = { step: "quote.totals", phase: "verify", waitFor: { look: "pageSays", text: "Total" }, answer: "retry" };
const RETRY: AnsweredPause = { step: "quote.totals", phase: "verify", answer: "retry" };

const derive = (over: Partial<Parameters<typeof deriveCandidate>[0]> = {}): Recipe =>
  deriveCandidate({ org: "org-a", scenario: "probe", runId: "run-1", verdict: "PASSED", pauses: [RETRY], runTokens: ["k7m2qd"], ...over });

const refused = (pattern: RegExp) => (e: unknown): boolean => {
  assert.ok(e instanceof RecipeRefusedError, `a refusal, got ${(e as Error).name}`);
  assert.match((e as Error).message, pattern);
  return true;
};

// ══ a candidate — only from a trip that passed, and never holding one run's values ══

test("derive — a passed trip's pauses become entries, with the condition that was waited for", () => {
  const recipe = derive({ pauses: [RETRY, { ...RETRY, step: "order.status", waitFor: { look: "isButtonVisible", text: "Activate" } }] });
  assert.deepEqual(recipe, {
    version: 1,
    org: "org-a",
    scenario: "probe",
    derivedFrom: "run-1",
    entries: [ENTRY, { step: "order.status", phase: "verify", waitFor: { look: "isButtonVisible", text: "Activate" }, answer: "retry" }],
  });
});

test("derive — refused for a trip that did not pass, that never paused, or that holds a pause not answered retry", () => {
  assert.throws(() => derive({ verdict: "FAILED" }), refused(/ended FAILED.*only from a trip that PASSED/));
  assert.throws(() => derive({ pauses: [] }), refused(/never paused/));
  assert.throws(() => derive({ pauses: [{ ...RETRY, answer: "fail" }] }), refused(/answered "fail"/));
  assert.throws(() => derive({ pauses: [{ ...RETRY, phase: "run" }] }), refused(/\(run\)/));
});

test("derive — a condition naming a value of that one run is refused, by name", () => {
  const withToken = { ...RETRY, waitFor: { look: "pageSays" as const, text: "Test_AR_UI_QO_ACC_1130_101500_k7m2qd" } };
  assert.throws(() => derive({ pauses: [withToken] }), refused(/names "k7m2qd", a value of that one run/));
  const withId = { ...RETRY, waitFor: { look: "pageSays" as const, text: "Quote 0Q0xx0000004CAbGAM saved" } };
  assert.throws(() => derive({ pauses: [withId] }), refused(/names "0Q0xx0000004CAbGAM"/));
  assert.equal(runOwnedValueIn("Recalculate totals", ["k7m2qd"]), null, "an ordinary caption is not a run's value");
});

test("derive — a condition that carries an authentication path is not written into a recipe", () => {
  const bad = { ...RETRY, waitFor: { look: "pageSays" as const, text: `/secur/${"front"}door.jsp?x=1` } };
  assert.throws(() => derive({ pauses: [bad] }), refused(/must not be stored/));
});

// ══ acceptance — arithmetic over replay records ══

const replay = (runId: string, at: string, over: Partial<RecipeReplay> = {}): RecipeReplay => ({
  runId,
  at,
  clean: true,
  exercised: true,
  entriesHash: entriesHash([ENTRY]),
  ...over,
});

test("acceptance — two clean, exercised replays of these entries, in two runs, in a row", () => {
  assert.equal(acceptanceOf([ENTRY], []).accepted, false);
  assert.deepEqual(acceptanceOf([ENTRY], [replay("r1", "2026-01-01T10:00:00Z")]).runs, ["r1"]);
  const two = acceptanceOf([ENTRY], [replay("r2", "2026-01-01T11:00:00Z"), replay("r1", "2026-01-01T10:00:00Z")]);
  assert.deepEqual(two, { entriesHash: entriesHash([ENTRY]), runs: ["r1", "r2"], accepted: true }, "ordered by time, not by the order they were listed in");
});

test("acceptance — a run that never paused does not count, and neither does one run counted twice", () => {
  const unexercised = [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z", { exercised: false })];
  assert.deepEqual(acceptanceOf([ENTRY], unexercised).runs, [], "the newest is not exercised — the row is broken there");
  const sameRun = [replay("r1", "2026-01-01T10:00:00Z"), replay("r1", "2026-01-01T11:00:00Z")];
  assert.equal(acceptanceOf([ENTRY], sameRun).accepted, false, "one run is one replay");
  const dirtyBetween = [
    replay("r1", "2026-01-01T10:00:00Z"),
    replay("r2", "2026-01-01T11:00:00Z", { clean: false }),
    replay("r3", "2026-01-01T12:00:00Z"),
  ];
  assert.deepEqual(acceptanceOf([ENTRY], dirtyBetween).runs, ["r3"], "in a row means in a row");
});

test("acceptance — replays of other entries prove nothing about these", () => {
  const ofOld = [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z")];
  assert.equal(acceptanceOf([ENTRY], ofOld).accepted, true);
  assert.deepEqual(acceptanceOf([OTHER], ofOld).runs, [], "changing an entry changes the hash and the count starts again");
  assert.notEqual(entriesHash([ENTRY]), entriesHash([OTHER]));
});

// ══ the files — one per writer ══

test("replay records — one file per run, written once, never over another", () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  const file = (run: string): string => join(dir, "replays", `${run}.json`);
  recordReplay(file("r1"), replay("r1", "2026-01-01T10:00:00Z"));
  recordReplay(file("r2"), replay("r2", "2026-01-01T10:00:00Z"));
  assert.throws(() => recordReplay(file("r1"), replay("r1", "2026-01-01T12:00:00Z", { clean: false })), refused(/already recorded for run r1/));
  const read = readReplays(join(dir, "replays"));
  assert.deepEqual(read.map((r) => [r.runId, r.clean]), [["r1", true], ["r2", true]], "the first record stands, and both are there");
  assert.deepEqual(readdirSync(join(dir, "replays")).filter((n) => !n.endsWith(".json")), [], "no temp file left behind");
});

test("replay records — a file that is not one stops the count instead of being skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  mkdirSync(join(dir, "replays"));
  writeFileSync(join(dir, "replays", "r1.json"), JSON.stringify({ runId: "r1" }));
  assert.throws(() => readReplays(join(dir, "replays")), refused(/not a replay record/));
});

test("candidate — a file that is there and is not a recipe throws; an absent one is null", () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  assert.equal(readCandidate(join(dir, "candidate.json")), null);
  writeFileSync(join(dir, "candidate.json"), JSON.stringify({ version: 1, entries: [{ step: "x", phase: "run", answer: "retry" }] }));
  assert.throws(() => readCandidate(join(dir, "candidate.json")), refused(/not a recipe this version reads/));
  writeFileSync(join(dir, "candidate.json"), JSON.stringify({ ...derive(), entries: [{ ...ENTRY, waitFor: { look: "clickButton", text: "Save" } }] }));
  assert.throws(() => readCandidate(join(dir, "candidate.json")), refused(/not a recipe/), "a condition that is not a look is not read as one");
});

// ══ promotion ══

test("promote — refused until the replays have earned it, then it carries the proof", () => {
  const candidate = derive();
  assert.throws(() => promote(null, []), refused(/no candidate to promote/));
  assert.throws(() => promote(candidate, [replay("r1", "2026-01-01T10:00:00Z")]), refused(/1 of 2 replays that count/));
  const accepted = promote(candidate, [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z")]);
  assert.deepEqual(accepted.accepted, { entriesHash: entriesHash([ENTRY]), replays: ["r1", "r2"] });
});

test("accepted recipe — entries edited after acceptance are not replayed as accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  const file = join(dir, "recipes", "org-a", "probe.json");
  const accepted = promote(derive(), [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z")]);
  writeAcceptedRecipe(file, accepted);
  assert.deepEqual(readAcceptedRecipe(file)?.accepted.replays, ["r1", "r2"]);
  writeFileSync(file, JSON.stringify({ ...accepted, entries: [OTHER] }));
  assert.throws(() => readAcceptedRecipe(file), refused(/changed after it was accepted/));
  writeFileSync(file, JSON.stringify(derive()));
  assert.throws(() => readAcceptedRecipe(file), refused(/no acceptance record/));
});

// ══ a navigator run from the door's side — and what happens when two of them overlap ══

function engagement(): { root: string; paths: ReturnType<typeof engagementPaths> } {
  const root = mkdtempSync(join(tmpdir(), "nav-eng-"));
  return { root, paths: engagementPaths(root) };
}

const browser = (): BrowserDriver =>
  ({ screenshot: async () => null, visibleText: async () => "Total", isButtonVisible: async () => true }) as unknown as BrowserDriver;

const failing = (): BudgetedStepFailure => ({
  step: { id: "5", key: "quote.totals", name: "Quote totals" },
  phase: "verify",
  retryable: true,
  failedChecks: [],
  attempt: 1,
  evidence: () => {},
});

/** A trip in which the one pause is answered `retry`. */
async function trip(paths: ReturnType<typeof engagementPaths>, runId: string, verdict = "PASSED", waitFor?: RecipeEntry["waitFor"]): Promise<string[]> {
  let sent = false;
  const run = openNavigatorRun({
    mode: "trip",
    paths,
    org: "org-a",
    scenario: "probe",
    runId,
    runTokens: [runId],
    waitMs: 60_000,
    log: () => {},
    sleep: async () => {
      if (sent) return;
      sent = true;
      sendCommand(paths.navDir(runId), { org: "org-a", runId, pause: 1, command: "retry", ...(waitFor ? { waitFor } : {}) });
    },
  });
  run.navigator.wrapDriver(browser());
  assert.equal(await run.navigator.onStepFailure(failing()), "retry");
  return run.finish(verdict);
}

const openReplay = (paths: ReturnType<typeof engagementPaths>, runId: string, at: number) =>
  openNavigatorRun({ mode: "replay", paths, org: "org-a", scenario: "probe", runId, runTokens: [runId], waitMs: 1000, log: () => {}, now: () => at });

async function replayOnce(paths: ReturnType<typeof engagementPaths>, runId: string, at: number, pauses = 1): Promise<string[]> {
  const run = openReplay(paths, runId, at);
  run.navigator.wrapDriver(browser());
  for (let i = 0; i < pauses; i++) await run.navigator.onStepFailure(failing());
  return run.finish("PASSED");
}

test("door — a trip writes a candidate into STATE and nothing into the tracked recipes", async () => {
  const { root, paths } = engagement();
  const lines = await trip(paths, "run-1");
  assert.match(lines[0] ?? "", /trip · 1 pause\(s\) · candidate written — 1 entry/);
  assert.deepEqual(readCandidate(paths.recipeCandidateFile("org-a", "probe"))?.entries, [ENTRY]);
  assert.equal(existsSync(join(root, "recipes")), false, "a run never writes the engagement's tracked recipes");
  assert.match(paths.recipeCandidateFile("org-a", "probe"), /\/state\/navigator\/org-a\/probe\/candidate\.json$/);
  assert.match(JSON.parse(readFileSync(join(paths.navDir("run-1"), "state.json"), "utf8")).summary, /candidate written/);
});

test("door — a trip that did not pass writes no candidate and says why", async () => {
  const { paths } = engagement();
  const lines = await trip(paths, "run-1", "FAILED");
  assert.match(lines[0] ?? "", /no candidate — the trip ended FAILED/);
  assert.equal(readCandidate(paths.recipeCandidateFile("org-a", "probe")), null);
});

test("door — a replay with nothing to replay is refused before anything is opened", () => {
  const { paths } = engagement();
  assert.throws(() => openReplay(paths, "run-2", 0), refused(/no recipe to replay for scenario "probe" on org "org-a"/));
  assert.equal(existsSync(paths.navDir("run-2")), false, "not even its directory");
});

test("door — two replays that used the entry make the candidate accepted; one that never paused does not count", async () => {
  const { paths } = engagement();
  await trip(paths, "run-1");
  const t = Date.parse("2026-01-01T10:00:00Z");
  assert.match((await replayOnce(paths, "run-2", t))[0] ?? "", /replay counts · 1 of 2 toward acceptance/);
  assert.match((await replayOnce(paths, "run-3", t + 1000, 0))[0] ?? "", /does not count \(not every entry was used.*0 of 2/);
  assert.match((await replayOnce(paths, "run-4", t + 2000))[0] ?? "", /replay counts · 1 of 2/, "the row was broken by the run that never paused");
  assert.match((await replayOnce(paths, "run-5", t + 3000))[0] ?? "", /2 of 2 toward acceptance — ACCEPTED/);
  assert.equal(readReplays(paths.recipeReplaysDir("org-a", "probe")).length, 4, "every replay left its own record");
});

test("interleaving — two replays that end together both leave their record", async () => {
  const { paths } = engagement();
  await trip(paths, "run-1");
  const t = Date.parse("2026-01-01T10:00:00Z");
  const a = openReplay(paths, "run-2", t);
  const b = openReplay(paths, "run-3", t + 1);
  a.navigator.wrapDriver(browser());
  b.navigator.wrapDriver(browser());
  await Promise.all([a.navigator.onStepFailure(failing()), b.navigator.onStepFailure(failing())]);
  a.finish("PASSED");
  const last = b.finish("PASSED");
  assert.deepEqual(readReplays(paths.recipeReplaysDir("org-a", "probe")).map((r) => r.runId), ["run-2", "run-3"]);
  assert.match(last[0] ?? "", /2 of 2 toward acceptance — ACCEPTED/);
});

test("interleaving — a trip that replaces the candidate while a replay runs gets no credit from that replay", async () => {
  const { paths } = engagement();
  await trip(paths, "run-1");
  const oldHash = entriesHash([ENTRY]);
  const t = Date.parse("2026-01-01T10:00:00Z");
  const running = openReplay(paths, "run-2", t);
  running.navigator.wrapDriver(browser());
  // …and while it runs, another trip writes a DIFFERENT candidate.
  await trip(paths, "run-9", "PASSED", { look: "pageSays", text: "Total" });
  const candidateNow = readCandidate(paths.recipeCandidateFile("org-a", "probe")) as Recipe;
  assert.notEqual(entriesHash(candidateNow.entries), oldHash);

  await running.navigator.onStepFailure(failing());
  const lines = running.finish("PASSED");
  const record = readReplays(paths.recipeReplaysDir("org-a", "probe"))[0] as RecipeReplay;
  assert.equal(record.entriesHash, oldHash, "the record is about the entries the replay actually ran with");
  assert.match(lines[0] ?? "", /1 of 2 toward acceptance/, "and its own line counts it for THOSE entries");
  assert.deepEqual(acceptanceOf(candidateNow.entries, [record]).runs, [], "the new candidate has earned nothing");
});

test("interleaving — a promotion writes the candidate it read, whatever a trip does meanwhile", async () => {
  const { paths } = engagement();
  await trip(paths, "run-1");
  const t = Date.parse("2026-01-01T10:00:00Z");
  await replayOnce(paths, "run-2", t);
  await replayOnce(paths, "run-3", t + 1000);
  // The promotion's ONE reading:
  const read = readCandidate(paths.recipeCandidateFile("org-a", "probe"));
  const replays = readReplays(paths.recipeReplaysDir("org-a", "probe"));
  // A trip replaces the candidate between the reading and the writing.
  await trip(paths, "run-9", "PASSED", { look: "pageSays", text: "Total" });
  const accepted = promote(read, replays);
  writeAcceptedRecipe(paths.recipeFile("org-a", "probe"), accepted);
  const onDisk = readAcceptedRecipe(paths.recipeFile("org-a", "probe"));
  assert.deepEqual(onDisk?.entries, [ENTRY], "what was proven is what was written");
  assert.deepEqual(onDisk?.accepted.replays, ["run-2", "run-3"]);
  // And the replaced candidate cannot be promoted on the old replays.
  assert.throws(() => promote(readCandidate(paths.recipeCandidateFile("org-a", "probe")), replays), refused(/0 of 2/));
});

test("door — with no candidate, a replay runs the accepted recipe, and its record carries that recipe's hash", async () => {
  const { paths } = engagement();
  const accepted = promote(derive(), [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z")]);
  writeAcceptedRecipe(paths.recipeFile("org-a", "probe"), accepted);
  const before = readFileSync(paths.recipeFile("org-a", "probe"), "utf8");
  await replayOnce(paths, "run-7", Date.parse("2026-02-01T10:00:00Z"));
  assert.equal(readReplays(paths.recipeReplaysDir("org-a", "probe"))[0]?.entriesHash, accepted.accepted.entriesHash);
  assert.equal(readFileSync(paths.recipeFile("org-a", "probe"), "utf8"), before, "the tracked file is not touched by a run");
  assert.equal(dirname(paths.recipeFile("org-a", "probe")).endsWith("/recipes/org-a"), true);
});

test("paths — an org or scenario name from a command line cannot become a path", () => {
  const { paths } = engagement();
  assert.throws(() => paths.recipeFile("../other", "probe"), /not a org name/);
  assert.throws(() => paths.recipeCandidateFile("org-a", "a/b"), /not a scenario name/);
  assert.throws(() => paths.recipeReplayFile("org-a", "probe", "../x"), /not a run id/);
  assert.throws(() => writeCandidate(paths.recipeCandidateFile("org-a", ".."), derive()), /not a scenario name/);
});

// ══ nothing in a recipe file but plain names — in every field, on the way in and on the way out ══

const SECRET = `00D${"a1B2c3D4e5F6g7H"}!${"AQ0AQ.FakeSessionValueForTests_0123456789"}`;
const AUTH_PATH = `/secur/${"front"}door.jsp?${"sid"}=${SECRET}`;

test("recipe files — a credential in ANY field is refused by the reader, and a promotion never copies one into a tracked file", () => {
  const { paths } = engagement();
  const file = paths.recipeCandidateFile("org-a", "probe");
  mkdirSync(dirname(file), { recursive: true });
  for (const [field, bad] of Object.entries({
    derivedFrom: { ...derive(), derivedFrom: AUTH_PATH },
    org: { ...derive(), org: `org-a ${SECRET}` },
    scenario: { ...derive(), scenario: "../probe" },
    extra: { ...derive(), note: `see ${AUTH_PATH}` },
  })) {
    writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => readCandidate(file), refused(/not read as a recipe|not a recipe/), field);
  }

  // Even handed such a document directly, with replays that would otherwise earn acceptance, no writer produces the file.
  const bad = { ...derive(), derivedFrom: AUTH_PATH } as Recipe;
  const replays = [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z")];
  const accepted = promote(bad, replays);
  assert.throws(() => writeAcceptedRecipe(paths.recipeFile("org-a", "probe"), accepted), refused(/./));
  assert.equal(existsSync(paths.recipeFile("org-a", "probe")), false, "no tracked file was written");
  assert.throws(() => writeCandidate(file, bad), refused(/is not written/));
});

test("replay records — a run id that is not one is refused on the way in and on the way out", () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  assert.throws(() => recordReplay(join(dir, "replays", "x.json"), replay(AUTH_PATH, "2026-01-01T10:00:00Z")), refused(/is not written/));
  assert.equal(existsSync(join(dir, "replays", "x.json")), false);
  mkdirSync(join(dir, "replays"), { recursive: true });
  writeFileSync(join(dir, "replays", "r1.json"), JSON.stringify(replay(AUTH_PATH, "2026-01-01T10:00:00Z")));
  assert.throws(() => readReplays(join(dir, "replays")), refused(/not a replay record/));
  // No secret in this one — only a name that is not a run id. It would end up in a tracked file through a promotion.
  writeFileSync(join(dir, "replays", "r1.json"), JSON.stringify(replay("../somewhere else", "2026-01-01T10:00:00Z")));
  assert.throws(() => readReplays(join(dir, "replays")), refused(/not a replay record/));
  writeFileSync(join(dir, "replays", "r1.json"), JSON.stringify({ ...replay("r1", "2026-01-01T10:00:00Z"), entriesHash: "not-a-hash" }));
  assert.throws(() => readReplays(join(dir, "replays")), refused(/not a replay record/));
});

test("replay records — the reason written about a run is scrubbed", () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  recordReplay(join(dir, "r1.json"), replay("r1", "2026-01-01T10:00:00Z", { clean: false, reason: `the run ended at ${AUTH_PATH}` }));
  const text = readFileSync(join(dir, "r1.json"), "utf8");
  assert.equal(text.includes(SECRET) || text.includes("front"), false);
  assert.match(text, /\[path removed\]/);
});

test("refusals — the text of a refusal is scrubbed where it is made, whatever it quotes", () => {
  assert.equal(new RecipeRefusedError(`cannot use ${AUTH_PATH}`).message, "cannot use [path removed]");
  const { paths } = engagement();
  const file = paths.recipeCandidateFile("org-a", "probe");
  mkdirSync(dirname(file), { recursive: true });

  // A broken candidate whose text holds a credential: the parser's complaint must not carry it out.
  writeFileSync(file, `{ "version": 1, "derivedFrom": "${AUTH_PATH}", `);
  assert.throws(
    () => openReplay(paths, "run-2", 0),
    (e: unknown) => {
      assert.ok(e instanceof RecipeRefusedError);
      assert.equal((e as Error).message.includes(SECRET) || (e as Error).message.includes("front"), false);
      return true;
    },
  );

  // A recipe for another org is refused, and the refusal names that org only as a plain name can be named.
  writeFileSync(file, JSON.stringify({ ...derive(), org: "org-b" }));
  assert.throws(() => openReplay(paths, "run-3", 0), refused(/is for org "org-b", scenario "probe" — not for this run/));
});

test("recipe files — a credential in a field NAME is refused by the reader and by every writer", () => {
  const { paths } = engagement();
  const file = paths.recipeCandidateFile("org-a", "probe");
  mkdirSync(dirname(file), { recursive: true });
  const withKey = { ...derive(), [encodeURIComponent(AUTH_PATH)]: true } as unknown as Recipe;
  const nested = { ...derive(), meta: { deep: [{ [`k ${SECRET}`]: 1 }] } } as unknown as Recipe;
  for (const bad of [withKey, nested]) {
    writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => readCandidate(file), refused(/not read as a recipe/));
    assert.throws(() => writeCandidate(paths.recipeCandidateFile("org-a", "other"), bad), refused(/is not written/));
    const replays = [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z")];
    assert.throws(() => writeAcceptedRecipe(paths.recipeFile("org-a", "probe"), promote(bad, replays)), refused(/./));
  }
  assert.equal(existsSync(paths.recipeFile("org-a", "probe")), false);
  assert.equal(existsSync(paths.recipeCandidateFile("org-a", "other")), false);
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  recordReplay(join(dir, "r1.json"), { ...replay("r1", "2026-01-01T10:00:00Z"), [`k ${SECRET}`]: 1 } as never);
  assert.equal(readFileSync(join(dir, "r1.json"), "utf8").includes(SECRET), false, "a replay record is written scrubbed, keys included");
});

test("recipe files — an opaque value under a secret-named field is refused by every writer and never reaches a replay record", () => {
  const OPAQUE = "opaque-test-value-7c41";
  const { paths } = engagement();
  const bad = { ...derive(), sessionId: OPAQUE } as unknown as Recipe;
  assert.throws(() => writeCandidate(paths.recipeCandidateFile("org-a", "probe"), bad), refused(/is not written/));
  const replays = [replay("r1", "2026-01-01T10:00:00Z"), replay("r2", "2026-01-01T11:00:00Z")];
  assert.throws(() => writeAcceptedRecipe(paths.recipeFile("org-a", "probe"), promote(bad, replays)), refused(/./));
  assert.equal(existsSync(paths.recipeFile("org-a", "probe")), false);
  mkdirSync(dirname(paths.recipeCandidateFile("org-a", "probe")), { recursive: true });
  writeFileSync(paths.recipeCandidateFile("org-a", "probe"), JSON.stringify(bad));
  assert.throws(() => readCandidate(paths.recipeCandidateFile("org-a", "probe")), refused(/not read as a recipe/));
  const dir = mkdtempSync(join(tmpdir(), "nav-rec-"));
  recordReplay(join(dir, "r1.json"), { ...replay("r1", "2026-01-01T10:00:00Z"), SessionId: OPAQUE } as never);
  assert.equal(readFileSync(join(dir, "r1.json"), "utf8").includes(OPAQUE), false);
});
