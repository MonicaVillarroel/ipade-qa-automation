import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// ══════════════════════════════════════════════════════════
// ── The browser scripts are PARSED by a gate, not by a user ──
// ══════════════════════════════════════════════════════════
//
// ── The measured failure this closes, 2026-08-05 ──
//
// An edit left one of `public/*.js` syntactically broken, and `npm run verify` was GREEN: `tsc` covers
// the TypeScript packages and does not include `public/*.js`, the leak gate reads text, and the unit
// suite never loaded these files. So every gate passed while the entire browser UI was dead — nothing
// in that file defined, every tab blank, and the only visible symptom was a dropdown stuck on its
// placeholder.
//
// It was found by opening the page, which is the right instinct and the wrong last line of defence. A
// syntax error is not a subtle behavioural bug; it is exactly what a machine should catch, and checking
// costs milliseconds.
//
// ── Why `new Function` and not a bundler or a linter ──
//
// It answers precisely the question that was unanswered — "does the engine accept this file" — using
// the engine that will run it, and it adds no dependency to a repo whose near-zero-dependency property
// is deliberate. It does NOT execute the body: `new Function(src)` compiles and returns, so a file that
// touches `document` at load time is still safe to check here.
//
// What this deliberately does not do is catch a REFERENCE error (`esc is not defined`) — that needs the
// file executed in a DOM, and the browser smoke run stays the place for it. Parse errors are the class
// that was escaping entirely.

// Resolved from `__dirname` rather than `import.meta`: this tsconfig is `module: commonjs`, where that
// meta-property is not available, and `__dirname` is what the module system actually provides.
const PUBLIC_DIR = join(__dirname, "public");

/** Every browser script that ships. Named so a failure says WHICH file, not "a file". */
function browserScripts(): string[] {
  return readdirSync(PUBLIC_DIR)
    .filter((f) => f.endsWith(".js"))
    .sort();
}

test("every public/*.js parses — the gate that was missing when one of them did not", () => {
  const files = browserScripts();
  // A FLOOR, not `> 0`, and the same reasoning as `RLM_MIN_TEST_FILES` in `scripts/run-tests.mjs`: the
  // quiet failure is not zero files, it is discovery breaking PARTIALLY after a rename or a move. Then
  // this test still passes while checking less than anyone noticed. Set from the actual count.
  assert.ok(
    files.length >= 5,
    `expected at least 5 browser scripts under public/, found ${files.length}: ${files.join(", ")}`,
  );

  for (const file of files) {
    const src = readFileSync(join(PUBLIC_DIR, file), "utf-8");
    assert.doesNotThrow(
      () => new Function(src),
      new RegExp(".*"),
      `public/${file} does not parse — the browser would load it and define NOTHING, so every screen ` +
        `it serves goes blank with no error a gate can see`,
    );
  }
});

// The self-test half: a gate that cannot fail is worse than no gate, because it converts an unchecked
// file into a checked one in the reader's mind. This plants a known-bad sample and asserts the mechanism
// rejects it — the same discipline `check-leaks.mjs` applies to its own tiers, and `dep:law` to the
// dependency gate.
test("the parse check actually rejects broken JavaScript", () => {
  assert.throws(() => new Function("function x( { return }"), SyntaxError);
  assert.throws(() => new Function("const a = ;"), SyntaxError);
  // And it must not reject a file merely because it uses browser globals that do not exist here — a
  // gate that fires on correct input would be turned off within a day.
  assert.doesNotThrow(() => new Function("document.getElementById('x').textContent = 'ok';"));
});

// ══════════════════════════════════════════════════════════
// ── Every sub-tab BUTTON has a panel, and every panel a button ──
// ══════════════════════════════════════════════════════════
//
// ── The measured failure this closes ──
//
// A sub-tab (`rules`) was removed from `index.html` and its name was left in `switchProdTab`'s panel
// list. `$s` answers null for a panel that is not in the DOM, so the next `.classList` threw a
// TypeError — inside the one function EVERY sub-tab click in that section goes through. The section
// would have been completely dead: no panel switch, no active state, no loader, no visible error.
//
// Nothing else could see it. `tsc` does not read `public/*.js`; the parse gate above compiles without
// executing, and a null dereference is a runtime fact; the leak gate reads text. This test reads the
// shipped HTML and asserts the two halves agree, which is the only cheap way to answer it.
//
// It is deliberately BIDIRECTIONAL. A button with no panel is a click that hides everything; a panel
// with no button is content nobody can reach. Both are silent.

/** `<button class="subtab" data-<attr>="name">` → the names, in document order. */
function subtabNames(html: string, attr: string): string[] {
  return [...html.matchAll(new RegExp(`data-${attr}="([a-z-]+)"`, "g"))].map((m) => m[1]!);
}

/** `<div data-<attr>-pane="name">` → the names. */
function panelNames(html: string, attr: string): string[] {
  return [...html.matchAll(new RegExp(`data-${attr}-pane="([a-z-]+)"`, "g"))].map((m) => m[1]!);
}

test("index.html — every sub-tab button has a panel, and every panel has a button", () => {
  const html = readFileSync(join(PUBLIC_DIR, "index.html"), "utf-8");
  // One entry per sub-tab row, and the FLOOR is the same reasoning as the script count above: the quiet
  // failure is not zero rows, it is a rename that makes this test check less than anyone noticed.
  const sections = [
    // Products & Baselines went on 2026-12-04: its parts are the Reference sub-tabs of Catalog & Scenarios.
    { attr: "csref", prefix: "csref", least: 6 },
  ];
  for (const { attr, prefix, least } of sections) {
    const buttons = subtabNames(html, attr);
    const panels = panelNames(html, prefix);
    assert.ok(
      buttons.length >= least,
      `expected at least ${least} [data-${attr}] buttons, found ${buttons.length}: ${buttons.join(", ")}`,
    );
    for (const name of buttons) {
      assert.ok(
        panels.includes(name),
        `[data-${attr}="${name}"] has no #${prefix}-${name} panel — clicking it hides every panel in ` +
          `the section and shows nothing`,
      );
    }
    for (const name of panels) {
      assert.ok(
        buttons.includes(name),
        `#${prefix}-${name} has no [data-${attr}="${name}"] button — the panel exists and nothing can ` +
          `reach it`,
      );
    }
  }
});

test("index.html — every top-level section the shell switches has its panel and its header button (History included)", () => {
  const html = readFileSync(join(PUBLIC_DIR, "index.html"), "utf-8");
  const shell = readFileSync(join(PUBLIC_DIR, "app-shell.js"), "utf-8");
  const list = /const SECTIONS = \[([^\]]*)\]/.exec(shell);
  assert.ok(list, "app-shell.js declares SECTIONS");
  const sections = [...list[1]!.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!);
  assert.ok(sections.includes("history"), "the one History is a top-level section");
  for (const s of sections) {
    assert.ok(html.includes(`id="section-${s}"`), `#section-${s} is missing: switching to it would hide every panel`);
    assert.ok(html.includes(`data-section="${s}"`), `no header button reaches section "${s}"`);
  }
  // The one History's two panels, switched by `switchHistPanel`.
  for (const p of ["runs", "recycle"]) assert.ok(html.includes(`id="hist-${p}"`), `#hist-${p} is missing`);
  // Three tabs (REDESIGN 10.7): Products & Baselines is gone, its markup and its script with it.
  assert.deepEqual(sections, ["tests", "catalog", "history"]);
  assert.ok(!/section-products|data-prodtab|app-core\.js/.test(html), "nothing of Products & Baselines is left in the page");
  const js = browserScripts().map((f) => readFileSync(join(PUBLIC_DIR, f), "utf-8")).join("\n");
  assert.ok(!/#section-products|"prodDetail"|"prodPricing"|"collectBook"|discoverAndSaveCatalog/.test(js), "no script reaches for its ids");
});

test("Reference holds what Products & Baselines showed, and saving a capture is its own act", () => {
  const html = readFileSync(join(PUBLIC_DIR, "index.html"), "utf-8");
  for (const tab of ["catalogs", "products", "attributes", "structure", "pricebooks", "baselines"]) {
    assert.ok(html.includes(`data-csref="${tab}"`), `Reference has a ${tab} sub-tab`);
  }
  assert.ok(html.includes('id="btnCsSaveCapture"'), "Save the current capture as a baseline is a button of its own");
  assert.equal((html.match(/discoverCatalog\(\)/g) || []).length, 1, "one Discover on the page");
  const { catalogSaveLabel } = shipped<{ catalogSaveLabel: (l: string[]) => { label?: string; refusal?: string } }>("app-tests.js", ["catalogSaveLabel"]);
  assert.deepEqual(catalogSaveLabel(["one"]), { label: "one" });
  assert.match(catalogSaveLabel([]).refusal ?? "", /npm run freeze/, "the first baseline is named at the terminal");
  assert.match(catalogSaveLabel(["a", "b"]).refusal ?? "", /would have to pick one/, "never a guess between two");
});

test("the sub-tab check actually rejects a button whose panel was removed", () => {
  // The self-test half. Without it this test converts an unchecked file into a checked one in the
  // reader's mind the moment a regex stops matching the markup it is aimed at.
  const broken = `<button class="subtab" data-csref="rules">R</button><div data-csref-pane="catalogs">`;
  assert.ok(subtabNames(broken, "csref").includes("rules"));
  assert.ok(!panelNames(broken, "csref").includes("rules"), "the sample is only known-bad if it IS bad");
});

// ══════════════════════════════════════════════════════════
// ── app-place — the one browser script a gate can EXECUTE ──
// ══════════════════════════════════════════════════════════
//
// Every other file in `public/` initialises the app at load: it fetches, it sets an interval, it checks the
// onboarding state. Executing one to test thirty lines of logic boots the whole UI and never exits — so
// `app-place.js` was written with NO load-time side effects, and this is the return on that.
//
// It runs the real file through `new Function` with a stub `window` and `localStorage`, so what is asserted
// is the shipped source and not a copy of its logic.

interface PlaceApi {
  placeRemember: (valid: readonly string[], section?: string | null, subtab?: string) => void;
  placeRead: (valid: readonly string[]) => { section: string | null; subtab: Record<string, string> };
  placeLanding: (valid: readonly string[], fallback: string) => string;
}

/** Load the real `app-place.js` over a stub storage. `store` is inspectable, and may be made to throw. */
function loadPlace(opts: { throwOnSet?: boolean; seed?: string } = {}): PlaceApi & { raw: () => string | null } {
  let value: string | null = opts.seed ?? null;
  const localStorage = {
    getItem: () => value,
    setItem: (_k: string, v: string) => {
      if (opts.throwOnSet) throw new Error("storage is unavailable in private mode");
      value = v;
    },
  };
  const win: Record<string, unknown> = {};
  const src = readFileSync(join(PUBLIC_DIR, "app-place.js"), "utf-8");
  new Function("window", "localStorage", src)(win, localStorage);
  return {
    placeRemember: win["placeRemember"] as PlaceApi["placeRemember"],
    placeRead: win["placeRead"] as PlaceApi["placeRead"],
    placeLanding: win["placeLanding"] as PlaceApi["placeLanding"],
    raw: () => value,
  };
}

const SECTIONS = ["cpq", "ui", "products"] as const;

test("app-place — a remembered section and sub-tab come back", () => {
  const p = loadPlace();
  p.placeRemember(SECTIONS, "products", "pricing");
  assert.equal(p.placeLanding(SECTIONS, "cpq"), "products");
  assert.equal(p.placeRead(SECTIONS).subtab["products"], "pricing");
});

test("app-place — a section that NO LONGER EXISTS is refused, and this is the whole point", () => {
  // The failure it prevents: a remembered name with no panel hides EVERY panel and leaves a blank page
  // with no nav highlight — no error, no console message, nothing a parse check could see. A tab removed
  // from this UI is a tab still sitting in somebody's storage, and the reader who meets that page is
  // exactly the one who used it most.
  const p = loadPlace({ seed: JSON.stringify({ section: "rules", subtab: {} }) });
  assert.equal(p.placeRead(SECTIONS).section, null, "not a section any more, so not a landing");
  assert.equal(p.placeLanding(SECTIONS, "cpq"), "cpq", "it falls back rather than blanking the page");
});

test("app-place — remembering a sub-tab does not forget the section, or the other sections' tabs", () => {
  // The merge is why `placeRemember` reads before it writes: a sub-tab click must not drop the rest.
  const p = loadPlace();
  p.placeRemember(SECTIONS, "products", "pricing");
  p.placeRemember(SECTIONS, "ui", "history");
  const place = p.placeRead(SECTIONS);
  assert.equal(place.section, "ui");
  assert.deepEqual(place.subtab, { products: "pricing", ui: "history" });
});

test("app-place — unusable storage is FORGETTING, never a throw", () => {
  // Storage refuses writes in private mode. A reload must not break because the tool cannot remember
  // where it was: forgetting is the acceptable failure, a dead page is not.
  const p = loadPlace({ throwOnSet: true });
  assert.doesNotThrow(() => p.placeRemember(SECTIONS, "products", "pricing"));
  assert.equal(p.placeLanding(SECTIONS, "cpq"), "cpq");
});

test("app-place — garbage in storage reads as nothing remembered", () => {
  for (const seed of ["not json", "null", "[]", '{"section":42}', '{"subtab":"nope"}']) {
    const p = loadPlace({ seed });
    assert.equal(p.placeRead(SECTIONS).section, null, `${seed} must not become a section`);
    assert.deepEqual(p.placeRead(SECTIONS).subtab, {}, `${seed} must not become a sub-tab map`);
    assert.equal(p.placeLanding(SECTIONS, "cpq"), "cpq");
  }
});

// ══════════════════════════════════════════════════════════
// ── The product picker offers the entry a run can sell through ──
// ══════════════════════════════════════════════════════════
//
// A product here carries two entries in ONE book and ONE currency: a legacy entry priced 0 with no selling
// model, and the entry the platform prices (a Monthly entry with a price, measured). The picker broke the tie on "standard
// book", which both are, so row order chose — and it chose the legacy one. Every dashboard run on that product
// then priced an entry the server's own selection never offers (it requires a selling model), while the CLI
// priced the other: one product, two different tests depending on the door a person used.
//
// `pickPbe` is pure, so its SHIPPED source is compiled alone rather than booting the whole page.

type PbeRow = { pbeId: string; currency: string; isStandard: boolean; sellingModelType: string | null; unitPrice: number };

function loadPickPbe(): (candidates: PbeRow[], productCurrency?: string) => PbeRow | null {
  const src = readFileSync(join(PUBLIC_DIR, "app-tests.js"), "utf-8");
  const body = /^function pickPbe\([\s\S]*?\n}\n/m.exec(src);
  assert.ok(body, "pickPbe must still be a top-level function in app-tests.js");
  return new Function(`${body[0]}; return pickPbe;`)();
}

test("product picker — an entry with a selling model wins over a legacy entry in the same book and currency", () => {
  const pickPbe = loadPickPbe();
  const legacy: PbeRow = { pbeId: "01uA", currency: "USD", isStandard: true, sellingModelType: null, unitPrice: 0 };
  const sold: PbeRow = { pbeId: "01uB", currency: "USD", isStandard: true, sellingModelType: "Monthly", unitPrice: 4.5 };
  assert.equal(pickPbe([legacy, sold], "USD")?.pbeId, "01uB", "row order must not decide");
  assert.equal(pickPbe([sold, legacy], "USD")?.pbeId, "01uB");
  // A product with ONLY a legacy entry is still offered: hiding it would hide a catalog fact, and the run says
  // what it found.
  assert.equal(pickPbe([legacy], "USD")?.pbeId, "01uA");
  // The currency rule still comes first: a sellable entry in another currency does not beat the product's own.
  const cad: PbeRow = { pbeId: "01uC", currency: "CAD", isStandard: true, sellingModelType: "Monthly", unitPrice: 6 };
  assert.equal(pickPbe([cad, sold], "USD")?.pbeId, "01uB");
});

// ── The Catalog & Scenarios picker: its quick filters and its book default, on the SHIPPED functions ──
function loadPickerFns(): {
  matchingProductRows: (products: unknown[], opts?: Record<string, unknown>) => Array<{ p: { code: string }; pbe: { pbeId: string } }>;
  orderPricebooks: (books: unknown[], preferNonStandard: boolean) => Array<{ id: string }>;
  PICKER_NONE: string;
} {
  const src = readFileSync(join(PUBLIC_DIR, "app-tests.js"), "utf-8");
  const grab = (re: RegExp, name: string) => {
    const m = re.exec(src);
    assert.ok(m, `${name} must still be top-level in app-tests.js`);
    return m[0];
  };
  const body = [
    grab(/^function pickPbe\([\s\S]*?\n}\n/m, "pickPbe"),
    grab(/^function validPbes\([\s\S]*?\n}\n/m, "validPbes"),
    grab(/^function pbeForBook\([\s\S]*?\n}\n/m, "pbeForBook"),
    grab(/^const PICKER_NONE = .*\n/m, "PICKER_NONE"),
    grab(/^function matchingProductRows\([\s\S]*?\n}\n/m, "matchingProductRows"),
    grab(/^function orderPricebooks\([\s\S]*?\n}\n/m, "orderPricebooks"),
  ].join("\n");
  return new Function(`${body}; return { matchingProductRows, orderPricebooks, PICKER_NONE };`)();
}

const PRODUCTS = [
  {
    code: "B-1", name: "Bundle one", isActive: true, componentCount: 3, type: "Bundle", disqualified: false,
    categories: [{ code: "C1", name: "Cat one" }], extra: { Status__c: "Active" },
    pbes: [
      { pbeId: "e1", pricebookId: "bk", currency: "USD", unitPrice: 0, sellingModelType: null },
      { pbeId: "e2", pricebookId: "bk", currency: "USD", unitPrice: 5, sellingModelType: "Monthly" },
    ],
  },
  {
    code: "F-1", name: "Flat one", isActive: true, componentCount: 0, type: "Bundle", disqualified: true,
    categories: [{ code: "C2", name: "Cat two" }], extra: { Status__c: null },
    pbes: [{ pbeId: "e3", pricebookId: "bk", currency: "CAD", unitPrice: 7, sellingModelType: "One-Time" }],
  },
  {
    code: "L-1", name: "Legacy only", isActive: true, componentCount: 0, categories: [],
    pbes: [{ pbeId: "e4", pricebookId: "bk", currency: "USD", unitPrice: 0, sellingModelType: null }],
  },
];

test("Catalog & Scenarios picker — bundle means components, disqualified, category, the engagement's fields, currency, model", () => {
  const { matchingProductRows, PICKER_NONE } = loadPickerFns();
  const codes = (o: Record<string, unknown>) => matchingProductRows(PRODUCTS, o).map((r) => r.p.code);
  assert.deepEqual(codes({}), ["B-1", "F-1", "L-1"], "no option changes nothing for the old forms");
  assert.deepEqual(codes({ dropUnsold: true }), ["B-1", "F-1"], "an entry priced 0 with no selling model is not offered");
  assert.equal(matchingProductRows(PRODUCTS, { dropUnsold: true })[0]!.pbe.pbeId, "e2", "the entry with a selling model");
  assert.deepEqual(codes({ shape: "bundle" }), ["B-1"], "Type says Bundle on F-1, but it has no component");
  assert.deepEqual(codes({ shape: "flat" }), ["F-1", "L-1"]);
  assert.deepEqual(codes({ disqualified: "yes" }), ["F-1"]);
  assert.deepEqual(codes({ disqualified: "no" }), ["B-1", "L-1"]);
  assert.deepEqual(codes({ category: "C2" }), ["F-1"]);
  assert.deepEqual(codes({ extra: { Status__c: "Active" } }), ["B-1"]);
  assert.deepEqual(codes({ extra: { Status__c: PICKER_NONE } }), ["F-1", "L-1"], "the empty value is a choice too");
  assert.deepEqual(codes({ extra: { Status__c: "" } }), ["B-1", "F-1", "L-1"], "Any");
  assert.deepEqual(codes({ currency: "CAD" }), ["F-1"]);
  assert.deepEqual(codes({ sellingModel: "Monthly" }), ["B-1"]);
});

test("price books — one order everywhere: never the standard book first while another active book prices something", () => {
  const { orderPricebooks } = loadPickerFns();
  const books = [
    { id: "std", isStandard: true, isActive: true, productCount: 900 },
    { id: "small", isStandard: false, isActive: true, productCount: 139 },
    { id: "off", isStandard: false, isActive: false, productCount: 999 },
    { id: "big", isStandard: false, isActive: true, productCount: 903 },
  ];
  assert.deepEqual(
    orderPricebooks(books, true).map((b) => b.id),
    ["big", "small", "std", "off"],
    "active non-standard books first, the one pricing the most first; the first option is the default",
  );
  assert.equal(orderPricebooks(books, false)[0]!.id, "big", "no second rule: an old 'standard first' flag changes nothing");
  assert.equal(orderPricebooks([books[0]!], true)[0]!.id, "std", "with no other book the standard one is still offered");
  // Every select of a book goes through it: the run form's, and the Reference area's Collect baseline.
  const src = readFileSync(join(PUBLIC_DIR, "app-tests.js"), "utf-8");
  const fill = /^async function fillBookSelector\([\s\S]*?\n}\n/m.exec(src);
  assert.ok(fill && /orderPricebooks\(/.test(fill[0]), "fillBookSelector orders its books by orderPricebooks");
  assert.ok(!/preferNonStandard/.test(src), "no caller can still ask for the standard book first");
});

test("app-org-guard — every /api/ call carries the org the page was LOADED on; other URLs and the org probe do not", async () => {
  const calls: Array<{ url: string; org: string | null }> = [];
  let serverOrg = "org-a";
  const stubFetch = async (input: string, init?: { headers?: Headers }) => {
    const h = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers as never);
    calls.push({ url: input, org: h.get("X-RLM-Org") });
    if (input === "/api/core/current-org") return new Response(JSON.stringify({ org: { org: serverOrg } }));
    return new Response("{}", { status: 200 });
  };
  const win: Record<string, unknown> = { fetch: stubFetch, location: { href: "http://127.0.0.1:4331/", origin: "http://127.0.0.1:4331" } };
  const src = readFileSync(join(PUBLIC_DIR, "app-org-guard.js"), "utf-8");
  new Function("window", src)(win);
  const pageFetch = win["fetch"] as (url: string, init?: RequestInit) => Promise<Response>;
  await pageFetch("/api/core/run", { method: "POST", headers: { "Content-Type": "application/json" } });
  serverOrg = "org-b"; // another tab switched the server — this page must keep claiming the org it was loaded on
  await pageFetch("/api/history");
  await pageFetch("/app-shell.js");
  assert.deepEqual(calls, [
    { url: "/api/core/current-org", org: null },
    { url: "/api/core/run", org: "org-a" },
    { url: "/api/history", org: "org-a" },
    { url: "/app-shell.js", org: null },
  ]);
});

// ── app-persona-verify — the Run-as check, asked once per page and kept ──
//
// The real file over a stub fetch whose answers the test releases in any order: the bugs it closes were an OLD check
// answering after a newer one and overwriting it, and an HTTP error kept as if it were an answer.

interface VerifyResult {
  ok: boolean;
  current: boolean;
  stale?: boolean;
  message?: string;
  data?: { options: unknown[]; status: Array<{ id: string }> };
  at?: number;
}
interface Verifier {
  get: (force?: boolean) => Promise<VerifyResult>;
  lastAt: () => number | null;
}

/** A fetch whose every call waits until the test answers it — `answer(i, status, body)` releases call `i`. */
function deferredFetch() {
  const pending: Array<(r: Response) => void> = [];
  const fetchFn = (_url: string) => new Promise<Response>((r) => pending.push(r));
  const answer = (i: number, status: number, body: unknown) =>
    pending[i]!(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  return { fetchFn, answer, calls: () => pending.length };
}

function loadVerifier(fetchFn: (url: string) => Promise<Response>, now = () => 1000): Verifier {
  const win: Record<string, unknown> = {};
  new Function("window", readFileSync(join(PUBLIC_DIR, "app-persona-verify.js"), "utf-8"))(win);
  return (win["createPersonaVerifier"] as (f: typeof fetchFn, n: () => number) => Verifier)(fetchFn, now);
}

const answerOf = (who: string) => ({ options: [{ id: "default" }], status: [{ id: who }] });
const tick = () => new Promise((r) => setImmediate(r));

test("app-persona-verify — an OLD check answering after a newer one is marked not current and kept out", async () => {
  const f = deferredFetch();
  const v = loadVerifier(f.fetchFn);
  const old = v.get(); // page load
  const fresh = v.get(true); // a Log in / Rebind started a new one while the first still runs
  await tick();
  f.answer(1, 200, answerOf("after-login"));
  f.answer(0, 200, answerOf("before-login")); // the old one lands LAST
  const [o, n] = await Promise.all([old, fresh]);
  assert.equal(n.current, true);
  assert.equal(o.current, false, "the late old answer must not be applied");
  const kept = await v.get();
  assert.equal(kept.data?.status[0]?.id, "after-login", "the cache holds the newest answer");
  assert.equal(f.calls(), 2);
});

test("app-persona-verify — a 502 is not kept: the next open asks again", async () => {
  const f = deferredFetch();
  const v = loadVerifier(f.fetchFn);
  const first = v.get();
  await tick();
  f.answer(0, 502, { error: "the org did not answer" });
  const r = await first;
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /did not answer/);
  assert.equal(v.lastAt(), null);
  const again = v.get();
  await tick();
  assert.equal(f.calls(), 2, "the failure was not served from the cache");
  f.answer(1, 200, answerOf("ok"));
  assert.equal((await again).ok, true);
});

test("app-persona-verify — 409 says the page belongs to another sandbox and applies nothing", async () => {
  const f = deferredFetch();
  const v = loadVerifier(f.fetchFn);
  const first = v.get();
  await tick();
  f.answer(0, 409, { error: "this page belongs to org-a, the server is on org-b — reload", staleOrg: true, ...answerOf("other-org") });
  const r = await first;
  assert.equal(r.ok, false);
  assert.equal(r.stale, true);
  assert.equal(r.data, undefined, "nothing from a refused page's answer is applied");
  assert.match(r.message ?? "", /reload/);
  assert.equal(v.lastAt(), null);
});

test("app-persona-verify — the header and the list share ONE request; a kept answer carries its time", async () => {
  const f = deferredFetch();
  const v = loadVerifier(f.fetchFn, () => 42_000);
  const header = v.get(); // page load, for the dot
  const list = v.get(); // the panel opened while it ran
  await tick();
  assert.equal(f.calls(), 1);
  f.answer(0, 200, answerOf("default"));
  const [h, l] = await Promise.all([header, list]);
  assert.ok(h.current && l.current);
  const reopened = await v.get();
  assert.equal(f.calls(), 1, "reopening the list reuses the answer");
  assert.equal(reopened.at, 42_000);
  assert.equal(v.lastAt(), 42_000);
});

test("app-persona-verify — a check skipped while tests are at work still hands the roles over, and is not kept", async () => {
  const f = deferredFetch();
  const v = loadVerifier(f.fetchFn);
  const first = v.get();
  await tick();
  f.answer(0, 200, { options: [{ id: "default", label: "Org user" }, { id: "rep", label: "QA Sales Rep" }], status: [], skipped: "not checked: 1 test session(s) are at work. Check again when they have ended." });
  const r = (await first) as VerifyResult & { skipped?: boolean; roles?: Array<{ id: string }> };
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true);
  assert.deepEqual(r.roles?.map((o) => o.id), ["default", "rep"], "the list can show the roles, disabled");
  assert.equal(v.lastAt(), null, "a skipped check is not an answer to keep");
});

test("app-persona-verify — an answer without the list's shape is an error, not data", async () => {
  const f = deferredFetch();
  const v = loadVerifier(f.fetchFn);
  const first = v.get();
  await tick();
  f.answer(0, 200, { unexpected: true });
  const r = await first;
  assert.equal(r.ok, false);
  assert.equal(v.lastAt(), null);
});

// ══════════════════════════════════════════════════════════
// ── Controls that show only what a run will read (owner's list, 2026-12-04) ──
// ══════════════════════════════════════════════════════════
//
// Each pure rule is compiled from the SHIPPED file by name, as `pickPbe` above, so the assertion is on the code
// the page runs and not on a copy.

/** Top-level `function name(…) {…}` declarations of one public script, compiled together, returned by name. */
function shipped<T>(file: string, names: readonly string[]): T {
  const src = readFileSync(join(PUBLIC_DIR, file), "utf-8");
  const bodies = names.map((n) => {
    const m = new RegExp(`^(?:async )?function ${n}\\([\\s\\S]*?\\n}\\n`, "m").exec(src);
    assert.ok(m, `${n} must still be a top-level function in ${file}`);
    return m[0];
  });
  return new Function(`${bodies.join("\n")}; return { ${names.join(", ")} };`)() as T;
}

test("Run Tests — a kind with no test is not offered; All always is", () => {
  const { kitKindsShown } = shipped<{ kitKindsShown: (k: string[][], t: Array<{ kind: string }>) => string[][] }>("app-kit-tests.js", ["kitKindsShown"]);
  const kinds = [["all", "All"], ["story", "Stories"], ["catalog", "Catalog"], ["pricing", "Pricing"]];
  assert.deepEqual(kitKindsShown(kinds, [{ kind: "story" }]).map(([k]) => k), ["all", "story"]);
  assert.deepEqual(kitKindsShown(kinds, []).map(([k]) => k), ["all"]);
});

test("Run Tests — a test In work shows its newest run, a walk counting; a Ready test its own last result", () => {
  type Row = { runId: string; at: number; test?: { id: string }; purpose?: string; verdictKit?: string; stopped?: unknown };
  const { kitNewestRuns, kitShownRun } = shipped<{
    kitNewestRuns: (rows: Row[]) => Map<string, Row>;
    kitShownRun: (t: { last?: { runId: string; verdict: string; at: number } }, inWork: boolean, newest?: Row) => { runId: string; verdict: string; walk: boolean } | null;
  }>("app-kit-tests.js", ["kitNewestRuns", "kitShownRun"]);
  const rows: Row[] = [
    { runId: "r1", at: 1, test: { id: "a" }, verdictKit: "PASS" },
    { runId: "w2", at: 2, test: { id: "a" }, verdictKit: "INFO", purpose: "exploration" },
    { runId: "m3", at: 3, test: { id: "a" }, verdictKit: "PASS", purpose: "measurement" },
    { runId: "s4", at: 4, test: { id: "b" }, verdictKit: "FAIL", stopped: { step: 2 } },
  ];
  const newest = kitNewestRuns(rows);
  assert.equal(newest.get("a")!.runId, "w2", "a walk counts, a measurement does not");
  const t = { last: { runId: "r1", verdict: "PASS", at: 1 } };
  assert.deepEqual(kitShownRun(t, true, newest.get("a")), { runId: "w2", verdict: "INFO", at: 2, walk: true });
  assert.equal(kitShownRun(t, false, newest.get("a"))!.runId, "r1", "a Ready test keeps its own last result");
  assert.equal(kitShownRun({}, true, newest.get("b"))!.verdict, "STOPPED", "a run that did not finish says so");
  assert.equal(kitShownRun({}, true, undefined), null);
});

test("History — one set of status filters: PASS, FAIL, INFO, Did not finish, Problems; no duplicates", () => {
  const html = readFileSync(join(PUBLIC_DIR, "index.html"), "utf-8");
  const select = /<select[^>]*id="allHistStatus"[^>]*>([\s\S]*?)<\/select>/.exec(html);
  assert.ok(select, "#allHistStatus is on the page");
  const values = [...select[1]!.matchAll(/value="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(values, ["", "PASS", "FAIL", "INFO", "STOPPED", "problems"]);
  type V = { key: string; ok: boolean | null };
  const { histStatusMatches } = shipped<{ histStatusMatches: (f: string, v: V) => boolean }>("app-tests.js", ["histStatusMatches"]);
  const pass: V = { key: "PASS", ok: true };
  const fail: V = { key: "FAIL", ok: false };
  const stopped: V = { key: "STOPPED", ok: false };
  const info: V = { key: "INFO", ok: null };
  const keep = (f: string) => [pass, fail, stopped, info].filter((v) => histStatusMatches(f, v)).map((v) => v.key);
  assert.deepEqual(keep(""), ["PASS", "FAIL", "STOPPED", "INFO"]);
  assert.deepEqual(keep("PASS"), ["PASS"]);
  assert.deepEqual(keep("FAIL"), ["FAIL"]);
  assert.deepEqual(keep("STOPPED"), ["STOPPED"]);
  assert.deepEqual(keep("problems"), ["FAIL", "STOPPED"], "FAIL or did not finish; INFO is not a problem");
});

test("Catalog & Scenarios — sale scenarios by a readable title; a probe and the catalog comparison are not in the list", () => {
  const { scenarioTitle, saleScenarios } = shipped<{
    scenarioTitle: (s: Record<string, unknown>) => string;
    saleScenarios: (l: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  }>("app-catalog.js", ["scenarioTitle", "saleScenarios"]);
  assert.equal(scenarioTitle({ name: "quote-with-one-line" }), "Quote with one line");
  assert.equal(scenarioTitle({ name: "x", title: "Own title" }), "Own title", "a title the scenario carries wins");
  assert.deepEqual(
    saleScenarios([{ name: "a", sale: true }, { name: "probe", sale: false }, { name: "older" }]).map((s) => s["name"]),
    ["a", "older"],
    "a server that does not say `sale` yet still lists its scenarios",
  );
  const html = readFileSync(join(PUBLIC_DIR, "index.html"), "utf-8");
  assert.ok(/<input type="hidden" id="csScenario"/.test(html), "the chosen scenario is a value, not a select of raw ids");
  assert.ok(html.includes('id="csCatalogCompare"') && html.includes('id="btnCsCatRun"'), "the catalog comparison has its own block and Run");
  const js = readFileSync(join(PUBLIC_DIR, "app-catalog.js"), "utf-8");
  assert.ok(!/catalogLabel|data-cs-quote-only/.test(js + html), "choosing a scenario can no longer blank the sale form");
});

test("Catalog & Scenarios — attributes, quote address and the baseline fold are drawn only when a run reads them", () => {
  const { csAnyConfigurable, csQuoteAddressBody, csPickedFirst } = shipped<{
    csAnyConfigurable: (p: Array<{ attributes?: Array<{ readOnly?: boolean }> }>) => boolean;
    csQuoteAddressBody: (shown: boolean, r: { quoteAddress?: unknown }) => Record<string, unknown>;
    csPickedFirst: (rows: Array<{ pbe: { pbeId: string } }>, picked: Set<string>) => Array<{ pbe: { pbeId: string } }>;
  }>("app-catalog.js", ["csAnyConfigurable", "csQuoteAddressBody", "csPickedFirst"]);
  assert.equal(csAnyConfigurable([{ attributes: [] }, {}]), false, "no attribute: no Choose manually");
  assert.equal(csAnyConfigurable([{ attributes: [{ readOnly: true }] }]), false, "read-only on the org cannot be set");
  assert.equal(csAnyConfigurable([{ attributes: [] }, { attributes: [{ readOnly: false }] }]), true);
  assert.deepEqual(csQuoteAddressBody(false, { quoteAddress: { a: 1 } }), {}, "a field not drawn sends nothing");
  assert.deepEqual(csQuoteAddressBody(true, { quoteAddress: { a: 1 } }), { quoteAddress: { a: 1 } });
  const rows = ["a", "b", "c", "d"].map((pbeId) => ({ pbe: { pbeId } }));
  assert.deepEqual(csPickedFirst(rows, new Set(["c", "a"])).map((r) => r.pbe.pbeId), ["a", "c", "b", "d"], "ticked first, order kept");
  const html = readFileSync(join(PUBLIC_DIR, "index.html"), "utf-8");
  assert.ok(/id="csCompareField"/.test(html) && /id="csBaselineSummary"/.test(html), "the compare field and the fold's name can be changed");
  assert.ok(/id="csAttrNone"/.test(html) && /id="csAttrModes"/.test(html), "the radios and the quiet line are separate");
  assert.ok(/id="btnCsOnlyPicked"/.test(html), "Show selected only is beside the table");
});

test("History — the old engine's runs read PASS / FAIL like a kit test's", () => {
  const { histVerdict } = shipped<{ histVerdict: (r: Record<string, unknown>) => { label: string } }>("app-tests.js", ["bulkVerdict", "histVerdict"]);
  assert.equal(histVerdict({ kind: "flow", status: "completed" }).label, "PASS");
  assert.equal(histVerdict({ kind: "flow", status: "failed" }).label, "FAIL");
  assert.equal(histVerdict({ kind: "bulk", counts: { attempted: 2 } }).label, "PASS");
  assert.equal(histVerdict({ kind: "bulk", counts: { attempted: 2, failed: 1 } }).label, "FAIL");
});
