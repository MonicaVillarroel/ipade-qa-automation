// ══════════════════════════════════════════════════════════════════════
// ── The tracker, live: Jira's REST API, its text, and an export from it ─
// ══════════════════════════════════════════════════════════════════════
//
// What the engagement says (`"jira"` in `custom/<client>/engagement.json`):
//   site         the Jira site, https://<name>.atlassian.net
//   project      the project key whose issues are pulled
//   credentials  a file of KEY=value lines outside the repository (JIRA_EMAIL, JIRA_API_TOKEN; mode 600)
//   acceptance   the name of the field that holds the acceptance criteria (default "Acceptance Criteria")
//                "none" when the tracker has no such field; a name that is not found stops the pull, so an export
//                without the criteria is never written by accident
//
// A SCOPED API token (the kind made with "Create API token with scopes") is refused by the site's own address:
// its calls go through https://api.atlassian.com/ex/jira/<cloudId>, the cloud id read from the site's public
// /_edge/tenant_info. A classic token works at both addresses; the gateway is used for either.
//
// Reading is free. WRITING (a comment, an attachment) goes out in the person's name: only `post` in
// scripts/jira-post.mjs writes, and only with the confirmation code of a draft the person has read.
//
// Plain ESM with no dependency, like jira-export.mjs.

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout this file is in: a credentials file must not live inside it (review of 2026-12-12). */
const CHECKOUT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

/** The engagement's Jira facts, with the credentials read from their file. Throws a sentence that says what is missing. */
export function jiraConfig(engagementFile, env = process.env, home = homedir(), checkout = CHECKOUT) {
  const facts = JSON.parse(readFileSync(engagementFile, "utf8"));
  const j = facts.jira;
  if (!j || !j.site || !j.project) throw new Error(`${engagementFile} has no "jira" with "site" and "project": the tracker's address is not known. The setting is described in the README.md of the client's project/jira folder (custom/<client>/project/jira/README.md)`);
  const credPath = (env.JIRA_CREDENTIALS || j.credentials || "").replace(/^~(?=\/|$)/, home);
  if (!credPath) throw new Error(`${engagementFile}: "jira" names no "credentials" file`);
  if (!existsSync(credPath)) throw new Error(`no Jira credentials: ${credPath} is missing. It holds JIRA_EMAIL= and JIRA_API_TOKEN= (an Atlassian API token; never commit it)`);
  // Resolved through links: a file inside the checkout can be committed by one careless `git add`, whatever its mode.
  const inside = relative(realpathSync(checkout), realpathSync(credPath));
  // Whole path components: "..jira.env" is a file of the checkout, not a way out of it.
  if (inside === "" || (inside.split(sep)[0] !== ".." && !isAbsolute(inside))) throw new Error(`${credPath} is inside this repository (${inside}): the credentials file belongs outside it, in the home folder for example, so it can never be committed`);
  const mode = statSync(credPath).mode & 0o077;
  if (mode) throw new Error(`${credPath} can be read by other users of this machine: chmod 600 it first`);
  const cred = parseEnv(readFileSync(credPath, "utf8"));
  for (const k of ["JIRA_EMAIL", "JIRA_API_TOKEN"]) if (!cred[k]) throw new Error(`${credPath}: ${k} is empty`);
  return { site: j.site.replace(/\/+$/, ""), project: j.project, acceptance: j.acceptance === "none" ? null : j.acceptance || "Acceptance Criteria", email: cred.JIRA_EMAIL, token: cred.JIRA_API_TOKEN, credPath: resolve(credPath) };
}

/** KEY=value lines; `#` comments and blank lines skipped; no quoting, no expansion. */
export function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

/** A small client. `fetchFn` is the test's door. Every error names the call and Jira's own words, never the token. */
export class Jira {
  constructor(cfg, fetchFn = globalThis.fetch) {
    this.cfg = cfg;
    this.fetch = fetchFn;
    this.auth = "Basic " + Buffer.from(`${cfg.email}:${cfg.token}`).toString("base64");
    this.base = null;
  }

  async connect() {
    if (this.base) return this;
    const r = await this.send(`${this.cfg.site}/_edge/tenant_info`, { headers: { Accept: "application/json" } }, "GET /_edge/tenant_info");
    if (!r.ok) throw new Error(`${this.cfg.site}/_edge/tenant_info answered ${r.status}: the site's cloud id cannot be read`);
    const { cloudId } = await this.json(r, "GET /_edge/tenant_info");
    this.base = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3`;
    return this;
  }

  async call(method, path, { query, json, body, headers = {} } = {}) {
    await this.connect();
    const url = this.base + path + (query ? "?" + new URLSearchParams(query).toString() : "");
    const h = { Authorization: this.auth, Accept: "application/json", ...headers };
    if (json !== undefined) h["Content-Type"] = "application/json";
    const r = await this.send(url, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body }, `${method} ${path}`);
    if (!r.ok) {
      const text = this.redact(await r.text()).slice(0, 400);
      const hint = r.status === 401 ? " (the token is wrong, expired or revoked)" : r.status === 403 ? " (the token's scopes or the account's rights do not allow it)" : "";
      throw new Error(`Jira answered ${r.status}${hint} to ${method} ${path}: ${text}`);
    }
    return r;
  }

  /** A text without this client's secrets: the token, the e-mail, and the Authorization value in both its forms. */
  redact(text) {
    let out = String(text ?? "");
    const b64 = this.auth.slice("Basic ".length);
    for (const secret of [this.auth, b64, this.cfg.token, this.cfg.email]) if (secret) out = out.split(secret).join("[redacted]");
    return out;
  }

  /** The request itself. A failure of the transport is told without this client's secrets, like any other error. */
  async send(url, init, what) {
    try {
      return await this.fetch(url, init);
    } catch (e) {
      throw new Error(`${what} did not reach Jira: ${this.redact(e?.message ?? e).slice(0, 400)}`);
    }
  }

  /** An answer's JSON. A body that is not JSON is an error that names the call and holds none of the secrets. */
  async json(r, what) {
    try {
      return await r.json();
    } catch (e) {
      throw new Error(`Jira answered ${r.status} to ${what} with a body that is not JSON: ${this.redact(e?.message ?? e).slice(0, 400)}`);
    }
  }

  async get(path, query) {
    return this.json(await this.call("GET", path, { query }), `GET ${path}`);
  }

  /** Every issue a JQL finds, with the fields named; pages through `nextPageToken`. */
  async search(jql, fields) {
    const out = [];
    let token;
    do {
      const q = { jql, fields: fields.join(","), maxResults: "100" };
      if (token) q.nextPageToken = token;
      const d = await this.get("/search/jql", q);
      // A page with no list of issues is not the end of the search: it is an answer that cannot be trusted.
      if (!d || !Array.isArray(d.issues)) throw new Error(`Jira's search answered 200 with no list of issues${token ? " on a later page" : ""}: the result is not complete, nothing is taken from it`);
      if (token && d.nextPageToken === token) throw new Error("Jira's search gave the same page token twice: the result is not complete, nothing is taken from it");
      // The search says itself whether it is finished: "not the last page" with no token to go on is a cut-off answer.
      if (d.isLast === false && !d.nextPageToken) throw new Error("Jira's search said this is not the last page and gave no token for the next: the result is not complete, nothing is taken from it");
      out.push(...d.issues);
      token = d.nextPageToken;
    } while (token);
    return out;
  }

  /** All comments of one issue, oldest first (the search may hold only the first page of them). */
  async comments(key) {
    const out = [];
    for (let at = 0; ; ) {
      const d = await this.get(`/issue/${key}/comment`, { startAt: String(at), maxResults: "100", orderBy: "created" });
      if (!d || !Array.isArray(d.comments) || !Number.isInteger(d.total)) throw new Error(`Jira answered 200 for the comments of ${key} with no list or no total: they are not complete, nothing is taken from them`);
      out.push(...d.comments);
      at += d.comments.length;
      if (at >= d.total) return out;
      if (!d.comments.length) throw new Error(`Jira gave ${at} of the ${d.total} comments of ${key} and then an empty page: they are not complete, nothing is taken from them`);
    }
  }

  /** The id of a field by its name, or null. */
  async fieldId(name) {
    const all = await this.get("/field");
    return all.find((f) => f.name === name)?.id ?? null;
  }
}

// ── Atlassian Document Format → text ────────────────────────────────

/** Plain text of an ADF document (or a plain string, as an old text field gives). Lists keep their marks. */
export function adfToText(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  return block(node, "").replace(/\n{3,}/g, "\n\n").trim();
}

function inline(n) {
  if (!n) return "";
  switch (n.type) {
    case "text":
      return n.text ?? "";
    case "hardBreak":
      return "\n";
    case "mention":
      return n.attrs?.text ?? "@someone";
    case "emoji":
      return n.attrs?.text ?? n.attrs?.shortName ?? "";
    case "inlineCard":
    case "blockCard":
      return n.attrs?.url ?? "";
    case "date":
      return n.attrs?.timestamp ? new Date(Number(n.attrs.timestamp)).toISOString().slice(0, 10) : "";
    case "status":
      return n.attrs?.text ?? "";
    default:
      return (n.content ?? []).map(inline).join("");
  }
}

function block(n, indent) {
  const kids = n.content ?? [];
  switch (n.type) {
    case "doc":
      return kids.map((k) => block(k, indent)).join("");
    case "paragraph":
    case "heading":
      return indent + kids.map(inline).join("") + "\n\n";
    case "bulletList":
      return kids.map((li) => listItem(li, indent, "- ")).join("") + "\n";
    case "orderedList":
      return kids.map((li, i) => listItem(li, indent, `${(n.attrs?.order ?? 1) + i}. `)).join("") + "\n";
    case "codeBlock":
    case "blockquote":
    case "panel":
    case "expand":
      return kids.map((k) => block(k, indent)).join("");
    case "rule":
      return "---\n\n";
    case "table":
      return kids.map((row) => (row.content ?? []).map((cell) => adfToText({ type: "doc", content: cell.content ?? [] }).replace(/\n+/g, " ")).join(" | ")).join("\n") + "\n\n";
    case "mediaSingle":
    case "mediaGroup":
      return kids.map((m) => `[file: ${m.attrs?.alt ?? m.attrs?.id ?? "attachment"}]`).join(" ") + "\n\n";
    default:
      return kids.length ? kids.map((k) => block(k, indent)).join("") : inline(n);
  }
}

function listItem(li, indent, mark) {
  const parts = (li.content ?? []).map((k) => (k.type === "bulletList" || k.type === "orderedList" ? block(k, indent + "  ").replace(/\n+$/, "\n") : block(k, "").trim()));
  const [first = "", ...rest] = parts;
  return indent + mark + first + "\n" + rest.map((p) => (p.endsWith("\n") ? p : indent + "  " + p + "\n")).join("");
}

// ── text → Atlassian Document Format (for a comment) ────────────────

/**
 * A comment's text as ADF. The text is what the person read in the draft, line for line: `## ` starts a heading,
 * `- ` a bullet, a blank line ends a paragraph; `**words**` are bold. `@Display Name` becomes a mention (the person
 * is notified) when `mentions` holds that name with its account id; any other `@` stays text. Nothing else is
 * interpreted.
 */
export function textToAdf(text, mentions = {}) {
  const inlineAdf = (s) => inlineAdfWith(s, mentions);
  const content = [];
  let para = [];
  let list = null;
  const flushPara = () => {
    if (para.length) content.push({ type: "paragraph", content: inlineAdf(para.join("\n")) });
    para = [];
  };
  const flushList = () => {
    if (list) content.push(list);
    list = null;
  };
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (!line.trim()) {
      flushPara();
      flushList();
    } else if (/^#{1,6} /.test(line)) {
      flushPara();
      flushList();
      content.push({ type: "heading", attrs: { level: Math.min(6, Math.max(3, line.indexOf(" "))) }, content: inlineAdf(line.replace(/^#+ /, "")) });
    } else if (/^- /.test(line)) {
      flushPara();
      list ??= { type: "bulletList", content: [] };
      list.content.push({ type: "listItem", content: [{ type: "paragraph", content: inlineAdf(line.slice(2)) }] });
    } else if (list && /^ {2,}\S/.test(line)) {
      // a continuation of the last bullet
      const p = list.content[list.content.length - 1].content[0];
      p.content.push({ type: "hardBreak" }, ...inlineAdf(line.trim()));
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return { type: "doc", version: 1, content };
}

function inlineAdfWith(s, mentions) {
  // Longest name first, so "Ann Lee Smith" is not cut at "Ann Lee".
  const names = Object.keys(mentions).sort((a, b) => b.length - a.length);
  const pieces = (text, marks) => {
    const out = [];
    let rest = text;
    while (rest) {
      let at = -1;
      let name = "";
      for (const n of names) {
        const i = rest.indexOf("@" + n);
        if (i >= 0 && (at < 0 || i < at)) [at, name] = [i, n];
      }
      if (at < 0) break;
      if (at) out.push({ type: "text", text: rest.slice(0, at), ...(marks ? { marks } : {}) });
      out.push({ type: "mention", attrs: { id: mentions[name], text: "@" + name } });
      rest = rest.slice(at + 1 + name.length);
    }
    if (rest) out.push({ type: "text", text: rest, ...(marks ? { marks } : {}) });
    return out;
  };
  const out = [];
  s.split("\n").forEach((line, i) => {
    if (i) out.push({ type: "hardBreak" });
    for (const [j, part] of line.split(/\*\*/).entries()) if (part) out.push(...pieces(part, j % 2 ? [{ type: "strong" }] : null));
  });
  return out.length ? out : [{ type: "text", text: " " }];
}

/** The `@Display Name`s of a text that are people of the list: name → account id. Longest names are tried first. */
export function mentionsIn(text, users) {
  const found = {};
  let rest = text;
  for (const u of [...users].sort((a, b) => b.displayName.length - a.displayName.length)) {
    if (!u.displayName || !rest.includes("@" + u.displayName)) continue;
    found[u.displayName] = u.accountId;
    rest = rest.split("@" + u.displayName).join(" ");
  }
  return found;
}

// ── an export, built from the API, in the shape of Jira's own CSV ───

const csvField = (v) => {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** `2026-12-10T08:55:40.500-0700` → `2026-12-10 08:55 -0700`: the moment as Jira gave it, readable, no zone lost. */
export const jiraTime = (t) => {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})[\d:.]*([+-]\d{4}|Z)?$/.exec(t ?? "");
  return m ? `${m[1]} ${m[2]}${m[3] ? " " + m[3] : ""}` : (t ?? "");
};

/**
 * The CSV text of issues read from the API, with the columns jira-export.mjs reads: the single ones, the
 * acceptance criteria, one `Comment` column per comment (`date;author;text`), one `Inward/Outward issue link
 * (<type>)` column per link. Rows in the order of the keys.
 */
export function issuesToCsv(issues, acceptanceId) {
  const rows = issues.map((i) => {
    const f = i.fields ?? {};
    const links = (f.issuelinks ?? []).map((l) => (l.inwardIssue ? { col: `Inward issue link (${l.type.name})`, key: l.inwardIssue.key } : { col: `Outward issue link (${l.type.name})`, key: l.outwardIssue?.key })).filter((l) => l.key);
    return {
      key: i.key,
      single: [i.key, f.issuetype?.name, f.status?.name, f.assignee?.displayName, f.reporter?.displayName, jiraTime(f.created), jiraTime(f.updated), f.summary, adfToText(f.description), f.parent?.fields?.summary, acceptanceId ? adfToText(f[acceptanceId]) : ""],
      comments: (i.allComments ?? f.comment?.comments ?? []).map((c) => `${jiraTime(c.created)};${(c.author?.displayName ?? "").replace(/;/g, ",")};${adfToText(c.body)}`),
      links,
    };
  });
  const num = (k) => Number((/(\d+)$/.exec(k) ?? [0, 0])[1]);
  rows.sort((a, b) => a.key.replace(/\d+$/, "").localeCompare(b.key.replace(/\d+$/, "")) || num(a.key) - num(b.key));
  const commentCols = Math.max(0, ...rows.map((r) => r.comments.length));
  const linkCols = new Map();
  for (const r of rows) {
    const per = new Map();
    for (const l of r.links) per.set(l.col, (per.get(l.col) ?? 0) + 1);
    for (const [c, n] of per) linkCols.set(c, Math.max(linkCols.get(c) ?? 0, n));
  }
  const linkOrder = [...linkCols.keys()].sort();
  const header = ["Issue key", "Issue Type", "Status", "Assignee", "Reporter", "Created", "Updated", "Summary", "Description", "Parent summary", "Custom field (Acceptance Criteria)", ...Array(commentCols).fill("Comment"), ...linkOrder.flatMap((c) => Array(linkCols.get(c)).fill(c))];
  const lines = [header.map(csvField).join(",")];
  for (const r of rows) {
    const comments = [...r.comments, ...Array(commentCols - r.comments.length).fill("")];
    const links = linkOrder.flatMap((c) => {
      const mine = r.links.filter((l) => l.col === c).map((l) => l.key);
      return [...mine, ...Array(linkCols.get(c) - mine.length).fill("")];
    });
    lines.push([...r.single, ...comments, ...links].map(csvField).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

/** Read every issue of the project with what the export holds; comments in full. `log` hears the progress. */
export async function pullIssues(jira, { log = () => {} } = {}) {
  // The criteria are what a test is judged against: an export without them is not written by accident. A tracker that
  // has no such field says so in the engagement ("acceptance": "none").
  const acceptanceId = jira.cfg.acceptance ? await jira.fieldId(jira.cfg.acceptance) : null;
  if (jira.cfg.acceptance && !acceptanceId) throw new Error(`no field named "${jira.cfg.acceptance}" in this Jira, so the acceptance criteria cannot be read: nothing was written. Name the field in the engagement's "jira"."acceptance", or set it to "none" when the tracker has no such field`);
  if (!jira.cfg.acceptance) log(`  the engagement says this Jira has no acceptance criteria field: that column stays empty`);
  const fields = ["summary", "issuetype", "status", "assignee", "reporter", "created", "updated", "description", "parent", "issuelinks", "comment", ...(acceptanceId ? [acceptanceId] : [])];
  const issues = await jira.search(`project = ${jira.cfg.project} ORDER BY key ASC`, fields);
  // Each record is a whole issue of this project before anything is built from it: a key with no fields would
  // become a story with an empty title, status and text, and read as "everything changed".
  for (const i of issues) {
    if (!i || typeof i.key !== "string" || !i.key.startsWith(`${jira.cfg.project}-`)) throw new Error(`Jira's search returned a record that is not an issue of ${jira.cfg.project} (${JSON.stringify(i?.key ?? i).slice(0, 60)}): nothing was written`);
    if (!i.fields || typeof i.fields !== "object" || typeof i.fields.summary !== "string" || !i.fields.status?.name) throw new Error(`Jira's search returned ${i.key} without its fields (no summary or no status): the result is not complete, nothing was written`);
  }
  log(`  ${issues.length} issue(s) in ${jira.cfg.project}`);
  let more = 0;
  for (const i of issues) {
    const c = i.fields?.comment;
    if (c && (c.total ?? 0) > (c.comments ?? []).length) {
      i.allComments = await jira.comments(i.key);
      more++;
    }
  }
  if (more) log(`  ${more} issue(s) had more comments than the search returned: read in full`);
  return { issues, acceptanceId };
}

/** Every attachment of one issue, downloaded into `into` (made if missing); a file already there whole is kept. */
export async function downloadAttachments(jira, key, into, { log = () => {} } = {}) {
  const d = await jira.get(`/issue/${key}`, { fields: "attachment" });
  const list = d.fields?.attachment ?? [];
  mkdirSync(into, { recursive: true });
  const got = [];
  for (const a of list) {
    const name = `${a.id}-${a.filename.replace(/[\/\\]/g, "_")}`;
    const path = join(into, name);
    if (existsSync(path) && statSync(path).size === a.size) {
      got.push({ name, size: a.size, kept: true });
      continue;
    }
    const r = await jira.call("GET", `/attachment/content/${a.id}`);
    const bytes = Buffer.from(await r.arrayBuffer());
    writeFileSync(path, bytes);
    got.push({ name, size: bytes.length, kept: false, by: a.author?.displayName, created: jiraTime(a.created) });
    log(`  ${name} (${Math.round(bytes.length / 1024)} KB)`);
  }
  return got;
}
