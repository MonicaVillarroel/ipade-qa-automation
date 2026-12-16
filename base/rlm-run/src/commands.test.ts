import { strict as assert } from "node:assert";
import { test } from "node:test";
import { normalizeBulkCommand, normalizeRunCommand, runArgsOf, type RunCommand } from "./commands";

// One normalizer per kind of request, used by every door. These pin the rules once; the routes' tests pin
// only that a refusal arrives before anything is registered.

const ok = (raw: unknown, door: "API" | "UI" = "API"): RunCommand => {
  const r = normalizeRunCommand(raw, door);
  assert.ok(r.ok, r.ok ? "" : r.errors.join("; "));
  return r.command;
};
const refused = (raw: unknown, door: "API" | "UI" = "API"): string => {
  const r = normalizeRunCommand(raw, door);
  assert.ok(!r.ok, "expected a refusal");
  return r.ok ? "" : r.errors.join("; ");
};

// ── products: `lines` was plural, and only [0] was read for a long time ──

test("run — one line keeps the SINGULAR entry, quantity and all; no quantity means absent, not zero", () => {
  assert.deepEqual(runArgsOf(ok({ lines: [{ pricebookEntryId: "e1", quantity: 3 }] })), {
    pricebookEntryId: "e1",
    quantity: 3,
    keep: false,
    dryRun: false,
  });
  assert.deepEqual(ok({ lines: [{ pricebookEntryId: "e1" }] }).product, { kind: "one", pricebookEntryId: "e1" });
});

test("run — several lines become the hand-picked SET, in the order sent", () => {
  assert.deepEqual(ok({ lines: [{ pricebookEntryId: "e1" }, { pricebookEntryId: "e2" }] }).product, {
    kind: "set",
    pricebookEntryIds: ["e1", "e2"],
  });
});

test("run — a SET carrying a per-line quantity is REFUSED, not stripped; an explicit 1 says nothing new", () => {
  assert.match(refused({ lines: [{ pricebookEntryId: "e1", quantity: 2 }, { pricebookEntryId: "e2" }] }), /per-line quantity.*1 of them do/);
  assert.equal(ok({ lines: [{ pricebookEntryId: "e1", quantity: 1 }, { pricebookEntryId: "e2", quantity: 1 }] }).product.kind, "set");
});

test("run — a line naming no entry is an error, not a silently dropped row", () => {
  // It used to be dropped, so an unselected product ran the scenario's rule instead while the form said otherwise.
  assert.match(refused({ lines: [{ quantity: 2 }] }), /lines\[0\]" names no pricebookEntryId/);
  assert.equal(ok({ lines: [] }).product.kind, "scenario", "an empty list is no pick at all");
});

test("run — quantity is a positive whole number on EVERY door (the API door used to pass anything)", () => {
  for (const q of [0, -1, 1.5, "2", null]) {
    if (q === null) continue;
    assert.match(refused({ lines: [{ pricebookEntryId: "e1", quantity: q }] }), /"quantity" must be a positive whole number/);
    assert.match(refused({ lines: [{ pricebookEntryId: "e1", quantity: q }] }, "UI"), /"quantity" must be a positive whole number/);
  }
});

test("run — a width by role and a hand-picked set select different products: both at once is refused", () => {
  assert.match(refused({ productCount: 3, lines: [{ pricebookEntryId: "e1" }] }), /select different products/);
  assert.deepEqual(runArgsOf(ok({ productCount: 3 })).productCount, 3);
});

// ── one meaning per field ──

test("run — an unknown field is refused BY NAME: a field nobody reads configures nothing", () => {
  // Measured: the API form sent `locationsFile`, the UI form `product.code/name/search` and `address`.
  assert.match(refused({ locationsFile: "sites.csv" }), /unknown field "locationsFile"/);
  assert.match(refused({ address: { City: "x" } }, "UI"), /unknown field "address"/);
  assert.match(refused({ product: { pbeId: "e1" } }, "UI"), /unknown field "product"/);
  // Measured 2026-10-15: both forms sent `quoteName`, it was read here and dropped by the run — the naming
  // policy names every record. The form's field said "editable"; the quote carried a different name.
  assert.match(refused({ quoteName: "MY_QUOTE" }), /unknown field "quoteName"/);
  assert.match(refused({ quoteName: "MY_QUOTE" }, "UI"), /unknown field "quoteName"/);
  // UI-only fields are unknown on the API door.
  assert.match(refused({ watch: true }), /unknown field "watch"/);
  assert.equal(ok({ watch: true }, "UI").ui?.headed, true);
});

test("run — every error is reported, not just the first", () => {
  const msg = refused({ persona: 3, steps: "1,2", cleanup: "false" });
  assert.match(msg, /"persona" must be a string/);
  assert.match(msg, /"steps" must be a list/);
  assert.match(msg, /"cleanup" must be true or false/);
});

test("run — cleanup defaults ON; only an explicit false keeps records", () => {
  assert.equal(ok({}).keep, false);
  assert.equal(ok({ cleanup: true }).keep, false);
  assert.equal(ok({ cleanup: false }).keep, true);
});

test("run — an EMPTY sites list is kept as zero sites; absent stays absent", () => {
  assert.deepEqual(runArgsOf(ok({ sites: [] })).sites, []);
  assert.equal("sites" in runArgsOf(ok({})), false);
  assert.match(refused({ sites: [{ City: 3 }] }), /"sites\[0\]" must be an object of string values/);
});

test("run — the quote address has ONE name on both doors", () => {
  const address = { Street: "1 Example Way", City: "Example" };
  assert.deepEqual(runArgsOf(ok({ quoteAddress: address })).quoteAddress, address);
  assert.deepEqual(runArgsOf(ok({ quoteAddress: address }, "UI")).quoteAddress, address);
});

test("run — the same request means the same run on both doors (bar the door's own fields)", () => {
  const raw = { scenario: "s", lines: [{ pricebookEntryId: "e1", quantity: 2 }], steps: ["1", "2"], cleanup: false };
  assert.deepEqual(runArgsOf(ok(raw, "API")), runArgsOf(ok(raw, "UI")));
});

test("run — not an object at all is refused, with what arrived", () => {
  assert.match(refused([1, 2]), /must be a JSON object/);
  assert.match(refused(null), /must be a JSON object/);
});

// ── the sweep ──

test("sweep — a width or a pick: never neither, never both (the CLI refused both, HTTP let the pick win)", () => {
  const r = normalizeBulkCommand({});
  assert.ok(!r.ok && /pick at least one product, or state a width/.test(r.errors.join(" ")));
  const both = normalizeBulkCommand({ products: 5, pbeIds: ["a", "b"] });
  assert.ok(!both.ok && /select different products/.test(both.errors.join(" ")));
  const picked = normalizeBulkCommand({ pbeIds: ["a", "b", "a"] });
  assert.deepEqual(picked.ok && picked.command.selection, { kind: "picked", pbeIds: ["a", "b"] });
  const width = normalizeBulkCommand({ products: 5 });
  assert.deepEqual(width.ok && width.command.selection, { kind: "width", products: 5 });
});

test("sweep — batch, kind and the strict boolean are checked once, for every door", () => {
  const bad = normalizeBulkCommand({ products: 1, batch: "invalid", kind: "weekly", cleanup: "false" });
  assert.ok(!bad.ok);
  const msg = bad.ok ? "" : bad.errors.join("; ");
  assert.match(msg, /"batch" must be a positive whole number/);
  assert.match(msg, /"kind" must be one of recurring, one-time, any/);
  assert.match(msg, /"cleanup" must be true or false/);
});

test("sweep — groups and attribute picks name entries, so a width by role cannot carry them", () => {
  const r = normalizeBulkCommand({ products: 3, groups: { a: "Quote 1" } });
  assert.ok(!r.ok && /"groups" applies to a hand-picked set/.test(r.errors.join(" ")));
});

test("sweep — the price book travels in the command, so the handed-over CLI line can carry it", () => {
  const r = normalizeBulkCommand({ products: 2, pricebookId: "book-1" });
  assert.equal(r.ok && r.command.pricebookId, "book-1");
});

test("sweep — the UI door takes the single UI run's own two fields; the API door refuses them by name", () => {
  const ui = normalizeBulkCommand({ pbeIds: ["a"], watch: true, uiOptions: { accountMode: "existing" } }, "UI");
  assert.ok(ui.ok);
  assert.equal(ui.ok && ui.command.door, "UI");
  assert.deepEqual(ui.ok && ui.command.ui, { headed: true, uiOptions: { accountMode: "existing" } });
  const api = normalizeBulkCommand({ pbeIds: ["a"], watch: true });
  assert.ok(!api.ok && /unknown field "watch" in an API sweep request/.test(api.errors.join(" ")));
});

test("run — `partOfSweep` is gone: the sweep's units never pass through a door, so a stale page is refused by name", () => {
  assert.match(refused({ partOfSweep: true }, "UI"), /unknown field "partOfSweep"/);
});

test("sweep — compareWith names a priced baseline to compare the sweep with; freezeAs must be a label a freeze accepts", () => {
  const ok = normalizeBulkCommand({ pbeIds: ["a"], compareWith: "smoke-candidate", freezeAs: "smoke-candidate-2" });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.command.compareWith, "smoke-candidate");
    assert.equal(ok.command.freezeAs, "smoke-candidate-2");
  }
  // Refused BEFORE the sweep: the freeze would refuse a non-kebab label only after every quote was created.
  const bad = normalizeBulkCommand({ pbeIds: ["a"], freezeAs: "Smoke Candidate" });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.errors.join(" "), /"freezeAs" must be a kebab-case label/);
  const badCompare = normalizeBulkCommand({ pbeIds: ["a"], compareWith: "Not A Label" });
  assert.equal(badCompare.ok, false);
});

// ── a currency is never taken from a request, and neither is the mark that switches its checks off ──

test("run and sweep — `currency` and `currencyOrigin` are refused BY NAME on every door", () => {
  // A sweep hands its units a currency marked `sweep-selection`, and a unit so marked skips the named-currency
  // checks. If a request could carry that mark, a caller could switch the checks off for a currency it named.
  for (const door of ["API", "UI"] as const) {
    assert.match(refused({ currencyOrigin: "sweep-selection" }, door), /unknown field "currencyOrigin"/);
    assert.match(refused({ currency: "AAA", currencyOrigin: "sweep-selection" }, door), /unknown field "currency"/);
    const sweep = normalizeBulkCommand({ products: 2, currency: "AAA", currencyOrigin: "sweep-selection" }, door);
    assert.equal(sweep.ok, false);
    assert.match(JSON.stringify(sweep), /unknown field \\"currency\\"/);
    assert.match(JSON.stringify(sweep), /unknown field \\"currencyOrigin\\"/);
  }
});
