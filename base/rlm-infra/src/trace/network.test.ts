import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  APEXREST_NAME,
  describeServerCall,
  descriptorsIn,
  failureCategory,
  routeName,
  ServerCallLog,
  TRANSPORT_FAILED,
  UNRECOGNISED_DESCRIPTOR,
} from "./network";

// ══ The server calls a page made — by NAME, never by body or query string ══

const auraBody = (descriptors: string[]) =>
  "message=" +
  encodeURIComponent(JSON.stringify({ actions: descriptors.map((d, i) => ({ id: `${i};a`, descriptor: d, params: { secret: "VALUE" } })) })) +
  "&aura.token=TOKEN";

test("descriptorsIn — Aura and Apex descriptors become readable names, de-duplicated, in order", () => {
  const body = auraBody([
    "aura://RecordUiController/ACTION$createRecord",
    "apex://SomeQuoteController/ACTION$save",
    "aura://RecordUiController/ACTION$createRecord",
    "serviceComponent://ui.force.components.controllers.lists.ListViewController/ACTION$getItems",
  ]);
  assert.deepEqual(descriptorsIn(body), [
    "RecordUiController.createRecord",
    "apex SomeQuoteController.save",
    "ListViewController.getItems",
  ]);
});

test("describeServerCall — each channel is named, and the query string never survives", () => {
  assert.deepEqual(describeServerCall("https://x.my.salesforce.com/services/apexrest/Pricing/run?sid=SECRET", "POST", null), {
    channel: "apexrest",
    name: APEXREST_NAME,
    method: "POST",
  });
  assert.deepEqual(
    describeServerCall("https://x.my.salesforce.com/services/data/v68.0/ui-api/record-defaults/create/Quote?recordTypeId=012", "GET", null),
    { channel: "ui-api", name: "ui-api/record-defaults/create/Quote", method: "GET" },
  );
  assert.equal(describeServerCall("https://x.my.salesforce.com/services/data/v68.0/sobjects/Quote", "POST", null)?.channel, "rest");
  const aura = describeServerCall("https://x.lightning.force.com/aura?r=12&aura.RecordUi.createRecord=1", "POST", auraBody(["aura://RecordUiController/ACTION$createRecord"]));
  assert.equal(aura?.name, "RecordUiController.createRecord");
});

test("describeServerCall — NEGATIVE: nothing of a body or a token reaches what is kept", () => {
  const kept = JSON.stringify(
    describeServerCall("https://x.lightning.force.com/aura?r=1&sid=SESSIONID", "POST", auraBody(["aura://RecordUiController/ACTION$createRecord"])),
  );
  for (const leak of ["VALUE", "TOKEN", "SESSIONID", "secret"]) assert.ok(!kept.includes(leak), `${leak} must not be kept`);
});

test("describeServerCall — static assets and bodyless Aura calls are not listed", () => {
  assert.equal(describeServerCall("https://x.lightning.force.com/resource/123/app.js", "GET", null), null);
  assert.equal(describeServerCall("https://x.lightning.force.com/aura?r=1", "POST", "message=%7B%7D"), null);
});

test("ServerCallLog — timings, statuses and failures; an HTTP 4xx/5xx and a transport failure both count as failed", () => {
  const log = new ServerCallLog();
  const a = {}, b = {}, c = {};
  log.started(a, "https://x/services/data/v68.0/sobjects/Quote", "POST", null, 1000);
  log.started(b, "https://x/services/apexrest/Pricing", "POST", null, 1000);
  log.started(c, "https://x/services/data/v68.0/query", "GET", null, 1000);
  log.finished(a, 201, 1300);
  log.finished(b, 500, 1500);
  log.failedTransport(c, "net::ERR_CONNECTION_RESET", 1200);
  log.finished({}, 200, 2000); // an unknown request is ignored
  assert.equal(log.calls.length, 3);
  assert.equal(log.calls[0]!.ms, 300);
  assert.deepEqual(log.failures().map((f) => f.name), [APEXREST_NAME, "query"]);
  assert.deepEqual(log.failureLines(), [`apexrest ${APEXREST_NAME} → 500`, "rest query → net::ERR_CONNECTION_RESET"]);
});

// ══ A name is kept by STRUCTURE — a value never rides in as a "name" ══
//
// The markers below are made of letters and digits only, some of them short: the form an alphabet rule lets
// through, and a redactor has no reason to touch. Each stands where a page could put a value.

const HOST = "https://example-org.my.salesforce.com/services/data/v68.0";

test("routeName — the positions the platform defines as names ARE kept (the positive side)", () => {
  assert.equal(routeName(["sobjects", "Quote"]), "sobjects/Quote");
  assert.equal(routeName(["sobjects", "Custom_Thing__c", "describe"]), "sobjects/Custom_Thing__c/describe");
  assert.equal(routeName(["ui-api", "record-defaults", "create", "Quote"]), "ui-api/record-defaults/create/Quote");
  assert.equal(routeName(["query"]), "query");
  assert.equal(routeName(["composite", "tree", "Account"]), "composite/tree/Account");
  assert.deepEqual(descriptorsIn(auraBody(["apex://ns.SomeController/ACTION$save"])), ["apex SomeController.save"]);
});

test("routeName — a position that holds data is written as its LABEL, whatever the data looks like", () => {
  assert.equal(routeName(["sobjects", "Quote", "PRIVATEMARKER1"]), "sobjects/Quote/{id}");
  assert.equal(routeName(["sobjects", "Quote", "ab1"]), "sobjects/Quote/{id}");
  assert.equal(routeName(["sobjects", "Quote", "0Q0xx0000000001", "PRIVATEMARKER2"]), "sobjects/Quote/{id}/{value}");
  assert.equal(routeName(["ui-api", "records", "PRIVATEMARKER3"]), "ui-api/records/{id}");
  assert.equal(routeName(["actions", "custom", "flow", "PRIVATEMARKER4"]), "actions/custom/{value}/{value}");
  assert.equal(routeName(["ui-api", "object-info", "Quote", "picklist-values", "012xx", "Zz9"]), "ui-api/object-info/Quote/picklist-values/{id}/{value}");
});

test("routeName — a route the table does not know keeps the fixed words it starts with, and NO tail", () => {
  assert.equal(routeName(["connect", "PRIVATEMARKER5", "actions"]), "…");
  assert.equal(routeName(["sobjects", "Quote", "0Q0", "a", "b", "PRIVATEMARKER6"]), "sobjects/…");
  assert.equal(routeName(["composite", "PRIVATEMARKER7"]), "composite/…");
  assert.equal(routeName(["sobjects", "not an api name!"]), "sobjects/…");
});

/** An Aura request body: a form whose `message` field is the JSON envelope, beside other form fields. */
const envelope = (actions: unknown[], extraFields = ""): string =>
  `message=${encodeURIComponent(JSON.stringify({ actions }))}&aura.token=TOKEN${extraFields}`;

/** Everything the log can hand out: the file's content and the lines for the run log. */
function bothSinks(log: ServerCallLog): string {
  return JSON.stringify(log.calls) + "\n" + log.failureLines().join("\n");
}

test("NEGATIVE — no marker reaches the file or the run log, from any string the page controls", () => {
  const markers = ["QMARK1", "FRAGMARK2", "COOKIEMARK3", "DESCMARK4", "SEGMARK5", "Zq7", "FAILMARK6", "APEXMARK7", "ab", "METHODMARK8", "BODYMARK9"];
  const log = new ServerCallLog();
  const requests: Array<[string, string, string | null]> = [
    // a query and a fragment
    [`${HOST}/query?q=QMARK1#FRAGMARK2`, "GET", null],
    // a value where an id stands, a long one and a short one
    [`${HOST}/sobjects/Quote/SEGMARK5`, "PATCH", null],
    [`${HOST}/ui-api/records/Zq7`, "GET", null],
    // an unrecognised route with a value in it
    [`${HOST}/connect/SEGMARK5/thing`, "POST", null],
    // an Apex REST path — every segment is the org developer's, so none is kept
    ["https://example-org.my.salesforce.com/services/apexrest/lookup/APEXMARK7", "GET", null],
    ["https://example-org.my.salesforce.com/services/apexrest/ab", "GET", null],
    // a descriptor that is not one, and one whose method is not an identifier
    ["https://example-org.lightning.force.com/aura?r=1", "POST", envelope([{ descriptor: "DESCMARK4 Cookie: a=COOKIEMARK3", params: { v: "BODYMARK9" } }])],
    ["https://example-org.lightning.force.com/aura?r=2", "POST", envelope([{ descriptor: "aura://Ctl/ACTION$do it DESCMARK4" }])],
    // a method that is not a verb
    [`${HOST}/limits`, "METHODMARK8 x", null],
  ];
  requests.forEach(([url, method, body], i) => {
    const key = { i };
    log.started(key, url, method, body, 1000);
    // a failure text that is not a plain token, on every other call; an error status on the rest
    if (i % 2) log.failedTransport(key, "net::ERR_FAILED at https://x/?sid=FAILMARK6 Cookie: s=COOKIEMARK3", 1100);
    else log.finished(key, 500, 1100);
  });
  assert.equal(log.calls.length, requests.length, "every one of them is listed — the test is not vacuous");
  assert.equal(log.failureLines().length, requests.length);
  const out = bothSinks(log);
  for (const m of markers) assert.ok(!out.includes(m), `"${m}" reached an output: ${out}`);
  // What IS there instead — the labels, so the absence above is not an empty log.
  for (const label of ["{id}", "…", APEXREST_NAME, UNRECOGNISED_DESCRIPTOR, TRANSPORT_FAILED, "sobjects/Quote"]) {
    assert.ok(out.includes(label), `the label "${label}" is in the output`);
  }
});

test("failureCategory — a plain error token is kept; anything longer or other is `failed`", () => {
  assert.equal(failureCategory("net::ERR_CONNECTION_RESET"), "net::ERR_CONNECTION_RESET");
  assert.equal(failureCategory("net::ERR_ABORTED; frame detached"), TRANSPORT_FAILED);
  assert.equal(failureCategory("NS_ERROR_FAILURE token=abc"), TRANSPORT_FAILED);
  assert.equal(failureCategory(""), TRANSPORT_FAILED);
});

test("descriptorsIn — a descriptor outside the known form is one fixed label, however many there are", () => {
  const body = envelope([{ descriptor: "anything at all" }, { descriptor: "aura://Ctl/ACTION$ok" }, { descriptor: "https://x/?sid=1" }]);
  assert.deepEqual(descriptorsIn(body), [UNRECOGNISED_DESCRIPTOR, "Ctl.ok"]);
});

// ══ A descriptor is read from the ENVELOPE — the word "descriptor" elsewhere in a body is data ══

const AURA = "https://example-org.lightning.force.com/aura?r=1";
/** A well-formed descriptor made of a marker: the form passes, so only WHERE it stands can keep it out. */
const disguised = (marker: string): string => `apex://${marker}/ACTION$save`;

test("descriptorsIn — only an action's OWN descriptor is a name; one nested in its params is not", () => {
  const body = envelope([
    { descriptor: "aura://RecordUiController/ACTION$createRecord", params: { descriptor: disguised("PARAMMARK1"), deep: { descriptor: disguised("DEEPMARK2") } } },
  ]);
  assert.deepEqual(descriptorsIn(body), ["RecordUiController.createRecord"]);
});

test("descriptorsIn — a body that is not the envelope yields nothing; it is not searched as text", () => {
  for (const body of [
    `"descriptor":"${disguised("RAWMARK3")}"`, // free text, no form field
    `message=%7Bnot json "descriptor":"${disguised("BADJSONMARK4")}"`, // the field is there, its JSON is broken
    `other=${encodeURIComponent(JSON.stringify({ actions: [{ descriptor: disguised("FIELDMARK5") }] }))}`, // another field
    `message=${encodeURIComponent(JSON.stringify({ actions: { descriptor: disguised("NOTLISTMARK6") } }))}`, // not a list
    `message=${encodeURIComponent(JSON.stringify([{ descriptor: disguised("ARRAYMARK7") }]))}`, // no `actions`
    `message=${encodeURIComponent(JSON.stringify({ actions: [{ descriptor: 7 }, null, "x"] }))}`, // not strings
    "",
  ]) {
    assert.deepEqual(descriptorsIn(body), [], body);
  }
});

test("NEGATIVE — a descriptor-shaped value in params, in another form field or in a broken body reaches NEITHER output", () => {
  const markers = ["PARAMMARK1", "DEEPMARK2", "RAWMARK3", "BADJSONMARK4", "FIELDMARK5", "EXTRAMARK8"];
  const log = new ServerCallLog();
  const bodies = [
    envelope([{ descriptor: "aura://RecordUiController/ACTION$createRecord", params: { descriptor: disguised("PARAMMARK1"), deep: { descriptor: disguised("DEEPMARK2") } } }]),
    envelope([{ descriptor: "aura://ListController/ACTION$getItems" }], `&extra=${encodeURIComponent(`"descriptor":"${disguised("EXTRAMARK8")}"`)}`),
    `"descriptor":"${disguised("RAWMARK3")}"`,
    `message=%7Bnot json "descriptor":"${disguised("BADJSONMARK4")}"`,
    `other=${encodeURIComponent(JSON.stringify({ actions: [{ descriptor: disguised("FIELDMARK5") }] }))}`,
  ];
  bodies.forEach((body, i) => {
    const key = { i };
    log.started(key, AURA, "POST", body, 1000);
    log.finished(key, 500, 1100);
  });
  const out = bothSinks(log);
  for (const m of markers) assert.ok(!out.includes(m), `"${m}" reached an output: ${out}`);
  // The positive side: the two real actions ARE listed, and the three bodies with no envelope list nothing.
  assert.deepEqual(log.calls.map((c) => c.name), ["RecordUiController.createRecord", "ListController.getItems"]);
  assert.equal(log.failureLines().length, 2);
});
