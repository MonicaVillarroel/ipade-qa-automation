# Playbook: how the work is done, and what was learned doing it

For Claude in a new chat or a new project, and for a person who wants to know why the tool behaves as it
does. `CLAUDE.md` gives the rules of a test task. `kit/README.md` gives the calls of the kit. This page
gives the craft between them: how to read an org, how to walk a page, how to tell a bug from a glitch,
how to judge, and the mistakes already made once so that they are not made again.

Every lesson here was paid for on a real story in a real sandbox in December 2026. The cases are told
without the client's names; the facts of that org are in its own `SPEC.md`.

## 0. The shape of a task

A task is one sentence. The work has seven parts, in this order, and the order is the method:

1. **Read** the story and what the project already knows about it.
2. **Read the org** around the story, read-only.
3. **List the scenarios**, half a page, and show the list.
4. **Walk** every scenario by hand in a recorded live session.
5. **Write the script** from the walk.
6. **Run, judge, prove**: one full run, a status for every result, two replays that agree.
7. **Close**: the report, the closing message, the notes for the next chat.

The first mistake made here was to skip part 4: a script was written first and "fixed until green". A
script written before the walk tests what the author imagined the page does. Thirty failed checks came
out of it for what were six findings, most of them the author's own assumptions. Walk first.

## 1. Reading the story

First find the story. `npm run test:project -- <key>` (for example `STORY-12`) prints where the
project's knowledge is kept and by which rule, and the files of the story's folder:

1. `"project"` in `custom/<client>/engagement.json`: a folder anywhere on the machine, with
   `"stories": "stories/{key}"` saying where one story's folder is inside it and `"notes"` saying what
   else is there;
2. else the folder `custom/<client>/project/` inside the repository:

   ```text
   custom/<client>/project/stories/<key>/
     story.md       the story's text and acceptance criteria word for word, the date taken, and from where
     design/        optional: what the expected values come from
     decisions.md   optional: what was agreed about the story, with dates
   ```

3. else nothing is configured. The command ends with code 3 and says what to do.

When nothing is configured, or the configured folder is not on this machine: do not guess a folder. Ask
the person where the stories, the design and the meeting notes are. Record the answer: a folder that exists
goes into `engagement.json` as `"project"` (the command shows the JSON); without one, create
`custom/<client>/project/stories/<key>/`. When the story's folder is not there: get the story's text and
criteria word for word, from the tracker through a connector if the session has one, otherwise by asking
the person to paste it; save it as `story.md` in that folder, with the date and the source; only then go
on. A story recalled from memory or rebuilt from a test's name is not the story.

Then read, before anything is opened in the org:

- the story's text and acceptance criteria, word for word (they go into `test.json` → `acceptance` as
  written, not paraphrased);
- its parent and sibling stories (a Jira export has `Parent key`): what a sibling owns is not this
  story's finding;
- the design the story points at (a catalog sheet, a pricing table): this is where expected values come
  from;
- what was said about it in meetings and chats. Search for the feature's own words, not the story key.
  A request made at a demo is an expectation with an owner even when no story records it;
- `tests/INDEX.md` and the notes of earlier tests and actions: a page already learned is not learned again.

Write down, per criterion: what exactly would show it holds, and **whose expectation it is**. An
expectation with no owner is not a check. Owners that count: an acceptance criterion, the design, a
client's request, an agreed decision, the org's own configuration (a field's description, a flow's
description, a mapping record).

Material made before the current method (older plans, scripts, verdicts) is background. Its facts and
samples may be used after checking them in the org. Its verdicts are not results.

## 2. Reading the org

What a page, a field or a button is meant to do is usually written in the org. A finding judged without
reading it was wrong three times on the first story.

### Start from the capture

The discovery's capture holds most of what a task needs to read, so it is read first (until then every session re-read the org by hand). `npm run org:find` answers from it with no org call; its
first line names the capture and its age, and says so in capitals when it is older than a week or when its
product scope fell back to the sample. Refresh with `npm run discover -- <org config>` (read-only, about
four minutes) when it is old or the task depends on something changed since.

```bash
npm run org:find -- floor price          # a field by its label: type, values, help; and the rules that use it
npm run org:find -- --object Quote       # what guards an object: its fields, validation rules with formulas,
                                         # flows (type, trigger), Apex triggers, approval processes
npm run org:find -- Spring Sale          # a promotion by its name: the promotion, its products, its coupon
npm run org:find -- margin               # a setting: the margin thresholds of the client's custom metadata
```

What the capture does NOT hold: records of quotes, orders, assets and approval submissions (run data); the
step bodies of pricing procedures; flow and Apex bodies (headers only); what a user other than the one who
took the capture can see (`fields.json` lists the fields hidden from THAT user only); anything changed since
the capture was taken.

### By hand, for what the capture does not hold

Read-only, through `sf data query` (add `-t` for the Tooling API) or `run.soql` inside a session. These
queries were all run as written:

```sql
-- the active flows on an object, with what their authors say they do
SELECT ApiName, Label, ProcessType, TriggerType, RecordTriggerType, Description, LastModifiedDate
FROM FlowDefinitionView WHERE IsActive = true AND TriggerObjectOrEventLabel = 'Quote'

-- one flow's content (Tooling; one row at a time because of Metadata)
SELECT Id, Metadata FROM Flow WHERE Definition.DeveloperName = '<flow>' AND Status = 'Active'

-- validation rules on an object (Tooling); the formula is in Metadata, one row at a time
SELECT ValidationName, Active, ErrorMessage FROM ValidationRule
WHERE EntityDefinition.QualifiedApiName = 'QuoteLineItem'
SELECT Id, Metadata FROM ValidationRule WHERE ValidationName = '<rule>'

-- triggers on an object, then the class they call
SELECT Name, Status FROM ApexTrigger WHERE TableEnumOrId = 'Quote'
SELECT Name, Body FROM ApexClass WHERE Name = '<class>'

-- a custom label's value (Tooling): flows and Apex often take a record's name from one
SELECT Name, Value FROM ExternalString WHERE Name = '<label>'

-- what a field is for, in its author's words
SELECT QualifiedApiName, Description FROM FieldDefinition
WHERE EntityDefinition.QualifiedApiName = 'Product2' AND QualifiedApiName LIKE '%<word>%'

-- who can see an object's records at all
SELECT QualifiedApiName, InternalSharingModel FROM EntityDefinition
WHERE QualifiedApiName IN ('Promotion', 'Quote')

-- a user's permission sets
SELECT PermissionSet.Name FROM PermissionSetAssignment WHERE Assignee.Username LIKE '<user>%'

-- what was changed in setup, and when: the first place to look when the org behaves differently today
SELECT Action, Section, CreatedDate, CreatedBy.Name, Display FROM SetupAuditTrail
ORDER BY CreatedDate DESC LIMIT 50
```

Also read: custom metadata records that map one thing to another (a currency to a price book), the
records the feature is built from (promotions with their configuration JSON, decision tables, expression
sets), record types and which are offered where, and the queues or addresses a button would notify.

What reading the org gave on the first three stories:

- **The cause of a defect, not only the defect.** A quote in the second currency landed in the wrong price
  book. The mapping record said the right one. The cause was an older flow on the opportunity that set a
  price book named by a custom label, so the newer mapping never fired. Three queries found it; the report
  names the flow and the label.
- **The owner of an expectation.** A column that lagged one save behind looked like the tester's own idea
  of how it should work, until the description of the flow that fills it said in its author's words what
  it must hold.
- **What a button starts.** "Submit for Approval" files a request to a queue with a real mailbox. That
  was read in the Apex and the queue records before any press, so it was pressed only where the org had
  to refuse.
- **Why a seller sees nothing.** Objects with a Private sharing model and no sharing rule: the page
  shows a generic error. `EntityDefinition.InternalSharingModel` says so in one query.

Traps when reading:

- A field hidden from the running user by field-level security reads as `null`, and every assertion over
  it passes. When a value is unexpectedly empty, check the user can see the field
  (`npm run fields:verify`).
- The org changes under you. A story in development gets its records loaded on some afternoon; a test
  that failed in the morning passes in the evening, correctly. Before explaining a changed verdict by
  your own change, query `CreatedDate` of the records the feature depends on and the audit trail.
- An admin's profile can skip flows a seller's does not. What was measured as the admin is true for the
  admin.

## 3. Listing the scenarios

Half a page in the test's `NOTES.md`, shown in the first message. Not a document to approve; a plan to
walk, and the walk may change it. Per scenario: what is checked, the expectation and whose it is. Then:

- **The variants**: each currency, each type of customer, each record type, each branch, a refusal.
  Name them now, because every variant the script will run has to be walked.
- **Beyond the straight path**: six questions, each answered by a scenario or by one line saying why it
  does not apply. Where to find each one:

  | Question | Where to look before guessing | Typical scenarios |
  |---|---|---|
  | The straight path | the acceptance criteria | each criterion done the way a user does it |
  | A refusal | validation rules and their messages, flows with a fault or a decision, required permissions, the story's "must not" sentences | a second record where one is allowed, a record in the wrong status, a value outside the picklist, a user who lacks the permission |
  | The edges | the field's type, length, precision, minimum and maximum, picklist values, date ranges in the configuration | empty, zero, the limit, one past the limit, the longest text, the first and last day |
  | A failure on the way | required fields of the form, what the Save calls on the server, automation that runs after the save | a required field left empty, the button pressed twice, leaving the form and returning, a save that another object's rule refuses |
  | A control | the check itself: what else would make it pass | the opposite case that must come out the other way; without it "nothing is shown" also passes when the page is broken |
  | Regression | what shares the object, the page or the automation with the feature | one or two things that worked before the story and are closest to what it changed |

  A refusal is a result only with its message: what the user is told, where it appears, and whether the
  record stayed unchanged (query it). A scenario that needs data the org does not hold is listed as "not
  tested, because" and goes into the closing message; it is not dropped silently.
- **Cases from review**: a section of the same `NOTES.md` where a reviewer's missing case is written (who,
  when, the case). Each is walked and added to the script as a new version.
- **Out of the task**: what sibling stories own, later phases (orders, billing), a seller's rights when
  the run is as the admin. Said once here, so it does not come back as findings.
- **The samples**: which products, which customers, chosen by a query and unique by what the page shows
  (section 6).

`npm run test:new` scaffolds a story or a scenario with `"door": "ui"`, the other kinds (org, catalog, pricing)
with `"door": "read"`, and every kind with `"writes": []`. Before a walk on screen, list in `"writes"` every
object the scenario will create; an org, catalog or pricing test that is to write gets its door set by hand first
(a read test cannot write: `run.write()` refuses it, and a read test that lists writes is refused by the manifest
check). With `"writes"` empty on a writable test, `run.created()` does not throw: it ledgers the record and logs
a warning, and `test:prove` refuses the test later for the undeclared write.

## 4. Walking

`npm run test:explore -- start <id>` opens a live session: signed in, video running, ledger on. Then one
act at a time:

```bash
npm run test:explore -- look                      # the page as roles and names
npm run test:explore -- do "<what I am doing>" '<code using run, page, kit>'
npm run test:explore -- stop                      # report, cleanup by ledger, exit
```

- **One act, then look.** Each `do` returns the result and the path of a screenshot taken after it. Open
  the screenshot. Decide the next act from what the page shows, not from what was planned.
- **The walk is slow on purpose.** One act, a screenshot, a look, the next act: the script is written from
  these screenshots and this log, so a faster walk without them would take away what the script stands on.
  Do not speed
  the session up by skipping the screenshot or batching acts.
- **`do` is a manual act, not a script.** Its code is the one click or the one field. A `do` that runs
  twenty lines is a script written blind.
- **Use the actions that exist** (`kit.<action>` in a session) for the parts already learned, and walk by
  hand only what is new.
- **Walk every variant.** A step walked for one currency broke the proof on the other, whose page looks
  different. One variant that worked proves nothing about the next.
- **As the connected admin** unless the task names a persona. A seller's rights are a separate question
  and a separate run.
- **Through the screen.** What a user does is done by filling fields and pressing buttons. The API and
  SOQL are for reading and for evidence. The model has been seen replacing a screen step with an API
  call without saying so; the video is how a person catches it, so every act must be in the video.
- **Never set the org up.** No configuration change. No change to a record, the test's own included, to
  reach a state that was expected. When the quote landed in the wrong price book, moving it by API to
  "continue the test" was the wrong move and was undone: the test leaves the quote where the org put it,
  reports it, and tests on from there.
- **A test org is for testing: press what a user presses**, approvals and orders included. Before the
  first use of a button that files or sends something, read what it starts (section 2: the flow, the queue
  and its addresses, a callout to another system), write it into the spec, and let the report say what the
  run filed or sent. The earlier rule (press such a button only where the org must refuse) was dropped:
  it made approvals, orders and assets untestable.
- **Note what the page did that surprised you**, with the screenshot's name. Those notes become the
  findings and the "Found" section of an action's note.
- **Stop the session when done.** It holds a slot, and its records are deleted at `stop`.

`walk.jsonl` in the run folder keeps every act with its code. It is the draft of the script.

## 5. Working a Lightning page

What the pages taught, in the order it cost time:

- **Hidden copies.** Lightning keeps earlier tabs in the DOM. A locator on `main` or `article` without
  `:visible` can wait forever on a copy that is not on screen. Scope to the visible one.
- **Two things with one name.** A quote has a Promotions tab and its line panel has another. Pick by
  position inside the right container ("the last tab called …"), and say so in the action's note.
- **The input is not what a person clicks.** A switch's `input` is hidden; the visible part is a sibling
  element. A grid cell is covered by the grid, so a locator click times out: double-click by the cell's
  place on screen, select all, type, Enter.
- **Ready means the page's own calls stopped.** `run.settled()` waits until nothing is in flight and
  nothing was sent for a short quiet window. Fixed sleeps are both slow and flaky. A read the page is known
  never to get an answer to (`HANGING_READS` in `kit/wait.ts`: the promotions panel's getPromotionDetails)
  is left behind after 8 s and named in the log, so it does not hold every wait to its limit. Any other
  call keeps the wait open: a slow save is not "settled", and a wait that ends with one in flight returns
  false and says which. Before reading what an act did for a check that something did NOT change, use
  `run.quiet(what)`: it waits once more and fails the step as a glitch if the page never goes quiet, so
  old data is not taken for the org's answer.
- **Did the click do anything?** `run.click` returns how many server calls the click caused. Zero
  usually means it was not taken. Not always: a tab whose content was already loaded sends nothing.
- **A success toast proves nothing.** The page said "was updated" after a save that changed nothing, and
  showed two switches on while the data held one. The end sign of anything that saves is the data, read
  by a query and waited for (`waitFor…(state => …)`), never the page.
- **A page can refuse without asking the server.** The same message came once from the server and once
  from the page itself with no call sent. The count of calls tells them apart, and the report should say
  which it was.
- **Read the page's own calls when it misbehaves.** `kit/wait.ts` logs calls that failed on the network,
  error statuses, Aura actions in state ERROR with the org's message, and calls over 15 s. The org's
  message there is often the real cause ("this feature is not enabled for this org"), while the page
  shows a generic sentence. Log the action's name and the message; **never log a request body**: it
  carries the page's token (one fragment got into a log once and was scrubbed).
- **Open pages by address when a tab depends on the app.** The app a user lands in is the one that user
  used last, by anyone signed in as them. A custom tab may not exist in it. `/lightning/n/<TabApiName>`
  and `/lightning/r/<Object>/<Id>/view` do not depend on the app. Pin the app in the org's config
  (`lightningApp`) as well.
- **A related list has its own address** (`/lightning/r/<Object>/<Id>/related/<Relationship>/view`) and
  sometimes shows a fact no record page does.
- **The record's Id is in the address** after a create: read it from the URL instead of searching by name.
- **A panel sometimes does not open or shuts by itself** (twice in about three hundred openings). The
  action tries once more and logs it. That is the whole policy for glitches (section 7).
- **Pressing Tab after typing in a search box** can move focus to its clear button; Enter then wipes the
  search (seen on another project's cart).
- **The video shows nothing while the page stands still**, and the recorder stops when the display
  sleeps. Keep the machine awake for long runs.

Every click goes through `run.click` (box, caption "press …", a hold), every typed value through
`run.type`, every result that matters through `run.show`. A plain `locator.click()` inside an action is
a moment of video nobody can follow.

## 6. Choosing test data

- **By a query, and told apart by something unique.** When a page shows a name and no code, the sample
  must be unique by that name: one catalog listed three products with the same name.
- **Check the sample at the start of the run.** A product whose lifecycle changed or whose name stopped
  being unique is left out and listed under Not tested, not silently swapped.
- **A product can be active, priced and in a catalog and still be refused** by a validation rule on
  another field. Know which rule decides before calling a refusal a bug.
- **A product with no price in the quote's currency** may be added at 0 with no message. Check
  `ListPrice > 0` after adding, and find out from the design whether the missing price is intended
  before judging: here it was intended, and the finding was INFO.
- **Another person's records** may be looked at and started from (a change quote from a developer's test
  customer). They are never changed, activated or deleted.
- **Test records carry the engagement's prefix** (`policy/naming.ts`) so that a person sees at a glance
  what a test made. The prefix is never how records get deleted.

## 7. A glitch or a bug

A FAIL is the org's defect. A glitch of the tool or the page is not a finding and never fails a
criterion. Telling them apart is most of the judgement:

1. **Try once more, the way a person would**, and log it. If the step still fails, the run stops. A
   stopped run is not a result: its banner says RUN STOPPED, its unfinished criteria are INFO, and it is
   run again.
2. **The same glitch at the same place in another run is looked into** before going on. It is either
   fixed in the action, or shown to be the org's doing and then judged as a finding.
3. **Do it by hand before calling a FAIL.** In a live session, slowly, as a person. Then with another
   user or other data. Then read the rule that decides.
4. **Look outside the test for the cause.** The log of server calls (a 401, a failed action). The org's
   audit trail at that second. The machine: a change of network fails the calls of every open session at
   once.

The case that taught this: runs in parallel failed here and there, a product "disappeared" from a
catalog, a page said "check your Internet connection". Three conclusions were drawn from those rounds
(the org allows four sessions, then two, then a proof must run alone) and all three were wrong. The
audit trail showed a Login As at the exact second of every failure: the dashboard was switching into the
QA users at each page load, and a Login As from a user's session makes the org answer 401 to that user's
other sessions for a moment. One query against `SetupAuditTrail` would have saved a day. **Do not
conclude a limit from a few failed runs; find what happened at that second.**

## 8. Judging

Three statuses and no fourth: **PASS**, **FAIL**, **INFO**.

- **FAIL**: it really does not work, against an expectation with an owner, and it is the org's doing.
- **INFO**: a fact the reader needs that is not a defect: a spelling difference (a name with a hyphen
  where the design has none, everything else right), a platform case already raised with the vendor, a
  settled decision, a part that could not be checked, a question.
- **What does not work is a bug also outside the story's criteria.** It is a FAIL finding with a failed
  check in the step that shows it. The criteria keep their own status and the banner reads "FAILED: N
  finding(s) outside the acceptance criteria". A report is never green over a known defect.
- **Only this story's findings.** Behaviour a sibling story or a later phase is still to build is not a
  defect yet. The question is: "is something broken today against an expectation that already has an
  owner?" If yes, it is a bug, whoever's story it sits in. If no, it goes to the closing message and the
  notes, not the report.
- **One finding is said once**, with the count in its text. Twenty-four rows of the same lagging column
  are one finding.
- **A bug is a FAIL in every test that runs into it**, with the name of the test that reported it first.
  Turning it into INFO in the second test was the earlier rule, and it was dropped: a defect seen twice is
  certainly a defect, and an INFO row is where it gets missed. One record in the tracker; a red row in each
  report that meets it.
- **Before a status is given, read the project again with the results in hand.** Search the finding's
  own words in the story's page, the meetings, the spec. On the first story a box that accepted no code
  was reported as INFO, "nobody asked for it", while the client had asked for it at a demo: it was a
  FAIL.
- **A verdict of "cannot be done", "not offered", "not applicable"** was wrong more often than the test
  code on another project. Before reporting one: read the rule, try other data, do the step a person
  would do. `run.blocked` refuses an empty `tried`.
- **Settled facts stay settled.** What the spec or a test's notes mark as decided is reported as it
  stands. A finding of an earlier run is done again before it is reported.

## 9. Proof

Every result carries its proof, so nobody has to ask where it is or check it again.

- Each PASS, FAIL and INFO has in the report the value read and its source, a screenshot of the page
  that shows it, and its moment in the video. When no page shows the fact, the proof is the query and
  its answer (`run.snap`), and the finding says "read through the API".
- **A finding is made inside the step that shows it**, so its badge jumps to that step; `screenshot`
  names the one screenshot, `queries` the kept queries.
- **A caption never states what the page does not show.** A caption once named a price book over a page
  that did not show it.
- **A check through the API is done for every variant alike**, so a pass stands beside the fail (the
  price book of the quote in each currency).
- **A screenshot that tells a reader nothing is not evidence.** One was taken, correct and unreadable,
  and dropped for the query with its answer.
- **A finding is explained in four lines**: what was done on screen (which fields, which values); what
  was expected and whose expectation it is; what the org did; how that is known.

## 10. From the walk to the script

- `run.ts` is plain TypeScript on the kit. Steps are named as a person would say them ("apply promotion
  X to line Y"), with the variant in the name when the test has more than one.
- **Expected values come from an independent source** and every check names it (`source`). A value read
  from the org and compared with the same org proves nothing.
- **The end sign of a step that saves is the data.**
- **What will be needed again becomes an action** in `custom/<client>/actions/`, one implementation,
  with a note beside it: how (the path through the page), why this way, and what was found. Return an
  outcome a script can branch on (`changed`, `not-offered`, `already`, `not-saved`)
  for what the org answered, and throw when the tool could not operate the page: a returned "it did not work"
  with the state from before once passed a check that the promotion "was not applied", although nothing had
  been attempted.
- **Records made on screen are ledgered at once**: `await run.created(sobject, id)`, one after another.
  Four unawaited calls once killed a session and left records to delete by hand. Ledger everything the
  page makes, including what it makes on the side: a wizard created three more accounts per customer,
  nobody ledgered them, and sixty-six stayed in the org.
- **A step over a minute is looked into** before the test is proven.
- **Set-up is done on screen, as the connected admin** (unless the task names a persona): the API is for
  reading and for evidence, and a test never changes the org's configuration or a record to reach a state.
  A step that goes through the API anyway (the older `@actions/quote` `createQuote`, which runs the engine's
  API quote flow) is marked `door: "api"` so the report shows it, and is used only where the project's
  rules allow it. No test imports `@actions/quote` any more (checked on 2026-12-07); it remains only for the
  engine flow of the old dashboard form.

## 11. Run, prove, version

- `npm run test:run -- <id>` once, read the report as its reader would, give every result its status
  (sections 7 to 9), fix the script, not the org.
- `npm run test:prove -- <id>`: two replays, no model. Proven means both ran to the end, cleaned up, and
  judged every check alike on the same script. The verdict need not be PASS: a test that shows a real
  defect is proven when it shows it every time.
- A proof is refused when a step failed, when the test created something its manifest does not list,
  and when a file that test stands on (what its script imports, the engagement's configuration, its org
  config: `npm run test:deps -- <id>`) was edited while it ran; the refusal names the file. An edit
  elsewhere does not touch the proof (section 12).
- **A change to the kit is not followed by a proof of every test** (2026-12-03: each kit change cost a
  replay of every test). After `npm run verify`, `npm run test:smoke` checks the kit against the
  org in minutes; before a push, `npm run test:confirm -- <id>` replays a test once, in the proof's own context.
  It shows that the earlier result still reproduces on the current code (every row's status, criterion and
  group, every criterion's verdict, the verdict: the result signature); it is not a second proof, the proof's
  record stays as it was and the list says "proven, confirmed <day>". When the result differs, nothing changes
  and a person decides whether the org or the code changed. A test's own script changed → `test:prove` that
  test; an action changed → its tests, which `npm run test:affected` names with the line to run for each; a
  full replay of everything runs on a schedule.
- **A proven script is changed only as a new version**, proven again, with a row in the table of
  versions in the test's `NOTES.md`: what changed, by whose decision, how long the video is now. Two runs
  of one version do the same steps; a shorter or longer video is explained before anyone asks.
- A measuring or trial run is started with `QA_KIT_PURPOSE=<why>`: its report says it is not a result
  and it does not show as the test's last run.

## 12. Several sessions at once

- A walk, a run and a proof each take a slot on the org (`npm run test:slots`). The cap is
  `caps.sessions` in the org's config, 1 when absent. A session that is refused waits; it does not go
  round.
- One chat per story works well: each edits its own test folder and the actions its story needs.
- **A proof watches only what its test imports** (instead of a git worktree per story):
  another chat may add or edit an action the test does not import while the proof runs. Two chats do not
  edit the same action file at the same time. An edit to `kit/` itself still touches every test: every
  script imports the kit, so it refuses every proof under way. (Files the kit loads only to list or inspect
  tests, such as `kit/deps.ts` for the dashboard's list, are not part of a run's files.)
- **Login As throws the operator's other sessions out for a moment, when it is made from the shared session.**
  Measured on 2026-12-12: the 401 reaches the other runs only when the switch starts from the operator's shared
  session (the token cookie every run's browser carries); from a session of the browser's own it reaches nobody.
  Every switch of the kit now takes its own session first, so a session, run or proof as a QA user (a persona,
  from the manifest or `--persona`) takes one ordinary slot and shares the org up to the cap like any other; two
  sign-ins as QA users only take turns for the seconds a switch lasts. The dashboard makes no Login As while
  sessions are at work. A failure "the org answered 401 to execute" in several runs at one moment is the sign
  to look for a Login As made some other way (the audit trail names who).
- **Measuring a new org's cap**: `npm run ui:sessions -- <org.json> --contexts 8` for the browser side
  (one token served twelve browser contexts with no eviction where it was measured). Then the same
  proven test side by side, two and then four, each started with `QA_KIT_PURPOSE=measure`: compare the
  checks signature and the step times with a solo run, and look for 401 in the logs. Only then raise
  `caps.sessions`, with the date and the runs in the config's note.

## 13. Records and cleanup

- Records are created on screen and deleted at the end **by ledger Id**, children first. Never by a name
  sweep. A query with an empty parent list once matched records with no parent on another project, and a
  delete built on it removed the wrong rows.
- **After the cleanup, confirm by a query that nothing of the run is left, and say the number.** "The
  records were deleted" was once said without the query, and was not true.
- A delete through the API is a soft delete: the row stays in the recycle bin. "Gone" is re-read.
- The platform makes rows the ledger does not hold (contact roles, team members, feed items); they go
  with their parents.
- Some records cannot be deleted while something references them, also from the recycle bin (a shared
  location record). Leave them, name them in the closing message.
- Deleting records that are not in this run's ledger needs the owner's word and a list of Ids.
- The user that cleans up needs the right to delete every kind of record the test makes. An org can
  block a delete by a trigger even for an administrator. `npm run write:verify` checks it for the standard objects of
  a quote before any test writes; for other kinds of record the first walk that makes them is where their
  deletion is first proven.

## 14. What must never happen

- **Production.** Never used. The write gate needs the org's own facts and a person's written reason.
- **Pressing a button without knowing what it starts.** In a test org approvals, emails and orders are
  part of what is tested and are pressed. Know first where they go: on another project test orders created
  real services in a downstream system that was not a sandbox. What a button files or sends is read in the
  org before its first use and written down; a callout that leaves for a live system is told to the owner.
- **A change to the org** for the test's convenience.
- **A secret in a log or a report.** Request bodies carry the page token. Redirect chains can carry a
  session Id in the path: print the host and a fixed label, never a full redirect path. Browser traces
  carry the session cookie; tracing is not used.
- **A push** without the owner's yes to the exact command.
- **Running a CLI with an unknown flag "to see the help".** The CLIs here refuse an unknown flag and
  start nothing; elsewhere that started a suite.

## 15. Closing

The closing message gives: the folder of the report that is the result; the verdict per criterion; each
finding with its status and what confirms it; the bugs outside the criteria, named as such; what belongs
to other stories and was left out; what was not tested and why; what was left in the org; what in the
tool or its documents got in the way.

Then leave the next chat better off:

- the test's `NOTES.md`: the scenarios as walked, what the org does, the table of versions;
- the action's note: what was found about the page;
- `SPEC.md`: a new fact about the org with its source and the date it was checked, and a gotcha when
  something cost time;
- a rule in `CLAUDE.md` only when the owner stated one. An idea heard on a call is "discussed", not a
  rule, until the owner confirms it.

## 16. Mistakes made here once

| What happened | What to do instead |
|---|---|
| A script was written before the page was ever opened | Walk first (section 4) |
| A record was moved by API to get the expected state | Test the org, never set it up; report the state and test on |
| Thirty FAILs for six findings, mostly the tester's assumptions | An expectation needs an owner; one finding is said once |
| "Nobody asked for it" about something the client had asked for | Read the project again with the results in hand |
| A missing price was called a FAIL while the design said N/A | Check the design before judging a value |
| A limit on parallel sessions was concluded from a few failed runs, three times | Find what happened at that second: server-call log, audit trail |
| "Records deleted" was reported without a query | Confirm by a query and say the number |
| Records made by the page on the side were not ledgered | Ledger everything the page makes; check with a query after the first walk |
| A proof was marked proven although a step had failed | The prover now refuses; a stopped run is never a result |
| A caption stated what the page did not show | Captions say only what is on screen |
| A measuring run looked like the story's result | Mark it with `QA_KIT_PURPOSE` |
| A toast was taken as proof of a save | The data is the end sign |
| A changed verdict was about to be blamed on a refactoring; the org had been loaded with records an hour before | Query the records' `CreatedDate` first |
