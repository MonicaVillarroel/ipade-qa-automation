# `custom/`: the client's side

Everything a client brings lives here, in one folder: `custom/<client>/`. The tool's own folders (`kit/`,
`base/`, `scripts/`) hold nothing about any client, and a check in `npm test` keeps it so
([docs/BOUNDARY.md](../docs/BOUNDARY.md)). One client, one repository.

| Here | What it is |
|---|---|
| `template-client/` | The starting point: a client with nothing in it yet. `npm run client:new -- <name>` renames it to `custom/<name>/`. |
| `_examples/filled-client/` | A worked example with invented values: what the same folder looks like after a few weeks. Read it beside this page. |
| `_examples/sample-actions/` | Nineteen actions learned on another org, to copy from. |

The kit's client is the one folder directly under `custom/` that has an `org/` folder. `_examples/` has
none at that level, so nothing in it is ever listed, run or counted.

## The order in which a client's folder gets filled

| # | Step | Command | What appears | Who |
|---|---|---|---|---|
| 1 | Make the client | `npm run client:new -- <name> …` | `custom/<name>/` with `engagement.json`, the placeholder org config, the prefix | Claude runs it, from the person's answers |
| 2 | Sign in to the sandbox | `npm run org:login -- <alias> --instance-url <url>` | nothing in the project: the Salesforce CLI keeps the sign-in | the person, in the browser |
| 3 | Describe the org | `npm run org:add -- <name> --alias <alias>`, then `npm run client:org -- <alias>` | `org/<alias>.json`; the placeholder goes | the tool reads the org |
| 4 | Allow test records | (an edit) | `writesAllowed` and its reason in the org config | **the person**, in their own words |
| 5 | Capture the org | `npm run discover -- custom/<name>/org/<alias>.json` | `artifacts/<alias>/` (not in git) | the tool; read-only |
| 6 | Walk the first scenario | `npm run test:new -- story <key> "<title>"`, `npm run test:explore -- start <key>` | `tests/story/<key>/`, a walk's folder under `reports/` | Claude through the tool |
| 7 | Write the first action | (files) | `actions/<name>.ts` with `<name>.md`, a line in `actions/index.ts` | Claude, from the walk |
| 8 | Write the test | (files) | `tests/story/<key>/run.ts`, `NOTES.md` | Claude, from the walk |
| 9 | Prove it | `npm run test:prove -- <key>` | "proven" in `test.json`; two run folders | the tool, no model |

Steps 1 to 5 are set-up ([docs/SETUP-WITH-CLAUDE.md](../docs/SETUP-WITH-CLAUDE.md), or by hand
[docs/NEW-PROJECT.md](../docs/NEW-PROJECT.md)). Steps 6 to 9 are a test task ([CLAUDE.md](../CLAUDE.md)).

## A client's folder after a few weeks

Who writes each entry: **P** the person, **C** Claude, **T** the tool. The last column says whether it is in git.

```text
custom/<client>/
  engagement.json            T+P  the default org, the client's words, where the stories are, the smoke test      git
  ENGAGEMENT.md              C    why each file here is this client's own; decisions about the folder             git
  SETUP-NOTES.md             C+P  what a new colleague needs for THIS client: the org, the rights, the stories    git
  index.ts                   C    the composition root: which of the engine's ports this client sets             git
  kit-deps.json              T    what every test stands on (npm run deps:record); compared by npm test          git
  picker-fields.json         C    optional: the org's fields in the dashboard's product picker                    git
  org/
    <org>.json               T+P  one per sandbox: T writes the measured facts (org:add), P the write permission  git
    example.json             -    the annotated template of an org config; never loaded                           git
  policy/
    naming.ts                C    the prefix of test records                                                      git
    personas.ts, scope.ts    C    optional ports, each added when a test needs it                                 git
  actions/
    index.ts                 C    one export line per action                                                      git
    <action>.ts              C    what a user does on one page, through the screen; written from a walk           git
    <action>.md              C    its note: how, why, what was found, limits. Read before every task              git
  expect/                    C    optional: the client's plan rules for tests that declare inputs                 git
  scenarios/, steps/         C    the older fixed quote flow's scenarios and the client's own steps               git
  examples/                  T    what this client proved about the kit's two examples                            git
  baselines/<org>/           T    optional: a capture frozen as "known good" (npm run freeze)                     git
  project/jira/              P    the project's Jira CSV export(s): npm run jira -- take; the newest is read     NOT in git (its README is)
  project/stories/<key>/     C+P  only when the stories are kept nowhere else: the story's text, word for word    git
  template-export.json       C    optional: what an export of the next template must replace or search for        git
  reports/<runId>/           T    one folder per run and per walk: report.html, video, screenshots, queries       NOT in git
  artifacts/<org>/           T    the captures of the org; `current` is the one org:find reads                    NOT in git
  recovery/<org>/            T    the ledger of created records: cleanup deletes by it. Must survive a crash      NOT in git
  state/                     T    slots, the queue, counters: this machine's own                                  NOT in git
  local/identity/<org>.json  T    your own alias and username on the org; no password, no token                   NOT in git

tests/                            at the repository's root, not under custom/
  INDEX.md                   T    every test with its last verdict (npm run maps:refresh)                         git
  <kind>/<id>/test.json      C+T  the manifest: criteria word for word, what it creates; T writes "proven"        git
  <kind>/<id>/run.ts         C    the script, written from the walk                                               git
  <kind>/<id>/NOTES.md       C    the scenario list, the walk, how it was judged, the versions                    git
```

`_examples/filled-client/` holds one real file for almost every line above, and
[`WHAT-A-RUN-LEAVES.md`](_examples/filled-client/WHAT-A-RUN-LEAVES.md) lists what is inside the five
folders that are not in git.

## What to read for each part

| Part | Read |
|---|---|
| every key of `engagement.json` and of an org config, with defaults | [docs/HOW-IT-WORKS.md](../docs/HOW-IT-WORKS.md) section 4; `template-client/org/example.json` |
| the write gate, and why only a person allows it | [docs/HOW-IT-WORKS.md](../docs/HOW-IT-WORKS.md) section 4.4 |
| how an action and a test are written | [kit/README.md](../kit/README.md), [kit/PLAYBOOK.md](../kit/PLAYBOOK.md), `kit/examples/` |
| the rules of a test task | [CLAUDE.md](../CLAUDE.md) |
| setting a machine or a new client up | [docs/SETUP-WITH-CLAUDE.md](../docs/SETUP-WITH-CLAUDE.md), [docs/NEW-PROJECT.md](../docs/NEW-PROJECT.md) |
| what a report shows | [docs/spec/report-format.md](../docs/spec/report-format.md) |
