// Tests of the tracker's API side: text in and out of Atlassian Document Format, an export built from API
// issues read back by the export reader, the credentials file, the client's paging and its errors, and the
// draft of a comment and its confirmation code. No network: `fetch` is a fake.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkAssign, commentText, draftCode, localTime, smallVideo } from "../jira-post.mjs";
import { adfToText, issuesToCsv, Jira, jiraConfig, jiraTime, mentionsIn, parseEnv, pullIssues, textToAdf } from "./jira-api.mjs";
import { issuesOf } from "./jira-export.mjs";

const doc = (...content) => ({ type: "doc", version: 1, content });
const p = (...t) => ({ type: "paragraph", content: t.map((x) => (typeof x === "string" ? { type: "text", text: x } : x)) });

test("adfToText: paragraphs, nested lists, numbered lists, mentions, links, tables", () => {
  const d = doc(
    p("As a rep, ", { type: "mention", attrs: { text: "@Solomon" } }, " sees it."),
    { type: "orderedList", attrs: { order: 1 }, content: [{ type: "listItem", content: [p("one"), { type: "bulletList", content: [{ type: "listItem", content: [p("one-a")] }] }] }, { type: "listItem", content: [p("two")] }] },
    p("see ", { type: "inlineCard", attrs: { url: "https://x.example/doc" } }),
    { type: "table", content: [{ type: "tableRow", content: [{ type: "tableHeader", content: [p("A")] }, { type: "tableCell", content: [p("B")] }] }] },
  );
  assert.equal(adfToText(d), "As a rep, @Solomon sees it.\n\n1. one\n  - one-a\n2. two\n\nsee https://x.example/doc\n\nA | B");
  assert.equal(adfToText("plain old text"), "plain old text");
  assert.equal(adfToText(null), "");
});

test("textToAdf: headings, bullets with a continuation line, bold, paragraphs", () => {
  const a = textToAdf("**QA run 1: PASS**\nOrg: x.\n\n## Acceptance criteria\n- AC1 **PASS**: it works\n  the result\n- AC2 **FAIL**: no\n\nTail.");
  assert.deepEqual(a.content.map((n) => n.type), ["paragraph", "heading", "bulletList", "paragraph"]);
  assert.deepEqual(a.content[0].content[0], { type: "text", text: "QA run 1: PASS", marks: [{ type: "strong" }] });
  assert.equal(a.content[0].content[1].type, "hardBreak");
  assert.equal(a.content[1].attrs.level, 3);
  const first = a.content[2].content[0].content[0].content;
  assert.deepEqual(first.map((n) => n.type), ["text", "text", "text", "hardBreak", "text"]);
  assert.equal(first[4].text, "the result");
  assert.equal(adfToText(a).includes("- AC1 PASS: it works\nthe result"), true);
});

test("issuesToCsv: an export the reader takes, with every comment, link and the criteria", () => {
  const issues = [
    {
      key: "PRJ-10",
      fields: {
        summary: 'Quotes, "commas", and\nlines',
        issuetype: { name: "Story" },
        status: { name: "Ready for RC" },
        assignee: { displayName: "Some One" },
        reporter: { displayName: "Another; Person" },
        created: "2026-09-28T07:22:01.000-0700",
        updated: "2026-12-10T08:55:40.500-0700",
        description: doc(p("Desc, with a comma")),
        parent: { fields: { summary: "Epic" } },
        customfield_1: doc({ type: "orderedList", content: [{ type: "listItem", content: [p("first AC")] }] }),
        issuelinks: [{ type: { name: "Blocks" }, inwardIssue: { key: "PRJ-2" } }, { type: { name: "Relates" }, outwardIssue: { key: "PRJ-3" } }, { type: { name: "Relates" }, outwardIssue: { key: "PRJ-4" } }],
        comment: { total: 1, comments: [{ created: "2026-11-04T06:39:00.000-0700", author: { displayName: "A; B" }, body: doc(p("text; with ; semis, and \"quotes\"")) }] },
      },
    },
    { key: "PRJ-9", fields: { summary: "Plain", issuetype: { name: "Bug" }, status: { name: "New" }, issuelinks: [], comment: { comments: [] } } },
  ];
  const got = issuesOf(issuesToCsv(issues, "customfield_1"));
  assert.deepEqual([...got.keys()], ["PRJ-9", "PRJ-10"]);
  const i = got.get("PRJ-10");
  assert.equal(i.summary, 'Quotes, "commas", and\nlines');
  assert.equal(i.reporter, "Another; Person");
  assert.equal(i.acceptance, "1. first AC");
  assert.equal(i.parent, "Epic");
  assert.equal(i.created, "2026-09-28 07:22 -0700");
  assert.deepEqual(i.comments, [{ at: "2026-11-04 06:39 -0700", by: "A, B", text: 'text; with ; semis, and "quotes"' }]);
  assert.deepEqual(i.links, [{ direction: "inward", kind: "Blocks", key: "PRJ-2" }, { direction: "outward", kind: "Relates", key: "PRJ-3" }, { direction: "outward", kind: "Relates", key: "PRJ-4" }]);
  assert.equal(got.get("PRJ-9").comments.length, 0);
  assert.equal(got.get("PRJ-9").assignee, "");
});

test("jiraTime keeps the zone; an unknown shape is kept as it is", () => {
  assert.equal(jiraTime("2026-12-10T08:55:40.500-0700"), "2026-12-10 08:55 -0700");
  assert.equal(jiraTime("yesterday"), "yesterday");
  assert.equal(jiraTime(undefined), "");
});

function engagement(root, credentials) {
  const f = join(root, "engagement.json");
  writeFileSync(f, JSON.stringify({ jira: { site: "https://x.atlassian.net/", project: "PRJ", credentials } }));
  return f;
}

test("jiraConfig: reads the credentials file, refuses one others can read, says what is missing", () => {
  const root = mkdtempSync(join(tmpdir(), "jira-cfg-"));
  const cred = join(root, "jira.env");
  writeFileSync(cred, "# comment\nJIRA_EMAIL=a@b.c\nJIRA_API_TOKEN=tok=with=equals\n");
  chmodSync(cred, 0o600);
  const cfg = jiraConfig(engagement(root, cred));
  assert.equal(cfg.site, "https://x.atlassian.net");
  assert.equal(cfg.token, "tok=with=equals");
  assert.equal(cfg.acceptance, "Acceptance Criteria");
  chmodSync(cred, 0o644);
  assert.throws(() => jiraConfig(engagement(root, cred)), /chmod 600/);
  assert.throws(() => jiraConfig(engagement(root, join(root, "none.env"))), /is missing/);
  writeFileSync(join(root, "e2.json"), "{}");
  assert.throws(() => jiraConfig(join(root, "e2.json")), /no "jira"/);
  assert.deepEqual(parseEnv("A = 1\n\n#B=2\nC="), { A: "1", C: "" });
});

function fakeFetch(routes, seen = []) {
  return async (url, init = {}) => {
    seen.push({ url, init });
    for (const [re, answer] of routes) if (re.test(url)) {
      const a = typeof answer === "function" ? answer(url) : answer;
      return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body, text: async () => JSON.stringify(a.body) };
    }
    throw new Error(`no route for ${url}`);
  };
}

const CFG = { site: "https://x.atlassian.net", project: "PRJ", email: "a@b.c", token: "SECRET-TOKEN", acceptance: "Acceptance Criteria" };

test("Jira: goes through the gateway of the site's cloud id and pages a search to its end", async () => {
  const seen = [];
  const jira = new Jira(CFG, fakeFetch([
    [/_edge\/tenant_info$/, { body: { cloudId: "c-1" } }],
    [/search\/jql.*nextPageToken=t2/, { body: { issues: [{ key: "PRJ-2" }] } }],
    [/search\/jql/, { body: { issues: [{ key: "PRJ-1" }], nextPageToken: "t2" } }],
  ], seen));
  const got = await jira.search("project = PRJ", ["summary"]);
  assert.deepEqual(got.map((i) => i.key), ["PRJ-1", "PRJ-2"]);
  assert.ok(seen[1].url.startsWith("https://api.atlassian.com/ex/jira/c-1/rest/api/3/search/jql?"));
  assert.equal(seen[1].init.headers.Authorization, "Basic " + Buffer.from("a@b.c:SECRET-TOKEN").toString("base64"));
});

test("Jira: an error says the status and what it likely means, and never the token", async () => {
  const jira = new Jira(CFG, fakeFetch([[/_edge/, { body: { cloudId: "c" } }], [/myself/, { status: 401, body: { message: "Unauthorized" } }]]));
  await assert.rejects(jira.get("/myself"), (e) => /401 \(the token is wrong, expired or revoked\)/.test(e.message) && !e.message.includes("SECRET"));
});

const REPORT = {
  runId: "20261209-200554-aaaaaa",
  verdictLabel: "NOT PASSED: AC2",
  sandbox: "Sandbox (qa)",
  startedAt: Date.UTC(2026, 11, 10, 1, 5),
  durationMs: 16 * 60000,
  test: { id: "PRJ-1", scriptSha: "abc" },
  acceptance: [{ id: "AC1", text: "It\nworks", result: "Seen.", verdict: "PASS" }, { id: "AC2", text: "Refuses", verdict: "FAIL" }],
  findings: [{ kind: "FAIL", title: "Broken", text: "Done on screen." }],
  notTested: [{ what: "AC3", why: "phase 2" }],
  cleanup: "deleted 3 record(s) by ledger Id",
};

test("commentText: the template; only the verdict, the criteria's statuses and the reviewer change", () => {
  const files = [{ name: "PRJ-1-x-report.html" }, { name: "PRJ-1-x-video.webm" }];
  const t = commentText({ ...REPORT, verdictKit: "FAIL" }, files, { reviewer: "Ann Lee" });
  assert.equal(t, [
    "QA Tool: FAILED (QA sandbox)",
    "",
    "- AC1 – PASS",
    "- AC2 – FAIL",
    "",
    "The full report (a screenshot of every step) and the video of the run are attached.",
    "",
    "@Ann Lee Could you please review the test and the result, as we discussed?",
    "If you see a case I missed or disagree with a verdict, let me know and I will add it;",
    "where needed please raise a bug. Thank you!",
    "",
  ].join("\n"));
  const pass = commentText({ ...REPORT, verdictKit: "PASS", verdictLabel: undefined }, [files[0]]);
  assert.match(pass, /^QA Tool: PASSED \(QA sandbox\)\n/);
  assert.match(pass, /\nThe full report \(a screenshot of every step\) is attached\.\n\nCould you please review/);
  assert.match(commentText({ ...REPORT, verdictLabel: "RUN STOPPED at step 3" }, []), /^QA Tool: RUN STOPPED /);
  // a defect that fails no criterion does not block the story: PASSED, and one line asks the reviewer to look at it
  const aside = commentText({ ...REPORT, verdictKit: "FAIL", acceptance: [{ id: "AC1", verdict: "PASS" }], findings: [{ kind: "FAIL", title: "The page says\none thing" }, { kind: "INFO", title: "a note" }] }, []);
  assert.match(aside, /^QA Tool: PASSED \(QA sandbox\)\n\n- AC1 – PASS\n\nPlease pay attention: found during the test, outside the acceptance criteria \(it does not block this story\):\n- The page says one thing\n\nCould you/);
  assert.equal(localTime(Date.UTC(2026, 6, 1, 12, 0), "UTC"), "2026-07-01 12:00 UTC");
});

test("draftCode: any change to the key, the text, a file's name or its bytes gives another code", () => {
  const root = mkdtempSync(join(tmpdir(), "jira-draft-"));
  const f = join(root, "r.html");
  writeFileSync(f, "<html>1</html>");
  const files = [{ path: f, name: "a.html" }];
  const c = draftCode("PRJ-1", "text", files);
  assert.match(c, /^[0-9a-f]{10}$/);
  assert.equal(draftCode("PRJ-1", "text", files), c);
  assert.notEqual(draftCode("PRJ-2", "text", files), c);
  assert.notEqual(draftCode("PRJ-1", "text.", files), c);
  assert.notEqual(draftCode("PRJ-1", "text", [{ path: f, name: "b.html" }]), c);
  writeFileSync(f, "<html>2</html>");
  assert.notEqual(draftCode("PRJ-1", "text", files), c);
});

test("textToAdf: @Display Name is a mention only for a person it was given; bold around it is kept", () => {
  const people = [{ displayName: "Ann Lee", accountId: "a1" }, { displayName: "Ann Lee Smith", accountId: "a2" }, { displayName: "Bo", accountId: "b" }];
  const text = "@Ann Lee Smith could you review? **Thanks @Ann Lee** and @Nobody Here.";
  const m = mentionsIn(text, people);
  assert.deepEqual(m, { "Ann Lee Smith": "a2", "Ann Lee": "a1" });
  const p = textToAdf(text, m).content[0].content;
  assert.deepEqual(p[0], { type: "mention", attrs: { id: "a2", text: "@Ann Lee Smith" } });
  assert.deepEqual(p[1], { type: "text", text: " could you review? " });
  assert.deepEqual(p[2], { type: "text", text: "Thanks ", marks: [{ type: "strong" }] });
  assert.deepEqual(p[3], { type: "mention", attrs: { id: "a1", text: "@Ann Lee" } });
  assert.deepEqual(p[4], { type: "text", text: " and @Nobody Here." });
  // without the list nothing is a mention: the text goes as it was read
  assert.deepEqual(textToAdf("@Ann Lee hi").content[0].content, [{ type: "text", text: "@Ann Lee hi" }]);
});

// ── the review of 2026-12-12 ────────────────────────────────────────

test("jiraConfig: a credentials file inside the checkout is refused, also through a link; \"none\" says there is no criteria field", () => {
  const root = mkdtempSync(join(tmpdir(), "jira-cfg-in-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  const inside = join(repo, "scripts", "jira.env");
  writeFileSync(inside, "JIRA_EMAIL=a@b.c\nJIRA_API_TOKEN=t\n");
  chmodSync(inside, 0o600);
  assert.throws(() => jiraConfig(engagement(root, inside), {}, root, repo), /inside this repository \(scripts\/jira\.env\)/);
  const link = join(root, "link.env");
  symlinkSync(inside, link);
  assert.throws(() => jiraConfig(engagement(root, link), {}, root, repo), /inside this repository/);
  const outside = join(root, "jira.env");
  writeFileSync(outside, "JIRA_EMAIL=a@b.c\nJIRA_API_TOKEN=t\n");
  chmodSync(outside, 0o600);
  assert.equal(jiraConfig(engagement(root, outside), {}, root, repo).email, "a@b.c");
  // a name that begins with two dots is a file of the checkout, not a parent path
  const dotted = join(repo, "..jira.env");
  writeFileSync(dotted, "JIRA_EMAIL=a@b.c\nJIRA_API_TOKEN=t\n");
  chmodSync(dotted, 0o600);
  assert.throws(() => jiraConfig(engagement(root, dotted), {}, root, repo), /inside this repository \(\.\.jira\.env\)/);
  const f = join(root, "none.json");
  writeFileSync(f, JSON.stringify({ jira: { site: "https://x.atlassian.net", project: "PRJ", credentials: outside, acceptance: "none" } }));
  assert.equal(jiraConfig(f, {}, root, repo).acceptance, null);
  writeFileSync(join(root, "e3.json"), "{}");
  assert.throws(() => jiraConfig(join(root, "e3.json")), /project\/jira\/README\.md/);
});

test("Jira: an error body that repeats the e-mail, the token or the Authorization value is printed without them", async () => {
  const basic = Buffer.from("a@b.c:SECRET-TOKEN").toString("base64");
  const jira = new Jira(CFG, fakeFetch([[/_edge/, { body: { cloudId: "c" } }], [/myself/, { status: 400, body: { echo: `user a@b.c token SECRET-TOKEN header Basic ${basic}` } }]]));
  const clean = (e) => !e.message.includes("SECRET-TOKEN") && !e.message.includes("a@b.c") && !e.message.includes(basic) && e.message.includes("[redacted]");
  await assert.rejects(jira.get("/myself"), (e) => /Jira answered 400/.test(e.message) && clean(e));
  // a 200 whose body is not JSON: the parser's own message repeats the body
  const notJson = async (url) => (/_edge/.test(url) ? { ok: true, status: 200, json: async () => ({ cloudId: "c" }) } : { ok: true, status: 200, json: async () => { throw new SyntaxError(`Unexpected token in "proxy says a@b.c SECRET-TOKEN"`); } });
  await assert.rejects(new Jira(CFG, notJson).get("/myself"), (e) => /answered 200 to GET \/myself with a body that is not JSON/.test(e.message) && clean(e));
  // the transport itself fails and its message holds the header
  const broken = async (url) => { if (/_edge/.test(url)) return { ok: true, status: 200, json: async () => ({ cloudId: "c" }) }; throw new Error(`socket closed; sent Authorization: Basic ${basic} for a@b.c`); };
  await assert.rejects(new Jira(CFG, broken).get("/myself"), (e) => /GET \/myself did not reach Jira/.test(e.message) && clean(e));
});

test("Jira: a 200 that is not a whole answer is an error, never the end of the list", async () => {
  const gate = [/_edge/, { body: { cloudId: "c" } }];
  // a later search page with no list of issues
  const cut = new Jira(CFG, fakeFetch([gate, [/search\/jql.*nextPageToken=t2/, { body: {} }], [/search\/jql/, { body: { issues: [{ key: "PRJ-1" }], nextPageToken: "t2" } }]]));
  await assert.rejects(cut.search("project = PRJ", ["summary"]), /no list of issues on a later page/);
  // "not the last page" and no token to go on
  const noToken = new Jira(CFG, fakeFetch([gate, [/search\/jql/, { body: { issues: [{ key: "PRJ-1" }], isLast: false } }]]));
  await assert.rejects(noToken.search("project = PRJ", ["summary"]), /not the last page and gave no token/);
  // comments: an empty page while the total promises more
  const short = new Jira(CFG, fakeFetch([gate, [/comment.*startAt=1/, { body: { comments: [], total: 3 } }], [/comment/, { body: { comments: [{ id: "1" }], total: 3 } }]]));
  await assert.rejects(short.comments("PRJ-1"), /1 of the 3 comments of PRJ-1 and then an empty page/);
  const noTotal = new Jira(CFG, fakeFetch([gate, [/comment/, { body: { comments: [] } }]]));
  await assert.rejects(noTotal.comments("PRJ-1"), /no list or no total/);
  const whole = new Jira(CFG, fakeFetch([gate, [/comment.*startAt=1/, { body: { comments: [{ id: "2" }], total: 2 } }], [/comment/, { body: { comments: [{ id: "1" }], total: 2 } }]]));
  assert.deepEqual((await whole.comments("PRJ-1")).map((c) => c.id), ["1", "2"]);
});

test("pullIssues: no acceptance criteria field under the configured name is an error; \"none\" in the engagement is a choice", async () => {
  const routes = [[/_edge/, { body: { cloudId: "c" } }], [/\/field$/, { body: [{ id: "customfield_1", name: "Something Else" }] }], [/search\/jql/, { body: { issues: [{ key: "PRJ-1", fields: { summary: "S", status: { name: "Open" } } }] } }]];
  await assert.rejects(pullIssues(new Jira(CFG, fakeFetch(routes))), /no field named "Acceptance Criteria".*nothing was written/);
  const r = await pullIssues(new Jira({ ...CFG, acceptance: null }, fakeFetch(routes)));
  assert.equal(r.acceptanceId, null);
  assert.equal(r.issues.length, 1);
  // a record with a key and no fields is not an issue to build a story from
  const bare = (issue) => [[/_edge/, { body: { cloudId: "c" } }], [/\/field$/, { body: [{ id: "cf", name: "Acceptance Criteria" }] }], [/search\/jql/, { body: { issues: [issue] } }]];
  await assert.rejects(pullIssues(new Jira(CFG, fakeFetch(bare({ key: "PRJ-1" })))), /PRJ-1 without its fields/);
  await assert.rejects(pullIssues(new Jira(CFG, fakeFetch(bare({ key: "OTHER-9", fields: { summary: "S", status: { name: "Open" } } })))), /not an issue of PRJ/);
});

test("draftCode: the Jira site is part of the code, and a file that carries its bytes is hashed from them", () => {
  const root = mkdtempSync(join(tmpdir(), "jira-site-"));
  const f = join(root, "r.html");
  writeFileSync(f, "one");
  const files = [{ path: f, name: "a.html" }];
  const a = draftCode("PRJ-1", "text", files, { site: "https://a.atlassian.net" });
  assert.notEqual(draftCode("PRJ-1", "text", files, { site: "https://b.atlassian.net" }), a);
  // what `send` does: the bytes read once are the bytes hashed, whatever the file holds a moment later
  const held = [{ path: f, name: "a.html", bytes: Buffer.from("one") }];
  writeFileSync(f, "replaced after the yes");
  assert.equal(draftCode("PRJ-1", "text", held, { site: "https://a.atlassian.net" }), a);
  assert.notEqual(draftCode("PRJ-1", "text", files, { site: "https://a.atlassian.net" }), a);
});

test("checkAssign: the draft's assignee must still be a listed reviewer under that person's own account", () => {
  const client = mkdtempSync(join(tmpdir(), "jira-rev-"));
  writeFileSync(join(client, "jira-reviewers.json"), JSON.stringify({ reviewers: ["Ann Lee"] }));
  const people = [{ displayName: "Ann Lee", accountId: "a1" }, { displayName: "Out Sider", accountId: "o9" }];
  assert.doesNotThrow(() => checkAssign(null, people, client, "PRJ-1"));
  assert.doesNotThrow(() => checkAssign({ name: "Ann Lee", accountId: "a1" }, people, client, "PRJ-1"));
  assert.throws(() => checkAssign({ name: "Out Sider", accountId: "o9" }, people, client, "PRJ-1"), /only to a reviewer named/);
  assert.throws(() => checkAssign({ name: "Ann Lee", accountId: "o9" }, people, client, "PRJ-1"), /an account that is not that person's/);
  writeFileSync(join(client, "jira-reviewers.json"), JSON.stringify({ reviewers: [] }));
  assert.throws(() => checkAssign({ name: "Ann Lee", accountId: "a1" }, people, client, "PRJ-1"), /only to a reviewer named/);
});

test("smallVideo: a conversion that fails leaves no copy behind, so the next draft does not take a cut-off file for the finished one", () => {
  const root = mkdtempSync(join(tmpdir(), "jira-video-"));
  const src = join(root, "v.webm");
  writeFileSync(src, "recorded");
  const out = join(root, "v.mp4");
  const file = { path: src, name: "PRJ-1-x-video.webm", size: 8 };
  // ffmpeg writes a part of the file and ends badly
  const failing = (_cmd, args) => (writeFileSync(args[args.length - 1], "half"), { status: 1 });
  assert.equal(smallVideo(file, out, failing).path, src);
  assert.equal(existsSync(out), false);
  assert.deepEqual(readdirSync(root), ["v.webm"]);
  // a cut-off copy left under the final name by an older version is not trusted either once the source is newer
  let calls = 0;
  const working = (_cmd, args) => (calls++, writeFileSync(args[args.length - 1], "converted"), { status: 0 });
  const done = smallVideo(file, out, working);
  assert.equal(done.path, out);
  assert.equal(done.name, "PRJ-1-x-video.mp4");
  assert.equal(smallVideo(file, out, working).path, out);
  assert.equal(calls, 1, "the finished copy is reused");
  // a copy with no mark of a finished conversion (cut off by an older version, yet newer than its source) is made again
  const root2 = mkdtempSync(join(tmpdir(), "jira-video-old-"));
  const src2 = join(root2, "v.webm");
  writeFileSync(src2, "recorded");
  const out2 = join(root2, "v.mp4");
  writeFileSync(out2, "half, from before");
  let again = 0;
  const redo = (_cmd, args) => (again++, writeFileSync(args[args.length - 1], "converted"), { status: 0 });
  assert.equal(smallVideo({ path: src2, name: "PRJ-1-x-video.webm", size: 8 }, out2, redo).size, 9);
  assert.equal(again, 1);
});
