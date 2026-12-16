// ══════════════════════════════════════════════════════════
// ── verify-fields — are the declared fields READABLE? ─────
// ══════════════════════════════════════════════════════════
//
// Read-only. Takes the fields an engagement declares its steps depend on and checks, against this
// org's `describe`, that every one of them comes back.
//
//   npm run fields:verify -- custom/<client>/org/<org>.json
//
// ── Why this is a gate and not a one-off measurement ──
//
// `describe` returns only the fields the running user may see. A field hidden by field-level security
// is therefore INDISTINGUISHABLE from a field that was never created — both are simply absent. Every
// read of such a field returns null, every assertion over it passes vacuously, and the run is green
// over a value nobody can see. That is the failure this exists for, and it is invisible by
// construction without an explicit check.
//
// Measured on a live org: a client's cost model sat on a custom field their own documentation warns
// needs a permission set to be visible even to a System Administrator. It was readable. "Was readable
// once" is a state, not a guarantee — a permission set can be withdrawn between two runs and nothing
// else in this repo would notice.
//
// ── What it deliberately does NOT claim ──
//
// When a field is missing, this gate CANNOT tell "no such field on this org" from "there, but not for
// you". Both diagnoses are printed, every time, because guessing between them is what sends a reader
// to the wrong place. Which one it is, is answered by looking at the permission set — not here.
//
// ── Zone A, so it knows no field names ──
//
// The list comes from the engagement's own composition root through the `requiredFields` port. A base
// script that named one client's fields would work for exactly that client, which is the whole reason
// the port is a name list living in Zone B.
//
// `describe` is read through `@rlm/discovery`'s `Schema` rather than the connection directly, for the
// same reason `keys:verify` does: one org fact read two ways eventually disagrees with itself.

import { dirname } from "node:path";
import { engagementPaths, type RequiredFieldSet } from "@rlm/contracts";
import { Schema } from "@rlm/discovery";
import { ConnectionFactory, loadEnvFile, loadOrgProfile } from "@rlm/infra";
import { requiredFieldGaps } from "@rlm/run";
import { loadEngagementPorts } from "./lib/engagement";
import { startLogging } from "./lib/logging";
import { parseArgs, required } from "./lib/args";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("fields-verify");

const SPEC = {
  usage: "npm run fields:verify -- custom/<client>/org/<org>.json",
  positional: "the org config path",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const configPath = required(args, SPEC);

const tty = process.stdout.isTTY;
const G = tty ? "\x1b[32m" : "";
const R = tty ? "\x1b[31m" : "";
const Y = tty ? "\x1b[33m" : "";
const B = tty ? "\x1b[1m" : "";
const N = tty ? "\x1b[0m" : "";

/**
 * The engagement's required fields, through the ONE loader.
 *
 * This carried its own copy of `loadEngagementPorts` — the same dynamic import with the same Windows
 * `pathToFileURL` comment, word for word. `scripts/lib/engagement.ts` exists precisely because four
 * scripts had grown that copy, and KNOWN-DEFECTS recorded the consolidation as done while three
 * remained. Hard rule #3: two variants of one pattern is a defect.
 *
 * The distinction this function must keep is stated in its old comment and was not implemented: a
 * load FAILURE and "nothing declared" are different states, and conflating them turns a broken
 * engagement into a passing gate. The old code returned `"no-root"` only when the import THREW — an
 * `index.ts` that loaded but exported no `ports` returned `undefined`, which reads as "declared
 * nothing" and exits 0. The shared loader distinguishes exactly that case, which is why using it
 * fixes the conflation rather than merely removing a duplicate.
 */
async function requiredFieldsFor(
  engagementRoot: string,
): Promise<RequiredFieldSet | "no-root" | undefined> {
  // Both reasons the loader can report are a BROKEN root, not "declared nothing": an import that threw,
  // and an `index.ts` that loaded but exports no `ports` (a renamed export reads exactly like that).
  // Folding the second into `undefined` turned a broken engagement into a passing gate, exit 0. Only a
  // root whose `ports` simply omit `requiredFields` has declared nothing.
  let broken = false;
  const ports = await loadEngagementPorts(engagementRoot, (m) => {
    console.log(`${R}  ${m}${N}`);
    broken = true;
  });
  return broken ? "no-root" : ports?.requiredFields;
}

interface Missing {
  object: string;
  field: string;
  reason: string;
}

async function main(): Promise<number> {
  const profile = loadOrgProfile(configPath!);
  const paths = engagementPaths(dirname(dirname(configPath!)));
  const declared = await requiredFieldsFor(paths.root);

  if (declared === "no-root") return 2;

  if (!declared || declared.groups.length === 0) {
    // Not a failure — an engagement may legitimately touch no custom field. But it is announced
    // loudly, because "the gate passed" and "the gate checked nothing" look identical otherwise. This
    // is the INERT half of the invariant every check in this repo obeys.
    console.log(
      `\n${Y}!  no requiredFields declared for this engagement — this gate checked NOTHING.${N}\n` +
        `   Declare them in the engagement's policy and wire the port in index.ts, or accept that a\n` +
        `   withdrawn permission set will surface as a green run over fields nobody can read.\n`,
    );
    return 0;
  }

  const conn = new ConnectionFactory().get(profile).conn;
  const schema = new Schema(conn);
  const total = declared.groups.reduce((n, g) => n + g.fields.length, 0);
  console.log(
    `\n${B}field visibility${N} — ${total} declared field(s) across ${declared.groups.length} object(s)\n` +
      `org "${profile.org}" · api v${await conn.apiVersion()}\n`,
  );

  // The check itself is preflight's (`requiredFieldGaps`, rlm-run) — one implementation, asked here as the
  // config's own user and by every run as the persona it acts as. This script only prints it.
  const gaps = await requiredFieldGaps(declared, (object) => schema.of(object));
  const missing: Missing[] = [];
  const absentObjects: string[] = [];
  for (const group of declared.groups) {
    const gap = gaps.find((g) => g.object === group.object);
    if (gap?.missing === "object-absent") {
      // A different diagnosis from a missing field, and worth its own line: the object itself is not
      // on this org, so every field under it is moot rather than individually hidden.
      absentObjects.push(group.object);
      console.log(
        `${R}✗${N} ${group.object.padEnd(18)} the OBJECT is absent — all ${group.fields.length} field(s) unverifiable`,
      );
      continue;
    }
    const gone = gap?.missing ?? [];
    const mark = gone.length === 0 ? `${G}✓${N}` : `${R}✗${N}`;
    console.log(
      `${mark} ${group.object.padEnd(18)} ${group.fields.length - gone.length}/${group.fields.length} readable` +
        (gone.length ? `  ${R}missing: ${gone.join(", ")}${N}` : ""),
    );
    for (const field of gone) missing.push({ object: group.object, field, reason: group.reason });
  }

  if (missing.length === 0 && absentObjects.length === 0) {
    console.log(`\n${G}every declared field is readable on this org${N} (${total} checked)\n`);
    return 0;
  }

  console.log(`\n${R}${B}${missing.length} field(s) not readable${N}\n`);
  // Grouped by object so the reason is printed once rather than per field.
  const byObject = new Map<string, Missing[]>();
  for (const m of missing) byObject.set(m.object, [...(byObject.get(m.object) ?? []), m]);
  for (const [object, items] of byObject) {
    console.log(`  ${B}${object}${N}: ${items.map((i) => i.field).join(", ")}`);
    console.log(`     why it matters: ${items[0]!.reason}`);
  }
  console.log(
    `\n  Each one is EITHER absent from this org OR present and hidden from this user — ${B}describe\n` +
      `  cannot tell those apart${N}, which is why they are named here rather than discovered by a\n` +
      `  green run. Check the permission set before concluding the field does not exist.\n`,
  );
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((e: unknown) => {
    console.error(`\n${R}fields:verify failed: ${e instanceof Error ? e.message : String(e)}${N}\n`);
    process.exit(1);
  });
