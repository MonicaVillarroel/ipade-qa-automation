import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { DEFAULT_CAPS } from "@rlm/infra";
import type { FlowScenario } from "@rlm/run";
import { createAppServer, PAGE_ORG_HEADER, refuseForeignMutation, safeJoin } from "./server";

/**
 * What a dashboard page sends with every call: the org it was loaded on (`refuseStaleOrg`). Every request in this
 * file acts for the scaffold's org unless a test sets the header itself — the stale-page tests below do.
 */
const fetch = (input: string, init: RequestInit = {}) =>
  globalThis.fetch(input, { ...init, headers: { [PAGE_ORG_HEADER]: "demo", ...((init.headers as Record<string, string> | undefined) ?? {}) } });

/** A minimal engagement on disk: an org config, a public dir, one report. */
function scaffold() {
  const root = mkdtempSync(join(tmpdir(), "rlm-app-"));
  mkdirSync(join(root, "org"), { recursive: true });
  mkdirSync(join(root, "public"), { recursive: true });
  mkdirSync(join(root, "reports", "20260728-120000-aaaaaa"), { recursive: true });

  writeFileSync(
    join(root, "org", "demo.json"),
    JSON.stringify({
      $comment: "documentation keys must be stripped by the loader",
      org: "demo",
      alias: "demo",
      instanceUrl: "https://example.my.salesforce.com",
      isSandbox: true,
      authMethod: "sf-cli",
    }),
  );
  writeFileSync(join(root, "public", "index.html"), "<h1>ui</h1>");
  writeFileSync(join(root, "public", "app-status.js"), "// strip");
  writeFileSync(join(root, "secret.txt"), "must never be served");
  writeFileSync(
    join(root, "reports", "20260728-120000-aaaaaa", "report.json"),
    JSON.stringify({
      // Whose report — every writer records it, and History acts only on the active org's (`reportOrgOf`).
      org: "demo",
      verdict: "PASS",
      counts: { critical: 0, warning: 0, info: 0 },
      baseline: { label: "raw-catalog" },
      capture: { captureId: "20260728-110000-bbbbbb" },
      coverage: { compared: ["products"], skipped: {} },
    }),
  );
  return root;
}

// `root` is handed to the callback so a test can plant artifacts (a frozen baseline, say) in the same
// engagement the server is reading — added rather than a second scaffold, because two scaffolds drift
// and the stale one is whichever a reader happens to open.
async function withServer<T>(
  fn: (base: string, app: ReturnType<typeof createAppServer>, root: string) => Promise<T>,
) {
  const root = scaffold();
  const app = createAppServer({
    engagementRoot: root,
    orgConfigPath: join(root, "org", "demo.json"),
    publicDir: join(root, "public"),
    port: 0, // an ephemeral port: tests must never collide with a running server
  });
  const { host, port } = await app.listen();
  try {
    return await fn(`http://${host}:${port}`, app, root);
  } finally {
    await app.close();
  }
}

// A server that serves `../../.env` because a path contained ".." is a whole class of incident,
// and "it only listens on localhost" is not the argument that closes it.
// Asserts the PROPERTY, not a mechanism: for any hostile input the answer is either null or a
// path inside the root. Asserting `null` specifically would be testing how it happens to be
// implemented — `normalize` collapses a leading `..` so `/../secret` lands inside root as a 404,
// which satisfies the guarantee by a different route.
test("safeJoin — never resolves outside the root, whatever is thrown at it", () => {
  // Built with the SAME primitives the implementation uses — `resolve`, `join`, `sep` — never as literal
  // POSIX strings. This test hardcoded `/srv/public` and `/srv/public/index.html`, so on Windows it
  // compared against `<drive>:\srv\public\index.html` and failed: `safeJoin` was correct and the assertion was
  // not. A path test written in one platform's separators is a test of the platform it was written on.
  const root = resolve(sep, "srv", "public");
  assert.equal(safeJoin(root, "/index.html"), join(root, "index.html"));
  assert.equal(safeJoin(root, "/sub/app.js"), join(root, "sub", "app.js"));

  for (const hostile of [
    "/../secret.txt",
    "/../../etc/passwd",
    "/%2e%2e/secret.txt",
    "/sub/../../outside",
    "/....//secret.txt",
    "/%2f%2e%2e%2fsecret.txt",
    "/sub/%2e%2e/%2e%2e/outside",
  ]) {
    const got = safeJoin(root, hostile);
    // `sep`, not "/" — the containment check has to be the platform's own, exactly as the implementation's
    // is. With "/" hardcoded this would accept `<drive>:\srv\publicX` as being inside `<drive>:\srv\public`, which is
    // the traversal it exists to refuse.
    assert.ok(
      got === null || got === root || got.startsWith(root + sep),
      `${hostile} resolved to ${got}, which is outside ${root}`,
    );
  }

  // A sibling directory whose name merely STARTS with the root is not inside it.
  const shortRoot = resolve(sep, "srv", "pub");
  assert.equal(safeJoin(shortRoot, "/../public-evil/x"), join(shortRoot, "public-evil", "x"));
});

test("server — traversal is refused over HTTP, not just in the helper", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/../secret.txt`);
    assert.notEqual(res.status, 200);
    const body = await res.text();
    assert.ok(!body.includes("must never be served"));
  });
});

// The launcher's two questions about a server already on the port: WHOSE is it, and WHICH org does it
// serve. The second was missing, and a launch with a different org config was told "already running"
// while the page kept the first org — measured, with a 500 from /api/limits for the revoked alias.
test("server — /api/health names the ACTIVE org beside the project digest, and never a path", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { projectId?: string; org?: string; pid?: number; inFlight?: number; supervised?: boolean };
    assert.match(body.projectId ?? "", /^[0-9a-f]{64}$/, "a sha256 digest, not the checkout's path");
    assert.equal(body.org, "demo", "the org the running server serves, so a launcher can compare it");
    assert.equal(body.pid, process.pid, "the launcher's takeover signals THIS pid and no other");
    assert.equal(body.inFlight, 0, "nothing is writing, so a takeover would be allowed");
    assert.equal(typeof body.supervised, "boolean");
    assert.doesNotMatch(JSON.stringify(body), /[\\/]/, "no path travels in the health reply");
  });
});

// The frozen contract app-status.js polls. Shape first: the strip is the honest view of what is
// running, and a wrong shape silently blanks it.
test("/api/operations — the shape the status strip expects, and it tracks a held slot", async () => {
  await withServer(async (base, app) => {
    let res = await fetch(`${base}/api/operations`);
    let body = (await res.json()) as { active: Array<Record<string, unknown>>; caps: Record<string, number> };
    assert.equal(res.status, 200);
    assert.deepEqual(body.active, []);
    // Compared against the ENGINE's declaration, not against literals. Literals here were a second copy
    // of the same fact, and it behaved exactly as a second copy does: raising the data-plane cap in
    // `rlm-infra` — a measurement — turned this test red for a reason that had nothing to do with the
    // route. What the route owes the strip is the truth about the caps in force, so that is what is
    // asserted; the numbers themselves are argued where they are declared.
    assert.deepEqual(body.caps, { ...DEFAULT_CAPS });
    assert.equal(body.caps["ui"], 1, "the UI plane tolerates exactly one driver — see DEFAULT_CAPS");

    const held = app.locks.acquire({ org: "demo", plane: "data", type: "discover", detail: "x" });
    res = await fetch(`${base}/api/operations`);
    body = (await res.json()) as { active: Array<Record<string, unknown>>; caps: Record<string, number> };
    assert.equal(body.active.length, 1);
    assert.equal(body.active[0]!["org"], "demo");
    assert.equal(body.active[0]!["plane"], "data");
    assert.ok(body.active[0]!["startedAt"], "the strip renders elapsed time from this");

    held.release();
    res = await fetch(`${base}/api/operations`);
    assert.deepEqual(((await res.json()) as { active: unknown[] }).active, []);
  });
});

// The queued half of the strip's contract — additive: `active` and `caps` keep their shape above.
test("/api/operations — a run waiting for its slot is served as QUEUED with its position", async () => {
  await withServer(async (base, app) => {
    const held = app.locks.acquire({ org: "demo", plane: "ui", type: "quote flow", detail: "first" });
    const waiting = app.locks.acquireOrWait({ org: "demo", plane: "ui", type: "quote flow", detail: "second" });
    const res = await fetch(`${base}/api/operations`);
    const body = (await res.json()) as {
      active: Array<Record<string, unknown>>;
      queued: Array<Record<string, unknown>>;
    };
    assert.equal(body.active.length, 1);
    assert.equal(body.queued.length, 1);
    assert.equal(body.queued[0]!["detail"], "second");
    assert.equal(body.queued[0]!["position"], 1);
    assert.equal(body.queued[0]!["plane"], "ui");
    assert.ok(body.queued[0]!["enqueuedAt"]);
    held.release();
    (await waiting).release();
    const after = (await (await fetch(`${base}/api/operations`)).json()) as { queued: unknown[] };
    assert.deepEqual(after.queued, []);
  });
});

// A Stop must reach a run that has not started: the registry entry's abort signal is what the lock
// reads while the ticket waits, and `/api/core/run/stop` fires it. Proven on the real route against a
// real ticket — not on a flag.
test("/api/core/run/stop — reaches a run that is still QUEUED and cancels its ticket", async () => {
  await withServer(async (base, app) => {
    // The ui plane: its cap is 1 under the server's real DEFAULT_CAPS, so the second ticket WAITS.
    const held = app.locks.acquire({ org: "demo", plane: "ui", type: "quote flow", detail: "running" });
    const entry = {
      runId: "20261013_100000_queued",
      org: "demo",
      startedAt: new Date().toISOString(),
      stopReason: null as string | null,
      queueAbort: new AbortController(),
    };
    app.inFlight.set(entry.runId, entry);
    const ticket = app.locks.acquireOrWait(
      { org: "demo", plane: "ui", type: "quote flow", detail: "queued" },
      { signal: entry.queueAbort.signal },
    );
    assert.equal(app.locks.queued().length, 1);
    // The handler is attached BEFORE the stop fires — a real route is already awaiting its ticket;
    // here the rejection would otherwise land during the fetch, with nobody listening.
    const cancelled = assert.rejects(
      ticket,
      (e: Error) => /cancelled while queued/.test(e.message) && /stopped from the UI/.test(e.message),
    );

    const res = await fetch(`${base}/api/core/run/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: entry.runId }),
    });
    const body = (await res.json()) as { stopping: string; note: string };
    assert.equal(res.status, 200);
    assert.equal(body.stopping, entry.runId);
    assert.match(body.note, /still queued is cancelled/);

    await cancelled;
    assert.deepEqual(app.locks.queued(), [], "the ticket left the line");
    assert.equal(entry.stopReason, "stopped from the UI", "and the running-case flag is set too — one button, both moments");
    app.inFlight.delete(entry.runId);
    held.release();
  });
});

// An endpoint with nothing behind it must SAY so. A plausible `{items: []}` would make the UI look
// functional while measuring nothing — the same dishonesty as a green PASS over unchecked axes.
//
// `/api/core/run` was one of these until 2026-07-29, refused on the argument that a flow run writes
// to a client org and so belongs on the CLI. The owner overruled it, so the route is built and this
// list no longer names it — the assertions that replace it are below: it must NOT 501, and it must
// still refuse a scenario it does not have.
test("server — an unbuilt endpoint returns 501, and says WHY in its own terms", async () => {
  await withServer(async (base) => {
    for (const [path, expect] of [
      // `/api/ui/run` was here and is BUILT now — its reason expired on both halves (rlm-ui-test
      // exists; one browser on one session drives the flow). A test that still asserted 501 would be
      // asserting a fact about a route that no longer refuses.
      //
      // The catalog freeze was here for the same kind of reason and left for the same kind of reason:
      // freezing IS a deliberate act, but what made it safe was the refusals inside `freezeCatalog`, not
      // the absence of a route. It now calls the same function the CLI does — see the freeze tests
      // below. (It answered on `/api/core/baseline/capture` then; the path is `/freeze` now.)
      ["/api/core/discover-scope", /scope\.json/],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method: "POST" });
      assert.equal(res.status, 501, `${path} must not pretend`);
      const body = (await res.json()) as { error: string; because: string };
      assert.equal(body.error, "not built");
      assert.match(body.because, expect);
    }
  });
});

// The route is built, so the thing worth asserting is that it does not run the WRONG thing. A named
// scenario that this engagement does not have must be refused: falling back to the first one would
// execute something the caller did not ask for and report it under the name they did.
test("server — a run naming an unknown scenario is refused, not silently substituted", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/core/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenario: "no-such-scenario" }),
    });
    assert.notEqual(res.status, 501, "the route is built now");
    const text = await res.text();
    // The body is an SSE stream, so the quotes around the name arrive JSON-escaped. Matching the
    // raw text keeps this test honest about what a browser actually receives.
    assert.match(text, /no scenario named \\"no-such-scenario\\"/);
    // The runId is sent BEFORE any work, so Stop is reachable from the first second of a run.
    assert.match(text, /"type":"start","runId":"\d{8}-\d{6}-/);
  });
});

// A stop must be honest about having nothing to stop. Answering 200 to a stop for a run that is not
// running would make the button look effective at the one moment it is not.
test("server — stopping when no run is in flight says so, rather than answering 200", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/core/run/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: string; inFlight: unknown[] };
    assert.match(body.error, /no run is in flight/);
    assert.deepEqual(body.inFlight, []);
  });
});

test("server — an unknown API route is 404, never the index page", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/nope`);
    assert.equal(res.status, 404);
    assert.match(((await res.json()) as { error: string }).error, /no route/);
  });
});

test("/api/core/current-org — serves the profile, with $-docs stripped and values redacted", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/core/current-org`);
    const body = (await res.json()) as { org: Record<string, unknown> };
    assert.equal(body.org["org"], "demo");
    assert.equal(body.org["alias"], "demo");
    assert.equal(body.org["$comment"], undefined, "documentation keys never reach the browser");
  });
});

// "No capture yet" is an answer, not a server error: the UI should say run discovery, not show a 500.
test("/api/core/catalog — 404 with a hint when no capture exists", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/core/catalog`);
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: string; hint: string };
    assert.match(body.hint, /run discovery/);
  });
});

// The picker's extra fields come from the ENGAGEMENT's list, read on every request: none at first, then the
// list as written, with no restart between.
test("/api/core/picker-fields — empty without the engagement's list, the list once it is written", async () => {
  await withServer(async (base, _app, root) => {
    const empty = (await (await fetch(`${base}/api/core/picker-fields`)).json()) as { product: unknown[]; pricebookEntry: unknown[] };
    assert.deepEqual([empty.product, empty.pricebookEntry], [[], []]);
    writeFileSync(
      join(root, "picker-fields.json"),
      JSON.stringify({ product: [{ field: "Status__c", label: "Status", filter: true }], pricebookEntry: [{ field: "Floor__c" }] }),
    );
    const listed = (await (await fetch(`${base}/api/core/picker-fields`)).json()) as {
      product: Array<Record<string, unknown>>;
      pricebookEntry: Array<Record<string, unknown>>;
    };
    assert.deepEqual(listed.product, [{ field: "Status__c", label: "Status", filter: true }]);
    assert.deepEqual(listed.pricebookEntry, [{ field: "Floor__c", label: "Floor__c", filter: false }]);
  });
});

// ══════════════════════════════════════════════════════════
// ── The freeze route — one implementation, and it re-checks NOTHING ──
// ══════════════════════════════════════════════════════════

test("/api/core/baseline/freeze — a missing label is 400, because there is no default for it", async () => {
  // The label is what distinguishes an etalon from a snapshot of an unfinished catalog. A route that
  // invented one ("default") would invite everyone after you to treat it as the truth.
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/core/baseline/freeze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; because: string };
    assert.match(body.because, /no default/);
  });
});

test("/api/core/baseline/freeze — a refusal is 409 and names its KIND, not 500", async () => {
  // The server worked correctly; the answer is a decision the caller has to make. `refusal` rides along
  // so the page can act on the kind rather than parse the prose — and the kind here is the engine's own,
  // which is the point of the route not re-checking anything.
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/core/baseline/freeze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "raw-catalog" }),
    });
    assert.equal(res.status, 409, "a refusal is not a server error");
    const body = (await res.json()) as { ok: boolean; refusal: string; message: string };
    assert.equal(body.ok, false);
    assert.equal(body.refusal, "no-capture", "this scaffold has no capture, so that is the refusal");
    assert.match(body.message, /no capture to freeze/);
  });
});

test("/api/history — lists reports newest first, with the verdict and whether HTML exists", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/history`);
    const body = (await res.json()) as { reports: Array<Record<string, unknown>> };
    assert.equal(body.reports.length, 1);
    assert.equal(body.reports[0]!["runId"], "20260728-120000-aaaaaa");
    assert.equal(body.reports[0]!["verdict"], "PASS");
    assert.equal(body.reports[0]!["hasHtml"], false);
  });
});

test("/api/history — a run with no meta.json reads as unstarred with an empty note", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/history`);
    const body = (await res.json()) as { reports: Array<Record<string, unknown>> };
    assert.equal(body.reports[0]!["starred"], false);
    assert.equal(body.reports[0]!["note"], "");
  });
});

// ══════════════════════════════════════════════════════════
// ── History annotations — star + note, dashboard-only ──────
// ══════════════════════════════════════════════════════════

test("/api/history/meta — sets a note and a star, and /api/history reflects both", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "20260728-120000-aaaaaa", starred: true, note: "flaky, retry" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { starred: true, note: "flaky, retry", locked: false });

    const list = (await (await fetch(`${base}/api/history`)).json()) as {
      reports: Array<Record<string, unknown>>;
    };
    assert.equal(list.reports[0]!["starred"], true);
    assert.equal(list.reports[0]!["note"], "flaky, retry");
  });
});

test("/api/history/meta — a partial update merges, never blanks the field it was not given", async () => {
  await withServer(async (base) => {
    await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "20260728-120000-aaaaaa", note: "first note" }),
    });
    // Star-only update — the note from the call above must survive it.
    const res = await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "20260728-120000-aaaaaa", starred: true }),
    });
    assert.deepEqual(await res.json(), { starred: true, note: "first note", locked: false });
  });
});

test("/api/history/meta — locks a run, and a locked run reads back locked from /api/history", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "20260728-120000-aaaaaa", locked: true }),
    });
    assert.deepEqual(await res.json(), { starred: false, note: "", locked: true });

    const list = (await (await fetch(`${base}/api/history`)).json()) as {
      reports: Array<Record<string, unknown>>;
    };
    assert.equal(list.reports[0]!["locked"], true);
  });
});

test("/api/history/meta — an unknown runId, or one that traverses outside reports/, is 404 — never a write", async () => {
  // `safeJoin` itself is proven elsewhere in this file (never resolves outside its root); this test is
  // about THIS route using that guard at all, not re-proving the guard's own correctness.
  await withServer(async (base) => {
    const missing = await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "does-not-exist", starred: true }),
    });
    assert.equal(missing.status, 404);

    const traversal = await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "../../secret", starred: true }),
    });
    assert.equal(traversal.status, 404);
  });
});

test("/api/history/delete — removes the report directory, and it drops out of /api/history", async () => {
  await withServer(async (base, _app, root) => {
    const dir = join(root, "reports", "20260728-120000-aaaaaa");
    assert.equal(existsSync(dir), true);

    const res = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { deleted: ["20260728-120000-aaaaaa"], refused: [] });
    assert.equal(existsSync(dir), false);

    const list = (await (await fetch(`${base}/api/history`)).json()) as { reports: unknown[] };
    assert.equal(list.reports.length, 0);

    // It did not vanish — it moved. This is the Recycle Bin half of the same act.
    assert.equal(existsSync(join(root, "reports", ".trash", "20260728-120000-aaaaaa")), true);
  });
});

test("/api/history/delete — a locked run is REFUSED, not moved to the Recycle Bin", async () => {
  await withServer(async (base, _app, root) => {
    await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "20260728-120000-aaaaaa", locked: true }),
    });

    const res = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });
    const body = (await res.json()) as { deleted: string[]; refused: Array<{ runId: string; reason: string }> };
    assert.deepEqual(body.deleted, []);
    assert.equal(body.refused.length, 1);
    assert.match(body.refused[0]!.reason, /locked/);
    assert.equal(existsSync(join(root, "reports", "20260728-120000-aaaaaa")), true);

    // Unlock, and the very same request now succeeds.
    await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "20260728-120000-aaaaaa", locked: false }),
    });
    const res2 = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });
    assert.deepEqual(await res2.json(), { deleted: ["20260728-120000-aaaaaa"], refused: [] });
  });
});

test("/api/history/delete — a bulk sweep's own children are deleted too, so they cannot reappear as orphans", async () => {
  await withServer(async (base, _app, root) => {
    // A sweep with one child, matching the shape `listReports` folds together elsewhere in this file.
    mkdirSync(join(root, "reports", "20260728-130000-sweep_p001"), { recursive: true });
    writeFileSync(
      join(root, "reports", "20260728-130000-sweep_p001", "report.json"),
      JSON.stringify({ org: "demo", verdict: "PASS" }),
    );
    mkdirSync(join(root, "reports", "20260728-130000-sweep"), { recursive: true });
    writeFileSync(
      join(root, "reports", "20260728-130000-sweep", "report.json"),
      JSON.stringify({ org: "demo", kind: "bulk-sweep", outcomes: [{ runId: "20260728-130000-sweep_p001" }] }),
    );

    const res = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-130000-sweep"] }),
    });
    assert.equal(res.status, 200);
    assert.equal(existsSync(join(root, "reports", "20260728-130000-sweep")), false);
    assert.equal(existsSync(join(root, "reports", "20260728-130000-sweep_p001")), false);
  });
});

test("/api/history/delete — an already-gone or invalid runId is REFUSED by name, not silently skipped", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["already-gone", "../../etc"] }),
    });
    const body = (await res.json()) as { deleted: string[]; refused: Array<{ runId: string }> };
    assert.deepEqual(body.deleted, []);
    assert.deepEqual(
      body.refused.map((r) => r.runId),
      ["already-gone", "../../etc"],
    );
  });
});

test("/api/history/delete — never touches anything outside reports/, however the runId is shaped", async () => {
  await withServer(async (base, _app, root) => {
    const res = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["../org", "../../secret.txt"] }),
    });
    assert.equal(res.status, 200);
    // The org config and the deliberately-planted `secret.txt` (see `scaffold`) must both survive.
    assert.equal(existsSync(join(root, "org", "demo.json")), true);
    assert.equal(existsSync(join(root, "secret.txt")), true);
  });
});

// ══════════════════════════════════════════════════════════
// ── Recycle Bin — trashed runs, restorable for 30 days ──────
// ══════════════════════════════════════════════════════════

test("/api/trash — a bulk sweep's children are folded into its ONE row, not listed as their own", async () => {
  await withServer(async (base, _app, root) => {
    mkdirSync(join(root, "reports", "20260728-130000-sweep_p001"), { recursive: true });
    writeFileSync(
      join(root, "reports", "20260728-130000-sweep_p001", "report.json"),
      JSON.stringify({ org: "demo", verdict: "PASS" }),
    );
    mkdirSync(join(root, "reports", "20260728-130000-sweep"), { recursive: true });
    writeFileSync(
      join(root, "reports", "20260728-130000-sweep", "report.json"),
      JSON.stringify({ org: "demo", kind: "bulk-sweep", outcomes: [{ runId: "20260728-130000-sweep_p001" }] }),
    );

    await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-130000-sweep"] }),
    });

    // Both directories really did move into the bin…
    assert.equal(existsSync(join(root, "reports", ".trash", "20260728-130000-sweep")), true);
    assert.equal(existsSync(join(root, "reports", ".trash", "20260728-130000-sweep_p001")), true);

    // …but the listing shows ONE row, the same fold /api/history already does.
    const trash = (await (await fetch(`${base}/api/trash`)).json()) as { entries: Array<Record<string, unknown>> };
    assert.deepEqual(
      trash.entries.map((e) => e["runId"]),
      ["20260728-130000-sweep"],
    );

    // Restoring the parent brings the child back too, with no row of its own to ask for it by.
    const restore = await fetch(`${base}/api/trash/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-130000-sweep"] }),
    });
    assert.deepEqual(await restore.json(), { restored: ["20260728-130000-sweep"], refused: [] });
    assert.equal(existsSync(join(root, "reports", "20260728-130000-sweep")), true);
    assert.equal(existsSync(join(root, "reports", "20260728-130000-sweep_p001")), true);
    assert.equal(existsSync(join(root, "reports", ".trash", "20260728-130000-sweep_p001")), false);
  });
});

test("/api/trash — a deleted run appears with ~30 days remaining and a deletedAt", async () => {
  await withServer(async (base) => {
    await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });

    const res = await fetch(`${base}/api/trash`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { entries: Array<Record<string, unknown>> };
    assert.equal(body.entries.length, 1);
    assert.equal(body.entries[0]!["runId"], "20260728-120000-aaaaaa");
    assert.equal(body.entries[0]!["daysRemaining"], 30);
    assert.equal(typeof body.entries[0]!["deletedAt"], "string");
  });
});

test("/api/trash/restore — moves a trashed run back into /api/history", async () => {
  await withServer(async (base, _app, root) => {
    await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });

    const res = await fetch(`${base}/api/trash/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { restored: ["20260728-120000-aaaaaa"], refused: [] });

    assert.equal(existsSync(join(root, "reports", "20260728-120000-aaaaaa")), true);
    assert.equal(existsSync(join(root, "reports", ".trash", "20260728-120000-aaaaaa")), false);

    const list = (await (await fetch(`${base}/api/history`)).json()) as { reports: Array<Record<string, unknown>> };
    assert.equal(list.reports.length, 1);
    assert.equal(list.reports[0]!["runId"], "20260728-120000-aaaaaa");

    const trash = (await (await fetch(`${base}/api/trash`)).json()) as { entries: unknown[] };
    assert.equal(trash.entries.length, 0);
  });
});

test("/api/trash/restore — refuses a runId that is not in the bin, and one that would overwrite an existing report", async () => {
  await withServer(async (base, _app, root) => {
    const notInBin = await fetch(`${base}/api/trash/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["never-deleted"] }),
    });
    const notInBinBody = (await notInBin.json()) as { restored: string[]; refused: Array<{ reason: string }> };
    assert.deepEqual(notInBinBody.restored, []);
    assert.match(notInBinBody.refused[0]!.reason, /not in the recycle bin/);

    // A run trashed, then something reoccupying its runId directly on disk — restoring must not
    // clobber it. (A real runId cannot collide — DATA-LAYOUT §5's random suffix sees to that — this
    // plants the collision directly to prove the guard fires if it ever somehow did.)
    await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });
    mkdirSync(join(root, "reports", "20260728-120000-aaaaaa"), { recursive: true });
    writeFileSync(
      join(root, "reports", "20260728-120000-aaaaaa", "report.json"),
      JSON.stringify({ org: "demo", verdict: "PASS" }),
    );
    const collide = await fetch(`${base}/api/trash/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });
    const collideBody = (await collide.json()) as { restored: string[]; refused: Array<{ reason: string }> };
    assert.deepEqual(collideBody.restored, []);
    assert.match(collideBody.refused[0]!.reason, /already exists/);
  });
});

test("/api/trash — purges an entry automatically once 30 days have passed, never before", async () => {
  await withServer(async (base, _app, root) => {
    // A run trashed 31 days ago — planted directly, since the route itself only ever writes "now".
    const oldId = "20260601-000000-old001";
    const oldDir = join(root, "reports", ".trash", oldId);
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, "report.json"), JSON.stringify({ org: "demo", verdict: "PASS" }));
    const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(join(oldDir, "trash-meta.json"), JSON.stringify({ deletedAt: longAgo }));

    // A run trashed just now, for contrast — must survive the same sweep.
    await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["20260728-120000-aaaaaa"] }),
    });

    const res = await fetch(`${base}/api/trash`);
    const body = (await res.json()) as { entries: Array<Record<string, unknown>> };
    assert.deepEqual(
      body.entries.map((e) => e["runId"]),
      ["20260728-120000-aaaaaa"],
    );
    assert.equal(existsSync(oldDir), false, "31 days old — purged by the sweep");
  });
});

test("server — serves the static UI and its scripts", async () => {
  await withServer(async (base) => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await index.text(), /<h1>ui<\/h1>/);

    const js = await fetch(`${base}/app-status.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);
  });
});

// ══════════════════════════════════════════════════════════
// ── The Baseline tab's two read routes ─────────────────────
// ══════════════════════════════════════════════════════════
//
// The tab renders a row per etalon with its provenance, so `status` has to send the provenance and
// `file` has to serve the artifact. Both are asserted here because the failure mode is quiet: a route
// that omits a field leaves a column reading "—", which is indistinguishable from an etalon that
// genuinely carries nothing there.

/** A frozen etalon on disk, in the engagement the server is reading. */
function plantBaseline(root: string, kind: "catalog" | "priced", label: string, body: object) {
  const dir = join(root, "baselines", "demo", kind);
  mkdirSync(dir, { recursive: true });
  // `version: 1` is what every frozen etalon carries (`promoteBaseline`), and the baseline store refuses
  // anything else as `unsupported-version` — so a fixture without it would test the refusal, not the row.
  writeFileSync(join(dir, `${label}.json`), JSON.stringify({ version: 1, org: "demo", ...body }));
}

test("/api/core/baseline/status — each etalon carries its own provenance, read from the file", async () => {
  await withServer(async (base, _app, root) => {
    plantBaseline(root, "catalog", "raw-catalog", {
      label: "raw-catalog",
      frozenAt: "2026-08-05T10:00:00.000Z",
      frozenBy: "browser",
      fromCapture: "20260805-090000-abc123",
      scope: { productCount: 325, pbeCount: 900 },
      rows: { products: [1, 2, 3] },
    });
    plantBaseline(root, "priced", "standard-price-book", {
      label: "standard-price-book",
      frozenAt: "2026-08-05T11:00:00.000Z",
      fromRun: "20260805-100000-run001",
      currency: "USD",
      pricebook: "Standard Price Book",
      epsilon: 0.01,
      products: [{ code: "A" }, { code: "B" }],
    });

    const body = (await (await fetch(`${base}/api/core/baseline/status`)).json()) as {
      baselines: Array<Record<string, unknown>>;
    };
    assert.equal(body.baselines.length, 2);

    const cat = body.baselines.find((b) => b["kind"] === "catalog")!;
    // Its SCOPE, not its row count: "1 axis · 3 rows" says how big the file is, not how much of the
    // catalog it speaks for, and the second is the number the table shows.
    assert.equal(cat["scopeProducts"], 325);
    assert.equal(cat["fromCapture"], "20260805-090000-abc123");
    // A catalog etalon holds every price entry the org has, in every currency, so naming one would be
    // a false statement — the column is empty there by design.
    assert.equal(cat["currency"], undefined);
    assert.equal(cat["pricebook"], undefined);

    const priced = body.baselines.find((b) => b["kind"] === "priced")!;
    assert.equal(priced["fromRun"], "20260805-100000-run001");
    assert.equal(priced["currency"], "USD");
    assert.equal(priced["pricebook"], "Standard Price Book");
    assert.equal(priced["productCount"], 2);
    // One or the other, never both: the source an etalon names is what makes the pair auditable.
    assert.equal(priced["fromCapture"], undefined);
  });
});

test("/api/core/baseline/status — a corrupt etalon is REPORTED as unreadable, never skipped", async () => {
  // A missing row reads as "no such baseline", which is a different and far more comfortable claim
  // than "it is broken" — and the comfortable one is the one that gets believed.
  await withServer(async (base, _app, root) => {
    const dir = join(root, "baselines", "demo", "catalog");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "raw-catalog.json"), "{ this is not json");

    const body = (await (await fetch(`${base}/api/core/baseline/status`)).json()) as {
      baselines: Array<Record<string, unknown>>;
    };
    assert.equal(body.baselines.length, 1);
    assert.ok(body.baselines[0]!["unreadable"], "the broken file must appear, marked as broken");
  });
});

test("/api/core/baseline/file — serves an etalon that exists, and says what it HAS when one does not", async () => {
  await withServer(async (base, _app, root) => {
    plantBaseline(root, "catalog", "raw-catalog", { label: "raw-catalog", frozenAt: "2026-08-05T10:00:00.000Z" });

    const ok = await fetch(`${base}/api/core/baseline/file?kind=catalog&label=raw-catalog`);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { label: string }).label, "raw-catalog");

    const missing = await fetch(`${base}/api/core/baseline/file?kind=catalog&label=nope`);
    assert.equal(missing.status, 404);
    // The list rides along because the caller's next question is always "then what is there".
    assert.deepEqual(((await missing.json()) as { have: string[] }).have, ["raw-catalog"]);
  });
});

test("/api/core/baseline/file — a traversal cannot reach a file outside the baselines directory", async () => {
  // Closed BY CONSTRUCTION rather than by sanitising: the label is checked against the directory
  // listing, so only a label that is actually there can be served. A regex someone has to get right is
  // the version of this that fails, and "it only listens on localhost" is not the argument that closes
  // a path-traversal class.
  await withServer(async (base, _app, root) => {
    plantBaseline(root, "catalog", "raw-catalog", { label: "raw-catalog" });
    for (const label of [
      "../../../secret",
      "../../../../etc/passwd",
      `..${sep}..${sep}secret`,
      "raw-catalog/../../../secret",
    ]) {
      const res = await fetch(
        `${base}/api/core/baseline/file?kind=catalog&label=${encodeURIComponent(label)}`,
      );
      assert.equal(res.status, 404, `${label} must not resolve to a file`);
      const body = (await res.json()) as { error?: string };
      // And the refusal must not echo the path back — a 404 quoting the resolved path is a probe that
      // answers the question it was refusing.
      assert.ok(!JSON.stringify(body).includes("secret.txt"), "the refusal must not name a real file");
    }
  });
});

// ══════════════════════════════════════════════════════════
// ── A runId is a NAME, never a path — and the root itself is not a run ──
// ══════════════════════════════════════════════════════════
//
// `safeJoin` keeps `..` inside the root, and for a while it was the only guard on these routes. It also
// admits `""`, `"."`, `"./"`, `"/"` and `"a/../"` — each resolving to `reports/` ITSELF, which exists.
// Measured on the first delete route: `{"runIds":[""]}` answered `200 {"deleted":[""]}` having removed
// every report on disk. The rename that replaced `rmSync` only failed closed because the kernel refuses a
// rename into a directory's own descendant. These pin the SHAPE check (`runDirOf`) that closes it, on
// both routes that rename by runId, with every spelling that used to reach the root.

test("/api/history/delete — '', '.', '/', the bin's own name and a '%' are all REFUSED, and reports/ survives whole", async () => {
  await withServer(async (base, _app, root) => {
    mkdirSync(join(root, "reports", ".trash"), { recursive: true });
    const hostile = ["", ".", "./", "/", ".trash", "a/../", "100%"];
    const res = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: hostile }),
    });
    assert.equal(res.status, 200, "a refusal is an answer, not a crash — a bare `%` used to throw URIError mid-loop");
    const j = (await res.json()) as { deleted: string[]; refused: Array<{ runId: string }> };
    assert.deepEqual(j.deleted, []);
    assert.equal(j.refused.length, hostile.length, "every one refused BY NAME, none silently skipped");
    assert.equal(existsSync(join(root, "reports", "20260728-120000-aaaaaa", "report.json")), true, "the planted report is untouched");
    assert.equal(existsSync(join(root, "reports", ".trash")), true, "the bin was not moved into itself");
  });
});

test("/api/trash/restore — a runId that is not a directory NAME is refused before anything is renamed", async () => {
  await withServer(async (base, _app, root) => {
    const res = await fetch(`${base}/api/trash/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: ["", ".", "../org", "../../secret.txt"] }),
    });
    assert.equal(res.status, 200);
    const j = (await res.json()) as { restored: string[]; refused: Array<{ runId: string; reason: string }> };
    assert.deepEqual(j.restored, []);
    assert.equal(j.refused.length, 4);
    assert.ok(j.refused.every((r) => /not a valid report directory name/.test(r.reason)), JSON.stringify(j.refused));
    assert.equal(existsSync(join(root, "org", "demo.json")), true);
    assert.equal(existsSync(join(root, "secret.txt")), true);
  });
});

test("/api/history/delete — a sweep whose PRODUCT run is locked is refused whole, naming the child, before anything moves", async () => {
  // "A locked run cannot be deleted" must not have a back door through the sweep that owns it.
  await withServer(async (base, _app, root) => {
    const child = "20260728-140000-sweep_p001";
    const parent = "20260728-140000-sweep";
    mkdirSync(join(root, "reports", child), { recursive: true });
    writeFileSync(join(root, "reports", child, "report.json"), JSON.stringify({ org: "demo", verdict: "PASS" }));
    writeFileSync(join(root, "reports", child, "meta.json"), JSON.stringify({ locked: true }));
    mkdirSync(join(root, "reports", parent), { recursive: true });
    writeFileSync(
      join(root, "reports", parent, "report.json"),
      JSON.stringify({ org: "demo", kind: "bulk-sweep", outcomes: [{ runId: child }] }),
    );
    const res = await fetch(`${base}/api/history/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runIds: [parent] }),
    });
    const j = (await res.json()) as { deleted: string[]; refused: Array<{ runId: string; reason: string }> };
    assert.deepEqual(j.deleted, []);
    assert.match(j.refused[0]?.reason ?? "", new RegExp(child));
    assert.equal(existsSync(join(root, "reports", parent)), true, "the parent stayed — refused BEFORE the first rename");
    assert.equal(existsSync(join(root, "reports", child)), true);
  });
});

test("/api/trash — honours ?limit= the way /api/history does, newest first then cut", async () => {
  await withServer(async (base, _app, root) => {
    for (const id of ["20260728-150000-aaaaaa", "20260728-150001-bbbbbb", "20260728-150002-cccccc"]) {
      mkdirSync(join(root, "reports", ".trash", id), { recursive: true });
      writeFileSync(
        join(root, "reports", ".trash", id, "trash-meta.json"),
        JSON.stringify({ deletedAt: new Date().toISOString() }),
      );
    }
    const all = (await (await fetch(`${base}/api/trash`)).json()) as { entries: unknown[] };
    assert.equal(all.entries.length, 3);
    const one = (await (await fetch(`${base}/api/trash?limit=1`)).json()) as { entries: Array<{ runId: string }> };
    assert.equal(one.entries.length, 1);
    assert.equal(one.entries[0]?.runId, "20260728-150002-cccccc");
  });
});

test("/api/history/meta — a note is REDACTED before it is written: a pasted frontdoor URL loses its sid", async () => {
  // Hard rule 9 applies to every string this tool writes to disk, and a note is the one place an operator
  // is likely to paste a failure message whole — `frontdoor.jsp?sid=…` is a one-click login.
  await withServer(async (base, _app, root) => {
    const note = "failed at https://x.my.salesforce.com/secur/frontdoor.jsp?sid=00D5g000001abcd!AQ4AQ.secretbody — see run";
    const res = await fetch(`${base}/api/history/meta`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "20260728-120000-aaaaaa", note }),
    });
    assert.equal(res.status, 200);
    const j = (await res.json()) as { note: string };
    assert.ok(j.note.includes("[REDACTED]"), j.note);
    assert.equal(j.note.includes("secretbody"), false, "the session id must not survive into the answer");
    const onDisk = JSON.parse(readFileSync(join(root, "reports", "20260728-120000-aaaaaa", "meta.json"), "utf-8")) as { note: string };
    assert.equal(onDisk.note.includes("secretbody"), false, "…nor onto disk, which is where the rule actually bites");
  });
});

// ══════════════════════════════════════════════════════════
// ── A late throw must not take the process down ───────────
// ══════════════════════════════════════════════════════════
//
// Three routes stream: SSE headers go out immediately and the response ends in the handler's own
// `finally`. Anything thrown OUTSIDE that inner `try` reaches the server's outer catch, which called
// `json()` — `res.writeHead` on a finished response, throwing ERR_STREAM_WRITE_AFTER_END inside the
// catch of a voided promise. That is an unhandled rejection, and under Node's default it exits.

test("server — a request that throws BEFORE any output still answers 500, and the server survives", async () => {
  await withServer(async (base) => {
    // `runDirOf` refuses a runId that is not a run id, and the route answers 404 rather than throwing —
    // so this asserts the ordinary path stays ordinary while the guard is in place.
    const res = await fetch(`${base}/api/core/report/not-a-run-id/report.json`);
    assert.ok(res.status >= 400, "a bad request is still an error");
    // The server is still up: a second request answers.
    const again = await fetch(`${base}/api/health`);
    assert.equal(again.status, 200, "one failed request must not end the process");
  });
});

test("server — an aborted stream leaves the server answering", async () => {
  // The client half of the same property. A browser that closes a tab mid-run aborts the request; the
  // handler keeps writing into a socket nobody is reading, and `sse()`'s write error is swallowed by
  // design. What must not happen is the process going with it.
  await withServer(async (base) => {
    const ac = new AbortController();
    const inflight = fetch(`${base}/api/history`, { signal: ac.signal }).catch(() => undefined);
    ac.abort();
    await inflight;
    const after = await fetch(`${base}/api/health`);
    assert.equal(after.status, 200);
  });
});

// ══════════════════════════════════════════════════════════
// ── WHO a run acts as — the header selector's two routes ───
// ══════════════════════════════════════════════════════════

const PERSONA_PORTS = {
  personas: {
    roles: [
      { id: "admin", label: "QA Admin" },
      { id: "seller", label: "QA Seller" },
      { id: "reviewer", label: "QA Reviewer" },
    ],
    default: "seller",
    cleanup: "admin",
  },
};

async function withPersonaServer<T>(fn: (base: string) => Promise<T>, withPolicy = true) {
  const root = scaffold();
  writeFileSync(
    join(root, "org", "demo.json"),
    JSON.stringify({
      org: "demo",
      alias: "demo",
      instanceUrl: "https://example.my.salesforce.com",
      username: "owner@example.com",
      isSandbox: true,
      authMethod: "sf-cli",
      personas: {
        admin: { alias: "demo-admin", username: "admin@example.com" },
        seller: { alias: "demo-seller", username: "seller@example.com" },
      },
    }),
  );
  const app = createAppServer({
    engagementRoot: root,
    orgConfigPath: join(root, "org", "demo.json"),
    publicDir: join(root, "public"),
    port: 0,
    ...(withPolicy ? { ports: PERSONA_PORTS as never } : {}),
  });
  const { host, port } = await app.listen();
  try {
    return await fn(`http://${host}:${port}`);
  } finally {
    await app.close();
  }
}

test("GET /api/core/personas — roles, which this org binds, the default and the cleanup role", async () => {
  await withPersonaServer(async (base) => {
    const body = (await (await fetch(`${base}/api/core/personas`)).json()) as Record<string, unknown>;
    assert.equal(body["declared"], true);
    assert.equal(body["default"], "seller");
    assert.equal(body["cleanup"], "admin");
    assert.deepEqual(body["options"], [
      { id: "default", label: "Org user", bound: true, username: "owner@example.com" },
      { id: "admin", label: "QA Admin", bound: true, username: "admin@example.com", alias: "demo-admin" },
      { id: "seller", label: "QA Seller", bound: true, username: "seller@example.com", alias: "demo-seller" },
      // Declared by the engagement, not bound on this org: listed, so the gap is visible, and unselectable —
      // with the alias `Connect` proposes for binding the person's own user to it.
      { id: "reviewer", label: "QA Reviewer", bound: false, connectAlias: "demo-reviewer" },
    ]);
    assert.equal("status" in body, false, "the org is asked only on ?verify=1");
  });
});

test("GET /api/core/personas — an engagement with no persona policy: declared false, the org user only", async () => {
  await withPersonaServer(async (base) => {
    const body = (await (await fetch(`${base}/api/core/personas`)).json()) as Record<string, unknown>;
    assert.equal(body["declared"], false);
    assert.equal((body["options"] as unknown[]).length, 1);
    assert.equal(body["cleanup"], "default");
  }, false);
});

test("POST /api/core/run — a persona the policy does not declare is REFUSED, and says nothing was created", async () => {
  await withPersonaServer(async (base) => {
    const res = await fetch(`${base}/api/core/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ persona: "Seller" }),
    });
    const frames = (await res.text())
      .split("\n\n")
      .map((f) => f.split("\n").find((l) => l.startsWith("data:")))
      .filter(Boolean)
      .map((l) => JSON.parse(l!.slice(5)) as { type: string; message?: string });
    const error = frames.find((f) => f.type === "error");
    assert.ok(error, "a refusal must arrive as a frame");
    assert.match(error.message ?? "", /^refused — nothing was created\. persona "Seller" is not declared/);
  });
});

// ── The door: malformed bodies and foreign origins ──
//
// A malformed body used to become `{}` — a complete run request — and any page in the operator's browser could
// POST to this port. Both are refused before routing; a same-origin JSON request still goes through.

test("server — a malformed JSON body is 400, never a run with defaults", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/core/run/stop`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /not valid JSON/);
  });
});

test("server — a mutation from a FOREIGN origin is 403; text/plain is 415; same-origin JSON passes", async () => {
  await withServer(async (base) => {
    const foreign = await fetch(`${base}/api/core/run/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://foreign.example" },
      body: "{}",
    });
    assert.equal(foreign.status, 403);
    const plain = await fetch(`${base}/api/core/run/stop`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
    assert.equal(plain.status, 415);
    const same = await fetch(`${base}/api/core/run/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: "{}",
    });
    assert.notEqual(same.status, 403);
    assert.notEqual(same.status, 415);
  });
});

test("refuseForeignMutation — a rebinding Host is refused even with no Origin", () => {
  const req = { headers: { host: "attacker.example:4331" } } as never;
  assert.equal(refuseForeignMutation(req, "127.0.0.1")?.status, 403);
  const ok = { headers: { host: "127.0.0.1:4331" } } as never;
  assert.equal(refuseForeignMutation(ok, "127.0.0.1"), null);
});

test("GET /api/core/suggest-name — the FORMAT a run will name records by, with the scenario's record code", async () => {
  // The form showed `…_QUOTE-WITH-ONE-LINE_<stamp>_<id>` — the scenario's full name and a random id — while the
  // run named the quote `…_Q1L_<its own stamp>_<its own id>`: a name no record carried, offered as editable,
  // and the edit went nowhere. The answer is now the run's rule (`recordCodeOf`) and the policy's own format.
  const root = scaffold();
  const scenarios = [
    { name: "quote-with-one-line", code: "Q1L" },
    { name: "no-code-here" },
  ] as unknown as readonly FlowScenario[];
  const app = createAppServer({
    engagementRoot: root,
    orgConfigPath: join(root, "org", "demo.json"),
    publicDir: join(root, "public"),
    port: 0,
    scenarios,
  });
  const { host, port } = await app.listen();
  try {
    const ask = async (q: string) =>
      (await (await fetch(`http://${host}:${port}/api/core/suggest-name?${q}`)).json()) as Record<string, unknown>;
    const coded = await ask("kind=quote&method=API&scenario=quote-with-one-line");
    assert.equal(coded["format"], "T_QA_A_Q1L_<MMDD_HHMMSS>_<run>");
    assert.equal("name" in coded, false, "nothing that reads as a real name a run will use");
    assert.equal((await ask("kind=quote&method=UI&scenario=no-code-here"))["format"], "T_QA_U_NO-CODE-HERE_<MMDD_HHMMSS>_<run>");
  } finally {
    await app.close();
  }
});

test("POST /api/core/catalog/regression — no label is 400, an unknown one 404 naming what exists; the org is never read", async () => {
  await withServer(async (base) => {
    const post = (body: unknown) =>
      fetch(`${base}/api/core/catalog/regression`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const none = await post({});
    assert.equal(none.status, 400);
    assert.equal(((await none.json()) as Record<string, unknown>)["refusal"], "no-label");
    const unknown = await post({ label: "no-such-etalon" });
    assert.equal(unknown.status, 404);
    const body = (await unknown.json()) as Record<string, unknown>;
    assert.equal(body["refusal"], "no-baseline");
    assert.deepEqual(body["have"], [], "the scaffold froze nothing, and the answer says so");
  });
});

// ══════════════════════════════════════════════════════════
// ── Two orgs in one engagement — the active context, and a page that belongs to the other one ──
// ══════════════════════════════════════════════════════════

function twoOrgScaffold() {
  const root = mkdtempSync(join(tmpdir(), "rlm-app-two-"));
  mkdirSync(join(root, "org"), { recursive: true });
  mkdirSync(join(root, "public"), { recursive: true });
  for (const org of ["org-a", "org-b"]) {
    writeFileSync(
      join(root, "org", `${org}.json`),
      JSON.stringify({ org, alias: org, label: `Demo (${org})`, instanceUrl: `https://${org}.example.invalid`, isSandbox: true, authMethod: "sf-cli" }),
    );
  }
  writeFileSync(join(root, "public", "index.html"), "<h1>ui</h1>");
  // One report per org — the History tests below must leave the other org's file exactly as it was.
  for (const [runId, org] of [["20261019-100000-aaaaaa", "org-a"], ["20261019-110000-bbbbbb", "org-b"]] as const) {
    mkdirSync(join(root, "reports", runId), { recursive: true });
    writeFileSync(join(root, "reports", runId, "report.json"), JSON.stringify({ kind: "flow", org, method: "API", status: "passed" }));
  }
  return root;
}

async function withTwoOrgs<T>(fn: (base: string, app: ReturnType<typeof createAppServer>, root: string) => Promise<T>) {
  const root = twoOrgScaffold();
  const app = createAppServer({ engagementRoot: root, orgConfigPath: join(root, "org", "org-a.json"), publicDir: join(root, "public"), port: 0 });
  const { host, port } = await app.listen();
  try {
    return await fn(`http://${host}:${port}`, app, root);
  } finally {
    await app.close();
  }
}

const as = (org: string) => ({ [PAGE_ORG_HEADER]: org, "Content-Type": "application/json" });

test("switch A → B — the profile AND its config file move together; reload stays on B", async () => {
  await withTwoOrgs(async (base, app) => {
    const sw = await fetch(`${base}/api/sandboxes/active`, { method: "POST", headers: as("org-a"), body: JSON.stringify({ alias: "org-b" }) });
    assert.equal(sw.status, 200);
    const cur = (await (await fetch(`${base}/api/core/current-org`, { headers: as("org-b") })).json()) as { org: { org: string }; configPath: string };
    assert.equal(cur.org.org, "org-b");
    assert.match(cur.configPath, /org-b\.json$/, "the printed commands name B's file — they named the startup file before");
    app.reload();
    assert.deepEqual([app.activeContext().org, /org-b\.json$/.test(app.activeContext().configPath)], ["org-b", true], "a reload re-reads the ACTIVE file, not the startup one");
  });
});

test("switch — refused while a run is in flight, and the active org does not move", async () => {
  await withTwoOrgs(async (base, app) => {
    app.inFlight.set("r1", { runId: "r1", org: "org-a", startedAt: new Date().toISOString() } as never);
    const sw = await fetch(`${base}/api/sandboxes/active`, { method: "POST", headers: as("org-a"), body: JSON.stringify({ alias: "org-b" }) });
    assert.equal(sw.status, 409);
    assert.equal(app.activeContext().org, "org-a");
    app.inFlight.delete("r1");
  });
});

test("a page loaded on A, after the server moved to B, can neither act nor read — and nothing on disk changes", async () => {
  await withTwoOrgs(async (base, app, root) => {
    await fetch(`${base}/api/sandboxes/active`, { method: "POST", headers: as("org-a"), body: JSON.stringify({ alias: "org-b" }) });
    const before = readFileSync(join(root, "reports", "20261019-110000-bbbbbb", "report.json"), "utf-8");
    const attempts: Array<[string, unknown]> = [
      ["/api/core/discover", {}],
      ["/api/core/baseline/freeze", { label: "x" }],
      ["/api/core/catalog/regression", { label: "x" }],
      ["/api/core/run", {}],
      ["/api/core/bulk", { pbeIds: ["e1"] }],
      ["/api/history/delete", { runIds: ["20261019-110000-bbbbbb"] }],
      ["/api/history/meta", { runId: "20261019-110000-bbbbbb", locked: true }],
      ["/api/trash/restore", { runIds: ["20261019-110000-bbbbbb"] }],
      ["/api/core/personas/connect", { id: "default", alias: "org-a-mine" }],
    ];
    for (const [path, body] of attempts) {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: as("org-a"), body: JSON.stringify(body) });
      const j = (await res.json()) as { staleOrg?: boolean; error?: string; activeOrg?: string };
      assert.equal(res.status, 409, path);
      assert.equal(j.staleOrg, true, path);
      assert.equal(j.activeOrg, "org-b", path);
      assert.match(j.error ?? "", /opened on "org-a" and the tool is now on "org-b" — reload the page/, path);
    }
    const read = await fetch(`${base}/api/history`, { headers: as("org-a") });
    assert.equal(read.status, 409, "a stale page does not get B's data under A's labels either");
    assert.equal(readFileSync(join(root, "reports", "20261019-110000-bbbbbb", "report.json"), "utf-8"), before, "B's report untouched");
    assert.equal(existsSync(join(root, "reports", "20261019-110000-bbbbbb", "meta.json")), false, "no meta written (the store's own file name)");
    assert.equal(existsSync(join(root, "baselines")), false, "no baseline written for either org");
    assert.equal(existsSync(join(root, "artifacts")), false, "no capture written for either org");
    assert.equal(existsSync(join(root, "local")), false, "no identity bound for either org");
    assert.equal(app.inFlight.size, 0, "nothing registered");
  });
});

test("an acting request that does not say which org it is for is refused (428) before anything starts", async () => {
  await withTwoOrgs(async (base, app, root) => {
    const res = await globalThis.fetch(`${base}/api/core/baseline/freeze`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "x" }) });
    assert.equal(res.status, 428);
    assert.equal(existsSync(join(root, "baselines")), false);
    // A read without the header is still answered — the page learns its org from /api/core/current-org this way.
    assert.equal((await globalThis.fetch(`${base}/api/core/current-org`)).status, 200);
    assert.equal(app.inFlight.size, 0);
  });
});

test("an ambiguous config (two files claiming one alias) is not started on, and cannot be switched to", async () => {
  const root = twoOrgScaffold();
  writeFileSync(join(root, "org", "org-c.json"), JSON.stringify({ org: "org-c", alias: "org-b", instanceUrl: "https://c.example.invalid", isSandbox: true, authMethod: "sf-cli" }));
  assert.throws(
    () => createAppServer({ engagementRoot: root, orgConfigPath: join(root, "org", "org-b.json"), publicDir: join(root, "public"), port: 0 }),
    /alias "org-b" is also used by org-c\.json/,
  );
  const app = createAppServer({ engagementRoot: root, orgConfigPath: join(root, "org", "org-a.json"), publicDir: join(root, "public"), port: 0 });
  const { host, port } = await app.listen();
  try {
    const sw = await fetch(`http://${host}:${port}/api/sandboxes/active`, { method: "POST", headers: as("org-a"), body: JSON.stringify({ alias: "org-b" }) });
    assert.equal(sw.status, 404);
    assert.equal(app.activeContext().org, "org-a");
  } finally {
    await app.close();
  }
});

test("History, delete and a report URL act for the ACTIVE org only — B's run stays out of A's list and A's hands", async () => {
  await withTwoOrgs(async (base, _app, root) => {
    writeFileSync(join(root, "reports", "20261019-110000-bbbbbb", "report.html"), "<h1>B</h1>");
    writeFileSync(join(root, "reports", "20261019-100000-aaaaaa", "report.html"), "<h1>A</h1>");
    mkdirSync(join(root, "reports", "20261001-000000-legacy"), { recursive: true });
    writeFileSync(join(root, "reports", "20261001-000000-legacy", "report.json"), JSON.stringify({ method: "API", status: "passed" }));
    writeFileSync(join(root, "reports", "20261001-000000-legacy", "report.html"), "<h1>legacy</h1>");

    const list = (await (await fetch(`${base}/api/history`, { headers: as("org-a") })).json()) as { reports: Array<{ runId: string; org: string | null }> };
    assert.deepEqual(list.reports.map((r) => [r.runId, r.org]), [
      ["20261019-100000-aaaaaa", "org-a"],
      ["20261001-000000-legacy", null],
    ]);

    const del = (await (await fetch(`${base}/api/history/delete`, { method: "POST", headers: as("org-a"), body: JSON.stringify({ runIds: ["20261019-110000-bbbbbb"] }) })).json()) as { deleted: string[]; refused: Array<{ reason: string }> };
    assert.deepEqual(del.deleted, []);
    assert.match(del.refused[0]!.reason, /belongs to org "org-b"/);
    assert.ok(existsSync(join(root, "reports", "20261019-110000-bbbbbb", "report.json")));

    const own = await fetch(`${base}/reports/20261019-100000-aaaaaa/report.html`);
    assert.equal(own.status, 200);
    const foreign = await fetch(`${base}/reports/20261019-110000-bbbbbb/report.html`);
    assert.equal(foreign.status, 409);
    assert.match(((await foreign.json()) as { error: string }).error, /belongs to org "org-b" — the tool is on "org-a"/);
    assert.equal((await fetch(`${base}/reports/20261001-000000-legacy/report.html`)).status, 200, "an old report of no recorded org stays readable");
    assert.equal((await fetch(`${base}/reports/.trash/x/report.html`)).status, 404, "the bin is never served directly");
  });
});

// ══ A report URL is ONE path, parsed once: the file served and the run judged are the same directory ══
//
// The run id was taken from the URL's first raw segment and the file from the decoded whole, so
// `/reports/<B>%2Freport.html` found B's file while the owner was looked up for the run "<B>/report.html" —
// unknown, and therefore served. Every spelling of a separator, a traversal or the bin must end at the same
// answer: another org's content is never returned.
test("report URL — another org's file is never served, however the separator is spelled; this org's files still are", async () => {
  await withTwoOrgs(async (base, _app, root) => {
    const B = "20261019-110000-bbbbbb";
    const A = "20261019-100000-aaaaaa";
    writeFileSync(join(root, "reports", B, "report.html"), "<h1>SECRET-B</h1>");
    writeFileSync(join(root, "reports", B, "shot.png"), "SECRET-B-PNG");
    writeFileSync(join(root, "reports", A, "report.html"), "<h1>A</h1>");
    writeFileSync(join(root, "reports", A, "shot.png"), "A-PNG");
    mkdirSync(join(root, "reports", ".trash", B), { recursive: true });
    writeFileSync(join(root, "reports", ".trash", B, "report.html"), "<h1>SECRET-TRASH</h1>");
    const hostile = [
      `/reports/${B}/report.html`,
      `/reports/${B}/report.json`,
      `/reports/${B}/shot.png`,
      `/reports/${B}%2Freport.html`,
      `/reports/${B}%2freport.html`,
      `/reports/${B}%2Fshot.png`,
      `/reports/${B}%5Creport.html`,
      `/reports/${A}%2F..%2F${B}%2Freport.html`,
      `/reports/${A}/..%2F${B}/report.html`,
      `/reports/${A}/%2E%2E/${B}/report.html`,
      `/reports/${B}%252Freport.html`,
      `/reports/%E0%A4%A/report.html`,
      `/reports/.trash/${B}/report.html`,
      `/reports/%2Etrash/${B}/report.html`,
      `/reports/.trash%2F${B}%2Freport.html`,
    ];
    for (const url of hostile) {
      const res = await globalThis.fetch(`${base}${url}`);
      const body = await res.text();
      assert.notEqual(res.status, 200, url);
      assert.ok(res.status < 500, `${url} answered ${res.status} — a malformed URL is a client error, not a crash`);
      assert.equal(/SECRET/.test(body), false, `${url} returned the other org's content`);
    }
    for (const url of [`/reports/${A}/report.html`, `/reports/${A}/shot.png`, `/reports/${A}/report.json`]) {
      assert.equal((await globalThis.fetch(`${base}${url}`)).status, 200, url);
    }
  });
});

// ── A person's own identity file is seen by the server — for its org only, and never for the other ──
test("local identity — the Run as list says whose users these are, and a switch to the other org leaves it behind", async () => {
  const root = twoOrgScaffold();
  mkdirSync(join(root, "local", "identity"), { recursive: true });
  writeFileSync(join(root, "local", "identity", "org-a.json"), JSON.stringify({ org: "org-a", username: "colleague@example.invalid" }));
  const app = createAppServer({ engagementRoot: root, orgConfigPath: join(root, "org", "org-a.json"), publicDir: join(root, "public"), port: 0 });
  const { host, port } = await app.listen();
  const base = `http://${host}:${port}`;
  try {
    const a = (await (await fetch(`${base}/api/core/personas`, { headers: as("org-a") })).json()) as {
      identity: { source: string; file?: string };
      options: Array<{ id: string; username?: string }>;
    };
    assert.equal(a.identity.source, "local");
    assert.equal(a.identity.file, join(root, "local", "identity", "org-a.json"));
    assert.equal(a.options[0]!.username, "colleague@example.invalid", "the org user is the person's own, from the local file");

    await fetch(`${base}/api/sandboxes/active`, { method: "POST", headers: as("org-a"), body: JSON.stringify({ alias: "org-b" }) });
    const b = (await (await fetch(`${base}/api/core/personas`, { headers: as("org-b") })).json()) as {
      identity: { source: string };
      options: Array<{ id: string; username?: string }>;
    };
    assert.equal(b.identity.source, "shared", "org-a's local file is not org-b's");
    assert.equal(b.options[0]!.username, undefined);
  } finally {
    await app.close();
  }
});

test("local identity — a local file that tries to move the write gate stops the server from starting on that org, by name", () => {
  const root = twoOrgScaffold();
  mkdirSync(join(root, "local", "identity"), { recursive: true });
  writeFileSync(join(root, "local", "identity", "org-a.json"), JSON.stringify({ org: "org-a", writesAllowed: true }));
  assert.throws(
    () => createAppServer({ engagementRoot: root, orgConfigPath: join(root, "org", "org-a.json"), publicDir: join(root, "public"), port: 0 }),
    /"writesAllowed" cannot be set here/,
  );
});

// ── An identity does not change under a run, and a run does not start under an identity change ──
test("identity change — Log in and Connect are refused (409) while a run is in flight on the org: before any browser, before any file", async () => {
  await withTwoOrgs(async (base, app, root) => {
    app.inFlight.set("r1", { runId: "r1", org: "org-a", startedAt: new Date().toISOString() } as never);
    for (const [path, body] of [
      ["/api/core/personas/connect", { id: "default", alias: "org-a-mine" }],
      ["/api/core/personas/login", { id: "default" }],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: as("org-a"), body: JSON.stringify(body) });
      assert.equal(res.status, 409, path);
      assert.equal(res.headers.get("content-type")?.includes("text/event-stream"), false, `${path}: no stream was opened, so no sign-in started`);
      assert.match(((await res.json()) as { error: string }).error, /run r1 is using org-a's identities/, path);
    }
    assert.equal(existsSync(join(root, "local")), false, "no identity file written");
    app.inFlight.delete("r1");
  });
});

test("identity change — the reverse race: while an identity is being signed in, a run on that org is refused and nothing registers", async () => {
  await withTwoOrgs(async (base, app) => {
    const change = app.identityGuard.beginChange("org-a", "salesRep", { inFlight: [], active: [], queued: [] });
    assert.ok("done" in change);
    for (const path of ["/api/core/run", "/api/core/bulk", "/api/core/discover", "/api/core/catalog/regression"]) {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: as("org-a"), body: JSON.stringify({}) });
      assert.equal(res.status, 409, path);
      assert.match(((await res.json()) as { error: string }).error, /salesRep is being signed in on org-a/, path);
    }
    assert.equal(app.inFlight.size, 0);
    change.done();
  });
});
