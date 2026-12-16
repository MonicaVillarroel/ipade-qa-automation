# How a story gets tested: who does what

One story goes through thirteen steps. Three kinds of worker take part:

- **A human** (the QA engineer) gives the task and makes the decisions.
- **Claude** (the AI model in a chat) reads, thinks, judges and writes.
- **The tool** (the test kit in this repository) drives the browser, records, runs and reports. It needs no model.

"Claude through the tool" means Claude decides each act and the tool performs it in the org and records it.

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

## What each one is good for

| Worker | Does | Does not |
|---|---|---|
| Human | sets the task, owns every decision, approves anything that reaches other people | click through the org by hand |
| Claude | understands the story, finds the owner of each expectation, explores the org, writes the script, judges the results | run the regression; a proven test needs no model |
| The tool | signs in, clicks and types like a user, records every act on video, keeps the org's answers, counts records and removes them, repeats a test exactly | decide what a result means |

## What a story costs

The first story of a client takes much longer than the next ones: the pages of the org are learned and
the first actions are written. After its proof a story costs only its run: the finished test is replayed
from the command line or the dashboard with no model. A proof is that run twice; the two replays may run
at the same time when the org's session cap allows two, so a proof takes the time of one run.

A verdict that is not green is a result, not a failure of the tool: each one names what the org did against
what the story expects, with a screenshot or the org's own answer. A human reviews it and decides what is a bug.

## What else there is beside stories

- **A capture of the org** (fields, rules, flows, the catalog, prices), refreshed in a few minutes,
  read-only (`npm run discover`). Claude reads it before a story (`npm run org:find`) instead of querying
  the org from scratch each time.
- **Scenarios**: a business process end to end on screen, or one scenario that takes the inputs you choose
  and is run and judged with no new script.
- **A dashboard** (`npm run launch`) lists every test with its last verdict, starts tests, shows who is at
  work in the org and the queue, and keeps the history of runs with their reports.
- **Several chats at once.** Each walk, run and proof takes a slot on the org; the cap is measured per org
  and kept in its config.

The rules of a test task are in [`../CLAUDE.md`](../CLAUDE.md); how everything is arranged and configured
is in [`HOW-IT-WORKS.md`](HOW-IT-WORKS.md).
