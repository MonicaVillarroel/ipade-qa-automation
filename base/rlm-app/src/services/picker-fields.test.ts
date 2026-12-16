import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PICKER_FIELDS_FILE, parsePickerFields, readPickerFields } from "./picker-fields";

test("parsePickerFields — both lists, the label defaults to the field, filter only when true, $-keys ignored", () => {
  const f = parsePickerFields({
    $doc: "ignored",
    product: [{ field: "Status__c", label: "Status", filter: true }, { field: "Cost__c" }],
    pricebookEntry: [{ field: "Floor__c", label: " Floor price ", filter: "yes" }],
  });
  assert.deepEqual(f.product, [
    { field: "Status__c", label: "Status", filter: true },
    { field: "Cost__c", label: "Cost__c", filter: false },
  ]);
  assert.deepEqual(f.pricebookEntry, [{ field: "Floor__c", label: "Floor price", filter: false }]);
  assert.deepEqual(f.problems, []);
});

test("parsePickerFields — a malformed entry is refused by name and the rest still served", () => {
  const f = parsePickerFields({
    product: [{ field: "a b" }, { field: "../x" }, { field: "Ok__c" }, { field: "Ok__c" }, { field: "Parent.Name" }, {}],
    pricebookEntry: "not a list",
  });
  assert.deepEqual(
    f.product.map((x) => x.field),
    ["Ok__c", "Parent.Name"],
  );
  assert.equal(f.problems.length, 5);
  assert.ok(f.problems.some((p) => p.includes("listed twice")));
  assert.ok(f.problems.some((p) => p.includes('"pricebookEntry" must be a list')));
  assert.deepEqual(parsePickerFields([]).product, []);
  assert.equal(parsePickerFields(null).problems.length, 1);
});

test("readPickerFields — no file is two empty lists, a broken file says why", () => {
  const dir = mkdtempSync(join(tmpdir(), "rlm-picker-"));
  const none = readPickerFields(dir);
  assert.deepEqual([none.product, none.pricebookEntry, none.problems], [[], [], []]);
  assert.match(none.source, /no picker-fields\.json/);
  writeFileSync(join(dir, PICKER_FIELDS_FILE), "{ not json");
  const broken = readPickerFields(dir);
  assert.deepEqual(broken.product, []);
  assert.equal(broken.problems.length, 1);
  writeFileSync(join(dir, PICKER_FIELDS_FILE), JSON.stringify({ product: [{ field: "X__c", label: "X" }] }));
  assert.deepEqual(readPickerFields(dir).product, [{ field: "X__c", label: "X", filter: false }]);
});
