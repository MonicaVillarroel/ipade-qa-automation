// Tests for the driver's own decisions — the parts that hold without a browser.
//
// The browser-driving methods are covered by running a real flow against a real org, which is the only
// thing that can cover them honestly. What IS testable offline is the reasoning around them, and each
// test below stands for a rule that would otherwise be a claim in a comment: the session id must not
// escape in an error, a step's label must not escape the artifacts directory, and the appear-wait must
// answer in both directions.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import {
  clickDispatch,
  clickInOpenModal,
  locateInForm,
  originOf,
  pollUntil,
  refuseUnusableLanding,
  sanitiseScreenshotLabel,
  visibleDialogs,
} from "./lightning";
import { SessionRefusedError } from "../session/session";

// ── The origin is all a step may see, and a refusal stays quiet ──

test("originOf — keeps only the origin, whatever the rest of the URL carried", () => {
  const got = originOf("https://example-org.my.salesforce.com/secur/frontdoor.jsp?sid=SECRET");
  assert.deepEqual(got, { origin: "https://example-org.my.salesforce.com" });
});

test("originOf — a malformed URL is refused WITHOUT echoing it", () => {
  // Defence in depth since the session became a cookie file: the value here is now an instance URL, so
  // this no longer guards a live credential. It stays because a "could not parse X" message is exactly
  // where a value gets helpfully pasted in, and a future shape change could put a secret back on this
  // path.
  const got = originOf("not a url?sid=00Dxx0000000000!SUPERSECRETSESSION");
  assert.ok("refused" in got);
  assert.doesNotMatch(got.refused, /SUPERSECRETSESSION/);
  assert.doesNotMatch(got.refused, /sid=/);
});

// ── A step names its own evidence, and a step name can contain anything ──

test("sanitiseScreenshotLabel — a traversal cannot escape the artifacts directory", () => {
  const got = sanitiseScreenshotLabel("../../etc/passwd");
  assert.doesNotMatch(got, /\.\./);
  assert.doesNotMatch(got, /[/\\]/);
});

test("sanitiseScreenshotLabel — ordinary step labels stay readable", () => {
  assert.equal(sanitiseScreenshotLabel("step-5 priced"), "step-5-priced");
  assert.equal(sanitiseScreenshotLabel("Quote_Document.v2"), "Quote_Document.v2");
});

test("sanitiseScreenshotLabel — a label that sanitises to nothing still gets a name", () => {
  // Otherwise the file is called `.png`: hidden on disk, and colliding with the next such label.
  assert.equal(sanitiseScreenshotLabel("///"), "screenshot");
  assert.equal(sanitiseScreenshotLabel("..."), "screenshot");
});

test("sanitiseScreenshotLabel — a very long label cannot hit the filesystem's own limit", () => {
  assert.ok(sanitiseScreenshotLabel("x".repeat(400)).length <= 60);
});

// ── The appear-wait answers in both directions, and never throws ──

test("pollUntil — reports appeared with the time it took", async () => {
  let calls = 0;
  const got = await pollUntil(
    async () => ++calls >= 3,
    5_000,
    1,
  );
  assert.equal(got.appeared, true);
  assert.equal(calls, 3);
});

test("pollUntil — a spent deadline still PROBES once", async () => {
  // A wait that never looks cannot tell "not ready yet" from "not there at all", and would report the
  // wrong reason for a control that was in fact already present.
  let calls = 0;
  const got = await pollUntil(async () => {
    calls++;
    return true;
  }, 0);
  assert.equal(calls, 1);
  assert.equal(got.appeared, true);
});

test("pollUntil — giving up is a VALUE, not an exception", async () => {
  // This is what lets the caller read the page's own explanation afterwards. A thrown timeout would
  // discard it, and on a real org the explanation is a banner naming the unmet precondition.
  const got = await pollUntil(async () => false, 20, 5);
  assert.equal(got.appeared, false);
  if (!got.appeared) {
    assert.equal(got.timedOutAfterMs, 20);
    assert.ok(got.waitedMs >= 20);
  }
});

test("pollUntil — never sleeps past the deadline", async () => {
  // Interval far larger than the timeout: a naive implementation waits the full interval and overshoots,
  // which is how one step quietly spends a minute of a run's budget.
  const startedAt = Date.now();
  const got = await pollUntil(async () => false, 30, 10_000);
  const elapsed = Date.now() - startedAt;
  assert.equal(got.appeared, false);
  assert.ok(elapsed < 1_000, `overshot the deadline: waited ${elapsed}ms for a 30ms timeout`);
});

test("pollUntil — a probe that throws is not swallowed", async () => {
  // A broken session is not "the control is absent". Conflating them would report a missing button while
  // the browser is gone, and the reader would look at the wrong page.
  await assert.rejects(
    () => pollUntil(async () => {
      throw new Error("browser closed");
    }, 100, 5),
    /browser closed/,
  );
});

// ── After an advance maintenance notice the intended page is asked for once more — as a real navigation ──
//
// The notice is served hours ahead while the org works, so one more request is right. What the tests hold
// is that this second request is not a formality: its failure is reported, the page is given the same wait
// as after the first navigation, and what it lands on is judged again.

const ORG = "https://example-org.lightning.force.com";
const NOTICE_PATH = "https://example-org.my.salesforce.com/msg/maintenanceandavailable.jsp";
const FAR_START = Date.now() + 6 * 3600_000;
const NOTICE = `${NOTICE_PATH}?s=${FAR_START}&e=${FAR_START + 3600_000}`;

/** A page with an address, a login form or none, and a `goto` whose behaviour the test supplies. */
function fakePage(start: string, onGoto: (set: (url: string) => void) => void | Promise<void>, loginForm = false) {
  const state = { url: start, gotos: [] as string[], settled: 0 };
  const page = {
    url: () => state.url,
    goto: async (url: string) => {
      state.gotos.push(url);
      await onGoto((u) => (state.url = u));
      return null;
    },
    locator: () => ({ count: async () => (loginForm ? 1 : 0) }),
  } as unknown as Page;
  const settle = async (): Promise<void> => {
    state.settled++;
  };
  return { page, state, settle };
}

test("refuseUnusableLanding — an advance notice, then the intended page: accepted, after ONE more navigation and a settle", async () => {
  const f = fakePage(NOTICE, (set) => set(`${ORG}/lightning/page/home`));
  await refuseUnusableLanding(f.page, `${ORG}/lightning`, f.settle);
  assert.deepEqual(f.state.gotos, [`${ORG}/lightning`]);
  assert.equal(f.state.settled, 1, "the second navigation gets the same wait as the first");
});

test("refuseUnusableLanding — an ordinary page is accepted with no second navigation (the control)", async () => {
  const f = fakePage(`${ORG}/lightning/page/home`, () => {
    throw new Error("must not navigate");
  });
  await refuseUnusableLanding(f.page, `${ORG}/lightning`, f.settle);
  assert.deepEqual(f.state.gotos, []);
});

test("refuseUnusableLanding — the notice a SECOND time is maintenance, with its window and without its query", async () => {
  const f = fakePage(NOTICE, () => {});
  await assert.rejects(refuseUnusableLanding(f.page, `${ORG}/lightning`, f.settle), (e: unknown) => {
    assert.ok(e instanceof SessionRefusedError);
    assert.match(e.message, /scheduled maintenance/);
    assert.doesNotMatch(e.message, /[?]s=/);
    return true;
  });
});

test("refuseUnusableLanding — the second navigation lands on a login page: a refused session, not maintenance", async () => {
  const f = fakePage(NOTICE, (set) => set("https://example-org.my.salesforce.com/?ec=302&startURL=%2Flightning"), true);
  await assert.rejects(refuseUnusableLanding(f.page, `${ORG}/lightning`, f.settle), (e: unknown) => {
    assert.ok(e instanceof SessionRefusedError);
    assert.doesNotMatch(e.message, /scheduled maintenance/);
    return true;
  });
});

test("refuseUnusableLanding — the second navigation FAILS before the address changes: reported, redacted", async () => {
  const f = fakePage(NOTICE, () => {
    throw new Error("net::ERR_ABORTED at https://x/secur/frontdoor.jsp?sid=00Dxx0000000000!SUPERSECRETSESSION");
  });
  await assert.rejects(refuseUnusableLanding(f.page, `${ORG}/lightning`, f.settle), (e: unknown) => {
    assert.ok(e instanceof Error && !(e instanceof SessionRefusedError));
    assert.match(e.message, /navigation after a maintenance notice: .*ERR_ABORTED/);
    assert.doesNotMatch(e.message, /SUPERSECRETSESSION/);
    return true;
  });
  assert.equal(f.state.settled, 0);
});

test("refuseUnusableLanding — it fails AFTER the address changed: still an error, never a usable page", async () => {
  // The case a swallowed error turned into success: the new address is not maintenance and holds no login
  // form, so every check after the navigation would pass over a page that never loaded.
  const f = fakePage(NOTICE, (set) => {
    set(`${ORG}/lightning/page/home`);
    throw new Error("Timeout 30000ms exceeded");
  });
  await assert.rejects(refuseUnusableLanding(f.page, `${ORG}/lightning`, f.settle), /navigation after a maintenance notice: Timeout/);
});

// ══ While a modal is open: which dialog, which button, and when NOT to click ══
//
// A stand-in page: dialogs in render order, each with its buttons and the labels it holds; and the page
// behind them with buttons of its own. Every click is recorded with where it landed, so a test can assert
// that NOTHING was clicked — in the modal or behind it.

interface FakeButton { name: string; visible?: boolean; disabled?: boolean; throws?: boolean }
interface FakeDialog { id: string; visible?: boolean; buttons?: FakeButton[]; labels?: string[] }
/** A read of the page's state that fails instead of answering. */
type FailingRead = "dialog count" | "dialog visible" | "button count" | "button visible" | "button disabled";

function modalPage(dialogs: FakeDialog[], background: FakeButton[] = [], failing?: FailingRead) {
  const clicks: string[] = [];
  const read = <T>(which: FailingRead, where: string, value: T): T => {
    // Only reads INSIDE a dialog fail — the page behind stays readable, which is what makes it a tempting fallback.
    if (failing === which && where !== "page") throw new Error(`could not read: ${which}`);
    return value;
  };
  const buttonsOf = (where: string, list: FakeButton[], name: string) => {
    const matching = list.filter((b) => b.name === name);
    return {
      count: async () => read("button count", where, matching.length),
      nth: (i: number) => ({
        isVisible: async () => read("button visible", where, matching[i]!.visible !== false),
        isDisabled: async () => read("button disabled", where, matching[i]!.disabled === true),
        click: async () => {
          if (matching[i]!.throws) throw new Error("intercepted");
          clicks.push(`${where}:${name}#${i}`);
        },
      }),
    };
  };
  const dialogLocator = (d: FakeDialog) => ({
    id: d.id,
    isVisible: async () => read("dialog visible", d.id, d.visible !== false),
    getByRole: (_role: string, o: { name: string }) => buttonsOf(d.id, d.buttons ?? [], o.name),
    // `find` in these tests asks a root for a label: how many controls by that label it holds.
    labelled: (label: string) => ({ where: d.id, count: async () => (d.labels ?? []).filter((l) => l === label).length }),
  });
  const page = {
    getByRole: (role: string, o?: { name: string }) =>
      role === "dialog"
        ? { count: async () => read("dialog count", "dialogs", dialogs.length), nth: (i: number) => dialogLocator(dialogs[i]!) }
        : buttonsOf("page", background, o!.name),
    labelled: (label: string) => ({ where: "page", count: async () => 1 }),
  };
  /** The page-wide rule a real driver would run next: it clicks the first button by that name behind the modal. */
  const pageWide = (name: string) => async (): Promise<boolean> => {
    const b = page.getByRole("button", { name }) as ReturnType<typeof buttonsOf>;
    if ((await b.count()) === 0) return false;
    await b.nth(0).click();
    return true;
  };
  return { page: page as unknown as Page, clicks, pageWide };
}

test("visibleDialogs — the top (last-rendered) dialog comes first, and a hidden one is not a dialog a person faces", async () => {
  const f = modalPage([{ id: "outer" }, { id: "hidden", visible: false }, { id: "inner" }]);
  const got = await visibleDialogs(f.page);
  assert.deepEqual(got.map((d) => (d as unknown as { id: string }).id), ["inner", "outer"]);
  assert.deepEqual(await visibleDialogs(modalPage([]).page), []);
});

test("clickInOpenModal — the button inside the modal is clicked, not the one of the same name behind it", async () => {
  const f = modalPage([{ id: "modal", buttons: [{ name: "Close" }] }], [{ name: "Close" }]);
  assert.equal(await clickInOpenModal(f.page, "Close", 0), "clicked");
  assert.deepEqual(f.clicks, ["modal:Close#0"]);
});

test("clickInOpenModal — an OUTER dialog holds the controls and the inner one only a title: the outer one answers", async () => {
  const f = modalPage([{ id: "outer", buttons: [{ name: "Close" }] }, { id: "inner-title-only" }]);
  assert.equal(await clickInOpenModal(f.page, "Close", 0), "clicked");
  assert.deepEqual(f.clicks, ["outer:Close#0"]);
});

test("clickInOpenModal — no dialog, or a dialog without that button, is ABSENT: only then may the page be searched", async () => {
  assert.equal(await clickInOpenModal(modalPage([], [{ name: "Close" }]).page, "Close", 0), "absent");
  const f = modalPage([{ id: "modal", buttons: [{ name: "Save" }, { name: "Close", visible: false }] }]);
  assert.equal(await clickInOpenModal(f.page, "Close", 0), "absent", "a button that is not visible is not there");
  assert.deepEqual(f.clicks, []);
});

for (const [why, buttons] of [
  ["two buttons answer to the name", [{ name: "Close" }, { name: "Close" }]],
  ["the one button is disabled", [{ name: "Close", disabled: true }]],
  ["the click itself fails", [{ name: "Close", throws: true }]],
] as const) {
  test(`click dispatch — ${why} inside the modal: REFUSED — nothing is clicked, not even the same name behind the modal`, async () => {
    const f = modalPage([{ id: "modal", buttons: [...buttons] }], [{ name: "Close" }]);
    assert.equal(await clickInOpenModal(f.page, "Close", 0), "refused");
    const clicked = await clickDispatch(() => clickInOpenModal(f.page, "Close", 0), [f.pageWide("Close")]);
    assert.equal(clicked, false);
    assert.deepEqual(f.clicks, [], "no click anywhere");
  });
}

test("click dispatch — the modal holds no such button: the page-wide rules run, in order, and stop at the first that clicks", async () => {
  const f = modalPage([{ id: "modal", buttons: [{ name: "Save" }] }], [{ name: "Details" }]);
  const order: string[] = [];
  const clicked = await clickDispatch(() => clickInOpenModal(f.page, "Details", 0), [
    async () => (order.push("tab"), false),
    async () => (order.push("walker"), f.pageWide("Details")()),
    async () => (order.push("role"), true),
  ]);
  assert.equal(clicked, true);
  assert.deepEqual(order, ["tab", "walker"]);
  assert.deepEqual(f.clicks, ["page:Details#0"]);
});

test("click dispatch — a modal that clicks ends the search: no page-wide rule runs", async () => {
  const f = modalPage([{ id: "modal", buttons: [{ name: "Close" }] }], [{ name: "Close" }]);
  let ran = 0;
  assert.equal(await clickDispatch(() => clickInOpenModal(f.page, "Close", 0), [async () => (ran++, true)]), true);
  assert.equal(ran, 0);
  assert.deepEqual(f.clicks, ["modal:Close#0"]);
});

test("locateInForm — a control is found in the first dialog that holds it, top one first; the page only when none does", async () => {
  type Root = { labelled(label: string): { where: string; count(): Promise<number> } };
  const find = (label: string) => (root: unknown) => (root as Root).labelled(label) as never;
  const where = async (page: Page, label: string) => ((await locateInForm(page, find(label))) as unknown as { where: string }).where;
  const f = modalPage([{ id: "outer", labels: ["Catalog"] }, { id: "inner-title-only" }]);
  assert.equal(await where(f.page, "Catalog"), "outer", "the inner dialog holds only a title — the outer one is searched too");
  assert.equal(await where(f.page, "Opportunity Name"), "page", "no dialog holds it");
  const both = modalPage([{ id: "outer", labels: ["Name"] }, { id: "top", labels: ["Name"] }]);
  assert.equal(await where(both.page, "Name"), "top", "the top dialog wins");
  assert.equal(await where(modalPage([]).page, "Name"), "page");
});

// ══ A read that FAILS is not an answer — it must not open the way to the page behind the modal ══

for (const failing of ["dialog count", "dialog visible", "button count", "button visible", "button disabled"] as const) {
  test(`click dispatch — the modal's "${failing}" cannot be read: REFUSED — the same-named button behind it is not clicked`, async () => {
    const f = modalPage([{ id: "modal", buttons: [{ name: "Close" }] }], [{ name: "Close" }], failing);
    assert.equal(await clickInOpenModal(f.page, "Close", 0), "refused");
    assert.equal(await clickDispatch(() => clickInOpenModal(f.page, "Close", 0), [f.pageWide("Close")]), false);
    assert.deepEqual(f.clicks, [], "no click anywhere");
  });
}

test("visibleDialogs / locateInForm — a dialog that cannot be read is an error, never 'no dialog, search the page'", async () => {
  const f = modalPage([{ id: "modal", labels: ["Name"] }], [], "dialog visible");
  await assert.rejects(visibleDialogs(f.page), /could not read: dialog visible/);
  const find = (root: unknown) => (root as { labelled(l: string): unknown }).labelled("Name") as never;
  await assert.rejects(locateInForm(f.page, find), /could not read: dialog visible/);
});
