import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type NavCommand, type NavPause, type NavState } from "@rlm/contracts";
import { entriesHash, readAcceptedRecipe, recordReplay, writeCandidate } from "@rlm/run";
import { navCli } from "./nav-cli";

// The helper's door, end to end, over a temp engagement: argv in, lines out, an exit code back.
// No org is opened by any of it — which is itself asserted by there being nothing here that could.

function engagement() {
  const root = mkdtempSync(join(tmpdir(), "nav-cli-"));
  mkdirSync(join(root, "org"));
  const config = (org: string): string => {
    const file = join(root, "org", `${org}.json`);
    writeFileSync(file, JSON.stringify({ org, alias: org, instanceUrl: "https://example.invalid", authMethod: "sf-cli" }));
    return file;
  };
  const paths = engagementPaths(root);
  const run = (runId: string, org: string, pause?: Partial<NavPause>): string => {
    const dir = paths.navDir(runId);
    mkdirSync(join(dir, "commands"), { recursive: true });
    mkdirSync(join(dir, "replies"), { recursive: true });
    const state: NavState = { status: pause ? "paused" : "running", mode: "trip", org, runId, updatedAt: `2026-01-01T10:00:0${runId.slice(-1)}Z`, pauses: pause ? 1 : 0 };
    writeFileSync(join(dir, "state.json"), JSON.stringify(state));
    if (pause) {
      writeFileSync(
        join(dir, "pause.json"),
        JSON.stringify({
          seq: 1,
          step: { id: "5", key: "quote.totals", name: "Quote totals" },
          phase: "verify",
          retryable: true,
          attempt: 1,
          since: "2026-01-01T10:00:00Z",
          deadline: "2026-01-01T10:15:00Z",
          ...pause,
        }),
      );
    }
    return dir;
  };
  return { root, paths, a: config("org-a"), b: config("org-b"), run };
}

async function cli(argv: string[], onSleep?: () => void): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  let clock = 0;
  const code = await navCli(argv, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      onSleep?.();
    },
    replyTimeoutMs: 1000,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const commandsIn = (dir: string): NavCommand[] =>
  readdirSync(join(dir, "commands"))
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => JSON.parse(readFileSync(join(dir, "commands", n), "utf8")) as NavCommand);

test("nav — bad usage is exit 2 and prints the usage", async () => {
  const e = engagement();
  for (const argv of [[], ["status"], ["dance", e.a], ["send", e.a, "retry"], ["send", e.a, "--run", "r1"], ["recipe", e.a], ["status", e.a, "--nope", "x"]]) {
    const r = await cli(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.match(r.err, /npm run nav -- status/);
  }
});

test("status — without a run it lists this org's navigator runs, and no other org's", async () => {
  const e = engagement();
  assert.match((await cli(["status", e.a])).out, /no navigator run for org "org-a"/);
  e.run("run-1", "org-a", { error: "the total did not appear" });
  e.run("run-2", "org-b");
  mkdirSync(join(e.root, "reports", ".trash"), { recursive: true });
  const r = await cli(["status", e.a]);
  assert.equal(r.code, 0);
  assert.match(r.out, /run run-1 · org org-a · trip · paused/);
  assert.match(r.out, /PAUSED at step 5 · Quote totals \(verify, attempt 1\) — pause 1/);
  assert.match(r.out, /error: the total did not appear/);
  assert.equal(r.out.includes("run-2"), false, "another org's run is not shown");
});

test("status and send — a run on ANOTHER org of the same engagement is refused before anything is read or written", async () => {
  const e = engagement();
  const dir = e.run("run-2", "org-b", {});
  const status = await cli(["status", e.a, "--run", "run-2"]);
  assert.equal(status.code, 1);
  assert.match(status.err, /run run-2 is against org "org-b", and the org config passed is for "org-a"/);
  const send = await cli(["send", e.a, "--run", "run-2", "retry"]);
  assert.equal(send.code, 1);
  assert.match(send.err, /nothing was read or written/);
  assert.deepEqual(commandsIn(dir), [], "no command reached the other org's run");
});

test("send — a run that is not paused, or that does not exist, has nothing to answer", async () => {
  const e = engagement();
  e.run("run-1", "org-a");
  assert.match((await cli(["send", e.a, "--run", "run-1", "retry"])).err, /is not paused/);
  assert.match((await cli(["send", e.a, "--run", "run-9", "retry"])).err, /has no navigator directory/);
  assert.match((await cli(["send", e.a, "--run", "../x", "retry"])).err, /not a run id/);
});

test("send — a look is addressed to the org, the run and the pause it read, and its answer is printed", async () => {
  const e = engagement();
  const dir = e.run("run-1", "org-a", {});
  const r = await cli(["send", e.a, "--run", "run-1", "pathShows", "Draft", "2000"], () => {
    writeFileSync(join(dir, "replies", "0001.json"), JSON.stringify({ seq: 1, command: "pathShows", ok: true, result: true }));
  });
  assert.equal(r.code, 0);
  assert.match(r.out, /✓ pathShows\ntrue/);
  assert.deepEqual(commandsIn(dir), [{ org: "org-a", runId: "run-1", pause: 1, command: "pathShows", args: ["Draft", 2000] }]);
});

test("send — `retry` carries its condition; a refusal from the run is exit 1; silence is exit 1 too", async () => {
  const e = engagement();
  const dir = e.run("run-1", "org-a", {});
  const refused = await cli(["send", e.a, "--run", "run-1", "retry", "--when-button", "Recalculate"], () => {
    writeFileSync(join(dir, "replies", "0001.json"), JSON.stringify({ seq: 1, command: "retry", ok: false, refused: "the page did not show it" }));
  });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /✗ retry — the page did not show it/);
  assert.deepEqual(commandsIn(dir)[0]?.waitFor, { look: "isButtonVisible", text: "Recalculate" });

  const silent = await cli(["send", e.a, "--run", "run-1", "fail", "--reason", "really wrong"]);
  assert.equal(silent.code, 1);
  assert.match(silent.err, /no reply to command 2/);
  assert.equal(commandsIn(dir)[1]?.reason, "really wrong");
  assert.equal((await cli(["send", e.a, "--run", "run-1", "visibleText", "--when-text", "x"])).code, 2, "a condition goes with retry only");
});

test("send — a command carrying a credential or an authentication path is refused and nothing is written", async () => {
  const e = engagement();
  const dir = e.run("run-1", "org-a", {});
  const path = `/secur/${"front"}door.jsp?x=1`;
  const r = await cli(["send", e.a, "--run", "run-1", "pageSays", encodeURIComponent(path)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /nothing was written/);
  assert.deepEqual(commandsIn(dir), []);
  assert.equal((r.out + r.err).includes("front"), false, "and the refusal does not repeat it");
});

test("output — what the run said back is scrubbed on the way to the terminal", async () => {
  const e = engagement();
  const dir = e.run("run-1", "org-a", {});
  const path = `/secur/${"front"}door.jsp?x=1`;
  const r = await cli(["send", e.a, "--run", "run-1", "visibleText"], () => {
    writeFileSync(join(dir, "replies", "0001.json"), JSON.stringify({ seq: 1, command: "visibleText", ok: true, result: `go to ${path} now` }));
  });
  assert.equal(r.code, 0);
  assert.equal(r.out.includes("front"), false);
  assert.match(r.out, /go to \[path removed\] now/);
});

test("recipe and promote — a candidate is shown with its count, and promoted only when it has earned it", async () => {
  const e = engagement();
  assert.match((await cli(["recipe", e.a, "--scenario", "probe"])).out, /no recipe for scenario "probe" on org "org-a"/);

  const entries = [{ step: "quote.totals", phase: "verify" as const, answer: "retry" as const }];
  writeCandidate(e.paths.recipeCandidateFile("org-a", "probe"), { version: 1, org: "org-a", scenario: "probe", derivedFrom: "run-1", entries });
  const early = await cli(["promote", e.a, "--scenario", "probe"]);
  assert.equal(early.code, 1);
  assert.match(early.err, /0 of 2 replays that count/);
  assert.equal(existsSync(e.paths.recipeFile("org-a", "probe")), false);

  const hash = entriesHash(entries);
  for (const [runId, at] of [["run-2", "2026-01-01T10:00:00Z"], ["run-3", "2026-01-01T11:00:00Z"]] as const) {
    recordReplay(e.paths.recipeReplayFile("org-a", "probe", runId), { runId, at, clean: true, exercised: true, entriesHash: hash });
  }
  const shown = await cli(["recipe", e.a, "--scenario", "probe"]);
  assert.match(shown.out, /candidate from run run-1 · .* · 2 of 2 replays count — can be promoted/);
  assert.match(shown.out, /step quote\.totals: check again at once/);

  const done = await cli(["promote", e.a, "--scenario", "probe"]);
  assert.equal(done.code, 0);
  assert.match(done.out, /it is a tracked file now — read it, then commit it/);
  assert.deepEqual(readAcceptedRecipe(e.paths.recipeFile("org-a", "probe"))?.accepted.replays, ["run-2", "run-3"]);
  assert.equal((await cli(["promote", e.b, "--scenario", "probe"])).code, 1, "another org of the engagement has no candidate of its own");
});

test("send — digits are a number only where the look takes a number; everywhere else they are the text that was typed", async () => {
  const e = engagement();
  const dir = e.run("run-1", "org-a", {});
  await cli(["send", e.a, "--run", "run-1", "pageSays", "100"]);
  await cli(["send", e.a, "--run", "run-1", "isButtonVisible", "001"]);
  await cli(["send", e.a, "--run", "run-1", "pathShows", "2024", "3000"]);
  assert.deepEqual(
    commandsIn(dir).map((c) => c.args),
    [["100"], ["001"], ["2024", 3000]],
  );
});
