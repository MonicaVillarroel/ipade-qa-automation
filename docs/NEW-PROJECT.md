# A new project: from a clone of the template to the first proven story

For a person who has never seen this tool, working with Claude Code, and for Claude in that chat. It
goes from a clone of the template to a first proven story test. The short way through parts A and B is
to say "set me up" to Claude: [`SETUP-WITH-CLAUDE.md`](SETUP-WITH-CLAUDE.md) is the same road written as
a runbook for Claude. This page is the full version, with the reasons. Each step says who does it (**You** = the
person, **Claude**), what to type, what must come out, and what to do when it does not.

Honest state, 9 December 2026: the tool was built and used on one client. Part A (steps 1 to 4) was
rehearsed on macOS in a clone of the template with a made-up client name. Parts B and C are taken from
the tool's code and from what was done on that one client; **they have not yet been rehearsed end to end
on a second client's org**. The first person to do it should have Claude write down every place this
page was wrong or silent, and correct the page.

Read beside this page: [`../README.md`](../README.md) (what the tool is),
[`../ONBOARDING.md`](../ONBOARDING.md) (installing the prerequisites, in detail),
[`BOUNDARY.md`](BOUNDARY.md) (which paths are the tool and which are the client),
[`HOW-IT-WORKS.md`](HOW-IT-WORKS.md) (every configuration point).

## What you need before starting

| Thing | Why | Who provides it |
|---|---|---|
| A Mac or Linux machine (Windows is prepared, not verified) with git | the tool runs locally; git is the one thing set-up cannot install | You |
| Node.js 24 and npm, the Salesforce CLI, the test browser | **provided by step 1b** (`bash setup.sh`): nothing to install by hand first | the set-up command |
| Claude Code, opened in the project folder | Claude does the reading, walking, writing and judging | You |
| A Salesforce **sandbox** of the client with Revenue Cloud, and your own user in it | the org under test; never production | the client's admin |
| That user being a System Administrator, or holding the rights below | to read automation (flows, rules, Apex) and to delete test records | the client's admin |
| Access to the client's stories (Jira export or pages) and design documents, and an answer to "where are they kept?": a folder on this machine, or none (then each story's text is saved into the repository) | expectations and their owners; the answer goes into `engagement.json` (step 2) | the project |
| An answer to: "may this sandbox hold test records, and who agreed?" | the write gate needs a person's reason | the engagement owner |
| An answer to: "which buttons in this org notify people or call other systems, and do those systems have a sandbox of their own?" | approvals and orders are pressed in a test org; a callout that reaches a live system must be known before it is made | the delivery team |
| A private GitHub repository for this client | one client, one repository | You |

Rights the running user needs: read on setup objects through the Tooling API (flows, validation rules,
Apex), create and edit on what the scenarios create, and **delete on every kind of record a test
makes**. An org can block a delete by its own trigger even for an administrator; step 9 finds that out.

## Part A. The repository

### 1. Start from the template (You, with Claude)

```bash
git clone <the template's address> ~/Projects/ih_rlm_qa_<client>
cd ~/Projects/ih_rlm_qa_<client>
git remote rename origin template      # the template is where the tool came from, not where this project goes
git remote add origin <this client's own private repository>      # when it exists; nothing is pushed yet
```

The template's history holds no client. From here on the project develops on its own; a newer template
is taken by hand, rarely ([`HOW-IT-WORKS.md`](HOW-IT-WORKS.md) section 8).

What the clone holds: the tool (`kit/`, `base/`, `scripts/`, the documents), an example client
`custom/template-client/` with a placeholder org config that cannot connect, an empty `tests/`, sample
actions under `custom/_examples/`, and `template/` (what an export of the next template reads).

### 1b. The machine, before any npm command (You, or Claude)

The clone needs only a shell and git for this step; it provides Node and npm for every later one.

```bash
bash setup.sh --check            # what this machine has and lacks; installs nothing. Windows: setup.cmd --check
bash setup.sh --install-only     # lists what is missing and installs it on one yes; starts nothing
```

It installs only what is missing: Node 24 into `.node-runtime/` of this folder (when the machine has none
new enough), the project's packages, the Salesforce CLI into `.sf-cli/` (when no `sf` answers), and the
test browser into Playwright's cache in your user folder. No administrator password. When Node went into
`.node-runtime/`, a plain `npm` is not on your PATH: start every command below as `bash tool.sh <script>`
(`tool.cmd <script>` on Windows), which is `npm run <script>` with the project's own tools in front.

```bash
npm run hooks:install
npm run setup:state              # where set-up stands and what is next; run it whenever you are unsure
```

### 2. Make the client's side from the example (Claude)

Read [`../custom/README.md`](../custom/README.md) first: the tour of a client's folder, with a worked
example of a filled one beside it (`custom/_examples/filled-client/`).

```bash
npm run client:new -- <client> [--org-alias <client>-<sandbox>] [--login-url https://test.salesforce.com] [--project <folder of the stories>] [--prefix T<XX>] [--marker <word>]
```

One command: it renames `custom/template-client/` to `custom/<client>/`, writes the values into
`engagement.json` and `policy/naming.ts`, points `tsconfig.json` at the client, empties `.push-target`,
records `kit-deps.json` again and regenerates `docs/STRUCTURE.md`. Everything is worked out before the
first change: it refuses, with nothing changed, an unsafe name, a name the template uses, an alias the
later `org:add` would refuse, uncommitted changes, an existing client, and a name that already stands in
the tool's own files (then `--marker <word>` gives the boundary check a more particular word). A failure
after the first change is undone. It commits nothing and touches no org (`scripts/client-new.mjs`). Exit
code 3 means the client exists and the generated files are still to make (`npm run maps:refresh`). What it
leaves, and what each file is:

```text
custom/<client>/
  org/example-sandbox.json  the placeholder; deleted in step 6, when the first real org config exists
  org/example.json          the annotated template of an org config: every field explained; never loaded
  engagement.json           edited below
  actions/index.ts          empty: actions are written from walks of this client's org
  policy/naming.ts          the prefix of test records
  index.ts                  the composition root: the engine's ports
  scenarios/index.ts        the fixed quote flow's two scenarios, with nothing of a client in them
  steps/custom-example.ts   the shape of a client's own step (a stub)
  kit-deps.json             what every test stands on (recorded; recorded again below)
  project/stories/<key>/    only when the stories are kept nowhere else (see below)
tests/                      empty; the first `npm run test:new` fills it
```

`custom/<client>/engagement.json`, after the command and your additions to `clientWords`:

```json
{
  "defaultOrg": "example-sandbox",
  "clientWords": ["<client>", "<the org's field prefix>", "<the tracker's key>", "<the test-record prefix>"],
  "project": {
    "path": "~/Projects/<client>-analysis",
    "stories": "stories/{key}",
    "notes": "Meetings are in meetings/, decisions in decisions.md; search for the feature's own words."
  }
}
```

`defaultOrg` becomes the real org's name in step 6. A `"smokeTest"` key is added in step 10, once that
test exists.

`clientWords` are matched without regard to case against every tracked file of `kit/`, `base/` and
`scripts/` by `npm test`. Choose words that cannot appear in ordinary code: the client's name, the
namespace or prefix of its custom fields, its tracker's project key, the prefix of its test records.
The same words keep the client out of the next template when one is exported from this project.

`project` says where the project's knowledge is: the stories, the design the expected values come from,
decisions, meeting notes. `path` is absolute, `~/…`, or relative to the repository root; `stories` is
where one story's folder is inside it (`{key}` is the story's key; `stories/{key}` when left out);
`notes` is free words for the reader. Write it only from the person's answer. When the project keeps its
stories nowhere on this machine, leave `project` out and keep them in the repository instead:
`custom/<client>/project/stories/<key>/story.md` (the text and acceptance criteria word for word, the date
taken and from where), optional `design/` and `decisions.md`. `npm run test:project` shows which one the
tool reads.

**The Jira export is the shared fallback.** `custom/<client>/project/jira/` holds exports of the project's
issues (CSV, all fields; the files stay out of git, the folder's `README.md` is in it). `npm run jira -- take`
copies the newest export from your Downloads folder under a dated name and never writes over one that is
there; `npm run jira -- <KEY>` prints one story from the newest export, `--list` all of them, `--diff` what
changed since the export before. `npm run test:project -- <KEY>` falls back to it when the story has no
folder, so a colleague without the knowledge folder still gets the story's text. An export is a snapshot:
its date is said with everything read from it. A file that is not a whole export (a damaged row, text after a
closing quote, a column that must stand once and stands twice) is refused, and nothing is taken from it.

`custom/<client>/policy/naming.ts` holds the prefix (`--prefix` takes one to five letters or digits; it
marks a record as made by a test, and shorter is better: downstream systems cap name lengths):

```ts
export const naming = namingPolicy("T<XX>");
```

Personas, scope and the client's own settings objects are optional ports and are added to
`custom/<client>/index.ts` when a test needs them; `base/rlm-contracts/src/ports/policies.ts` documents
each, and [`HOW-IT-WORKS.md`](HOW-IT-WORKS.md) section 4 lists them with their defaults.

### 3. Point the tool at the client (Claude)

- `tsconfig.json`: `"@actions/*": ["custom/<client>/actions/*"]` (done by `client:new`).
- `.push-target`: this repository's own remote, one line, when it exists. `client:new` left the file
  with no destination, so the pre-push hook refuses every push until a person adds the line.
- `README.md`: the title and a sentence naming the client.
- `CLAUDE.md`: keep the sections **First time on this machine**, **How a test task is done** and **What
  a finished test task hands over** as they are. Add for this client: the first paragraph, the client's
  folder in **Where things are**, a section **Related folders** (where the stories and meeting notes are;
  their location itself is `project` in `engagement.json`), a section **Orgs** (alias, Id, use, whether
  writes are allowed), the test-record prefix, the org config's path in **Commands**. Decisions of this
  project's owner that change a rule are written into the rule with their date.
- `SPEC.md`: it ships with its section headings and no facts. Every fact entered from now on carries its
  source and the date it was checked.

### 4. Check offline (You, or Claude)

```bash
npm run doctor                 # every line ✓, except "no authenticated org" on a machine with no sign-in yet
npm run verify                 # type-check, dependency rules, unit tests, structure map
```

Only when `client:new` ended with exit code 3 ("still to run"), first:

```bash
npm run maps:refresh           # the dependency record, the test index, the structure map
```

The structure map and the boundary check read the files git tracks: `git add` a new file of yours before
`npm run maps:refresh` and `verify`.

`verify` must end with no failure (in the template as shipped: 2443 tests pass, 1 is skipped: the guard
that compares proofs, which has no proven test yet). If the boundary test fails, it lists the file and
line that carries a client word: one of your `clientWords` is too common. If only the structure map
or the dependency-map guard fails, run `npm run maps:refresh` and `verify` again.

Then the first commit, locally. Nothing is pushed until you say so.

## Part B. The org

### 5. Sign in once (You)

```bash
npm run org:login -- <client>-<sandbox> --instance-url https://test.salesforce.com
npm run org:whoami -- <client>-<sandbox>       # username, address, org Id, status: no token is printed
```

`org:login` is `sf org login web` (the browser opens; you sign in there) with the CLI's own output kept
off the screen. Do not use `sf org display` to look at the result: it prints the access token. For a My
Domain sandbox use its own login address. If the tab does not appear, add `--browser chrome`. Never sign in again while tests run on that org: signing in
re-points the alias a running test reads its token through.

### 6. Let the tool describe the org (Claude runs, You watch)

```bash
npm run org:add -- <client> --alias <client>-<sandbox>
npm run doctor  -- custom/<client>/org/<client>-<sandbox>.json
```

`org:add` reads the org (name, instance, `IsSandbox`, type, trial expiry, the API version it serves) and
writes `custom/<client>/org/<alias>.json` (the API version is read and deliberately not written: the
connection discovers it each time; your own username goes to the ignored `local/identity/<alias>.json`).
It never writes a secret and never allows writes. If it says the org looks like production, stop: this
tool does not create anything there.

`org:add` prints `IsSandbox`. **This tool is set up for sandboxes.** `IsSandbox false` with a trial expiry
in the future is a trial or demo org: a separate class, in which nothing is created unless a person adds
`nonSandboxTrial` to the config (step 8); never call it a sandbox. `IsSandbox false` with no trial expiry
in the future looks like production: stop, delete the config it wrote, do not go on.

Then one command puts the real org in the placeholder's place (it deletes `org/example-sandbox.json`, sets
`defaultOrg`, generates the dependency record and the maps again; safe to run again):

```bash
npm run client:org -- <client>-<sandbox>
npm run verify
```

`custom/<client>/org/example.json` stays: it explains every field of an org config and is never loaded.

### 7. Read the org before deciding anything (Claude)

Read-only, and written into `SPEC.md` with the query as the source:

- the Lightning apps and which one sellers use (`AppDefinition`; the address of the app is
  `/lightning/app/<namespace>__<DeveloperName>`, `c__…` for a local app). Put it into the org's config
  as `"lightningApp"`: without it a run lands in whichever app that user used last;
- how a seller really creates a quote in this org: the standard New buttons, or the client's own wizard
  or tab (Tooling `CustomTab`, the app's navigation). This decides the first action;
- the price books, currencies and catalogs;
- the automation on Account, Opportunity, Quote and QuoteLineItem: flows, validation rules, triggers
  (queries in [`../kit/PLAYBOOK.md`](../kit/PLAYBOOK.md) section 2);
- session settings (timeout), and whether administrators can log in as any user (needed for personas);
- **what reaches people or other systems**: approval processes and their queues with mail addresses,
  email alerts, named credentials and callouts on order submit, and whether the sandbox sends email at all
  (Setup → Deliverability; an API cannot read it). List them in `SPEC.md`: a test presses these buttons,
  and this list is how everyone knows what a run files or sends.

### 8. Allow writes, with a person's reason (You)

Open `custom/<client>/org/<alias>.json` and add, in your own words:

```json
"writesAllowed": true,
"writesAllowedReason": "QA sandbox of <client>; creating and deleting test records agreed with <who> on <date>.",
"clientFacing": true
```

Claude does not write this sentence. `clientFacing` is true when the client looks into this org. The gate
passes a **sandbox** (`IsSandbox` true, read from the org before every write). For a trial or demo org a
person must also add `"nonSandboxTrial": { "allowed": true, "reason": "…" }`, and the org's trial expiry
must be in the future; an org that is neither gets no test records, whatever the config says.

### 9. Prove the safety chain on one record (Claude runs, You watch)

```bash
npm run auth:verify  -- custom/<client>/org/<alias>.json
npm run write:verify -- custom/<client>/org/<alias>.json --dry-run
npm run write:verify -- custom/<client>/org/<alias>.json
```

`write:verify` checks before creating anything that the user can delete the standard objects of a quote
(a fixed list, `STANDARD_CLEANUP_OBJECTS` in `base/rlm-runtime/src/cleanup.ts`: Account, Opportunity, Quote, its lines, Order and what hangs under them) and names any trigger that
runs before a delete on them; then it creates one Account, shows the ledger held its Id, deletes it by
that Id and measures what is left. It does not know the client's own objects or what a particular test
will create: the first walk of a test that makes other kinds of record is where their deletion is
first proven, so end that walk with `stop` and check by a query that nothing is left. If it says the user cannot delete
something, get that right from the client's admin first. Do not work around it.

### 10. First runs: the two examples (Claude)

```bash
npm run ui:install                           # the browser, once
npm run discover -- custom/<client>/org/<alias>.json   # the capture: read-only, a few minutes
npm run org:find -- quote                    # what the capture holds about a word; no org call
npm run test:list
npm run test:run -- example-org-check        # read-only: queries, checks, a report
npm run test:run -- example-story --headed   # the screen: sign-in, captions, video, screenshots
npm run launch -- custom/<client>/org/<alias>.json    # the dashboard on 127.0.0.1:4331, Run Tests page
```

`example-story` only looks, yet it needs step 8 done: every test that works through the screen passes the
write gate before its first act, whatever it declares, because a page can save. `example-org-check` is
read-only and runs before step 8 too.

What the examples assume: the org's interface language is English (they find the App Launcher, its
search box and "Accounts" by their English labels), the standard Lightning navigation, and at least one
account the user can read. Without a readable account the second criterion of `example-story` is
reported as not tested, which is the right outcome and not a fault.

Open both reports. What must be true: the header names the org and you as the user; a status badge of
a finding jumps to its step; "What the org answered" holds the queries. In the report of
`example-story` (the read-only example opens no browser and has no video) the video plays and can be
scrolled. If the browser lands on a login page, the token expired: step 5 again.

From then on, after a change to `kit/`, `npm run test:smoke` runs both examples in one go (and says that only
the read-only half of the kit was checked). Once the first action that creates a record on screen exists, add
the client's writing smoke test: a scenario test of about two minutes that creates a record through that
action and lets the cleanup delete it (for example `tests/scenario/kit-smoke/`), and name it as
`"smokeTest"` in `engagement.json`. The smoke command then also runs it to its end and once stopped with
SIGTERM, which checks the writing, the cleanup and the stop.

### 11. Measure before running in parallel (Claude, later)

`caps.sessions` is absent, so one session at a time. That is the right start (a proof with `--parallel`
needs two free slots, so it waits for this too). To raise it, measure as
[`../kit/PLAYBOOK.md`](../kit/PLAYBOOK.md) section 12 describes, and record the date and the runs in a
`$capsSessions` note beside the number.

## Part C. The first story

### 12. Give the task (You)

Tell Claude where the story is and write one sentence:

> test story ABC-12

Everything else holds without being said: `CLAUDE.md` carries the rules.

### 13. What Claude does, and what you will see

| Claude | You see |
|---|---|
| `npm run test:project -- ABC-12` to find the story; reads it, its siblings, the design, earlier notes | nothing yet, unless the story is not found: then **a question** (where it is, or paste its text) |
| reads the org around the story, read-only | nothing yet |
| `npm run test:new -- story ABC-12 "<title>"`, fills `test.json` (criteria word for word, `writes`) and lists the scenarios in `NOTES.md`. The new `NOTES.md` already asks the six questions of `CLAUDE.md` rule 3: the straight path, a refusal, the edges, a failure on the way, a control, regression. Each gets at least one scenario, or one line saying why it does not apply to this story; what a refusal or an edge is here is read in the org first (validation rules, flows, field limits), not guessed. The same file has "Cases from review" and "Versions" | **the first message**: the list of scenarios under the six questions, the variants, what is out. Correct it if it is wrong; Claude goes on without waiting. A list that stops at the straight path is not finished |
| walks every scenario in a live session, one act at a time | a browser working, if you watch; `npm run test:slots` shows the session |
| writes the first action(s) for this org's pages, with notes (`custom/_examples/sample-actions/` holds examples from another org to start from; each is walked here first) | new files under `custom/<client>/actions/` |
| writes `run.ts` from the walk, runs it once, judges | a report folder |
| asks before anything that changes the org itself | **a question you must answer** |
| proves the script: two replays (`npm run test:prove`; with `--parallel` at the same time, when the org's cap allows two) | "proven" in `npm run test:list` |
| confirms by a query that nothing of the run is left | a number in the closing message |
| closes | **the closing message**: verdict per criterion, findings with their proof, bugs outside the criteria, what was not tested and why, what was left in the org |

The first story of a client takes much longer than the next ones: the pages are learned and the first
actions are written. On the client this tool was built on, the first story took two days with the tool
being built under it; later stories took between forty minutes and two and a half hours each.

### 14. What you do with the result

Open `report.html` from the run's folder (or the dashboard's **Report** button; **⬇ Report** downloads
one `.html` to send or attach). Read the criteria and the findings; press a badge to see the proof. You
decide what is a bug and what goes to Jira. If Claude judged something wrongly, say so in the chat: the
script becomes a new version, is proven again, and the reason goes into the test's notes.

From then on the test is run without Claude: `npm run test:run -- ABC-12`, or the dashboard.

## When something goes wrong

| You see | Meaning | Do |
|---|---|---|
| `no engagement: custom/<client>/org/ does not exist` | step 2 is not done, or the folder has no `org/` | make it |
| `several engagements under custom/` | two client folders with `org/` | one client per repository; or `QA_ENGAGEMENT=<name>` |
| `no default org` | `engagement.json` has no `defaultOrg` and there are several org configs | add it |
| `project knowledge: NOTHING IS CONFIGURED` or `MISSING on this machine` | no `project` in `engagement.json` and no `custom/<client>/project/`, or the folder named is not here | the command's own lines: ask where the stories are, then step 2 |
| the boundary test lists a file | a client word in `kit/`, `base/` or `scripts/` | move the line to `custom/<client>/` or `tests/`, or word it without the client; if the word is an ordinary one the tool itself uses, choose a more particular word for `clientWords` |
| `write gate refused: …` | step 8 not done, or the org looks like production | step 8; never production |
| `org … already has N session(s)` with `--wait` given | the run joined the queue | `npm run test:queue` shows it; it starts when a slot is free |
| `no recorded dependency map` / the dependency-map guard fails in `npm test` | the client folder was renamed, or tool files changed on purpose | `npm run maps:refresh` |
| `REFUSED — this user cannot delete: …` | a missing right, or a trigger blocks the delete | the client's admin grants it |
| a login page instead of the org | the CLI's sign-in expired or was revoked | step 5 |
| `npm` or `sf` "not found" after set-up | Node lives only in `.node-runtime/` | `bash tool.sh <script>` (`tool.cmd` on Windows) |
| set-up was interrupted and you do not know where | any | `npm run setup:state` names the state and the next command |
| `org … already has N session(s) at work and its cap is N` | every slot is taken | `npm run test:slots`; wait |
| "Check your Internet connection" on a page that was loading | the org answered 401 for a moment (a Login As elsewhere) or the network changed | the run retries once; if it stopped, run again and look at the audit trail for that second |
| `RUN STOPPED at step N` | a step of the tool or the page failed | not a result; run again; twice at the same place → look into the step |
| `not proven: …` | the replays disagreed, a step failed, an undeclared write, or code changed during the proof | the line says which |
| records left after a run | the run was cut off, or `--keep` | `npm run cleanup -- <org.json>` lists; `--run <runId>` deletes by ledger |

## For Claude: what to ask the person, and what never to decide alone

Ask once, at the start, and write the answers into `SPEC.md` with the date:

1. The client's short name, the sandbox's alias, and whether it may hold test records (who agreed).
2. Where the stories, designs and meeting notes are kept on this machine. A folder: write it into
   `custom/<client>/engagement.json` as `"project"` (step 2) and check it with `npm run test:project`.
   None: leave `project` out; each story's text is saved under `custom/<client>/project/stories/<key>/`
   when its task starts (from the tracker through a connector, or pasted by the person).
3. Which user to run as (their own admin user by default), and whether QA personas exist.
4. Which buttons or statuses in this org notify people or call other systems.
5. The prefix for test records, if the team has one.

Never decide alone: allowing writes on an org; changing the
org's configuration or a record to reach an expected state; deleting records that are not in the run's
ledger; a push. Everything else: go on, decide, and say what was decided.
