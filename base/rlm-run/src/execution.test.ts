import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths, type BrowserDriver, type OrgProfile } from "@rlm/contracts";
import { OperationLocks, OrgConnection, type AuthStrategy, type OpenedAs } from "@rlm/infra";
import { defaultNamingPolicy } from "@rlm/runtime";
import { normalizeRunCommand } from "./commands";
import { browserUnitExecutor, executeRun, type RunExecutionInput } from "./execution";
import type { FlowScenario, QuoteRunRequest } from "./quote-run";

// ══════════════════════════════════════════════════════════
// ── The lifecycle, decided once ────────────────────────────
// ══════════════════════════════════════════════════════════
//
// Four doors each wrote the order of scenario, identity, slot and browser, and the copies disagreed: the UI
// route took the slot before the identity, the UI CLI the other way round; the CLI's wait ignored Ctrl-C;
// the CLI's dry run printed a list instead of planning. These pin the one order on a fake org whose every
// request is refused — the run under test reaches it only where it is supposed to.

const PROFILE: OrgProfile = {
  org: "demo",
  alias: "demo",
  instanceUrl: "https://i",
  apiVersion: "62.0",
  isSandbox: false,
  authMethod: "sf-cli",
  writesAllowed: true,
  writesAllowedReason: "unit test",
};
const auth = (): AuthStrategy => ({
  kind: "sf-cli",
  resolve: async () => ({ accessToken: "tok", instanceUrl: "https://i" }),
  invalidate() {},
});

/** The order things happened in, across the identity, the slot and the browser. */
function harness(door: "API" | "UI", raw: Record<string, unknown> = {}, scenarios: readonly FlowScenario[] = []) {
  const order: string[] = [];
  const locks = new OperationLocks({ ui: 1, data: 4 });
  const fetchFn: typeof fetch = async () =>
    new Response(JSON.stringify([{ errorCode: "NOT_REACHED", message: "the fake org answers nothing" }]), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  const conn = new OrgConnection(PROFILE, auth(), undefined, fetchFn);
  const opened = {
    conn,
    strategy: auth(),
    identity: { verified: false },
    line: "default · fake",
    cleanupLine: "same identity",
  } as unknown as OpenedAs;
  const normalized = normalizeRunCommand(raw, door);
  assert.ok(normalized.ok);
  let minted = 0;
  const input: RunExecutionInput = {
    command: normalized.command,
    profile: PROFILE,
    paths: engagementPaths(mkdtempSync(join(tmpdir(), "rlm-exec-"))),
    scenarios,
    runId: "20261014-100000-exec01",
    now: new Date("2026-10-14T10:00:00Z"),
    runShort: "exec01",
    open: async () => {
      order.push(`identity (ui slot held: ${locks.status().some((o) => o.plane === "ui")})`);
      return opened;
    },
    locks,
    openBrowser: async () => {
      order.push(`browser (ui slot held: ${locks.status().some((o) => o.plane === "ui")})`);
      const browser = {
        close: async () => {
          order.push(`browser closed (ui slot held: ${locks.status().some((o) => o.plane === "ui")})`);
          return { video: null };
        },
      } as unknown as BrowserDriver;
      return { browser, note: "fake session" };
    },
    stop: { reason: () => null },
    events: { log: () => {} },
    naming: defaultNamingPolicy,
    compare: {},
    persona: () => undefined,
    mintTestRunNumber: () => `TR${++minted}`,
    renderHtml: () => "",
  };
  return { order, locks, input, minted: () => minted };
}

test("executeRun — UI: identity before the slot, the slot before the browser, the browser closed before the slot is released", async () => {
  const h = harness("UI");
  // The run itself fails on the fake org; the order of what surrounds it is the subject.
  await executeRun(h.input).catch(() => undefined);
  assert.deepEqual(h.order, [
    "identity (ui slot held: false)",
    "browser (ui slot held: true)",
    "browser closed (ui slot held: true)",
  ]);
  assert.deepEqual(h.locks.status(), [], "the slot is released on every path, a failing one included");
});

test("executeRun — a stop while waiting in line cancels the wait: nothing opened, nothing minted", async () => {
  const h = harness("UI");
  const holder = h.locks.acquire({ org: "demo", plane: "ui", type: "another run" });
  const abort = new AbortController();
  h.input.stop = { reason: () => "Ctrl-C", signal: abort.signal };
  let queuedAt = 0;
  h.input.events = { log: () => {}, queued: (p) => void (queuedAt = p) };
  const pending = executeRun(h.input);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(queuedAt, 1, "it waited in line");
  abort.abort("Ctrl-C");
  const out = await pending;
  assert.equal(out.outcome, "stopped-queued");
  assert.deepEqual(h.order, ["identity (ui slot held: true)"], "no browser was opened");
  assert.equal(h.minted(), 0, "a run that never started burns no Test Run #");
  holder.release();
});

test("executeRun — a UI dry run takes no slot and opens no browser", async () => {
  const h = harness("UI", { dryRun: true });
  await executeRun(h.input).catch(() => undefined);
  assert.equal(h.order.some((o) => o.startsWith("browser")), false);
  assert.deepEqual(h.locks.status(), []);
  assert.equal(h.minted(), 0, "a dry run is not a numbered run");
});

test("executeRun — a scenario the engagement lacks is refused before any identity is opened", async () => {
  const h = harness("API", { scenario: "imaginary" }, [{ name: "real" } as unknown as FlowScenario]);
  const out = await executeRun(h.input);
  assert.equal(out.outcome, "refused");
  assert.match(out.outcome === "refused" ? out.message : "", /imaginary/);
  assert.deepEqual(h.order, []);
});

test("executeRun — a top-level run mints a Test Run # on every door", async () => {
  for (const door of ["API", "UI"] as const) {
    const top = harness(door);
    await executeRun(top.input).catch(() => undefined);
    assert.equal(top.minted(), 1, `${door}: the CLI doors never minted one — the sequence is documented as shared by every door`);
  }
});

// ── A UI sweep's units: the same order, one browser per unit ──

/** A sweep unit's request, as `runBulkSweep` builds it — the executor adds the browser. */
function unitRequest(h: ReturnType<typeof harness>, opened: OpenedAs, runId: string, log: string[]): QuoteRunRequest {
  return {
    profile: PROFILE,
    paths: h.input.paths,
    conn: opened.conn,
    naming: defaultNamingPolicy,
    standardSteps: [],
    method: "UI",
    now: new Date("2026-10-14T10:00:00Z"),
    runShort: "unit01",
    runId,
    log: (l) => log.push(l),
    renderHtml: () => "",
  };
}

test("browserUnitExecutor — each unit: the slot, then its OWN browser, closed before the slot is released", async () => {
  const h = harness("UI");
  const opened = await h.input.open(undefined);
  h.order.length = 0;
  const execute = browserUnitExecutor({
    locks: h.locks,
    opened,
    openBrowser: h.input.openBrowser!,
    headed: false,
    stop: { reason: () => null },
    events: {},
  });
  const log: string[] = [];
  // The run itself fails on the fake org; the order around it is the subject.
  await execute(unitRequest(h, opened, "20261014-100000-exec01_p001", log)).catch(() => undefined);
  await execute(unitRequest(h, opened, "20261014-100000-exec01_p002", log)).catch(() => undefined);
  assert.deepEqual(h.order, [
    "browser (ui slot held: true)",
    "browser closed (ui slot held: true)",
    "browser (ui slot held: true)",
    "browser closed (ui slot held: true)",
  ]);
  assert.deepEqual(h.locks.status(), [], "released after every unit, a failing one included");
});

test("browserUnitExecutor — a unit stopped while it waits for the slot is STOPPED, with no browser opened", async () => {
  const h = harness("UI");
  const opened = await h.input.open(undefined);
  h.order.length = 0;
  const holder = h.locks.acquire({ org: "demo", plane: "ui", type: "another run" });
  const abort = new AbortController();
  const execute = browserUnitExecutor({
    locks: h.locks,
    opened,
    openBrowser: h.input.openBrowser!,
    headed: false,
    stop: { reason: () => "stopped from the UI", signal: abort.signal },
    events: {},
  });
  const log: string[] = [];
  const pending = execute(unitRequest(h, opened, "20261014-100000-exec01_p001", log));
  await new Promise((r) => setTimeout(r, 20));
  abort.abort("stopped from the UI");
  const out = await pending;
  assert.equal(out.verdict, "STOPPED");
  assert.deepEqual(h.order, [], "nothing was opened");
  assert.ok(log.some((l) => /nothing was created/i.test(l)), log.join("\n"));
  holder.release();
});

test("executeRun — on an org at caps.ui 3, a Login-As run holds the browser plane ALONE; its own user's run does not", async () => {
  // What the run blocks while its browser is open: a second ui operation on the same org asks for a slot.
  const besideIt = async (kind: "login-as" | "sf-cli") => {
    const h = harness("UI");
    const locks = new OperationLocks({ ui: 1, data: 4 }, { capOf: (_org, plane) => (plane === "ui" ? 3 : undefined) });
    h.input.locks = locks;
    const opened = await h.input.open(undefined);
    h.input.open = async () => ({ ...opened, strategy: { ...auth(), kind } }) as unknown as OpenedAs;
    let second: "started" | "blocked" | "not asked" = "not asked";
    const open = h.input.openBrowser;
    h.input.openBrowser = async (o) => {
      try {
        locks.acquire({ org: "demo", plane: "ui", type: "a second ui run" }).release();
        second = "started";
      } catch {
        second = "blocked";
      }
      return open!(o);
    };
    await executeRun(h.input).catch(() => undefined);
    assert.deepEqual(locks.status(), [], `${kind}: released on every path`);
    return second;
  };
  assert.equal(await besideIt("sf-cli"), "started", "the org's width covers its own user's runs");
  assert.equal(await besideIt("login-as"), "blocked", "a Login-As run is exclusive until concurrent switches are measured");
});

test("executeRun — a Login-As UI run opens its identity (= its first switch) only once it holds the plane ALONE", async () => {
  // The reviewer's case: the hold used to be taken in `runInBrowser`, AFTER `open()` had already switched users.
  const h = harness("UI", { persona: "salesRep" });
  h.input.profile = { ...PROFILE, personas: { salesRep: { alias: "login-as:demo", username: "qa.salesrep@example.com" } } };
  const holder = h.locks.acquire({ org: "demo", plane: "ui", type: "another persona run", exclusive: "Login As" });
  let opens = 0;
  const open = h.input.open;
  h.input.open = async (p) => {
    opens++;
    return open(p);
  };
  const pending = executeRun(h.input).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(opens, 0, "no identity opened — no Login As — while another run holds the plane");
  holder.release();
  await pending;
  assert.equal(opens, 1, "opened once the plane was its own");
  assert.deepEqual(h.locks.status(), [], "the hold covered the run and is released");
});

test("executeRun — an own-user UI run still opens its identity first, as before", async () => {
  const h = harness("UI");
  const holder = h.locks.acquire({ org: "demo", plane: "ui", type: "a run holding the plane" });
  let opens = 0;
  const open = h.input.open;
  h.input.open = async (p) => {
    opens++;
    return open(p);
  };
  const pending = executeRun(h.input).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(opens, 1, "identity before the slot, as the lifecycle always had it for the own user");
  holder.release();
  await pending;
  assert.deepEqual(h.locks.status(), []);
});
