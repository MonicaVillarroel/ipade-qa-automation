// The test library's routes since step B3 (docs/REDESIGN.md §11.6, 2026-12-04): the list with inputs, choices from
// the capture, a run started through the queue, the queue itself, and Stop of a run started elsewhere. The port is a
// fake: what the kit decides is tested in scripts/lib/dashboard-tests.test.ts; here, what the server answers.

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAppServer, PAGE_ORG_HEADER, type TestLibraryPort } from "./server";

const fetch = (input: string, init: RequestInit = {}) =>
  globalThis.fetch(input, { ...init, headers: { [PAGE_ORG_HEADER]: "demo", "Content-Type": "application/json", ...((init.headers as Record<string, string> | undefined) ?? {}) } });
const post = (url: string, body: unknown) => fetch(url, { method: "POST", body: JSON.stringify(body) });

/** A refusal as the composition root's port throws it: an error carrying `status`. */
const refusal = (message: string, status: number): Error => Object.assign(new Error(message), { status });

interface Calls {
  check: unknown[];
  start: unknown[];
  stopped: string[];
  elsewhere: unknown[];
  dequeued: string[];
}

/** A fake library: one test without inputs, one with; a queue of one entry; a run that waits once, then ends. */
function fakePort(over: Partial<TestLibraryPort> = {}): { port: TestLibraryPort; calls: Calls; finish: (code: number) => void } {
  const calls: Calls = { check: [], start: [], stopped: [], elsewhere: [], dequeued: [] };
  let finish: (code: number) => void = () => {};
  const port: TestLibraryPort = {
    list: () => [
      { id: "plain", kind: "story", title: "Plain", orgs: ["demo"], door: "ui" },
      { id: "scenario-x", kind: "scenario", title: "X", orgs: ["demo"], inputs: { title: "X", fields: [] }, samplesProven: { proven: 0, of: 1 } },
    ],
    sessions: () => [{ test: "far-away", kind: "run", since: "2026-12-04T10:00:00Z", pid: 4242, by: "a command line or a chat (pid 4242)" }],
    check: (id, o) => {
      calls.check.push({ id, ...o });
      if (id === "unknown") throw refusal("no test unknown", 404);
      if (o.sample === "bad") throw refusal('no sample "bad"', 400);
      if (o.inputs !== undefined && id === "plain") throw refusal("this test declares no inputs", 400);
    },
    start: (id, o, onEvent) => {
      calls.start.push({ id, ...o });
      onEvent({ ev: "queued", position: 2, why: "1 entry is ahead of it", entry: "e-1" });
      const finished = new Promise<{ code: number }>((r) => (finish = (code) => r({ code })));
      return { entry: "e-1", running: () => true, stop: () => void calls.stopped.push(id), finished };
    },
    choices: (id, field, o) => {
      if (field === "country") throw refusal("field country takes no choices from the capture", 400);
      if (id === "stale") throw refusal("capture of another org", 409);
      return { test: id, field, products: o.products ?? [], capture: { id: "cap-1", ageDays: 1 }, choices: [{ code: "FLAT1" }] };
    },
    queue: () => ({
      live: [{ entry: "e-1", test: "scenario-x", kind: "run", state: "queued", position: 1, resource: "browser", by: "this dashboard", sample: "flat-us", enqueuedAt: "2026-12-04T10:00:00Z", alone: false }],
      skipped: [{ entry: "e-2", test: "handed", kind: "run", state: "queued", position: null, resource: "browser", by: "a dashboard that is gone", enqueuedAt: "2026-12-04T09:00:00Z", alone: false }],
    }),
    dequeue: (_org, entry) => {
      calls.dequeued.push(entry);
      return { removed: entry === "e-1", stopped: null };
    },
    stopElsewhere: (_org, t) => {
      calls.elsewhere.push(t);
      if (t.id === "a-walk") throw refusal("a walk is stopped by its own session", 409);
      return { pid: t.pid ?? 4242, test: t.id ?? "far-away", kind: "run" };
    },
    ...over,
  };
  return { port, calls, finish: (code) => finish(code) };
}

async function withTests<T>(port: TestLibraryPort, fn: (base: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "rlm-app-tests-"));
  mkdirSync(join(root, "org"), { recursive: true });
  mkdirSync(join(root, "public"), { recursive: true });
  writeFileSync(join(root, "org", "demo.json"), JSON.stringify({ org: "demo", alias: "demo", instanceUrl: "https://example.my.salesforce.com", isSandbox: true, authMethod: "sf-cli" }));
  writeFileSync(join(root, "public", "index.html"), "<h1>ui</h1>");
  const app = createAppServer({ engagementRoot: root, orgConfigPath: join(root, "org", "demo.json"), publicDir: join(root, "public"), port: 0, tests: port });
  const { host, port: p } = await app.listen();
  try {
    return await fn(`http://${host}:${p}`);
  } finally {
    await app.close();
  }
}

/** The SSE frames of a response, read to its end. */
async function frames(r: Response): Promise<Array<Record<string, unknown>>> {
  const text = await r.text();
  return text
    .split("\n\n")
    .filter((f) => f.startsWith("data: "))
    .map((f) => JSON.parse(f.slice(6)) as Record<string, unknown>);
}

test("GET /api/tests — the port's list as it is (a test without inputs unchanged), the queue's tests and who holds each session", async () => {
  const { port } = fakePort();
  await withTests(port, async (base) => {
    const r = (await (await fetch(`${base}/api/tests`)).json()) as Record<string, unknown>;
    const tests = r["tests"] as Array<Record<string, unknown>>;
    assert.deepEqual(tests[0], { id: "plain", kind: "story", title: "Plain", orgs: ["demo"], door: "ui" }, "no key added to a test without inputs");
    assert.deepEqual(r["durations"], {}, "a test with no finished run has no time, not a guess");
    assert.deepEqual(r["running"], ["far-away"]);
    assert.deepEqual(r["queued"], ["scenario-x", "handed"]);
    assert.deepEqual(r["sessions"], [{ test: "far-away", kind: "run", since: "2026-12-04T10:00:00Z", pid: 4242, by: "a command line or a chat (pid 4242)" }]);
  });
});

test("POST /api/tests/run — refusals before anything is queued: no id, a wrong flag type, the kit's own (400, 404)", async () => {
  const { port, calls } = fakePort();
  await withTests(port, async (base) => {
    assert.equal((await post(`${base}/api/tests/run`, {})).status, 400);
    assert.equal((await post(`${base}/api/tests/run`, { id: "plain", keep: "yes" })).status, 400);
    assert.equal((await post(`${base}/api/tests/run`, { id: "plain", follow: 1 })).status, 400);
    const bad = await post(`${base}/api/tests/run`, { id: "scenario-x", sample: "bad" });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'no sample "bad"', refused: true });
    assert.equal((await post(`${base}/api/tests/run`, { id: "plain", inputs: { country: "US" } })).status, 400, "inputs for a test that declares none");
    assert.equal((await post(`${base}/api/tests/run`, { id: "unknown" })).status, 404);
    assert.equal(calls.start.length, 0, "nothing was started or queued");
  });
});

test("POST /api/tests/run — a test without inputs runs as before: the same stream, plus where it waits", async () => {
  const { port, calls, finish } = fakePort();
  await withTests(port, async (base) => {
    const pending = post(`${base}/api/tests/run`, { id: "plain", keep: true });
    await new Promise((r) => setTimeout(r, 50));
    finish(0);
    const f = await frames(await pending);
    assert.deepEqual(f[0], { type: "queued", position: 2, why: "1 entry is ahead of it", entry: "e-1" });
    assert.deepEqual(f.at(-1), { type: "exit", code: 0 });
    assert.deepEqual(calls.start, [{ id: "plain", org: "demo", keep: true }], "no sample, no inputs: the run of before");
  });
});

test("POST /api/tests/run — a sample or own values go to the port; follow:false answers 202 at once with the entry", async () => {
  const { port, calls, finish } = fakePort();
  await withTests(port, async (base) => {
    const r = await post(`${base}/api/tests/run`, { id: "scenario-x", inputs: { country: "US" }, follow: false });
    assert.equal(r.status, 202);
    assert.deepEqual(await r.json(), { queued: true, id: "scenario-x", entry: "e-1", position: 2 });
    assert.deepEqual(calls.start, [{ id: "scenario-x", org: "demo", keep: false, inputs: { country: "US" } }]);
    assert.equal((await post(`${base}/api/tests/run`, { id: "scenario-x", sample: "flat-us" })).status, 409, "already waiting or running from this dashboard");
    finish(0);
  });
});

test("GET /api/tests/choices — a capture-backed field answers; refusals keep their status", async () => {
  const { port } = fakePort();
  await withTests(port, async (base) => {
    assert.equal((await fetch(`${base}/api/tests/choices?id=scenario-x`)).status, 400, "the field is required");
    const ok = (await (await fetch(`${base}/api/tests/choices?id=scenario-x&field=products.attributes&products=A,%20B`)).json()) as Record<string, unknown>;
    assert.deepEqual(ok["products"], ["A", "B"]);
    assert.equal((await fetch(`${base}/api/tests/choices?id=scenario-x&field=country`)).status, 400);
    assert.equal((await fetch(`${base}/api/tests/choices?id=stale&field=products`)).status, 409);
  });
});

test("GET /api/queue and POST /api/queue/remove — the real entries; a bad id is 400, one gone meanwhile 404", async () => {
  const { port, calls } = fakePort();
  await withTests(port, async (base) => {
    const q = (await (await fetch(`${base}/api/queue`)).json()) as { org: string; live: unknown[]; skipped: unknown[] };
    assert.equal(q.org, "demo");
    assert.equal(q.live.length, 1);
    assert.equal(q.skipped.length, 1);
    assert.equal((await post(`${base}/api/queue/remove`, { entry: "../x" })).status, 400);
    assert.equal((await post(`${base}/api/queue/remove`, { entry: "e-9" })).status, 404);
    const ok = await post(`${base}/api/queue/remove`, { entry: "e-1" });
    assert.equal(ok.status, 200);
    assert.deepEqual(calls.dequeued, ["e-9", "e-1"]);
  });
});

test("GET /api/operations — the strip's queued lines are the queue's entries, each with the entry a Remove names", async () => {
  const { port } = fakePort();
  await withTests(port, async (base) => {
    const ops = (await (await fetch(`${base}/api/operations`)).json()) as { queued: Array<Record<string, unknown>>; active: Array<Record<string, unknown>> };
    const lines = ops.queued.filter((q) => q["plane"] === "test");
    assert.deepEqual(
      lines.map((l) => [l["entry"], l["detail"], l["position"], l["by"], l["resource"]]),
      [
        ["e-1", "scenario-x · sample flat-us", 1, "this dashboard", "browser"],
        ["e-2", "handed", null, "a dashboard that is gone", "browser"],
      ],
    );
    assert.equal(ops.active.find((a) => a["plane"] === "test")!["by"], "a command line or a chat (pid 4242)");
  });
});

test("POST /api/tests/stop — this dashboard's run by its handle; any other by the port (SIGTERM at its slot's pid); refusals", async () => {
  const { port, calls, finish } = fakePort();
  await withTests(port, async (base) => {
    assert.equal((await post(`${base}/api/tests/stop`, {})).status, 400);
    assert.equal((await post(`${base}/api/tests/stop`, { pid: "12" })).status, 400);
    const far = await post(`${base}/api/tests/stop`, { pid: 4242 });
    assert.equal(far.status, 200);
    assert.deepEqual(await far.json(), { stopped: true, by: "elsewhere", pid: 4242, test: "far-away", kind: "run" });
    assert.equal((await post(`${base}/api/tests/stop`, { id: "a-walk" })).status, 409);
    await post(`${base}/api/tests/run`, { id: "plain", follow: false });
    const own = await post(`${base}/api/tests/stop`, { id: "plain" });
    assert.deepEqual(await own.json(), { stopped: true, by: "this dashboard" });
    assert.deepEqual(calls.stopped, ["plain"]);
    assert.deepEqual(calls.elsewhere, [{ pid: 4242 }, { id: "a-walk" }]);
    finish(143);
  });
});

test("/api/tests/waiting is gone: the page's waiting line became the queue", async () => {
  const { port } = fakePort();
  await withTests(port, async (base) => {
    assert.equal((await post(`${base}/api/tests/waiting`, { ids: ["a"] })).status, 404);
  });
});

test("POST /api/restart — refused while a run of this dashboard runs, not for runs that only wait (they are handed over)", async () => {
  const waiting = fakePort({ ownRuns: () => [{ test: "w", running: false }] });
  await withTests(waiting.port, async (base) => {
    const r = await post(`${base}/api/restart`, {});
    assert.notEqual(r.status, 409, "a waiting run does not hold a restart");
  });
  const running = fakePort({ ownRuns: () => [{ test: "r", running: true }] });
  await withTests(running.port, async (base) => {
    const r = await post(`${base}/api/restart`, {});
    assert.equal(r.status, 409);
    assert.match(((await r.json()) as { message: string }).message, /\(r\)/);
  });
});
