# How testing works here

A test is a folder with a script. The model writes the script; the kit supplies everything that must be the
same in every test; the runner and the dashboard replay the script with no model in the loop.

```
tests/<kind>/<id>/
  test.json     manifest: what it is, what it touches, whether the script is proven
  run.ts        the script — plain TypeScript, Playwright's own page, the kit
  NOTES.md      what was learned writing it (optional)
tests/INDEX.md  generated list of every test — read it before writing a new one
kit/            the shared library (this folder)
kit/examples/   two bare tests to copy from: example-org-check (read-only), example-story (on screen)
kit/PLAYBOOK.md how the work is really done: reading an org, walking a page, a glitch or a bug, judging
custom/<client>/actions/          one implementation per action in the org, each with a note beside it
custom/<client>/reports/<runId>/   one folder per run (not in git)
```

Kinds: `org` (read-only checks of the org), `catalog`, `pricing`, `scenario` (a business flow), `story`
(acceptance criteria of a Jira story; the id is the Jira key).

## From a task to a proven test

New here? Read the two examples first (`kit/examples/*/run.ts`, commented line by line) and run them:
`npm run test:run -- example-org-check`, `npm run test:run -- example-story --headed`. They create nothing
and run on any org. They are listed by `npm run test:list` as `example` and are not part of `tests/INDEX.md`.

The order matters: **the model walks the scenario itself first, and writes the script afterwards.**

1. **Look first.** `tests/INDEX.md` (search the Covers column), `SPEC.md` (orgs, gotchas), the actions in
   `custom/<client>/actions/`, and for a story its page in the project folder named in `CLAUDE.md` (agreed
   facts, open questions, earlier runs, design data). If a test already covers the task, run it or change it.
2. **Read the org and list the scenarios.** Read-only, the capture first: `npm run org:find -- <words>` or
   `--object <ApiName>` answers fields, configuration rows, rules and automation with no org call (PLAYBOOK §2);
   then the records and what the capture lacks (`run.soql` in a session, or `sf data query`; the Tooling API). Then write the
   scenarios into the test's `NOTES.md`: what is checked, whose expectation, the variants, what is left out.
   Half a page, shown in the first message; not a document to approve.
   `npm run test:new -- <kind> <id> "<title>"` scaffolds the folder.
3. **Explore, hands-on.** Open a live session and go through the scenario one act at a time, looking at the
   page after each (see *Exploring* below). This is where the scenario is designed, the page's quirks are
   found and the findings appear. Everything is recorded: video, a screenshot per act, `walk.jsonl`.
4. **Write the script** from the walk: `run.ts`. Expected values come from an independent source (story text,
   baseline, a stated rule) and every check names that source. What will be needed again goes into
   `custom/<client>/actions/`.
5. **Run.** `npm run test:run -- <id>` (add `--headed` to watch, `--keep` to leave the records).
6. **Prove.** `npm run test:prove -- <id>` replays it twice with no model. Two replays in a row that run to
   the end, clean up and judge every check alike set `"status": "proven"` (the verdict need not be PASS: a
   test that shows a real defect is proven when it shows it every time). Editing `run.ts` makes it a draft again.
   After a change to the code under the tests (the kit, `base/`, `scripts/lib/`, the actions, the engagement's
   `index.ts`, `policy/`, `scenarios/`, `engagement.json`, the org config; its `$` notes do not count), a proof is
   not redone: `npm run test:confirm -- <id>` replays the test once in the proof's own context (org, persona and
   parameters from the proof's record). One replay shows that the earlier result still reproduces on the current
   code; it is not a second proof. "The same result" is the result signature: every check row with the same
   status, under the same criterion and group, the same parts not run, the same verdict per criterion and overall
   (record Ids, run tags, quote numbers, dates and amounts in a row's name are masked; the values a row found are
   not compared). A proof made before 2026-12-03 has no result signature: it is compared once on its checks
   signature, verdict and per-criterion verdicts, and then holds the signature. The proof's record is not
   changed; `proven.confirmed` records the replay, and the list reads "proven, confirmed <day>". A different
   result leaves the manifest alone and names the criteria and rows that moved: a person decides whether the org
   changed or the code did.
   `npm run test:smoke` checks the kit itself in a few minutes: the two examples, then the engagement's writing
   smoke test (`"smokeTest"` in `custom/<client>/engagement.json`) once to its end and once stopped with SIGTERM
   right after its save was pressed (records looked up and ledgered, or recorded by the action first; report,
   cleanup, slot released). After each writing run the org itself is asked, read-only, whether anything with the
   run's name is left, and every run folder must hold its report, events, screenshots and video. Its runs are
   marked `smoke`, never a result. `--strict` refuses (exit 3) when there is no `"smokeTest"`, instead of checking
   only the read-only half.

   | What changed | Run |
   |---|---|
   | a test's own script, or a file beside it (not `NOTES.md`) | `npm run test:prove -- <that test>`, run directly: no separate run by hand first, `test:prove` is the replays |
   | a test's `test.json`: kind, door, persona, writes, params, acceptance, orgs, inputs or required | `npm run test:prove -- <that test>` |
   | a test's `NOTES.md`; in `test.json` the title, source, covers, related stories, status or proof records | nothing: they are not in the fingerprints |
   | an action in `custom/<client>/actions/` | `npm run test:affected` names the tests that import it, and prints the `test:confirm` (or `test:prove`) line for each |
   | only `kit/`, `base/` or `scripts/lib/` | `npm run verify`, then `npm run test:smoke`, then `npm run test:confirm -- <id>` for the tests that matter before a push |
   | the engagement's configuration or an org config | `npm run test:confirm -- <id>` for the tests on it; a `$` note alone needs nothing |
   | a release of the kit to another client | `npm run test:smoke -- --strict` on that client's org, then `test:prove` its first story |
   | everything | a full replay of every test, on a schedule, not by hand |

   **What a test stands on** (2026-12-03, `kit/deps.ts`): the files its `run.ts` imports, followed through every
   import (type-only imports are not: they are erased before a run), the files the engine loads by a computed path
   (the engagement's `index.ts` and `scenarios/index.ts`), the engagement's configuration and the org config.
   `npm run test:deps -- <id>` prints it by area. Its fingerprint is what a proof records (`proven.kit`), what the
   list compares ("proven on earlier code"), and **what a proof watches**: after each replay the prover reads that
   test's files again, refuses when one of them changed and names it, and goes on when an edit was elsewhere (an
   action the test does not import). `npm run test:affected [-- <git ref>]` lists the tests a change touches (the
   working tree against `HEAD`, or against the ref), each with the files that touch it, and the commands of this
   table. A proof recorded before 2026-12-03 holds the one fingerprint of all the code of that time, so it reads
   "proven on earlier code" once, until `test:confirm` records the test's own.
   **The two replays at the same time: `npm run test:prove -- <id> --parallel`** (2026-12-07,
   `kit/prove-parallel.ts`). The same proof, in half the time by the clock; each replay works on its own records
   (its own run id and tag) and deletes them by its own ledger. Every check of a proof holds as it is: both replays
   clean, the same judgement between them, the code the test stands on and the test's own fingerprints unchanged
   from before the first replay starts until the proof is recorded, one capture pinned for both; the record written
   is the one a sequential proof writes, the run ids in the order of the replays' numbers. The proof then holds two
   counted slots instead of one. The flag is opt-in and is refused, never turned into one replay after the other:
   for a test that signs in as a QA user with Login As (two replays as the same QA user at the same moment are not measured), together with
   `--wait` (the queue admits one slot at a turn), and when the org has fewer than two free slots. A replay that
   fails does not stop the other one, which runs to its end and cleans up; both outcomes are then said and the
   proof is refused. A stop (Ctrl-C) goes to both. Each replay's output is printed as one block when that replay
   ends, so the two do not interleave. A test with samples: the two replays of one sample run together, the
   samples one after another.
7. **Write down what was learned**: an org fact → `SPEC.md`; a better way to do an action → the action and
   its note; a page quirk of this test → its `NOTES.md`.

Then it is a regression asset: `npm run test:run`, or the **Tests** page of the dashboard
(`npm run launch -- custom/<client>/org/<org>.json`).

Script-first (write, run, read the failure, fix) is for changing a test whose pages are already known, not
for a first pass.

## Exploring

```bash
npm run test:explore -- start STORY-12                         # live session as the connected admin: video running, ledger on
npm run test:explore -- start STORY-12 --persona salesRep      # the same as a QA persona (Login As)
npm run test:explore -- do "create the customer and quote" 'return await kit.createCustomerAndQuote(run, { tag: "DEMO" })'
npm run test:explore -- look                                    # the page as an accessibility tree (roles and names)
npm run test:explore -- look '[role="dialog"]'                  # only a part of it
npm run test:explore -- do "open Browse Catalogs" 'await run.click(page.getByRole("button", { name: "Browse Catalogs" }), "Browse Catalogs")'
npm run test:explore -- stop                                    # report, cleanup by ledger, exit
```

`do "<what I am doing>" '<code>'` (or `--file <path>` for a longer act, the same one act) runs the code as the body of `async (run, page, kit) => { … }` inside the
session: `run` is the run object below, `page` is Playwright's page, `kit` holds every action of
`custom/<client>/actions/` (its `index.ts`). The code is plain JavaScript: TypeScript syntax such as `as any`
is refused. It returns the result, the path of the screenshot taken after the act (open it to see the page)
and where the page is. Each act is a step of the run and a line of `walk.jsonl` with its code, so the walk is
both the evidence of the exploration and the draft of the script.

Several stories can be worked on at once, one session per test, up to the org's cap (`npm run test:slots`
shows who is at work and the cap; `SPEC.md` §3 has what was measured). With more than one explore session open,
`do`, `look` and `stop` take `--session <test id>`. A session that is refused a slot says who holds them: wait,
do not go round it. A proof as the operator takes one ordinary slot like a run and shares the org up to the cap.
A session, run or proof **as a QA user** (a persona) takes a slot like any other since 2026-12-12: its Login As is
made from a session of the browser's own, which was measured to leave the other runs alone (`SPEC.md` §6); two
such sign-ins only take turns for the seconds a switch lasts. A running proof is refused only
when a file in that test's own dependencies changes (`npm run test:deps -- <id>` lists them); an edit to an action,
or to a `kit/` file the test does not import (`kit/cli.ts`, `kit/deps.ts`), does not touch it.

## A script

```ts
import { test } from "@kit";
import { createCustomerAndQuote } from "@actions/customer-quote";

test(__dirname, async (run) => {
  const made = await run.step("Create a customer and its quote on screen", () => createCustomerAndQuote(run, { tag: "DEMO" }));
  const quote = (await run.snap("quote", `SELECT QuoteNumber FROM Quote WHERE Id = '${made.quoteId}'`))[0];

  const page = await run.browser();                       // signed in as the operator (or the manifest's persona), video running
  await run.step("Open the quote", async () => {
    await run.goto(run.recordPath("Quote", made.quoteId));
    run.check("The page shows the quote number", { expected: quote.QuoteNumber, actual: …, source: "SOQL Quote.QuoteNumber" });
    await run.shot("Quote opened");
  }, { end: async () => (await page.getByRole("tab", { name: "Lines" }).count()) > 0 });
});
```

| Call | What it does |
|---|---|
| `run.step(name, fn, { door, end })` | A named step in the report and the progress stream. `door` (`ui`, `api`, `read`) is shown per step, so set-up done through the API in a UI test is visible. `end` is the step's end sign: false before, waited for after. A throw fails the step, takes a screenshot of the failure and stops the test; the report and cleanup still happen. |
| `run.check(name, { expected, actual, source, ok? })` | One expectation. `source` is required. `ok` overrides equality for "at least" and the like. |
| `run.blocked(name, { reason, tried })` | "Cannot be checked". Must name one situation and what was tried to rule out a fault in the test. Listed first in the report. |
| `run.question(name, { question, observed })` | The story or design leaves it open: a question for the owner, not a failure. |
| `run.soql(q)` / `run.snap(name, q)` | A query as the operator. `snap` keeps the query text and rows as evidence in `soql/` and in the report. |
| `run.browser()` → `page` | Playwright's page, signed in by session cookie as the persona (Login As), video running. `run.goto(path)`, `run.recordPath(sobject, id)`, `run.settled()` (waits for the page's server calls to stop). |
| `run.click(locator, what)` | Boxes the element, captions "press …", holds, clicks, waits, and returns how many server calls the click caused (0 = it was not taken). |
| `run.mark(locator, label, kind)` / `run.shot(caption)` | A box in the video and screenshots (`expect`, `pass`, `fail`); a captioned screenshot attached to the current step. |
| `run.write()` / `run.created(sobject, id)` | The gated, ledgered write session; a record made on screen goes into the ledger with `created`. |
| `run.log(text)` | A line in the progress stream. |

| `run.finding(title, { kind, text, ac?, step?, screenshot?, queries? })` | One thing the test found, said once: `FAIL` or `INFO` (see *Judging*). Its status badge in the report jumps to the step it is made in (or `step`), and to one screenshot of it when `screenshot` gives words of that screenshot's caption. `queries` names kept queries (`run.snap`): a second badge, "the org's answer", opens them. |
| `run.acResult(ac, text)` / `run.data(label, value)` | The sentence shown beside an acceptance criterion in the report; a row of the report's Test Data card (the quote made, products, prices seen). |
| `run.quiet(what)` | Before a read that backs "nothing changed": waits for the page to go quiet, once more for longer, and fails the step if it never does. |
| `run.type(locator, value, what)` / `run.show(locator, text, kind)` | Type into a field, and point at a result, the way the video needs it: boxed, captioned, held. |
| `run.notRun(name, { why })` | A part this run did not cover: a row of the report's Not tested section. |

Verdict: FAIL if any check or step failed or a FAIL finding was made; PASS if something was checked and held;
INFO if nothing was checked. Exit codes 0 (PASS), 1 (FAIL), 3 (INFO: nothing was checked), 2 (could not run), 4 (the run's records were not all deleted, whatever the verdict; the verdict is in the report), 130 and 143 (stopped by Ctrl-C or by Stop: the run finished its report and deleted its records first).

## Inputs, samples, the queue, required assertions (opt-in, 2026-12-04)

Each part is opt-in: a test whose `test.json` has neither `inputs`
nor `required`, run without `--wait`, runs, proves, confirms and fingerprints exactly as before. The walk
(`test:explore`) is never queued.

**Declaring inputs.** `test.json` → `"inputs"`: `version`, `title`, `describe`, `stages`, `end`, `fields`, `doors`
(per stage, `ui` and/or `api`) and `samples` (`{ id, door, values }`) (`kit/inputs.ts` checks it when the
manifest is read). The declaration and its samples enter the manifest's fingerprint, so adding or changing them is a
new version of the test, proven again.

**Running with inputs.** `npm run test:run -- <id> --sample <sample>`, or `--inputs <file>` (JSON of the declared
fields); with neither, the first sample. Values that do not fit are refused before a slot is taken (exit 2), and so
is either flag on a test that declares no inputs. In the script: `run.inputs` (`{ sample, values, runDoor, end, door,
sha }`, null for a test without inputs). The run folder gets `inputs.json`; the script records its plan with
`run.recordPlan(plan)` (`plan.json`; `planRun` and `applyLive` of `kit/plan.ts`) and each stage's reading with
`run.observe(observation)` (`observations/<stage>.json`; a value never read throws and the run stops).
`report.json` and the `done` line carry `context.inputs = { sample, sha }`. A run with values of its own, or of a
sample other than the first, is never the test's last result in its default context. With values of its own a run
may also take `--door ui|api` and `--end <stage>` (a sample: `--end` only), checked against the declaration (an end
not allowed, a door the end stage does not take: exit 2); `test:prove` refuses both.

**The plan and the stage checks, in a script** (2026-12-04, after the first universal scenario):
`readRunCapture(run)` (`kit/capture.ts`) reads the capture the run plans from, the pinned one during a proof (the
prover sets `QA_KIT_CAPTURE` to `current`'s id before replay 1, so both replays plan from one capture);
`planRun(capture, run.inputs.values, rules, …)` takes the run's values as they are (`planValues` checks their shape, no
cast). The plan says per product what the org is expected to do (`outcome`: `line`, `notOffered` by a
disqualification in force, `refused` by the client's rule), `expectedLines`, each attribute's data type and how it
is compared (`compareAs`, `expected`: "1.50" of a Currency attribute is 1.5), and a promotion's code, name and the key
a line is matched by (`promotionMatch` in the rules, name by default). The class is `refused-<cur>` when no product is
expected to become a line, `mixed-<cur>` when some are. `stageChecks(plan, observations, { door: run.inputs.door, end:
run.inputs.end, endRules, criteria, stage })` gives the rows of one stage (each row carries `stage` and `measure`), so
each lands in the step that shows it. A product not offered is judged at the lines stage from the observation's
`offered` (screen door only: `{ "<code>": false }` when the catalog answered "No results found"). Attribute rows of a
line that the capture does not list for its product (a bundle component's empty fee rows) are not judged. Every row
is judged by equality (`equals`, `count`, `exists`), so any of them can be required; the one exception is the org's
refusal message (`contains`). A planned line that is missing still gets its rows, with no value: a judged FAIL.

**Proof per sample.** `npm run test:prove -- <id>` proves every sample in turn (two replays each), or one with
`--sample <id>`; `--inputs` is refused (values of one's own prove nothing). Each sample's record is
`proven.samples[<id>]`; the test reads "proven" when every declared sample is, "proven k of n samples" before.
`npm run test:confirm -- <id> [--sample <id>]` confirms each proven sample with one replay.

**Waiting in the queue.** When the org is full, `--wait` on `test:run`, `test:prove` or `test:confirm` waits in the
org's queue (`state/queue/<org>/`, first in, first out) instead of exiting 2, and starts when its turn comes; Ctrl-C
while waiting (or during an attempt that is then refused at admission) leaves the queue and starts nothing more. A
run **without** `--wait` is admitted exactly as before, by the slot rules alone, whatever waits (`PLAIN_TAKER =
"admit"` in `kit/queue.ts`, the default until the engagement's owner decides): first in, first out is promised only among
runs that wait. The other value, `"refuse"`, refuses such a run while entries wait ("N run(s) are waiting on <org>;
join with --wait", exit 2). A `--wait` that could never run (a confirmation of a test that is not proven, values that
do not fit) is refused before it joins the queue. `npm run test:queue [-- --org <name>]` lists the queue,
`npm run test:queue -- remove <entry>` takes one out (a started run is stopped first); `npm run test:slots` shows
the queue too when it holds entries. A replay inside a proof is admitted beside its proof before the queue is asked.

**Required assertions.** `test.json` → `"required"`: the checks a run must judge, each
`{ "ac", "group"?, "check", "expected", "evidence", "applies"? }`. `expected` is a value or
`{ "from": "plan:<path>" }`; `evidence` is `{ "query": "<snap name>", "where": {…}, "field": "<path>" }` (exactly one
matching row of a kept answer), `{ "query", "where", "aggregate": "count" | "exists" | "sum:<field>" }` (an empty
answer is 0 or false), or `{ "shown": "<name>" }` (what the page showed, recorded by `run.observe`); `applies` is
`"always"` or, for a test with inputs, `{ "doors", "classes" }`. The kit compares the expectation with the evidence
itself, by equality: the row must carry that status (a PASS forced with `ok` over a value the evidence and the
expectation disagree on does not count; `ok` stays free for checks that are not required). A `sum` over rows that
never selected the field is refused, and over rows where it is null only is null, not 0. More generally, every field
the evidence names (in `where`, the result field, a sum; `Product2.Name` as well) must have been read in every row it
considers, or the assertion is refused as not acquired; a relationship read and empty is null, an empty answer is
evidence. The evidence, the plan, the observations, the inputs and the declaration are the run's own copies:
changing what `snap`, `observe`, `run.plan`, `run.observations`, `run.inputs` or `run.manifest` give the script does not
change what is judged. A run that omits one, gives it
INFO, changes its expectation (`run.check`'s `from` names the plan path it took), or judges a value its evidence does
not hold is
**NOT A RESULT**: it ends on the RUN STOPPED path, and `test:prove` and `test:confirm` refuse it. Adopting
`required` is a new version of the test.

**Required per class, not per product** (2026-12-04). `"each": "<role>"` writes an assertion once for every member of
a role of the plan's products: `product`, `sold`, `unsold`, `notOffered`, `priced`, `promotion` (tokens `{code}`,
`{name}`, `{index}`), `component` (`{code}`, `{root}`, `{rootName}`) and `attribute` (`{code}`, `{name}`,
`{attribute}`, `{label}`). `check` (and `group`, and a `shown` name) are templates that must name the member's
tokens, so each member's row is its own; `plan:@.<path>` is the member's plan record, `plan:@product.<path>` its
product's, in `expected` and in `where`. Example: `{ "ac": "AC3", "each": "sold", "check": "{code}: quantity",
"expected": { "from": "plan:@.quantity" }, "evidence": { "query": "lines: quote line items", "where": {
"Product2.ProductCode": "plan:@.code", "ParentQuoteLineItemId": null }, "field": "Quantity", "ifNone": null } }`. Then
any product of a proven class is judged by the same assertions as the sample's own; each guarantee above holds per
member, and two members with one identity are refused. `where` takes a value, `null`, a plan value,
`{ "notNull": true }` or `{ "in": [...] }`; a field never read is refused under any of them. A field's evidence may say
`"as": "number" | "text" | "plan:@.compareAs"` (compared by the attribute's data type) and `"ifNone": null` (no row
matching is no value, for the rows the stage checks make with no value when a line is missing). `{ "offered":
"plan:@.code" }` reads the observation's `offered`. One identity twice is refused only when both `applies` can hold
for one run (their doors and classes meet).

**Several slots per process.** `takeSlot(org, { …, tag })` takes `<pid>.<tag>.json` beside `<pid>.json`; each counts,
and an `alone` one keeps its siblings out. For the dashboard's runs of the old routes. A slot and a queue
entry carry `resource: "browser"`, the one value today.

**The recovery record.** At its start a run writes `recovery/<org>/runs/<run id>.json` (pid and start time, ledger,
nested run ids) and removes it once its report is written; one left behind is a run killed without its end. Nothing
reads it yet (a recoverer is planned). `report.json` lists the nested run ids under `nested`: **the one addition to
the report of a test without inputs or required assertions** (for a test whose actions start a nested run, such as the
old quote flow); the result signature does not see it, and nothing else in `report.json` changes
(`kit/run-finish.test.ts`). A slot taken twice with the same tag is refused, and a slot handle releases only its own
acquisition.

## Judging: PASS, FAIL, INFO

Three statuses, everywhere: checks, findings, acceptance criteria, the test. Learned on
the first story: the first script reported 30 failed checks for what were six findings, most of them the tester's
own assumptions, under seven different labels.

- **FAIL means it really does not work**, against an expectation that has an owner (the words of an
  acceptance criterion, a value of the design, the org's own configuration, an agreed decision), **and it is
  the org's doing, not this tool's**. Before a FAIL: do it again the way a person would, try another user or
  other data, read the rule. A FAIL names what to do and, when it breaks a criterion, carries its `ac`.
- **What does not work is a bug, also outside the story's criteria**. Such a defect is a
  FAIL finding (no `ac`) with a failed check in the step that shows it; the criteria keep their own status and
  the banner reads "FAILED: N finding(s) outside the acceptance criteria". A report is never green over a known
  defect.
- **INFO is a fact the reader needs that is not a defect**: a difference in spelling (a promotion that exists
  with the right code, currency, product and settings under a name with a hyphen is present); a known platform
  case already raised with Salesforce; a settled decision. A part not run goes under Not tested (`run.notRun`).
- **Only this story's findings go into its report.** What another story or a later phase owns is not tested
  and not reported here; it goes into the closing message and the test's `NOTES.md`. A bug the test ran into
  on its way does go in, as above.
- **What the tester assumed is not a check**, and before calling something an assumption, read the org and
  the project: "this column should show the current promotion" looked like the tester's own idea until the
  description of the flow that fills it said the same; "nobody asked for this box" was wrong, the client
  had asked at a demo.
- **One finding is said once.** Twenty-four rows showing the same lagging column are one finding with the
  count in its text. Make it inside the step that shows it; when it can only be worded after the last step,
  give it that step's number (`run.finding(title, { …, step })`). The counts go into the criterion's result.
- **Before a status is given, read the project again** with the results in hand: the story's page and its
  meetings in the project folder (search the finding's own words), earlier reports, `SPEC.md` §6. They hold the
  owner of an expectation, the team's decisions and the cases already raised; a decision found there is carried
  over, and a finding of an earlier run is still done again before it is reported.
- A criterion is FAIL when any of its rows failed; its result sentence says how much holds ("11 of 12").
- **Every result carries its proof**: each PASS, FAIL and INFO, and each finding, has its
  evidence in the report (the value read, the query), a screenshot of the page that shows it, and its moment in
  the video. A finding is made inside the step that shows it, so its badge leads to the screenshots. When no page shows
  the fact in a way a reader understands, the proof is an API check: the query and its answer in the report,
  the finding saying "read through the API", and the same check for every variant so that a pass stands beside
  the fail (a quote's price book: no quote page shows it; the quote in one currency passes, the quote in the other fails). A caption
  never states what the page does not show. Learned on the first story: a caption said "Standard Price Book" over a
  page that did not show it; then a screenshot of the opportunity's Products list, which does name the price book,
  proved to tell a reader nothing.
- **A proven script is not changed between runs.** What a run does is fixed by the script; a change of scope
  (a variant dropped, a step added) is a new version, proven again, and the closing message says what changed
  and why the video is shorter or longer.

## Through the screen, like a person

When a test is about what a user does (a quote made, a product added, a promotion applied), every such act
is done on screen, as a person does it: open the page, fill the fields, press the buttons. Reading the org to check or to keep evidence (SOQL, API) is fine and is how a result is
confirmed.

**We test the org, we do not set it up**. A test never changes configuration, and never
changes a record to get the state it expected: if the org puts a quote into the wrong price book,
the test goes on with that quote and says so; it does not move the quote to another price book through the
API. The only writes a test makes are the records a user would make in the scenario, through the screen, and
they are deleted at the end. A change to the org itself (a permission, a share, a setting) is never part of a
test and needs the engagement owner's word each time.

Tests run as the connected admin by default for now; a seller's rights are a separate question. A test that
names a persona still takes `--persona operator` to run as the admin.

## Steps

- A step is one thing a person would say they did ("apply promotion X to line Y"), named in those words, with
  the currency or quote in the name when the test has more than one.
- The end sign of a step that saves is the data (a query), never a toast: the page says "was updated" also
  when nothing changed.
- **The video shows every act.** Every click goes through `run.click` (box, "press …", hold), every typed
  value through `run.type`, every result that matters through `run.show` (green box on what appeared). A
  plain `locator.click()` in an action is a moment of video nobody can follow. Each step card in the report
  links to its place in the video.
- A screenshot is taken where a reader needs to see the page: before the act (with the element marked) and after
  it (with the result in the caption).
- Set-up is done on screen, as the connected admin unless the task names a persona. The API is for reading and
  for evidence. A step that does go through the API is marked `door: "api"`, so the report shows it.
- A step that takes over a minute is looked into before the test is proven (seen: a call the page never gets
  an answer to held every wait to its limit; `run.settled()` now leaves such a call behind after 8 s).

## The report

`report.html` opens with the answer, then the proof, in this order: header (what was tested, as whom, when) →
verdict banner (`NOT PASSED: AC2`) → Test Configuration and Test Data → **Acceptance Criteria — Results**
(the criterion's words from `test.json` `acceptance`, one sentence of result, PASS or FAIL) → **Findings**
(one row each, FAIL or INFO) → **Not tested** → video → steps with screenshots → every check with expected, actual
and source → queries kept as evidence. Pressing a status badge of a criterion or a finding jumps to its
proof: the criterion's checks, the step where the finding was made. The video is a file beside the report
(`video/<id>.webm`), not inside it; the run folder is the unit. A story's `test.json` carries `acceptance`
(the criteria word for word) and `related` (the Jira parent and sibling stories).
