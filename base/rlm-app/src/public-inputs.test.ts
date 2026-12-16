import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// ══════════════════════════════════════════════════════════
// ── The inputs form, the universal scenarios and the queue strip (B3, 2026-12-04) ──
// ══════════════════════════════════════════════════════════
//
// As in public.test.ts: each pure rule is compiled from the SHIPPED file by name, so the assertion is on the code the
// page runs. The page's helpers they call (`esc`, `kitBadge`) are given as a prelude, the way the page defines them.

const PUBLIC_DIR = join(__dirname, "public");
const read = (f: string): string => readFileSync(join(PUBLIC_DIR, f), "utf-8");

function shipped<T>(file: string, names: readonly string[], prelude = ""): T {
  const src = read(file);
  const bodies = names.map((n) => {
    const m = new RegExp(`^(?:async )?function ${n}\\([\\s\\S]*?\\n}\\n`, "m").exec(src);
    assert.ok(m, `${n} must still be a top-level function in ${file}`);
    return m[0];
  });
  return new Function(`${prelude}\n${bodies.join("\n")}; return { ${names.join(", ")} };`)() as T;
}

const PRELUDE = `const esc = (s) => String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const kitBadge = (v) => '<span class="badge">' + esc(v) + "</span>";`;

type Field = Record<string, unknown>;
const kit = shipped<{
  kitFieldHtml: (f: Field, name: string, value?: unknown) => string;
  kitCollectValues: (fields: Field[], raw: Record<string, unknown>) => Record<string, unknown>;
  kitSamplesLine: (t: Record<string, unknown>) => string;
  kitValuesLine: (v: Record<string, unknown>) => string;
  kitUniversal: (tests: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  kitEventLine: (e: Record<string, unknown>) => string;
}>("app-kit-tests.js", ["kitFieldHtml", "kitCollectValues", "kitSamplesLine", "kitValuesLine", "kitUniversal", "kitEventLine"], PRELUDE);

test("inputs form — a field with one possible value is text, not a control; the others are drawn from the declaration", () => {
  const fixed = kit.kitFieldHtml({ name: "saleType", title: "Sale", type: "enum", control: "fixed", value: "new", optional: false }, "saleType");
  assert.match(fixed, /<strong>new<\/strong>/);
  assert.doesNotMatch(fixed, /<select|<input/, "no control for a value nobody can change");
  const select = kit.kitFieldHtml({ name: "country", title: "Country", type: "enum", control: "select", values: ["US", "CA"], optional: false }, "country", "CA");
  assert.match(select, /<select class="config-input config-select" data-kit-field="country">/);
  assert.match(select, /<option value="CA" selected>CA<\/option>/);
  assert.doesNotMatch(select, /<option value="">/, "a required select offers no empty choice");
  const optional = kit.kitFieldHtml({ name: "tier", title: "Tier", type: "enum", control: "select", values: ["a", "b"], optional: true }, "tier");
  assert.match(optional, /<option value="">—<\/option>/);
  const num = kit.kitFieldHtml({ name: "quantity", title: "quantity", type: "int", control: "number", min: 1, max: 10, default: 1, optional: false }, "quantity");
  assert.match(num, /type="number"/);
  assert.match(num, /min="1"/);
  assert.match(num, /max="10"/);
  assert.match(num, /value="1"/, "the declared default is shown");
  const hostile = kit.kitFieldHtml({ name: "x", title: '<img src=x onerror="1">', type: "string", control: "text", optional: false }, "x", '"><b>');
  assert.doesNotMatch(hostile, /<img|<b>/, "titles and values are escaped");
});

test("inputs form — the values sent: numbers as numbers, empty optional values left out, a fixed field left to the kit", () => {
  const fields: Field[] = [
    { name: "country", type: "enum", control: "select" },
    { name: "saleType", type: "enum", control: "fixed", value: "new" },
    { name: "note", type: "string", control: "text", optional: true },
    {
      name: "products",
      type: "products",
      control: "products",
      each: [
        { name: "quantity", type: "int", control: "number" },
        { name: "attributes", type: "attributes", control: "attributes" },
        { name: "promotion", type: "promotion", control: "promotion", optional: true },
        { name: "discountPct", type: "number", control: "number", optional: true },
      ],
    },
  ];
  const v = kit.kitCollectValues(fields, {
    country: "US",
    saleType: "new",
    note: "  ",
    products: [
      { code: " FLAT1 ", quantity: "2", attributes: { COLOR: "Red", SIZE: "" }, promotion: "", discountPct: "" },
      { code: "", quantity: "1" },
      { code: "B2", quantity: "1", attributes: { SIZE: "" }, promotion: "PROMO1", discountPct: "5" },
    ],
  });
  assert.deepEqual(v, {
    country: "US",
    products: [
      { code: "FLAT1", quantity: 2, attributes: { COLOR: "Red" } },
      { code: "B2", quantity: 1, promotion: "PROMO1", discountPct: 5 },
    ],
  });
});

test("inputs form — samples say 'proven k of n'; a sample's values in one line", () => {
  assert.equal(kit.kitSamplesLine({ samplesProven: { proven: 1, of: 3 } }), "proven 1 of 3 samples");
  assert.equal(kit.kitSamplesLine({ samplesProven: { proven: 2, of: 2 } }), "proven, 2 samples");
  assert.equal(kit.kitSamplesLine({}), "", "a test without inputs says nothing");
  assert.equal(kit.kitValuesLine({ country: "US", products: [{ code: "A" }, { code: "B", quantity: 2 }] }), "country US · products A, B ×2");
});

test("Catalog & Scenarios — universal scenarios are the scenario, catalog and pricing tests that declare inputs; none, nothing", () => {
  const tests = [
    { id: "s", kind: "scenario", inputs: {} },
    { id: "c", kind: "catalog", inputs: {} },
    { id: "p", kind: "pricing", inputs: {} },
    { id: "story", kind: "story", inputs: {} },
    { id: "plain", kind: "scenario" },
  ];
  assert.deepEqual(kit.kitUniversal(tests).map((t) => t["id"]), ["s", "c", "p"]);
  assert.deepEqual(kit.kitUniversal([{ id: "plain", kind: "scenario" }]), []);
  const html = read("index.html");
  assert.match(html, /<div id="csUniversal" class="hidden"><\/div>/, "hidden until a universal scenario exists");
  const js = read("app-kit-tests.js");
  assert.match(js, /box\.classList\.add\("hidden"\);\s*box\.innerHTML = "";/, "with none, the block is emptied and hidden");
});

test("Run Tests — a run's stream says where it waits; the page keeps no waiting line of its own", () => {
  assert.match(kit.kitEventLine({ type: "queued", position: 2, why: "1 entry is ahead of it" }), /waiting in the org's queue — #2: 1 entry is ahead of it/);
  assert.match(kit.kitEventLine({ type: "exit", code: 143 }), /stopped/);
  assert.match(kit.kitEventLine({ type: "exit", code: 2 }), /could not run/);
  assert.equal(kit.kitEventLine({ type: "exit", code: 0 }), "");
  assert.match(kit.kitEventLine({ ev: "start", runId: "r", org: "o", door: "ui", inputs: { sample: "flat-us" } }), /sample flat-us/);
  const js = read("app-kit-tests.js");
  assert.doesNotMatch(js, /\/api\/tests\/waiting/, "the waiting line is the server's queue now");
  assert.match(js, /follow: false/, "Run selected puts the selection in the queue");
});

test("Run Tests — a test without inputs gets no inputs line and no form row", () => {
  const js = read("app-kit-tests.js");
  assert.match(js, /const inputs = t\.inputs\s*\?/);
  assert.match(js, /const formRow = t\.inputs \?/);
});

test("the strip — a queue line says what it waits for and who started it; the engine's waits keep their plain line", () => {
  const { opsQueueLine } = shipped<{ opsQueueLine: (w: Record<string, unknown>) => string }>("app-status.js", ["opsQueueLine"]);
  assert.equal(
    opsQueueLine({ org: "o", detail: "t · sample s", position: 2, plane: "test", resource: "browser", by: "a command line or a chat (pid 7)", state: "queued" }),
    "⏳ o · t · sample s · queued #2 · waits for a browser slot · started by a command line or a chat (pid 7)",
  );
  assert.match(opsQueueLine({ org: "o", detail: "t", position: null, plane: "test", resource: "browser", alone: true }), /kept, not counted · waits for a browser slot \(the org to itself\)/);
  assert.equal(opsQueueLine({ org: "o", type: "ui:run", position: 1 }), "⏳ o · ui:run · queued #1", "an engine wait as before");
  const js = read("app-status.js");
  assert.match(js, /data-queue-remove/);
  assert.match(js, /\/api\/queue\/remove/);
});

test("style.css — the B3 additions are one marked block at the end", () => {
  const css = read("style.css");
  const start = css.indexOf("/* ── B3: the inputs form");
  const end = css.indexOf("/* ── end of the B3 block ── */");
  assert.ok(start > 0 && end > start, "the block is marked");
  assert.equal(css.slice(end).trim(), "/* ── end of the B3 block ── */", "and it is the end of the file");
  assert.equal(css.slice(0, start).includes(".kit-inputs"), false, "nothing of it elsewhere");
});
