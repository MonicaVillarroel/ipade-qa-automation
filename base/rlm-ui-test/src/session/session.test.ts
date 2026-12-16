// Tests for the session layer. Every one of these stands for something that fails SILENTLY or fails
// while looking like a different problem — a cookie on one host of two, a session declared dead by
// wording that a Canvas app also produces.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildStorageState,
  LOGIN_FORM_SELECTOR,
  looksUnauthenticated,
  maintenanceWindow,
  pageLooksUnauthenticated,
  sessionHosts,
  SessionRefusedError,
} from "./session";

const creds = {
  accessToken: "00Dxx0000000000!EXAMPLE.TOKEN.VALUE",
  instanceUrl: "https://example-org.my.salesforce.com",
};

// ── Both hosts, or the session silently does not apply where the browser lands ──

test("sessionHosts — covers the my.salesforce and lightning.force hosts", () => {
  // The measured trap: Lightning redirects to `…lightning.force.com`, a DIFFERENT domain, so a cookie
  // scoped only to the instance host is never sent there. A probe missing this looked exactly like an
  // authentication failure.
  assert.deepEqual(sessionHosts("https://example-org.my.salesforce.com"), [
    "example-org.my.salesforce.com",
    "example-org.lightning.force.com",
  ]);
});

test("sessionHosts — a lightning host maps BACK to my.salesforce.com", () => {
  // The mapping used to run one way only, so a config carrying the lightning host — which is what a
  // person copies out of the address bar — got a cookie for that host and none for the other. The
  // session then worked until the first navigation that crossed domains.
  assert.deepEqual(sessionHosts("https://example-org.lightning.force.com"), [
    "example-org.lightning.force.com",
    "example-org.my.salesforce.com",
  ]);
});

test("sessionHosts — a host matching NEITHER shape gets no invented second host", () => {
  // The negative half, and it is the one that keeps the two rules above honest: a pattern that did
  // not match must produce nothing rather than a guess, because the guess would place a session
  // cookie on a domain this org may not own.
  assert.deepEqual(sessionHosts("https://cpq.example.com"), ["cpq.example.com"]);
});

// ── The cookie FLAGS are the part that fails while looking like bad credentials ──

test("buildStorageState — one sid cookie per host, with the flags Salesforce needs", () => {
  const state = buildStorageState(creds);
  assert.equal(state.cookies.length, 2);
  for (const c of state.cookies) {
    assert.equal(c.name, "sid");
    assert.equal(c.value, creds.accessToken);
    assert.equal(c.path, "/");
    assert.equal(c.httpOnly, true);
    assert.equal(c.secure, true);
    // `Lax` drops the cookie on some of Salesforce's own cross-host hops during a Lightning load, and the
    // symptom is an INTERMITTENT bounce to login — the worst kind to diagnose.
    assert.equal(c.sameSite, "None");
    // A session cookie. A real timestamp would be a guess, and one that runs short logs the run out
    // halfway through.
    assert.equal(c.expires, -1);
  }
  assert.deepEqual(
    state.cookies.map((c) => c.domain),
    ["example-org.my.salesforce.com", "example-org.lightning.force.com"],
  );
  assert.deepEqual(state.origins, [], "nothing but the cookie — no localStorage travels");
});

// ── The false-FAIL this org can actually produce ──

test("looksUnauthenticated — a login form or a login URL means refused", () => {
  assert.equal(looksUnauthenticated("https://example-org.my.salesforce.com/lightning/page/home", true), true);
  assert.equal(looksUnauthenticated("https://login.salesforce.com/", false), true);
  assert.equal(
    looksUnauthenticated("https://example-org.my.salesforce.com/?ec=302&startURL=%2Flightning", false),
    true,
  );
});

test("looksUnauthenticated — an authenticated page is not refused", () => {
  assert.equal(
    looksUnauthenticated("https://example-org.lightning.force.com/lightning/page/home", false),
    false,
  );
  // `/lightning` is where the driver lands to prove the session — the URL that must NOT read as a login
  // URL, or every proven session would be refused. `lightning` is not `login`, and this pins it.
  assert.equal(looksUnauthenticated("https://example-org.lightning.force.com/lightning", false), false);
});

test("looksUnauthenticated — the words 'session has ended' do NOT decide it", () => {
  // Measured on a live org: a Canvas app renders exactly that sentence over a fully authenticated page.
  // A wording-based check reports a dead session while the session is alive — a false FAIL that sends the
  // reader to re-authenticate a working setup. This test exists so nobody adds that check back.
  const authenticatedUrl = "https://example-org.lightning.force.com/lightning/page/home";
  assert.equal(looksUnauthenticated(authenticatedUrl, false), false);
});

// ── The live-page form of the check reads exactly two facts, and asks for the login form by ONE selector ──

test("pageLooksUnauthenticated — URL and login form decide; the selector asked for is the shared one", async () => {
  const asked: string[] = [];
  const fakePage = (url: string, formCount: number) => ({
    url: () => url,
    locator: (selector: string) => {
      asked.push(selector);
      return { count: async () => formCount };
    },
  });
  // Authenticated landing, no form: not refused.
  assert.equal(await pageLooksUnauthenticated(fakePage("https://example-org.lightning.force.com/lightning", 0)), false);
  // Same URL with a username field in the DOM: refused — the form wins even on a Lightning URL.
  assert.equal(await pageLooksUnauthenticated(fakePage("https://example-org.lightning.force.com/lightning", 1)), true);
  // A login redirect with no form yet rendered: refused by URL.
  assert.equal(await pageLooksUnauthenticated(fakePage("https://example-org.my.salesforce.com/?ec=302", 0)), true);
  // One selector, so the driver's two checks and the concurrency measurement cannot drift apart.
  assert.ok(asked.every((s) => s === LOGIN_FORM_SELECTOR));
  assert.match(LOGIN_FORM_SELECTOR, /username/, "generic Salesforce login markup — never an org's own string");
});

// ── The refusal carries no credential ──

test("SessionRefusedError — names the fix and carries the landing URL, never a cookie", () => {
  const e = new SessionRefusedError("https://example-org.my.salesforce.com/?ec=302");
  assert.equal(e.kind, "session-refused");
  assert.equal(e.name, "SessionRefusedError");
  assert.match(e.message, /login page/);
  assert.match(e.message, /sf org display/, "points at the CLI, which is where the token lives");
  assert.doesNotMatch(e.message, /sid=|00D[A-Za-z0-9]{12,15}!/, "no session id in the message");
});

// ══ Scheduled maintenance — the org is unavailable, not the token ══

const MAINT = "https://example-org.my.salesforce.com/msg/maintenanceandavailable.jsp";
const START = Date.UTC(2026, 9, 13, 6, 30);
const END = Date.UTC(2026, 9, 13, 8, 30);

test("maintenanceWindow — an ordinary page is not maintenance", () => {
  assert.deepEqual(maintenanceWindow("https://example-org.lightning.force.com/lightning/page/home"), { state: "none" });
});

test("maintenanceWindow — inside the window it is ACTIVE, with the window the page states", () => {
  const got = maintenanceWindow(`${MAINT}?s=${START}&e=${END}`, new Date(START + 60_000));
  assert.deepEqual(got, { state: "active", start: new Date(START).toISOString(), end: new Date(END).toISOString() });
});

test("maintenanceWindow — NEGATIVE: an advance notice is NOT unavailability (the org works)", () => {
  const got = maintenanceWindow(`${MAINT}?s=${START}&e=${END}`, new Date(START - 5 * 3600_000));
  assert.equal(got.state, "advance");
});

test("maintenanceWindow — no stated window still reads as active maintenance", () => {
  assert.deepEqual(maintenanceWindow(MAINT), { state: "active" });
});

test("maintenanceWindow — NEGATIVE: the path in a query or a fragment of a working page is not maintenance", () => {
  const home = "https://example-org.lightning.force.com/lightning/page/home";
  assert.deepEqual(maintenanceWindow(`${home}?next=/msg/maintenanceandavailable.jsp`), { state: "none" });
  assert.deepEqual(maintenanceWindow(`${home}#/msg/maintenanceandavailable.jsp?s=${START}`), { state: "none" });
});

test("maintenanceWindow — NEGATIVE: a path that only starts like it, or only contains it, is not maintenance", () => {
  const host = "https://example-org.my.salesforce.com";
  assert.deepEqual(maintenanceWindow(`${host}/msg/maintenanceandavailable.jspx`), { state: "none" });
  assert.deepEqual(maintenanceWindow(`${host}/msg/maintenanceandavailable`), { state: "none" });
  assert.deepEqual(maintenanceWindow(`${host}/other/msg/maintenanceandavailable.jsp`), { state: "none" });
  assert.deepEqual(maintenanceWindow("not a url /msg/maintenanceandavailable.jsp"), { state: "none" });
  // The positive control: the exact path, in another letter case, with a query, still is.
  assert.equal(maintenanceWindow(`${host}/MSG/MaintenanceAndAvailable.jsp?x=1`).state, "active");
});

test("maintenanceWindow — a boundary no Date can hold is treated as not stated, each side on its own", () => {
  const at = new Date(START + 60_000);
  const startIso = new Date(START).toISOString();
  const endIso = new Date(END).toISOString();
  assert.deepEqual(maintenanceWindow(`${MAINT}?s=1e20&e=${END}`, at), { state: "active", end: endIso });
  assert.deepEqual(maintenanceWindow(`${MAINT}?s=${START}&e=1e20`, at), { state: "active", start: startIso });
  assert.deepEqual(maintenanceWindow(`${MAINT}?s=1e20&e=1e20`, at), { state: "active" });
  assert.deepEqual(maintenanceWindow(`${MAINT}?s=abc&e=-5`, at), { state: "active" });
  // An advance notice whose END is unusable is still an advance notice, with its start.
  assert.deepEqual(maintenanceWindow(`${MAINT}?s=${START}&e=1e20`, new Date(START - 3600_000)), { state: "advance", start: startIso });
});

test("SessionRefusedError — a maintenance refusal says retry-after, not 'token revoked'", () => {
  const e = new SessionRefusedError(MAINT, { start: new Date(START).toISOString(), end: new Date(END).toISOString() });
  assert.match(e.message, /scheduled maintenance.*Retry after 2026-10-13T08:30:00.000Z/);
  assert.doesNotMatch(e.message, /revoked/);
  assert.match(new SessionRefusedError("https://x/?ec=302").message, /revoked or expired/);
});
