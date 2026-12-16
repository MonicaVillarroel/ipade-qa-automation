// measure (2026-12-12, second): a Login As made from the operator's SHARED session answers 401 to the Aura calls of
// the operator's other browsers (seen live: three runs lost their New Customer wizard). Does a switch made from a
// session of its OWN (minted from the token by a POST to frontdoor.jsp, nothing in a URL) leave them alone?
//
//   tsx --tsconfig tsconfig.json --import ./scripts/lib/local-tools.mjs scripts/measure-login-as-aura.ts <org config>
//
// Watchers: three operator browsers on the one cookie, each navigating inside Lightning without a page load every
// 700 ms (Aura calls), every response from /aura counted by status. Changes no record.
import { ConnectionFactory, loadOrgProfile, loginAsPath } from "@rlm/infra";
import { buildStorageState, pageLooksUnauthenticated } from "@rlm/ui-test/session/session";
import { chromium, type BrowserContext, type Page } from "playwright";
import { takeSlot } from "../kit/slots";

const configPath = process.argv[2];
if (!configPath) {
  console.error("usage: measure-login-as-aura.ts <org config>");
  process.exit(2);
}
const now = () => new Date().toISOString().slice(11, 23);
const say = (line: string) => console.log(`${now()}  ${line}`);
const sameId = (a: string | null, b: string) => !!a && a.slice(0, 15) === b.slice(0, 15);
const currentUser = (page: Page): Promise<string | null> =>
  page
    .evaluate(() => {
      try {
        return (globalThis as unknown as { $A: { get(k: string): string } }).$A.get("$SObjectType.CurrentUser.Id") ?? null;
      } catch {
        return null;
      }
    })
    .catch(() => null);
async function whoAfterLoad(page: Page, url: string | null, ms = 60_000): Promise<string> {
  if (url) await page.goto(url, { waitUntil: "domcontentloaded", timeout: ms }).catch(() => {});
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const id = await currentUser(page);
    if (id) return id;
    if (await pageLooksUnauthenticated(page).catch(() => false)) return "login";
    await page.waitForTimeout(400).catch(() => {});
  }
  return "none";
}

async function main() {
  const profile = loadOrgProfile(configPath!);
  const { conn, strategy: auth } = new ConnectionFactory().get(profile);
  const creds = await auth.resolve();
  const origin = new URL(creds.instanceUrl).origin;
  const home = `${origin}/lightning/page/home`;
  const usernames = (profile as unknown as { personaAccess?: { personas?: Record<string, string> } }).personaAccess?.personas ?? {};
  const idOf = async (username: string | undefined) => (await conn.query<{ Id: string }>(`SELECT Id FROM User WHERE Username = '${String(username).replace(/'/g, "\\'")}'`)).records[0]!.Id;
  const orgId = (await conn.query<{ Id: string }>("SELECT Id FROM Organization")).records[0]!.Id;
  const me = await idOf(creds.username);
  const persona = await idOf(usernames["salesRep"]);
  const name = (id: string) => (sameId(id, me) ? "operator" : sameId(id, persona) ? "salesRep" : id);

  const slot = takeSlot(profile.org, { test: "measure-login-as", kind: "run", alone: true });
  const browser = await chromium.launch({ headless: true });
  const contexts: BrowserContext[] = [];
  const aura: { at: number; who: string; status: number }[] = [];
  let active = true;
  try {
    const watchers: { label: string; page: Page }[] = [];
    for (let i = 1; i <= 3; i++) {
      const context = await browser.newContext({ storageState: buildStorageState(creds) });
      contexts.push(context);
      const page = await context.newPage();
      page.on("response", (r) => {
        if (r.url().includes("/aura")) aura.push({ at: Date.now(), who: `watcher ${i}`, status: r.status() });
      });
      say(`watcher ${i} opened as ${name(await whoAfterLoad(page, home))}`);
      watchers.push({ label: `watcher ${i}`, page });
    }
    // Work inside the page, no page load: Lightning's own navigation event, alternating two list views.
    const work = watchers.map(async (w) => {
      let r = 0;
      while (active) {
        await w.page
          .evaluate((url) => {
            const a = (globalThis as unknown as { $A: { get(k: string): { setParams(p: object): { fire(): void } } } }).$A;
            a.get("e.force:navigateToURL").setParams({ url }).fire();
          }, r++ % 2 ? "/lightning/o/Account/list" : "/lightning/o/Contact/list")
          .catch(() => {});
        await w.page.waitForTimeout(700).catch(() => {});
      }
    });
    await new Promise((r) => setTimeout(r, 6_000));

    const report = (from: number, to: number, label: string) => {
      const inside = aura.filter((a) => a.at >= from && a.at <= to);
      for (const w of watchers) {
        const mine = inside.filter((a) => a.who === w.label);
        const by = new Map<number, number>();
        for (const a of mine) by.set(a.status, (by.get(a.status) ?? 0) + 1);
        const bad = mine.filter((a) => a.status !== 200);
        say(`   ${label} · ${w.label}: aura ${[...by].map(([s, n]) => `${s}×${n}`).join(" ") || "no call"}${bad.length ? ` · first not-200 at +${bad[0]!.at - from} ms, last at +${bad[bad.length - 1]!.at - from} ms` : ""}`);
      }
    };
    const usersNow = async (label: string) => {
      for (const w of watchers) say(`   ${label} · ${w.label}: the open page says ${name((await currentUser(w.page)) ?? "none")}${(await pageLooksUnauthenticated(w.page).catch(() => false)) ? " · LOGIN PAGE" : ""}`);
    };
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 5_000));
    report(t0, Date.now(), "baseline 5 s");

    // ── G: a session of its own for the switching browser ──
    say("── G: the switch from a session of its own (frontdoor POST with the token), the watchers at work ──");
    const own = await browser.newContext();
    contexts.push(own);
    const gp = await own.newPage();
    await gp.goto(`${origin}/robots.txt`, { waitUntil: "domcontentloaded" }).catch(() => {});
    const g0 = Date.now();
    await gp.setContent(`<form id="f" method="post" action="${origin}/secur/frontdoor.jsp"><input type="hidden" name="sid" value="${creds.accessToken.replace(/"/g, "&quot;")}"><input type="hidden" name="retURL" value="/lightning/page/home"></form>`);
    await gp.evaluate("document.getElementById('f').submit()").catch(() => {});
    const gWho = await whoAfterLoad(gp, null);
    const host = new URL(origin).host;
    const ownSid = (await own.cookies()).find((c) => c.name === "sid" && c.domain.replace(/^\./, "") === host)?.value;
    say(`   the frontdoor browser is ${name(gWho)}; its session is ${ownSid ? (ownSid === creds.accessToken ? "THE SAME as the token" : "its own (not the token)") : "not found"}`);
    await new Promise((r) => setTimeout(r, 4_000));
    report(g0, Date.now(), "around the frontdoor sign-in");
    await usersNow("after the frontdoor sign-in");
    const g1 = Date.now();
    const gSw = await whoAfterLoad(gp, `${origin}${loginAsPath(orgId, persona)}`, 90_000);
    say(`   G switch: the browser is ${name(gSw)} after ${Date.now() - g1} ms`);
    await new Promise((r) => setTimeout(r, 8_000));
    report(g1, Date.now(), "around G switch");
    await usersNow("after G");

    // ── A: the switch from the shared session, as today ──
    say("── A: the switch from the operator's shared session (today's shape), the watchers at work ──");
    for (const w of watchers) await whoAfterLoad(w.page, home);
    await new Promise((r) => setTimeout(r, 4_000));
    const shared = await browser.newContext({ storageState: buildStorageState(creds) });
    contexts.push(shared);
    const ap = await shared.newPage();
    const a1 = Date.now();
    const aSw = await whoAfterLoad(ap, `${origin}${loginAsPath(orgId, persona)}`, 90_000);
    say(`   A switch: the browser is ${name(aSw)} after ${Date.now() - a1} ms`);
    await new Promise((r) => setTimeout(r, 8_000));
    report(a1, Date.now(), "around A switch");
    await usersNow("after A");
    active = false;
    await Promise.all(work);
  } finally {
    active = false;
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close().catch(() => {});
    slot.release();
  }
}
main().catch((e) => {
  console.error(`✗ ${(e as Error).message.split("\n")[0]}`);
  process.exit(1);
});
