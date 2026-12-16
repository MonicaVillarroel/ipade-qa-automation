// The dashboard's side of the test library (docs/REDESIGN.md §11.3 and §11.6, step B3, 2026-12-04): what the
// server's `TestLibraryPort` is made of. The server (`base/rlm-app`) never imports the kit; `scripts/serve.ts`, the
// composition root, hands it this.
//
//   - the list: every test as `listLibrary` gives it; a test that declares inputs carries its declaration as
//     `describeInputs()` draws it, and its samples with their proof state. A test without inputs is passed unchanged;
//   - `check`: the values of one run checked by the kit before anything is queued (`resolveRunInputs`, the door's
//     required assertions), as the command line checks them (exit 2 there, 400 here);
//   - `choices`: a capture-backed field's choices from the org's current capture, with its id and age;
//   - the queue: every run started here is an entry of the org's queue (`state/queue/<org>/`, kit/queue.ts), owned
//     by this dashboard, started with its ticket when it is the head and the org has room, as `--wait` does;
//   - `stopElsewhere`: SIGTERM to the pid in a slot file, for a run started by a command line or a chat.
//
// How a page entry lives (§11.3), and the one place this differs from the plan, said plainly: the kit's readers do
// not yet know whether a dashboard is alive (`world()` in kit/slots.ts gives `dashboardLive` false, "B3"), so an
// entry written with `by: "page"` would be skipped by every one of them, the child started with its ticket included,
// and would never run. Changing that is an edit of kit/slots.ts, which every test imports (it would move every
// test's code fingerprint). So while this dashboard lives its entries are written with the command-line rule (`by:
// "cli"`, removed by the next reader once their owner is gone) and the owner names the dashboard (`owner.by: "page"`,
// its checkout and start nonce); when it shuts down (a restart, Ctrl-C) the entries still waiting are handed over as
// `by: "page"` entries, which the kit keeps and skips (§11.3), and the next dashboard of the same checkout adopts them
// at its start, at their place. A dashboard killed hard (SIGKILL) loses its waiting entries, as a killed `--wait`
// does: nothing had started for them.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describeInputs, InputsRefused, resolveRunInputs, type DescribedField, type FieldDecl, type InputsDeclaration, type RunInputs } from "../../kit/inputs";
import { type LibraryEntry, startTest } from "../../kit/library";
import { ENGAGEMENT_ROOT, findTest, REPO_ROOT, samplesStanding, scriptShaOfDir, type TestManifest } from "../../kit/manifest";
import { captureFacts, PlanRefused, productChoices, type PlanCapture, type PlanRules } from "../../kit/plan";
import { adoptEntry, newEntry, processStart, queueDir, readQueue, ticketOf, type ProcessId, type QueueEntry, type QueueOwner } from "../../kit/queue";
import { doorHasRequired } from "../../kit/required";
import { queueChild, queueEntry, queueJoin, queueList, queueRemove, queueTurn, slotCap, slotHolders, type SlotHolder, type Turn } from "../../kit/slots";

/** A refusal the server answers with `status` (it reads the property; the base imports nothing from here). */
export class PortRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PortRefusal";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// ── the list ──

/** A sample as the form shows it: its id, door, values, and whether it is proven on the test as it is now. */
export interface SampleView {
  id: string;
  door: string;
  values: Record<string, unknown>;
  proven: boolean;
}

/**
 * One test as `GET /api/tests` lists it. A test without inputs: the library's entry, unchanged. A test with inputs:
 * `inputs` is what a form draws (`describeInputs`), its samples with their values and proof state, and
 * `samplesProven` = { proven, of }.
 */
export function libraryView(e: LibraryEntry, scriptSha: string): Omit<LibraryEntry, "inputs"> & { inputs?: unknown; samplesProven?: { proven: number; of: number } } {
  if (!e.inputs) return { ...e };
  const { inputs, ...rest } = e;
  const standing = samplesStanding(e, scriptSha);
  const d = describeInputs(inputs);
  const samples: SampleView[] = inputs.samples.map((s) => ({ id: s.id, door: s.door, values: s.values, proven: standing.proven.includes(s.id) }));
  return { ...rest, inputs: { ...d, samples }, samplesProven: { proven: standing.proven.length, of: samples.length } };
}

/** The script fingerprint of a listed test, from its script's folder. */
export const scriptShaOfEntry = (e: Pick<LibraryEntry, "script">): string => scriptShaOfDir(dirname(join(REPO_ROOT, e.script)));

// ── a run's values ──

export interface RunAsk {
  sample?: unknown;
  inputs?: unknown;
}

/**
 * The inputs of one run, checked by the kit before anything is queued: `resolveRunInputs` and the door's required
 * assertions, the checks `test:run` makes before its slot. A test without inputs given a sample or values is refused,
 * as the command line refuses it. Null: a test without inputs, run as always.
 */
export function checkRun(m: Pick<TestManifest, "inputs" | "required">, ask: RunAsk): RunInputs | null {
  if (ask.sample !== undefined && (typeof ask.sample !== "string" || !ask.sample)) throw new InputsRefused("sample: the id of one of the test's samples");
  if (ask.inputs !== undefined && !isObject(ask.inputs)) throw new InputsRefused("inputs: a JSON object of the declared fields");
  const r = resolveRunInputs(m.inputs, {
    ...(ask.sample !== undefined ? { sample: ask.sample as string } : {}),
    ...(ask.inputs !== undefined ? { values: ask.inputs } : {}),
  });
  if (r && !doorHasRequired(m.required, r.runDoor)) throw new InputsRefused(`no required assertions for a run on the ${r.runDoor} door: this test's "required" names none that applies to it`);
  return r;
}

/** Write a run's own values where the kit reads them (`state/inputs/<nonce>.json`), never inside the test's folder. */
export function writeInputsFile(stateDir: string, values: Record<string, unknown>): string {
  const dir = join(stateDir, "inputs");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().replace(/[-:.]/g, "")}-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(file, JSON.stringify(values, null, 2));
  return file;
}

// ── choices from the capture ──

/** A declared field by name: a top-level one, or one of each product's (`products.attributes`). */
export function declaredField(d: Pick<InputsDeclaration, "fields">, name: string): FieldDecl | null {
  const [top, sub] = name.split(".", 2) as [string, string | undefined];
  const f = d.fields[top];
  if (!f) return null;
  if (sub === undefined) return f;
  return f.type === "products" ? (f.each?.[sub] ?? null) : null;
}

type Row = { key: string; [field: string]: unknown };
const str = (v: unknown): string | null => (typeof v === "string" ? v : v === null || v === undefined ? null : String(v));
const rowsOf = (c: PlanCapture, axis: string): Row[] => (c.catalog[axis] ?? []) as Row[];

/** Whether a choice passes the field's `where` (keys the choice does not carry are said, not guessed). */
function whereFilter<T extends object>(choices: T[], where: Record<string, unknown> | undefined): { kept: T[]; unapplied: string[] } {
  if (!where) return { kept: choices, unapplied: [] };
  const keys = Object.keys(where);
  const known = keys.filter((k) => choices.length === 0 || k in choices[0]!);
  return { kept: choices.filter((c) => known.every((k) => (c as Record<string, unknown>)[k] === where[k])), unapplied: keys.filter((k) => !known.includes(k)) };
}

export interface ChoicesAnswer {
  test: string;
  field: string;
  type: string;
  capture: { id: string; capturedAt: string; ageDays: number; stale: boolean; scope: string; fallback: string | null; source: string };
  /** Whose rules sorted the products as sellable: the client's, or none (sellable = active). */
  rules: string;
  where: Record<string, unknown> | null;
  /** `where` keys the choices do not carry: not applied, said. */
  unapplied: string[];
  total: number;
  choices: Record<string, unknown>[];
}

/**
 * The choices of a capture-backed field (`from: "capture"`): products with their facts, the attributes of the named
 * products, promotions. Refused (400) for a field that takes none; 409 for a capture that cannot plan (another org,
 * a scope that fell back to the sample: `captureFacts` of kit/plan.ts).
 */
export function fieldChoices(m: Pick<TestManifest, "id" | "inputs">, field: string, capture: PlanCapture, rules: PlanRules | null, o: { org: string; now: Date; products?: string[] }): ChoicesAnswer {
  if (!m.inputs) throw new PortRefusal(`test ${m.id} declares no inputs`, 400);
  const f = declaredField(m.inputs, field);
  if (!f) throw new PortRefusal(`test ${m.id} declares no field ${field} (declared: ${Object.keys(m.inputs.fields).join(", ") || "none"})`, 400);
  if (f.from !== "capture") throw new PortRefusal(`field ${field} takes no choices from the capture: its values are in the declaration`, 400);
  let facts: ChoicesAnswer["capture"];
  try {
    facts = captureFacts(capture, o.org, o.now);
  } catch (e) {
    if (e instanceof PlanRefused) throw new PortRefusal(e.message, 409);
    throw e;
  }
  const products = o.products?.filter(Boolean) ?? [];
  const base = { test: m.id, field, type: f.type, capture: facts, rules: rules?.sellLifecycle ? `the client's rules: ${rules.sellLifecycle.source}` : "none: a product is sellable when it is active" };
  if (f.type === "products") {
    const { kept, unapplied } = whereFilter(productChoices(capture, rules ?? { priceBook: () => null }), f.where);
    return { ...base, where: f.where ?? null, unapplied, total: kept.length, choices: kept as unknown as Record<string, unknown>[] };
  }
  if (f.type === "attributes") {
    if (!products.length) throw new PortRefusal(`field ${field}: name the products (?products=<code>,<code>): attributes are per product`, 400);
    const choices = rowsOf(capture, "attributes")
      .filter((r) => products.includes(str(r["Product2.ProductCode"]) ?? ""))
      .map((r) => ({
        product: str(r["Product2.ProductCode"]),
        code: str(r["AttributeDefinition.Code"]) ?? r.key.split("|").pop()!,
        name: str(r["AttributeNameOverride"]) ?? str(r["Name"]) ?? str(r["ProductClassificationAttribute.Name"]),
        default: str(r["DefaultValue"]),
        required: r["IsRequired"] === true,
        readOnly: r["IsReadOnly"] === true,
      }));
    return { ...base, where: null, unapplied: [], total: choices.length, choices };
  }
  if (f.type === "promotion") {
    const by = new Map<string, { code: string; name: string | null; products: string[] }>();
    for (const r of rowsOf(capture, "promotionProducts")) {
      const code = str(r["Promotion.PromotionCode"]);
      if (!code) continue;
      if (!by.has(code)) by.set(code, { code, name: str(r["Promotion.Name"]), products: [] });
      const p = str(r["Product.ProductCode"]);
      if (p) by.get(code)!.products.push(p);
    }
    const choices = [...by.values()]
      .map((x) => ({ ...x, products: [...new Set(x.products)].sort(), ...(products.length ? { onProduct: x.products.some((p) => products.includes(p)) } : {}) }))
      .sort((a, b) => a.code.localeCompare(b.code));
    return { ...base, where: null, unapplied: [], total: choices.length, choices };
  }
  throw new PortRefusal(`field ${field} is of type ${f.type}: no choices come from the capture for it`, 400);
}

/** The field a form draws, by name, from `describeInputs` (a `products.<each>` name included). */
export function describedField(d: { fields: DescribedField[] }, name: string): DescribedField | null {
  const [top, sub] = name.split(".", 2) as [string, string | undefined];
  const f = d.fields.find((x) => x.name === top);
  return !f ? null : sub === undefined ? f : (f.each?.find((x) => x.name === sub) ?? null);
}

// ── the queue, owned by this dashboard ──

/** What a run started here looks like to the server: its entry, a stop, its end, whether its script runs now. */
export interface RunHandle {
  test: string;
  org: string;
  entry: string;
  stop(): Promise<void>;
  finished: Promise<{ code: number }>;
  running(): boolean;
  /** The script's pid while it runs. */
  pid(): number | undefined;
}

/** A child the queue starts for a claimed entry. */
export interface Launched {
  pid: number | undefined;
  stop(): Promise<unknown>;
  finished: Promise<{ code: number }>;
}

/** What the queue asks of the machine; `systemQueueDeps()` gives the real ones (kit/slots.ts under the slot lock). */
export interface QueueDeps {
  join(org: string, e: QueueEntry): void;
  turn(org: string, owner: ProcessId, id: string): Turn;
  child(org: string, id: string, attempt: string, child: ProcessId): void;
  entry(org: string, id: string): QueueEntry | null;
  remove(org: string, id: string): { removed: boolean; signal: ProcessId | null };
  list(org: string): { live: QueueEntry[]; skipped: QueueEntry[]; unreadable: string[] };
  holders(org: string): SlotHolder[];
  cap(org: string): number;
  /** Start a test's script for a claimed entry, with its ticket in the child's environment. */
  start(test: string, flags: string[], ticket: string, onEvent: (e: Record<string, unknown>) => void): Launched;
  processStart(pid: number): string | null;
  kill(pid: number, sig: NodeJS.Signals): void;
  sleep(ms: number): Promise<void>;
  /** The folder of the queue's org folders (`state/queue`). */
  queueRoot(): string;
}

/** Start a test's script with a queue ticket: `startTest` of kit/library.ts, the ticket set only while it spawns. */
function startWithTicket(test: string, flags: string[], ticket: string, onEvent: (e: Record<string, unknown>) => void): Launched {
  const t = findTest(test);
  const before = process.env["QA_KIT_QUEUE_TICKET"];
  // The child's environment is copied when it is spawned, synchronously: the variable is this process's for that
  // instant only, so no slot this process takes itself (an old-route run) ever carries the ticket.
  process.env["QA_KIT_QUEUE_TICKET"] = ticket;
  let started: ReturnType<typeof startTest>;
  try {
    started = startTest(t, flags, onEvent, (line) => onEvent({ ev: "log", message: line }));
  } finally {
    if (before === undefined) delete process.env["QA_KIT_QUEUE_TICKET"];
    else process.env["QA_KIT_QUEUE_TICKET"] = before;
  }
  return { pid: started.child.pid, stop: () => started.stop(), finished: started.finished.then(({ code }) => ({ code })) };
}

export function systemQueueDeps(): QueueDeps {
  return {
    join: queueJoin,
    turn: queueTurn,
    child: queueChild,
    entry: queueEntry,
    remove: queueRemove,
    list: queueList,
    holders: slotHolders,
    cap: slotCap,
    start: startWithTicket,
    processStart,
    kill: (pid, sig) => void process.kill(pid, sig),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    queueRoot: () => dirname(queueDir("_")),
  };
}

/** How often a waiting entry asks for its turn (as `--wait`, kit/queue-wait.ts). */
export const DASHBOARD_POLL_MS = 2_000;

/** What a run is started with: the flags `test:run` takes, so that the entry's command is the same command. */
export interface RunOptions {
  org: string;
  keep?: boolean;
  sample?: string;
  inputsFile?: string;
}

export const runFlags = (o: RunOptions): string[] => ["--org", o.org, ...(o.keep ? ["--keep"] : []), ...(o.sample ? ["--sample", o.sample] : []), ...(o.inputsFile ? ["--inputs", o.inputsFile] : [])];

/** The flags back from an entry's command (`["test:run", <id>, ...flags]`), for an adopted entry. */
export function flagsOfCommand(command: readonly string[]): string[] {
  return command[0] === "test:run" ? command.slice(2) : [];
}

/** Who started an entry, in the strip's words. */
export function startedBy(e: Pick<QueueEntry, "by" | "owner">, self: ProcessId): string {
  if (e.owner.by === "page") return e.owner.pid === self.pid && e.owner.start === self.start ? "this dashboard" : e.by === "page" ? "a dashboard that is gone (kept a day for the next one to adopt)" : `another dashboard (pid ${e.owner.pid})`;
  return `a command line or a chat (pid ${e.owner.pid})`;
}

/** One queue entry as `GET /api/queue` and the strip show it. */
export interface QueueEntryView {
  entry: string;
  test: string;
  kind: string;
  state: string;
  /** 1 for the head; null for a page entry kept for adoption (not counted). */
  position: number | null;
  resource: string;
  alone: boolean;
  by: string;
  mine: boolean;
  enqueuedAt: string;
  sample: string | null;
  ownValues: boolean;
}

export interface QueueView {
  org: string;
  cap: number;
  atWork: number;
  live: QueueEntryView[];
  skipped: QueueEntryView[];
  unreadable: string[];
}

/** The queue of one dashboard process: its entries, their dispatch, adoption at start and hand-over at exit. */
export class DashboardQueue {
  readonly owner: QueueOwner;
  private readonly handles = new Map<string, RunHandle & { cancel(): void }>();
  private readonly deps: QueueDeps;
  private readonly pollMs: number;
  private holdsLock = false;
  private readonly lockFile: string;

  constructor(o: { checkout: string; stateDir: string; deps?: QueueDeps; pollMs?: number; self?: ProcessId }) {
    this.deps = o.deps ?? systemQueueDeps();
    this.pollMs = o.pollMs ?? DASHBOARD_POLL_MS;
    const self = o.self ?? { pid: process.pid, start: this.deps.processStart(process.pid) ?? "" };
    this.owner = { ...self, by: "page", checkout: o.checkout, nonce: randomBytes(6).toString("hex") };
    this.lockFile = join(o.stateDir, "dashboards", `${createHash("sha256").update(o.checkout).digest("hex").slice(0, 16)}.json`);
  }

  /**
   * One dashboard per checkout adopts and hands over (§11.3, `state/dashboard.lock`; here one file per checkout,
   * because the state folder is the main checkout's and is shared with every worktree). True when this one holds it.
   */
  claimCheckout(): boolean {
    mkdirSync(dirname(this.lockFile), { recursive: true });
    for (let i = 0; i < 2; i++) {
      try {
        writeFileSync(this.lockFile, JSON.stringify({ pid: this.owner.pid, start: this.owner.start, checkout: this.owner.checkout, nonce: this.owner.nonce }), { flag: "wx" });
        this.holdsLock = true;
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let held: ProcessId | null = null;
        try {
          held = JSON.parse(readFileSync(this.lockFile, "utf8")) as ProcessId;
        } catch {
          /* torn: treated as gone */
        }
        if (held && this.deps.processStart(held.pid) === held.start) return false;
        rmSync(this.lockFile, { force: true });
      }
    }
    return false;
  }

  /** Let the checkout go (at exit). */
  releaseCheckout(): void {
    if (!this.holdsLock) return;
    try {
      const held = JSON.parse(readFileSync(this.lockFile, "utf8")) as { nonce?: string };
      if (held.nonce === this.owner.nonce) rmSync(this.lockFile, { force: true });
    } catch {
      /* gone */
    }
    this.holdsLock = false;
  }

  /** The runs this dashboard drives, waiting or running. */
  own(): RunHandle[] {
    return [...this.handles.values()];
  }

  /** The handle of a test this dashboard drives, if any. */
  ownOf(test: string): RunHandle | undefined {
    return [...this.handles.values()].find((h) => h.test === test);
  }

  /**
   * Put a run in the org's queue and drive it: wait for its turn, start its script with the ticket, wait again if
   * the script was refused at admission. `onEvent` gets `{ ev: "queued", position, why }` while it waits and the
   * script's own lines once it runs.
   */
  enqueue(test: string, o: RunOptions & { alone?: boolean }, onEvent: (e: Record<string, unknown>) => void = () => {}): RunHandle {
    const flags = runFlags(o);
    const e = newEntry({ test, kind: "run", command: ["test:run", test, ...flags], ...(o.inputsFile ? { inputs: o.inputsFile } : {}), alone: !!o.alone, resource: "browser", by: "cli", owner: this.owner }, new Date());
    this.deps.join(o.org, e);
    return this.drive(o.org, e, flags, onEvent);
  }

  /**
   * At start, under the checkout's claim: the page entries a previous dashboard of this checkout handed over, taken
   * at their place (same id, same time) and driven. Returns the adopted entry ids.
   */
  adopt(onEvent: (test: string, e: Record<string, unknown>) => void = () => {}): string[] {
    if (!this.holdsLock) return [];
    const root = this.deps.queueRoot();
    if (!existsSync(root)) return [];
    const out: string[] = [];
    for (const org of readdirSync(root)) {
      if (org.startsWith(".")) continue;
      for (const e of readQueue(join(root, org)).entries) {
        if (e.by !== "page" || e.owner.checkout !== this.owner.checkout) continue;
        if (this.deps.processStart(e.owner.pid) === e.owner.start) continue;
        // The kit's adoption, then written with the rule a live owner's entry has (see the header).
        const mine: QueueEntry = { ...adoptEntry(e, this.owner), by: "cli" };
        this.deps.join(org, mine);
        this.drive(org, mine, flagsOfCommand(e.command), (x) => onEvent(e.test, x));
        out.push(e.id);
      }
    }
    return out;
  }

  /**
   * At exit: the entries still waiting become page entries, which the kit keeps and skips until a dashboard of this
   * checkout adopts them (§11.3). A claimed entry is left as it is (its child is this process's and ends with it;
   * the next reader clears the claim). Synchronous: it runs in the process's `exit` handler.
   */
  handOver(): string[] {
    const out: string[] = [];
    for (const h of this.handles.values()) {
      if (h.running()) continue;
      const e = this.deps.entry(h.org, h.entry);
      if (!e || e.state !== "queued") continue;
      this.deps.join(h.org, { ...e, by: "page" });
      out.push(e.id);
    }
    this.releaseCheckout();
    return out;
  }

  /** Take an entry out of the queue (anyone's): first the entry, then the child it names is stopped. */
  removeEntry(org: string, entry: string): { removed: boolean; stopped: number | null } {
    const own = this.handles.get(entry);
    if (own) {
      own.cancel();
      const r = this.deps.remove(org, entry);
      if (own.running()) void own.stop();
      return { removed: r.removed, stopped: null };
    }
    const r = this.deps.remove(org, entry);
    if (r.signal && this.deps.processStart(r.signal.pid) === r.signal.start) {
      this.deps.kill(r.signal.pid, "SIGTERM");
      return { removed: r.removed, stopped: r.signal.pid };
    }
    return { removed: r.removed, stopped: null };
  }

  /** The org's queue as the strip shows it: who waits, for which resource, who started it. */
  view(org: string): QueueView {
    const q = this.deps.list(org);
    const self = { pid: this.owner.pid, start: this.owner.start };
    const one = (e: QueueEntry, position: number | null): QueueEntryView => {
      const flags = flagsOfCommand(e.command);
      const at = flags.indexOf("--sample");
      return {
        entry: e.id,
        test: e.test,
        kind: e.kind,
        state: e.state,
        position,
        resource: e.resource ?? "browser",
        alone: e.alone,
        by: startedBy(e, self),
        mine: e.owner.pid === self.pid && e.owner.start === self.start,
        enqueuedAt: e.enqueuedAt,
        sample: at >= 0 ? (flags[at + 1] ?? null) : null,
        ownValues: !!e.inputs,
      };
    };
    const holders = this.deps.holders(org);
    return {
      org,
      cap: this.deps.cap(org),
      atWork: holders.filter((h) => !h.uncounted).length,
      live: q.live.map((e, i) => one(e, i + 1)),
      skipped: q.skipped.map((e) => one(e, null)),
      unreadable: q.unreadable,
    };
  }

  /**
   * Stop a run started elsewhere (a command line, a chat): SIGTERM to the pid in its slot file, by test id or by pid.
   * Never this dashboard's own process (its old-route runs stop through `/api/core/run/stop`), never a walk (it is
   * stopped by its own session), never a pid that holds no slot on the org.
   */
  stopElsewhere(org: string, t: { id?: string; pid?: number }): { pid: number; test: string; kind: string } {
    const holders = this.deps.holders(org);
    const h = t.pid !== undefined ? holders.find((x) => x.pid === t.pid) : (holders.find((x) => x.test === t.id && !x.uncounted) ?? holders.find((x) => x.test === t.id));
    if (!h) throw new PortRefusal(t.pid !== undefined ? `pid ${t.pid} holds no slot on org ${org}: only a run at work on the org is stopped from here` : `no run of ${t.id} holds a slot on org ${org}`, 404);
    if (h.pid === this.owner.pid) throw new PortRefusal(`that slot is this dashboard's own (an old-route run): stop it with its own Stop (/api/core/run/stop)`, 409);
    if (h.kind === "explore") throw new PortRefusal(`${h.test} is a live walk (pid ${h.pid}): a walk is stopped by its own session (npm run test:explore -- stop)`, 409);
    this.deps.kill(h.pid, "SIGTERM");
    return { pid: h.pid, test: h.test, kind: h.kind };
  }

  private drive(org: string, entry: QueueEntry, flags: string[], onEvent: (e: Record<string, unknown>) => void): RunHandle {
    const d = this.deps;
    const owner: ProcessId = { pid: this.owner.pid, start: this.owner.start };
    let cancelled = false;
    let child: Launched | undefined;
    const id = entry.id;
    const loop = async (): Promise<{ code: number }> => {
      let said = "";
      for (;;) {
        if (cancelled) return { code: 143 };
        const turn = d.turn(org, owner, id);
        if ("gone" in turn) {
          onEvent({ ev: "log", message: `taken out of the queue of ${org}: nothing was started` });
          return { code: 143 };
        }
        if ("waiting" in turn) {
          const line = `${turn.waiting.position ?? "-"} ${turn.waiting.why}`;
          if (line !== said) onEvent({ ev: "queued", position: turn.waiting.position, why: turn.waiting.why, entry: id });
          said = line;
          await d.sleep(this.pollMs);
          continue;
        }
        const attempt = turn.claimed.claim!.attempt;
        if (cancelled) {
          d.remove(org, id);
          return { code: 143 };
        }
        onEvent({ ev: "log", message: `its turn on ${org}: starting` });
        child = d.start(entry.test, flags, ticketOf(turn.claimed, attempt), onEvent);
        if (child.pid) d.child(org, id, attempt, { pid: child.pid, start: d.processStart(child.pid) ?? "" });
        const r = await child.finished;
        child = undefined;
        const now = d.entry(org, id);
        if (now && now.state === "queued" && !cancelled) {
          // Refused at admission (the room was taken meanwhile): back in the queue at its place.
          onEvent({ ev: "log", message: `refused at admission (the room was taken meanwhile): back in the queue at its place` });
          said = "";
          continue;
        }
        // Admitted (the entry is gone), or the script ended before its admission (a claim left: removed now).
        if (now) d.remove(org, id);
        return r;
      }
    };
    const finished = loop()
      .catch((e: unknown) => {
        onEvent({ ev: "log", message: `the queue could not start it: ${(e as Error).message}` });
        try {
          d.remove(org, id);
        } catch {
          /* the next reader clears it */
        }
        return { code: 2 };
      })
      .finally(() => this.handles.delete(id));
    const handle = {
      test: entry.test,
      org,
      entry: id,
      finished,
      running: () => !!child,
      pid: () => child?.pid,
      cancel: () => void (cancelled = true),
      stop: async (): Promise<void> => {
        cancelled = true;
        if (child) await child.stop();
        else d.remove(org, id);
      },
    };
    this.handles.set(id, handle);
    return handle;
  }
}

/** Where the engagement's state is (the main checkout's, as the kit's slots and queue). */
export const ENGAGEMENT_STATE = join(ENGAGEMENT_ROOT, "state");

/** Whether a run of this test needs the org to itself to start: none does since 2026-12-12 (a QA user's Login As waits only its turn among switches, kit/slots.ts). */
export const aloneOf = (_m: Pick<TestManifest, "persona">): boolean => false;

// ── the port the server gets ──

/** A test by id, or a 404 refusal. */
function testOf(id: string): ReturnType<typeof findTest> {
  try {
    return findTest(id);
  } catch (e) {
    throw new PortRefusal((e as Error).message, 404);
  }
}

/** The test must be declared for the org, as `startById` requires. */
function forOrg(t: ReturnType<typeof findTest>, org: string): void {
  if (!t.manifest.orgs.includes(org)) throw new PortRefusal(`test ${t.manifest.id} is not declared for org ${org} (its manifest lists: ${t.manifest.orgs.join(", ")})`, 400);
}

/**
 * The server's test library (`TestLibraryPort` of base/rlm-app), made of the kit: the list with inputs, the kit's
 * checks, choices from the capture, the queue owned by `queue`, a stop of a run started elsewhere.
 */
export function testLibraryPort(o: { queue: DashboardQueue; list: () => LibraryEntry[]; capture: (org: string) => PlanCapture | null; rules: PlanRules | null; stateDir: string; examples?: () => string[] }) {
  const q = o.queue;
  return {
    list: () => o.list().map((e) => libraryView(e, e.inputs ? scriptShaOfEntry(e) : "")),
    ...(o.examples ? { exampleIds: o.examples } : {}),
    atWork: (org: string) => slotHolders(org).map((h) => `${h.test} ${h.kind}`),
    sessions: (org: string) =>
      slotHolders(org).map((h) => {
        const own = q.own().some((r) => r.running() && r.pid() === h.pid);
        const by = h.pid === q.owner.pid ? "this dashboard (an old-route run)" : own ? "this dashboard" : h.kind === "explore" ? `a live walk (pid ${h.pid})` : `a command line or a chat (pid ${h.pid})`;
        return { test: h.test, kind: h.kind, since: h.since, pid: h.pid, by };
      }),
    check: (id: string, a: { org: string; sample?: unknown; inputs?: unknown }) => {
      const t = testOf(id);
      forOrg(t, a.org);
      try {
        checkRun(t.manifest, { ...(a.sample !== undefined ? { sample: a.sample } : {}), ...(a.inputs !== undefined ? { inputs: a.inputs } : {}) });
      } catch (e) {
        if (e instanceof InputsRefused) throw new PortRefusal(e.message, 400);
        throw e;
      }
    },
    start: (id: string, a: { org: string; keep?: boolean; sample?: string; inputs?: Record<string, unknown> }, onEvent: (e: Record<string, unknown>) => void) => {
      const t = testOf(id);
      forOrg(t, a.org);
      const inputsFile = a.inputs !== undefined ? writeInputsFile(o.stateDir, a.inputs) : undefined;
      return q.enqueue(t.manifest.id, { org: a.org, ...(a.keep ? { keep: true } : {}), ...(a.sample ? { sample: a.sample } : {}), ...(inputsFile ? { inputsFile } : {}), alone: aloneOf(t.manifest) }, onEvent);
    },
    choices: (id: string, field: string, a: { org: string; products?: string[] }) => {
      const t = testOf(id);
      const c = o.capture(a.org);
      if (!c) throw new PortRefusal(`no capture of org ${a.org}: run Discover first`, 404);
      return fieldChoices(t.manifest, field, c, o.rules, { org: a.org, now: new Date(), ...(a.products ? { products: a.products } : {}) });
    },
    queue: (org: string) => q.view(org),
    dequeue: (org: string, entry: string) => q.removeEntry(org, entry),
    stopElsewhere: (org: string, t: { id?: string; pid?: number }) => q.stopElsewhere(org, t),
    ownRuns: () => q.own().map((r) => ({ test: r.test, running: r.running() })),
  };
}
