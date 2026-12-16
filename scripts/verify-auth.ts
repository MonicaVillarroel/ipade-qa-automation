// ══════════════════════════════════════════════════════════
// ── verify-auth — does this org config actually connect? ───
// ══════════════════════════════════════════════════════════
//
// Read-only. Exercises whichever auth strategies an org config declares and reports what
// each one can do, so an unverified auth path never sits in the base pretending to work.
//
//   npx tsx --tsconfig tsconfig.json scripts/verify-auth.ts <path-to-org.json> [--ui [--app <lightning app>]]
//
// On an org whose personas are reached with Login As (`personaAccess`), each persona row is the REAL switch: a
// headless browser logs the operator in as that QA user, the session is proven over REST (user AND org), then
// assignments and capabilities are read through it. `--ui` adds the UI door itself, read-only: the dashboard's
// own session opener starts a browser as the operator, switches it with Login As, proves the page's current user,
// and opens the scenario's pages — a create form (until its Save button shows, never pressed) and two list views.
// `--app` pins those pages to a Lightning app (`c__<Name>`), the way `OrgProfile.lightningApp` pins a run.
//
// Never prints a token or a secret
// (hard rule #9). It reports only whether each capability succeeded.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { engagementPaths, type OrgProfile, type PersonaPolicy } from "@rlm/contracts";
import {
  assessRights,
  ConnectionFactory,
  DEFAULT_PERSONA_ID,
  redactText,
  type AuthStrategy,
  fitSpecFor,
  judgeCapabilities,
  readCapabilities,
  type FitSpec,
  ExternalClientAppAuth,
  loadEnvFile,
  loadOrgProfile,
  OrgConnection,
  sameUsername,
  SfCliAuth,
  whoAmI,
} from "@rlm/infra";
import { openAuthenticatedSession, openLightningSession } from "@rlm/ui-test";
import { guardedLoginAs, processLocks } from "./lib/process-locks";
import { loadEngagementPorts } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("auth-verify");

// Values live in .env; only NAMES live in the org config. Real env wins over the file.
const loaded = loadEnvFile();

// This one read `process.argv[2]` positionally, so `npm run auth:verify -- --anything path.json` took
// `--anything` as the config path — the outlier of its family in a family whose whole job is checking.
const SPEC = {
  usage: "npm run auth:verify -- custom/<client>/org/<org>.json [--ui [--app c__<AppName>]]",
  value: ["app"],
  boolean: ["ui"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);

const tick = (ok: boolean) => (ok ? "✓" : "✗");

/**
 * `expectUsername` turns the probe into an identity check: the org is asked who the token belongs to
 * (`userinfo`) and the answer is compared. `n/a` when nothing is expected — printed as such, never as a
 * tick — so an org config that declares no username reads as unchecked rather than as correct.
 */
async function probe(
  label: string,
  profile: OrgProfile,
  strategy: AuthStrategy,
  expectUsername?: string,
  fit?: { specs: Array<[FitSpec, "role" | "cleanup"]>; readers: OrgConnection[] },
) {
  const row = {
    label,
    token: false,
    rest: false,
    identity: "n/a" as string,
    assign: "n/a" as string,
    caps: "n/a" as string,
    note: "",
  };
  let creds;
  try {
    creds = await strategy.resolve();
    row.token = true;
  } catch (e) {
    row.note = (e as Error).message.slice(0, 120);
    return row;
  }

  if (expectUsername) {
    try {
      const who = await whoAmI(creds);
      if (sameUsername(who, expectUsername)) {
        row.identity = "✓";
      } else {
        row.identity = "✗";
        row.note = `the org says this alias is "${who}", the config expects "${expectUsername}"`;
      }
    } catch (e) {
      row.identity = "✗";
      row.note = (e as Error).message.slice(0, 120);
    }
  }

  const conn = new OrgConnection(profile, strategy);
  try {
    const limits = await conn.limits();
    row.rest = typeof limits["DailyApiRequests"]?.Max === "number";
  } catch (e) {
    row.note = (e as Error).message.slice(0, 120);
  }

  // What a run checks before using this identity (`openAs`), as two columns that are never merged:
  // `assign` — its assignments match the spec BY NAME; `caps` — the platform, asked AS this user, says it can do
  // what the job needs and cannot do what it forbids. Judged for the user the ORG says holds the token, so a wrong
  // binding is not judged as the right one. `n/a` when the engagement states nothing for this identity.
  const note = (m: string) => (row.note = [row.note, m].filter(Boolean).join(" · "));
  for (const [spec, job] of fit?.specs ?? []) {
    const prefix = job === "cleanup" ? "for cleanup: " : "";
    if (spec.rights) {
      try {
        const v = await assessRights([...fit!.readers, conn], await whoAmI(creds), spec.rights);
        if (!v.checked) throw new Error(`assignments could not be read — ${v.reason}`);
        if (row.assign !== "✗") row.assign = v.problems.length ? "✗" : "✓";
        if (v.problems.length) note(prefix + v.problems.join("; "));
      } catch (e) {
        row.assign = "✗";
        note(prefix + (e as Error).message.slice(0, 160));
      }
    }
    if (spec.capabilities) {
      try {
        const problems = judgeCapabilities(spec.capabilities, await readCapabilities(conn, spec.capabilities));
        if (row.caps !== "✗") row.caps = problems.length ? "✗" : "✓";
        if (problems.length) note(prefix + problems.join("; "));
      } catch (e) {
        row.caps = "✗";
        note(`${prefix}capabilities could not be read as this user — ${(e as Error).message.slice(0, 160)}`);
      }
    }
  }

  // No login link is minted here any more: a browser gets its session from the API token as a cookie and no
  // other way (SPEC.md, Browser login), so whether a strategy could mint one is not a question the tool asks.
  return row;
}

/**
 * The UI door, read-only, for one persona: the dashboard's own session opener (`openAuthenticatedSession` over the
 * Lightning driver) — on a Login-As org it starts as the operator and switches itself — then the scenario's pages.
 * A create form counts as open when its Save button shows (never pressed); a list view when its object's name is on
 * screen. Screenshots go to a temporary folder printed at the end; no video, no record is saved.
 */
async function uiProbe(
  profile: OrgProfile,
  id: string,
  strategy: AuthStrategy,
  username: string,
  app: string | undefined,
): Promise<{ ok: boolean; line: string }> {
  const dir = mkdtempSync(join(tmpdir(), `auth-verify-ui-${profile.org}-${id}-`));
  const at = (tail: string) => (app ? `/lightning/app/${app}${tail}` : `/lightning${tail}`);
  let opened;
  try {
    opened = await openAuthenticatedSession({ auth: strategy, open: openLightningSession, artifactsDir: dir, video: false, identity: { personaId: id, username } });
  } catch (e) {
    return { ok: false, line: `session refused — ${redactText((e as Error).message.split("\n")[0] ?? "")}` };
  }
  const results: string[] = [];
  let ok = true;
  try {
    const pages: Array<{ name: string; path: string; ready: () => Promise<boolean> }> = [
      { name: "Account/new", path: at("/o/Account/new"), ready: async () => (await opened.browser.waitForButton("Save", 45_000)).appeared },
      { name: "Opportunity/list", path: at("/o/Opportunity/list"), ready: () => textShows(opened.browser.visibleText.bind(opened.browser), "Opportunities") },
      { name: "Quote/list", path: at("/o/Quote/list"), ready: () => textShows(opened.browser.visibleText.bind(opened.browser), "Quotes") },
    ];
    for (const p of pages) {
      await opened.browser.goto(p.path);
      const shown = await p.ready();
      await opened.browser.screenshot(`${id}-${p.name.replace("/", "-")}${shown ? "" : "-NOT-SHOWN"}`);
      ok &&= shown;
      results.push(`${p.name} ${shown ? "✓" : "✗"}`);
    }
  } finally {
    await opened.browser.close().catch(() => {});
  }
  return { ok, line: `${opened.session.note}\n  └─ pages: ${results.join(" · ")} · screenshots ${dir}` };
}

/** Poll the page's visible text for `word` — up to 45 s, the same patience a step gives a slow Lightning view. */
async function textShows(read: () => Promise<string>, word: string): Promise<boolean> {
  const until = Date.now() + 45_000;
  while (Date.now() < until) {
    if ((await read().catch(() => "")).includes(word)) return true;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return false;
}

async function main() {
  const profile = loadOrgProfile(configPath!);
  console.log(`org "${profile.org}" · declared authMethod: ${profile.authMethod}`);
  console.log(loaded.file ? `.env loaded: ${loaded.applied.length} var(s) set, ${loaded.skipped.length} already in env\n` : "no .env present\n");

  console.log(
    profile.identityFile
      ? `identity: your local file ${profile.identityFile} (alias and username${profile.personaAccess ? "" : " and personas"} come from it)\n`
      : "identity: the shared config — bind your own users with Run as → Connect in the dashboard\n",
  );
  const ports = await loadEngagementPorts(engagementPaths(dirname(dirname(configPath!))).root, (m) => console.log(`(${m})`));
  const policy: PersonaPolicy | undefined = ports?.personas;
  const cleanupId = policy?.cleanup ?? DEFAULT_PERSONA_ID;
  // The org's own user reads assignments first, as a run does; each identity's own connection is the fallback.
  // Capabilities are only ever read through the identity's own connection.
  const readers = [new OrgConnection(profile, new SfCliAuth(profile.alias))];
  const stated = (f: FitSpec) => Boolean(f.rights || f.capabilities);
  const specsFor = (id: string): Array<[FitSpec, "role" | "cleanup"]> => [
    ...(stated(fitSpecFor(policy, id, "role")) ? [[fitSpecFor(policy, id, "role"), "role"] as [FitSpec, "role"]] : []),
    ...(id === cleanupId && stated(fitSpecFor(policy, id, "cleanup")) ? [[fitSpecFor(policy, id, "cleanup"), "cleanup"] as [FitSpec, "cleanup"]] : []),
  ];

  const rows: Array<Awaited<ReturnType<typeof probe>>> = [];

  // The org's own alias, verified against the username `org:add` measured — when the config has one.
  rows.push(await probe("sf-cli", profile, new SfCliAuth(profile.alias), profile.username, { specs: specsFor(DEFAULT_PERSONA_ID), readers }));

  // Every persona the org config binds: does its alias hold a token, reach REST, and belong to the user
  // the binding claims? An alias that resolves to someone else is the exact failure a green run cannot
  // show, so it is a ✗ here even though every request through it would succeed.
  const personas = Object.entries(profile.personas ?? {});
  if (!personas.length) {
    console.log(
      "personas: INERT — no role is bound on this org for you. Bind your own QA users with the dashboard's Run as → Connect " +
        "(it writes your local/identity/<org>.json), then run this again to verify each role.\n",
    );
  }
  // On a Login-As org every persona is minted from the operator's own sign-in through the SAME factory a run uses —
  // its alias is a marker, not a CLI alias, and is never handed to the CLI.
  // Every switch here is made exclusively on the org's ui plane, as a run's is (`process-locks.ts`).
  const factory = new ConnectionFactory(undefined, { loginAs: guardedLoginAs(processLocks(profile), profile) });
  const personaStrategy = (id: string, alias: string): AuthStrategy =>
    profile.personaAccess ? factory.get(profile, id).strategy : new SfCliAuth(alias);
  if (profile.personaAccess) console.log("personas: reached with Login As from your own sign-in (personaAccess) — each row below is a real switch\n");
  for (const [id, binding] of personas) {
    const label = profile.personaAccess ? `login-as:${id}` : `persona:${id}`;
    rows.push(await probe(label, profile, personaStrategy(id, binding.alias), binding.username, { specs: specsFor(id), readers }));
  }

  const eca = profile.externalClientApp;
  if (!eca) {
    console.log("no externalClientApp block in this config — nothing else to verify.\n");
  } else if (!process.env[eca.clientIdEnv] || !process.env[eca.clientSecretEnv]) {
    console.log(
      `external-client-app: SKIPPED — set ${eca.clientIdEnv} and ${eca.clientSecretEnv} ` +
        `in .env (see .env.example).\n`,
    );
  } else {
    rows.push(await probe("external-client-app", profile, new ExternalClientAppAuth(eca)));
  }

  console.log("strategy                token  REST  identity  assign  caps");
  for (const r of rows) {
    console.log(
      `${r.label.padEnd(22)} ${tick(r.token)}      ${tick(r.rest)}     ${r.identity.padEnd(9)} ${r.assign.padEnd(7)} ${r.caps}` +
        (r.note ? `\n  └─ ${r.note}` : ""),
    );
  }
  console.log();
  console.log("assign = assignments match the spec by NAME · caps = what the platform says this user can do (n/a: not stated)\n");
  let uiOk = true;
  if (args.has("ui")) {
    if (!personas.length) {
      console.log("ui: INERT — no persona is bound on this org, so there is no persona browser to open.\n");
    } else {
      const app = args.str("app");
      console.log(`ui door (read-only) · pages ${app ? `under app ${app}` : "app-agnostic (the user's default app decides)"}`);
      for (const [id, binding] of personas) {
        const r = await uiProbe(profile, id, personaStrategy(id, binding.alias), binding.username, app);
        uiOk &&= r.ok;
        console.log(`${(profile.personaAccess ? `login-as:${id}` : `persona:${id}`).padEnd(22)} ${r.ok ? "✓" : "✗"} ${r.line}`);
      }
      console.log();
    }
  }
  // `identity`, `assign` and `caps` fail the gate only when CHECKED and wrong — `n/a` is unchecked, not wrong.
  // Rights that could not be read are ✗: a run refuses an identity whose fitness it cannot establish.
  process.exit(rows.every((r) => r.token && r.rest && r.identity !== "✗" && r.assign !== "✗" && r.caps !== "✗") && uiOk ? 0 : 1);
}

main().catch((e) => {
  console.error("verify-auth failed:", (e as Error).message);
  process.exit(1);
});
