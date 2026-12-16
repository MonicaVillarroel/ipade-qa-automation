# What the tool writes beside a client's files (EXAMPLE listing; nothing here is real data)

These folders appear under `custom/<client>/` as the tool works. **None is in git** (`.gitignore`): they hold
the client's catalog, prices, record Ids and each person's own sign-in. The names below are the tool's own;
the Ids are invented.

## A run: `reports/<runId>/`

One folder per run, named by the run's id (`20260203-113000-11aa22`: date, time, six characters).

| Entry | What it is |
|---|---|
| `report.html` | The report a person reads: the acceptance criteria with their status, the findings, the steps with screenshots, the org's answers. Self-contained; open it in a browser. |
| `report.json` | The same result as data: what the dashboard and `test:list` read for the last verdict. |
| `video/` | The recording of the browser, one file per browser session of the run. |
| `frames/` | The screenshots, numbered in the order they were taken, each named by its caption: `001-browse-catalogs-main-….png`. |
| `soql/` | Every query the run kept as evidence (`run.snap`), with the org's answer: the proof behind a check that no page shows. |
| `steps.jsonl` | The run's log, one line per event: step started, act, check, finding, record created. What a proof compares between its two replays. |
| `step-results.json`, `checks.json` | The steps and the checks with their status, for the report and for `test:confirm`. |
| `provenance.json` | What the run stood on: the commit, the script's hash, the org, the user, the parameters. |
| `published.json` | Written last: the run finished and its report is complete. A folder without it is a run that was cut off. |

A walk by hand (`npm run test:explore`) leaves the same kind of folder: its video and frames are what the
script is written from.

## The capture: `artifacts/<org>/`

One folder per capture, named like a run; `current` points at the one to read. Written by
`npm run discover`, read by `npm run org:find` with no call to the org.

| File of `current/` | What it holds |
|---|---|
| `catalog.json` | The configuration rows per axis: products, price books and their entries, selling models, attributes, promotions, the client's own settings objects. |
| `fields.json` | Every field of the objects in scope: label, type, picklist values, help text; and the fields the user cannot see. |
| `automation.json` | Validation rules with their formulas, flows, triggers, approval processes. |
| `probe.json` | Which objects exist in this org and which the user can read. |
| `scope.json` | Which part of the catalog was captured, and by which rule (all of it, or a sample, with the cap). |
| `meta.json` | When, by whom, on which API version, how long it took, and what could not be read. |
| `identity.json` | The org's Id and the user: a capture of one org is never read as another's. |
| `index.json` | The word index `org:find` searches. |

## The ledger: `recovery/<org>/`

`ledger.jsonl` and one file per run: every record a run created, with its Id, written the moment it was
created. Cleanup deletes by these Ids, child before parent. **It must survive a crash**: it is the only
way to remove what a cut-off run left (`npm run cleanup -- <org.json>`).

## Counters and slots: `state/`

| Entry | What it is |
|---|---|
| `slots/<org>/` | One file per session at work on the org from THIS machine (a run, a proof, a walk). `npm run test:slots` reads it. |
| `queue/<org>/` | Runs started with `--wait`, waiting for a slot. |
| `explore/` | The live session of a walk: its address and its log. |
| `testrun-counter.json` | The number the next run of the older fixed flow gets. |

## Each person's own: `local/identity/<org>.json`

Your alias and username on the org, and the users behind the persona roles when they are bound per person.
Written by the dashboard's **Run as → Connect** after a sign-in, with the username the org answered. No
password and no token: the Salesforce CLI keeps the sign-in, in your user folder.
