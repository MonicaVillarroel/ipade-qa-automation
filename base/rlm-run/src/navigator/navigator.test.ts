import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionRefusedError, type BrowserDriver, type NavCommand, type NavReply, type RecipeEntry } from "@rlm/contracts";
import type { ChainCheck } from "@rlm/runtime";
import { CommandRefusedError, sendCommand } from "./channel";
import { LOOKS, refusalOf } from "./looks";
import { judgeReplay, openNavigator, type BudgetedStepFailure, type Navigator, type StepAnswer } from "./navigator";
import { recordingDriver } from "./recorder";
import { PATH_REMOVED, mustNotBeStored, scrub } from "./scrub";

// No org, no browser, no real waiting: a fake driver, a temp directory, and a clock that only moves
// when the code under test sleeps — at which moment the "helper" in the test makes its next move.

/** Every method of the port. Kept here in full so "everything except the looks is refused" has something to range over. */
const PORT_METHODS = [
  "switchUser",
  "goto",
  "clickButton",
  "isButtonVisible",
  "waitForButton",
  "fillField",
  "clickInSection",
  "disabledInSection",
  "selectOption",
  "selectRadio",
  "optionsOf",
  "selectLookup",
  "clickCard",
  "search",
  "selectAllRows",
  "waitForToast",
  "visibleText",
  "pathShows",
  "uploadFile",
  "screenshot",
  "close",
] as const;

/** The looks a navigator has that ARE port methods — `pageSays` is derived, not a method. */
const PORT_LOOKS = ["visibleText", "screenshot", "isButtonVisible", "pathShows", "disabledInSection"];

interface Fake {
  driver: BrowserDriver;
  calls: string[];
  page: { text: string; buttons: Set<string> };
  /** What each screenshot captured: the page text at that moment, by label. */
  shots: Array<{ label: string; text: string }>;
  failWith?: unknown;
}

function fakeBrowser(o: { withSwitchUser?: boolean } = {}): Fake {
  const fake: Fake = { driver: undefined as never, calls: [], page: { text: "Home", buttons: new Set() }, shots: [] };
  const call = <T>(name: string, value: () => T) => async (...args: unknown[]): Promise<T> => {
    fake.calls.push(`${name}(${args.map((a) => JSON.stringify(a)).join(",")})`);
    if (fake.failWith) throw fake.failWith;
    return value();
  };
  const driver: BrowserDriver = {
    goto: call("goto", () => undefined),
    clickButton: call("clickButton", () => true),
    isButtonVisible: async (name: string) => {
      fake.calls.push(`isButtonVisible(${JSON.stringify(name)})`);
      if (fake.failWith) throw fake.failWith;
      return fake.page.buttons.has(name);
    },
    waitForButton: call("waitForButton", () => ({ appeared: true as const, waitedMs: 1 })),
    fillField: call("fillField", () => true),
    clickInSection: call("clickInSection", () => true),
    disabledInSection: call("disabledInSection", () => false),
    selectOption: call("selectOption", () => true),
    selectRadio: call("selectRadio", () => true),
    optionsOf: call("optionsOf", () => ["a", "b"]),
    selectLookup: call("selectLookup", () => true),
    clickCard: call("clickCard", () => true),
    search: call("search", () => true),
    selectAllRows: call("selectAllRows", () => 2),
    waitForToast: call("waitForToast", () => null),
    visibleText: async () => {
      fake.calls.push("visibleText()");
      if (fake.failWith) throw fake.failWith;
      return fake.page.text;
    },
    pathShows: call("pathShows", () => true),
    uploadFile: call("uploadFile", () => true),
    screenshot: async (label: string) => {
      fake.calls.push(`screenshot(${JSON.stringify(label)})`);
      if (fake.failWith) throw fake.failWith;
      fake.shots.push({ label, text: fake.page.text });
      return `/shots/${fake.shots.length}.png`;
    },
    close: call("close", () => ({ video: null })),
  };
  if (o.withSwitchUser) driver.switchUser = call("switchUser", () => undefined);
  fake.driver = driver;
  return fake;
}

const FAIL_ROW: ChainCheck = { step: "5", what: "the page shows the total", status: "FAIL", expected: "100", actual: "0" };

function failure(over: Partial<BudgetedStepFailure> = {}): BudgetedStepFailure & { frames: Array<{ label: string; file: string }> } {
  const frames: Array<{ label: string; file: string }> = [];
  return {
    step: { id: "5", key: "quote.totals", name: "Quote totals" },
    phase: "verify",
    retryable: true,
    failedChecks: [FAIL_ROW],
    attempt: 1,
    evidence: (label, file) => {
      frames.push({ label, file });
    },
    frames,
    ...over,
  };
}

interface Rig {
  dir: string;
  nav: Navigator;
  fake: Fake;
  log: string[];
  /** Run one pause. `helper` moves are made one per sleep of the code under test. */
  pause(f: BudgetedStepFailure, helper: Array<() => void>): Promise<StepAnswer>;
  send(command: Partial<NavCommand> & { command: string }): number;
  reply(seq: number): NavReply;
  clock(): number;
  /** Let time pass without the code under test sleeping — a slow screenshot, a slow read. */
  advance(ms: number): void;
  stop: { reason: string | null };
}

function rig(o: { mode?: "trip" | "replay"; entries?: RecipeEntry[]; waitMs?: number; fake?: Fake; dir?: string } = {}): Rig {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "nav-"));
  const fake = o.fake ?? fakeBrowser();
  const log: string[] = [];
  let clock = 1_000_000;
  let moves: Array<() => void> = [];
  const stop = { reason: null as string | null };
  const nav = openNavigator({
    mode: o.mode ?? "trip",
    dir,
    runId: "run-1",
    org: "org-a",
    waitMs: o.waitMs ?? 60_000,
    ...(o.entries ? { entries: o.entries } : {}),
    stop: () => stop.reason,
    log: (l) => log.push(l),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      moves.shift()?.();
    },
    pollMs: 1000,
    waitForMs: 5000,
  });
  nav.wrapDriver(fake.driver);
  return {
    dir,
    nav,
    fake,
    log,
    stop,
    clock: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    pause: (f, helper) => {
      moves = [...helper];
      return nav.onStepFailure(f);
    },
    send: (command) => sendCommand(dir, { org: "org-a", runId: "run-1", pause: 1, ...command }),
    reply: (seq) => JSON.parse(readFileSync(join(dir, "replies", `${String(seq).padStart(4, "0")}.json`), "utf8")) as NavReply,
  };
}

/** `{ fail: reason }` — the answer that lets the step fail, with why. */
const failedWith = (answer: StepAnswer, reason?: RegExp): void => {
  assert.equal(typeof answer === "object" && answer !== null && "fail" in answer, true, `a fail with its reason, got ${JSON.stringify(answer)}`);
  if (reason) assert.match((answer as { fail: string }).fail, reason);
};

const everyFileIn = (dir: string): string => {
  let all = "";
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    all += name.isDirectory() ? everyFileIn(p) : readFileSync(p, "utf8");
  }
  return all;
};

// ══ what a navigator cannot reach ══

test("looks — every port method that is not a look is refused by name, and the driver is never called", async () => {
  const methods = Object.keys(fakeBrowser({ withSwitchUser: true }).driver).sort();
  assert.deepEqual(methods, [...PORT_METHODS].sort(), "the fake carries the whole port, so nothing is skipped below");
  assert.deepEqual(
    Object.keys(LOOKS).filter((l) => l !== "pageSays").sort(),
    [...PORT_LOOKS].sort(),
    "the looks are exactly these — a new one is added here on purpose or not at all",
  );

  const r = rig();
  const acts = PORT_METHODS.filter((m) => !PORT_LOOKS.includes(m));
  assert.ok(acts.includes("optionsOf"), "optionsOf opens a picklist to read it — an act, whatever it returns");
  const sent: number[] = [];
  const helper = acts.map((m) => () => {
    sent.push(r.send({ command: m, args: ["Save", "x"] }));
  });
  helper.push(() => {
    r.send({ command: "fail" });
  });
  r.fake.calls.length = 0;
  const answer = await r.pause(failure(), helper);

  failedWith(answer, /^answered fail/);
  for (const [i, m] of acts.entries()) {
    assert.notEqual(refusalOf(m, ["Save"]), null, `${m} is refused`);
    const reply = r.reply(sent[i]!);
    assert.equal(reply.ok, false);
    assert.match(reply.refused ?? "", /cannot press, type or navigate/);
  }
  assert.deepEqual(
    r.fake.calls.filter((c) => !c.startsWith("screenshot(")),
    [],
    "nothing but the pause's own frame reached the driver",
  );
});

test("looks — a look is carried out on the page and its answer comes back", async () => {
  const r = rig();
  r.fake.page.text = "Quote total 100";
  r.fake.page.buttons.add("Save");
  const seqs: number[] = [];
  const answer = await r.pause(failure(), [
    () => seqs.push(r.send({ command: "visibleText" })),
    () => seqs.push(r.send({ command: "isButtonVisible", args: ["Save"] })),
    () => seqs.push(r.send({ command: "pageSays", args: ["total 100"] })),
    () => seqs.push(r.send({ command: "isButtonVisible", args: [] })),
    () => seqs.push(r.send({ command: "retry" })),
  ]);
  assert.equal(answer, "retry");
  assert.equal(r.reply(seqs[0]!).result, "Quote total 100");
  assert.equal(r.reply(seqs[1]!).result, true);
  assert.equal(r.reply(seqs[2]!).result, true);
  assert.match(r.reply(seqs[3]!).refused ?? "", /takes 1 argument/);
  const walk = readFileSync(join(r.dir, "walk.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(walk.some((w) => w.by === "navigator" && w.method === "isButtonVisible"), "a helper's look is in the walk under its own name");
});

// ══ a pause, and the ways it ends ══

test("trip — `retry` resumes with two frames: the page when it failed, the page when the check is made again", async () => {
  const r = rig();
  const f = failure();
  const answer = await r.pause(f, [() => r.send({ command: "retry" })]);
  assert.equal(answer, "retry");
  assert.deepEqual(
    f.frames.map((x) => x.label),
    ["navigator · pause 1 · the page when the step failed", "navigator · pause 1 · the page when the check was made again"],
  );
  assert.equal(existsSync(join(r.dir, "pause.json")), false, "the pause is closed on disk");
  assert.equal(JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8")).status, "running");
  assert.deepEqual(r.nav.finish("PASSED").pauses, [{ step: "quote.totals", phase: "verify", answer: "retry" }]);
  assert.equal(JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8")).status, "done");
});

test("trip — while it waits, pause.json says why, and state.json says paused", async () => {
  const r = rig();
  let seen: { pause?: unknown; state?: unknown } = {};
  await r.pause(failure(), [
    () => {
      seen = {
        pause: JSON.parse(readFileSync(join(r.dir, "pause.json"), "utf8")),
        state: JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8")),
      };
    },
    () => r.send({ command: "fail", reason: "the total is really wrong" }),
  ]);
  const pause = seen.pause as { seq: number; retryable: boolean; failedChecks: unknown[]; step: { key: string } };
  assert.equal(pause.seq, 1);
  assert.equal(pause.retryable, true);
  assert.equal(pause.step.key, "quote.totals");
  assert.equal(pause.failedChecks.length, 1);
  assert.equal((seen.state as { status: string; org: string }).status, "paused");
  assert.equal((seen.state as { org: string }).org, "org-a");
});

test("trip — `fail`, a deadline and a stop each end the pause with ONE frame and their own outcome", async () => {
  const failed = rig();
  const f1 = failure();
  failedWith(await failed.pause(f1, [() => failed.send({ command: "fail", reason: "wrong" })]), /^answered fail: wrong$/);
  assert.equal(f1.frames.length, 1, "no check is made again, so there is no second frame");

  const late = rig({ waitMs: 3000 });
  const f2 = failure();
  failedWith(await late.pause(f2, []), /nobody answered in 3 s/);
  assert.equal(f2.frames.length, 1);
  assert.ok(late.log.some((l) => /nobody answered in 3 s/.test(l)));

  const stopped = rig();
  const f3 = failure();
  const answer = await stopped.pause(f3, [
    () => {
      stopped.stop.reason = "interrupted with Ctrl-C";
    },
  ]);
  assert.deepEqual(answer, { stop: "interrupted with Ctrl-C" }, "a stop is a STOP, not a failed step");
  assert.equal(f3.frames.length, 1);
});

test("trip — the API budget is asked before a retry, and too little of it stops the run", async () => {
  const r = rig();
  let asked = 0;
  const f = failure({
    checkBudget: async () => {
      asked += 1;
      throw new Error("9% of the daily API requests remain");
    },
  });
  let seq = 0;
  const answer = await r.pause(f, [() => (seq = r.send({ command: "retry" }))]);
  assert.equal(asked, 1);
  assert.equal(typeof answer, "object");
  assert.match((answer as { stop: string }).stop, /API headroom is too low.*9%/);
  assert.equal(r.reply(seq).ok, false);
  assert.equal(f.frames.length, 1, "the check was not made again");
});

test("trip — a failed RUN can be looked at and cannot be retried", async () => {
  const r = rig();
  const seqs: number[] = [];
  const f = failure({ phase: "run", retryable: false, error: "the form did not save" });
  delete (f as { failedChecks?: unknown }).failedChecks;
  const answer = await r.pause(f, [
    () => seqs.push(r.send({ command: "retry" })),
    () => seqs.push(r.send({ command: "visibleText" })),
    () => seqs.push(r.send({ command: "fail" })),
  ]);
  failedWith(answer);
  assert.match(r.reply(seqs[0]!).refused ?? "", /a run is never repeated/);
  assert.equal(r.reply(seqs[1]!).ok, true, "it can still be looked at");
});

test("trip — a command for another pause, another run or another org is stale, and reaches nothing", async () => {
  const r = rig();
  const seqs: number[] = [];
  r.fake.calls.length = 0;
  await r.pause(failure(), [
    () => seqs.push(r.send({ command: "visibleText", pause: 7 })),
    () => seqs.push(r.send({ command: "visibleText", runId: "run-9" })),
    () => seqs.push(r.send({ command: "retry", org: "org-b" })),
    () => seqs.push(r.send({ command: "fail" })),
  ]);
  for (const s of seqs.slice(0, 3)) assert.match(r.reply(s).refused ?? "", /^stale/);
  assert.deepEqual(r.fake.calls.filter((c) => c.startsWith("visibleText")), []);
});

test("trip — a command left over from an earlier pause is not carried out at the next one", async () => {
  const r = rig({ waitMs: 2000 });
  // Pause 1 runs out; a `retry` written for it arrives too late.
  await r.pause(failure(), []);
  const late = r.send({ command: "retry", pause: 1 });
  const f = failure({ attempt: 1 });
  const answer = await r.pause(f, []);
  failedWith(answer, /nobody answered/);
  assert.match(r.reply(late).refused ?? "", /stale — written for org org-a, run run-1, pause 1; this is .* pause 2/);
});

test("trip — `retry` with a condition waits for the page, and the second frame shows the page AFTER the wait", async () => {
  const r = rig();
  r.fake.page.text = "Calculating…";
  const f = failure();
  let seq = 0;
  const answer = await r.pause(f, [
    () => (seq = r.send({ command: "retry", waitFor: { look: "isButtonVisible", text: "Recalculate" } })),
    // The next two sleeps are the wait's own polls: on the second, the page changes.
    () => {},
    () => {
      r.fake.page.text = "Total 100";
      r.fake.page.buttons.add("Recalculate");
    },
  ]);
  assert.equal(answer, "retry");
  assert.equal(r.reply(seq).ok, true);
  assert.deepEqual(
    r.fake.shots.map((s) => s.text),
    ["Calculating…", "Total 100"],
    "the frame taken before the check is made again shows what the check will see",
  );
  const order = r.fake.calls.filter((c) => c.startsWith("isButtonVisible") || c.startsWith("screenshot"));
  assert.match(order.at(-1) ?? "", /^screenshot\(.*made again/, "and it is taken after the last read of the condition");
  assert.ok(order.filter((c) => c.startsWith("isButtonVisible")).length >= 2, "the condition was polled");
  assert.deepEqual(r.nav.finish("PASSED").pauses[0]!.waitFor, { look: "isButtonVisible", text: "Recalculate" });
});

test("trip — a condition that never holds is refused, the run stays paused, and no second frame is taken", async () => {
  const r = rig();
  const f = failure();
  const seqs: number[] = [];
  const answer = await r.pause(f, [
    () => seqs.push(r.send({ command: "retry", waitFor: { look: "pageSays", text: "never shown" } })),
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    () => seqs.push(r.send({ command: "fail" })),
  ]);
  failedWith(answer);
  assert.match(r.reply(seqs[0]!).refused ?? "", /did not show pageSays\("never shown"\) within 5 s — the run is still paused/);
  assert.equal(f.frames.length, 1);
});

test("trip — a wait condition that is not one is refused", async () => {
  const r = rig();
  let seq = 0;
  await r.pause(failure(), [
    () => (seq = r.send({ command: "retry", waitFor: { look: "clickButton", text: "Save" } as never })),
    () => r.send({ command: "fail" }),
  ]);
  assert.match(r.reply(seq).refused ?? "", /a wait condition is/);
  assert.deepEqual(r.fake.calls.filter((c) => c.startsWith("clickButton")), []);
});

test("trip — the org ending the session while somebody looks leaves as itself, and the pause is closed", async () => {
  const r = rig();
  await assert.rejects(
    () =>
      r.pause(failure(), [
        () => {
          r.fake.failWith = new SessionRefusedError("/landing");
          r.send({ command: "visibleText" });
        },
      ]),
    (e: unknown) => e instanceof SessionRefusedError,
  );
  assert.equal(existsSync(join(r.dir, "pause.json")), false);
  assert.equal(JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8")).status, "running");
});

// ══ the channel ══

test("channel — commands lying in the directory before the run opened are never carried out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-"));
  const old = sendCommand(dir, { org: "org-a", runId: "run-1", pause: 1, command: "retry" });
  const r = rig({ dir, waitMs: 2000 });
  const answer = await r.pause(failure(), []);
  failedWith(answer, /nobody answered/);
  assert.equal(existsSync(join(dir, "replies", `${String(old).padStart(4, "0")}.json`)), false, "it was not even read as a command");
});

test("channel — a file that is not a command is refused and the queue goes on", async () => {
  const r = rig();
  let after = 0;
  const answer = await r.pause(failure(), [
    () => {
      mkdirSync(join(r.dir, "commands"), { recursive: true });
      writeFileSync(join(r.dir, "commands", "0001.json"), "{ not json");
    },
    () => (after = r.send({ command: "retry" })),
  ]);
  assert.equal(answer, "retry");
  assert.equal(after, 2);
  assert.match(r.reply(1).refused ?? "", /not a command/);
});

test("channel — two senders never share a number and never overwrite each other", () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-"));
  const base = { org: "org-a", runId: "run-1", pause: 1 };
  const a = sendCommand(dir, { ...base, command: "visibleText" });
  // A second sender that listed the directory BEFORE the first one published would compute the same
  // number. The publish must then fail for that number and take the next — simulated by occupying it.
  writeFileSync(join(dir, "commands", "0002.json"), JSON.stringify({ ...base, command: "isButtonVisible", args: ["x"] }));
  const c = sendCommand(dir, { ...base, command: "retry" });
  assert.equal(a, 1);
  assert.equal(c, 3);
  assert.equal(JSON.parse(readFileSync(join(dir, "commands", "0002.json"), "utf8")).command, "isButtonVisible", "not overwritten");
  assert.deepEqual(readdirSync(join(dir, "commands")).filter((n) => n.endsWith(".tmp")), [], "no debris a listing would pick up");
});

// ══ secrets, and the paths they travel on ══

// Built at run time so that no credential-shaped literal sits in this file.
const SESSION = `00D${"a1B2c3D4e5F6g7H"}!${"AQ0AQ.FakeSessionValueForTests_0123456789"}`;
const FRONTDOOR = `/secur/${"front"}door.jsp?${"sid"}=${SESSION}&retURL=%2Fhome`;
const LOGIN_AS = `/servlet/servlet.su?oid=00Dxx0000001gPL&suorgadminid=005xx000001Sv6A&retURL=%2F`;
const ENCODED = encodeURIComponent(FRONTDOOR);
const TWICE = encodeURIComponent(ENCODED);

test("scrub — an authentication path is removed WHOLE, plain or encoded, and not only its token", () => {
  for (const [name, path] of Object.entries({ plain: FRONTDOOR, encoded: ENCODED, "encoded twice": TWICE, "login as": LOGIN_AS })) {
    const out = scrub(`navigated to ${path} and timed out`);
    assert.equal(out, `navigated to ${PATH_REMOVED} and timed out`, name);
    assert.equal(mustNotBeStored([path]), true, `${name}: such input is not stored`);
  }
  assert.equal(scrub("Close the Save dialog"), "Close the Save dialog", "an ordinary caption is untouched");
  assert.equal(mustNotBeStored(["Recalculate"]), false);
  assert.deepEqual(scrub({ a: [`see ${LOGIN_AS}`], n: 3 }), { a: [`see ${PATH_REMOVED}`], n: 3 }, "at any depth");
});

test("secrets — nothing a run writes carries a secret or its path: errors, failed checks, replies, walk", async () => {
  const r = rig();
  r.fake.page.text = `Session expired — go to ${FRONTDOOR}`;
  const tool = r.nav.wrapDriver(r.fake.driver);
  await tool.goto(FRONTDOOR);
  await tool.goto(LOGIN_AS);
  const f = failure({
    error: `Timeout: navigated to ${FRONTDOOR}`,
    failedChecks: [{ ...FAIL_ROW, actual: `landed on ${ENCODED}` }],
  });
  r.fake.failWith = undefined;
  const seqs: number[] = [];
  let boom = false;
  await r.pause(f, [
    () => seqs.push(r.send({ command: "visibleText" })),
    () => {
      boom = true;
      r.fake.failWith = new Error(`page crashed at ${TWICE}`);
      seqs.push(r.send({ command: "isButtonVisible", args: ["Save"] }));
    },
    () => {
      r.fake.failWith = undefined;
      seqs.push(r.send({ command: "fail", reason: "done" }));
    },
  ]);
  assert.ok(boom);
  r.nav.finish("FAILED", `ended at ${FRONTDOOR}`);
  const all = everyFileIn(r.dir) + r.log.join("\n");
  for (const forbidden of [SESSION, "frontdoor", "front%", "servlet.su", "secur", "suorgadminid"]) {
    assert.equal(all.includes(forbidden), false, `"${forbidden}" is in no file and no log line`);
  }
  assert.ok(all.includes(PATH_REMOVED), "and the place it was is marked, so a reader knows something was there");
});

test("secrets — a command carrying one is not written by `send`, and is rewritten and refused when another writer left it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-"));
  assert.throws(
    () => sendCommand(dir, { org: "org-a", runId: "run-1", pause: 1, command: "pageSays", args: [FRONTDOOR] }),
    (e: unknown) => e instanceof CommandRefusedError,
  );
  assert.deepEqual(existsSync(join(dir, "commands")) ? readdirSync(join(dir, "commands")) : [], [], "nothing was written");

  const r = rig();
  r.fake.calls.length = 0;
  await r.pause(failure(), [
    () => {
      mkdirSync(join(r.dir, "commands"), { recursive: true });
      writeFileSync(
        join(r.dir, "commands", "0001.json"),
        JSON.stringify({ org: "org-a", runId: "run-1", pause: 1, command: "pageSays", args: [ENCODED] }),
      );
    },
    () => r.send({ command: "fail" }),
  ]);
  assert.match(r.reply(1).refused ?? "", /was not carried out, and its file was rewritten/);
  assert.equal(everyFileIn(r.dir).includes("front"), false, "the stored command no longer holds it");
  assert.deepEqual(r.fake.calls.filter((c) => c.startsWith("visibleText")), [], "and it was not acted on");
});

// ══ the recorder ══

test("recorder — results and throws pass through untouched, and each call is one line", async () => {
  const fake = fakeBrowser();
  const lines: Array<{ method: string; outcome: string; by: string; step: string | null; args?: unknown[] }> = [];
  const d = recordingDriver(fake.driver, "tool", { write: (e) => lines.push(e), currentStep: () => "3" });
  assert.equal(await d.clickButton("Save"), true);
  assert.equal(await d.isButtonVisible("Nope"), false);
  assert.equal(await d.selectAllRows("all"), 2);
  const refusal = new SessionRefusedError("/landing");
  fake.failWith = refusal;
  await assert.rejects(() => d.goto("/x"), (e: unknown) => e === refusal, "the very same object — the runner recognises it by identity of kind");
  assert.deepEqual(lines.map((l) => [l.method, l.outcome]), [["clickButton", "ok"], ["isButtonVisible", "negative"], ["selectAllRows", "ok"], ["goto", "threw"]]);
  assert.ok(lines.every((l) => l.by === "tool" && l.step === "3"));
});

test("recorder — switchUser exists exactly when the driver has it, and whom it switched to is not written", async () => {
  const without = recordingDriver(fakeBrowser().driver, "tool", { write: () => {}, currentStep: () => null });
  assert.equal(without.switchUser, undefined, "a driver that cannot switch still says so by absence");

  const lines: Array<{ method: string; args?: unknown[] }> = [];
  const withIt = recordingDriver(fakeBrowser({ withSwitchUser: true }).driver, "tool", { write: (e) => lines.push(e), currentStep: () => null });
  await withIt.switchUser?.({ instanceUrl: "https://x", path: LOGIN_AS, userId: "005xx", username: "someone@example.invalid" });
  assert.deepEqual(lines.map((l) => l.method), ["switchUser"]);
  assert.equal(lines[0]!.args, undefined);
  assert.equal(JSON.stringify(lines).includes("someone@"), false);
});

test("recorder — a failing writer loses a line of the walk, never the run's call", async () => {
  const d = recordingDriver(fakeBrowser().driver, "tool", {
    write: () => {
      throw new Error("disk full");
    },
    currentStep: () => null,
  });
  assert.equal(await d.clickButton("Save"), true);
});

// ══ replay — nobody is asked ══

const ENTRY: RecipeEntry = { step: "quote.totals", phase: "verify", answer: "retry" };

test("replay — an entry answers its pause once, with the same two frames a trip takes", async () => {
  const r = rig({ mode: "replay", entries: [ENTRY] });
  const f = failure();
  assert.equal(await r.pause(f, []), "retry");
  assert.deepEqual(
    f.frames.map((x) => x.label),
    ["recipe · pause 1 · the page when the step failed", "recipe · pause 1 · the page when the check was made again"],
  );
  const again = failure({ attempt: 2 });
  failedWith(await r.pause(again, []), /no entry for this pause/);
  assert.equal(again.frames.length, 1);
  const outcome = r.nav.finish("FAILED");
  assert.deepEqual(outcome.unscripted, ["quote.totals (verify, attempt 2)"]);
  assert.deepEqual(outcome.unused, []);
});

test("replay — a pause the recipe has no entry for, and any failed RUN, fail and are named", async () => {
  const r = rig({ mode: "replay", entries: [ENTRY] });
  const other = failure({ step: { id: "7", key: "order.create", name: "Order" } });
  failedWith(await r.pause(other, []), /no entry/);
  const run = failure({ phase: "run", retryable: false, error: "x" });
  failedWith(await r.pause(run, []), /no entry/);
  const outcome = r.nav.finish("FAILED");
  assert.equal(outcome.unscripted.length, 2);
  assert.deepEqual(outcome.unused, ["quote.totals (verify)"]);
  assert.deepEqual(judgeReplay("FAILED", 1, outcome).clean, false);
});

test("replay — an entry's wait is read before the check is made again; one that runs out is trouble", async () => {
  const waits: RecipeEntry = { ...ENTRY, waitFor: { look: "pageSays", text: "Total 100" } };
  const ok = rig({ mode: "replay", entries: [waits] });
  ok.fake.page.text = "Calculating…";
  const f = failure();
  const answer = await ok.pause(f, [
    () => {},
    () => {
      ok.fake.page.text = "Total 100";
    },
  ]);
  assert.equal(answer, "retry");
  assert.deepEqual(ok.fake.shots.map((s) => s.text), ["Calculating…", "Total 100"], "the second frame is after the wait");
  assert.equal(judgeReplay("PASSED", 1, ok.nav.finish("PASSED")).clean, true);

  const out = rig({ mode: "replay", entries: [waits] });
  out.fake.page.text = "Calculating…";
  const g = failure();
  failedWith(await out.pause(g, []), /the recipe's wait ran out/);
  assert.equal(g.frames.length, 1, "no check was made again, so one frame");
  const outcome = out.nav.finish("FAILED");
  assert.match(outcome.trouble[0] ?? "", /did not show pageSays\("Total 100"\) within 5 s/);
});

test("replay — too little API budget stops the run instead of making the check again", async () => {
  const r = rig({ mode: "replay", entries: [ENTRY] });
  const f = failure({
    checkBudget: async () => {
      throw new Error("9% remain");
    },
  });
  const answer = await r.pause(f, []);
  assert.match((answer as { stop: string }).stop, /API headroom is too low/);
  assert.equal(f.frames.length, 1);
});

test("replay — it runs with the entries as they were when it opened", async () => {
  const entries: RecipeEntry[] = [{ ...ENTRY }];
  const r = rig({ mode: "replay", entries });
  entries[0]!.step = "something.else";
  entries.push({ step: "x", phase: "verify", answer: "retry" });
  assert.equal(await r.pause(failure(), []), "retry", "what the caller did to its array afterwards changed nothing");
  assert.deepEqual(r.nav.finish("PASSED").unused, []);
});

test("judgeReplay — clean and exercised are two things, and a run that never paused is not exercised", () => {
  const none = { mode: "replay" as const, pauses: [], unscripted: [], trouble: [], unused: ["quote.totals (verify)"] };
  assert.deepEqual(
    { clean: judgeReplay("PASSED", 1, none).clean, exercised: judgeReplay("PASSED", 1, none).exercised },
    { clean: true, exercised: false },
  );
  assert.match(judgeReplay("PASSED", 1, none).reason ?? "", /does not count toward acceptance/);
  const all = { ...none, unused: [] };
  assert.deepEqual(judgeReplay("PASSED", 1, all), { clean: true, exercised: true });
  assert.equal(judgeReplay("PASSED", 0, all).exercised, false, "a recipe with no entries proves nothing");
});

// ══ a pause that is over stays over — stop and the deadline, at every point where time can pass ══

test("trip — a stop that arrives in the same moment the awaited condition comes true wins", async () => {
  const r = rig();
  let budgetAsked = 0;
  const f = failure({
    checkBudget: async () => {
      budgetAsked += 1;
    },
  });
  // The stop arrives DURING the read that finds the condition true — the narrowest window there is.
  const read = r.fake.driver.isButtonVisible.bind(r.fake.driver);
  r.fake.driver.isButtonVisible = async (name: string) => {
    r.fake.page.buttons.add("Recalculate");
    r.stop.reason = "interrupted with Ctrl-C";
    return read(name);
  };
  const answer = await r.pause(f, [() => r.send({ command: "retry", waitFor: { look: "isButtonVisible", text: "Recalculate" } })]);
  assert.deepEqual(answer, { stop: "interrupted with Ctrl-C" });
  assert.equal(f.frames.length, 1, "the check was not made again, so no second frame");
  assert.equal(budgetAsked, 0, "and the org was not even asked for its API budget: the run was already stopping");
});

test("trip — a wait cannot outlive the pause: past the deadline the step fails, whatever the page then shows", async () => {
  const r = rig({ waitMs: 3000 });
  const f = failure();
  let seq = 0;
  const answer = await r.pause(f, [
    () => (seq = r.send({ command: "retry", waitFor: { look: "pageSays", text: "Total 100" } })),
    () => {},
    () => {},
    () => {
      r.fake.page.text = "Total 100"; // too late — the pause's three seconds are gone
    },
  ]);
  failedWith(answer, /nobody answered in 3 s/);
  assert.match(r.reply(seq).refused ?? "", /the pause is over/);
  assert.equal(f.frames.length, 1);
});

test("trip — a stop that arrives while the API budget is being read ends the pause as a stop", async () => {
  const r = rig();
  const f = failure({
    checkBudget: async () => {
      r.stop.reason = "interrupted with Ctrl-C";
    },
  });
  const answer = await r.pause(f, [() => r.send({ command: "retry" })]);
  assert.deepEqual(answer, { stop: "interrupted with Ctrl-C" });
  assert.equal(f.frames.length, 1);
});

test("trip — a look that waits by itself is given no more patience than the pause has left", async () => {
  const r = rig({ waitMs: 5000 });
  await r.pause(failure(), [
    () => r.send({ command: "pathShows", args: ["Draft", 600000] }),
    () => r.send({ command: "fail" }),
  ]);
  const asked = r.fake.calls.find((c) => c.startsWith("pathShows"));
  const patience = Number(/,(\d+)\)$/.exec(asked ?? "")?.[1]);
  assert.ok(patience > 0 && patience <= 5000, `asked for 600000 ms, given ${patience}`);
});

test("replay — a stop request ends the pause as a stop, with or without a wait, and before the check is made again", async () => {
  const plain = rig({ mode: "replay", entries: [ENTRY] });
  plain.stop.reason = "interrupted with Ctrl-C";
  const f = failure();
  assert.deepEqual(await plain.pause(f, []), { stop: "interrupted with Ctrl-C" });
  assert.equal(f.frames.length, 1);

  const duringBudget = rig({ mode: "replay", entries: [ENTRY] });
  const g = failure({
    checkBudget: async () => {
      duringBudget.stop.reason = "asked to stop";
    },
  });
  assert.deepEqual(await duringBudget.pause(g, []), { stop: "asked to stop" });
  assert.equal(g.frames.length, 1);

  const waiting = rig({ mode: "replay", entries: [{ ...ENTRY, waitFor: { look: "pageSays", text: "Total 100" } }] });
  const h = failure();
  const answer = await waiting.pause(h, [
    () => {
      waiting.fake.page.text = "Total 100";
      waiting.stop.reason = "asked to stop";
    },
  ]);
  assert.deepEqual(answer, { stop: "asked to stop" }, "the condition came true and the stop still won");
  assert.equal(waiting.nav.finish("STOPPED").pauses[0]!.answer, "stop");
});

// ══ a file that is not a command is made safe before it is judged ══

test("secrets — a malformed command file is cleaned first: not JSON, or JSON of the wrong shape, with a secret in it", async () => {
  const r = rig();
  const dir = join(r.dir, "commands");
  await r.pause(failure(), [
    () => {
      mkdirSync(dir, { recursive: true });
      // 1: not JSON at all. 2: JSON, no `org`, a credential path in `args`. 3: a credential in a field no command has.
      writeFileSync(join(dir, "0001.json"), `{ "command": "pageSays", "args": ["${FRONTDOOR}"`);
      writeFileSync(join(dir, "0002.json"), JSON.stringify({ runId: "run-1", pause: 1, command: "pageSays", args: [ENCODED] }));
      writeFileSync(join(dir, "0003.json"), JSON.stringify({ note: `see ${LOGIN_AS}`, token: SESSION }));
    },
    () => {},
    () => {},
    () => r.send({ command: "fail" }),
  ]);
  for (const seq of [1, 2, 3]) assert.match(r.reply(seq).refused ?? "", /not a command/, `file ${seq} was answered`);
  assert.equal(r.reply(4).ok, true, "and the queue went on to the real command");
  const all = everyFileIn(r.dir);
  for (const forbidden of [SESSION, "front", "servlet.su", "secur", "suorgadminid"]) {
    assert.equal(all.includes(forbidden), false, `"${forbidden}" is left in no file`);
  }
  assert.match(readFileSync(join(dir, "0001.json"), "utf8"), /its content was not kept/, "an unparseable file keeps none of its text");
});

// ══ the queue past four digits ══

test("channel — numbering goes on past 9999, and a five-digit file left behind is not taken for a new command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nav-"));
  mkdirSync(join(dir, "commands"));
  const base = { org: "org-a", runId: "run-1", pause: 1 };
  writeFileSync(join(dir, "commands", "9999.json"), JSON.stringify({ ...base, command: "visibleText" }));
  assert.equal(sendCommand(dir, { ...base, command: "retry" }), 10000);
  assert.equal(sendCommand(dir, { ...base, command: "retry" }), 10001, "and it does not ask for 10000 again");

  // A run that opens on this directory treats all three as not its own.
  const r = rig({ dir, waitMs: 2000 });
  failedWith(await r.pause(failure(), []), /nobody answered/);
  assert.equal(existsSync(join(dir, "replies")) ? readdirSync(join(dir, "replies")).length : 0, 0, "none of them was read as a command");
  const next = r.send({ command: "fail", pause: 2 });
  assert.equal(next, 10002);
});

test("trip — a wait whose condition never comes true ends WITH the pause, not after its own longer patience", async () => {
  // The wait is allowed 5 s; the pause has 3 s. The pause's clock is the one that counts.
  const r = rig({ waitMs: 3000 });
  let seq = 0;
  const startedAt = r.clock();
  const answer = await r.pause(failure(), [() => (seq = r.send({ command: "retry", waitFor: { look: "pageSays", text: "never shown" } }))]);
  failedWith(answer, /nobody answered in 3 s/);
  assert.match(r.reply(seq).refused ?? "", /the pause is over/, "not \"the page did not show it — still paused\"");
  assert.ok(r.clock() - startedAt <= 4000, `the pause ended after ${r.clock() - startedAt} ms`);
});

// ══ the second frame is filed only when the check really is made again ══

/** Make the fake's Nth screenshot do something while it is being taken. */
function duringShot(fake: Fake, nth: number, what: () => void): void {
  const take = fake.driver.screenshot.bind(fake.driver);
  let n = 0;
  fake.driver.screenshot = async (label: string) => {
    if (++n === nth) what();
    return take(label);
  };
}

test("trip — a stop, or the deadline, that arrives WHILE the second frame is being taken cancels the retry and the frame", async () => {
  const stopped = rig();
  duringShot(stopped.fake, 2, () => {
    stopped.stop.reason = "interrupted with Ctrl-C";
  });
  const f = failure();
  assert.deepEqual(await stopped.pause(f, [() => stopped.send({ command: "retry" })]), { stop: "interrupted with Ctrl-C" });
  assert.deepEqual(f.frames.map((x) => x.label), ["navigator · pause 1 · the page when the step failed"], "no frame says the check was made again");

  const late = rig({ waitMs: 3000 });
  duringShot(late.fake, 2, () => late.advance(5000));
  const g = failure();
  failedWith(await late.pause(g, [() => late.send({ command: "retry" })]), /nobody answered in 3 s/);
  assert.equal(g.frames.length, 1);
});

test("replay — a stop that arrives while the second frame is being taken cancels the retry and the frame", async () => {
  const r = rig({ mode: "replay", entries: [ENTRY] });
  duringShot(r.fake, 2, () => {
    r.stop.reason = "asked to stop";
  });
  const f = failure();
  assert.deepEqual(await r.pause(f, []), { stop: "asked to stop" });
  assert.deepEqual(f.frames.map((x) => x.label), ["recipe · pause 1 · the page when the step failed"]);
});

test("a condition that comes true only after the wait's own patience has run out is too late — in a trip and in a replay", async () => {
  // The read itself is slow: it starts in time and returns true 6 s later; the wait is given 5.
  const slow = (r: Rig): void => {
    const read = r.fake.driver.visibleText.bind(r.fake.driver);
    r.fake.driver.visibleText = async () => {
      r.advance(6000);
      r.fake.page.text = "Total 100";
      return read();
    };
  };
  const waits: RecipeEntry = { ...ENTRY, waitFor: { look: "pageSays", text: "Total 100" } };

  const replay = rig({ mode: "replay", entries: [waits] });
  slow(replay);
  const f = failure();
  failedWith(await replay.pause(f, []), /the recipe's wait ran out/);
  assert.equal(f.frames.length, 1);
  assert.equal(replay.nav.finish("FAILED").trouble.length, 1);

  const trip = rig();
  slow(trip);
  let seq = 0;
  const g = failure();
  await trip.pause(g, [() => (seq = trip.send({ command: "retry", waitFor: waits.waitFor! })), () => trip.send({ command: "fail" })]);
  assert.match(trip.reply(seq).refused ?? "", /did not show pageSays\("Total 100"\) within 5 s/);
  assert.equal(g.frames.length, 1);
});

// ══ a field's NAME is text too ══

test("scrub — a credential or an authentication path in a KEY is found, at any depth, and does not survive a rewrite", () => {
  for (const key of [FRONTDOOR, ENCODED, TWICE, LOGIN_AS, `note ${SESSION}`]) {
    assert.equal(mustNotBeStored({ ok: 1, [key]: "x" }), true, "a top-level key");
    assert.equal(mustNotBeStored({ a: [{ b: { [key]: 1 } }] }), true, "a nested key");
    const text = JSON.stringify(scrub({ a: [{ b: { [key]: 1 } }] }));
    for (const forbidden of [SESSION, "front", "secur", "servlet"]) assert.equal(text.includes(forbidden), false);
  }
  assert.equal(mustNotBeStored({ command: "retry", args: ["Save"], waitFor: { look: "pageSays", text: "Total" } }), false);
});

test("secrets — a command whose EXTRA FIELD NAME carries one is rewritten without it and refused, well-formed or not", async () => {
  const r = rig();
  const dir = join(r.dir, "commands");
  r.fake.calls.length = 0;
  await r.pause(failure(), [
    () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "0001.json"), JSON.stringify({ org: "org-a", runId: "run-1", pause: 1, command: "visibleText", [ENCODED]: true }));
      writeFileSync(join(dir, "0002.json"), JSON.stringify({ command: "visibleText", extra: { [LOGIN_AS]: { [`k ${SESSION}`]: 1 } } }));
    },
    () => {},
    () => r.send({ command: "fail" }),
  ]);
  assert.match(r.reply(1).refused ?? "", /was not carried out, and its file was rewritten/);
  assert.match(r.reply(2).refused ?? "", /not a command/);
  const all = everyFileIn(r.dir);
  for (const forbidden of [SESSION, "front", "servlet.su", "secur", "suorgadminid"]) {
    assert.equal(all.includes(forbidden), false, `"${forbidden}" is left in no file`);
  }
  assert.deepEqual(r.fake.calls.filter((c) => c.startsWith("visibleText")), [], "and neither was carried out");
});

// ══ a field NAMED like a secret keeps hiding its value, whatever is done to the name ══

// Opaque on purpose: nothing about its SHAPE says "credential", so only the field's name can hide it.
const OPAQUE = "opaque-test-value-7c41";

test("scrub — the value under a secret-named field is hidden by the name it CAME with, in any case, at any depth", () => {
  for (const key of ["sessionId", "SESSIONID", "SessionId", "password", "accessToken", "sid"]) {
    for (const doc of [{ [key]: OPAQUE }, { a: [{ b: { [key]: OPAQUE } }] }, { [key]: { nested: OPAQUE } }]) {
      const out = JSON.stringify(scrub(doc));
      assert.equal(out.includes(OPAQUE), false, `${key}: the value survived — ${out}`);
      assert.equal(mustNotBeStored(doc), true, `${key}: such a document is not stored as input`);
    }
  }
  assert.deepEqual(scrub({ note: OPAQUE }), { note: OPAQUE }, "the same value under an ordinary name is not a secret");
});

test("secrets — a command carrying an opaque value under a secret-named field: refused, and the file no longer holds the value", async () => {
  const r = rig();
  const dir = join(r.dir, "commands");
  await r.pause(failure(), [
    () => {
      mkdirSync(dir, { recursive: true });
      // 1: a well-formed command with the extra field. 2: not a command at all. 3: nested.
      writeFileSync(join(dir, "0001.json"), JSON.stringify({ org: "org-a", runId: "run-1", pause: 1, command: "visibleText", sessionId: OPAQUE }));
      writeFileSync(join(dir, "0002.json"), JSON.stringify({ SessionId: OPAQUE }));
      writeFileSync(join(dir, "0003.json"), JSON.stringify({ org: "org-a", runId: "run-1", pause: 1, command: "retry", extra: [{ password: OPAQUE }] }));
    },
    () => {},
    () => {},
    () => r.send({ command: "fail" }),
  ]);
  assert.match(r.reply(1).refused ?? "", /was not carried out, and its file was rewritten/);
  assert.match(r.reply(2).refused ?? "", /not a command/);
  assert.match(r.reply(3).refused ?? "", /was not carried out/);
  assert.equal(everyFileIn(r.dir).includes(OPAQUE), false, "the value is in no file — not in the rewritten commands, not in a reply");
  assert.throws(
    () => sendCommand(r.dir, { org: "org-a", runId: "run-1", pause: 1, command: "retry", sessionId: OPAQUE } as never),
    (e: unknown) => e instanceof CommandRefusedError,
  );
});
