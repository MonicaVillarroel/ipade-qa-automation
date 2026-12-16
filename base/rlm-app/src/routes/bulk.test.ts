import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import { OperationLocks } from "@rlm/infra";
import { normalizeBulkCommand, parseGroupFlag, type BulkCommand } from "@rlm/run";
import { cliEquivalent, comparedSummary, postBulk, shellArg, summarise, type BulkRouteContext } from "./bulk";

// ══════════════════════════════════════════════════════════
// ── The handed-over command must run the SAME sweep ────────
// ══════════════════════════════════════════════════════════
//
// `cliEquivalent` exists to be PASTED. Its own doc says a composer that drops a parameter is worse than
// none — and a parameter the shell splits is dropped in the worst way. The picker's one-click default
// group name is "Quote 1"; unquoted, it reached `bulk-quote.ts` as the token `01u…=Quote` on ONE id. That
// is a single-member group, which runs isolated — every product on its own quote — while the pasted line
// looked like the grouped sweep the operator built. Measured by reading the parser: `str("group")` takes
// exactly one argv token. These tests hold the round trip, browser → line → CLI, on that exact name.

const A = "01uhm000000AAAAAAA";
const B = "01uhm000000BBBBBBB";
const C = "01uhm000000CCCCCCC";

/** What a POSIX shell hands the CLI for ONE double-quoted argument — the inverse of `shellArg`. */
/** A sweep request through the one normalizer every door uses — the command `cliEquivalent` composes from. */
function sweep(raw: Record<string, unknown>): BulkCommand {
  const r = normalizeBulkCommand(raw);
  assert.ok(r.ok, r.ok ? "" : r.errors.join("; "));
  return r.command;
}

function unquote(arg: string): string {
  return arg.startsWith('"') ? arg.slice(1, -1).replace(/\\([\\"$`])/g, "$1") : arg;
}

/** The single argv token the shell would produce for a flag's value, read off the composed line. */
function valueOf(line: string, flag: string): string {
  const rest = line.slice(line.indexOf(`${flag} `) + flag.length + 1);
  return unquote(rest.match(/^"(?:[^"\\]|\\.)*"|^\S+/)![0]);
}

test("cliEquivalent — the one-click default group name survives the shell whole", () => {
  const line = cliEquivalent("custom/x/org/o.json", sweep({ pbeIds: [A, B, C], groups: { [A]: "Quote 1", [B]: "Quote 1" }, kind: "any" }));
  const flag = `--group "${A}=Quote 1,${B}=Quote 1"`;
  assert.ok(line.includes(flag), `expected ${flag} in: ${line}`);
  // The property is the round trip: the CLI reads back exactly the grouping the browser had.
  assert.deepEqual(parseGroupFlag(valueOf(line, "--group")), { [A]: "Quote 1", [B]: "Quote 1" });
});

test("cliEquivalent — a group on an id that was NOT picked is dropped, and a plain name stays bare", () => {
  const line = cliEquivalent("o.json", sweep({ pbeIds: [A, B], groups: { [A]: "pair", [C]: "pair" } }));
  assert.ok(line.includes(`--group ${A}=pair`), line);
  assert.ok(!line.includes(C), "an id outside --pbe would name a product the sweep does not run");
});

test("cliEquivalent — nothing grouped prints no --group at all", () => {
  assert.ok(!cliEquivalent("o.json", sweep({ pbeIds: [A] })).includes("--group"));
  assert.ok(!cliEquivalent("o.json", sweep({ products: 5 })).includes("--group"));
});

test("cliEquivalent — the chosen book is handed over as --book, and what flags cannot carry is SAID", () => {
  // The browser printed `--book` for a sweep in a chosen book while the CLI refused it as unknown.
  const line = cliEquivalent("o.json", sweep({ products: 2, pricebookId: "book-1", sites: [], freezeAs: "etalon" }));
  assert.ok(line.includes("--book book-1"), line);
  assert.match(line, /# not expressible as flags: explicit sites, the freeze as "etalon"/);
});

test("shellArg — bare when no shell splits or expands it, double-quoted and escaped otherwise", () => {
  assert.equal(shellArg("custom/x/org/o.json"), "custom/x/org/o.json");
  assert.equal(shellArg("custom\\x\\org\\o.json"), "custom\\x\\org\\o.json");
  assert.equal(shellArg("Quote 1"), '"Quote 1"');
  assert.equal(shellArg('say "hi" $HOME'), '"say \\"hi\\" \\$HOME"');
  // And a shell gives the CLI back the original — the escaping is not decoration.
  assert.equal(unquote(shellArg('say "hi" $HOME')), 'say "hi" $HOME');
});

// The sweep summary once dropped each unit's cleanup state, so a sweep that left records said nothing about
// them. It is carried even for a product that PASSED.
test("summarise — units whose cleanup did not finish are listed as recordsRemain, absent when all cleaned", () => {
  const base = {
    runId: "20261014-000000-aaaaaa",
    because: "test",
    currency: "USD",
    pricebook: "Book",
    release: "68.0",
    counts: { attempted: 2, passed: 2, failed: 0, refused: 0, crashed: 0, stopped: 0, interrupted: 0 },
    accountingHolds: true,
    fullWidth: 2,
  } as unknown as Parameters<typeof summarise>[0];
  const out = summarise({
    ...base,
    outcomes: [
      { code: "A", verdict: "PASSED", runId: "r1", failures: [], cleanup: { status: "cleaned" } },
      { code: "B", verdict: "PASSED", runId: "r2", failures: [], cleanup: { status: "incomplete", openLines: 3 } },
    ],
  } as unknown as Parameters<typeof summarise>[0]);
  assert.deepEqual(out.recordsRemain, [{ code: "B", runId: "r2", openLines: 3 }]);
  const clean = summarise({ ...base, outcomes: [{ code: "A", verdict: "PASSED", runId: "r1", failures: [], cleanup: { status: "cleaned" } }] } as unknown as Parameters<typeof summarise>[0]);
  assert.equal("recordsRemain" in clean, false);
});

test("comparedSummary — per product, which fields moved; no finding is a match only for a COMPARED product", () => {
  const run = {
    ok: true,
    baseline: { label: "smoke", status: "candidate" },
    products: [],
    comparison: {
      products: [
        { code: "A", status: "compared" },
        { code: "B", status: "compared" },
        { code: "C", status: "excluded", reasons: ["pricing context incompatible", "currency USD → EUR"] },
        { code: "D", status: "unmeasured" },
      ],
      marks: ["persona differs"],
    },
    findings: [
      { axis: "priced", key: "D", status: "NOT_COMPARABLE", severity: "INFO", note: "attempted and could not be measured" },
      { axis: "priced", key: "B", status: "PRICE_MOVED", severity: "CRITICAL", field: "unitPrice", baseline: 4.1, current: 4.2 },
      { axis: "priced", key: "B", status: "PRICE_MOVED", severity: "CRITICAL", field: "totalPrice", baseline: 4.1, current: 4.2 },
    ],
    verdict: { verdict: "REGRESSION", counts: { critical: 2, warning: 0, info: 0 } },
  } as unknown as Parameters<typeof comparedSummary>[1];
  const out = comparedSummary("smoke", run, "/reports/x/report.html");
  assert.equal(out.baselineStatus, "candidate", "the status rides along, so a door cannot present a candidate as the truth");
  assert.deepEqual(
    out.products.map((p) => [p.code, p.status, p.changed]),
    [
      ["A", "compared", []],
      ["B", "compared", ["unitPrice", "totalPrice"]],
      ["C", "excluded", []],
      ["D", "unmeasured", []],
    ],
  );
  assert.deepEqual(out.products[2]?.reasons, ["pricing context incompatible", "currency USD → EUR"], "an excluded product keeps its reasons");
  assert.deepEqual(out.products[3]?.reasons, ["attempted and could not be measured"], "an unmeasured one says why, from its finding's note");
  assert.deepEqual(out.marks, ["persona differs"]);
  // The verdict speaks for 2 of 4 products, and the summary says so beside it.
  assert.deepEqual([out.coverage.compared, out.coverage.total], [2, 4]);
  assert.match(out.coverage.note ?? "", /only 2 of 4 product\(s\) compared/);
  // A baseline written before statuses existed reads UNRECORDED — never as approved.
  const old = comparedSummary("old", { ...run, baseline: { label: "old" } } as unknown as Parameters<typeof comparedSummary>[1], "");
  assert.equal(old.baselineStatus, "unrecorded");
});

test("cliEquivalent — a comparison the browser asked for is SAID in the handed-over line, with the command that makes it", () => {
  const line = cliEquivalent("custom/x/org/o.json", sweep({ pbeIds: [A], compareWith: "smoke-candidate" }));
  assert.match(line, /# not expressible as flags: the comparison with "smoke-candidate" \(run npm run compare -- <org\.json> --priced smoke-candidate --from-run <runId> afterwards\)/);
});

test("postBulk — a refused batch registers no run: nothing is left 'running' to block a restart", async () => {
  const inFlight = new Map();
  const events: Array<{ type: string }> = [];
  const ctx = {
    profile: { org: "demo", alias: "demo", instanceUrl: "https://example.invalid", authMethod: "sf-cli" },
    inFlight,
    now: new Date(),
    runShort: "badbatch",
    locks: { capFor: () => 5 },
    send: (e: { type: string }) => events.push(e),
  } as unknown as BulkRouteContext;
  await postBulk(ctx, { products: 1, batch: "invalid" }, "unused.json");
  assert.equal(inFlight.size, 0);
  assert.deepEqual(events.map((e) => e.type), ["error"], "no start frame for a run that never started");
});

test("postBulk — the UI door reads its own fields and refuses the old loop's, before anything is registered", async () => {
  const inFlight = new Map();
  const events: Array<{ type: string; message?: string }> = [];
  const ctx = {
    profile: { org: "demo", alias: "demo", instanceUrl: "https://example.invalid", authMethod: "sf-cli" },
    inFlight,
    now: new Date(),
    runShort: "uibulk",
    locks: { capFor: () => 1 },
    send: (e: { type: string; message?: string }) => events.push(e),
  } as unknown as BulkRouteContext;
  // A page still running the browser-side loop sends one unit's run request here: refused by name.
  await postBulk(ctx, { lines: [{ pricebookEntryId: "e1" }], partOfSweep: true }, "unused.json", "UI");
  assert.equal(inFlight.size, 0);
  assert.deepEqual(events.map((e) => e.type), ["error"]);
  assert.match(events[0]!.message ?? "", /unknown field "lines" in a UI sweep request/);
  assert.match(events[0]!.message ?? "", /unknown field "partOfSweep"/);
});

test("postBulk — a comparison with a missing etalon, or a freeze onto an APPROVED one, refuses before any quote is created", async () => {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-bulk-etalon-")));
  const approved = paths.baselineFile("demo", "priced", "approved-etalon");
  mkdirSync(dirname(approved), { recursive: true });
  writeFileSync(approved, JSON.stringify({ version: 1, org: "demo", label: "approved-etalon", status: "approved", products: [] }));
  // A file copied from ANOTHER org's folder under the label a sweep would save as: unreplaceable, so refused up front.
  writeFileSync(paths.baselineFile("demo", "priced", "copied-etalon"), JSON.stringify({ version: 1, org: "other-org", label: "copied-etalon", status: "candidate", products: [] }));
  const attempt = async (body: Record<string, unknown>) => {
    const inFlight = new Map();
    const events: Array<{ type: string; message?: string }> = [];
    const ctx = {
      profile: { org: "demo", alias: "demo", instanceUrl: "https://example.invalid", authMethod: "sf-cli" },
      paths,
      inFlight,
      now: new Date(),
      runShort: "etalon",
      locks: { capFor: () => 5 },
      send: (e: { type: string; message?: string }) => events.push(e),
    } as unknown as BulkRouteContext;
    await postBulk(ctx, { pbeIds: ["01u1"], ...body }, "unused.json");
    assert.equal(inFlight.size, 0, "nothing was registered");
    assert.deepEqual(events.map((e) => e.type), ["error"], "no start frame — no quote was created");
    return events[0]!.message ?? "";
  };
  assert.match(await attempt({ compareWith: "no-such-etalon" }), /no readable priced baseline "no-such-etalon" to compare with \(absent\)/);
  assert.match(await attempt({ freezeAs: "approved-etalon" }), /APPROVED priced baseline, and a sweep saves only candidates/);
  assert.match(await attempt({ freezeAs: "copied-etalon" }), /cannot be replaced: copied-etalon\.json belongs to org "other-org" but sits in org "demo"'s baselines/);
  assert.match(await attempt({ compareWith: "copied-etalon" }), /no readable priced baseline "copied-etalon"/, "and it is not compared either");
});

test("postBulk — the UI sweep header says the width the engine RUNS: the org's ui cap, or the smaller batch asked", async () => {
  const header = async (body: Record<string, unknown>, uiCap: number) => {
    const events: Array<{ type: string; message?: string }> = [];
    const ctx = {
      profile: { org: "demo", alias: "demo", instanceUrl: "https://example.invalid", authMethod: "sf-cli" },
      inFlight: new Map(),
      now: new Date(),
      runShort: "uiwidth",
      // The org passed in is checked: the cap is the ORG's, so a header asking without one would read the default.
      locks: { capFor: (plane: string, org?: string) => (plane === "ui" ? (org === "demo" ? uiCap : 1) : 5) },
      send: (e: { type: string; message?: string }) => events.push(e),
    } as unknown as BulkRouteContext;
    await postBulk(ctx, body, "unused.json", "UI").catch(() => undefined); // the sweep itself has nothing to run on
    return events.find((e) => e.type === "log" && /each quote in its own browser session/.test(e.message ?? ""))?.message ?? "";
  };
  assert.match(await header({ products: 3 }, 1), /1 at a time — the ui plane's cap on "demo"$/, "default org: unchanged");
  assert.match(await header({ products: 3 }, 3), /3 at a time — the ui plane's cap on "demo"$/);
  assert.match(await header({ products: 3, batch: 2 }, 3), /2 at a time — the batch asked for; the ui plane's cap on "demo" is 3/);
  assert.match(await header({ products: 3, batch: 9 }, 3), /3 at a time — the ui plane's cap/, "a wider batch is clamped, and the header says the clamp");
});

test("postBulk — a UI sweep as a Login-As persona opens its identity ZERO times while the plane is held, and runs 1 wide", async () => {
  const locks = new OperationLocks({ ui: 1, data: 5 }, { capOf: (_org, plane) => (plane === "ui" ? 3 : undefined) });
  const holder = locks.acquire({ org: "demo", plane: "ui", type: "another persona run", exclusive: "Login As" });
  const events: Array<{ type: string; message?: string }> = [];
  let opens = 0;
  const ctx = {
    profile: {
      org: "demo",
      alias: "demo",
      instanceUrl: "https://example.invalid",
      authMethod: "sf-cli",
      personas: { salesRep: { alias: "login-as:demo", username: "qa.salesrep@example.com" } },
    },
    inFlight: new Map(),
    now: new Date(),
    runShort: "uisolo",
    locks,
    openRunAs: async () => {
      opens++;
      throw new Error("stop here — the identity is the subject");
    },
    send: (e: { type: string; message?: string }) => events.push(e),
  } as unknown as BulkRouteContext;
  const pending = postBulk(ctx, { products: 3, persona: "salesRep" }, "unused.json", "UI").catch(() => undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(opens, 0, "no identity opened — no Login As — while another run holds the plane");
  assert.ok(events.some((e) => e.type === "queued"), "the sweep says it is waiting");
  const header = events.find((e) => /each quote in its own browser session/.test(e.message ?? ""))?.message ?? "";
  assert.match(header, /1 at a time — persona "salesRep" is reached with Login As/, "one at a time, and why");
  holder.release();
  await pending;
  assert.equal(opens, 1, "opened once the plane was its own");
  assert.deepEqual(locks.status(), [], "the sweep's hold is released when it ends");
});
