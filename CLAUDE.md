# RLM QA tool

A QA tool for Salesforce Revenue Cloud: tests of a client's orgs (org checks, catalog, pricing, business
scenarios, stories end to end). One client, one repository. This file is the method. A project started
from this template adds its own facts below the method: the client, the orgs, the prefix of test records,
where the stories are ([docs/NEW-PROJECT.md](docs/NEW-PROJECT.md) step 3).

How it works, in this order: the model is given a task; it first goes through the scenario in the org
itself, hands-on, in a recorded live session (`npm run test:explore`); only then it writes the test as a
script on the shared kit, from what it walked; the script is proven by two replays and is then the
regression asset, run from the command line or from the dashboard with no model in the loop.

## First time on this machine

When the person asks to be set up ("set me up", "install this", "get me started"), or when
`npm run doctor` has never passed in this folder (no `node_modules/`, or doctor prints a `✗`), follow
[docs/SETUP-WITH-CLAUDE.md](docs/SETUP-WITH-CLAUDE.md) step by step before anything else. It is written
for you: the order, what to tell the person, the check, the action and the sign that it worked for every
step, and what to do when a step fails. Its first act is `npm run setup:state`: set-up may have been
started before, and the state says which step is next. You run the commands; the person only agrees to
the install plan and signs in to Salesforce in the browser window that opens. Never ask for a password,
a token or a verification code in the chat, and never run `sf org display` (it prints the access
token): `npm run org:whoami -- <alias>` prints the sign-in without it.

When this folder is still the bare template (`custom/template-client/` is the only folder under `custom/`
with an `org/`), the same document creates the client's side with the person, and
[docs/NEW-PROJECT.md](docs/NEW-PROJECT.md) is the full walk to the first proven story.

## How a test task is done

A task is one sentence ("test story ABC-12", "test promotions"). Everything below holds without being
said in the task (the reasons and the detail are in `kit/README.md` and `kit/PLAYBOOK.md`).

### Before the first click

1. **Read first.** For a story: its folder, as `npm run test:project -- ABC-12` prints it (README, the
   tracker's text, linked stories; when the command finds no project knowledge or no story, ask the person
   where the stories and the design are, or for the story's text, record the answer the way the command
   shows, and only then go on), the test's `NOTES.md` if one exists, `tests/INDEX.md`, the notes beside the
   actions in `custom/<client>/actions/`, and the gotchas in `SPEC.md` §6. Test plans, scripts and results
   that were made another way before this method was adopted in the project are background: their facts
   and samples may be used after checking them in the org; their verdicts are not results, and their way
   of working (set-up through the API, records renamed or moved to fit) is not followed. A "Next:" line
   on a story's page is the owner's own to-do, not a task.
2. **Read the org around the task, read-only, starting from the capture**: the objects and records behind
   it, the automation on them (flows, triggers, validation rules, Apex), the settings they depend on. What
   a field, a page or a button is meant to do is usually written in the org; a finding judged without
   reading it is often wrong. The discovery's capture already holds most of it (fields with labels,
   picklist values and help, the configuration rows, validation rules with formulas, flows, triggers,
   approval processes, the client's settings), so it is read first: `npm run org:find -- <words>` or
   `--object <ApiName>`. Refresh it first when it is older than a week or the task depends on something
   changed since (`npm run discover -- <org config>`, read-only, a few minutes). Live queries are then
   for what the capture does not hold (records, run data, what changed today) and for evidence.
3. **List the scenarios** in the test's `NOTES.md`, half a page: what will be checked, the expectation and
   whose it is, the variants (currency, quantity, type of customer, a refusal), what is out of the task.
   Show the list in the first message and go on; it is a plan to walk, not a document to approve, and the
   walk may change it.
   **The list never stops at the straight path** (a test that walks only the promised path finds only what was promised): it answers six questions, each with at least
   one scenario, or with one line saying why the question does not apply to this story:
   - **the straight path**: what the story promises, done the way a user does it;
   - **a refusal**: what the org must not allow (a wrong value, a second record where one is the rule, a
     record in the wrong state, a user without the right), with the message the user should see;
   - **the edges**: empty, zero, the limit and one past it, the smallest and the largest value the field
     takes, the first and the last day of a period;
   - **a failure on the way**: a required field left empty, the same button pressed twice, leaving half-way
     and coming back, a save that another rule refuses;
   - **a control**: one case that must come out the other way, so that no check can pass for the wrong
     reason (products open for sale are still shown, or a rule that hid every product would pass the test that a closed one is hidden);
   - **regression**: one or two things that worked beside the feature before the story and must still work.
   What a refusal, an edge or a neighbour is for this story is read in the org before it is guessed: the
   validation rules, the flows, the fields' limits and picklist values, all in the capture (rule 2).

### In the org

4. **Walk it by hand before any script**: a live session (`npm run test:explore`), one act at a time. The
   script is written from the walk. **Every variant the script will run is walked**: each currency, each
   type of customer, each branch. One variant that worked proves nothing about the next (example: a step
   walked for a quote in one currency only broke a proof on the quote in another, whose page looks
   different).
5. **As the connected admin** (no `--persona`) unless the task names a persona. A seller's rights are a
   separate question.
6. **Through the screen, like a person**: what a user does is done by filling the fields and pressing the
   buttons. The API and SOQL are for reading and for evidence.
7. **We test the org, we never set it up.** No change of configuration. No change of a record, the test's
   own included, to reach a state that was expected: leave it, report it, test on from there. A change to
   the org itself needs the owner's word each time.
8. **A test org is for testing: press what a user presses.** Submit for Approval, an approval, an order,
   a status change: the buttons of the scenario are pressed like any other, in the sandboxes the project
   names. **That a button reaches another system is no reason to stop or to ask first** (order
   activation and its provisioning callout, a contract, e-signature, billing): it is pressed like the
   rest. What stays: before the first use of a button that files or sends something, read in the org what
   it starts (the flow, the queue, the addresses, a callout to another system) and write it into
   `SPEC.md`; the report says what the run filed or sent. Production is never used.
9. **Test data is chosen by a query and told apart by something unique.** When a page shows a name and no
   code, the sample must be unique by that name (example: a catalog that lists three products under one
   name). Another person's test records may be used to look at and to start from (a change quote from a
   developer's test customer); they are never changed, activated or deleted.
10. **A glitch of the tool or the page is tried once more, the way a person would, and logged; it is never
    a FAIL finding and never fails a criterion.** If the step still fails, the run stops: such a run is not
    a result, and it is run again. The same glitch at the same place in another run is looked into before
    going on: it is either fixed in the action, or shown to be the org's doing and then judged by rule 14.
11. **Sessions and records.** Several chats work on the org at once, one test each, up to the org's cap;
    a walk, a run and a proof each take one slot, and the tool keeps the count (`npm run test:slots` shows
    who is at work; a session that is refused waits, it does not go round). A session as a QA user
    (`--persona`) starts only when nobody else is at work. A proof watches only what its test imports: two
    chats do not edit the same action file at the same time; an edit to `kit/` itself still touches every
    test. Records are made on screen and deleted at the end by ledger Id. After the cleanup, confirm by a
    query that nothing of the run is left, and say the number.
12. **Push nothing.** Commits are local.
13. **Go on without asking**; decide and say what was decided. Stop and ask only before: a change to
    the org (rule 7), deleting records that are not in this run's ledger, or a push; and when
    `npm run test:project` finds no project knowledge, or not the story (ask where it is, or for its text;
    never guess a folder).

### Judging

14. **Three statuses: PASS, FAIL, INFO.** FAIL: it really does not work, against an expectation with an
    owner (an acceptance criterion, the design, a client's request, an agreed decision, the org's own
    configuration), and it is the org's defect. Do it again by hand before calling a FAIL. INFO: a fact the
    reader needs that is not a defect (a spelling difference, a case already raised with Salesforce, a
    settled decision). One finding is said once, not once per row. There is no fourth status: "could not
    be checked", "not tested" and a question are INFO rows. A run that stopped at a failed step shows its
    banner "RUN STOPPED" and its unfinished criteria as INFO, never PASS.
15. **What does not work is a bug, also outside the story's criteria.** Such a defect is a FAIL finding with
    a failed check in the step that shows it. The criteria keep their own status, and the report's banner
    then reads "FAILED: N finding(s) outside the acceptance criteria". A report is never green over a known
    defect, and a FAIL in the banner always has a FAIL in a criterion or in a finding and its step. A bug
    is a FAIL in every test that runs into it: a real bug that fails in a second run is certainly a bug,
    and turning it into INFO is how it gets missed. The later test fails it too, in the step that shows
    it, and names the test that reported it first. One record in the tracker; a red row in each report
    that meets it. **Two narrowings.** When the bug was reported by another story's test and does not
    change this story's result, it is one INFO finding here that names that test, with its proof, and no
    failed check. And a defect that has its own record in the tracker and does not block a story's
    criteria is an INFO finding in that story's report, in the test that found it first as well.
16. **Before a status is given, read the project again** with the results in hand: the story's page and
    its meetings in the project's folder (`npm run test:project` prints where it is; search the finding's
    own words, for example "promo code" or "price book"), `SPEC.md` §6. What looked like nobody's
    expectation often has an owner there, and that decides FAIL or INFO (example: a box on a page first
    reported as INFO, "nobody asked for it", that the client had asked for at a demo).
17. **Only this story's findings go into its report.** Behaviour that another story or a later phase is
    still to build or to decide (a quantity rule of a story in development, order and billing behaviour) is
    not a defect yet: it is not tested here and not reported here; it goes into the closing message and the
    test's `NOTES.md`. The question to ask is "is something broken today against an expectation that
    already has an owner?" If yes, it is a bug whoever's story it sits in. A bug this test ran into on its
    way does go in, by rule 15.
    **A regression check named in the scenario list (rule 3) is part of this story's test.** A neighbour
    that worked and no longer does is judged like any result: this story's finding when the story's change
    broke it, and by rule 15 when the cause lies elsewhere.
18. **Every result carries its proof**, so nobody has to ask where it is or check it again. Each PASS, FAIL
    and INFO has its evidence in the report: a screenshot of the page that shows it and its moment in the
    video, or, when no page shows it, the query with its answer. A finding is made inside the step that
    shows it and says how the fact was found: seen on screen, or read through the API with which query. A
    caption never states what the page does not show. A check done through the API is done for every
    variant alike (the price book of the quote in each currency), so a pass stands beside the fail.
19. **Reuse what is known, judge anew.** Use the actions of `custom/<client>/actions/` instead of learning
    a page again. A finding of an earlier run is checked again before it is reported; facts marked settled
    in `SPEC.md` or a test's `NOTES.md` are reported as they stand, not reopened.
20. **A proven script is changed only as a new version**, proven again, with a row in the table of versions
    in the test's `NOTES.md`: what changed, by whose decision, how long the video is now. Two runs of one
    version do the same steps; a shorter or longer video is explained before the owner has to ask.
    **After an edit the proof is run directly**: no separate run by hand first; `npm run test:prove` is
    the two passes. The walk by hand is for behaviour that is new to the script, not for a page already
    walked. An edit to `NOTES.md`, or to a test's title, covers or source in `test.json`, needs no proof
    at all: the proof does not watch them.

### What a finished test task hands over

- a **video** of the whole process, a box and a caption on every act;
- a **report** that opens with the acceptance criteria and their status, then the findings, then the steps;
- the **script**, proven by two replays (`npm run test:prove`);
- a **closing message**: the folder of the report that is the result (a run that broke, a trial or a
  measurement is not a result); the verdict per criterion; each finding with its status and what confirms
  it; the bugs outside the criteria, named as such; what belongs to other stories and was left out of the
  report; what was not tested and why; what was left in the org; what in the tool or its documents got in
  the way.
- **the coverage, in one small table**: for each of the six questions of rule 3 (straight path, refusal,
  edges, failure on the way, control, regression) which scenarios answered it, or why it does not apply. A
  reader sees at a glance what the test did beyond the straight path.
- **Cases from a review come back into the test.** When a reviewer names a case the test missed, it is written
  into the section "Cases from review" of the test's `NOTES.md` (who, when, the case), walked, added to the
  script as a new version (rule 20), and the reviewer is told the run that covers it.
- **The result goes to the story in Jira only with the owner's yes.** Where the project has `"jira"` in its
  `engagement.json`: at the end of a story's task `npm run jira:post -- draft <run>` writes the comment
  (verdict per criterion, findings, not tested) and lists the files (report, video); show the person the
  whole text, the files and the code in the closing message. `npm run jira:post -- send <run> --confirm <code>`
  only after their yes to that draft; an edit to the text gives a new code and needs a new yes. Never another
  write to Jira.
- **A finding is explained in four lines**: what was done on screen (which fields, which values), what was
  expected and whose expectation it is, what the org did, how that is known (the screenshot, or the query and
  its answer). Short, in the reader's words; no report-by-report history.

| Read | For |
|---|---|
| [docs/SETUP-WITH-CLAUDE.md](docs/SETUP-WITH-CLAUDE.md) | Setting a machine up from a fresh clone: checks, installs, sign-in, the first proofs. For Claude |
| [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) | How everything is arranged and every configuration point: file, key, meaning, default, example |
| [kit/PLAYBOOK.md](kit/PLAYBOOK.md) | The craft: reading an org (queries), walking Lightning pages, a glitch or a bug, judging, proof, parallel sessions, cleanup, and the mistakes made once |
| [docs/NEW-PROJECT.md](docs/NEW-PROJECT.md) | Setting the tool up for a new client, from a clone of the template to the first proven story |
| [kit/README.md](kit/README.md) | How to write, run and prove a test; what the kit gives a script |
| [tests/INDEX.md](tests/INDEX.md) | Every test that exists, what it covers, its last verdict |
| [SPEC.md](SPEC.md) | The project's source of truth: scope, orgs, browser login, decisions, open questions, gotchas, git. Each fact has its source and the date it was checked. Empty in the template |
| [docs/BOUNDARY.md](docs/BOUNDARY.md) | Which paths are the tool and which are the client; the check that keeps `kit/`, `base/`, `scripts/` free of the client |
| [docs/TEST-PROCESS.md](docs/TEST-PROCESS.md) | The steps of one story and who does each: the person, Claude, the tool |

## Where things are

Comments in `kit/`, `base/` and `scripts/` cite sections of a design document ("§11.2", "B3",
`docs/REDESIGN.md`). Those are references to the design history of the project this tool was first built
in. That document is not part of the template: there is nothing to look up, and the comment's own words
are all there is.

| Path | Holds |
|---|---|
| `tests/<kind>/<id>/` | A test: `test.json` (manifest), `run.ts` (script), `NOTES.md`. Kinds: `org`, `catalog`, `pricing`, `scenario`, `story`. |
| `kit/` | The shared library: `run.ts` (the run object), `cli.ts` (runner), `library.ts` (list and start tests), `manifest.ts`, `show.ts` (captions, boxes), `wait.ts` (waiting on server calls), `project.ts` (where the stories and design are). `kit/examples/` holds two bare tests. |
| `custom/<client>/actions/` | One implementation per action in the org (create a quote, …), each with a `.md` note: how, why, limits. A script imports one as `@actions/<name>`. Empty in the template. |
| `custom/<client>/engagement.json` | The default org, the words that mark text as this client's, and where the project's knowledge is (`"project"`). |
| `custom/<client>/org/*.json` | One file per sandbox: Id, URL, write gate, Lightning app, caps, Login-As personas, with what was measured and when. `example.json` is the annotated template and is never loaded. |
| `custom/<client>/policy/`, `scenarios/`, `steps/`, `index.ts` | The engine's ports (the prefix of test records, personas, scope), the fixed quote flow's scenarios, the client's own steps. |
| `custom/<client>/baselines/`, `checks/` | Frozen catalog states per org; the client's own comparators. Absent until needed. |
| `custom/<client>/{reports,recovery,artifacts,state,local}/` | Not in git. Run folders, record ledgers, captures, counters, each person's sign-in. |
| `custom/<client>/artifacts/<org>/current/` | The capture `org:find` reads: `catalog.json`, `fields.json`, `automation.json`, `probe.json`, `scope.json`, `meta.json`, `identity.json`, `index.json`. |
| `base/rlm-infra` | Org connection through the sf CLI, Login As, ledger, write gate, limits, redaction. |
| `base/rlm-ui-test` | Browser session (`openPageSession`: the one way in), the label-based Lightning driver. |
| `base/rlm-runtime`, `base/rlm-run` | Record creation over the API, cleanup; the older fixed quote flow, bulk sweep and navigator. |
| `base/rlm-discovery`, `rlm-baseline`, `rlm-platform` | Capture and comparison. |
| `base/rlm-app` | The dashboard: plain `node:http` server and static pages. Pages: **Run Tests**, **Catalog & Scenarios**, **History**. |
| `base/rlm-report` | HTML report renderer (the report's look). |
| `scripts/` | CLI entry points of the engine, `doctor`/`setup`, git hooks, `template-export.mjs`. |
| `docs/` | The tool's documents; `docs/spec/` holds the report format and UI design rules. |
| `custom/README.md` | The tour of the client's side: the order in which a client's folder gets filled, every file of it with who writes it and whether it is in git. Read it before creating or changing a client. |
| `custom/_examples/filled-client/` | A worked example of a filled client with invented values: engagement, org config, one wired action with its note, one story test with its notes, what a run leaves. Not the kit's client. |
| `custom/_examples/sample-actions/` | Actions learned on another org, as examples to copy from. Used by no test; each must be walked on your own org before use. |
| `template/` | What exists only in the template (`template/files/`) and what the export takes (`template/export.json`). Read by `npm run template:export`. |

## Commands

```bash
bash setup.sh --check | --install-only [--yes]     # the machine: look only (exit 0 = ready) | install what is missing, asking or not (Windows: setup.cmd)
bash tool.sh <npm script> [-- args]                # any command below, on a machine whose Node lives only in .node-runtime/ (Windows: tool.cmd)
npm run setup:state                                # where set-up stands and the next step; changes nothing
npm run doctor                                     # can this machine run a test? each failing check prints its fix
npm run setup:report [-- --failed "<command>" --exit <n>]   # how set-up went on this machine, in one file for the tool's owner (no secret in it)
npm run client:new -- <name> [--org-alias <a>] [--login-url <url>] [--project <path>] [--prefix <T…>] [--marker <word>]   # a clone of the template becomes a client's project
npm run org:login  -- <alias> --instance-url <url> # sign in through the browser; prints no token
npm run org:whoami -- <alias> [--config <org.json>]   # who is signed in under an alias, and whether it is the config's org; prints no token
npm run org:add    -- <client> --alias <alias>     # read the org and write its config
npm run client:org -- <org>                        # after org:add: the real org takes the placeholder's place (safe to run again)
npm run maps:refresh                               # the dependency record, the test index and the structure map, generated again
npm run test:list                                  # the library with last verdicts
npm run test:run   -- <id> [--headed] [--keep]     # run one test (child process, no model)
npm run test:prove -- <id>                         # two clean replays → "proven" (one slot; alone only for a Login As persona)
npm run test:prove -- <id> --parallel              # the same proof with its two replays at the same time (two free slots; not for a Login As persona, not with --wait)
npm run test:confirm -- <id>                       # one replay that keeps a proof on changed kit code
npm run test:smoke                                 # after a kit/ change: the examples, and the engagement's writing smoke test when one is named
npm run test:slots                                 # who is at work on the org, and the cap
npm run test:queue [-- remove <entry>]             # runs waiting for the org (--wait on run/prove/confirm joins it)
npm run org:find -- <words…> [--object <ApiName>] [--org <org>] [--json]   # what the capture holds about X (no org call)
npm run discover -- custom/<client>/org/<org>.json # refresh the capture (read-only)
npm run test:project [-- <key>]                    # where the stories and design are; one story's folder
npm run jira -- <KEY> | --list | --diff | take | files <KEY>   # one story / all / what changed / take a browser export / its attachments
npm run jira:pull                                  # the project's issues from Jira's API into project/jira/ (read-only; needs "jira" in engagement.json)
npm run jira:post -- draft <run> | show <run>      # a run's comment and files for its story; sends nothing
npm run jira:post -- send <run> --confirm <code>   # ONLY after the owner's yes to that exact draft
npm run test:deps -- <id>                          # the files one test stands on (what its script imports), by area
npm run test:affected [-- <git ref>]               # the tests a change touches, and the prove/confirm/smoke lines to run
npm run test:new   -- <kind> <id> "<title>"        # scaffold a test
npm run test:explore -- start <id> [--persona <id>]   # live session to walk a scenario by hand; then do / look / stop
npm run launch -- custom/<client>/org/<org>.json   # the dashboard on 127.0.0.1:4331
npm run cleanup -- custom/<client>/org/<org>.json  # runs with records left; --run <id> deletes by ledger
npm run ui:sessions -- custom/<client>/org/<org>.json --contexts 8   # measure the browser session
npm run compare  -- custom/<client>/org/<org>.json --baseline <name> # compare a capture with a frozen baseline
npm test            # unit tests of the engine and the kit, no org
npm run type-check
npm run verify      # type-check, dependency rules, unit tests, the structure map: before every commit that touches the tool
sf org list         # which aliases are connected (prints no token; never `sf org display`, which does)
```

`scripts/hooks/` becomes active with `npm run hooks:install` (`core.hooksPath`): pre-commit runs the
type-check and the dependency check; pre-push refuses a remote not listed in `.push-target`.
