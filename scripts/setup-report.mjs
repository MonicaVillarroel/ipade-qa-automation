#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── setup:report — how set-up went on this machine, for the tool's owner
// ══════════════════════════════════════════════════════════════════════
//
//   npm run setup:report [-- --offline] [-- --failed "<the command that failed>" --exit <code>]
//   node scripts/setup-report.mjs                    the same, before `npm ci`
//
// Set-up is run for the first time on machines nobody rehearsed it on. What went wrong there, and what fixed it,
// is worth more to the tool than the fix itself. This command writes ONE file and prints its path:
//
//   custom/<client>/local/setup-report.md      (not in git), or  setup-report.md  at the root before a client exists
//
// It holds the operating system and its version, the shell, the versions of Node, npm, the Salesforce CLI and
// git, what the machine checks say, which proxy variables are set (NAMES only, never a value), what
// `setup:state` and `doctor` print, and the last command that failed with its exit code. Under the heading
// "What I had to change" Claude appends every deviation it made; that part is kept when the report is written again.
//
// Nothing secret goes in: every text passes `mask` (tokens, session ids, credentials in URLs, the values of the
// proxy variables, the home folder; usernames are cut to their domain). Org Ids are kept: they are not secret.
// Plain ESM with no dependency.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir, platform, release, arch } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnCli } from "./lib/cli.mjs";
import { machineChecks } from "./lib/machine.mjs";
import { EXAMPLE_ENGAGEMENT } from "./lib/org-configs.mjs";
import { writeFileAtomic } from "./lib/setup-record.mjs";

export const CHANGES_HEADING = "## What I had to change";
/** The variables that put a proxy or a private certificate in front of npm, the Salesforce CLI or the browser download. */
const PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy", "npm_config_proxy", "npm_config_https_proxy", "npm_config_noproxy", "npm_config_registry", "npm_config_cafile", "npm_config_strict_ssl", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "PLAYWRIGHT_DOWNLOAD_HOST", "PLAYWRIGHT_BROWSERS_PATH", "SF_DISABLE_TELEMETRY"];

/** Each proxy variable by NAME, and whether it is set. The value is never read into the result. */
export function proxyNames(env = process.env) {
  return PROXY_NAMES.map((name) => ({ name, set: typeof env[name] === "string" && env[name] !== "" }));
}

/** Take out of a text everything that is, or could be, a secret or a person. */
export function mask(text, { env = process.env, home = homedir() } = {}) {
  let out = String(text ?? "");
  // The values of the proxy variables, wherever they were echoed.
  for (const name of PROXY_NAMES) {
    const v = env[name];
    if (typeof v === "string" && v.length >= 4) out = out.split(v).join(`[value of ${name}]`);
  }
  if (home && home.length > 3) out = out.split(home).join("~");
  out = out
    .replace(/\b00D[A-Za-z0-9]{12,15}(?:!|%21)[A-Za-z0-9._%+/=-]+/g, "[token removed]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=!%-]+/gi, "$1 [removed]")
    .replace(/((?:access|refresh)_?token|accessToken|refreshToken|password|client_secret|sid|sessionId)(["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi, "$1$2[removed]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1[removed]@")
    // A username is a person: the domain says enough about which org it is.
    .replace(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g, "…@$1");
  return out;
}

/** The report's text, from facts gathered elsewhere. Everything that came from outside passes the mask. */
export function buildReport(f) {
  const m = (t) => mask(t, { env: f.env, home: f.home });
  const block = (t) => "```text\n" + (m(t).trim() || "(nothing)") + "\n```";
  const local = `${f.at.toLocaleString("en-GB", { hour12: false })} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
  return [
    "# Set-up report",
    "",
    "Made by `npm run setup:report`. Send this file to whoever gave you the repository: it says how set-up went on",
    "this machine and what had to be changed. It holds no token and no value of a proxy variable; usernames are cut",
    "to their domain and the home folder is written `~`. Org Ids are kept: they are not secret.",
    "",
    `- made: ${local}`,
    `- system: ${f.os.platform} ${f.os.release} (${f.os.arch})`,
    `- shell: ${m(f.shell || "not stated")}`,
    `- Node ${m(f.versions.node)} · npm ${m(f.versions.npm)} · Salesforce CLI ${m(f.versions.sf)} · git ${m(f.versions.git)}`,
    "",
    "## The machine checks",
    "",
    ...(f.machine.length ? f.machine.map((r) => `- ${r.level === "ok" ? "ok" : r.level.toUpperCase()} · ${r.id}: ${m(r.text)}`) : ["- (they could not be run)"]),
    "",
    "## Proxy and certificate variables (names only)",
    "",
    "| Variable | |",
    "|---|---|",
    ...proxyNames(f.env).map((p) => `| ${p.name} | ${p.set ? "set" : "not set"} |`),
    "",
    "## The last command that failed",
    "",
    f.failed ? `\`${m(f.failed.command)}\`, exit ${f.failed.exit ?? "not stated"}` : "none was named (`npm run setup:report -- --failed \"<command>\" --exit <code>`)",
    "",
    "## setup:state",
    "",
    block(f.state),
    "",
    "## doctor",
    "",
    block(f.doctor),
    "",
    CHANGES_HEADING,
    "",
    "One entry per deviation from the runbook, each under its own `### <number>. <step>: <what>` heading: what was",
    "wrong, what fixed it, and the diff of any file that was changed. Kept when the report is written again.",
    "",
  ].join("\n");
}

/** How many deviations are recorded under "What I had to change". */
export function fixesIn(text) {
  const at = String(text).indexOf(CHANGES_HEADING);
  return at < 0 ? 0 : (String(text).slice(at).match(/^### /gm) ?? []).length;
}

/** A fresh report with the entries of the old one's "What I had to change" carried over. */
export function mergeReport(old, fresh) {
  const at = String(old ?? "").indexOf(CHANGES_HEADING);
  if (at < 0) return fresh;
  const entries = String(old).slice(at).search(/^### /m);
  if (entries < 0) return fresh;
  return `${fresh.trimEnd()}\n\n${String(old).slice(at + entries).trimEnd()}\n`;
}

/** Where the report is: the client's local folder (not in git), or the root's ignored name before a client exists. */
export function reportPath(root, client) {
  return client ? join(root, "custom", client, "local", "setup-report.md") : join(root, "setup-report.md");
}

/** Write the report, keeping what was recorded under "What I had to change". Returns `{ path, fixes }`. */
export function writeReport(root, client, facts) {
  const path = reportPath(root, client);
  mkdirSync(dirname(path), { recursive: true });
  const text = mergeReport(existsSync(path) ? readFileSync(path, "utf8") : "", buildReport(facts));
  writeFileAtomic(path, text);
  return { path, fixes: fixesIn(text) };
}

function main(argv) {
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const known = new Set(["--offline", "--failed", "--exit"]);
  if (argv.some((a, i) => a.startsWith("--") && !known.has(a)) || (argv.includes("--failed") && !opt("--failed"))) {
    console.error('\n  usage: npm run setup:report [-- --offline] [-- --failed "<the command that failed>" --exit <code>]\n');
    return 2;
  }
  const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  const custom = join(root, "custom");
  const clients = existsSync(custom) ? readdirSync(custom).filter((d) => d !== EXAMPLE_ENGAGEMENT && existsSync(join(custom, d, "org"))) : [];
  const first = (r) => String(r.stdout ?? "").split("\n")[0].trim() || "not found";
  const node = (args) => {
    const r = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
    return `${r.stdout ?? ""}${r.stderr ?? ""}\n(exit ${r.status})`;
  };
  const offline = argv.includes("--offline") ? ["--offline"] : [];
  let machine = [];
  try {
    machine = machineChecks(root);
  } catch {
    machine = [];
  }
  const { path, fixes } = writeReport(root, clients.length === 1 ? clients[0] : null, {
    at: new Date(),
    os: { platform: platform(), release: release(), arch: arch() },
    shell: process.env.SHELL || process.env.ComSpec || "",
    versions: { node: process.version, npm: first(spawnCli("npm", ["--version"], { encoding: "utf8" })), sf: first(spawnCli("sf", ["--version"], { encoding: "utf8" })), git: first(spawnCli("git", ["--version"], { encoding: "utf8" })) },
    machine,
    state: node(["scripts/setup-state.mjs", ...offline]),
    doctor: node(["scripts/doctor.mjs", "--offline"]),
    failed: opt("--failed") ? { command: opt("--failed"), exit: opt("--exit") } : null,
    env: process.env,
    home: homedir(),
  });
  console.log(`\nsetup:report — written: ${path}\n  deviations recorded under "What I had to change": ${fixes}\n  It holds no token and no proxy value. Append what you had to change, then ask the person to send this file to whoever gave them the repository.\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
