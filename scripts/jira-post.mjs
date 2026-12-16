#!/usr/bin/env node
// ══════════════════════════════════════════════════════════════════════
// ── jira:post — a run's result as a comment on its story, with files ──
// ══════════════════════════════════════════════════════════════════════
//
//   npm run jira:post -- draft <run> [--reviewer "<Display Name>"] [--key <KEY>] [--no-video] [--no-report] [--attach <file>]…
//        Writes the draft into the run's folder (jira/<KEY>-comment.md and jira/<KEY>-draft.json), prints the
//        comment, the files and a CONFIRMATION CODE. Sends nothing. The video is attached as a smaller H.264 copy
//        made beside the draft (ffmpeg; the recorded file when there is none). --reviewer names who is asked for the review:
//        that person is mentioned in the text and the story goes to them after the comment (see `assign`). The text may be edited in the .md file; the
//        code then changes (see `show`). `@Display Name` in the text becomes a mention when that person can be
//        assigned issues of the project: the draft lists who will be notified, and any other `@` goes as text.
//   npm run jira:post -- assign <run> "<Display Name>" | --none
//        Adds to the draft: after the comment, the story is assigned to that person (or takes that away again).
//        Only a reviewer named in custom/<client>/jira-reviewers.json can be given.
//        Changes nothing in Jira; the draft shows it and the code changes.
//   npm run jira:post -- show <run>
//        Prints the draft as it is now on disk, and its code.
//   npm run jira:post -- send <run> --confirm <code>
//        Sends exactly that draft: the files first, then the comment, then the new assignee if the draft has one. Refused when the code is not the code
//        of the draft as it is now (the text, a file, a mentioned person or the assignee changed since it was shown), when the draft was sent
//        already, or when a file is over Jira's limit. What was sent is written to jira/<KEY>-sent.json.
//
// <run> is a run id (a folder of custom/<client>/reports/) or the folder's path.
//
// A comment goes out in the person's name, to people outside this machine. `send` is run only after the person
// has read the draft and said yes to it; the code ties the yes to that exact text and those exact files.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jiraDir } from "./jira.mjs";
import { Jira, jiraConfig, mentionsIn, textToAdf } from "./lib/jira-api.mjs";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const rel = (p) => relative(ROOT, p) || ".";
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

/** The run folder from an id or a path. */
export function runFolder(arg, reportsDir) {
  const dir = isAbsolute(arg) || arg.includes("/") ? resolve(arg) : join(reportsDir, arg);
  if (!existsSync(join(dir, "report.json"))) throw new Error(`${rel(dir)} is not a run folder with a report.json`);
  return dir;
}

/** The moment a run started, in this machine's time zone, with the zone's name. */
export function localTime(ms, timeZone) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
}

/**
 * The comment's text, from the run's report.json: the owner's template of 2026-12-11. Only three things change from
 * one story to the next: the verdict, the status of each criterion, and the reviewer who is asked; a defect outside
 * the criteria adds one line that asks the reviewer to look at it. The detail (what was done, the findings, what was
 * not tested) is in the attached report, not in the comment.
 */
export function commentText(report, attachments, { reviewer = "" } = {}) {
  const kit = report.verdictKit ?? (report.status === "completed" ? "PASS" : "");
  const acs = report.acceptance ?? [];
  // A defect found on the way that fails no criterion does not block the story (the owner, 2026-12-11): the story is
  // PASSED and the comment asks the reviewer to look at it. A defect that fails a criterion is FAILED, and gets a bug.
  const aside = acs.length && !acs.some((a) => a.verdict === "FAIL") ? (report.findings ?? []).filter((f) => f.kind === "FAIL") : [];
  const verdict = /STOPPED/i.test(report.verdictLabel ?? "") ? "RUN STOPPED" : kit === "PASS" || aside.length ? "PASSED" : kit === "FAIL" ? "FAILED" : (report.verdictLabel ?? kit ?? report.status);
  const short = /\(([^)]+)\)\s*$/.exec(report.sandbox ?? "")?.[1];
  const out = [`QA Tool: ${verdict} (${short ? `${short.toUpperCase()} sandbox` : (report.sandbox ?? report.org)})`];
  if (acs.length) out.push("", ...acs.map((a) => `- ${a.id} – ${a.verdict}`));
  if (aside.length) out.push("", "Please pay attention: found during the test, outside the acceptance criteria (it does not block this story):", ...aside.map((f) => `- ${oneLine(f.title)}`));
  const has = (re) => attachments.some((a) => re.test(a.name));
  const rep = has(/-report\.html$/);
  const vid = has(/-video\.[a-z0-9]+$/);
  if (rep && vid) out.push("", "The full report (a screenshot of every step) and the video of the run are attached.");
  else if (rep) out.push("", "The full report (a screenshot of every step) is attached.");
  else if (vid) out.push("", "The video of the run is attached.");
  out.push("", `${reviewer ? `@${reviewer} ` : ""}Could you please review the test and the result, as we discussed?`, "If you see a case I missed or disagree with a verdict, let me know and I will add it;", "where needed please raise a bug. Thank you!");
  return out.join("\n") + "\n";
}

const oneLine = (s) => String(s ?? "").replace(/\s*\n\s*/g, " ").trim();

/** The files a run offers: the report and the video, each with the name it gets in Jira. */
export function runFiles(dir, report, key, { video = true, html = true, extra = [] } = {}) {
  const files = [];
  const stem = `${key}-${report.runId}`;
  if (html && existsSync(join(dir, "report.html"))) files.push({ path: join(dir, "report.html"), name: `${stem}-report.html`, what: "the full report, with a screenshot of every step (open in a browser)" });
  if (video && report.video && existsSync(join(dir, report.video))) {
    const ext = report.video.split(".").pop();
    files.push({ path: join(dir, report.video), name: `${stem}-video.${ext}`, what: "the video of the whole run" });
  }
  for (const e of extra) {
    const p = resolve(e);
    if (!existsSync(p)) throw new Error(`--attach ${e}: no such file`);
    files.push({ path: p, name: basename(p), what: "attached by hand" });
  }
  return files.map((f) => ({ ...f, size: statSync(f.path).size }));
}

/**
 * The run's video as a smaller copy for Jira: the same picture and length in H.264, about a third of the recorded
 * file (measured 2026-12-11 on five runs: 92 to 140 MB down to 27 to 39 MB, the same 1600 x 1000 frames; Jira takes
 * 96 MB at most). Made once, beside the draft; the recorded file is the fallback when ffmpeg is not on this machine
 * or fails.
 */
export function smallVideo(file, out, run = spawnSync) {
  const done = () => ({ ...file, path: out, name: file.name.replace(/\.[a-z0-9]+$/, ".mp4"), size: statSync(out).size });
  // The copy is reused only with its mark: a file written beside it after a conversion that ended well, holding the
  // size and time of the recording it was made from. A copy without the mark (cut off, or made before the mark
  // existed) is made again.
  const mark = `${out}.done`;
  const src = statSync(file.path);
  const stamp = `${src.size} ${src.mtimeMs}\n`;
  if (existsSync(out) && statSync(out).size > 0 && existsSync(mark) && readFileSync(mark, "utf8") === stamp) return done();
  rmSync(mark, { force: true });
  // Converted under another name and given its own only when ffmpeg ended well: a copy cut off half-way is never
  // found here by the next draft and taken for the finished one.
  const part = `${out}.${process.pid}.part`;
  rmSync(out, { force: true });
  const r = run("ffmpeg", ["-y", "-loglevel", "error", "-i", file.path, "-c:v", "libx264", "-crf", "27", "-preset", "medium", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", "-f", "mp4", part], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0 || !existsSync(part) || !statSync(part).size) {
    rmSync(part, { force: true });
    return file;
  }
  renameSync(part, out);
  writeFileSync(mark, stamp);
  return done();
}

/**
 * The code of a draft: the Jira site it goes to, its key, its text, every file's name and bytes, and, when the draft
 * has them, the people it notifies and the person the story goes to. Any change gives another code. A file that
 * carries its `bytes` is hashed from them, so `send` hashes exactly what it uploads.
 */
export function draftCode(key, text, files, { mentions = {}, assign = null, site = "" } = {}) {
  const h = createHash("sha256");
  if (site) h.update(`site ${site}\n`);
  h.update(`${key}\n${text}\n`);
  for (const n of Object.keys(mentions).sort()) h.update(`mention ${n} ${mentions[n]}\n`);
  if (assign) h.update(`assign ${assign.name} ${assign.accountId}\n`);
  for (const f of files) {
    h.update(`${f.name}\n`);
    h.update(f.bytes ?? readFileSync(f.path));
  }
  return h.digest("hex").slice(0, 10);
}

function paths(dir, key) {
  const j = join(dir, "jira");
  return { dir: j, text: join(j, `${key}-comment.md`), draft: join(j, `${key}-draft.json`), sent: join(j, `${key}-sent.json`) };
}

/** The people an issue can be assigned to: who a comment may mention and who the story may go to. */
async function peopleOf(jira, key) {
  const out = [];
  for (let at = 0; ; at += 200) {
    const page = await jira.get("/user/assignable/search", { issueKey: key, startAt: String(at), maxResults: "200" });
    out.push(...page.filter((u) => u.active !== false));
    if (page.length < 200) return out;
  }
}

/** The reviewer of that name: one of the client's list, and a person the issue can be assigned to. */
function reviewerOf(who, people, clientDir, key) {
  const listFile = join(clientDir, "jira-reviewers.json");
  const allowed = existsSync(listFile) ? (JSON.parse(readFileSync(listFile, "utf8")).reviewers ?? []) : [];
  if (!allowed.some((n) => n.toLowerCase() === who.toLowerCase())) throw new Error(`a story is assigned only to a reviewer named in ${rel(listFile)}${allowed.length ? ` (${allowed.join(", ")})` : " (the file names nobody)"}; "${who}" is not one`);
  const hit = people.filter((u) => u.displayName.toLowerCase() === who.toLowerCase());
  if (hit.length !== 1) throw new Error(`${hit.length ? "more than one person is" : "nobody is"} called "${who}" among the people ${key} can be assigned to`);
  return { name: hit[0].displayName, accountId: hit[0].accountId };
}

/**
 * The draft's assignee, checked again against the reviewers' list and the tracker's people: the draft's JSON is a file
 * anyone can edit, so the name it shows must still be an allowed reviewer and the account must still be that person's.
 */
export function checkAssign(assign, people, clientDir, key) {
  if (!assign) return;
  const now = reviewerOf(assign.name, people, clientDir, key);
  if (now.accountId !== assign.accountId) throw new Error(`the draft assigns ${key} to "${assign.name}" with an account that is not that person's in Jira: the draft's file was changed by hand. Set the reviewer again (npm run jira:post -- assign <run> "<name>"). Nothing was sent`);
}

function findDraft(dir, people = [], site = "") {
  const j = join(dir, "jira");
  const keyFile = join(j, "draft-key");
  if (!existsSync(keyFile)) throw new Error(`no draft in ${rel(dir)}: make one with  npm run jira:post -- draft ${basename(dir)}`);
  const key = readFileSync(keyFile, "utf8").trim();
  const p = paths(dir, key);
  const meta = JSON.parse(readFileSync(p.draft, "utf8"));
  const text = readFileSync(p.text, "utf8");
  for (const f of meta.files) {
    if (!existsSync(f.path)) throw new Error(`the draft's file ${f.path} is gone`);
    f.size = statSync(f.path).size;
  }
  const mentions = mentionsIn(text, people);
  const assign = meta.assign ?? null;
  return { key, p, meta, text, mentions, assign, code: draftCode(key, text, meta.files, { mentions, assign, site }) };
}

function printDraft({ key, summary, text, files, code, p, limit, mentions = {}, assign = null, assignee }) {
  console.log(`\nDraft of a comment on ${key}${summary ? ` (${summary})` : ""}`);
  console.log(`  text: ${rel(p.text)} (may be edited; the code then changes)\n`);
  console.log(text.replace(/^/gm, "  | "));
  if (files.length) {
    console.log("  Files to attach:");
    for (const f of files) console.log(`  - ${f.name}  ${mb(f.size)}${limit && f.size > limit ? `  ✗ over Jira's limit of ${mb(limit)}: drop it (--no-video) or make it smaller` : ""}`);
  } else console.log("  No file to attach.");
  const names = Object.keys(mentions);
  if (names.length) console.log(`\n  Notified by a mention: ${names.join(", ")}`);
  const plain = [...text.matchAll(/(^|[\s(])@(\p{Lu}[\p{L}.'-]*(?: \p{Lu}[\p{L}.'-]*)?)/gmu)].map((m) => m[2]).filter((w) => !names.some((n) => n.startsWith(w) || w.startsWith(n)));
  if (plain.length) console.log(`\n  ! goes as plain text, nobody is notified (no such person can be assigned issues here): ${[...new Set(plain)].map((w) => "@" + w).join(", ")}`);
  if (assign) console.log(`\n  After the comment the story is ASSIGNED to: ${assign.name}${assignee !== undefined ? `  (now: ${assignee ?? "nobody"})` : ""}`);
  console.log(`\n  Confirmation code: ${code}`);
  console.log(`  Nothing was sent. To send exactly this:  npm run jira:post -- send ${basename(join(p.dir, ".."))} --confirm ${code}\n`);
}

async function main(argv) {
  const jdir = jiraDir();
  if (!jdir) throw new Error("no client folder under custom/");
  const clientDir = join(jdir, "..", "..");
  const reportsDir = join(clientDir, "reports");
  const [cmd, run, ...rest] = argv;
  if (!cmd || !run || !["draft", "show", "send", "assign"].includes(cmd)) {
    console.error('\n  usage: npm run jira:post -- draft <run> [--key KEY] [--no-video] [--no-report] [--attach <file>]… | show <run> | assign <run> "<Display Name>"|--none | send <run> --confirm <code>\n');
    return 2;
  }
  const dir = runFolder(run, reportsDir);
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  const cfg = jiraConfig(join(clientDir, "engagement.json"));
  const jira = new Jira(cfg);
  const limit = (await jira.get("/attachment/meta")).uploadLimit;

  if (cmd === "draft") {
    const opt = { video: true, html: true, extra: [] };
    let key = report.test?.id ?? report.scenario;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--key") key = rest[++i];
      else if (rest[i] === "--no-video") opt.video = false;
      else if (rest[i] === "--no-report") opt.html = false;
      else if (rest[i] === "--attach") opt.extra.push(rest[++i]);
      else if (rest[i] === "--reviewer") opt.reviewer = rest[++i];
      else throw new Error(`unknown option ${rest[i]}`);
    }
    key = String(key ?? "").toUpperCase();
    if (!new RegExp(`^${cfg.project}-\\d+$`).test(key)) throw new Error(`the run's test is "${key}", not an issue of ${cfg.project}: say which with --key ${cfg.project}-<n>`);
    const issue = await jira.get(`/issue/${key}`, { fields: "summary,status,assignee" });
    const p = paths(dir, key);
    if (existsSync(p.sent)) throw new Error(`this run was already posted to ${key} (${rel(p.sent)}): a second comment is not drafted`);
    if (/STOPPED/i.test(report.verdictLabel ?? "")) console.log("\n  ! this run STOPPED at a failed step: such a run is not a result (CLAUDE.md, rule 10)");
    mkdirSync(p.dir, { recursive: true });
    // The video goes to Jira as its smaller copy (the owner, 2026-12-11: "make the videos compressed at once").
    const files = runFiles(dir, report, key, opt).map((f) => (/-video\.webm$/.test(f.name) ? smallVideo(f, join(p.dir, f.name.replace(/\.webm$/, ".mp4"))) : f));
    const people = await peopleOf(jira, key);
    const assign = opt.reviewer ? reviewerOf(opt.reviewer, people, clientDir, key) : null;
    const text = commentText(report, files, { reviewer: assign?.name });
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.text, text);
    writeFileSync(p.draft, JSON.stringify({ key, runId: report.runId, madeAt: new Date().toISOString(), files: files.map(({ path, name, what }) => ({ path, name, what })), ...(assign ? { assign } : {}) }, null, 2) + "\n");
    writeFileSync(join(p.dir, "draft-key"), key + "\n");
    const mentions = mentionsIn(text, people);
    printDraft({ key, summary: `${issue.fields.summary}; ${issue.fields.status?.name}`, text, files, code: draftCode(key, text, files, { mentions, assign, site: cfg.site }), p, limit, mentions, assign, assignee: assign ? (issue.fields.assignee?.displayName ?? null) : undefined });
    return 0;
  }

  const keyFile = join(dir, "jira", "draft-key");
  const people = existsSync(keyFile) ? await peopleOf(jira, readFileSync(keyFile, "utf8").trim()) : [];
  if (cmd === "assign") {
    const d0 = findDraft(dir, people, cfg.site);
    if (existsSync(d0.p.sent)) throw new Error(`this draft was sent already (${rel(d0.p.sent)})`);
    const who = rest.join(" ").trim();
    if (!who) throw new Error('assign needs a name as Jira shows it ("Ann Lee"), or --none');
    const meta = JSON.parse(readFileSync(d0.p.draft, "utf8"));
    if (who === "--none") delete meta.assign;
    else {
      meta.assign = reviewerOf(who, people, clientDir, d0.key);
    }
    writeFileSync(d0.p.draft, JSON.stringify(meta, null, 2) + "\n");
  }

  const d = findDraft(dir, people, cfg.site);
  // The destination is checked at every reading of the draft, not only when it was made: the key must be an issue of
  // the engagement's project, and the assignee an allowed reviewer under that very account.
  if (!new RegExp(`^${cfg.project}-\\d+$`).test(d.key)) throw new Error(`the draft is for "${d.key}", which is not an issue of ${cfg.project}: nothing is shown or sent`);
  checkAssign(d.assign, people, clientDir, d.key);
  if (cmd === "show" || cmd === "assign") {
    const assignee = d.assign ? ((await jira.get(`/issue/${d.key}`, { fields: "assignee" })).fields.assignee?.displayName ?? null) : undefined;
    printDraft({ key: d.key, text: d.text, files: d.meta.files, code: d.code, p: d.p, limit, mentions: d.mentions, assign: d.assign, assignee });
    if (existsSync(d.p.sent)) console.log(`  (already sent: ${rel(d.p.sent)})\n`);
    return 0;
  }

  // send
  const ci = rest.indexOf("--confirm");
  const given = ci >= 0 ? rest[ci + 1] : "";
  if (!given) throw new Error("send needs --confirm <code>: the code printed with the draft the person said yes to");
  if (existsSync(d.p.sent)) throw new Error(`this draft was sent already (${rel(d.p.sent)}). Nothing was sent`);
  // Each file is read ONCE: the bytes that are hashed for the code are the bytes that are measured and uploaded, so a
  // file replaced after the person's yes, or while another file is going up, cannot travel under the old code.
  const files = d.meta.files.map((f) => {
    const bytes = readFileSync(f.path);
    return { ...f, bytes, size: bytes.length };
  });
  const code = draftCode(d.key, d.text, files, { mentions: d.mentions, assign: d.assign, site: cfg.site });
  if (given !== code) throw new Error(`the code ${given} is not the code of this draft as it is now (${code}): the text, a file, a mentioned person, the assignee or the Jira site changed since it was shown. Show it again (npm run jira:post -- show ${basename(dir)}) and ask again. Nothing was sent`);
  for (const f of files) if (limit && f.size > limit) throw new Error(`${f.name} is ${mb(f.size)}, over Jira's limit of ${mb(limit)}. Nothing was sent`);

  const sent = { key: d.key, site: cfg.site, runId: d.meta.runId, code, startedAt: new Date().toISOString(), attachments: [], comment: null, mentions: Object.keys(d.mentions), assigned: null };
  const save = () => writeFileSync(d.p.sent, JSON.stringify(sent, null, 2) + "\n");
  // The send is CLAIMED before the first outward write, by creating the record exclusively: of two sends started at
  // the same moment one gets the file and the other is refused. From here on a second send is refused, even when
  // this one fails half-way.
  try {
    writeFileSync(d.p.sent, JSON.stringify(sent, null, 2) + "\n", { flag: "wx" });
  } catch (e) {
    if (e?.code === "EEXIST") throw new Error(`this draft is being sent, or was sent, by another process (${rel(d.p.sent)}). Nothing was sent by this one`);
    throw e;
  }
  for (const f of files) {
    const form = new FormData();
    form.append("file", new Blob([f.bytes]), f.name);
    const r = await jira.call("POST", `/issue/${d.key}/attachments`, { body: form, headers: { "X-Atlassian-Token": "no-check" } });
    const [a] = await jira.json(r, `POST /issue/${d.key}/attachments`);
    sent.attachments.push({ id: a.id, name: a.filename, size: a.size });
    save();
    console.log(`  attached ${a.filename} (${mb(a.size)})`);
  }
  const r = await jira.call("POST", `/issue/${d.key}/comment`, { json: { body: textToAdf(d.text, d.mentions) } });
  const c = await jira.json(r, `POST /issue/${d.key}/comment`);
  sent.comment = { id: c.id, url: `${cfg.site}/browse/${d.key}?focusedCommentId=${c.id}` };
  save();
  console.log(`\n  ✓ comment ${c.id} on ${d.key}: ${sent.comment.url}`);
  if (d.assign) {
    await jira.call("PUT", `/issue/${d.key}/assignee`, { json: { accountId: d.assign.accountId } });
    sent.assigned = d.assign.name;
    console.log(`  ✓ ${d.key} assigned to ${d.assign.name}`);
  }
  sent.doneAt = new Date().toISOString();
  save();
  console.log(`  record: ${rel(d.p.sent)}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`\n  ✗ ${e.message}\n`);
      process.exit(1);
    },
  );
}
