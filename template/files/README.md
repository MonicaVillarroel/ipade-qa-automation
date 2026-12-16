# RLM QA tool: the template

A QA tool for **Salesforce Revenue Cloud**. A person gives Claude a task in one sentence ("test story
ABC-12"). Claude goes through the scenario in the org itself, on screen, in a recorded session. From that
walk it writes a test script. The script is replayed twice with no model in the loop, and from then on it
is a regression test anyone can run from the command line or the dashboard.

## How it works

Three kinds of worker take part in one story:

- **A human** (the QA engineer) gives the task and makes the decisions.
- **Claude** (the AI model in a chat) reads, thinks, judges and writes.
- **The tool** (the test kit in this repository) drives the browser, records, runs and reports. It needs no model.

| # | Step | Who works | What comes out |
|---|---|---|---|
| 1 | Give the task, one sentence ("test story ABC-12") | Human | the task |
| 2 | Read the story, its text in the tracker, meetings and earlier notes | Claude | what is expected, and whose expectation it is |
| 3 | Read the org around the story, starting from the tool's saved capture of the org: records, flows, rules, settings (read-only) | Claude | how the org is built for this story |
| 4 | Write the list of scenarios and show it. The list answers six questions: the straight path, a refusal, the edges, a failure on the way, a control, regression (each with a scenario, or one line saying why it does not apply) | Claude | half a page in the test's `NOTES.md` |
| 5 | Walk every scenario by hand in the org, one act at a time | Claude through the tool | a video recording, a screenshot per act, a log of the walk, the first findings |
| 6 | Write the test script from the walk | Claude | `run.ts`, built from the tool's ready actions |
| 7 | Read the project again with the results and give each result its status | Claude | PASS, FAIL or INFO for every check and finding |
| 8 | Prove the script: two replays with no model that must agree (they may run at the same time) | The tool | the mark "proven", and the first report |
| 9 | Build the report: criteria, findings, steps, screenshots, the org's answers, the video | The tool | `report.html` and the video in the run's folder |
| 10 | Delete the test's records by their recorded Ids | The tool | an org with nothing left of the run |
| 11 | Confirm the clean-up by a query and write the closing message | Claude | the verdict per criterion, the bugs, what was not tested and why |
| 12 | Read the report and decide: a bug or not, what goes to the tracker, what to change | Human | decisions |
| 13 | Run the proven test again whenever needed (regression) | The tool | a fresh report, with no model and no chat |

"Claude through the tool" means Claude decides each act and the tool performs it in the org and records it.
What each worker is good for, what a story costs and what else there is beside stories:
[docs/TEST-PROCESS.md](docs/TEST-PROCESS.md).

This repository is the tool with no client in it. A client project starts as a copy of it and then
develops on its own: one client, one repository. The template is updated rarely, by exporting the tool
from a project again (`npm run template:export`, [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) section 8).

**Never used this before?** Read [docs/START-HERE.md](docs/START-HERE.md): five lines, and Claude does the rest.

## What you get from one test task

- a **video** of the whole process, with a box and a caption on every act;
- a **report** (`report.html`): the acceptance criteria with a status each, the findings, the steps with
  screenshots, the org's answers to every query;
- a **script** proven by two replays, which runs again whenever needed;
- an org with **nothing left** of the run: records are deleted by the Ids the run recorded.

Three statuses, everywhere: **PASS**, **FAIL** (the org really does not do what someone expects of it),
**INFO** (a fact the reader needs that is not a defect).

## What is in the box

| Folder | Side | What it is |
|---|---|---|
| `kit/` | tool | What a test script and a live session use: the run object, the runner, the prover, session slots. `kit/examples/` holds two bare tests. |
| `base/` | tool | The engine: connection to the org through the `sf` CLI, the browser session, the ledger of created records, the report, the dashboard. |
| `scripts/` | tool | Command-line entry points, `setup`, `doctor`, git hooks, contract tests, the template export. |
| `custom/template-client/` | client | The example client: a placeholder org config that cannot connect, the engine's ports at their defaults, no actions. A project renames it and fills it. |
| `tests/` | client | Empty. `npm run test:new` makes the first test. |
| `custom/_examples/` | examples | A worked example of a filled client with invented values, and nineteen actions learned on another Revenue Cloud org. Type-checked; never listed or run. `custom/README.md` is the tour. |
| `template/` | template | The files that exist only in the template, and the list of what an export takes. |

## The first commands

Git is the only thing the machine must have. Start by looking:

```bash
bash setup.sh --check     # what this machine has and lacks; installs nothing (Windows: setup.cmd --check)
```

When it names something missing (Node 24 included), install it; this asks once and then installs Node, the
packages and the Salesforce CLI into this folder, and the test browser into Playwright's cache in your user
folder:

```bash
bash setup.sh --install-only     # Windows: setup.cmd --install-only
```

Then, on a machine that has its own Node 24 (`node --version` answers):

```bash
npm ci                    # the dependencies, exactly as locked (already done when --install-only ran)
npm run hooks:install     # the checks before each commit and push
npm run doctor            # can this machine run a test? every failing check prints its fix
npm run verify            # type-check, dependency rules, unit tests, structure map: no org needed
```

On a machine whose Node was installed by `setup.sh`, Node lives only in this folder (`.node-runtime/`) and
`npm` is not on your PATH. Every command is then run through the runner, with the script's name in place of
`npm run <script>`:

```bash
bash tool.sh hooks:install     # Windows: tool.cmd hooks:install
bash tool.sh doctor
bash tool.sh verify
```

Then `npm run setup:state` says what is next: make the client's side (`npm run client:new -- <name>`) and
connect a sandbox: [docs/NEW-PROJECT.md](docs/NEW-PROJECT.md), or say
"set me up" to Claude Code in this folder ([docs/SETUP-WITH-CLAUDE.md](docs/SETUP-WITH-CLAUDE.md)).

## What to read

| You are | Read |
|---|---|
| new, and want it running | [docs/START-HERE.md](docs/START-HERE.md) |
| Claude, asked to set a machine up | [docs/SETUP-WITH-CLAUDE.md](docs/SETUP-WITH-CLAUDE.md) |
| starting a new client | [docs/NEW-PROJECT.md](docs/NEW-PROJECT.md) |
| asking how it is arranged and what is configured where | [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) |
| Claude, on any test task | [CLAUDE.md](CLAUDE.md), then [kit/README.md](kit/README.md) and [kit/PLAYBOOK.md](kit/PLAYBOOK.md) |
| installing by hand | [ONBOARDING.md](ONBOARDING.md) |
| changing the tool | [docs/BOUNDARY.md](docs/BOUNDARY.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/MODULE-MAP.md](docs/MODULE-MAP.md) |

## Safety

- Production is never used. The tool refuses to create anything in an org that looks like production.
- An org accepts test records only when its own facts say "not production" and a person has written a
  reason into its config. Records are deleted by the Id the run recorded, never by a name sweep.
- The tool writes no password or token into the project: every session uses the sign-in the `sf` CLI keeps
  on the machine. `npm run org:whoami` shows who is signed in without printing the token.
- An org that is not a sandbox gets no test records. A trial org is a separate class a person must allow
  by name in the config; production is never used.
- Nothing is pushed without the owner's yes. The pre-push hook refuses any remote not in `.push-target`.

Runs on macOS; Linux is claimed and unverified; Windows is prepared (`scripts\setup.cmd`) and not yet
verified on a Windows machine. There is no CI: `npm run verify` before a push is the check.
