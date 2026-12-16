// ══════════════════════════════════════════════════════════════════════
// ── measure: does a Login As disturb other sessions, and can a persona's session be shared ──
// ══════════════════════════════════════════════════════════════════════
//
//   tsx --tsconfig tsconfig.json --import ./scripts/lib/local-tools.mjs scripts/measure-login-as-parallel.ts <org config> [--persona salesRep] [--second dealDesk]
//
// Why (2026-12-12): a run that signs in as a QA user starts only on an empty org, because on 2026-12-03 every
// failure of the parallel rounds sat on a Login As in the audit trail. That keeps five free sessions idle behind
// one seller run. This script measures, on an org it holds alone, what a switch really does to sessions that
// are open beside it, and whether one switch can serve several browsers:
//
//   A  a switch made from the operator's shared session (the CLI token as cookie: today's shape) while three
//      operator browsers and an API poller are at work: who is thrown out, and for how long;
//   B  the switched browser's whole state (every cookie, not the one `sid`) opened in two more browsers: are
//      they the persona, and does the first one stay the persona;
//   C  a switch into a second persona beside all of that: who survives;
//   D  the same as A, with every browser signed in again after A (fresh watchers), to see A twice.
//
// READ THIS FIRST (the same day): this script's neighbours only LOAD pages, and a page load signs itself in again,
// so it saw no disturbance, wrongly. The 401 falls on the Aura calls of a page already open:
// scripts/measure-login-as-aura.ts measures that, and is the one behind the kit's change. What stays true and
// useful from here is part B: the switched browser's whole state opens as the same QA user in more browsers.
//
// It changes no record. It makes Login As sign-ins (rows in LoginHistory and the Setup Audit Trail), as any run
// as a QA user does. Prints facts; SPEC.md gets them by hand, with the date.

import { ConnectionFactory, loadOrgProfile, loginAsPath } from "@rlm/infra";
import { buildStorageState, pageLooksUnauthenticated } from "@rlm/ui-test/session/session";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { takeSlot } from "../kit/slots";

const configPath = process.argv[2];
if (!configPath || configPath.startsWith("--")) {
  console.error("usage: measure-login-as-parallel.ts <org config> [--persona salesRep] [--second dealDesk]");
  process.exit(2);
}
const flag = (name: string, dflt: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};

const sameId = (a: string | null, b: string) => !!a && a.slice(0, 15) === b.slice(0, 15);
const now = () => new Date().toISOString().slice(11, 23);
const say = (line: string) => console.log(`${now()}  ${line}`);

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

/** Who the page is after a fresh load: a user id, "login" for a login page, or "none" when Lightning never named one. */
async function whoAfterLoad(page: Page, url: string, ms = 60_000): Promise<string> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: ms }).catch(() => {});
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const id = await currentUser(page);
    if (id) return id;
    if (await pageLooksUnauthenticated(page).catch(() => false)) return "login";
    await page.waitForTimeout(500).catch(() => {});
  }
  return "none";
}

interface Poll {
  at: number;
  who: string;
  status: number | string;
}

async function main() {
  const profile = loadOrgProfile(configPath!);
  const { conn, strategy: auth } = new ConnectionFactory().get(profile);
  const creds = await auth.resolve();
  const origin = new URL(creds.instanceUrl).origin;
  const home = `${origin}/lightning/page/home`;
  const personaName = flag("persona", "salesRep");
  const secondName = flag("second", "dealDesk");
  const usernames = (profile as unknown as { personaAccess?: { personas?: Record<string, string> } }).personaAccess?.personas ?? {};
  const idOf = async (username: string | undefined): Promise<string> => {
    if (!username) throw new Error("the org config names no such persona");
    const r = await conn.query<{ Id: string }>(`SELECT Id FROM User WHERE Username = '${username.replace(/'/g, "\\'")}' AND IsActive = true`);
    if (!r.records[0]) throw new Error(`no active user ${username}`);
    return r.records[0].Id;
  };
  const orgId = (await conn.query<{ Id: string }>("SELECT Id FROM Organization")).records[0]!.Id;
  const me = await idOf(creds.username);
  const persona = await idOf(usernames[personaName]);
  const second = await idOf(usernames[secondName]);
  const api = await conn.apiVersion();
  const name = (id: string) => (sameId(id, me) ? "operator" : sameId(id, persona) ? personaName : sameId(id, second) ? secondName : id);

  const slot = takeSlot(profile.org, { test: "measure-login-as", kind: "run", alone: true });
  const browser: Browser = await chromium.launch({ headless: true });
  const polls: Poll[] = [];
  let polling = true;
  const contexts: BrowserContext[] = [];
  try {
    say(`org ${profile.org} · operator ${creds.username} · persona ${personaName} · second ${secondName} · api v${api}`);

    const operatorContext = async () => {
      const c = await browser.newContext({ storageState: buildStorageState(creds) });
      contexts.push(c);
      return c;
    };

    // ── the neighbours: three operator browsers on Lightning, and API calls with the same token ──
    const watchers: { label: string; context: BrowserContext; page: Page }[] = [];
    for (let i = 1; i <= 3; i++) {
      const context = await operatorContext();
      const page = await context.newPage();
      const who = await whoAfterLoad(page, home);
      say(`watcher ${i} opened as ${name(who)}`);
      watchers.push({ label: `watcher ${i}`, context, page });
    }
    // Each poller asks the org every 400 ms: the API with the token (what a run's queries do), and each watcher's
    // own browser session (its cookies) for the same REST address.
    const poller = (async () => {
      while (polling) {
        const at = Date.now();
        await Promise.all([
          conn
            .query("SELECT Id FROM Organization")
            .then(() => polls.push({ at, who: "api (token)", status: 200 }))
            .catch((e) => polls.push({ at, who: "api (token)", status: String((e as Error).message).slice(0, 40) })),
          ...watchers.map((w) =>
            w.context.request
              .get(`${origin}/services/data/v${api}/limits`, { maxRedirects: 0, timeout: 15_000 })
              .then((r) => polls.push({ at, who: w.label, status: r.status() }))
              .catch((e) => polls.push({ at, who: w.label, status: String((e as Error).message).split("\n")[0]!.slice(0, 40) })),
          ),
        ]);
        await new Promise((r) => setTimeout(r, 400));
      }
    })();
    await new Promise((r) => setTimeout(r, 4_000));

    const window = (from: number, to: number, label: string) => {
      const inside = polls.filter((p) => p.at >= from && p.at <= to);
      const by = new Map<string, Map<string, number>>();
      for (const p of inside) {
        const m = by.get(p.who) ?? new Map<string, number>();
        m.set(String(p.status), (m.get(String(p.status)) ?? 0) + 1);
        by.set(p.who, m);
      }
      say(`   polls ${label}:`);
      for (const [who, m] of by) say(`     ${who.padEnd(12)} ${[...m].map(([s, n]) => `${s}×${n}`).join("  ")}`);
      const bad = inside.filter((p) => p.status !== 200);
      if (bad.length) say(`     first not-200 at +${bad[0]!.at - from} ms, last at +${bad[bad.length - 1]!.at - from} ms after the switch began`);
    };

    const watchersAfter = async (label: string) => {
      for (const w of watchers) {
        const live = await currentUser(w.page);
        const reloaded = await whoAfterLoad(w.page, home);
        say(`   ${w.label} ${label}: on the open page ${live ? name(live) : "no user"}; after a reload ${name(reloaded)}`);
      }
    };

    const switchIn = async (target: string, label: string): Promise<{ context: BrowserContext; page: Page; who: string; ms: number }> => {
      const context = await operatorContext();
      const page = await context.newPage();
      const t0 = Date.now();
      const who = await whoAfterLoad(page, `${origin}${loginAsPath(orgId, target)}`, 90_000);
      const ms = Date.now() - t0;
      say(`${label}: the browser is ${name(who)} after ${ms} ms`);
      await new Promise((r) => setTimeout(r, 6_000));
      window(t0 - 2_000, Date.now(), `around ${label}`);
      return { context, page, who, ms };
    };

    // ── A ──
    say("── A: Login As from the operator's shared session, three operator browsers and the API at work ──");
    const a = await switchIn(persona, "A switch");
    await watchersAfter("after A");
    const apiAfterA = await conn.query("SELECT Id FROM Organization").then(() => "answers", (e) => `refused: ${String((e as Error).message).slice(0, 60)}`);
    say(`   the operator's token after A: ${apiAfterA}`);

    // ── B ──
    say("── B: the switched browser's whole state in two more browsers ──");
    const state = await a.context.storageState();
    say(`   state holds ${state.cookies.length} cookie(s): ${[...new Set(state.cookies.map((c) => c.name))].join(", ")}`);
    const clones: { page: Page; label: string }[] = [];
    for (let i = 1; i <= 2; i++) {
      const context = await browser.newContext({ storageState: state });
      contexts.push(context);
      const page = await context.newPage();
      const who = await whoAfterLoad(page, home);
      say(`   copy ${i} is ${name(who)}`);
      clones.push({ page, label: `copy ${i}` });
    }
    say(`   the first switched browser after the copies opened: ${name(await whoAfterLoad(a.page, home))}`);
    // The copies and the original at work at once: four loads each, side by side.
    const rounds = await Promise.all(
      [{ page: a.page, label: "original" }, ...clones].map(async (c) => {
        const seen: string[] = [];
        for (let r = 0; r < 4; r++) seen.push(name(await whoAfterLoad(c.page, r % 2 ? `${origin}/lightning/o/Account/list` : home)));
        return `${c.label}: ${seen.join(", ")}`;
      }),
    );
    for (const r of rounds) say(`   side by side, four loads · ${r}`);

    // ── C ──
    say(`── C: a second Login As (${secondName}) beside the ${personaName} browsers ──`);
    const c = await switchIn(second, "C switch");
    say(`   ${personaName} original after C: ${name(await whoAfterLoad(a.page, home))}`);
    for (const k of clones) say(`   ${personaName} ${k.label} after C: ${name(await whoAfterLoad(k.page, home))}`);
    await watchersAfter("after C");
    say(`   the ${secondName} browser still: ${name(await whoAfterLoad(c.page, home))}`);

    // ── D ──
    say("── D: once more as A, the watchers loaded anew first ──");
    for (const w of watchers) await whoAfterLoad(w.page, home);
    const d = await switchIn(persona, "D switch");
    await watchersAfter("after D");
    say(`   ${personaName} original after D: ${name(await whoAfterLoad(a.page, home))}; the D browser: ${name(await whoAfterLoad(d.page, home))}`);

    // ── E: the neighbours AT WORK during a switch: every browser loads pages without a pause, a switch in the middle ──
    say("── E: three operator browsers and two persona copies loading pages without a pause; a switch 4 s in ──");
    let loading = true;
    const loads: { who: string; at: number; saw: string; ms: number }[] = [];
    const busy = [...watchers.map((w) => ({ label: w.label, page: w.page, want: "operator" })), ...clones.map((k) => ({ label: `${personaName} ${k.label}`, page: k.page, want: personaName }))].map(async (b) => {
      let r = 0;
      while (loading) {
        const t = Date.now();
        const saw = name(await whoAfterLoad(b.page, r++ % 2 ? `${origin}/lightning/o/Account/list` : home, 45_000));
        loads.push({ who: `${b.label} (${b.want})`, at: t, saw, ms: Date.now() - t });
      }
    });
    await new Promise((r) => setTimeout(r, 4_000));
    const eStart = Date.now();
    const e = await switchIn(persona, "E switch");
    await new Promise((r) => setTimeout(r, 6_000));
    loading = false;
    await Promise.all(busy);
    const byWho = new Map<string, typeof loads>();
    for (const l of loads) byWho.set(l.who, [...(byWho.get(l.who) ?? []), l]);
    for (const [who, ls] of byWho) {
      const wrong = ls.filter((l) => !who.endsWith(`(${l.saw})`));
      say(`   ${who.padEnd(24)} ${ls.length} loads, ${wrong.length} not as expected${wrong.length ? `: ${wrong.map((l) => `${l.saw} at ${l.at - eStart >= 0 ? "+" : ""}${l.at - eStart} ms`).join(", ")}` : ""}; slowest ${Math.max(...ls.map((l) => l.ms))} ms`);
    }
    say(`   the E browser: ${name(await whoAfterLoad(e.page, home))}`);

    // ── F: the copies after the browser that made the switch is closed ──
    say("── F: the first switched browser closed; its copies go on ──");
    await a.context.close();
    for (const k of clones) say(`   ${personaName} ${k.label} after the original closed: ${name(await whoAfterLoad(k.page, home))}`);

    polling = false;
    await poller;
    const all = polls.filter((p) => p.status !== 200);
    say(`── in all: ${polls.length} polls, ${all.length} not 200 ──`);
  } finally {
    polling = false;
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close().catch(() => {});
    slot.release();
  }
}

main().catch((e) => {
  console.error(`✗ ${(e as Error).message.split("\n")[0]}`);
  process.exit(1);
});
