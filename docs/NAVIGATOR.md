# Navigator — a check that is about to fail waits for an answer

The tool drives a run: the browser, the session, the steps, the write gate, the ledger, cleanup, the
verdict. **Navigator mode adds one thing.** Where a step is about to fail, the run stops and waits.
Whoever is helping — a person, or a chat — looks at the page the run is on and answers: *check again*,
or *fail*. What was answered is written down; a run that then passed yields a **recipe**, and the tool
repeats that recipe with nobody helping. Two unattended repeats in a row, and the recipe is accepted.

```
automatic run   npm run e2e:ui -- <org.json> --scenario <name>                nobody is asked
trip            npm run e2e:ui -- <org.json> --scenario <name> --nav trip     a helper answers each pause
replay          npm run e2e:ui -- <org.json> --scenario <name> --nav replay   the recipe answers; nobody is asked
```

All three go through the same run with the same steps. The only difference is who answers the question
"this step is about to fail" — so a recipe cannot pass on a road the automatic run does not take.

`e2e:ui` writes to the org like any UI run. Navigator mode does not change what needs the owner's yes.

---

## What a helper can do — and the three things it cannot

A helper **looks** and **answers**. That is all, and each limit below is held by code and by a test that
fails if it is loosened.

| | |
|---|---|
| **It cannot touch the page.** | The only calls it can make are looks: `visibleText`, `screenshot`, `isButtonVisible`, `pathShows`, `disabledInSection`, `pageSays`. Pressing, typing, choosing, uploading, navigating, switching user and closing have no name it can use — and neither does `optionsOf`, which reads a picklist by opening it. The reason is the ledger: a record this tool creates is recorded when the org returns its Id to a *step*, and cleanup deletes by those Ids only. A press made by a helper would be in no ledger, and a caption does not say which control it reaches. |
| **It cannot repeat a step's `run`.** | `retry` makes the step's **check** again and nothing else. A step that creates a record finds it afterwards by the name it typed; run twice, it can take the first record for the second and leave the late one in no ledger. So a failure of `run` can be looked at, and answered only with `fail`. |
| **It cannot outrank the run's guards.** | The org's API headroom is asked before every retry — too little, and the run **stops**. A stop request ends a pause as a stop. The org ending the session while somebody is looking is reported as an interrupted run, not a failed step. |

So what is it for? For a check that would pass on a second look — a total that had not finished
recalculating, a status that had not rendered — and for saying, with the page in front of you, why a
step failed. It explains a failed `run`; it does not repair one.

---

## A trip, command by command

Start the run in one terminal. It prints its run id and how to ask about it:

```
npm run e2e:ui -- custom/<engagement>/org/<org>.json --scenario <name> --nav trip
   navigator  npm run nav -- status custom/<engagement>/org/<org>.json --run <runId>
```

When a step is about to fail the run prints `‖ paused` and waits (15 minutes unless `--nav-wait <seconds>`
says otherwise; after that the step fails as it would have). From another terminal:

```
npm run nav -- status <org.json> --run <runId>                      why it waits: the error, or the failed checks
npm run nav -- send   <org.json> --run <runId> visibleText          read the page
npm run nav -- send   <org.json> --run <runId> isButtonVisible "<caption>"
npm run nav -- send   <org.json> --run <runId> pageSays "<text>"
npm run nav -- send   <org.json> --run <runId> retry                check again now
npm run nav -- send   <org.json> --run <runId> retry --when-button "<caption>"   check again once that button is there
npm run nav -- send   <org.json> --run <runId> retry --when-text "<text>"        check again once the page says that
npm run nav -- send   <org.json> --run <runId> fail --reason "<why>"
```

`retry` with a condition has the *tool* read the page until the condition holds (up to a minute), then
make the check again. If it never holds, the run stays paused and says so.

`nav` opens no org and no browser. It reads and writes files in the run's own directory. Exit codes:
`0` ok, `1` refused, `2` bad usage.

---

## From a trip to an accepted recipe

```
trip PASSED after ≥ 1 pause   →  candidate            state/navigator/{org}/{scenario}/candidate.json   (not in git)
--nav replay, twice           →  two replay records   state/navigator/{org}/{scenario}/replays/{runId}.json
npm run nav -- promote        →  accepted recipe      recipes/{org}/{scenario}.json                     (in git — a person commits it)
```

A recipe entry says: *at this step, make the check again* — at once, or once the page shows something.

**Acceptance is arithmetic.** The two most recent replays of exactly these entries were both

- **clean** — the run passed, every pause had an entry, no wait ran out; and
- **exercised** — every entry was actually used in that run,

in two different runs. A run that never paused is clean and proves nothing about the recipe, so it does
not count. Changing an entry changes the recipe's hash and the count starts again.

`npm run nav -- recipe <org.json> --scenario <name>` shows the candidate, its replays and the count.

A trip and a replay change **no tracked file**: the candidate and the replay records live in `state/`,
which git ignores. Only `promote` writes into `recipes/`, and what it writes is then an ordinary change
for a person to read and commit.

A recipe never holds a value of one run — a record name a run typed, an Id the org returned — nor
anything redaction would change. Deriving refuses, and names what it refused.

---

## What is written, and what never is

```
reports/{runId}/nav/
├── state.json       running | paused | done · mode · org · run · the verdict and a one-line summary once done
├── pause.json       why it is waiting — present only while it waits
├── walk.jsonl       every call that reached the browser: who made it (tool | navigator | recipe), in which step, what came back
├── pauses.jsonl     each pause with what answered it
├── commands/0001.json …   the helper's commands, numbered
└── replies/0001.json  …   the answer to each, same number
```

In the report itself, a step that was answered carries a row saying how many times it was checked, and
two frames in its own sequence: *the page when the step failed* and *the page when the check was made
again*. A step whose check was not made again has the first frame only. A pass that was helped does not
read as a pass that was not.

Everything written is scrubbed first: credentials are replaced, and a word that travels an
authentication or redirect path is removed **whole** — the path, not only the value in it — whether
written plainly or percent-encoded. That applies to input too: `nav send` refuses to write a command
that carries one, and a run that finds such a file from another writer rewrites it and refuses it.

A command is **addressed** — org, run, pause. One that arrives after its pause has ended, or that was
built from another org's config, is refused as stale; it is never carried out against whatever is
waiting now. Commands that were already in the directory when a run opened are never carried out.

---

## What this does not do yet

- **No act on the page**, by a helper or by a recipe. An act bound to a step, to a checkable state of
  the page and to one unambiguous control is the next slice, and it needs its own design.
- **UI door only.** The API door, the dashboard and a bulk sweep do not offer navigator mode.
- **No values of one run in a recipe.** A condition that names this run's record cannot be kept.
