// npm run form:verify -- custom/<client>/org/<org>.json [--persona id] [--scenario name]
//
// ── What a run's create forms will demand, per persona — answered BEFORE anything is written ──
//
// Read-only. For every identity a run can act as (the engagement's personas and the org's own user) and
// every scenario, it reads the Account, Opportunity and Quote create forms for the record types that
// scenario resolves, and prints the plan both doors would follow: each required field's source — STEP,
// DECLARED, DEFAULTED, ARBITRARY, PREREQUISITE, NOT_OFFERED — or REFUSED with the reason.
//
// Why it exists: on a real org the UI door met a form with far more required fields than the step typed — a
// required lookup, a dependent picklist chain, a validation rule — one at a time, one failed write run each. Every
// one of those is readable in advance except the validation rule, and a form is a page LAYOUT, assigned
// per profile and record type, so it has to be read AS each persona. This prints it in one pass.
//
// PROVEN or INERT: an identity that cannot be opened (an alias nobody logged in) is printed INERT with the
// command that fixes it, never skipped; a run where nothing could be checked exits 1, because "checked
// nothing" and "found nothing" must not look the same. Exit 1 also on any REFUSED field.
//
// What it cannot see: validation rules and triggers (no read reveals them) — `write:verify` and a real run
// are where those surface, and a prerequisite's refusal then names `scenario.fieldValues.<object>`.

import { dirname } from "node:path";
import { engagementPaths, type EngagementPorts } from "@rlm/contracts";
import { errorCause, loadEnvFile, loadOrgProfile, openAs } from "@rlm/infra";
// Login As, for an org whose personas are reached that way — the browser half lives in rlm-ui-test.
import { guardedLoginAs, processLocks } from "./lib/process-locks";
import { describePlan, givenFills, prepareCreateForm, resolveTransactionContext, stepFields, type FormObject } from "@rlm/runtime";
import type { FlowScenario } from "@rlm/run";
import { loadEngagementPorts, loadScenarioModule, resolveScenario, ScenarioRefusedError } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

loadEnvFile();
startLogging("form-verify");

const SPEC = {
  usage: "npm run form:verify -- <org.json> [--persona id] [--scenario name]",
  value: ["persona", "scenario"],
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);

const OBJECTS: readonly FormObject[] = ["Account", "Opportunity", "Quote"];
const DEFAULT_ID = "default";

async function main() {
  const profile = loadOrgProfile(configPath!);
  // ONE registry for the process: every Login-As switch goes through it (`process-locks.ts`).
  const locks = processLocks(profile);
  const paths = engagementPaths(dirname(dirname(configPath!)));
  const ports: EngagementPorts | undefined = await loadEngagementPorts(paths.root, (m) => console.log(`  (${m})`));

  // Through `lib/engagement.ts`, like every door. This used to swallow every import error and return
  // none, so a broken scenarios module checked the base default's forms and reported them as the plan —
  // "checked the wrong thing" looking exactly like "checked". Unnamed, it checks ALL of them; named, the
  // shared resolver refuses an unknown name with the list.
  let scenarios: (FlowScenario | undefined)[];
  try {
    const { scenarios: all } = await loadScenarioModule(paths.root);
    const wantedScenario = args.str("scenario");
    scenarios = wantedScenario
      ? [resolveScenario(all, wantedScenario, { whenUnnamed: "first" })]
      : all.length
        ? [...all]
        : [undefined];
  } catch (e) {
    if (!(e instanceof ScenarioRefusedError)) throw e;
    console.error(`✗ ${e.message}`);
    process.exit(2);
  }

  const wantedPersona = args.str("persona");
  const identities = wantedPersona
    ? [wantedPersona]
    : [...(ports?.personas?.roles.map((r) => r.id) ?? []), DEFAULT_ID].filter((v, i, a) => a.indexOf(v) === i);

  console.log(`── form:verify · org "${profile.org}" · ${identities.length} identit${identities.length === 1 ? "y" : "ies"} · ${scenarios.length} scenario(s) ──`);
  console.log("   read-only: create forms, picklist values, describe — nothing is written\n");

  let checked = 0;
  let refused = 0;
  let arbitrary = 0;
  const inert: string[] = [];

  for (const id of identities) {
    let opened;
    try {
      opened = await openAs(profile, ports, { requested: id, loginAs: guardedLoginAs(locks, profile) });
    } catch (e) {
      inert.push(`${id}: ${errorCause(e)}`);
      console.log(`INERT  ${id} — could not be opened: ${errorCause(e)}\n`);
      continue;
    }
    console.log(`══ ${opened.line}`);
    console.log(`   cleanup: ${opened.cleanupLine}`);
    const session = {
      read: (p: string) => opened.conn.request(p),
      ...(opened.cleanup ? { cleanup: { read: (p: string) => opened.cleanup!.conn.request(p) } } : {}),
    };

    for (const scenario of scenarios) {
      const label = scenario?.name ?? "base default";
      let ctx;
      try {
        ctx = await resolveTransactionContext(opened.conn, { ...(scenario?.context ?? {}) });
      } catch (e) {
        refused++;
        console.log(`   ✗ ${label}: the scenario's context does not resolve for this identity — ${errorCause(e)}`);
        continue;
      }
      const address = !!scenario?.addressFrom;
      const declared = scenario?.fieldValues ?? {};
      const quoteFields = scenario?.quoteFields ?? {};
      for (const sobject of OBJECTS) {
        const rt = ctx.recordTypes?.[sobject];
        for (const door of ["UI", "API"] as const) {
          // `quoteFields` are the Quote step's own values on BOTH doors — the API door sends them, the UI door
          // enters them by describe's label — so both plans leave them to the step, as a run does.
          const prepared = await prepareCreateForm(session, {
            sobject,
            ...(rt ? { recordTypeId: rt.id } : {}),
            handledByStep: stepFields(door, sobject, {
              address,
              ...(sobject === "Quote" ? { extra: Object.keys(quoteFields) } : {}),
            }),
            ...(declared[sobject] ? { declared: declared[sobject] } : {}),
            ...(sobject === "Account" ? { prerequisites: false } : {}),
          });
          checked++;
          const p = prepared.plan;
          // And each one resolved against describe the way a run resolves it: the label the UI door will look
          // for, or the refusal a run would stop on. The address is not resolved here — its values come from the
          // fixture at run time, and the run logs each part's label as GIVEN.
          const given =
            sobject === "Quote" ? givenFills(prepared.form, quoteFields, door, "the engagement's declared field") : undefined;
          if (given) p.refused.push(...given.refused);
          refused += p.refused.length;
          arbitrary += p.fills.filter((x) => x.source === "ARBITRARY").length;
          const verdict = p.refused.length ? "✗ REFUSED" : "✓";
          console.log(
            `   ${verdict} ${label} · ${sobject}${rt ? ` (${rt.name})` : ""} · ${door} door · layout ${p.layoutId ?? "?"} · ` +
              `${p.fills.length + p.refused.length} required`,
          );
          // The full plan once per object (UI door — it is the larger set); the API door only when it differs.
          if (door === "UI" || p.refused.length) for (const line of describePlan(p)) console.log(`        ${line}`);
          if (door === "UI") {
            for (const g of given?.fills ?? []) console.log(`        GIVEN        ${g.label} (${g.apiName}) = "${g.display ?? String(g.value)}"`);
          }
        }
      }
    }
    console.log("");
  }

  console.log("── summary ──");
  console.log(`   forms planned ${checked} · REFUSED fields ${refused} · ARBITRARY picks ${arbitrary} · INERT identities ${inert.length}`);
  for (const i of inert) console.log(`   INERT ${i}`);
  if (arbitrary) {
    console.log("   ⚠ ARBITRARY = the tool picked the first valid value because nothing named one — declare it in");
    console.log("     scenario.fieldValues.<object> if the business value matters.");
  }
  if (!checked) {
    console.error("\n✗ nothing was checked — every identity was INERT. This is not a pass.");
    process.exit(1);
  }
  if (refused) {
    console.error("\n✗ some required fields have no source — a run would refuse (or fail) on them.");
    process.exit(1);
  }
  console.log("\n✓ every planned form can be filled by both doors" + (inert.length ? " — for the identities that could be opened" : ""));
}

main().catch((e) => {
  console.error(`✗ form:verify failed: ${errorCause(e)}`);
  process.exit(1);
});
