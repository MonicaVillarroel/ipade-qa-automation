#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── jira — the stories, from the newest Jira export in the project ────
// ══════════════════════════════════════════════════════════════════════
//
//   npm run jira -- <KEY>            one story: type, status, assignee, summary, description, acceptance
//                                    criteria, linked issues, comments with dates
//   npm run jira -- --list           every issue: key | type | status | assignee | summary
//   npm run jira -- --diff           what changed between the two newest exports
//   npm run jira -- take             copy the newest export from your Downloads folder into the project's
//                                    folder under a dated name, and print what changed. The download stays.
//   npm run jira -- --where          the folder, the newest export and its age; nothing else
//   npm run jira -- pull             (npm run jira:pull) build an export from the tracker's API, live, into the
//                                    same folder (`YYYY-MM-DD-jira-api-<n>.csv`), and print what changed.
//                                    Needs "jira" in the client's engagement.json and its credentials file.
//   npm run jira -- refresh [hours]  pull, but only when the tracker is configured and the newest export is older
//                                    than `hours` (6); quiet, and a failure is one line. test:project runs it.
//   npm run jira -- files <KEY>      download every attachment of one issue into `files/<KEY>/` beside the
//                                    exports (not in git)
//
// The folder is `custom/<client>/project/jira/`. Its exports are NOT in git: they hold people's names and
// comments. `npm run test:project -- <KEY>` prints the same story when the project's knowledge folder is not
// on this machine or has no page for it. Only `pull` and `files` reach the tracker, and they only read.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadAttachments, issuesToCsv, Jira, jiraConfig, pullIssues } from "./lib/jira-api.mjs";
import { ageDays, diffText, downloadsDir, exportsIn, issuesOf, listText, publishExport, storyText, takeExport } from "./lib/jira-export.mjs";
import { EXAMPLE_ENGAGEMENT } from "./lib/org-configs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The Jira folder of the repository's engagement: `QA_ENGAGEMENT`, else the one client, else the example. */
export function jiraDir(root = ROOT, env = process.env) {
  const custom = join(root, "custom");
  const withOrg = existsSync(custom) ? readdirSync(custom).filter((d) => existsSync(join(custom, d, "org"))) : [];
  const name = env.QA_ENGAGEMENT && withOrg.includes(env.QA_ENGAGEMENT) ? env.QA_ENGAGEMENT : (withOrg.find((d) => d !== EXAMPLE_ENGAGEMENT) ?? withOrg[0]);
  return name ? join(custom, name, "project", "jira") : null;
}

const load = (exp) => issuesOf(readFileSync(exp.path, "utf8"));

/** Build an export from the tracker's API into `dir`. `quiet`: a few lines, and a failure is one line, not an error. */
async function pull(dir, engagement, rel, { quiet = false } = {}) {
  try {
    const jira = await new Jira(jiraConfig(engagement)).connect();
    if (!quiet) console.log(`\njira pull — ${jira.cfg.project} from ${jira.cfg.site}, live, read-only`);
    const { issues, acceptanceId } = await pullIssues(jira, { log: quiet ? () => {} : (l) => console.log(l) });
    const text = issuesToCsv(issues, acceptanceId);
    // The same checks an export from the browser gets: a whole CSV with issues in it.
    if (issuesOf(text).size === 0) throw new Error("the tracker returned no issue: nothing was written");
    let r;
    try {
      r = publishExport({ bytes: Buffer.from(text, "utf8"), into: dir, label: "jira-api", what: "this pull" });
    } catch (e) {
      if (!/already here as/.test(e.message)) throw e;
      console.log(quiet ? `Jira: pulled live just now (${issues.length} issues): nothing changed since ${e.message.split("already here as ")[1].split(":")[0]}` : `  ${e.message.replace("this pull is", "the tracker's issues are, byte for byte,")}\n`);
      return 0;
    }
    const lines = r.previous ? diffText(load(r.previous), issuesOf(text)) : [];
    const fromCsv = r.previous && !/-jira-api-\d+\.csv$/i.test(r.previous.name);
    if (quiet) {
      console.log(`Jira: pulled live just now (${issues.length} issues) into ${rel(join(dir, r.name))}${r.previous ? `; ${lines.length} change(s) since ${r.previous.name}${fromCsv ? " (a browser export: the format differs, so most read as changed once)" : ""}` : ""}`);
      return 0;
    }
    console.log(`  written to ${rel(join(dir, r.name))}   (not in git)`);
    if (r.previous) {
      console.log(`\n  against ${r.previous.name}: ${lines.length ? `${lines.length} change(s)` : "nothing changed"}${fromCsv && lines.length ? "\n  (that one was a browser export: its text is Jira's wiki markup and its dates another format, so many descriptions and comments read as changed once; a pull against a pull shows only real changes)" : ""}`);
      for (const l of lines) console.log(`  ${l}`);
    }
    console.log("");
    return 0;
  } catch (e) {
    if (quiet) {
      console.log(`Jira: could not pull live (${e.message.split("\n")[0].slice(0, 200)}); the export below is the one on disk`);
      return 1;
    }
    console.error(`\n  ✗ ${e.message}\n`);
    return 1;
  }
}

async function main(argv) {
  const dir = jiraDir();
  const rel = (p) => relative(ROOT, p) || ".";
  const usage = "usage: npm run jira -- <KEY> | --list | --diff | take | pull | refresh [hours] | files <KEY> | --where";
  if (!dir) {
    console.error("\n  no client folder under custom/: there is nowhere to keep an export\n");
    return 1;
  }
  const [cmd, ...rest] = argv;
  const engagement = join(dir, "..", "..", "engagement.json");
  if (cmd === "files" && rest.length === 1) {
    try {
      const jira = await new Jira(jiraConfig(engagement)).connect();
      const into = join(dir, "files", rest[0].toUpperCase());
      console.log(`\njira files — the attachments of ${rest[0].toUpperCase()}, into ${rel(into)} (not in git)`);
      const got = await downloadAttachments(jira, rest[0].toUpperCase(), into, { log: (l) => console.log(l) });
      const kept = got.filter((g) => g.kept).length;
      console.log(`  ${got.length} attachment(s)${kept ? `, ${kept} already here whole` : ""}\n`);
      return 0;
    } catch (e) {
      console.error(`\n  ✗ ${e.message}\n`);
      return 1;
    }
  }
  if (cmd === "pull" && !rest.length) return pull(dir, engagement, rel);
  if (cmd === "refresh" && rest.length <= 1) {
    // Quiet and never fatal: a stale or missing export is refreshed when the tracker is configured; any failure is
    // one line, and the reader goes on with the export that is here.
    const hours = Number(rest[0] ?? 6);
    const all = exportsIn(dir);
    const newest = all[all.length - 1];
    const age = newest ? (Date.now() - newest.mtime) / 3_600_000 : Infinity;
    let configured = false;
    try {
      configured = Boolean(JSON.parse(readFileSync(engagement, "utf8")).jira);
    } catch {
      /* no engagement file: nothing to refresh from */
    }
    if (!configured) return 0;
    if (age < hours) {
      console.log(`Jira: the newest export is ${age < 1 ? "under an hour" : `${Math.floor(age)} h`} old: not pulled again (under ${hours} h)`);
      return 0;
    }
    await pull(dir, engagement, rel, { quiet: true });
    return 0;
  }
  if (!cmd || rest.length) {
    console.error(`\n  ${usage}\n`);
    return 2;
  }
  try {
    if (cmd === "take") {
      const from = downloadsDir();
      const t = takeExport({ from, into: dir });
      console.log(`\njira take — copied ${t.from}\n  to ${rel(join(dir, t.name))}   (the download was left where it is; the copy is not in git)`);
      const all = exportsIn(dir);
      if (t.previous) {
        const lines = diffText(load(t.previous), load(all[all.length - 1]));
        console.log(`\n  against ${t.previous.name}: ${lines.length ? `${lines.length} change(s)` : "nothing changed"}`);
        for (const l of lines) console.log(`  ${l}`);
      } else console.log("  the first export here: nothing to compare with");
      console.log("");
      return 0;
    }
    const all = exportsIn(dir);
    const newest = all[all.length - 1];
    if (cmd === "--where") {
      console.log(newest ? `Jira export: ${rel(newest.path)} of ${newest.date}, ${ageDays(newest)} day(s) old (${all.length} export(s) in ${rel(dir)})` : `Jira export: none in ${rel(dir)}`);
      return newest ? 0 : 3;
    }
    if (!newest) {
      console.error(
        `\n  no Jira export in ${rel(dir)}.\n` +
          "  In Jira: Filters → the project's issues → Export → CSV (all fields). Then:  npm run jira -- take\n" +
          "  (it copies the newest export from your Downloads folder; the file is not committed)\n",
      );
      return 3;
    }
    if (cmd === "--list") {
      console.log(`# ${newest.name} (of ${newest.date})`);
      for (const l of listText(load(newest))) console.log(l);
      return 0;
    }
    if (cmd === "--diff") {
      if (all.length < 2) {
        console.error(`\n  one export in ${rel(dir)}: nothing to compare it with\n`);
        return 3;
      }
      const older = all[all.length - 2];
      const lines = diffText(load(older), load(newest));
      console.log(`# ${older.name} → ${newest.name}: ${lines.length ? `${lines.length} change(s)` : "nothing changed"}`);
      for (const l of lines) console.log(l);
      return 0;
    }
    if (cmd.startsWith("-")) {
      console.error(`\n  unknown option ${cmd}\n  ${usage}\n`);
      return 2;
    }
    const issue = load(newest).get(cmd);
    if (!issue) {
      console.error(`\n  ${cmd} is not in ${newest.name} (of ${newest.date}). See the keys with:  npm run jira -- --list\n`);
      return 3;
    }
    console.log(storyText(cmd, issue, newest));
    return 0;
  } catch (e) {
    console.error(`\n  ✗ ${e.message}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((code) => process.exit(code));
