// ══════════════════════════════════════════════════════════════════════
// ── org:add — write an org config from what the ORG says it is ─────────
// ══════════════════════════════════════════════════════════════════════
//
//   npm run org:add -- <engagement> --alias <sfAlias> [--org <name>] [--reference]
//
// The last hand-editing step on the onboarding path. Adding an org used to mean copying
// `org/example.json` and typing an instance URL, a username and an `isSandbox` guess — three facts the
// org can be asked for, and one of them (`isSandbox`) is a value nobody should be guessing, because the
// write gate reads it.
//
// So it is read, not typed. Everything written here was measured:
//
//   instanceUrl            from `sf org display`
//   username               from `sf org display`
//   isSandbox              from `SELECT IsSandbox FROM Organization`
//   organizationType       ditto — recorded as a comment, because it explains the isSandbox answer
//   trialExpirationDate    ditto — the other half of the write gate's org check
//
// ── What it deliberately does NOT write ──
//
// **No secret, ever.** `authMethod: "sf-cli"`, so nothing needs one; the ECA block stays a commented
// `$externalClientAppExample` exactly as in `org/example.json`. Org configs are committed, and a secret
// belongs in `.env` where `rlm-infra/secrets` can redact it.
//
// **No `writesAllowed`.** It is the HUMAN half of the two-check write gate and requires a stated reason
// — a sentence about this engagement that no tool can compose. Printing the follow-up command is honest;
// inferring consent from "the org says it is a sandbox" would collapse two independent checks into one.
//
// **No `apiVersion`.** Deliberate, and inherited from `org/example.json`: the connection DISCOVERS the
// highest version the org serves, so pinning it here would silently freeze a platform upgrade out. The
// discovered version is REPORTED so the reader knows what they are on.
//
// ── Why this is `.ts` and not `.mjs` ──
//
// It imports `runSfJson` and `assertSafeAlias` from `@rlm/infra`, so there is no second spawn
// implementation and no second alias validator. That is only possible through `tsx`, which is fine
// here: unlike `doctor` and `launch`, this script runs after `npm install` by definition — it needs a
// connection to the org.

import { engagementDirRefusal } from "../base/rlm-infra/src/rules/reference.mjs";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertSafeAlias, loadEnvFile, measureOrg, runSfJson, writeOrgConfig } from "@rlm/infra";
import { startLogging } from "./lib/logging";
import { parseArgs } from "./lib/args";
import { orgNameRefusal } from "./lib/org-add-check";

loadEnvFile();

// Before any argument is parsed: a refusal and a bad config are exactly the failures worth a
// line on disk, and this installs the crash handlers too.
startLogging("org-add");

// The by-position skip this file worked out first — not `argv.find(a => a !== flag("alias"))`, which
// compares by VALUE and so drops the engagement name when someone sensibly names both the same —
// is what `scripts/lib/args.ts` was built from. It lives there now, for the nine scripts that needed
// it and did not have it.
const SPEC = {
  usage: "npm run org:add -- <engagement> --alias <sf-alias> [--org <name>] [--reference]",
  value: ["alias", "org"],
  boolean: ["reference"],
  positional: "the engagement name",
} as const;
const args = parseArgs(process.argv.slice(2), SPEC);
const flag = (name: string): string | undefined => args.str(name);
const engagement = args.positional;
const alias = args.str("alias");
const isReference = args.has("reference");

function die(message: string, code = 2): never {
  console.error(`\n  ${message}\n`);
  process.exit(code);
}

if (!engagement || !alias) {
  die(
    "usage: npm run org:add -- <engagement> --alias <sfAlias> [--org <name>] [--reference]\n" +
      "  <engagement> is a directory under custom/ — see custom/README.md",
  );
}

// Explicitly, even though `SfCliAuth`'s constructor also validates and `runSf` has a metacharacter
// floor underneath. This is the layer that produces a GOOD message: "an alias may contain only …" tells
// someone who mistyped a flag what happened, where the floor's "argument contains a shell
// metacharacter" would leave them reading source. The floor makes the failure safe; this makes it
// legible.
try {
  assertSafeAlias(alias);
} catch (e) {
  die((e as Error).message);
}

// The config's name is validated HERE, before the org is asked and before a file exists: the same rule the
// loader applies when it reads the file back. An alias is a wider shape than an org name (80 characters,
// "@", "+", ".."), so an alias the CLI accepts can still be a name the loader refuses.
const orgNameNo = orgNameRefusal(flag("org") ?? alias);
if (orgNameNo) die(orgNameNo, 1);

const engagementRoot = join("custom", engagement);
// A client is one folder directly under custom/, by its RESOLVED path: not a deeper path, not a walk through
// `..`, not a reference folder (`_examples/filled-client` exists and is a worked example, never a client).
const engagementNo = engagementDirRefusal(engagementRoot, process.cwd());
if (engagementNo) die(`${engagementNo}\n  <engagement> is the name of the client's folder under custom/ — see custom/README.md`, 1);
if (!existsSync(engagementRoot) || !statSync(engagementRoot).isDirectory()) {
  die(
    `no engagement at ${engagementRoot}.\n` +
      `  <engagement> must be a directory under custom/ — see custom/README.md`,
    1,
  );
}

// Narrowed once, HERE. `die()` returns `never`, so control flow above proves both are strings at this
// point — but that proof does not travel into a function body declared below, because TypeScript cannot
// know when `main()` runs. Re-asserting inside main() with a `!` would put the claim where it is no
// longer checked; a typed const puts it where the compiler still agrees.
const orgAlias: string = alias;

// Wrapped in main() rather than run at the top level: this repo compiles with `module: commonjs`,
// where a top-level `await` is a type error. The catch is not ceremony either — a failed org read
// should print one sentence, not an unhandled-rejection stack over a half-written config.
async function main(): Promise<void> {
  // ── 1. What the CLI knows: the instance and who we are ───────────────
  console.log(`\n  reading sf org display --target-org ${orgAlias} …`);
  const display = (await runSfJson(["org", "display", "--target-org", orgAlias, "--json"])) as {
    status?: number;
    message?: string;
    result?: { instanceUrl?: string; username?: string; alias?: string };
  };
  if (display.status !== 0 || !display.result?.instanceUrl) {
    die(
      `the sf CLI could not describe "${orgAlias}": ${display.message ?? "no instanceUrl in its answer"}\n` +
        `  Authenticate it first:  sf org login web -a ${orgAlias}`,
      1,
    );
  }
  const instanceUrl = display.result.instanceUrl;
  const username = display.result.username ?? "";
  const org = flag("org") ?? orgAlias;

  // ── 2. What the ORG knows, and 3. the config — shared with the UI's Add sandbox ──
  //
  // `measureOrg` / `writeOrgConfig` (rlm-infra/org-config/add.ts) are the one implementation both entry
  // points use: the connection comes from the factory, the facts from the write gate's own reader, and the
  // file is read back through the real loader before anything claims success.
  console.log("  asking the org what it is …");
  let target: string;
  let nonProd: boolean;
  try {
    const m = await measureOrg({ org, alias: orgAlias, instanceUrl, ...(username ? { username } : {}), isReference });
    console.log(`    name                 ${m.facts.name}`);
    console.log(`    instance             ${instanceUrl}`);
    console.log(`    username             ${username}`);
    console.log(`    IsSandbox            ${m.facts.isSandbox}`);
    console.log(`    OrganizationType     ${m.facts.organizationType}`);
    console.log(`    TrialExpirationDate  ${m.facts.trialExpirationDate ?? "(none)"}`);
    console.log(`    API version served   ${m.apiVersion}  (not pinned — discovered per run)`);
    target = writeOrgConfig(join(engagementRoot, "org"), m, new Date().toISOString().slice(0, 10));
    nonProd = m.nonProd;
  } catch (e) {
    die((e as Error).message, 1);
  }

  console.log(`\n  wrote ${target}`);
  if (!nonProd) {
    console.log("\n  ⚠ this org reports IsSandbox false and no trial that still runs.");
    console.log("    It looks like PRODUCTION, and production is never used from this tool: not to write, and not");
    console.log(`    to read either (discover refuses it). Delete ${target} and do not go on with this org.`);
  }
  console.log(`\n  Next:  npm run doctor -- ${target}`);
  console.log(`         npm run discover -- ${target}\n`);
}

main().catch((e: unknown) => {
  console.error(`\n  ${(e as Error).message}\n`);
  process.exit(1);
});
