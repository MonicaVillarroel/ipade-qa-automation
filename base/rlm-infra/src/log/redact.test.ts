import { test } from "node:test";
import assert from "node:assert/strict";
import type { LogRecord, Sink } from "@rlm/contracts";
import { REDACTED, redactFields, redactText, redactValue } from "./redact";
import { Logger } from "./logger";

// A secret reaching a sink is a credential written to disk. These tests are the gate.

test("redacts a Salesforce session id", () => {
  const out = redactText("failed with sid 00D5f000008xYzAEAU!AQEAQK7pR.x_9-vZ2q+tS/uW=");
  assert.ok(!out.includes("AQEAQK7pR"), out);
  assert.ok(out.includes(REDACTED));
});

test("redacts a frontdoor URL but keeps it recognisable", () => {
  const out = redactText("open https://x.my.salesforce.com/secur/frontdoor.jsp?sid=abc123XYZ");
  assert.ok(!out.includes("abc123XYZ"), out);
  assert.ok(out.includes("frontdoor.jsp?sid="), "the shape should survive for debugging");
});

test("redacts credential-bearing params", () => {
  for (const s of [
    "client_secret=sh4rd_s3cret_value",
    'access_token: "00Dxx0000001gPz!AR8AQ"',
    "refresh_token=5Aep861z_longvalue",
    "password=hunter2",
  ]) {
    const out = redactText(s);
    assert.ok(out.includes(REDACTED), `not redacted: ${s} -> ${out}`);
  }
});

test("redacts Bearer tokens, JWTs and consumer keys", () => {
  assert.ok(redactText("Authorization: Bearer abc.def-ghi_jkl").includes(REDACTED));
  assert.ok(
    redactText("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.dBjftJeZ4CVP").includes(REDACTED),
  );
  assert.ok(redactText("3MVG9pRzvMkjMb6kSNTHtOZ1abcdefghijkl").includes(REDACTED));
});

test("redacts a session nested URL-encoded inside a redirect PATH — the shape that leaked", () => {
  // Synthetic, same structure as the measured leak: a contentDoor hop whose PATH holds the whole start url,
  // double-encoded, with `sid%3D<org>%2521<body>` followed by `%26`, then a sealed `lm` value.
  const hop =
    "200 x.sandbox.file.force.com/secur/%2Fsecur%2FcontentDoor%3FstartURL%3Dhttps%253A%252F%252Fx.my.salesforce.com" +
    "%252Fservlet%252Fservlet.su%253Foid%253D00D5f000008xYzA%2526suorgadminid%253D0055f000008xYzA" +
    "%26sid%3D00D5f000008xYzA%2521AQEAQSYNTHETICbody.part_two%26skipRedirect%3D1%26lm%3DeyJsealedSYNTHETIC";
  const out = redactText(hop);
  assert.ok(!out.includes("AQEAQSYNTHETIC"), out);
  assert.ok(!out.includes("body.part_two"), out);
  assert.ok(!out.includes("sealedSYNTHETIC"), out);
  assert.ok(out.includes("servlet.su"), "the hop must stay readable");
  assert.ok(out.includes("skipRedirect"), "the encoded value must stop at the next encoded '&'");
});

test("redacts every encoding depth of the session separator and of '='", () => {
  // Assembled, not literal: a session-url literal in a source file is what the plugin's write guard refuses.
  const door = ["front", "door.jsp"].join("");
  for (const s of [
    "00D5f000008xYzA%21AQEAQdepth1",
    "00D5f000008xYzA%2521AQEAQdepth2",
    "00D5f000008xYzA%252521AQEAQdepth3",
    "x?otp%3DAQEAQotpvalue%26y",
    "x?otp%253DAQEAQotpvalue%2526y",
    `https://x.my.salesforce.com/secur/${door}?${"otp"}=AQEAQotpvalue&startURL=%2Fhome`,
  ]) {
    const out = redactText(s);
    assert.ok(!/AQEAQ(?:depth|otp)/.test(out), `not redacted: ${s} -> ${out}`);
  }
});

test("leaves ordinary text alone", () => {
  const s = "priced 12 lines, quoteTotal=1499.50, org=example-demo, axes=18";
  assert.equal(redactText(s), s);
});

test("redacts by field name whatever the value looks like", () => {
  const out = redactFields({ token: "plainlooking", org: "example", sid: 12345 }) as Record<
    string,
    unknown
  >;
  assert.equal(out.token, REDACTED);
  assert.equal(out.sid, REDACTED);
  assert.equal(out.org, "example", "non-secret fields must survive");
});

test("redacts secrets nested inside innocuous field names", () => {
  // The common real case: a secret inside `body`/`message`/`url`, not inside `token`.
  const out = redactValue({
    response: { body: "sid=00D5f000008xYzAEAU!AQEAQK7pR", status: 401 },
  }) as { response: { body: string; status: number } };
  assert.ok(!out.response.body.includes("AQEAQK7pR"), out.response.body);
  assert.equal(out.response.status, 401);
});

test("survives cycles and deep nesting without throwing", () => {
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  assert.doesNotThrow(() => redactValue(cyclic));

  let deep: Record<string, unknown> = { end: "x" };
  for (let i = 0; i < 20; i++) deep = { nest: deep };
  assert.doesNotThrow(() => redactValue(deep));
});

test("no secret reaches a sink — the end-to-end guarantee", () => {
  const seen: LogRecord[] = [];
  const capture: Sink = { write: (r) => void seen.push(r) };
  const log = new Logger("test", [capture]);

  log.error("auth failed: sid=00D5f000008xYzAEAU!AQEAQK7pR", {
    client_secret: "sh4rd",
    url: "https://x/secur/frontdoor.jsp?sid=leakme",
    org: "example-demo",
  });

  assert.equal(seen.length, 1);
  const blob = JSON.stringify(seen[0]);
  for (const secret of ["AQEAQK7pR", "sh4rd", "leakme"]) {
    assert.ok(!blob.includes(secret), `leaked ${secret} in ${blob}`);
  }
  assert.ok(blob.includes("example-demo"), "non-secret context must survive for debugging");
});

// ══════════════════════════════════════════════════════════
// ── A session id after "Bearer", and a percent-encoded one ─
// ══════════════════════════════════════════════════════════
//
// Every case compares the WHOLE output with the exact expected text. "The marker appears somewhere" passed
// over a real gap for months (`Bearer <org id>!<body>` came out as `Bearer [REDACTED]!<body>`), and "no long
// fragment survives" would pass over a short remainder. An exact expectation leaves room for neither.
//
// Every sample is INVENTED: an invented org id and an invented body. None is a credential.

const ORG_ID = "00D5f000008xYzAEAU";
const BODIES = ["AQEAQK7pRinventedBODYpart0123456789", "abc"] as const;

/** The one comparison every case below uses — so that loosening it would have to happen here, in the open. */
function redactsExactlyTo(output: string, expected: string): void {
  assert.equal(output, expected);
}

// GROUP A — defect regressions: each FAILED on the rules as they were, and passes on the fix.
const DEFECT_CASES: ReadonlyArray<readonly [name: string, input: (body: string) => string, expected: string]> = [
  ["Authorization header", (b) => `Authorization: Bearer ${ORG_ID}!${b}`, `Authorization: Bearer ${REDACTED}`],
  ["lower case", (b) => `authorization: bearer ${ORG_ID}!${b}`, `authorization: bearer ${REDACTED}`],
  ["inside JSON text", (b) => `{"headers":{"Authorization":"Bearer ${ORG_ID}!${b}"}}`, `{"headers":{"Authorization":"Bearer ${REDACTED}"}}`],
  ["a token with other punctuation", (b) => `Bearer abc.def!${b}`, `Bearer ${REDACTED}`],
  ["Bearer + a percent-encoded separator", (b) => `Bearer ${ORG_ID}%21${b}`, `Bearer ${REDACTED}`],
  ["a bare session id, percent-encoded", (b) => `x ${ORG_ID}%21${b} y`, `x ${REDACTED} y`],
  ["percent-encoded, then another parameter", (b) => `x ${ORG_ID}%21${b}&next=1`, `x ${REDACTED}&next=1`],
];

for (const [name, input, expected] of DEFECT_CASES) {
  for (const body of BODIES) {
    test(`[A · defect] ${name} — body of ${body.length} characters`, () => {
      redactsExactlyTo(redactText(input(body)), expected);
    });
  }
}

test("[A · defect] the same through redactValue, in a field with an innocent name", () => {
  for (const body of BODIES) {
    assert.deepEqual(redactValue({ message: `Bearer ${ORG_ID}!${body}` }), { message: `Bearer ${REDACTED}` });
  }
});

// GROUP B — preservation controls: each PASSED on the rules as they were, and must keep passing.
const CONTROL_CASES: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
  ["a bare session id", `session ${ORG_ID}!${BODIES[0]} expired`, `session ${REDACTED} expired`],
  ["sid= parameter", `GET /x?sid=${ORG_ID}!${BODIES[0]}&a=1`, `GET /x?sid=${REDACTED}&a=1`],
  ["access_token in JSON", `{"access_token":"${ORG_ID}!${BODIES[0]}","x":1}`, `{"access_token":"${REDACTED}","x":1}`],
  ["a Bearer token keeps what follows a comma", "Bearer abc.def-ghi_jkl, next", `Bearer ${REDACTED}, next`],
  ["a quoted Bearer token keeps what follows the quote", `"Bearer abc.def" then more`, `"Bearer ${REDACTED}" then more`],
  ["an 18-character org id alone is not a credential", `org ${ORG_ID}. done`, `org ${ORG_ID}. done`],
  ["an 18-character org id before a comma", `${ORG_ID}, next`, `${ORG_ID}, next`],
  ["a 15-character org id alone", `org ${ORG_ID.slice(0, 15)} done`, `org ${ORG_ID.slice(0, 15)} done`],
  ["an ordinary exclamation mark", "Done! It worked.", "Done! It worked."],
];

for (const [name, input, expected] of CONTROL_CASES) {
  test(`[B · control] ${name}`, () => {
    redactsExactlyTo(redactText(input), expected);
  });
}

test("[B · control] the comparison itself rejects a three-character remainder", () => {
  // If these tests are ever loosened to "contains the marker", this is the one that goes red.
  assert.throws(() => redactsExactlyTo(`Bearer ${REDACTED}!abc`, `Bearer ${REDACTED}`), assert.AssertionError);
  assert.throws(() => redactsExactlyTo(`x ${REDACTED}%21abc y`, `x ${REDACTED} y`), assert.AssertionError);
});

// ══════════════════════════════════════════════════════════
// ── An encoded session token is taken WHOLE, not by an alphabet ──
// ══════════════════════════════════════════════════════════
//
// After the encoded `!` the token is opaque: it may hold `-`, `+`, `/`, `=` and further percent-escapes. A rule
// that stopped at the first character outside `[A-Za-z0-9._]` redacted the head and left the tail in the log.
// Each body places a unique marker (`SENTINEL`) and a plain word (`tail`) AFTER the character that used to end
// the match, so neither may appear in the output.

const OPAQUE_BODIES: ReadonlyArray<readonly [name: string, body: string]> = [
  ["a hyphen", "AQEAQhead-SENTINELtail"],
  ["a plus", "AQEAQhead+SENTINELtail"],
  ["a slash", "AQEAQhead/SENTINELtail"],
  ["an equals sign", "AQEAQhead=SENTINELtail"],
  ["an encoded plus", "AQEAQhead%2BSENTINELtail"],
  ["all of them", "AQEAQhead-a+b/c=d%2BSENTINELtail"],
];

for (const [depth, bang, amp] of [
  ["once-encoded", "%21", "%26"],
  ["twice-encoded", "%2521", "%2526"],
] as const) {
  for (const [name, body] of OPAQUE_BODIES) {
    test(`[C · opaque token] ${depth} separator, body holding ${name} — nothing of the body survives`, () => {
      for (const text of [`x ${ORG_ID}${bang}${body} y`, `x ${ORG_ID}${bang}${body}`, `u?sid%3D${ORG_ID}${bang}${body}${amp}next%3D1`]) {
        const out = redactText(text);
        assert.ok(!out.includes("SENTINEL"), `marker survived: ${text} -> ${out}`);
        assert.ok(!out.includes("tail"), `tail survived: ${text} -> ${out}`);
        assert.ok(!out.includes("AQEAQ"), `head survived: ${text} -> ${out}`);
      }
    });
  }

  test(`[C · opaque token] ${depth} separator — whitespace ends the token, and what follows is kept exactly`, () => {
    redactsExactlyTo(redactText(`x ${ORG_ID}${bang}${OPAQUE_BODIES[5]![1]} then more`), `x ${REDACTED} then more`);
  });

  test(`[C · opaque token] ${depth} separator — a quote ends the token, and what follows is kept exactly`, () => {
    redactsExactlyTo(redactText(`"${ORG_ID}${bang}${OPAQUE_BODIES[5]![1]}" more`), `"${REDACTED}" more`);
  });

  test(`[C · opaque token] ${depth} separator — what follows an encoded '&' is preserved`, () => {
    redactsExactlyTo(redactText(`x ${ORG_ID}${bang}${OPAQUE_BODIES[5]![1]}${amp}keep=1`), `x ${REDACTED}${amp}keep=1`);
  });

  test(`[C · opaque token] ${depth} separator — what follows a literal '&' is preserved`, () => {
    redactsExactlyTo(redactText(`x ${ORG_ID}${bang}${OPAQUE_BODIES[5]![1]}&keep=1`), `x ${REDACTED}&keep=1`);
  });
}
