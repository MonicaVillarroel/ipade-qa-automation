# How it works: the arrangement, and every setting

**How to read this page.** Section 1 tells the life of one test and who does each part. Sections 2 and 3 say
where everything lives and how the tool finds the client's side. Section 4 lists every setting, file by file,
as tables. Sections 5 to 9 cover proof and admission, the dashboard, what git does not keep, updating, and the
known limits. Every statement was checked against the code; where it could not be, the page says
**not verified**. In paths, `<client>` is the client's folder under `custom/` (in a fresh template it is
`template-client`) and `<org>` is an org config's name (in a fresh template, the placeholder `example-sandbox`).

Read beside it: [`../kit/README.md`](../kit/README.md) (the calls a script makes),
[`../kit/PLAYBOOK.md`](../kit/PLAYBOOK.md) (the craft), [`NEW-PROJECT.md`](NEW-PROJECT.md) (setting up a client
step by step), [`DATA-LAYOUT.md`](DATA-LAYOUT.md) (where data is written), [`MODULE-MAP.md`](MODULE-MAP.md)
(who may import whom).

---

## 1. The three workers and the life of a test

| Worker | What it is | What it does |
|---|---|---|
| **The person** | the QA engineer | gives the task, signs in to the org, decides what only a person may decide (writes allowed on an org, a change to the org, a push), reads the result |
| **The model** | Claude Code, in a chat opened in the repository | reads, walks the scenario in the org, writes the script and the actions, judges, writes the notes |
| **The tool** | this repository's code (`kit/`, `base/`, `scripts/`) | signs in, records, keeps the ledger and deletes by it, admits runs, replays scripts, proves, renders reports, serves the dashboard; no model inside |

The life of one test, in order:

| # | Stage | Who | Commands and files |
|---|---|---|---|
| 1 | **Task**: one sentence, such as "test story ABC-12" | person | none |
| 2 | **Read the project**: the story, its siblings, the design, earlier notes | model | `npm run test:project -- ABC-12` prints where the story's folder is (`kit/project.ts`); `tests/INDEX.md`; the notes beside the actions |
| 3 | **Read the org**, read-only, starting from the capture | model | `npm run org:find -- <words>` or `--object <ApiName>` (no org call); `npm run discover -- custom/<client>/org/<org>.json` refreshes the capture when it is older than seven days or the task depends on a recent change |
| 4 | **List the scenarios** in the test's `NOTES.md`: what is checked, whose expectation, the variants, what is out | model | `npm run test:new -- <kind> <id> "<title>"` writes `tests/<kind>/<id>/` with `test.json`, `run.ts`, `NOTES.md` (`kit/scaffold.ts`) |
| 5 | **Walk** every variant by hand in a recorded live session, one act at a time | model (the tool records) | `npm run test:explore -- start <id>`, then `do`, `look`, `status`, `stop` (`kit/explore.ts`); every act goes to the run folder's `walk.jsonl` with a screenshot |
| 6 | **Write the script** from the walk, on the kit; reusable acts go into the client's actions | model | `run.ts` imports `test` from `@kit` and actions as `@actions/<name>`; an action is `custom/<client>/actions/<name>.ts` with a note `<name>.md` |
| 7 | **Run** it once | tool, started by the model | `npm run test:run -- <id> [--headed] [--keep]` |
| 8 | **Judge**: PASS, FAIL or INFO per criterion and finding, each with its proof | model, written into the script | `run.check`, `run.finding`, `run.acResult` (see [`../kit/README.md`](../kit/README.md)) |
| 9 | **Prove**: two clean replays that judge alike set `"status": "proven"` | tool | `npm run test:prove -- <id> [--parallel]` (section 5) |
| 10 | **Regression runs**, with no model | tool, started by the person | `npm run test:run -- <id>`, or the dashboard's **Run Tests** page (section 6) |
| 11 | **Confirm after a tool change**: one replay shows the proof's result still reproduces | tool | `npm run test:affected` names the tests a change touches; `npm run test:confirm -- <id>`; after a change to `kit/`, `npm run test:smoke` |

The person's sign-in is the Salesforce CLI's (`sf org login web -a <alias>`); the tool reads the token through
the alias and never stores a password or token. Records a run creates are written to a ledger by Id and
deleted by that Id at the end of the run, also when it is stopped.

---

## 2. The folders

| Path | Side | Holds |
|---|---|---|
| `kit/` | tool | The test kit: the run object (`run.ts`), the runner and its commands (`cli.ts`), the live session (`explore.ts`), manifests (`manifest.ts`), slots (`slots.ts`), the queue (`queue.ts`), proof (`prove-guard.ts`, `prove-parallel.ts`), confirmation (`confirm.ts`), smoke check (`smoke.ts`, `smoke-check/`), dependencies (`deps.ts`), project lookup (`project.ts`), capture search (`find.ts`), inputs and required assertions (`inputs.ts`, `required.ts`, `plan.ts`, `stage-checks.ts`), captions and waiting (`show.ts`, `wait.ts`). `examples/` holds two bare tests that name no org. `README.md` and `PLAYBOOK.md` are its guides. |
| `base/` | tool | The engine, eleven modules (`@rlm/*` aliases). |
| `scripts/` | tool | Command-line entry points, the git hooks (`hooks/`), shared helpers and contract tests (`lib/`), set-up for each platform (`setup.sh`, `setup.ps1`, `setup.cmd`, `setup.mjs`), `template-export.mjs`. |
| `custom/<client>/` | client | Everything the client brings (below). |
| `tests/<kind>/<id>/` | client | One folder per test: `test.json` (the manifest, section 4.9), `run.ts` (the script), `NOTES.md` (scenarios, what was learned, the table of versions). Any other file beside `run.ts` is part of the script's fingerprint. Kinds: `org`, `catalog`, `pricing`, `scenario`, `story`. `tests/INDEX.md` is generated by `npm run test:index`. |
| `docs/` | tool | Engine documents; `docs/spec/` holds the report format and UI rules; `STRUCTURE.md` is generated by `npm run tree`. |
| `custom/_examples/` | template | `custom/_examples/sample-actions/`: 19 sample actions (`.ts`, most with a `.md` note) learned on another org, and a `README.md` on how to copy one into `custom/<client>/actions/`. Named by the example client's `actions/index.ts`. Not part of the build: `tsconfig.json` does not include `custom/_examples/`, so nothing type-checks or runs them until they are copied; each must be walked on your own org before use. |
| `template/` | tool | `export.json` (what the tool is, for `template-export.mjs`) and `files/` (files that exist only in a template, laid out as they land). Section 8. |

The modules of `base/` (tiers and allowed imports: [`MODULE-MAP.md`](MODULE-MAP.md)):

| Module | One line |
|---|---|
| `rlm-contracts` | Types, port interfaces and the path builders (`paths.ts`); no I/O. |
| `rlm-infra` | Org connection through the sf CLI or an External Client App, Login As, the org-config loader with the local identity, the write gate, the ledger, locks, limits, logging, `.env` loading and redaction. |
| `rlm-report` | The report renderer (HTML, JSON, YAML); knows nothing about orgs. |
| `rlm-platform` | Static platform knowledge: the axis registry (objects, keys, fields) and per-release facts. |
| `rlm-discovery` | Read-only capture of an org: probe, describe, scope, read; also the search behind `org:find`. |
| `rlm-runtime` | The only module that writes to an org: the write session behind the gate, naming, cleanup by recorded Id, the steps of the older fixed flow. |
| `rlm-check` | Read-only checks of configuration with a verdict decided by code. |
| `rlm-baseline` | Freeze, compare, severity, verdict over captured rows; never touches an org. |
| `rlm-run` | Orchestration: discovery runs, comparisons, the older fixed quote flow and its bulk sweep, the navigator. |
| `rlm-ui-test` | The browser: session building, Login As in the browser, the label-based Lightning driver. |
| `rlm-app` | The dashboard: a plain `node:http` server and static pages. |

Inside `custom/<client>/` (the client's side):

| Path | In git | Holds |
|---|---|---|
| `engagement.json` | yes | Facts the shared code needs (4.1). |
| `org/<org>.json` | yes | One file per org (4.2). `org/example.json` is the annotated template: the listings of org configs skip it, but `defaultOrg`'s fallback counts it (4.1, 4.2). |
| `ENGAGEMENT.md` | yes | The client's own notes on its policies (why a port was overridden); read by people, not by code. |
| `local/identity/<org>.json` | no | A person's own alias, username and persona users (4.3). |
| `index.ts` | yes | The composition root: `export const ports` (4.5). |
| `policy/` | yes | The port implementations `index.ts` wires (at least `naming.ts`). |
| `scenarios/index.ts` | yes | Quote scenarios of the older fixed flow (4.5, 4.5a). |
| `steps/` | yes | Client-specific steps spliced into those scenarios. |
| `actions/` | yes | One implementation per action in the client's org, each with a `.md` note; `index.ts` re-exports all of them for the live session. |
| `expect/price-book.ts` | yes | Optional: `planRules` for the plan of tests with inputs; read by `scripts/serve.ts` for the dashboard's choices; a test's script may import it to plan (4.7a). |
| `picker-fields.json` | yes | Optional: the client's extra fields in the dashboard's product picker (4.6). |
| `project/` | yes | Optional: the stories kept in the repository when they are kept nowhere else (`stories/<key>/story.md`, `design/`, `decisions.md`); read only when `engagement.json` has no `project`. |
| `examples/<id>.json` | yes | What this client proved about the tool's two examples (4.8). |
| `kit-deps.json` | yes | The recorded dependency map of every test (4.8, 5.7). |
| `template-export.json` | yes | The client's own edits and extra words for a template export (8b). |
| `baselines/<org>/` | yes | Frozen catalog and priced baselines (`npm run freeze`). |
| `checks/`, `data/`, `recipes/` | yes | Optional: a client's own comparators, fixtures (`data/locations/` CSVs of the older flow), navigator recipes. |
| `artifacts/`, `reports/`, `recovery/`, `state/`, `local/` | no | Captures, run folders, ledgers, slots and queue, identities (section 7). |

---

## 3. The boundary between tool and client

**How the tool finds the client.** It never names it:

- `kit/manifest.ts` takes the one directory under `custom/` that has an `org/` folder. With several, it
  refuses ("several engagements under custom/") unless `QA_ENGAGEMENT=<name>` names one. With none, it refuses
  ("no engagement: custom/<client>/org/ does not exist"). From that directory come `ENGAGEMENT_ROOT`,
  `ENGAGEMENT_PATH` (`custom/<name>`) and `ACTIONS_ROOT`.
- Run data (reports, ledgers, slots, the queue, identities) is always the **main checkout's**: when the code runs
  from a git worktree under `.worktrees/` or `.claude/worktrees/`, `ENGAGEMENT_ROOT` points back at the main
  checkout, so every chat on the machine sees the same slots. The actions are the worktree's own code.
- `tsconfig.json` maps `"@actions/*"` to `custom/<client>/actions/*`. A script imports an action as
  `@actions/<name>`; the live session loads `actions/index.ts` and hands it to the walker as `kit`.
- `scripts/lib/engagement.ts` loads the client's code by a path computed from the engagement root:
  `loadEngagementPorts(root)` imports `index.ts` and returns `ports` (absent file or no `ports` export: base
  defaults, with a notice; a file that fails to import: the run refuses); `loadScenarioModule(root)` imports
  `scenarios/index.ts` (absent: no scenarios; present but broken, or `scenarios` not an array: refused). Every
  kit run calls `loadEngagementPorts` (`kit/run.ts`). The engagement's `axes` are registered there too.

**The test that keeps it**: `scripts/lib/client-boundary.contract.test.mjs`, part of `npm test` and so of
`npm run verify` (not of the pre-commit hook). It checks, over the files git tracks under `kit/`, `base/` and
`scripts/` with a text extension (`.ts .mjs .cjs .js .json .md .html .css .sh .ps1 .cmd .command .py .yml .yaml`):

1. every engagement's `engagement.json` lists a non-empty `clientWords`;
2. no line holds a word of `clientWords`, compared without regard to case;
3. no line names an engagement's directory as `custom/<name>/`, and no code file (any of those extensions
   except `.md`) imports or requires `@actions/`;
4. `tsconfig.json` maps `@actions/*` to `custom/<x>/actions/*`, `<x>` is an engagement here, and
   `custom/<x>/actions/index.ts` exists;
5. the word check itself sees a planted word.

It does not see a client's fact written without one of its words (a product name, a page label used as an
example). `tests/` and `custom/` are never checked: they are the client's.

---

## 4. Every configuration point

Keys that start with `$` are notes in every JSON file below: the org-config loader, `kit/deps.ts` fingerprints
and the template export ignore them. A `$` note never needs a proof or a confirmation.

### 4.1 `custom/<client>/engagement.json`

| Key | Meaning | Read by | Default when absent | Example |
|---|---|---|---|---|
| `defaultOrg` | The org a command works on when none is named; an org config's name. Not checked against the files in `org/`: a name with no config fails later, where the config is opened. | `kit/manifest.ts` (`defaultOrg()`): `test:new` (the new test's `orgs`), `test:smoke`, `test:slots`, `test:queue`, `org:find`, and the order of an example's orgs; `template-export.mjs` (as a client word) | the fallback counts **every** `.json` in `org/`, `example.json` included (`kit/manifest.ts:59`): it applies only when `org/` holds exactly one `.json` file. One real config plus the template's `example.json` is two files, so `defaultOrg` is needed; without it those commands refuse ("no default org: add \"defaultOrg\" …") | `"example-sandbox"` |
| `clientWords` | Words that mark text as this client's; must not appear in `kit/`, `base/`, `scripts/`. | the boundary test; `template-export.mjs` | the boundary test fails ("must list clientWords") | `["<client>", "<field prefix>", "<tracker key>", "<record prefix>"]` |
| `project.path` | Where the project's knowledge is: absolute, `~/…`, or relative to the repository root. | `kit/project.ts` (`test:project`); `template-export.mjs` (the folder's name becomes a client word) | `custom/<client>/project/` when it exists, else "nothing is configured" (`test:project` exits 3) | `"~/Projects/<client>-analysis"` |
| `project.stories` | One story's folder inside `path`, `{key}` for the key. | `kit/project.ts` | `"stories/{key}"` | `"stories/{key}"` |
| `project.notes` | Free words for the reader. | printed by `test:project` | none | `"Meetings in meetings/"` |
| `smokeTest` | Id of the client's writing smoke test, run by stages 3 and 4 of `test:smoke`. When present it must be a non-empty string naming an existing test of the client (not an example) whose `writes` is not empty; anything else stops `test:smoke` with the reason. | `kit/cli.ts`, `kit/smoke.ts` | plain `test:smoke`: stages 1 and 2 only, a notice, exit 0 when they pass; `test:smoke -- --strict`: refused **before anything runs**, exit 3 (`kit/smoke.ts:61`, `kit/cli.ts:870`) | `"kit-smoke"` |
| `jira` | Optional: the project's tracker, `{ site, project, credentials, acceptance }`. `site` is `https://<name>.atlassian.net`, `project` the key, `credentials` a file outside the repository holding `JIRA_EMAIL=` and `JIRA_API_TOKEN=`, `acceptance` the name of the field with the acceptance criteria. The page of `custom/<client>/project/jira/` says how to set it up. | `scripts/lib/jira-api.mjs` (`jira:pull`, `jira -- files`, `jira:post`); `test:project` refreshes the export through it | those commands say what is missing and do nothing; a browser export keeps working | `{ "site": "https://example.atlassian.net", "project": "ABC", "credentials": "~/.config/example-jira/jira.env" }` |

One more key is read, by `npm run setup:state` only: `$firstOrg` (`{ alias, loginUrl }`), the note `client:new` leaves of the first sandbox, so that a resumed set-up can print the sign-in line. No other key is read by the code.

### 4.2 `custom/<client>/org/<org>.json` (the `OrgProfile`)

The type is `base/rlm-contracts/src/ports/org-profile.ts`; the loader is `loadOrgProfile` in
`base/rlm-infra/src/org-config/index.ts`. `org:add` writes `org`, `label`, `alias`, `orgId`, `instanceUrl`,
`isSandbox`, `isReference`, `authMethod` from what the org answers (and the person's username into their local
identity, never into this file).

**Who skips `example.json`.** Every reader that *lists* the org configs skips that name: the examples' org list
(`engagementOrgs` in `kit/manifest.ts`, which also requires `"org"` to equal the file name), `isOrgConfigFile` in
`base/rlm-contracts/src/paths.ts` (used by the dashboard's org listing `base/rlm-app/src/services/orgs.ts` and by
`org:add`'s alias check), its twin in `scripts/lib/org-configs.mjs` (used by `doctor` and `setup`), and
`template-export.mjs`. **One reader does not:** the `defaultOrg` fallback in `kit/manifest.ts` counts every
`.json` (4.1). The loader `loadOrgProfile` loads `example.json` when it is given that path; it only exempts it
from the file-name rule and from the local identity file.

| Key | Meaning | Default when absent | Example |
|---|---|---|---|
| `org` | **Required.** The org's name inside the tool. Must equal the file name without `.json`; one path segment of letters, digits, `.`, `_`, `-` (no `..`). Names `artifacts/<org>/`, `baselines/<org>/`, `recovery/<org>/` and the slot and queue folders. | refused | `"example-sandbox"` |
| `label` | What reports and the dashboard call the org. | the org's name | `"Example sandbox"` |
| `alias` | **Required.** The sf CLI alias the token is read through. A person's local identity may replace it. | refused | `"example-sandbox"` |
| `username` | The user `alias` should resolve to; checked against the org's answer after connecting. | that check is inert and says so | `"qa.admin@client.example.invalid"` |
| `orgId` | The Organization Id; every token opened (the operator, each persona, the cleanup identity) is checked against it. | the instance host is compared instead (weaker) | 18 characters, from `SELECT Id FROM Organization` |
| `instanceUrl` | **Required.** The org's own address. | refused | `"https://<org>.sandbox.my.salesforce.com"` |
| `apiVersion` | Pins the REST API version (`connection.ts` `apiVersion()`). The capture records the version used as its `release`. | the highest version the org serves | `"65.0"` |
| `release` | Declared in the type ("recorded into captures and baselines"), but **no code reads this config value**: a capture's `release` is the API version the connection used (`base/rlm-run/src/discover.ts:128`). Setting it changes nothing. | none | `"262"` |
| `isSandbox` | What the org said it is. The write gate reads the org again at run time; this value alone allows nothing. | none | `true` |
| `isReference` | Marks the golden-baseline org for cross-org comparison (`npm run compare -- … --reference`). | `false`: a difference between two orgs means they disagree | `false` |
| `lightningApp` | The app every record address is built in: `/lightning/app/<lightningApp>/r/…` (`kit/run.ts`, the dashboard). Copy it from the address bar; prefer a standard-navigation app. | app-agnostic addresses: the page depends on the app the session used last | `"c__Example_Sales_App"` |
| `authMethod` | **Required.** `"sf-cli"` (the CLI holds the token) or `"external-client-app"`. | refused | `"sf-cli"` |
| `externalClientApp` | Required with `external-client-app`: `clientIdEnv`, `clientSecretEnv` (environment variable **names**; the values are read from the environment), `loginUrl` (the token is requested at `<loginUrl>/services/oauth2/token` with the client-credentials grant). | none | `{ "clientIdEnv": "RLM_ECA_CLIENT_ID", … }` |
| `externalClientApp.scopes` | Declared in the type and written by `org:add` into its `$externalClientAppExample` note, but **read by no code**: the token request sends only the grant type, client id and client secret (`base/rlm-infra/src/connect/eca.ts:55`). Adding `web` does not give a browser session; a client-credentials token cannot open one (measured, noted in `eca.ts`). | none | `["api"]` |
| `personas` | Persona id → `{ alias, username }` of a user someone signed in as with the CLI. Each binding needs both; one user may not stand for two roles (usernames compared without case). Usually kept in the local identity file, not here. A run that names a persona needs its binding here (or through `personaAccess`), and, when the client has a persona policy (4.5b), the role declared there. | no personas | `{ "salesRep": { "alias": "…", "username": "…" } }` |
| `personaAccess` | `{ "via": "login-as", "personas": { "<id>": "<username>" } }`: personas reached with Salesforce's Login As from the operator's own sign-in. The loader expands it into `personas` with the alias `login-as:<operator alias>`. Refused together with `personas` (here or in the local file), with an empty list, or when a persona is the operator's own user. | personas are CLI aliases (`personas`) or none | see `example.json` |
| `identityFile` | Set by the loader only, never written: the local identity file that was laid over this config. | none | (loader) |
| `writesAllowed` | The person's half of the write gate (4.4). | the tool creates nothing in this org | `true` |
| `writesAllowedReason` | Required when `writesAllowed` is true: one sentence by a person, why and who agreed. | gate refuses | `"QA sandbox; test records agreed with <who> on <date>."` |
| `clientFacing` | The client looks into this org: no name- or prefix-scoped sweep, deletion only by recorded Id. | `false` | `true` |
| `caps.ui` | Browser drivers of the older fixed flow (`e2e:ui`, the dashboard's screen sweep) at once, as one user (`operation-locks.ts` through the dashboard's `capOf`, `bulk.ts`). Whole number 1 to 3 (`UI_CAP_MAX`). | 1 | `1` |
| `caps.sessions` | Kit sessions (a run, a proof, a walk) at once on this org (`slotCap` in `kit/slots.ts`). Whole number 1 to 8. | 1 | `2` |

What the loader validates, and nothing more: the file parses (a leading byte-order mark is dropped); `$` keys are
removed at every depth; `org`, `alias`, `instanceUrl`, `authMethod` are present and are strings; `org` has the
allowed shape and equals the file name (except `example.json`); `username`, when present, is a non-empty
string; each persona binding has a non-empty `alias` and `username`; `caps` has only `ui` and `sessions`, each a
whole number in its range (never clamped); one user per role; the local identity file (4.3); `personaAccess`.
Everything else (auth, the write gate) is checked where it is used.

### 4.3 `custom/<client>/local/identity/<org>.json` (one person's identity; not in git)

The org config answers *which* org this is; this file answers *who* the tool is on it, for one person
(`base/rlm-infra/src/org-config/local-identity.ts`). The loader lays it over the org config when it exists.

| Key | Meaning | Rule |
|---|---|---|
| `org` | The org this file is for. | Required and must equal the config's `org`, so a file copied from another sandbox is refused. |
| `alias` | The person's own CLI alias. | Non-empty string; replaces the config's. |
| `username` | The person's own user. | Non-empty string; replaces the config's. |
| `personas` | Persona id → `{ alias, username }`. | Replaces the whole map, never merges. Refused together with `personaAccess`. |

Any other key is refused by name: the org's Id, address and write gate cannot be set from a file that is not in
git. The dashboard's **Run as → Connect** writes this file after a sign-in, with the username the org answered;
`org:add` writes `alias` and `username` here. A file that exists but cannot be read stops the load; it never
falls back to the shared identity.

### 4.4 The write gate

Two independent halves, both required before the first record is created (`base/rlm-infra/src/write-gate/index.ts`,
`evaluateWriteGate` and `assertWritesAllowed`):

| Half | Passes when | Refusal names |
|---|---|---|
| the person's | `writesAllowed === true` **and** `writesAllowedReason` is non-empty, in the org config | the file and the missing key |
| the org's | `SELECT … IsSandbox, OrganizationType, TrialExpirationDate FROM Organization` answers `IsSandbox` true | the org's name, type and expiry |

**Sandbox only, by default.** The org's own facts put it in one of three classes (`classifyOrg`), and the
verdict carries the class (`orgClass`), so a trial is never reported as a sandbox:

| Class | The org answers | Writes |
|---|---|---|
| `sandbox` | `IsSandbox` true | allowed with the person's half alone |
| `trial` | `IsSandbox` false and a `TrialExpirationDate` that is a readable date **in the future** | refused, unless the config also holds `"nonSandboxTrial": { "allowed": true, "reason": "…" }` (a person's own key and sentence), the org states an `OrganizationType`, and that type equals `nonSandboxTrial.organizationType` when the key names one |
| `other` | `IsSandbox` false and an expiry that is absent, empty, unreadable or in the past | refused whatever the config says: it "looks like production" |

| Key in the org config | Meaning | Default when absent | Example |
|---|---|---|---|
| `nonSandboxTrial.allowed` | The person's explicit permission for an org that is not a sandbox. Needed in addition to `writesAllowed`. | a non-sandbox org gets no test records | `true` |
| `nonSandboxTrial.reason` | Required with it: why this trial org may hold test records, and who agreed. | refused | `"Trial org of the proof of concept; agreed with <who> on <date>."` |
| `nonSandboxTrial.organizationType` | Optional: the type the org must state, compared without regard to case. | any stated type | `"Developer Edition"` |

Salesforce states the same edition names for a trial and for a production org, so the type cannot tell them
apart on its own; the class rests on the expiry in the future plus the person's key. No answer from
`Organization` refuses as well. The gate is checked once per run, at the opening
of the write session (`WriteSession.open()` in `rlm-runtime`). Every kit test that works through the screen
passes the gate before its first act, also when it declares no writes, because a page can save. `clientFacing`
is read by `prefixSweepAllowed`: on a client-facing org a prefix sweep is never allowed.
`npm run write:verify -- <org.json>` creates one Account, shows it in the ledger, deletes it by Id and measures
what is left.

### 4.5 `custom/<client>/index.ts`, `scenarios/index.ts`, `steps/`

`index.ts` exports `ports: EngagementPorts` (`base/rlm-contracts/src/ports/policies.ts`). Every port is optional;
an engagement overrides a default, it does not fill a blank.

| Port | What it does | Read by | Base default |
|---|---|---|---|
| `naming` | The prefix of test records' names, through `namingPolicy("<prefix>")` (`base/rlm-runtime/src/naming.ts`). The format itself is the tool's: `{prefix}_{A\|U}_{scenario code}_{MMDD_HHMMSS}_{runShort}[_{index}]` (the scenario part only when there is one; `index` only in a sweep). The generator accepts **any non-empty prefix** after trimming: it checks no length and no characters, and the prefix is not folded the way the scenario part is (that part keeps only `A-Z`, `0-9` and `-`). Shorter is better: downstream systems (billing, provisioning) cap name lengths, and a truncated name loses its right-hand end, `runShort`, which joins a record to its run. Prefer letters, digits and `_`. | the older flow's runs, the dashboard, `write:verify`, `bulk`, `e2e:*` | `namingPolicy("T_QA")` (`defaultNamingPolicy`); the template's `policy/naming.ts` sets `"TQA"` |
| `scope` | Which products a discovery captures: a chain of strategies, the first that yields products wins (4.5c). | `discover` (both the command line and the dashboard) | `{ chain: [{ kind: "all" }] }`, capped at 20,000 products |
| `field` | Classifies each described field as `compare` (frozen and compared), `volatile` (captured, not compared) or `ignore` (not captured), by describe type, never by name. | `discover` | `defaultFieldPolicy`: types `base64`, `encryptedstring`, `address`, `location` are `ignore`, every other type `compare` |
| `personas` | The roles a run may act as, the default role, the role that cleans up, and the rights and capabilities each must hold (4.5b). | connection (`openAs`, `resolvePersona`), the dashboard's Run as, `auth:verify`, the older flow | none: a run acts as the org's own alias; a persona named on a run then needs only its binding in the org config, and no rights are checked |
| `axes` | The client's own objects (custom objects, custom metadata, settings) a discovery reads beside the platform's. | registered by `loadEngagementPorts` | none |
| `severity` | Severity of a catalog difference. | `npm run compare`, the dashboard's comparisons | `defaultSeverityPolicy` (`rlm-baseline`) |
| `waivers` | Accepted deviations, each with reason, owner and review date. | comparisons | none |
| `requiredFields` | Fields the client's steps need to be readable; `npm run fields:verify` checks them. | `fields:verify`, the older flow, `bulk` | nothing is checked, and the gate says so |

`scenarios/index.ts` exports `scenarios: FlowScenario[]`: named selections of steps of the **older fixed quote
flow** (`base/rlm-run`), used by the dashboard's Catalog & Scenarios form, by `e2e:quote`, `e2e:ui`, `bulk` and
`form:verify`. A scenario is chosen by searching that array for its `name` (`resolveScenario` in
`base/rlm-run/src/scenario.ts`); an exported `scenarioByName` is read by nothing. An absent file means no scenarios;
a file that fails to import, or a `scenarios` export that is not an array, is refused (`loadScenarioModule`). Tests
written on the kit do not need them, except through an action that calls that flow. `steps/` holds client steps
spliced into a scenario with `customSteps` (4.5a).

### 4.5a A scenario's settings (`FlowScenario`, `base/rlm-run/src/quote-run.ts:106`)

Every key but `name` is optional. Read by `runQuoteFlow` (`quote-run.ts`) and the sweep (`bulk.ts`); the order of
precedence is always: what the run or the form supplies, then the scenario, then the default.

| Key | Meaning | Default when absent | Example |
|---|---|---|---|
| `name` | **Required.** What a person types (`--scenario <name>`) and reads in the report; the scenario is found by it. | (required) | `"quote-with-one-line"` |
| `code` | The short form that goes into record names (the `{scenario code}` part of 4.5's naming), because downstream systems cap name lengths. | `name` is used in record names | `"Q1L"` |
| `what` | One line printed beside the name in the run's header. | nothing printed | `"one recurring product, no locations"` |
| `because` | `{ "<what>": "<why>" }`: the client's decisions behind the scenario, printed under "engagement decisions" in the run's log. | nothing printed | `{ "price book": "the client sells through named books" }` |
| `steps` | The ids of the standard steps to run, in the flow's order. A run's own `only` replaces it. | **the whole standard flow** (every standard step, plus spliced `customSteps`) | `["1", "2", "3", "5"]` |
| `customSteps` | `[{ after: "<step id>", step, uiStep? }]`: client steps spliced after a standard step. `step` drives the door its `executor` names (API when it names none); `uiStep` is its twin for a screen run. A screen run that would execute an API-only custom step is refused; an API run drops a UI-only custom step and says so, and refuses when it was asked for by id. | none | `[{ "after": "5", "step": myStep }]` |
| `context` | Values the transaction context is resolved with (`resolveTransactionContext`, `base/rlm-runtime/src/context.ts`); everything left out is read from the org. Keys: `salesTransactionType` (Name; required when the org offers more than one), `accountRecordType`, `opportunityRecordType`, `quoteRecordType` (record type names; default: the default record type), `stageName` (default: the first active stage that is not closed), `closeInDays` (default 30), `pricebook` (a price book's Name; default: the org's standard book), `pricebookId` (default: from the run, else the standard book; with `pricebook` as well, the two must be the same book), `currency` (ISO code; a run's own currency wins; default: the org's or user's default). Any other key is passed along and ignored. | every value read from the org | `{ "opportunityRecordType": "New Business", "pricebook": "Partner Book" }` |
| `screenFacts` | Captions and wording the client's pages show (for example `saveCaption`, `accountNameLabel`), handed to screen steps, which otherwise use the standard English captions. | the standard captions | `{ "saveCaption": "Save" }` |
| `quoteFields` | Fields set on the Quote when it is created (API door: added to the create call; screen door: filled on the create form). A `CurrencyIsoCode` here that disagrees with a named currency is refused. | none | `{ "Description": "test" }` |
| `fieldValues` | Values for fields a create form requires: object → API name → value. Both doors read it; a value the form does not offer is refused before anything is created. | none | `{ "Account": { "Industry": "Retail" } }` |
| `locationsFile` | A CSV under `custom/<client>/` whose rows are the run's sites (the locations step). Sites supplied by the run or the form replace it, also an empty list. | no sites | `"data/locations/three-sites.csv"` |
| `addressFrom` | A CSV under `custom/<client>/` whose **first row** is the quote's address, also for a run with no locations. An address supplied by the run wins. | no address (the report says so) | `"data/locations/three-sites.csv"` |
| `pricingProcedure` | Deprecated: passed to the steps and **read by none**; the platform resolves the procedure from the transaction (`base/rlm-runtime/src/steps/standard.ts:70`). | none | (leave it out) |
| `revenueKind` | `"recurring"`, `"one-time"` or `"any"`: which kind of product the product step must choose. | **`"recurring"`** (in both `quote-run.ts:951` and `bulk.ts:720`) | `"any"` |
| `productCount` | How many products are chosen by role for one quote. A run's own count wins. | 1 | `3` |
| `discountPercent` | Manual discount put on every chosen line, as a percentage. | none | `15` |
| `attributeValues` | Values for required product attributes the capture cannot resolve (no default), keyed `{productCode}\|{attributeCode}` as in the capture's `attributes` rows. Values picked on a run win key by key. | none (a required attribute the capture cannot resolve is reported unresolved by name; whether the product is then skipped or the run refused: **not verified**) | `{ "P-100\|COLOR": "Blue" }` |
| `doorPortable` | `true`: both doors choose from the pool both can reach (catalogued and with a unique name), so API and screen choose the same product. `false`: the API run uses its widest pool. A screen run always keeps the restriction. | **`true`** (only an explicit `false` opts out) | `false` |
| `productWhere` | Product fields a chosen product must match: field → allowed values. A product whose captured value differs, or is empty, is left out of the pool. | no filter | `{ "Family": ["Software"] }` |

### 4.5b The persona policy (`ports.personas`: `PersonaPolicy`, `base/rlm-contracts/src/ports/persona.ts`)

Checked by `openAs` / `resolvePersona` (`base/rlm-infra/src/connect/`) when a run opens its connection, by the
dashboard's Run as list and by `npm run auth:verify`. Who each role *is* on an org is the org config's `personas` or
`personaAccess` (4.2), never the policy.

| Key | Meaning | Default when absent | Example |
|---|---|---|---|
| `roles` | **Required** in a policy: the roles, each `{ id, label, rights?, capabilities? }`. A run that names a role not listed here is refused by name. | (required) | `[{ "id": "salesRep", "label": "QA Sales Rep" }]` |
| `roles[].id`, `roles[].label` | The id a test or a run names (`--persona salesRep`); the label reports print. | (required) | `"salesRep"`, `"QA Sales Rep"` |
| `roles[].rights` | The assignments the role's user must hold, by name: `profile`, `permissionSets`, `permissionSetGroups`, `permissionSetLicenses`; `exclusive: true` also refuses any set or group beyond those lists. | not checked, and the identity line says so | `{ "profile": "Sales User", "permissionSets": ["Quote_Access"] }` |
| `roles[].capabilities` | What the user must and must not be able to do, asked of the platform as that user: `objects` (`read`/`create`/`edit`/`delete`, each `require`/`forbid`), `fields` (`read`/`edit`), `systemPermissions` (without the `Permissions` prefix), `recordTypes.require` (`Object.DeveloperName`). | not checked ("assignments only") | `{ "objects": { "Account": { "forbid": ["delete"] } } }` |
| `default` | The role a run takes when none is named. | the org's own alias (`"default"`) | `"salesRep"` |
| `cleanup` | The role that deletes what a run created. Must be bound to a CLI alias: a role reached with Login As is refused as the cleanup identity. | **the org's own alias (the operator), not `default`** | `"admin"` |
| `cleanupRights` | Like `rights`, for the cleanup identity, checked before anything is created; never `exclusive`. | not checked | `{ "permissionSets": ["Delete_Test_Data"] }` |
| `cleanupCapabilities` | Like `capabilities`, for the cleanup identity (typically `delete` on every object runs create). | not checked | `{ "objects": { "Quote": { "require": ["delete"] } } }` |

An identity found unfit, or whose rights could not be read, is a refusal before the run creates anything.

### 4.5c Scope (`ports.scope`: `ScopePolicy`, `base/rlm-discovery/src/scope/index.ts`)

`{ chain: [strategy, …], maxPbes? }`. The strategies are tried in order; one that yields no products, or whose
object the probe found not live, falls through with its reason recorded in `scope.json` (`fellThrough`); when every
one falls through the discovery fails ("scope resolution found no products").

| Strategy / key | Products in scope | Default when absent | Example |
|---|---|---|---|
| `{ kind: "all" }` | every `Product2` | the base chain is `[{ kind: "all" }]` | `{ "kind": "all" }` |
| `{ kind: "explicit", productCodes }` | the products with these codes; codes the org lacks are listed as `missingCodes`; a code two products share scopes both (`duplicateCodes`) | an empty list falls through | `{ "kind": "explicit", "productCodes": ["P-100"] }` |
| `{ kind: "catalog" }` | products attached to a catalog category (`ProductCategoryProduct`) | falls through when that object is not live | `{ "kind": "catalog" }` |
| `{ kind: "pricebook" }` | products with an active `PricebookEntry` | falls through when price book entries are not live | `{ "kind": "pricebook" }` |
| `{ kind: "family", families }` | products whose `Family` is listed | an empty list falls through | `{ "kind": "family", "families": ["Software"] }` |
| `{ kind: "sample", limit }` | the first `limit` products ordered by `ProductCode`, `Id` (reproducible); at least 1 | (required) | `{ "kind": "sample", "limit": 50 }` |
| `maxPbes` | Despite its name, a cap on the number of **products** a capture scopes; above it the scope is cut and recorded `truncated: true` | **20,000** (`DEFAULT_MAX_PRODUCTS`) | `5000` |

### 4.6 `custom/<client>/picker-fields.json`

Read by `base/rlm-app/src/services/picker-fields.ts` and served at `/api/core/picker-fields`. It adds the client's
own fields to the dashboard's product picker; without the file the picker works on the platform's fields alone.

| Key | Shape | Effect |
|---|---|---|
| `product` | list of `{ "field": "<Product2 field>", "label": "<shown>", "filter": true }` | a column per field; `filter: true` also offers the field's distinct values as a quick filter |
| `pricebookEntry` | list of `{ "field": "<PricebookEntry field>", "label": "<shown>" }` | a column per field |

A field name is an API name with at most one relationship hop (`Parent.Field`). A missing or blank `label` shows the
field name. A malformed entry or a field listed twice is refused and listed by name (the other entries still
apply); a field the capture does not hold is served as `null` and shown as empty. The file is read again on every
request, so an edit shows without a restart.

### 4.7 The capture: `discover`, scope, `org:find`

`npm run discover -- custom/<client>/org/<org>.json [--probe-only] [--no-advance] [--no-automation]` reads the org,
read-only, and writes a capture folder (`--probe-only` stops after the probe and writes nothing) `custom/<client>/artifacts/<org>/<capture id>/`; `current` beside it points
at the newest one (unless `--no-advance`). The files of a capture (`CaptureFileName` in
`base/rlm-contracts/src/paths.ts`):

| File | Holds |
|---|---|
| `meta.json` | the capture id, when (`capturedAt`), the org, the API version used (`release`), the tool's version and commit, how long it took, which parts were read and the integrity notes; a scope fallback is recorded here (`scopeFallback`). The age is computed from `capturedAt` when read. |
| `probe.json` | which objects exist and hold rows (`LIVE`, `EMPTY`, `ABSENT`, `UNKNOWN`) |
| `fields.json` | fields per object with labels, types, picklist values, help; fields the user cannot see |
| `scope.json` | which products are in scope, by which strategy, and whether a cap truncated it |
| `catalog.json` | the rows of every axis (products, price entries, bundles, attributes, rules, …) |
| `identity.json` | who read the org |
| `index.json` | the index of the catalog rows, with their fingerprint |
| `automation.json` | optional (not written with `--no-automation`): validation rules with formulas, flows, triggers, approval processes (headers; never compared) |

`runtime.json` is in the contract but is never written ([`KNOWN-DEFECTS.md`](KNOWN-DEFECTS.md)). **Scope** is which
products the capture reads; it is set by the `scope` port (4.5c) and defaults to all products, at most 20,000. `npm run org:find --
<words…> [--object <ApiName>] [--org <org>] [--rows <n>] [--json]` searches the `current` capture with no org
call (this checkout's capture when it has one, else the main checkout's). Its first line names the capture and
its age; **over seven days** it adds a warning (painted amber on a terminal). A test with inputs plans from the
capture; during a proof both replays read one pinned capture (`QA_KIT_CAPTURE`).

### 4.7a `planRules` (`custom/<client>/expect/price-book.ts`, type `PlanRules` in `kit/plan.ts:33`)

The client's rules for the plan of a test with inputs: what the org is expected to do with the chosen products,
computed from the capture before the first act (`planRun`) and partly read again live (`rereadQueries`,
`applyLive`). The file exports `planRules`. Two readers: `scripts/serve.ts` loads it by path for the dashboard's
input choices (a file that fails to load prints "plan rules not loaded" and the dashboard runs without rules), and
a test's script may import it and pass it to `planRun`. The template ships no such file.

| Key | Meaning | Default when absent | Example |
|---|---|---|---|
| `priceBook(country)` | **Required** function: the book a new customer's quote is expected to land in, by the customer's country, as `{ book, currency, source }`; `null` means the country is not sold to, and the plan is refused. | (required; with no file the dashboard uses no book) | `(c) => c === "US" ? { book: "Standard", currency: "USD", source: "design §3" } : null` |
| `sellLifecycle` | `{ field, closed, rule, message, source }`: the product field that closes a product for new sales, its closed values, and the org rule (and its message) expected to refuse such a line. The plan then expects a refusal for a closed product; the dashboard sorts such products out of "sellable"; the field is read again live. | no product is expected to be refused; the dashboard's "sellable" means active | `{ "field": "Lifecycle__c", "closed": ["Retired"], "rule": "No_Retired_Products", "message": "…", "source": "design §4" }` |
| `floorPriceField` | The `PricebookEntry` field that holds the floor price; the plan carries its value and reads it again live. | no floor price in the plan | `"Floor_Price__c"` |
| `promotionMatch` | `"code"` or `"name"`: by which of a promotion's two identifiers a quote line's promotion is matched (Revenue Cloud names it through the adjustment's Promotion record, by its Name). | **`"name"`** (`kit/plan.ts:312`) | `"code"` |

### 4.8 Records the tool keeps on the client's side

| File | Written by | Holds |
|---|---|---|
| `custom/<client>/examples/<id>.json` | `test:prove` / `test:confirm` of an example (`setStatus` in `kit/cli.ts`) | `{ status, proven }` of `example-org-check` or `example-story` on this client's org. The example's own `test.json` in `kit/examples/` always says `draft`. |
| `custom/<client>/kit-deps.json` | `npm run deps:record` (it runs `kit/fingerprints.test.ts` with the variable `QA_KIT_RECORD_DEPS` set to 1) | test id → org → file → content hash, with `recordedAt` (the commit). Compared at every `npm test`. |

### 4.9 A test's `test.json` (`TestManifest` in `kit/manifest.ts`)

| Key | Meaning | Required | In the manifest fingerprint |
|---|---|---|---|
| `id` | Unique; a story test uses the tracker's key. | yes | no |
| `kind` | `org`, `catalog`, `pricing`, `scenario` or `story`. | yes | yes |
| `title` | One line. | yes | no |
| `source` | Where the expectations come from: a path or a sentence. | yes | no |
| `orgs` | Org config names the test is meant for; the first is its default. | yes, at least one (an example gets the client's orgs) | yes |
| `persona` | The persona the browser runs as; absent or `"operator"` is the connected user. | no | yes |
| `door` | `read` (queries only), `api` (writes through the API), `ui` (what a person does on screen). `test:new` gives `ui` to `story` and `scenario`, `read` to the rest. | yes | yes |
| `writes` | Objects the test creates; empty for read-only. A `read` test may list none. A replay that creates something unlisted is refused by the proof. | yes (a list) | yes |
| `covers` | Search words: objects, pages, features. | yes, non-empty | no |
| `acceptance` | `[{ id, text }]`: the criteria word for word; the report gives each a verdict. | no | yes |
| `related` | `{ parent, stories }`: the tracker's parent and sibling stories. | no | no |
| `params` | name → allowed values, the first being the default; set with `--param k=v`. | no | yes |
| `inputs` | Declaration of fields, stages, doors and samples (`kit/inputs.ts`); a test with inputs is proven per sample. | no | yes, only when present |
| `required` | Checks a run must judge, with expectation and evidence (`kit/required.ts`); a run that misses one is not a result. | no | yes, only when present |
| `status` | `draft` or `proven`; set by the tool. | yes | no |
| `proven` | The `ProvenRecord` (5.4); set by the tool. | no | no |

The manifest fingerprint (`manifestShaOf`) is what a proof records as `manifestSha`; a change in a "yes" key makes
the test "changed since proven". The script fingerprint (`scriptShaOfDir`) covers `run.ts` and every file beside
it except `test.json` and `NOTES.md`.

### 4.10 Environment variables

Every variable the code under `kit/`, `base/`, `scripts/` reads (test files excluded unless noted).

| Variable | Read by | Effect | Default |
|---|---|---|---|
| `QA_ENGAGEMENT` | `kit/manifest.ts` | Chooses the engagement when `custom/` holds several. | the only one |
| `QA_KIT_SLOTS_DIR` | `kit/slots.ts`, `kit/cli.ts` | Replaces the slot folder (unit tests use it). | `custom/<client>/state/slots/` |
| `QA_KIT_QUEUE_DIR` | `kit/queue.ts` | Replaces the queue folder (unit tests). | `custom/<client>/state/queue/` |
| `QA_KIT_SLOT_HELD` | `kit/slots.ts`; set by `kit/cli.ts` | `1` marks a replay started by its proof: admitted beside the proof, outside the count, while a live proof of the same test holds a slot. | unset |
| `QA_KIT_QUEUE_TICKET` | `kit/slots.ts`, `scripts/lib/dashboard-tests.ts`; set by `kit/cli.ts` | The queue ticket a waiting run is started with. | unset |
| `QA_KIT_CAPTURE` | `kit/capture.ts`; set by `kit/cli.ts` during a proof | Pins the capture id both replays plan from. | the `current` capture |
| `QA_KIT_PURPOSE` | `kit/run.ts`, `kit/cli.ts`, `kit/explore.ts` | Why a run is not a result (`measure`, a trial); its report says so and it is never a test's last result. Set to `smoke` by `test:smoke`, to `exploration` by a walk. | unset |
| `QA_KIT_MODEL` | `kit/run.ts` | Recorded in the run's record as the model that started it. | null |
| `QA_KIT_SMOKE_CHECK` | `kit/smoke-check/run.ts`; set by `kit/cli.ts` | The request of the smoke check's read-only org query. | unset |
| `QA_KIT_RECORD_DEPS` | `kit/fingerprints.test.ts` (a test) | `1` records `kit-deps.json` again instead of comparing. | unset |
| `TSX_TSCONFIG_PATH` | tsx; set by `kit/library.ts` for each script it starts | The tsconfig the child runs under. | the repository's |
| `RLM_ECA_CLIENT_ID`, `RLM_ECA_CLIENT_SECRET` | `rlm-infra/connect/eca.ts`, `scripts/verify-auth.ts`, by the **names** an org config's `externalClientApp` gives | Client credentials of an External Client App. Any names may be used; these are the ones `org:add` and `.env.example` use. | unset (only the `external-client-app` path needs them) |
| `RLM_LOGIN_BROWSER` | `base/rlm-app/src/server.ts`, `routes/persona-login.ts` | Which browser the dashboard's "Log in" opens: `chrome`, `edge` or `firefox`; anything else is refused. | the system default |
| `RLM_LOG_LEVEL` | `rlm-infra/log/logger.ts` | Console log level: `debug`, `info`, `warn` or `error`, read for every record (so a value set late still counts); any other value counts as unset. What the log file keeps: **not verified**. | `warn` |
| `RLM_SUPERVISED`, `RLM_RESTART_CODE`, `RLM_RESTART_HANDOFF` | `base/rlm-app/src/server.ts`; set by `scripts/launch.mjs` | The dashboard's Restart button works only under the launcher (`RLM_SUPERVISED=1`); the server exits with the code (75) and the launcher starts it again with the handed-over state. | Restart answers 501 |
| `RLM_MIN_TEST_FILES` | `scripts/run-tests.mjs` | Lowest number of test files `npm test` accepts before it fails as "found too few". Must be a whole number 0 or more; an empty or other value refuses the run. | 30 |
| `RLM_TRACE` | named in `.env.example`, `paths.ts` and module comments | Request/response trace. **No code reads it**: [`MODULE-MAP.md`](MODULE-MAP.md) calls the trace with bodies planned. | none |
| `NO_COLOR`, `FORCE_COLOR` | `kit/find.ts`; set for the sf CLI by `rlm-infra/connect/sf-cli.ts` (`NO_COLOR=1`, `FORCE_COLOR=0`) | Colour of `org:find`'s age warning: `FORCE_COLOR` paints when the output is not a terminal; `NO_COLOR` wins over both. | colour on a terminal |
| `ComSpec` | `rlm-infra/connect/sf-cli.ts`, `scripts/lib/cli.mjs` | Windows: the shell used to start `sf` and `npm` when a direct start answers "not found". | `cmd.exe` |
| `PATH` (Windows: `Path`) | everything that starts `sf`, `npm` or `node`; `scripts/lib/cli.mjs` (`resolveExecutable`: reads `PATH`, else `Path`), `scripts/lib/machine.mjs` (`withLocalTools`: finds the key in any case), `scripts/setup.sh`, `scripts/setup.ps1` | Where executables are found. `withLocalTools` **appends** npm's global bin, `.sf-cli/node_modules/.bin` and the running Node's folder (those that exist), never before what is there. Every npm script loads `scripts/lib/local-tools.mjs` first, which applies it to the command's own process, so `org:add`, `discover` and the kit find an `sf` installed only into `.sf-cli/` like `setup`, `doctor` and `launch` do (section 8d). `setup.sh` and `setup.ps1` put `.node-runtime` first on the `PATH` of their own process only. | the shell's |
| `PATHEXT` | `scripts/lib/cli.mjs` (`resolveExecutable`); `cmd.exe` in the `ComSpec` fallback of `sf-cli.ts` and `cli.mjs` | Windows: the extensions tried for an executable name. | `.COM;.EXE;.BAT;.CMD` |
| `PROCESSOR_ARCHITECTURE` | `scripts/setup.ps1` | Windows: `ARM64` downloads the arm64 Node archive into `.node-runtime/`; any other value the x64 one. | x64 |
| `npm_config_prefix`, `NPM_CONFIG_PREFIX` | `scripts/lib/machine.mjs` | Where set-up looks for globally installed tools. | npm's |
| `USER` | `scripts/freeze.ts` | Default "frozen by" of a baseline when `--by` is not given. | `unknown` |

`.env` (from `.env.example`, never committed) is loaded by every kit run (`kit/run.ts`) and by the engine's entry
points (`discover`, `serve`, `org:add`, `cleanup`, `write:verify`, `bulk`, `e2e:quote`, `e2e:ui`, `auth:verify`,
`fields:verify`, `keys:verify`, `form:verify`, `ui:sessions`) through `loadEnvFile`
(`base/rlm-infra/src/secrets/env.ts`), from the current folder. The rule, per variable: a value inherited from the
environment wins **only when it is not empty**; an inherited empty value counts as unset and the `.env` value is
applied; a line whose value is blank is never applied (`KEY=` means "not configured"). Lines may start with
`export `, values may be quoted, `#` lines are comments. Only the names it applied or skipped are returned, never
the values.

### 4.11 `package.json` scripts

Testing with the kit:

| Script | What it does |
|---|---|
| `test:list` | Every test and example, its status, its last verdict. |
| `test:run -- <id>` | Runs one test as a child process. Flags: `--org`, `--persona`, `--keep`, `--headed`, `--param k=v`, `--sample` or `--inputs`, `--door`, `--end`, `--wait`, `--json`. |
| `test:prove -- <id>` | Two replays; sets `proven` (section 5). `--org`, `--persona`, `--param k=v`, `--sample` (a test with inputs is proven per sample; values of one's own are never a proof), `--wait` or `--parallel`; `--keep` is refused. |
| `test:confirm -- <id>` | One replay in the proof's own context on current code. `--sample`, `--wait`; it also accepts `--org`, `--persona`, `--param`. |
| `test:smoke` | The kit's own check against the org (5.6). `--org`, `--strict`. |
| `test:new -- <kind> <id> "<title>"` | Scaffolds a test folder. |
| `test:index` | Rewrites `tests/INDEX.md`. |
| `test:slots` | Who holds slots on the org, the cap, and the queue when it has entries. `--org`. |
| `test:queue` | The org's queue; `remove <entry>` takes one out. `--org`. |
| `test:project [-- <key>]` | Where the project's knowledge is, and one story's folder. |
| `test:deps -- <id>` | The files one test stands on, by area. `--org`, `--files`. |
| `test:affected [-- <git ref>]` | The tests a change touches and the commands to run. |
| `test:explore` | The live session: `start`, `do`, `look`, `status`, `stop`. |
| `org:find` | Search the capture. |

The org (the engine; every one takes `custom/<client>/org/<org>.json`):

| Script | What it does |
|---|---|
| `org:add -- <client> --alias <alias> [--org <name>] [--reference]` | Takes the client's folder name, not an org config. Writes an org config from what the org answers; the name defaults to the alias. Never writes `writesAllowed`; refuses to overwrite an existing config, and refuses one whose alias another config already claims. |
| `doctor [-- <org.json>]` | A ladder of checks, offline first, each failing rung printing the command that fixes it. `--offline` skips every rung that asks an org; `--json` prints the rungs as data. |
| `auth:verify` | Exercises the auth methods and personas a config declares, with each role's rights and capabilities (4.5b); `--ui` adds the browser (`--app c__<AppName>`). |
| `write:verify` | One Account created, ledgered and deleted by Id; `--persona <id>`; `--dry-run` checks rights first. |
| `fields:verify` | The `requiredFields` port against `describe`. |
| `keys:verify` | Every axis key path against this org's `describe`. |
| `form:verify` | The create-form plan of the older flow for each persona and scenario; `--persona`, `--scenario` narrow it. |
| `discover` | Writes a capture (4.7). |
| `freeze` | Freezes a capture (`catalog`) or a sweep (`--from-run`, `priced`) as a baseline: `--label <kebab-case>`, `--capture`, `--kind`, `--by`, `--replace`, `--force`. |
| `compare` | Compares a capture with a baseline (`--baseline <label>`), with another org (`--reference <ref-org.json>`), or a sweep with a priced baseline (`--priced <label> --from-run <id>`); reads files only. |
| `cleanup` | Lists runs with records left; `--run <id>` deletes one by its ledger; `--all`. |
| `ui:sessions` | Measures how many browser contexts the org tolerates: `--contexts`, `--rounds`, `--expire`. |
| `serve`, `launch` | The dashboard (section 6). |

The older engine's flow: `e2e:quote` (Account, Opportunity, Quote through the API), `e2e:ui` (the same on
screen), `bulk` (one quote per product, a sweep), `nav` (the navigator of a paused run).

Checks: `type-check` (`tsc --noEmit`), `dep:check` (dependency-cruiser over `base custom kit tests`), `dep:law`
(the rules against the table in `MODULE-MAP.md`), `dep:graph` (an SVG, needs Graphviz), `test` (`npm test`: every
`*.test.ts` and `*.test.mjs` under `base/`, `scripts/`, `kit/`), `tree` (`docs/STRUCTURE.md`; `--check` compares),
`verify` (type-check, dep:law, dep:check, test, `tree --check`).

Set-up: `setup` (installs what is missing and starts the dashboard), `preinstall` (refuses a Node older than the
floor; `engines.node` is `>=24`), `ui:install` (downloads Chromium for Playwright), `hooks:install`
(`git config core.hooksPath scripts/hooks`).

The template export: `npm run template:export -- <target dir> [--replace]` (`scripts/template-export.mjs`,
section 8b).

### 4.12 Git hooks and `.push-target`

`npm run hooks:install` sets `core.hooksPath` to `scripts/hooks` (a local git setting; `npm run doctor` reports
whether it is set).

| Hook | What it does |
|---|---|
| `pre-commit` | Runs `type-check` and `dep:check`; refuses the commit if either fails. **It does not run the tests**; `npm run verify` does. `--no-verify` bypasses it. |
| `pre-push` | Compares the destination with the lines of `.push-target` at the root, by host, owner and repository (ssh, https and `git+` forms of one repository match; case and a trailing `.git` ignored; CRs stripped). Refuses when the file is missing, declares nothing, or does not list the destination. |

`.push-target`: one destination per line, `#` comments and blank lines ignored. A new project replaces the
template's line with its own repository.

### 4.13 Other root files

| File | What it sets |
|---|---|
| `tsconfig.json` | Strict TypeScript for `base/`, `custom/`, `scripts/`, `kit/`, `tests/` (`.ts` only; `.mjs` files are in no program). Aliases: `@rlm/<module>` → `base/rlm-<module>/src`, `@kit` → `kit/index.ts`, `@kit/*` → `kit/*`, `@actions/*` → `custom/<client>/actions/*` (the one line that names the client). |
| `.dependency-cruiser.cjs` | The dependency rules `dep:check` enforces; [`MODULE-MAP.md`](MODULE-MAP.md) is their source; `dep:law` checks the two agree. |
| `.npmrc` | `playwright_skip_browser_download=1`: `npm install` downloads no browser. `npm run ui:install` downloads Chromium when screen tests are wanted. npm warns "Unknown project config" on each install; expected. |
| `.gitattributes` | LF everywhere (`text=auto`, explicit `eol=lf` per type, the hooks and `.push-target` by name), CRLF only for `*.cmd`, `*.png` binary. |
| `.gitignore` | Section 7. |
| `.env.example` | The variable names of 4.10 that a person may set; copy to `.env`. |

---

## 5. How a run is admitted, proven and confirmed

### 5.1 Slots (`kit/slots.ts`)

A slot is a file `custom/<client>/state/slots/<org>/<pid>.json` (or `<pid>.<tag>.json` for a second slot of one
process), written under the org's lock (`<org>/.lock`, held for milliseconds). A run, a walk and a proof each
take one when they start and remove it when they end; a file whose process is dead is removed by whoever reads
next. `QA_KIT_SLOTS_DIR` moves the folder. The rules, in the order they are applied:

1. A replay started by its proof (`QA_KIT_SLOT_HELD=1` while a live proof of the same test holds a slot) is
   admitted beside it, **outside the count**.
2. A taker that waits in the queue (it carries a ticket) is admitted by the queue's rules (5.2).
3. Anyone holding a slot **alone** keeps everyone else out.
4. A taker that needs the org **alone** (a run, walk or proof as a Login As persona) starts only when nobody is at
   work; a persona run gives up "alone" once its sign-in is over (`share()`).
5. **One holder per test id.**
6. No more counted holders than the cap: `caps.sessions` in the org config, else 1.

A proof as the connected user takes one ordinary slot; only a persona's proof keeps the org to itself.
`npm run test:slots` lists the holders, the cap and the queue.

### 5.2 The queue (`kit/queue.ts`)

`--wait` on `test:run`, `test:prove` or `test:confirm` joins the org's queue instead of exiting 2 when the org is
full: an entry file `custom/<client>/state/queue/<org>/<id>.json` (`QA_KIT_QUEUE_DIR` moves it). First in, first
out among waiting runs; only the head is admitted, by its ticket; an `alone` entry at the head waits for an empty
org and holds back what is behind it. While entries wait, one slot is kept for a walk on an org whose cap is at
least 2 (`WALK_RESERVE`). A run without `--wait` is admitted by the slot rules alone, whatever waits
(`PLAIN_TAKER = "admit"`). A walk never queues. Ctrl-C while waiting leaves the queue. `--wait` is refused before
joining when the run could never start (a confirmation of an unproven test, values that do not fit), and refused
together with `--parallel`. The dashboard puts every run it starts into the same queue.
`npm run test:queue [-- --org <org>]` lists it; `remove <entry>` takes one out (a started run is stopped first).

### 5.3 `test:prove` and `--parallel`

The prover takes its slot, sets `QA_KIT_SLOT_HELD=1` for its replays, pins the capture for a test with inputs,
and runs two replays (per sample, for a test with inputs). **A proof is refused**, and the test stays or becomes
`draft`, when:

- a replay did not reach its end, exited with a code that does not match its verdict, stopped at a failed step,
  or did not finish its cleanup (`replayUnclean` in `kit/confirm.ts`); a missing required assertion ends a run on
  the stopped path, so it refuses too;
- a replay created an object `test.json` does not list under `writes`;
- the two replays judged differently (verdict and result signature; the checks signature for older runs);
- a replay checked nothing (verdict INFO with no PASS and no FAIL row);
- the replays ran in different contexts (org, org Id, persona, parameters, inputs), or a sample's replay ran
  another sample;
- a file the test stands on changed during the proof (`midRunChange`, `kit/deps.ts`): only files in its own
  dependencies count, not edits elsewhere;
- the test's own script folder or what its `test.json` makes a run do changed, checked before replay 1, after
  each replay and just before the record is written (`ownMoved`, `kit/prove-guard.ts`);
- the proof was stopped (Ctrl-C or SIGTERM): the manifest is left as it was, exit 130 or 143.

`--parallel` (`kit/prove-parallel.ts`) runs the two replays at once, each with its own records and ledger, and
holds a second counted slot (`<pid>.parallel.json`). It is refused, before anything starts, for a test that runs
as a Login As persona, together with `--wait`, and when the org has fewer than two free slots. Every check above
still holds; a failed replay does not stop the other one, and both outcomes are printed.

### 5.4 What "proven" records (`ProvenRecord`, `kit/manifest.ts`)

| Field | Holds |
|---|---|
| `runs` | the run ids of the two replays |
| `scriptSha` | the script folder's fingerprint |
| `verdict`, `checks`, `checksSig`, `resultSig`, `acs` | the verdict, checks judged per replay, the checks signature, the result signature (`v1:<hash>` of every row's group, name, criterion, not-run state and status, each criterion's verdict and the overall verdict), each criterion's verdict |
| `kit` | the fingerprint of the code the test stands on (`codeShaOf`) |
| `manifestSha` | the manifest fingerprint |
| `org`, `orgId`, `persona`, `params` | the context of both replays |
| `inputs`, `samples` | a sample's proof, and each sample's own record |
| `confirmed` | `{ run, at, kit, by }`: the last confirming replay (5.5) |
| `resultSigFrom` | for a proof older than the result signature: the confirming run it was taken from |

### 5.5 `test:confirm` (`kit/confirm.ts`)

One replay, in the proof's own context (org, persona and parameters from the record), compared with the proof's
result signature. Refused before the org is touched when the test is not proven, changed since its proof, or its
proof lacks what the comparison needs. The same result records `proven.confirmed`; the proof's own fields do not
move, and the list reads "proven, confirmed <day>". A different result changes nothing and names the criteria
and rows that moved: a person decides whether the org changed or the code did.

### 5.6 `test:smoke` (`kit/smoke.ts`)

Four stages, stopping at the first failure: (1) `example-org-check`, (2) `example-story` on screen, (3) the
client's `smokeTest` to its end, (4) the same stopped with SIGTERM right after its save is pressed. After 3 and 4 a
read-only child asks the org whether anything with the run's name is left; every stage checks its run folder
(report, events, and for screen stages a screenshot and a video). Runs are marked `smoke`, so none of them becomes a
test's last result. Without `smokeTest`, plain `test:smoke` runs stages 1 and 2 only, prints a notice and exits 0
when they pass; `test:smoke -- --strict` refuses before anything runs and exits 3 (`kit/cli.ts:870`). A failed
stage exits 1; a stop exits 130 or 143.

### 5.7 `test:deps`, `test:affected` and the fingerprint guard

A test **stands on** (`kit/deps.ts`): every repository file its `run.ts` imports, followed through every import
(type-only imports are not followed); the targets of computed imports on its path (`DYNAMIC_LOADS`: the client's
`index.ts` and `scenarios/index.ts`); the client's configuration (`index.ts`, `policy/`, `scenarios/`,
`engagement.json`); and the org config it runs on, JSON without its `$` notes. `npm run test:deps -- <id>` prints
that by area. `npm run test:affected [-- <git ref>]` compares the working tree with `HEAD` (or the ref) and says
per test: **prove** when its own folder (not `NOTES.md`) changed or it is a draft, **confirm** when only code it
stands on changed, nothing for `NOTES.md`; it adds `npm run verify` and `npm run test:smoke` first when anything
under `kit/`, `base/` or `scripts/lib/` changed.

`kit/fingerprints.test.ts`, part of `npm test`, fails when a tool change would turn a proven test into "changed
since proven" (each proof's `manifestSha` and `scriptSha` against the test now), when a fixed vector of the result
signature changes, or when what any test stands on moved from the record in `custom/<client>/kit-deps.json`. A
change meant to move it records the map again in the same commit:
`npm run deps:record`; then confirm what `test:affected` names.
In a repository with no proven test yet the comparison of proofs is skipped and says so (the template export
patches the guard to do this).

---

## 6. The dashboard

**Launch**: `npm run launch -- custom/<client>/org/<org>.json [--port 4331] [--no-install]` (`scripts/launch.mjs`).
It refuses without an org config (there is no default org, because a config carries the write gate). It installs
stale dependencies unless `--no-install`, starts `scripts/serve.ts` with `RLM_SUPERVISED=1` and restarts it each
time it exits with code 75 (the Restart button). It serves `http://127.0.0.1:4331`. A server already on the port
is stopped only when its `/api/health` answers with this checkout's identity, its own pid and no run in flight;
anything else on the port is reported, never touched. `npm run launch -- --status` lists what answers on the port
and the nine above. `npm run serve` is the bare server: loopback only; `--host` with an address that is not
loopback is refused unless `--allow-remote` is given (the server has no authentication).

The pages, as the header names them today (`base/rlm-app/src/public/index.html`):

| Page | What it does |
|---|---|
| **Run Tests** | The kit's test library (card "Tests"): kinds as a bar, a filter on id, title and covers, "keep the records in the org", **Run selected**. Each row shows the last run, its report and a download of the report as one `.html` file. A test that declares inputs opens an inputs form. Every run goes through the org's queue; a run started elsewhere can be stopped from here. |
| **Catalog & Scenarios** | The catalog line (capture age) and **Discover**; one form for a quote scenario of the older flow, through the API or on screen, one product or many (the product picker uses `picker-fields.json`), with baseline compare or save; **Catalog comparison** (a fresh read compared with a chosen catalog baseline, nothing created); **Reference**, folded: Catalogs, Products, Attributes, Structure, Price books, Baselines. Tests with inputs appear here too. |
| **History** | Every run by kind, a search over test id, title, note, run id and run number; star, lock, delete (to a Recycle Bin kept 30 days, from which a run can be restored). |
| Welcome | Shown instead when no org is connected: the two commands to add one. |

The header holds the org switcher (**Sandboxes**, with the org's own answer of what it is), **Run as** (the
persona of the next run, with Log in and Connect, which write the local identity file), **Open Salesforce**,
**Restart**, and a strip of the daily API use and storage.

---

## 7. What is not in git, and why

From `.gitignore`:

| Path | Why |
|---|---|
| `custom/*/artifacts/` | captures: a client's full catalog and prices |
| `custom/*/reports/` | run folders: reports, videos, screenshots, kept queries |
| `custom/*/recovery/` | the ledger of record Ids a run created, and each kit run's recovery record |
| `custom/*/state/` | the run counter, slots, queue, explore sessions, navigator candidates: per machine |
| `custom/*/local/` | each person's identity on each org |
| `custom/*/session/` | an old build's browser session file (a credential); nothing writes it now |
| `.env`, `.env.*` (not `.env.example`), `*.pem`, `*.key` | secrets |
| `node_modules/`, `dist/`, `*.tsbuildinfo`, `/.node-runtime/`, `/.sf-cli/` | build output and tools set-up installs locally |
| `/.worktrees/`, `/.claude/worktrees/`, `.claude/*` except `settings.json` | parallel checkouts; one machine's settings |
| `/.rlm/`, `*.log`, `logs/`, `.playwright/`, `test-results/`, `playwright-report/`, `.playwright-mcp/` | the tool's own logs and browser output |
| `.DS_Store` | a macOS folder file |
| `tasks/`, `notes/`, `scratch/`, `docs/ROADMAP.md`, `docs/*.internal.md`, `CHANGELOG.md` | planning and diaries |
| `custom/*/docs/*-transcript.md` | recorded conversations with people |
| `/probe-*.ts`, `/*-probe.ts`, `/reprice.txt`, `/*.har` | throwaway probes at the root |
| `*.png` (except the report's and dashboard's assets) | screenshots of a client's setup |
| `CLAUDE.local.md`, `.leakwords` | personal notes; an old word list |

**What must survive**: `custom/<client>/recovery/`. A run that was cut off leaves its record Ids there, and
`npm run cleanup -- <org.json>` deletes them by that ledger (`--run <id>`). Deleting the folder turns those
records into orphans that only a search by name could find, and on a client-facing org that is not allowed.
Captures can be read again; a ledger cannot. Baselines (`baselines/`) are deliberately in git.

---

## 8. Updating

### 8a. A client project takes a newer template

There is **no automatic pull** and no command for it. The way below was designed from how the export works; **it
has not been rehearsed** on a real project.

1. Commit everything in the project. Make a branch.
2. Get the newer tool: either a fresh clone of the template, or `npm run template:export -- <scratch dir>`
   run in the repository that holds the newer tool.
3. Copy over the project's own: `kit/`, `base/`, `scripts/`, the tool documents and the root files listed in the
   `include` of the newer `template/export.json` (`docs/spec/`, `docs/ARCHITECTURE.md`, `docs/DATA-LAYOUT.md`,
   `docs/KNOWN-DEFECTS.md`, `docs/MODULE-MAP.md`, `docs/NAVIGATOR.md`, `docs/PORTABILITY.md`, `custom/README.md`,
   `ONBOARDING.md`, `package.json`, `package-lock.json`, `tsconfig.json`, `.dependency-cruiser.cjs`,
   `.env.example`, `.gitattributes`, `.gitignore`, `.npmrc`), and `template/`. Delete files of those folders
   that the newer tool no longer has.
4. Keep the project's `custom/<client>/`, `tests/`, `.push-target`, and its own `CLAUDE.md`, `README.md`,
   `SPEC.md` and other client documents. Do not copy `custom/template-client/` unless the project wants it.
5. Point `tsconfig.json`'s `"@actions/*"` back at `custom/<client>/actions/*` (the template's points at
   `template-client`).
6. `npm ci`, then `npm run tree`, `git add -A`, `npm run verify`. A failure of `kit/fingerprints.test.ts` means
   the tool change moved what tests stand on: record the map again
   (`npm run maps:refresh`).
7. `npm run test:affected -- <the commit before the update>`; run `npm run test:smoke`, then each
   `test:confirm` or `test:prove` line it prints.

### 8b. Exporting a new template from a project

`npm run template:export -- <target dir> [--replace]`. The target must be outside the source; a non-empty target needs `--replace` and must be a git
repository root, and then only the files its git tracks are removed (untracked files stay).

What it writes, a later source winning for the same path:

1. every file **git tracks** in the source that `include` of `template/export.json` covers (a path ending in `/`
   is a folder) and `exclude` does not;
2. `template/` itself, so that the next template can be exported from the target;
3. `template/files/**`, laid out at the target's root (the example client, `.push-target`, generated files).

Then `tsconfig.json`'s `@actions/*` is pointed at `exampleClient` (`template-client`). **Never written**, whatever the
lists say: untracked files, `custom/<name>/` of any engagement, `tests/`, `.env` files (`.env.example` excepted),
`node_modules/`, `.claude/`, `.worktrees/`, `.git/`.

**The client-word check.** After writing, every written file and every file the target's git still tracks is
searched without regard to case, file names included. The words come from the source's client side at run time:
each engagement's directory name, `clientWords`, `defaultOrg`, the name of the `project.path` folder, each org
config's file name, `org`, `alias`, `label`, `username`, `orgId` (and its 15-character form), the host of
`instanceUrl` and `loginUrl` and its first label (the shared Salesforce login hosts excepted), the usernames
under `personaAccess.personas`, the tracker prefix taken from folder names under `tests/story/` (`ABC-` from
`ABC-12`), and `extraWords` of `custom/<client>/template-export.json`. Words shorter than four characters are
dropped. A hit fails the export with file and line; the files stay for reading.

**Two edit lists**, one shape `{ file, find, replace, why }`; `find` must stand in the file exactly once, or the
`replace` text must already stand there (taken as applied); anything else fails the export. Edits apply only to
files copied from the tool side, never to `template/files/`.

| List | Where | For |
|---|---|---|
| `patches` | `template/export.json` | neutral edits that travel with the template, where a tool file assumes a project that has already proven a test |
| `replace` | `custom/<client>/template-export.json` | the client's own: a tool file that illustrates a rule with this client's case; its `find` is client text, so it stays on the client's side |

`custom/<client>/template-export.json` may also hold `extraWords`: facts no rule can derive (a product's name, a
price book's name); and `everywhere`: `{ find, replace }` pairs replaced wherever they stand in an exported
tool file, for a fact used as test data in many fixtures (an address). **`template/files/`** is the home of every file that exists only in a template; edit it in the
source, never in an exported target.

After an export, in the target:

```bash
git add -A
npm ci
npm run maps:refresh
npm run verify
```

`tests/INDEX.md`, `custom/template-client/kit-deps.json` and `docs/STRUCTURE.md` are generated there. Copy them back
into the source's `template/files/` (same paths) and commit there, so the next export reproduces them. The
script prints the same list when it ends.

---

### 8c. A new client project from the template

Three commands exist in the template and in projects started from it (`template/files/scripts/`):

| Command | What it does |
|---|---|
| `npm run setup:state [-- --offline] [-- --road write\|read-only]` | Names the state of set-up and the next commands. Reads the project's files, asks the Salesforce CLI who is signed in under the alias the engine uses and what the org says it is (through the allowlist of `org:whoami`), and keeps what it measured and the person's answer about test records in `custom/<client>/state/setup.json` (not in git). States: `machine`, `client`, `org-config`, `signed-in`, `org-class`, `not-a-test-org`, `org-adopted`, `capture`, `write-gate`, `write-verify`, `first-proofs`, `ready`, `ready (read-only road)`, `several-clients`. A state is finished by the thing itself: the whole machine, a measured class, current generated files, a passed `write:verify` (it records itself), completed runs of the two examples on this org. It exists in every project, not only in the template. |
| `npm run client:new -- <name> [--org-alias <alias>] [--login-url <url>] [--project <path>] [--prefix <T…>] [--marker <word>]` | Turns a fresh clone into a client's project: `custom/template-client/` is renamed to `custom/<name>/` with `git mv`; `engagement.json` gets `clientWords: [<marker, else name>]`, `project` and a note `$firstOrg` (read by `setup:state` only); `policy/naming.ts` gets the prefix; `"@actions/*"` in `tsconfig.json` is pointed at the client; `.push-target` is left with comments only; the dependency record, the test index and the structure map are generated again. |
| `npm run client:org -- <org>` | After `org:add`: measures the org's class and refuses anything but a sandbox or an allowed trial; then deletes the placeholder config, sets `defaultOrg` (a real default a person named is left alone; `example` and the placeholder are never real), generates the three files again. It plans first, brings the index to the intended state on every run, and reports a failure after a change as such. |

`client:new` works out every change before the first one (`plan`): the names by the rules the later steps
apply (`scripts/lib/names.mjs`: the client's name `^[a-z0-9][a-z0-9-]{1,40}$`; the alias must pass both the
CLI guard and the narrower rule for an org config's name; names the template ships and Windows device
names are refused), every file read and parsed, every edit checked to apply exactly once, and the marker
searched for in the tracked files of `kit/`, `base/`, `scripts/` the way the boundary test will search
(a marker under three characters, or one that already stands there, is refused; `--marker` gives the word
separately from the folder name). A refusal there has changed nothing. A failure after the first change is
undone: the command started from a tree with no uncommitted tracked change and no `custom/<name>/`, so
`git reset --hard` to the starting commit plus removing that folder is exact. It stages exactly the files
it wrote, commits nothing, connects no org. Exit codes: 0 done; 1 refused or failed (the message says which,
and whether the tree is as it was); 2 usage; 3 the client is created and the generated files are still to
make.

The project then holds the whole tool in its own git and develops on its own. There is deliberately no
mechanism that pulls the tool from the template into a project: an earlier design kept the tool in
git-ignored copies refreshed from the template, and was not adopted.

### 8d. The set-up entry

`setup.sh` and `setup.cmd` at the root need only a shell and git and hand over to `scripts/setup.sh` /
`scripts\setup.cmd` (PowerShell: `scripts/setup.ps1`), which make sure a Node new enough exists (a newer
one on the PATH is used as it is; otherwise the official Node 24 archive from nodejs.org is unpacked into
`.node-runtime/` in this folder after its SHA256 is checked against nodejs.org's list) and then run
`scripts/setup.mjs`. Three modes: `--check` installs nothing and exits 0 when the machine is ready, 1 when
not; with no flag the missing pieces are listed and installed on **one** yes for the list (Node, when
missing, is asked about separately first; a run with no terminal installs nothing); `--yes` installs
without asking. `--install-only` stops before starting the dashboard. What is installed goes into the
project (`node_modules/`, `.node-runtime/`, `.sf-cli/`), **except the test browser**, which Playwright keeps
in its cache in the user's folder. Run on macOS; the Windows path is prepared and not verified.

**The project's own tools reach every command.** Every npm script starts with
`--import ./scripts/lib/local-tools.mjs`, which adds `.sf-cli/node_modules/.bin` and the running Node's
folder to the `PATH` of that process (after the person's own entries: their install wins) and so of every
child it starts; `scripts/lib/local-tools.contract.test.mjs` holds that no script is left out and that a
bare `sf` resolves to the project's install when only that exists. When Node itself lives only in
`.node-runtime/`, `npm` is not on the shell's `PATH`: `tool.sh` / `tool.cmd` at the root run
`npm run <script>` (or `npm`, `node`, `npx`, `sf`, `git` directly) with the project's Node in front.

**The sign-in without the token.** `sf org display` prints the access token. `npm run org:whoami -- <alias>
[--config <org.json>]` runs the CLI itself and prints an allowlist (alias, username, instance address, org
Id, API version, connected status), and with `--config` says whether the signed-in org is the one the config
names, by org Id. `npm run org:login -- <alias> --instance-url <url> [--browser …]` is `sf org login web`
with the CLI's output kept off the screen, followed by the same lines.

**The generated files on any shell.** `npm run deps:record` records `kit-deps.json`; `npm run maps:refresh`
does that, then `tests/INDEX.md` and `docs/STRUCTURE.md`, and stages only those files. Both run through Node,
so no documented command sets a variable in front of a command or chains with `&&` (neither runs in cmd.exe
or Windows PowerShell 5.1); `scripts/refresh-generated.test.mjs` holds that for the guides.

### 8e. Two lessons kept from earlier designs

- **Copies, not symlinks.** Where a tree has to appear in two places (the template's files under
  `template/files/` and at the root), it is copied. A symlink is not a directory to the code that walks
  the tree (`Dirent.isDirectory()` is false for it, so the test runner, the structure map and the export
  would skip it or stop at it), and on Windows creating one needs administrator rights or a junction.
- **A check is proven on a planted sample, or says out loud that it is inert.** A check that finds
  nothing proves nothing until it has been shown to find something. The boundary test plants a word and
  asserts it is seen; the export's unit test plants a client word in three files and asserts each is
  reported with file and line; `npm test` refuses to pass when it finds fewer than thirty test files; the
  guard over proofs is skipped with a message, not passed, while no proven test exists; doctor prints
  "not asked" for a check it did not run.

---

### 8f. The reference examples are refused as a target

`custom/_examples/` and every `org/example.json` are never taken by a directory scan. Named explicitly they
are refused by one rule (`base/rlm-infra/src/rules/reference.mjs`) in two places. The LOADERS apply it: the
org-config loader (`loadOrgProfile`), the engagement loader (`loadEngagementPorts`) and the kit's own
resolution of `QA_ENGAGEMENT` (`kit/manifest.ts`), so a script started by hand with `npx tsx` is refused like
any other. And the guard in front of every npm command applies it first (`scripts/lib/entry-guard.mjs`, loaded
by `local-tools.mjs`), so the refusal comes before anything else runs, with exit code 2. A path is judged as
the file system resolves it: `custom/./_examples/…`, `org/./example.json`, a walk through `..` and a symbolic
link are the same path as the plain one. `QA_ENGAGEMENT` must be the name of one folder directly under
`custom/`; `npm run org:add -- <client>` takes only such a folder, by its resolved path.

### 8g. Which org may be used at all

One rule, in one file (`base/rlm-infra/src/rules/org-use.mjs`), for reading as well as for writing: a sandbox
is used; a trial or demo org only with `nonSandboxTrial` in its config (allowed, a reason, the org's trial
expiry a real date in the future, the org's type stated, and equal to `organizationType` when the config
names one); everything else is read as production and is never used, not even to read. Before the class, the
Id of the org that answers is held against `orgId` in the config. No measurement, no use: a query that fails
is a refusal, said in a fixed sentence (`rules/failures.mjs`): what the CLI or the org printed is never repeated.

The rule is asked INSIDE the connection (`OrgConnection.assertUsable`, `base/rlm-infra/src/connect/connection.ts`):
before the first request a token carries, the connection asks the org's one row of Organization and refuses
unless the rule lets the org be used; the answer is kept per token. Every REST call of the tool leaves through
that one method, so the dashboard's routes, the verify scripts, discovery and a test run through any door are
behind it without calling anything. The factory asks the same gate before it hands a token out for a use that
is not a request (a browser session, a persona's sign-in). Not behind the gate, as that file lists: the question
itself, the identity questions (whose token is this), and a stand-in transport or strategy, which only tests
inject. `scripts/lib/org-use-choke.contract.test.mjs` lists every site in the code that could reach an org
another way and fails on a new one. Before the engine is installed, `setup:state`, `org:whoami`, `doctor` and
`client:org` ask the same rule through the CLI. The write gate takes its trial half from the same file.

A consequence: `npm run org:add` cannot describe an org that is not a sandbox, because describing is reading. A
trial or demo org is therefore configured by hand: copy `org/example.json`, fill it from what `npm run
org:whoami -- <alias>` prints, and write `nonSandboxTrial` with the reason; from then on the gate lets it be read.

### 8g. The Jira export

`custom/<client>/project/jira/` is the designated folder for the project's Jira CSV export; its content is
not in git (an export holds people's names and comments), its README is. `npm run jira -- <KEY>` prints one
story from the newest export (type, status, assignee, summary, description, acceptance criteria, linked
issues, comments with dates); `--list`, `--diff` (the two newest exports), `--where`; `take` copies the newest
file whose name holds "jira" and ends in `.csv` from the Downloads folder (`JIRA_DOWNLOADS` names another)
under a dated name and prints the difference. `npm run test:project -- <KEY>` always says which export is
there and of which date, and prints the story from it when the knowledge folder of `engagement.json` is not
on this machine or has no page for the story. `setup:state` reports the export's age.

## 9. Known limits

- The tool was built and used on **one client** and its two sandboxes. Setting it up for a second client
  ([`NEW-PROJECT.md`](NEW-PROJECT.md)) has not been rehearsed end to end.
- **Actions are per client.** They live in `custom/<client>/actions/` and are learned from a walk of that org's
  pages; an action moves into the tool only after it has run on a second org with no client word in it.
- The two examples and the actions assume an **English** Lightning interface: they find the App Launcher, its
  search box and "Accounts" by their English labels.
- **Windows** is prepared (set-up scripts, line endings, path handling) and **not verified** on a real machine.
- The template's placeholder org `example-sandbox` **cannot connect**: its address ends in `.invalid` and no CLI
  alias has its name. It exists so that offline checks pass; replace it with `npm run org:add` and set
  `defaultOrg`.
- The word check does not see a client's fact written without one of its words. Tool documents (`kit/README.md`
  among them) still illustrate rules with cases from the client they were learned on.
- The dashboard was not reviewed page by page for client wording.
- From [`KNOWN-DEFECTS.md`](KNOWN-DEFECTS.md): the `.mjs` scripts are outside every type-check; an interrupted run
  is classified, not retried; a client-credentials token as a browser session is unmeasured; the UI cap is
  measured on one org only; a Login As persona's session is never ended by the tool and shared QA users have no
  team-wide lock; the identity guard is one server's memory, so never sign in, connect or rebind while a run of
  the same org is running in another process; Ctrl-C on `npm run launch` during a run exits without cleaning up
  (`npm run cleanup` removes the records afterwards); a few dashboard controls answer 501 or show a constant.
- `RLM_TRACE` is documented in `.env.example` and read by no code; so are the org config's `release` and
  `externalClientApp.scopes`, and a scenario's `pricingProcedure` (4.2, 4.5a).
- A command started without npm (`npx tsx scripts/…` typed by hand) does not load `scripts/lib/local-tools.mjs`
  and so does not find an `sf` installed only into `.sf-cli/`; every `npm run` script does (8d).
- Doctor does not tell the template's placeholder org from a real one and may say "Ready" over it;
  `npm run setup:state` is the judge of where set-up stands.
- The kit example `example-org-check` still reports "trial until …" as an acceptable kind of org in its own
  check; the write gate itself no longer passes a trial org without `nonSandboxTrial` (4.4).
- The `defaultOrg` fallback counts `org/example.json` as an org config (4.1): with the template's example beside one
  real config, `defaultOrg` must be set.
