// ══════════════════════════════════════════════════════════
// ── measure-ui-sessions — N browser contexts on ONE session: does the org evict? ──
// ══════════════════════════════════════════════════════════
//
//   npm run ui:sessions -- custom/<client>/org/<org>.json [--contexts 5] [--rounds 10] [--expire]
//
// Three measurements, in order:
//   1. COLD OPEN  a fresh context's FIRST navigation goes straight to a record page — no landing on
//                 /lightning first — from each of the org's two hosts. Does it render as the right user?
//   2. PARALLEL   N contexts on the one session, M navigations each (below).
//   3. EXPIRY     only with --expire: the token is REVOKED while pages are open (the org's own
//                 /services/oauth2/revoke — the same end state as a token that aged out), and the script
//                 reports what an open page shows, where a navigation lands, whether the CLI hands out a
//                 new token, and whether that one works. This ends the CLI's current access token; the
//                 CLI's refresh token is untouched, so the next `sf` call gets a new one.
//
// Read-only. Opens one browser, builds ONE session from the CLI token (the same cookie every UI run
// uses), starts N contexts on it and has each navigate Lightning M times concurrently, checking after
// every landing whether the org sent it to a login page. Then it reads the running user's LoginHistory
// for the window and reports how many rows the whole exercise added — which must be zero, because
// nothing here logs in.
//
// ── Why this measurement exists ──
//
// Prior art measured ~12.5 % session eviction at two or more UI workers and recorded the cause as two
// OPPOSITES: that every worker shared one session, and that every worker minted its own login. The code
// follows the second reading and caps the UI plane at one driver per org until the question is settled
// (ARCHITECTURE — Reliability). This settles the half that matters: if N contexts on one session are
// clean here, parallel UI work needs no login at all on this org.
//
// The other shape — N separate logins — is deliberately NOT measured. Every login is a LoginHistory row
// on a client org, and the engagement rule is as few of those as possible; a clean result here makes
// that shape unnecessary, and an unclean one would not make it acceptable.
//
// ── PROVEN or INERT ──
//
// Concurrency is the thing under test, so fewer than two contexts cannot prove anything and the report
// says INERT rather than printing a clean tick over nothing. A verdict here is a measurement on ONE org
// (PORTABILITY: an org-shape assumption counts as verified after two).

import { ConnectionFactory, loadEnvFile, loadOrgProfile, type OrgConnection } from "@rlm/infra";
import { buildStorageState, pageLooksUnauthenticated } from "@rlm/ui-test/session/session";
import { chromium } from "playwright";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

loadEnvFile();
startLogging("ui-sessions");

// The local `intArg` written here was one of the two argument readers in the tree that got it right.
// It is gone in favour of the shared one for the reason hard rule #3 gives: two variants of one
// pattern is a defect even when both are correct, because only one of them gets the next fix.
const SPEC = {
  usage: "npm run ui:sessions -- custom/<client>/org/<org>.json [--contexts 5] [--rounds 10] [--expire]",
  value: ["contexts", "rounds"],
  boolean: ["expire"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);
const contexts = args.num("contexts", { int: true, min: 1 }) ?? 5;
const rounds = args.num("rounds", { int: true, min: 1 }) ?? 10;
const expire = args.has("expire");

/** Where a page is, safe to print: the host and the first path segment only — a redirect path can carry a session. */
const whereIs = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.hostname}/${u.pathname.split("/").filter(Boolean)[0] ?? ""}`;
  } catch {
    return "(not a url)";
  }
};

/** The user Lightning itself believes it is running as, or null while the app has not booted. */
const currentUserId = (page: import("playwright").Page): Promise<string | null> =>
  page
    .evaluate(() => {
      try {
        return (globalThis as unknown as { $A: { get(k: string): string } }).$A.get("$SObjectType.CurrentUser.Id") ?? null;
      } catch {
        return null;
      }
    })
    .catch(() => null);

/** Wait for Lightning to name its user; null when it never does (a login page, a dead session). */
async function waitForUser(page: import("playwright").Page, ms: number): Promise<string | null> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const id = await currentUserId(page);
    if (id) return id;
    if (await pageLooksUnauthenticated(page)) return null;
    await page.waitForTimeout(500);
  }
  return null;
}

/** Two generic Lightning landings, alternated so the navigations are not one cached page reloaded. */
const TARGETS = ["/lightning", "/lightning/page/home"] as string[];
/** Long enough for Lightning to paint and for a login redirect to complete; not a readiness claim. */
const SETTLE_MS = 1_500;
const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 800)));

/** SOQL datetime literal — no milliseconds, which SOQL rejects. */
const soqlDate = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** LoginHistory rows for `username` since `since`, or null when the user is not known. */
async function loginRows(conn: OrgConnection, username: string | undefined, since: Date): Promise<number | null> {
  if (!username) return null;
  const safe = username.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const r = await conn.query<{ Id: string }>(
    `SELECT Id FROM LoginHistory WHERE UserId IN (SELECT Id FROM User WHERE Username = '${safe}') ` +
      `AND LoginTime >= ${soqlDate(since)}`,
  );
  return r.totalSize;
}

interface ContextOutcome {
  index: number;
  navigations: number;
  evictedAtRound: number | null;
  error?: string;
}

async function main() {
  const profile = loadOrgProfile(configPath!);
  const { conn, strategy: auth } = new ConnectionFactory().get(profile);
  const creds = await auth.resolve();
  const origin = new URL(creds.instanceUrl).origin;
  const startedAt = new Date(Date.now() - 5_000);

  console.log(`── ui sessions · org "${profile.org}" · api v${await conn.apiVersion()} · user ${creds.username ?? profile.alias} ──`);
  console.log(`   shape      ONE session (CLI token as cookie) · ${contexts} contexts · ${rounds} rounds each · ${contexts * rounds} navigations`);
  console.log(`   logins     none performed by this script — LoginHistory is read before and after\n`);

  const rowsBefore = await loginRows(conn, creds.username, startedAt);

  // The record every phase opens, and the user every page must be — both read from the org, never typed.
  const me = creds.username
    ? (await conn.query<{ Id: string }>(`SELECT Id FROM User WHERE Username = '${creds.username.replace(/'/g, "\\'")}'`)).records[0]?.Id
    : undefined;
  const record = (await conn.query<{ Id: string }>("SELECT Id FROM Account ORDER BY LastModifiedDate DESC LIMIT 1")).records[0]?.Id;
  const recordPath = record ? `/lightning/r/Account/${record}/view` : "/lightning/page/home";
  const sameUser = (id: string | null) => !!id && !!me && id.slice(0, 15) === me.slice(0, 15);

  const browser = await chromium.launch({ headless: true });
  const outcomes: ContextOutcome[] = [];
  let coldFailures = 0;
  let expiry: string[] | null = null;
  let rowsBeforeExpiry: number | null = null;
  try {
    const storageState = buildStorageState(creds);

    // ── 1. COLD OPEN — the first navigation of a fresh context is the record page itself ──
    console.log(`   cold open  first navigation of a fresh context → ${record ? "an Account record page" : "home (no Account readable)"}`);
    const hosts = [origin, origin.replace(/\.my\.salesforce\.com$/i, ".lightning.force.com")];
    for (const host of [...new Set(hosts)]) {
      const context = await browser.newContext({ storageState });
      const page = await context.newPage();
      const t0 = Date.now();
      try {
        await page.goto(`${host}${recordPath}`, { waitUntil: "domcontentloaded" });
        const who = await waitForUser(page, 60_000);
        const onRecord = !record || page.url().includes(record.slice(0, 15));
        const ok = sameUser(who) && onRecord && !(await pageLooksUnauthenticated(page));
        if (!ok) coldFailures++;
        console.log(
          `   ${ok ? "✓" : "✗"} from ${new URL(host).hostname.split(".").slice(-3).join(".")}  landed ${whereIs(page.url())} · ` +
            `${onRecord ? "on the record" : "NOT on the record"} · user ${who ? (sameUser(who) ? "is the CLI user" : "is ANOTHER user") : "never named"} · ${Date.now() - t0} ms`,
        );
      } catch (e) {
        coldFailures++;
        console.log(`   ✗ from ${new URL(host).hostname}  ${(e as Error).message.split("\n")[0]!.slice(0, 140)}`);
      } finally {
        await context.close();
      }
    }
    console.log("");
    const runContext = async (index: number): Promise<ContextOutcome> => {
      const out: ContextOutcome = { index, navigations: 0, evictedAtRound: null };
      const context = await browser.newContext({ storageState });
      const page = await context.newPage();
      try {
        for (let round = 1; round <= rounds; round++) {
          await jitter();
          const targets = [...TARGETS, recordPath];
          await page.goto(`${origin}${targets[(index + round) % targets.length]}`, { waitUntil: "domcontentloaded" });
          await page.waitForTimeout(SETTLE_MS);
          out.navigations++;
          if (await pageLooksUnauthenticated(page)) {
            out.evictedAtRound = round;
            break;
          }
        }
      } catch (e) {
        // A navigation error is reported, not hidden — but it is not an eviction, and it is not counted as one.
        out.error = (e as Error).message.split("\n")[0]!.slice(0, 160);
      } finally {
        await context.close();
      }
      return out;
    };
    outcomes.push(...(await Promise.all(Array.from({ length: contexts }, (_, i) => runContext(i + 1)))));

    // ── 3. EXPIRY — the token dies while a page is open ──
    if (expire) {
      rowsBeforeExpiry = await loginRows(conn, creds.username, startedAt);
      expiry = [];
      const context = await browser.newContext({ storageState });
      const page = await context.newPage();
      await page.goto(`${origin}${recordPath}`, { waitUntil: "domcontentloaded" });
      const before = await waitForUser(page, 60_000);
      expiry.push(`before: page on ${whereIs(page.url())}, user ${sameUser(before) ? "is the CLI user" : "NOT confirmed"}`);

      const revoke = await fetch(`${origin}/services/oauth2/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `token=${encodeURIComponent(creds.accessToken)}`,
      });
      expiry.push(`revoke: the org answered ${revoke.status}`);

      // (a) The page that was already open, left alone.
      await page.waitForTimeout(15_000);
      expiry.push(
        `open page, untouched for 15 s: on ${whereIs(page.url())} · login form ${(await pageLooksUnauthenticated(page)) ? "SHOWN" : "not shown"} · ` +
          `Lightning still names a user: ${(await currentUserId(page)) ? "yes" : "no"}`,
      );
      // (a2) The same page, ACTED on without leaving it: a tab click makes Lightning call the server.
      const tab = page.getByRole("tab", { name: /^(Related|Details)$/ }).last();
      if ((await tab.count().catch(() => 0)) > 0) {
        await tab.click({ timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(10_000);
        const dialog = (await page.locator('[role="dialog"], [role="alertdialog"]').allTextContents().catch(() => []))
          .map((t) => t.trim().replace(/\s+/g, " ").slice(0, 90))
          .filter(Boolean)[0];
        expiry.push(
          `open page after a tab click, 10 s: on ${whereIs(page.url())} · recognised as refused: ${(await pageLooksUnauthenticated(page)) ? "yes" : "NO"}` +
            ` · dialog: ${dialog ? JSON.stringify(dialog) : "none"}`,
        );
      } else {
        expiry.push("open page: no Related/Details tab to click — in-page action not measured");
      }
      // (b) The same page, navigated.
      await page.goto(`${origin}/lightning/page/home`, { waitUntil: "domcontentloaded" }).catch(() => {});
      await page.waitForTimeout(6_000);
      expiry.push(`same page after a navigation: landed ${whereIs(page.url())} · recognised as refused: ${(await pageLooksUnauthenticated(page)) ? "yes" : "NO"}`);
      await context.close();

      // (c) A fresh context with the dead token.
      const dead = await browser.newContext({ storageState });
      const deadPage = await dead.newPage();
      await deadPage.goto(`${origin}${recordPath}`, { waitUntil: "domcontentloaded" }).catch(() => {});
      await deadPage.waitForTimeout(6_000);
      expiry.push(`fresh context, dead token: landed ${whereIs(deadPage.url())} · recognised as refused: ${(await pageLooksUnauthenticated(deadPage)) ? "yes" : "NO"}`);
      await dead.close();

      // (d) What the tool does about it: ask the CLI again, once.
      auth.invalidate();
      const t0 = Date.now();
      const again = await auth.resolve();
      expiry.push(`re-issue through the CLI: ${again.accessToken !== creds.accessToken ? "a NEW token" : "the SAME token"} · ${Date.now() - t0} ms`);
      const fresh = await browser.newContext({ storageState: buildStorageState(again) });
      const freshPage = await fresh.newPage();
      await freshPage.goto(`${origin}${recordPath}`, { waitUntil: "domcontentloaded" });
      const after = await waitForUser(freshPage, 60_000);
      expiry.push(`fresh context, re-issued token: landed ${whereIs(freshPage.url())} · user ${sameUser(after) ? "is the CLI user" : "NOT confirmed"}`);
      await fresh.close();
    }
  } finally {
    await browser.close();
  }

  const rowsAfter = await loginRows(conn, creds.username, startedAt);
  if (expiry) {
    console.log("   expiry     the token was revoked while a page was open");
    for (const line of expiry) console.log(`     · ${line}`);
    const during = rowsBeforeExpiry === null || rowsAfter === null ? null : rowsAfter - rowsBeforeExpiry;
    console.log(`     · LoginHistory rows added by the expiry phase: ${during ?? "n/a"}`);
    if (creds.username && during) {
      const rows = await conn.query<{ LoginType: string; Application: string; Status: string }>(
        `SELECT LoginType, Application, Status FROM LoginHistory WHERE UserId = '${me}' AND LoginTime >= ${soqlDate(startedAt)} ORDER BY LoginTime`,
      );
      for (const r of rows.records) console.log(`         ${r.LoginType} · ${r.Application} · ${r.Status}`);
    }
    console.log("");
  }

  for (const o of outcomes) {
    const mark = o.evictedAtRound ? "✗" : o.error ? "!" : "✓";
    const detail = o.evictedAtRound
      ? `EVICTED at round ${o.evictedAtRound} (landed on a login page)`
      : o.error
        ? `navigation error after ${o.navigations}: ${o.error}`
        : `${o.navigations}/${rounds}`;
    console.log(`   ${mark} context ${String(o.index).padStart(2)}  ${detail}`);
  }

  const navigations = outcomes.reduce((n, o) => n + o.navigations, 0);
  const evictions = outcomes.filter((o) => o.evictedAtRound !== null).length;
  const errors = outcomes.filter((o) => o.error).length;
  const rowsParallel = rowsBeforeExpiry ?? rowsAfter;
  const added = rowsBefore === null || rowsParallel === null ? null : rowsParallel - rowsBefore;

  console.log(`\n   evictions   ${evictions} context(s) of ${contexts} · ${navigations} navigations completed${errors ? ` · ${errors} navigation error(s)` : ""}`);
  console.log(
    `   LoginHistory rows added during the run: ${added === null ? "n/a — the running user's name was not resolved, so the count could not be read" : added}`,
  );

  if (contexts < 2) {
    console.log("\n   INERT — fewer than two contexts, so concurrency was not exercised and nothing above is a verdict.\n");
    return;
  }

  // ── The verdict asserts every claim it makes, and each failure is its own exit ──
  //
  // This printed CLEAN … PROVEN on `evictions === 0 && errors === 0` alone, while the header promised
  // the login count "must be zero, because nothing here logs in" — so a run that added five rows to a
  // client org would have been reported as proof that it added none. It also fell off the end of the
  // NOT CLEAN branch, exiting 0: every other org-connected gate exits 1 on failure, and one that cannot
  // be gated on is a gate nobody can put in front of anything.
  //
  // `added === null` is the third state and it is INERT, never PROVEN: the username did not resolve, so
  // half the measurement never happened. Reporting that as proof is the thing CLAUDE.md forbids by name.
  const clean = evictions === 0 && errors === 0 && coldFailures === 0;
  if (!clean) {
    console.error(
      `\n   NOT CLEAN at N=${contexts} — ${evictions} eviction(s)${errors ? `, ${errors} error(s)` : ""}${coldFailures ? `, ${coldFailures} cold open(s) failed` : ""}. ` +
        `The UI plane cap stays at 1 on this org; do NOT answer this with a login per worker.\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (added === null) {
    console.log(
      `\n   INERT at N=${contexts} — ${contexts} contexts on one session and no eviction, but the running ` +
        "user could not be named, so the LoginHistory half was never read. Half a measurement is not a " +
        "verdict: re-run once the CLI reports a username for this org.\n",
    );
    return;
  }
  if (added !== 0) {
    console.error(
      `\n   NOT CLEAN at N=${contexts} — no eviction, but ${added} LoginHistory row(s) appeared during the ` +
        "run. Nothing here logs in, so something DID: a token refresh, another tool on the same user, or a " +
        "session this tool minted without meaning to. Find it before widening the UI cap.\n",
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `\n   CLEAN at N=${contexts} on this org — ${contexts} contexts on one session, no eviction, 0 login rows added.` +
      `\n   PROVEN for this org and this release only; a second org is needed before base/ may rely on it.\n`,
  );
}

main().catch((e) => {
  console.error(`\n✗ ui:sessions: ${(e as Error).message}`);
  process.exit(1);
});
