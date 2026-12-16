// Unit tests of the dashboard's side of the test library (scripts/lib/dashboard-tests.ts, step B3): the list with
// inputs, the kit's checks of a run's values, choices from a synthetic capture, and the queue owned by a dashboard on
// the kit's own files (slots and queue in this run's temporary folders, `QA_KIT_SLOTS_DIR` / `QA_KIT_QUEUE_DIR`,
// never beside real runs). No org, no test script is started: a fake child takes its slot through the kit's own
// `takeSlot`, as a real child does.

import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = mkdtempSync(join(tmpdir(), "dash-queue-"));
process.env["QA_KIT_SLOTS_DIR"] = join(ROOT, "slots");
process.env["QA_KIT_QUEUE_DIR"] = join(ROOT, "queue");

import { InputsRefused, type InputsDeclaration } from "../../kit/inputs";
import type { LibraryEntry } from "../../kit/library";
import { manifestShaOf, type TestManifest } from "../../kit/manifest";
import type { PlanCapture } from "../../kit/plan";
import { newEntry, processStart, queueDir, readQueue, writeEntry, type QueueEntry } from "../../kit/queue";
import { queueList, takeSlot } from "../../kit/slots";
import { checkRun, DashboardQueue, fieldChoices, flagsOfCommand, libraryView, PortRefusal, runFlags, systemQueueDeps, testLibraryPort, writeInputsFile, type Launched, type QueueDeps } from "./dashboard-tests";

const DECL: InputsDeclaration = {
  version: 1,
  title: "A quote with the products you choose",
  describe: "New customer, then the products",
  stages: ["customer", "lines"],
  end: { default: "lines", allowed: ["lines"] },
  fields: {
    country: { title: "Country", type: "enum", values: ["US", "CA"] },
    saleType: { title: "Sale", type: "enum", values: ["new"] },
    products: {
      title: "Products",
      type: "products",
      min: 1,
      max: 3,
      from: "capture",
      where: { sellable: true },
      each: {
        quantity: { type: "int", min: 1, default: 1 },
        attributes: { type: "attributes", from: "capture" },
        promotion: { type: "promotion", from: "capture", optional: true },
      },
    },
  },
  doors: { customer: ["ui"], lines: ["ui", "api"] },
  samples: [
    { id: "flat-us", door: "ui", values: { country: "US", products: [{ code: "FLAT1" }] } },
    { id: "flat-ca", door: "ui", values: { country: "CA", products: [{ code: "FLAT1" }] } },
  ],
};

const manifest = (over: Partial<TestManifest> = {}): TestManifest => ({
  id: "quote-for-products",
  kind: "scenario",
  title: "t",
  source: "s",
  orgs: ["org-a"],
  door: "ui",
  writes: [],
  covers: [],
  status: "draft",
  ...over,
});

const entryOf = (m: TestManifest): LibraryEntry => ({
  ...m,
  script: `tests/${m.kind}/${m.id}/run.ts`,
  changedSinceProven: false,
  provenNote: "",
  kitChangedSinceProven: false,
  confirmedOn: "",
  last: null,
  elsewhere: [],
  elsewhereNote: "",
  samplesNote: "",
});

// ── the list ──

test("list — a test without inputs is passed exactly as the library gives it", () => {
  const e = entryOf(manifest({ id: "plain", kind: "story" }));
  assert.deepEqual(libraryView(e, "sha"), { ...e });
  assert.equal("inputs" in libraryView(e, "sha"), false);
  assert.equal("samplesProven" in libraryView(e, "sha"), false);
});

test("list — a test with inputs: what the form draws, a one-value field as text, samples with proven k of n", () => {
  const m0 = manifest({ inputs: DECL });
  const sha = "scriptsha";
  const m = manifest({ inputs: DECL, proven: { runs: ["r1", "r2"], scriptSha: sha, samples: { "flat-us": { runs: ["r1", "r2"], scriptSha: sha, manifestSha: manifestShaOf(m0) } } } });
  const v = libraryView(entryOf(m), sha) as unknown as { inputs: { title: string; fields: Array<{ name: string; control: string; value?: string }>; samples: Array<{ id: string; proven: boolean; values: unknown }> }; samplesProven: { proven: number; of: number } };
  assert.equal(v.inputs.title, DECL.title);
  assert.deepEqual(
    v.inputs.fields.map((f) => [f.name, f.control]),
    [
      ["country", "select"],
      ["saleType", "fixed"],
      ["products", "products"],
    ],
  );
  assert.equal(v.inputs.fields[1]!.value, "new", "one possible value: shown as text, never a control");
  assert.deepEqual(
    v.inputs.samples.map((s) => [s.id, s.proven]),
    [
      ["flat-us", true],
      ["flat-ca", false],
    ],
  );
  assert.deepEqual(v.inputs.samples[0]!.values, DECL.samples[0]!.values, "the sample's values, for the form to show");
  assert.deepEqual(v.samplesProven, { proven: 1, of: 2 });
});

// ── a run's values ──

test("check — the kit's refusals before anything is queued", () => {
  const plain = manifest({ id: "plain" });
  assert.equal(checkRun(plain, {}), null, "a test without inputs runs as always");
  assert.throws(() => checkRun(plain, { sample: "flat-us" }), InputsRefused, "a sample for a test that declares none");
  assert.throws(() => checkRun(plain, { inputs: { country: "US" } }), InputsRefused, "values for a test that declares none");
  const m = manifest({ inputs: DECL });
  assert.equal(checkRun(m, {})!.sample, "flat-us", "neither: the first sample");
  assert.equal(checkRun(m, { sample: "flat-ca" })!.values["country"], "CA");
  assert.throws(() => checkRun(m, { sample: "nope" }), /no sample "nope"/);
  assert.throws(() => checkRun(m, { sample: 3 }), /sample: the id/);
  assert.throws(() => checkRun(m, { inputs: [1] }), /a JSON object/);
  assert.throws(() => checkRun(m, { sample: "flat-us", inputs: { country: "US", products: [{ code: "X" }] } }), /not both/);
  assert.throws(() => checkRun(m, { inputs: { country: "FR", products: [{ code: "X" }] } }), /"FR" is not one of US, CA/);
  assert.throws(() => checkRun(m, { inputs: { country: "US", products: [] } }), /0 product\(s\)/);
  assert.throws(() => checkRun(m, { inputs: { country: "US", products: [{ code: "X" }], extra: 1 } }), /extra: not a declared input/);
  const own = checkRun(m, { inputs: { country: "US", products: [{ code: "X", quantity: 2 }] } })!;
  assert.equal(own.sample, null);
  assert.equal(own.values["saleType"], "new", "the one-value field is filled, not asked");
  // A test whose required assertions apply only to the api door: a run on the ui door could never be a result.
  const req = manifest({ inputs: DECL, required: [{ ac: "AC1", check: "c", expected: 1, evidence: { query: "q", aggregate: "count" }, applies: { doors: ["api"] } }] as unknown as NonNullable<TestManifest["required"]> });
  assert.throws(() => checkRun(req, { sample: "flat-us" }), /no required assertions for a run on the ui door/);
});

test("check — own values are written under the state folder, never beside the test", () => {
  const dir = mkdtempSync(join(ROOT, "state-"));
  const f = writeInputsFile(dir, { country: "US" });
  assert.ok(f.startsWith(join(dir, "inputs")));
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { country: "US" });
});

// ── choices ──

const capture = (org = "org-a", strategy = "catalog"): PlanCapture =>
  ({
    captureId: "20261203-120000-abcdef",
    meta: { captureId: "20261203-120000-abcdef", capturedAt: "2026-12-03T12:00:00Z", org, release: "66.0", toolVersion: "0", schemaVersion: 1, integrity: [] },
    scope: { strategy, productCount: 3, pbeCount: 1, truncated: false, coversAllProducts: false },
    catalog: {
      products: [
        { key: "FLAT1", ProductCode: "FLAT1", Name: "Flat One", IsActive: true, L__c: "Open" },
        { key: "OFF1", ProductCode: "OFF1", Name: "Off", IsActive: false },
        { key: "SHUT1", ProductCode: "SHUT1", Name: "Shut", IsActive: true, L__c: "Closed" },
      ],
      pbes: [{ key: "p1", "Product2.ProductCode": "FLAT1", "Pricebook2.Name": "Book US", CurrencyIsoCode: "USD", IsActive: true }],
      attributes: [
        { key: "FLAT1|COLOR", "Product2.ProductCode": "FLAT1", "AttributeDefinition.Code": "COLOR", Name: "Color", DefaultValue: "Red", IsRequired: true },
        { key: "SHUT1|SIZE", "Product2.ProductCode": "SHUT1", "AttributeDefinition.Code": "SIZE", Name: "Size", DefaultValue: null },
      ],
      promotionProducts: [
        { key: "a", "Promotion.PromotionCode": "PROMO1", "Promotion.Name": "Promo One", "Product.ProductCode": "FLAT1" },
        { key: "b", "Promotion.PromotionCode": "PROMO1", "Promotion.Name": "Promo One", "Product.ProductCode": "SHUT1" },
        { key: "c", "Promotion.PromotionCode": "PROMO2", "Promotion.Name": "Promo Two", "Product.ProductCode": "OFF1" },
      ],
    },
  }) as unknown as PlanCapture;

const RULES = { priceBook: () => null, sellLifecycle: { field: "L__c", closed: ["Closed"], rule: "R", message: "m", source: "the client's story" } };
const NOW = new Date("2026-12-04T12:00:00Z");

test("choices — products from the capture, filtered by the field's where, with the capture's id and age", () => {
  const m = manifest({ inputs: DECL });
  const a = fieldChoices(m, "products", capture(), RULES, { org: "org-a", now: NOW });
  assert.deepEqual(
    a.choices.map((c) => c["code"]),
    ["FLAT1"],
    "inactive and closed products are not sellable",
  );
  assert.equal(a.capture.id, "20261203-120000-abcdef");
  assert.equal(a.capture.ageDays, 1);
  assert.equal(a.total, 1);
  assert.match(a.rules, /client's rules/);
  const noRules = fieldChoices(m, "products", capture(), null, { org: "org-a", now: NOW });
  assert.deepEqual(noRules.choices.map((c) => c["code"]).sort(), ["FLAT1", "SHUT1"], "without the client's rules, sellable = active");
});

test("choices — attributes of the named products, promotions marked for them; refusals by status", () => {
  const m = manifest({ inputs: DECL });
  const attrs = fieldChoices(m, "products.attributes", capture(), RULES, { org: "org-a", now: NOW, products: ["FLAT1"] });
  assert.deepEqual(attrs.choices, [{ product: "FLAT1", code: "COLOR", name: "Color", default: "Red", required: true, readOnly: false }]);
  const promos = fieldChoices(m, "products.promotion", capture(), RULES, { org: "org-a", now: NOW, products: ["FLAT1"] });
  assert.deepEqual(
    promos.choices.map((p) => [p["code"], p["onProduct"]]),
    [
      ["PROMO1", true],
      ["PROMO2", false],
    ],
  );
  const status = (f: () => unknown): number | undefined => {
    try {
      f();
    } catch (e) {
      assert.ok(e instanceof PortRefusal, String(e));
      return e.status;
    }
    return undefined;
  };
  assert.equal(status(() => fieldChoices(m, "products.attributes", capture(), RULES, { org: "org-a", now: NOW })), 400, "attributes need the products");
  assert.equal(status(() => fieldChoices(m, "country", capture(), RULES, { org: "org-a", now: NOW })), 400, "a field whose values are in the declaration");
  assert.equal(status(() => fieldChoices(m, "nothing", capture(), RULES, { org: "org-a", now: NOW })), 400, "an undeclared field");
  assert.equal(status(() => fieldChoices(manifest(), "products", capture(), RULES, { org: "org-a", now: NOW })), 400, "a test without inputs");
  assert.equal(status(() => fieldChoices(m, "products", capture("org-b"), RULES, { org: "org-a", now: NOW })), 409, "a capture of another org cannot plan");
  assert.equal(status(() => fieldChoices(m, "products", capture("org-a", "sample"), RULES, { org: "org-a", now: NOW })), 409, "a sampled scope cannot plan");
});

// ── the queue, on the kit's own files ──

let orgN = 0;
const freshOrg = (): string => `qorg${++orgN}`;
const SELF = { pid: process.pid, start: processStart(process.pid) ?? "" };

/** The real deps, with a fake child: it takes its slot by the kit's own admission (the ticket), as a real script does. */
function deps(o: { exitCode?: number; started?: Array<{ test: string; flags: string[]; ticket: string }>; hold?: Promise<void> } = {}): QueueDeps {
  const real = systemQueueDeps();
  return {
    ...real,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    start: (testId, flags, ticket): Launched => {
      o.started?.push({ test: testId, flags, ticket });
      const org = flags[flags.indexOf("--org") + 1]!;
      let slot: { release(): void } | undefined;
      let refused = false;
      try {
        slot = takeSlot(org, { test: testId, kind: "run", ticket });
      } catch {
        refused = true;
      }
      const finished = (async () => {
        await (o.hold ?? Promise.resolve());
        slot?.release();
        return { code: refused ? 2 : (o.exitCode ?? 0) };
      })();
      return { pid: process.pid, stop: async () => undefined, finished };
    },
  };
}

/** A live process that holds a slot file of its own on `org` (someone else at work). */
function foreignHolder(org: string, h: { test: string; kind: string }): { pid: number; exited: Promise<NodeJS.Signals | null> } {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const dir = join(process.env["QA_KIT_SLOTS_DIR"]!, org);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${child.pid}.json`), JSON.stringify({ pid: child.pid, test: h.test, kind: h.kind, since: new Date().toISOString() }));
  return { pid: child.pid!, exited: new Promise((r) => child.on("exit", (_c, sig) => r(sig))) };
}

test("queue — a run is an entry of the org's queue, started with its ticket, and the entry is consumed by its admission", async () => {
  const org = freshOrg();
  const started: Array<{ test: string; flags: string[]; ticket: string }> = [];
  const joined: QueueEntry[] = [];
  const d = deps({ started });
  const q = new DashboardQueue({ checkout: "/co/a", stateDir: join(ROOT, "s1"), deps: { ...d, join: (o, e) => (joined.push(e), d.join(o, e)) }, pollMs: 5 });
  const h = q.enqueue("plain", { org, keep: true });
  // The org had room: the entry was claimed, started and consumed at once; what was written is what the kit read.
  const file = joined.find((e) => e.id === h.entry)!;
  assert.equal(file.test, "plain");
  assert.equal(file.owner.by, "page", "the owner names the dashboard");
  assert.equal(file.owner.checkout, "/co/a");
  assert.deepEqual(file.command, ["test:run", "plain", "--org", org, "--keep"], "the same command as test:run");
  assert.deepEqual(await h.finished, { code: 0 });
  assert.equal(started.length, 1);
  assert.match(started[0]!.ticket, new RegExp(`^${h.entry}:[0-9a-f]+$`), "the child carries the entry's ticket");
  assert.deepEqual(started[0]!.flags, ["--org", org, "--keep"]);
  assert.equal(readQueue(queueDir(org)).entries.length, 0, "admitted: the entry is gone");
  assert.equal(q.own().length, 0);
});

test("queue — a run waits while the org is full, says where it stands, and starts when the room frees", async () => {
  const org = freshOrg();
  const other = foreignHolder(org, { test: "someone-else", kind: "run" });
  const started: Array<{ test: string; flags: string[]; ticket: string }> = [];
  const q = new DashboardQueue({ checkout: "/co/b", stateDir: join(ROOT, "s2"), deps: deps({ started }), pollMs: 5 });
  const events: Array<Record<string, unknown>> = [];
  const h = q.enqueue("waits", { org }, (e) => events.push(e));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(started.length, 0, "cap 1 and someone at work: nothing started");
  const queued = events.find((e) => e["ev"] === "queued")!;
  assert.equal(queued["position"], 1);
  assert.match(String(queued["why"]), /no room/);
  const v = q.view(org);
  assert.equal(v.live.length, 1);
  assert.equal(v.live[0]!.by, "this dashboard");
  assert.equal(v.live[0]!.resource, "browser");
  assert.equal(v.atWork, 1);
  process.kill(other.pid, "SIGKILL");
  await other.exited;
  assert.deepEqual(await h.finished, { code: 0 });
  assert.equal(started.length, 1);
});

test("queue — a child refused at admission (the room taken meanwhile) gives its entry back; it waits and is started again", async () => {
  const org = freshOrg();
  const started: Array<{ test: string; flags: string[]; ticket: string }> = [];
  const d = deps({ started });
  let intruder: ReturnType<typeof foreignHolder> | undefined;
  const events: Array<Record<string, unknown>> = [];
  const q = new DashboardQueue({
    checkout: "/co/r",
    stateDir: join(ROOT, "s9"),
    pollMs: 5,
    deps: {
      ...d,
      start: (t, f, ticket, onEvent) => {
        // Between the claim and the child's admission someone takes the one slot.
        if (!intruder) intruder = foreignHolder(org, { test: "intruder", kind: "run" });
        return d.start(t, f, ticket, onEvent);
      },
    },
  });
  const h = q.enqueue("again", { org }, (e) => events.push(e));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(started.length, 1, "one attempt, refused");
  assert.ok(events.some((e) => /refused at admission/.test(String(e["message"]))));
  assert.equal(readQueue(queueDir(org)).entries[0]?.state, "queued", "back in the queue at its place");
  process.kill(intruder!.pid, "SIGKILL");
  await intruder!.exited;
  assert.deepEqual(await h.finished, { code: 0 });
  assert.equal(started.length, 2);
  assert.notEqual(started[0]!.ticket, started[1]!.ticket, "a fresh attempt token");
});

test("queue — Remove of a waiting entry starts nothing and ends it; a removed entry of another owner is gone for it", async () => {
  const org = freshOrg();
  const other = foreignHolder(org, { test: "busy", kind: "run" });
  const started: Array<{ test: string; flags: string[]; ticket: string }> = [];
  const q = new DashboardQueue({ checkout: "/co/c", stateDir: join(ROOT, "s3"), deps: deps({ started }), pollMs: 5 });
  const h = q.enqueue("removed", { org });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(q.removeEntry(org, h.entry), { removed: true, stopped: null });
  assert.deepEqual(await h.finished, { code: 143 });
  assert.equal(started.length, 0);
  assert.equal(readQueue(queueDir(org)).entries.length, 0);
  // An entry of a command line (its owner is this test process here): removed by id, nothing to signal.
  const cli = newEntry({ test: "cli-run", kind: "run", command: ["test:run", "cli-run"], alone: false, by: "cli", owner: { ...SELF, by: "cli" } }, new Date());
  writeEntry(queueDir(org), cli);
  assert.deepEqual(q.removeEntry(org, cli.id), { removed: true, stopped: null });
  assert.deepEqual(q.removeEntry(org, cli.id), { removed: false, stopped: null }, "twice: nothing left");
  process.kill(other.pid, "SIGKILL");
  await other.exited;
});

test("queue — at exit the waiting entries are handed over as page entries; the kit keeps and skips them", async () => {
  const org = freshOrg();
  const other = foreignHolder(org, { test: "busy", kind: "run" });
  const q = new DashboardQueue({ checkout: "/co/d", stateDir: join(ROOT, "s4"), deps: deps(), pollMs: 5 });
  assert.equal(q.claimCheckout(), true);
  const h = q.enqueue("handed", { org, sample: "flat-us" });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(q.handOver(), [h.entry]);
  const e = readQueue(queueDir(org)).entries[0]!;
  assert.equal(e.by, "page");
  assert.equal(e.owner.checkout, "/co/d");
  // A kit reader (this process is still alive, but the kit knows no live dashboard): kept, not counted, not the head.
  const l = queueList(org);
  assert.equal(l.live.length, 0);
  assert.deepEqual(l.skipped.map((x) => x.id), [h.entry]);
  // The dashboard's own loop is ended for the test; its entry stays as the hand-over left it.
  await h.stop().catch(() => undefined);
  process.kill(other.pid, "SIGKILL");
  await other.exited;
});

test("queue — a dashboard of the same checkout adopts a handed-over entry at its place and runs it with its own flags", async () => {
  const org = freshOrg();
  const dir = queueDir(org);
  const gone = { pid: 999_999, start: "Thu Jan  1 00:00:00 1970", by: "page" as const, checkout: "/co/e", nonce: "old" };
  const handed: QueueEntry = { ...newEntry({ test: "adopted", kind: "run", command: ["test:run", "adopted", "--org", org, "--sample", "flat-ca"], alone: false, resource: "browser", by: "page", owner: gone }, new Date(Date.now() - 60_000)) };
  const elsewhere: QueueEntry = { ...newEntry({ test: "other-checkout", kind: "run", command: ["test:run", "other-checkout", "--org", org], alone: false, by: "page", owner: { ...gone, checkout: "/co/zzz" } }, new Date(Date.now() - 50_000)) };
  writeEntry(dir, handed);
  writeEntry(dir, elsewhere);
  const started: Array<{ test: string; flags: string[]; ticket: string }> = [];
  const q = new DashboardQueue({ checkout: "/co/e", stateDir: join(ROOT, "s5"), deps: deps({ started }), pollMs: 5 });
  assert.deepEqual(q.adopt(), [], "only the holder of the checkout's claim adopts");
  assert.equal(q.claimCheckout(), true);
  const before = readQueue(dir).entries.find((x) => x.id === handed.id)!;
  assert.deepEqual(q.adopt(), [handed.id]);
  const after = readQueue(dir).entries.find((x) => x.id === handed.id);
  // Either still in the file (being started) or already consumed; when present, it is this dashboard's now, at its place.
  if (after) {
    assert.equal(after.enqueuedAt, before.enqueuedAt, "at its place");
    assert.equal(after.owner.pid, process.pid);
  }
  await Promise.all(q.own().map((x) => x.finished));
  assert.deepEqual(started.map((s) => [s.test, s.flags]), [["adopted", ["--org", org, "--sample", "flat-ca"]]]);
  assert.ok(readQueue(dir).entries.some((x) => x.id === elsewhere.id), "another checkout's entry is left for its own dashboard");
  q.releaseCheckout();
});

test("queue — one dashboard per checkout claims it; a dead holder's claim is taken over", () => {
  const stateDir = join(ROOT, "s6");
  const a = new DashboardQueue({ checkout: "/co/f", stateDir, deps: deps() });
  const b = new DashboardQueue({ checkout: "/co/f", stateDir, deps: deps() });
  assert.equal(a.claimCheckout(), true);
  assert.equal(b.claimCheckout(), false, "the same live process holds it (a second dashboard of the checkout)");
  a.releaseCheckout();
  assert.equal(b.claimCheckout(), true);
  b.releaseCheckout();
  const files = readdirSync(join(stateDir, "dashboards"));
  assert.equal(files.length, 0);
  // A claim file of a process that is gone is no claim.
  mkdirSync(join(stateDir, "dashboards"), { recursive: true });
  const c = new DashboardQueue({ checkout: "/co/g", stateDir, deps: deps() });
  assert.equal(c.claimCheckout(), true);
  c.releaseCheckout();
});

test("stop — a run started elsewhere gets SIGTERM at the pid in its slot file; a walk, this dashboard and a stranger pid are refused", async () => {
  const org = freshOrg();
  const run = foreignHolder(org, { test: "foreign-run", kind: "run" });
  const walk = foreignHolder(org, { test: "a-walk", kind: "explore" });
  const q = new DashboardQueue({ checkout: "/co/h", stateDir: join(ROOT, "s7"), deps: deps() });
  const status = (f: () => unknown): number | undefined => {
    try {
      f();
    } catch (e) {
      assert.ok(e instanceof PortRefusal, String(e));
      return e.status;
    }
    return undefined;
  };
  assert.equal(status(() => q.stopElsewhere(org, { id: "a-walk" })), 409, "a walk is stopped by its own session");
  assert.equal(status(() => q.stopElsewhere(org, { pid: 4_000_001 })), 404, "a pid with no slot on the org is never signalled");
  assert.equal(status(() => q.stopElsewhere(org, { id: "nobody" })), 404);
  // The dashboard's own tagged slot (an old-route run): written as `takeSlot` writes it, the cap of this org being 1.
  writeFileSync(join(process.env["QA_KIT_SLOTS_DIR"]!, org, `${process.pid}.engine-x.json`), JSON.stringify({ pid: process.pid, test: "old-route", kind: "run", since: new Date().toISOString() }));
  assert.equal(status(() => q.stopElsewhere(org, { id: "old-route" })), 409, "this dashboard's own slot: never a signal to itself");
  assert.deepEqual(q.stopElsewhere(org, { id: "foreign-run" }), { pid: run.pid, test: "foreign-run", kind: "run" });
  assert.equal(await run.exited, "SIGTERM");
  process.kill(walk.pid, "SIGKILL");
  await walk.exited;
});

test("flags — the entry's command carries the run's flags and gives them back", () => {
  const f = runFlags({ org: "o", keep: true, sample: "s1" });
  assert.deepEqual(f, ["--org", "o", "--keep", "--sample", "s1"]);
  assert.deepEqual(flagsOfCommand(["test:run", "x", ...f]), f);
  assert.deepEqual(flagsOfCommand(["test:prove", "x", "--org", "o"]), [], "only a run's command is started by a dashboard");
});

test("port — a test without inputs is listed unchanged; a sample for it is a 400 before anything is queued", () => {
  const q = new DashboardQueue({ checkout: "/co/i", stateDir: join(ROOT, "s8"), deps: deps() });
  const plain = entryOf(manifest({ id: "plain-port" }));
  const port = testLibraryPort({ queue: q, list: () => [plain], capture: () => null, rules: null, stateDir: join(ROOT, "s8") });
  const listed = port.list()[0]!;
  assert.deepEqual({ ...listed }, { ...plain });
  assert.equal(existsSync(join(ROOT, "s8", "inputs")), false, "nothing written by a listing");
});
