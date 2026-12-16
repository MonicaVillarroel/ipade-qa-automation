// Unit tests of the server-call watcher, with a fake browser context: no browser, no org, short timeouts.
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { BrowserContext, Page } from "playwright";
import { untilQuiet, watchServerCalls } from "./wait";

const TOKEN = "SECRET-TOKEN-123";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const page = { waitForTimeout: (ms: number) => sleep(ms) } as unknown as Page;

/** A fake Aura request carrying the given actions in its body, the way Lightning batches them. */
const aura = (...actions: string[]) => {
  const message = JSON.stringify({ actions: actions.map((a, i) => ({ id: `${i};a`, descriptor: `serviceComponent://ui.some.Controller/ACTION$${a}`, params: {} })) });
  const body = `message=${encodeURIComponent(message)}&aura.token=${TOKEN}`;
  return { url: () => "https://example.my.salesforce.com/aura?r=1", postData: () => body, resourceType: () => "xhr", failure: () => ({ errorText: "net::ERR_FAILED" }) };
};
const rest = (path: string) => ({ url: () => `https://example.my.salesforce.com${path}`, postData: () => null, resourceType: () => "fetch", failure: () => null });

function harness(o: { stuckMs?: number; hangs?: string[] } = {}) {
  const ctx = new EventEmitter();
  const lines: string[] = [];
  const calls = watchServerCalls(ctx as unknown as BrowserContext, (l) => lines.push(l), { stuckMs: o.stuckMs ?? 100, ...(o.hangs ? { hangs: o.hangs } : {}) });
  const send = (r: object) => ctx.emit("request", r);
  const answer = (r: object) => {
    ctx.emit("response", { request: () => r, status: () => 200, text: async () => '{"actions":[{"state":"SUCCESS"}]}' });
    ctx.emit("requestfinished", r);
  };
  const fail = (r: object) => ctx.emit("requestfailed", r);
  return { calls, lines, send, answer, fail };
}
const wait = { quietMs: 40, timeoutMs: 300, graceMs: 0 };

test("all calls answered: settled after the quiet window", async () => {
  const h = harness();
  const r = aura("getRecord");
  h.send(r);
  setTimeout(() => h.answer(r), 30);
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, wait), true);
  assert.ok(Date.now() - t0 >= 30 + 40 - 5, "waited for the answer and the quiet window");
  assert.deepEqual(h.calls.last(), { settled: true, ms: h.calls.last()!.ms, pending: [], leftBehind: [] });
  assert.deepEqual(h.lines, []);
});

test("an unanswered save: not settled, false at the timeout, named; it is not aged out", async () => {
  const h = harness({ stuckMs: 50 });
  h.send(aura("saveRecord"));
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, wait), false);
  assert.ok(Date.now() - t0 >= 300, "held to the timeout, past the hanging-read cut-off");
  assert.deepEqual(h.calls.last()!.pending, ["saveRecord"]);
  assert.equal(h.lines.length, 1);
  assert.match(h.lines[0]!, /^not settled after \d+ s: still in flight: saveRecord/);
  // The next wait does not wait on it again, but still says not settled.
  const t1 = Date.now();
  assert.equal(await h.calls.settled(page, wait), false);
  assert.ok(Date.now() - t1 < 200, "a call that outlived a wait does not hold the next one");
  assert.deepEqual(h.calls.last()!.pending, ["saveRecord"]);
  assert.match(h.lines[1]!, /^not settled: still in flight: saveRecord/);
});

test("a slow save answered after the cut-off: the wait holds until it is answered", async () => {
  const h = harness({ stuckMs: 50 });
  const r = aura("saveRecord");
  h.send(r);
  setTimeout(() => h.answer(r), 150);
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, wait), true);
  assert.ok(Date.now() - t0 >= 150 + 40 - 5, "settled only after the answer and a quiet window");
});

test("an unanswered known hanging read: settled after the cut-off, named as left behind once", async () => {
  const h = harness({ stuckMs: 100 });
  h.send(aura("getPromotionDetails"));
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, wait), true);
  const took = Date.now() - t0;
  assert.ok(took >= 95 && took < 250, `settled at the cut-off (${took} ms)`);
  assert.deepEqual(h.calls.last()!.leftBehind, ["getPromotionDetails"]);
  assert.equal(h.lines.length, 1);
  assert.match(h.lines[0]!, /left behind .*getPromotionDetails/);
  // Next wait: still named, not said again.
  assert.equal(await h.calls.settled(page, wait), true);
  assert.deepEqual(h.calls.last()!.leftBehind, ["getPromotionDetails"]);
  assert.equal(h.lines.length, 1);
});

test("the Approvals tab's orchestration read is a known hanging read by default", async () => {
  const h = harness({ stuckMs: 50 });
  h.send(aura("getOrchestrationInstanceCollection"));
  assert.equal(await h.calls.settled(page, wait), true);
  assert.deepEqual(h.calls.last()!.leftBehind, ["getOrchestrationInstanceCollection"]);
});

test("the list of hanging reads is a parameter", async () => {
  const h = harness({ stuckMs: 50, hangs: ["getOther"] });
  h.send(aura("getPromotionDetails"));
  assert.equal(await h.calls.settled(page, wait), false, "not on the given list: counts like a save");
  const g = harness({ stuckMs: 50, hangs: ["getOther"] });
  g.send(aura("getOther"));
  assert.equal(await g.calls.settled(page, wait), true);
});

test("a batch carrying a save and a hanging read counts as a save", async () => {
  const h = harness({ stuckMs: 50 });
  h.send(aura("getPromotionDetails", "saveRecord"));
  assert.equal(await h.calls.settled(page, wait), false);
  assert.deepEqual(h.calls.last()!.pending, ["getPromotionDetails+saveRecord"]);
  assert.deepEqual(h.calls.last()!.leftBehind, []);
});

test("a hanging read beside a save in another request: the wait holds for the save only", async () => {
  const h = harness({ stuckMs: 60 });
  const save = aura("saveRecord");
  h.send(aura("getPromotionDetails"));
  h.send(save);
  setTimeout(() => h.answer(save), 120);
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, wait), true);
  assert.ok(Date.now() - t0 >= 120 + 40 - 5);
  assert.deepEqual(h.calls.last()!.leftBehind, ["getPromotionDetails"]);
});

test("a call that fails on the network stops counting and is logged", async () => {
  const h = harness();
  const r = aura("saveRecord");
  h.send(r);
  setTimeout(() => h.fail(r), 20);
  assert.equal(await h.calls.settled(page, wait), true);
  assert.equal(h.lines.length, 1);
  assert.match(h.lines[0]!, /^call failed on the network: saveRecord — net::ERR_FAILED/);
});

test("many calls in sequence: settled after the last answer and a quiet window", async () => {
  const h = harness();
  const t0 = Date.now();
  // Each call is sent as the one before is answered: ten calls, 15 ms apart, the page never quiet for 40 ms.
  for (let i = 0; i < 10; i++) {
    setTimeout(() => {
      const r = i % 2 ? aura(`act${i}`) : rest(`/services/data/v62.0/query/q${i}`);
      h.send(r);
      setTimeout(() => h.answer(r), 10);
    }, i * 15);
  }
  await sleep(5);
  assert.equal(await h.calls.settled(page, wait), true);
  assert.ok(Date.now() - t0 >= 9 * 15 + 10 + 40 - 5, "not before the last call and its quiet window");
  assert.equal(h.calls.sent(), 10);
  assert.equal(h.calls.inFlight(), 0);
});

test("the grace: a wait right after a click sees a request that arrives a moment later", async () => {
  const h = harness();
  await sleep(60); // the page has been quiet for longer than the quiet window
  const r = aura("saveRecord");
  setTimeout(() => h.send(r), 20);
  setTimeout(() => h.answer(r), 100);
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, { ...wait, graceMs: 50 }), true);
  assert.ok(Date.now() - t0 >= 100 + 40 - 5, "waited for the late request");
});

test("beacons and static files are not counted; the body's token never reaches a log line", async () => {
  const h = harness();
  h.send(rest("/aura?r=2&instrumentation"));
  h.send({ url: () => "https://example.my.salesforce.com/static/x.js", postData: () => null, resourceType: () => "script", failure: () => null });
  assert.equal(h.calls.sent(), 0);
  h.send(aura("saveRecord"));
  await h.calls.settled(page, { ...wait, timeoutMs: 80 });
  assert.ok(h.lines.length > 0);
  assert.ok(h.lines.every((l) => !l.includes(TOKEN)));
});

// ── the strict wait behind `run.quiet` (2026-12-03) ──
//
// Scale: 10 ms here stand for 1 s. Until 2026-12-03 `quiet` was two opportunistic waits; a save that outlived the
// first made the second return false at once, and the message said "a minute after".

test("strict: a call that outlived an earlier wait is waited on again, for the whole budget", async () => {
  const h = harness({ stuckMs: 50 });
  const r = aura("saveRecord");
  h.send(r);
  assert.equal(await h.calls.settled(page, { ...wait, timeoutMs: 60 }), false, "the opportunistic wait gives up and marks it");
  setTimeout(() => h.answer(r), 50);
  // The opportunistic wait keeps its behaviour: false at once on a call that outlived a wait.
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, wait), false);
  assert.ok(Date.now() - t0 < 40, "opportunistic: not waited on");
  // The strict one waits until it is answered.
  assert.equal(await h.calls.settled(page, { ...wait, strict: true }), true);
  assert.equal(h.calls.inFlight(), 0);
});

test("strict: a known hanging read past its cut-off is still left behind", async () => {
  const h = harness({ stuckMs: 60 });
  h.send(aura("getPromotionDetails"));
  const t0 = Date.now();
  assert.equal(await h.calls.settled(page, { ...wait, strict: true }), true);
  assert.ok(Date.now() - t0 < 250);
});

test("untilQuiet: a save answered '5 s' into the wait, after it outlived an earlier wait: quiet, no error", async () => {
  const h = harness({ stuckMs: 50 });
  const r = aura("saveRecord");
  h.send(r);
  assert.equal(await h.calls.settled(page, { ...wait, timeoutMs: 60 }), false);
  setTimeout(() => h.answer(r), 50);
  const t0 = Date.now();
  await untilQuiet(h.calls, page, "Save", { budgetMs: 300, quietMs: 40, graceMs: 0 });
  const took = Date.now() - t0;
  assert.ok(took >= 50 + 40 - 5 && took < 300, `waited for the answer and a quiet window (${took} ms)`);
});

test("untilQuiet: a save that never answers fails after the stated budget, and the message says the time waited", async () => {
  const h = harness({ stuckMs: 50 });
  h.send(aura("saveRecord"));
  assert.equal(await h.calls.settled(page, { ...wait, timeoutMs: 60 }), false);
  const t0 = Date.now();
  await assert.rejects(untilQuiet(h.calls, page, "Save", { budgetMs: 200, quietMs: 40, graceMs: 0 }), (e: Error) => {
    assert.match(e.message, /^the page had not gone quiet 0\.\d s after Save: still in flight: saveRecord\./);
    return true;
  });
  assert.ok(Date.now() - t0 >= 200, "the whole budget was waited");
});
